// The BillSteady HTTP API: one Edge Function (`api`) with a small router,
// rather than four separate functions. Everything that decides whether a
// bill gets paid lives behind this handler.
//
// Two rules from the product's core claim ("we never hold your funds or
// keys") are enforced here, not just documented:
//
//   1. The server, not the client, owns the quote. The client sends a naira
//      amount and an asset; the rate, the asset amount in stroops, the
//      32-byte order_ref and the expiry are all generated here. A client
//      can no longer name its own price or its own order_ref.
//   2. The server, not the client, verifies the on-chain payment. The
//      client's `txHash` is treated as a lookup key only: the handler
//      fetches the transaction/event from Stellar RPC and checks the payer,
//      biller, order_ref and amount against the order before anything is
//      marked funded. A hash alone proves nothing.
//
// This file is pure with respect to the outside world: all DB/RPC/VTpass
// access goes through `ApiDeps`, so the whole thing is testable with
// in-memory fakes (see api-handler.test.ts). The real wiring lives in
// supabase/functions/api/index.ts.
import { type BillPaidEvent, orderRefToHex } from "./payment-event-indexer.ts";
import {
  type OrchestrationDeps,
  handleConfirmedOnchainPayment,
} from "./payment-orchestration.ts";
import type { PaymentOrderStatus } from "./payment-order-state-machine.ts";
import { verifySessionJwt } from "./supabase-jwt.ts";
import { koboToAssetStroops, type NgnRates } from "./rates.ts";
import { OrderRaceError } from "./errors.ts";

export type AssetCode = "XLM" | "USDC";

export interface Biller {
  serviceId: string;
  onchainBillerId: string;
  category: "electricity" | "airtime" | "data" | "cable" | "school";
  displayName: string;
  customerRefLabel: string;
  demoAmountKobo: number | null;
}

export interface PaymentOrder {
  id: string;
  status: PaymentOrderStatus;
  billerServiceId: string;
  onchainBillerId: string;
  billerName: string;
  customerRef: string;
  amountKobo: number;
  assetCode: AssetCode;
  /** 7-decimal i128 base units. Serialized as a decimal string over HTTP. */
  assetAmountStroops: bigint;
  rateNgnPerAsset: number;
  orderRefHex: string;
  stellarAddress: string;
  onchainTxHash: string | null;
  providerRef: string | null;
  failureReason: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface CreateOrderInput {
  userId: string;
  biller: Biller;
  customerRef: string;
  amountKobo: number;
  assetCode: AssetCode;
  assetAmountStroops: bigint;
  rateNgnPerAsset: number;
  orderRef: Uint8Array;
  idempotencyKey: string;
  stellarAddress: string;
  expiresAt: Date;
}

export interface CreateOrderResult {
  order: PaymentOrder;
  /** false when an idempotent replay returned the order created earlier. */
  created: boolean;
}

export interface BillVerification {
  customerName: string;
  /** null for services VTpass doesn't price at verification time (e.g.
   * prepaid electricity, where the payer chooses the amount). */
  amountKobo: number | null;
}

export interface ApiStore {
  listBillers(): Promise<Biller[]>;
  getBillerByServiceId(serviceId: string): Promise<Biller | null>;
  createOrder(input: CreateOrderInput): Promise<CreateOrderResult>;
  listOrders(userId: string, limit: number): Promise<PaymentOrder[]>;
  getOrderForUser(orderId: string, userId: string): Promise<PaymentOrder | null>;
  orchestration: OrchestrationDeps;
}

export interface ApiDeps extends ApiStore {
  jwtSecret: string;
  /** The `iss` claim our own tokens carry (SESSION_JWT_ISSUER). Verified on
   * every request so a GoTrue-issued token signed with the same secret is
   * not accepted. */
  jwtIssuer: string;
  now: () => Date;
  quoteTtlSeconds: number;
  generateOrderRef: () => Uint8Array;
  verifyBillerCustomer(biller: Biller, customerRef: string): Promise<BillVerification>;
  getRates(): Promise<NgnRates>;
  verifyOnchainPayment(txHash: string, expectedOrderRefHex?: string): Promise<BillPaidEvent>;
  /** The SAC address (C...) `pay()` must use for a given asset. The handler
   * checks the on-chain event's token against this, so an amount in the
   * wrong asset (a worthless self-minted token, or XLM when USDC was
   * quoted) can never confirm an order. */
  expectedTokenAddress(assetCode: AssetCode): string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = "error",
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const CORS_HEADERS: HeadersInit = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status: number): Response {
  return new Response(
    JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value)),
    { status, headers: { "content-type": "application/json", ...CORS_HEADERS } },
  );
}

/** BigInts are serialized as decimal strings, so `assetAmountStroops` is a
 * string on the wire - never a JS number that could lose precision. */
function serializeOrder(order: PaymentOrder): Record<string, unknown> {
  return { ...order, assetAmountStroops: order.assetAmountStroops.toString() };
}

