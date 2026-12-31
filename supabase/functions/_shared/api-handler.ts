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
import { CORS_HEADERS, json, readBoundedText, tooManyRequests } from "./http.ts";
import type { OnchainPayment } from "./payment-event-indexer.ts";
import type { OrchestrationDeps } from "./payment-orchestration.ts";
import { resolvePayingOrder } from "./payment-orchestration.ts";
import { confirmPayment } from "./payment-check.ts";
import { OrderRaceError } from "./errors.ts";
import { normalizeNigerianPhone, toLocalPhone } from "./phone.ts";
import type { MeterType } from "./vtpass.ts";
import type { PaymentOrderStatus } from "./payment-order-state-machine.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { verifySessionJwt } from "./supabase-jwt.ts";
import { koboToAssetStroops, type NgnRates } from "./rates.ts";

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
  /** 234XXXXXXXXXX. Never sent to the client or logged. */
  payerPhone: string | null;
  meterType: MeterType | null;
  /** What the customer types into a prepaid meter. */
  token: string | null;
  units: string | null;
  /** Transactions that returned money for this order. */
  refundTxHashes: string[];
  createdAt: string;
  expiresAt: string;
}

export interface CreateOrderInput {
  userId: string;
  biller: Biller;
  customerRef: string;
  payerPhone: string | null;
  meterType: MeterType | null;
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
  /** The least this meter accepts, when the biller says. */
  minAmountKobo?: number | null;
}

export interface ApiStore {
  listBillers(): Promise<Biller[]>;
  getBillerByServiceId(serviceId: string): Promise<Biller | null>;
  createOrder(input: CreateOrderInput): Promise<CreateOrderResult>;
  listOrders(userId: string, limit: number): Promise<PaymentOrder[]>;
  getOrderForUser(orderId: string, userId: string): Promise<PaymentOrder | null>;
  hasFinding(orderId: string, txHash: string): Promise<boolean>;
  orchestration: OrchestrationDeps;
}