/**
 * Supabase may present the function's URL either with the full
 * `/functions/v1/<slug>` prefix or with just the remainder, depending on
 * how the request is routed. Normalize both to a path starting at the
 * function's own routes so the router below never depends on deployment
 * details.
 */
export function routePath(pathname: string): string {
  for (const prefix of ["/functions/v1/api", "/api"]) {
    if (pathname === prefix) return "/";
    const at = pathname.indexOf(`${prefix}/`);
    if (at >= 0) return pathname.slice(at + prefix.length);
  }
  return pathname;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "invalid JSON body", "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "request body must be a JSON object", "invalid_json");
  }
  return body as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ApiError(400, `missing or empty field: ${field}`, "invalid_request");
  }
  return value.trim();
}

function requirePositiveInt(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ApiError(400, `${field} must be a positive integer`, "invalid_request");
  }
  return value;
}

function requireAsset(body: Record<string, unknown>): AssetCode {
  const value = body.assetCode;
  if (value !== "XLM" && value !== "USDC") {
    throw new ApiError(400, "assetCode must be XLM or USDC", "invalid_request");
  }
  return value;
}

// Ed25519 public keys are base32: 'G' followed by 55 chars of [A-Z2-7].
// A full StrKey CRC check would be stricter, but this is enough to reject
// an obviously-wrong payer before an order exists; a wrong-but-well-formed
// address can only ever mean the payment never matches the order.
const STELLAR_ACCOUNT_RE = /^G[A-Z2-7]{55}$/;

function requireStellarAddress(body: Record<string, unknown>, field: string): string {
  const value = requireString(body, field);
  if (!STELLAR_ACCOUNT_RE.test(value)) {
    throw new ApiError(400, `${field} is not a valid Stellar account address`, "invalid_request");
  }
  return value;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TX_HASH_RE = /^[0-9a-f]{64}$/;

async function authenticate(req: Request, secret: string, expectedIssuer: string): Promise<{ userId: string; stellarAddress: string }> {
  const header = req.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) {
    throw new ApiError(401, "missing bearer token", "unauthorized");
  }
  const token = header.slice("bearer ".length).trim();
  if (!token) throw new ApiError(401, "missing bearer token", "unauthorized");

  const result = await verifySessionJwt(token, secret, expectedIssuer);
  if (!result.ok) throw new ApiError(401, "invalid or expired session", "unauthorized");
  return { userId: result.claims.sub, stellarAddress: result.claims.stellar_address };
}

export async function handleApiRequest(req: Request, deps: ApiDeps): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const user = await authenticate(req, deps.jwtSecret, deps.jwtIssuer);
    const url = new URL(req.url);
    const segments = routePath(url.pathname).split("/").filter(Boolean);

    // GET /billers
    if (req.method === "GET" && segments.length === 1 && segments[0] === "billers") {
      const billers = await deps.listBillers();
      return json(
        billers.map((b) => ({
          serviceId: b.serviceId,
          onchainBillerId: b.onchainBillerId,
          category: b.category,
          displayName: b.displayName,
          customerRefLabel: b.customerRefLabel,
          demoAmountKobo: b.demoAmountKobo,
        })),
        200,
      );
    }

    // POST /bills/verify
    if (req.method === "POST" && segments.length === 2 && segments[0] === "bills" && segments[1] === "verify") {
      const body = await readJson(req);
      const serviceId = requireString(body, "billerId");
      const customerRef = requireString(body, "customerRef");
      const biller = await deps.getBillerByServiceId(serviceId);
      if (!biller) throw new ApiError(404, "unknown biller", "unknown_biller");

      const verification = await deps.verifyBillerCustomer(biller, customerRef);
      return json(
        {
          billerId: biller.serviceId,
          onchainBillerId: biller.onchainBillerId,
          billerName: biller.displayName,
          customerRef,
          customerName: verification.customerName,
          amountKobo: verification.amountKobo,
        },
        200,
      );
    }

    // POST /payment-orders
    if (req.method === "POST" && segments.length === 1 && segments[0] === "payment-orders") {
      const body = await readJson(req);
      const serviceId = requireString(body, "billerId");
      const customerRef = requireString(body, "customerRef");
      const amountKobo = requirePositiveInt(body, "amountKobo");
      const assetCode = requireAsset(body);
      const stellarAddress = requireStellarAddress(body, "stellarAddress");
      // The session was issued only after the wallet signed a challenge, so
      // its address is the trustworthy one. Accepting a different address
      // here would let an order be funded by a wallet its creator does not
      // control, and then settled for a biller of the creator's choosing.
      if (stellarAddress !== user.stellarAddress) {
        throw new ApiError(400, "stellarAddress does not match the signed-in wallet", "address_mismatch");
      }
      const idempotencyKey = requireString(body, "idempotencyKey");

      const biller = await deps.getBillerByServiceId(serviceId);
      if (!biller) throw new ApiError(404, "unknown biller", "unknown_biller");

      const rates = await deps.getRates();
      const rateNgnPerAsset = assetCode === "XLM" ? rates.xlmToNgn : rates.usdcToNgn;
      const assetAmountStroops = koboToAssetStroops(BigInt(amountKobo), rateNgnPerAsset);

      const orderRef = deps.generateOrderRef();
      if (orderRef.length !== 32) throw new Error("generateOrderRef must return exactly 32 bytes");

      const now = deps.now();
      const { order, created } = await deps.createOrder({
        userId: user.userId,
        biller,
        customerRef,
        amountKobo,
        assetCode,
        assetAmountStroops,
        rateNgnPerAsset,
        orderRef,
        idempotencyKey,
        stellarAddress,
        expiresAt: new Date(now.getTime() + deps.quoteTtlSeconds * 1000),
      });
      return json(serializeOrder(order), created ? 201 : 200);
    }

    // GET /payment-orders
    if (req.method === "GET" && segments.length === 1 && segments[0] === "payment-orders") {
      const orders = await deps.listOrders(user.userId, 50);
      return json(orders.map(serializeOrder), 200);
    }

    // POST /payment-orders/:id/onchain-confirmed
    if (
      req.method === "POST" &&
      segments.length === 3 &&
      segments[0] === "payment-orders" &&
      segments[2] === "onchain-confirmed"
    ) {
      const orderId = segments[1];
      if (!UUID_RE.test(orderId)) throw new ApiError(400, "invalid order id", "invalid_request");

      const body = await readJson(req);
      const txHash = requireString(body, "txHash").toLowerCase();
      if (!TX_HASH_RE.test(txHash)) {
        throw new ApiError(400, "txHash must be a 64-character hex string", "invalid_request");
      }

      const order = await deps.getOrderForUser(orderId, user.userId);
      if (!order) throw new ApiError(404, "order not found", "not_found");

      // Idempotent short-circuit for orders that are already settled or
      // refunded. "quote" and "funded" both proceed: "funded" is the resume
      // path (funds landed and were recorded, but settlement did not
      // complete on the previous attempt - see payment-orchestration.ts).
      if (order.status !== "quote" && order.status !== "funded") {
        return json(serializeOrder(order), 200);
      }

      // The server-generated order_ref is the idempotency link that binds an
      // on-chain event to this specific order. One transaction funds at most
      // one order (the unique index from 0007, and the verifier's rejection
      // of batched transactions), so verifyOnchainPayment is asked for the
      // event whose order_ref matches this order exactly.
      const event = await deps.verifyOnchainPayment(txHash, order.orderRefHex);

      // The order_ref is the unguessable 32-byte link between this row and
      // the on-chain call. Everything else below narrows the event to this
      // exact payer/biller/asset; the amount check allows overpayment
      // (rounding or a generous payer) but never underpayment.
      if (orderRefToHex(event.orderRef) !== order.orderRefHex) {
        throw new ApiError(400, "the on-chain payment does not match this order reference", "order_ref_mismatch");
      }
      if (event.billerId !== order.onchainBillerId) {
        throw new ApiError(400, "the on-chain payment is for a different biller", "biller_mismatch");
      }
      if (event.payer !== order.stellarAddress) {
        throw new ApiError(400, "the on-chain payment came from a different wallet", "payer_mismatch");
      }
      // The critical asset check: the amount alone is meaningless if it
      // moved in the wrong token. Without this, a payer could settle an
      // order with a worthless self-minted token and have a real bill paid
      // on the merchant-of-record's money.
      if (event.token !== deps.expectedTokenAddress(order.assetCode)) {
        throw new ApiError(
          400,
          `the on-chain payment used the wrong asset: the order expects ${order.assetCode}`,
          "asset_mismatch",
        );
      }
      if (event.amountStroops < order.assetAmountStroops) {
        throw new ApiError(
          400,
          `underpaid: the quote requires ${order.assetAmountStroops} stroops, the payment was ${event.amountStroops}`,
          "underpaid",
        );
      }

      // Reuses the tested orchestrator, which marks the order funded before
      // it ever calls the settler (see payment-orchestration.ts). A failure
      // here still returns the order: the on-chain payment is real, so the
      // client must see `failed`/`refunded`, not a generic HTTP error.
      try {
        await handleConfirmedOnchainPayment(event, txHash, deps.orchestration);
      } catch (err) {
        // Two confirmations of the same payment raced; the loser's
        // conditional UPDATE matched no row. Returning the winner's current
        // order is correct - and the loser must not call VTpass again,
        // which is why this is handled here rather than retried.
        if (!(err instanceof OrderRaceError)) throw err;
      }

      const updated = await deps.getOrderForUser(orderId, user.userId);
      if (!updated) throw new ApiError(500, "order disappeared after confirmation", "internal");
      return json(serializeOrder(updated), 200);
    }

    throw new ApiError(404, "not found", "not_found");
  } catch (err) {
    if (err instanceof ApiError) {
      return json({ error: err.message, code: err.code }, err.status);
    }
    // Never echo internal/database detail to the client.
    console.error("api: unhandled error", err instanceof Error ? err.message : err);
    return json({ error: "internal error", code: "internal" }, 500);
  }
}