export interface ApiDeps extends ApiStore {
  jwtSecret: string;
  /** The `iss` claim our own tokens carry (SESSION_JWT_ISSUER). Verified on
   * every request so a GoTrue-issued token signed with the same secret is
   * not accepted. */
  jwtIssuer: string;
  rateLimit: RateLimiter;
  now: () => Date;
  quoteTtlSeconds: number;
  maxOrderAmountKobo: number;
  generateOrderRef: () => Uint8Array;
  /** false: we could not buy this, so it must never be offered or quoted. */
  canSettle(biller: Biller): boolean;
  verifyBillerCustomer(biller: Biller, customerRef: string, meterType: MeterType | null): Promise<BillVerification>;
  getRates(): Promise<NgnRates>;
  verifyOnchainPayment(txHash: string, expectedOrderRefHex?: string): Promise<OnchainPayment>;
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

/** BigInts are serialized as decimal strings, so `assetAmountStroops` is a
 * string on the wire - never a JS number that could lose precision. */
function serializeOrder(order: PaymentOrder): Record<string, unknown> {
  const { payerPhone: _private, ...rest } = order;
  return { ...rest, assetAmountStroops: order.assetAmountStroops.toString() };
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

// --- input bounds ----------------------------------------------------------
// Error text here reaches the user as written (the web app shows it), so it
// says what to do in plain words.

/** Every valid body is under 500 bytes. */
const MAX_BODY_BYTES = 4_096;
/** 50 naira: a floor against dust orders. */
export const MIN_ORDER_AMOUNT_KOBO = 5_000;
/** 100,000 naira: above any ordinary utility bill, and the most one order can
 * lose while the contract is unaudited. MAX_ORDER_AMOUNT_KOBO overrides it. */
export const DEFAULT_MAX_ORDER_AMOUNT_KOBO = 10_000_000;
/** Meter, phone, smartcard and candidate numbers, with the separators people
 * type. ASCII only, and at least one letter or digit. */
const CUSTOMER_REF_RE = /^(?=.*[A-Za-z0-9])[A-Za-z0-9 +./_-]{1,40}$/;
/** The web app sends a UUID. */
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

async function readJson(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    const text = await readBoundedText(req, MAX_BODY_BYTES);
    if (text === null) throw new ApiError(413, "That request is too large.", "body_too_large");
    body = JSON.parse(text);
  } catch (err) {
    if (err instanceof ApiError) throw err;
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

function requireCustomerRef(body: Record<string, unknown>): string {
  const value = typeof body.customerRef === "string" ? body.customerRef.trim() : "";
  if (!value) {
    throw new ApiError(400, "Enter the customer number for this bill.", "invalid_request");
  }
  if (!CUSTOMER_REF_RE.test(value)) {
    throw new ApiError(
      400,
      "That customer number does not look right. Use up to 40 letters and numbers, as printed on your bill.",
      "invalid_request",
    );
  }
  return value;
}

/** The customer number, checked for what it is. A wrong digit in a phone
 * number sends airtime to a stranger. */
function requireRefFor(biller: Biller, body: Record<string, unknown>): string {
  const ref = requireCustomerRef(body);
  if (biller.category !== "airtime" && biller.category !== "data") return ref;
  const phone = normalizeNigerianPhone(ref);
  if (!phone) {
    throw new ApiError(400, "Enter a Nigerian mobile number, like 0803 123 4567.", "invalid_request");
  }
  return toLocalPhone(phone);
}

function requireMeterType(biller: Biller, body: Record<string, unknown>): MeterType | null {
  if (biller.category !== "electricity") return null;
  if (body.meterType !== "prepaid" && body.meterType !== "postpaid") {
    throw new ApiError(400, "Choose whether the meter is prepaid or postpaid.", "invalid_request");
  }
  return body.meterType;
}

/** Billers need a Nigerian number. For airtime it is the number topped up. */
function requirePayerPhone(biller: Biller, body: Record<string, unknown>, customerRef: string): string | null {
  if (biller.category === "airtime" || biller.category === "data") return normalizeNigerianPhone(customerRef);
  if (biller.category !== "electricity") return null;
  const phone = typeof body.phone === "string" ? normalizeNigerianPhone(body.phone) : null;
  if (!phone) {
    throw new ApiError(
      400,
      "Enter a Nigerian phone number for this meter, like 0803 123 4567.",
      "invalid_request",
    );
  }
  return phone;
}

async function requireBiller(deps: ApiDeps, serviceId: string): Promise<Biller> {
  const biller = await deps.getBillerByServiceId(serviceId);
  if (!biller || !deps.canSettle(biller)) {
    throw new ApiError(404, "We do not support that biller.", "unknown_biller");
  }
  return biller;
}

function requireIdempotencyKey(body: Record<string, unknown>): string {
  const value = requireString(body, "idempotencyKey");
  if (!IDEMPOTENCY_KEY_RE.test(value)) {
    throw new ApiError(400, "idempotencyKey must be 1-128 letters, digits, or . _ : -", "invalid_request");
  }
  return value;
}

/** For display only, e.g. "₦100,000":
 * the comparison itself is on integer kobo. */
function naira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function requireAmountKobo(body: Record<string, unknown>, maxKobo: number): number {
  const value = body.amountKobo;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ApiError(400, "Enter the amount you want to pay, in naira.", "invalid_request");
  }
  if (value < MIN_ORDER_AMOUNT_KOBO) {
    throw new ApiError(400, `The smallest amount you can pay is ${naira(MIN_ORDER_AMOUNT_KOBO)}.`, "invalid_request");
  }
  if (value > maxKobo) {
    throw new ApiError(400, `The most you can pay at once is ${naira(maxKobo)}.`, "invalid_request");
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
  if (!result.ok) throw new ApiError(401, "Your session has ended. Please sign in again.", "unauthorized");
  return { userId: result.claims.sub, stellarAddress: result.claims.stellar_address };
}

/**
 * Requests per user per minute, counted separately for each group so heavy
 * use of one route cannot starve another. Keyed by user id, which comes from
 * the verified session and cannot be spoofed.
 *
 * `confirm` is generous on purpose: someone who has already paid and is
 * retrying a flaky connection must not be locked out.
 */
const RATE_WINDOW_SECONDS = 60;
const RATE_LIMITS = {
  confirm: 120,
  read: 120,
  // Each of these costs a call to a third party (VTpass, CoinGecko).
  verify: 20,
  order: 20,
} as const;

function rateGroup(method: string, segments: string[]): keyof typeof RATE_LIMITS {
  if (method !== "POST") return "read";
  if (segments[2] === "onchain-confirmed") return "confirm";
  if (segments[0] === "bills") return "verify";
  return "order";
}

export async function handleApiRequest(req: Request, deps: ApiDeps): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const user = await authenticate(req, deps.jwtSecret, deps.jwtIssuer);
    const url = new URL(req.url);
    const segments = routePath(url.pathname).split("/").filter(Boolean);

    const group = rateGroup(req.method, segments);
    const rate = await deps.rateLimit(`api:${group}:${user.userId}`, RATE_LIMITS[group], RATE_WINDOW_SECONDS);
    if (!rate.allowed) return tooManyRequests(rate.retryAfterSeconds);

    // GET /billers
    if (req.method === "GET" && segments.length === 1 && segments[0] === "billers") {
      const billers = (await deps.listBillers()).filter((b) => deps.canSettle(b));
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
      requireCustomerRef(body);
      const biller = await requireBiller(deps, serviceId);
      const customerRef = requireRefFor(biller, body);
      const meterType = requireMeterType(biller, body);

      const verification = await deps.verifyBillerCustomer(biller, customerRef, meterType);
      return json(
        {
          billerId: biller.serviceId,
          onchainBillerId: biller.onchainBillerId,
          billerName: biller.displayName,
          customerRef,
          customerName: verification.customerName,
          amountKobo: verification.amountKobo,
          minAmountKobo: verification.minAmountKobo ?? null,
        },
        200,
      );
    }

    // POST /payment-orders
    if (req.method === "POST" && segments.length === 1 && segments[0] === "payment-orders") {
      const body = await readJson(req);
      const serviceId = requireString(body, "billerId");
      requireCustomerRef(body);
      const amountKobo = requireAmountKobo(body, deps.maxOrderAmountKobo);
      const assetCode = requireAsset(body);
      const stellarAddress = requireStellarAddress(body, "stellarAddress");
      // The session was issued only after the wallet signed a challenge, so
      // its address is the trustworthy one. Accepting a different address
      // here would let an order be funded by a wallet its creator does not
      // control, and then settled for a biller of the creator's choosing.
      if (stellarAddress !== user.stellarAddress) {
        throw new ApiError(400, "This wallet is not the one you signed in with. Sign in again with the wallet you want to pay from.", "address_mismatch");
      }
      const idempotencyKey = requireIdempotencyKey(body);

      const biller = await requireBiller(deps, serviceId);
      const customerRef = requireRefFor(biller, body);
      const meterType = requireMeterType(biller, body);
      const payerPhone = requirePayerPhone(biller, body, customerRef);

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
        payerPhone,
        meterType,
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
      if (!order) throw new ApiError(404, "We could not find that payment.", "not_found");

      // Idempotent short-circuit for orders that are already settled or
      // refunded. "quote" and "funded" both proceed: "funded" is the resume
      // path (funds landed and were recorded, but settlement did not
      // complete on the previous attempt - see payment-orchestration.ts).
      if (order.status === "paying") {
        // The biller's answer was unclear. Ask again, so that the person
        // waiting for a token is not waiting for the scheduled job.
        const row = await deps.orchestration.getOrderByOrderRefHex(order.orderRefHex);
        try {
          if (row) await resolvePayingOrder(row, deps.orchestration);
        } catch (err) {
          if (!(err instanceof OrderRaceError)) throw err;
        }
        return json(serializeOrder((await deps.getOrderForUser(orderId, user.userId)) ?? order), 200);
      }
      if (order.status !== "quote" && order.status !== "funded") {
        return json(serializeOrder(order), 200);
      }

      // The server-generated order_ref is the true idempotency link, not the
      // tx hash: a single transaction can carry several pay() ops (a batched
      // payment funding multiple orders), so the verifier is asked for the
      // event whose order_ref matches this order exactly.
      //
      // A resumed `funded` order is judged by the payment already on record,
      // not by whichever hash this request names: a second payment must not
      // change the outcome of the first.
      const payment = await deps.verifyOnchainPayment(
        order.status === "funded" && order.onchainTxHash ? order.onchainTxHash : txHash,
        order.orderRefHex,
      );

      // Every check, the expiry rule, and the funded-before-settled ordering
      // live in payment-check.ts, shared with the reconcile job. A
      // settlement failure still returns the order: the on-chain payment is
      // real, so the client must see `failed`, not a generic HTTP error. A
      // lost race returns the winner's current order.
      const result = await confirmPayment(order, payment, deps);
      if (result.outcome === "rejected") throw new ApiError(400, result.message, result.code);
      if (result.outcome === "held") {
        throw new ApiError(
          409,
          "We received this payment and our team is checking it. Please do not pay again. Contact support with your transaction hash.",
          "payment_under_review",
        );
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
    return json({ error: "Something went wrong on our side. Please try again in a moment.", code: "internal" }, 500);
  }
}
