import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  type ApiDeps,
  type Biller,
  type BillVerification,
  type CreateOrderInput,
  type CreateOrderResult,
  type PaymentOrder,
  ApiError,
  handleApiRequest,
  routePath,
} from "./api-handler.ts";
import type { OnchainPayment } from "./payment-event-indexer.ts";
import type { SettlementResult, VtpassPayResult } from "./payment-orchestration.ts";
import { issueSessionJwt } from "./supabase-jwt.ts";
import { OrderRaceError } from "./errors.ts";

const JWT_SECRET = "test-jwt-secret-not-a-real-one";

const IKEJA: Biller = {
  serviceId: "ikeja-electric",
  onchainBillerId: "ikeja_electric",
  category: "electricity",
  displayName: "Ikeja Electric",
  customerRefLabel: "Meter number",
  demoAmountKobo: 500000,
};

const MTN: Biller = {
  serviceId: "mtn",
  onchainBillerId: "mtn",
  category: "airtime",
  displayName: "MTN airtime",
  customerRefLabel: "Phone number",
  demoAmountKobo: 100000,
};

const USER_A = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" };
const USER_B = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", address: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" };

// The SAC addresses `pay()` may move for each asset (testnet values). The
// handler must reject an event whose token is not the order's asset.
const USDC_TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM_TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function orderRef(byte = 0x11): Uint8Array {
  return new Uint8Array(32).fill(byte);
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function eventFor(refHex = "11".repeat(32), overrides: Partial<OnchainPayment> = {}): OnchainPayment {
  return {
    payer: USER_A.address,
    billerId: "ikeja_electric",
    orderRef: hexToBytes(refHex),
    amountStroops: 123_333_334n,
    token: USDC_TOKEN,
    txHash: "00".repeat(32),
    ledgerClosedAt: new Date("2026-11-11T10:05:00.000Z"),
    ...overrides,
  };
}

interface FakeState {
  orders: PaymentOrder[];
  owners: Map<string, string>;
  idempotency: Map<string, { order: PaymentOrder; input: CreateOrderInput }>;
  events: Map<string, OnchainPayment>;
  calls: string[];
  limited: string[];
  hits: Map<string, number>;
}

interface FakeOptions {
  /** Overrides every route's limit with a smaller one. */
  maxHits?: number;
  billers?: Biller[];
  rates?: { xlmToNgn: number; usdcToNgn: number };
  now?: Date;
  quoteTtlSeconds?: number;
  verify?: (biller: Biller, customerRef: string, meterType: string | null) => Promise<BillVerification>;
  events?: Map<string, OnchainPayment>;
  payResult?: SettlementResult;
  /** What the biller says when asked about an earlier purchase. */
  answer?: SettlementResult;
  canSettle?: (biller: Biller) => boolean;
}

function fakeDeps(opts: FakeOptions = {}): { deps: ApiDeps; state: FakeState } {
  const state: FakeState = {
    orders: [],
    owners: new Map(),
    idempotency: new Map(),
    events: opts.events ?? new Map(),
    calls: [],
    limited: [],
    hits: new Map(),
  };
  const billers = opts.billers ?? [IKEJA, MTN];
  const now = opts.now ?? new Date("2026-11-11T10:00:00.000Z");
  let refCounter = 0;

  const deps: ApiDeps = {
    jwtSecret: JWT_SECRET,
    jwtIssuer: "billsteady-test",
    now: () => now,
    quoteTtlSeconds: opts.quoteTtlSeconds ?? 600,
    maxOrderAmountKobo: 10_000_000,
    expectedTokenAddress: (assetCode) => (assetCode === "XLM" ? XLM_TOKEN : USDC_TOKEN),
    // Unique per call, like the real crypto.getRandomValues-based generator -
    // two orders must never share an order_ref (the DB enforces UNIQUE too).
    generateOrderRef: () => orderRef(++refCounter),
    rateLimit: async (key, limit) => {
      state.limited.push(key);
      const hits = (state.hits.get(key) ?? 0) + 1;
      state.hits.set(key, hits);
      return hits <= Math.min(limit, opts.maxHits ?? Infinity)
        ? { allowed: true, retryAfterSeconds: 0 }
        : { allowed: false, retryAfterSeconds: 37 };
    },
    hasFinding: () => Promise.resolve(false),
    listBillers: async () => billers,
    canSettle: opts.canSettle ?? (() => true),
    getBillerByServiceId: async (id) => billers.find((b) => b.serviceId === id) ?? null,
    verifyBillerCustomer: opts.verify ??
      (async (biller, customerRef) => ({
        customerName: `Verified ${customerRef}`,
        amountKobo: biller.demoAmountKobo,
      })),
    getRates: async () => opts.rates ?? { xlmToNgn: 3500, usdcToNgn: 1500 },
    verifyOnchainPayment: async (txHash) => {
      const event = state.events.get(txHash);
      if (!event) throw new ApiError(400, "transaction not found on-chain", "onchain_verification_failed");
      return { ...event, txHash };
    },

    async createOrder(input: CreateOrderInput): Promise<CreateOrderResult> {
      const existing = state.idempotency.get(input.idempotencyKey);
      if (existing) {
        const same =
          existing.input.userId === input.userId &&
          existing.input.biller.serviceId === input.biller.serviceId &&
          existing.input.customerRef === input.customerRef &&
          existing.input.amountKobo === input.amountKobo &&
          existing.input.assetCode === input.assetCode &&
          existing.input.stellarAddress === input.stellarAddress;
        if (!same) throw new ApiError(409, "idempotency key reused with different terms", "idempotency_conflict");
        return { order: existing.order, created: false };
      }

      const order: PaymentOrder = {
        id: crypto.randomUUID(),
        status: "quote",
        billerServiceId: input.biller.serviceId,
        onchainBillerId: input.biller.onchainBillerId,
        billerName: input.biller.displayName,
        customerRef: input.customerRef,
        amountKobo: input.amountKobo,
        assetCode: input.assetCode,
        assetAmountStroops: input.assetAmountStroops,
        rateNgnPerAsset: input.rateNgnPerAsset,
        orderRefHex: Array.from(input.orderRef).map((b) => b.toString(16).padStart(2, "0")).join(""),
        stellarAddress: input.stellarAddress,
        onchainTxHash: null,
        providerRef: null,
        failureReason: null,
        payerPhone: input.payerPhone,
        meterType: input.meterType,
        token: null,
        units: null,
        refundTxHashes: [],
        createdAt: now.toISOString(),
        expiresAt: input.expiresAt.toISOString(),
      };
      state.orders.push(order);
      state.owners.set(order.id, input.userId);
      state.idempotency.set(input.idempotencyKey, { order, input });
      return { order, created: true };
    },

    async listRequestPayments(watchKey: string, serviceId: string, customerRef: string) {
      const ids = [...state.idempotency.values()].filter((v) => v.input.watchKey === watchKey).map((v) => v.order.id);
      return state.orders.filter((o) =>
        ids.includes(o.id) && o.status !== "quote" && o.billerServiceId === serviceId && o.customerRef === customerRef
      );
    },

    async listOrders(userId: string, limit: number) {
      return state.orders.filter((o) => state.owners.get(o.id) === userId).slice(0, limit);
    },

    async getOrderForUser(orderId: string, userId: string) {
      const order = state.orders.find((o) => o.id === orderId);
      return order && state.owners.get(order.id) === userId ? order : null;
    },

    orchestration: {
      async getOrderByOrderRefHex(hex: string) {
        const order = state.orders.find((o) => o.orderRefHex === hex);
        if (!order) return null;
        return {
          id: order.id,
          status: order.status,
          userId: state.owners.get(order.id) ?? "",
          billerId: order.billerServiceId,
          billerName: order.billerName,
          customerRef: order.customerRef,
          amountKobo: order.amountKobo,
          assetCode: order.assetCode,
          assetAmountStroops: order.assetAmountStroops,
          onchainTxHash: order.onchainTxHash,
          payerPhone: order.payerPhone,
          meterType: order.meterType,
          providerRequestId: "req-1",
        };
      },
      async markOrderFunded(id: string, txHash: string) {
        state.calls.push(`markOrderFunded(${id})`);
        const order = state.orders.find((o) => o.id === id)!;
        order.status = "funded";
        order.onchainTxHash = txHash;
      },
      async markOrderPaying(id: string) {
        state.calls.push(`markOrderPaying(${id})`);
        state.orders.find((o) => o.id === id)!.status = "paying";
      },
      async payViaVtpass(order) {
        state.calls.push(`payViaVtpass(${order.id})`);
        return opts.payResult ?? { providerRef: "stub-provider-ref", receipt: { mode: "stub" } };
      },
      async querySettlement(order) {
        state.calls.push(`querySettlement(${order.id})`);
        return opts.answer ?? { pending: "no answer" };
      },
      async markOrderPaid(id: string, result: VtpassPayResult) {
        state.calls.push(`markOrderPaid(${id})`);
        const order = state.orders.find((o) => o.id === id)!;
        order.status = "paid";
        order.providerRef = result.providerRef;
        order.token = (result.receipt as { token?: string } | null)?.token ?? null;
      },
      async markOrderFailed(id: string, reason: string) {
        state.calls.push(`markOrderFailed(${id})`);
        const order = state.orders.find((o) => o.id === id)!;
        order.status = "failed";
        order.failureReason = reason;
      },
    },
  };

  return { deps, state };
}

async function tokenFor(user: { id: string; address: string }): Promise<string> {
  return await issueSessionJwt({
    userId: user.id,
    stellarAddress: user.address,
    issuer: "billsteady-test",
    secret: JWT_SECRET,
    ttlSeconds: 3600,
  });
}

function apiRequest(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://localhost/functions/v1/api${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
}

async function createOrderFor(
  deps: ApiDeps,
  token: string,
  overrides: Record<string, unknown> = {},
): Promise<PaymentOrder> {
  const res = await handleApiRequest(
    apiRequest("POST", "/payment-orders", {
      token,
      body: {
        billerId: "ikeja-electric",
        customerRef: "04521",
        meterType: "prepaid",
        phone: "0803 123 4567",
        amountKobo: 1850000,
        assetCode: "USDC",
        stellarAddress: USER_A.address,
        idempotencyKey: `key-${crypto.randomUUID()}`,
        ...overrides,
      },
    }),
    deps,
  );
  assert(res.status === 200 || res.status === 201, `expected 200/201, got ${res.status}`);
  return await res.json();
}

Deno.test("routePath: strips the Supabase function prefix, with or without /functions/v1", () => {
  assertEquals(routePath("/functions/v1/api/billers"), "/billers");
  assertEquals(routePath("/api/billers"), "/billers");
  assertEquals(routePath("/billers"), "/billers");
  assertEquals(routePath("/functions/v1/api"), "/");
  // A route that merely contains "api" must not be mangled.
  assertEquals(routePath("/payment-orders/api-thing"), "/payment-orders/api-thing");
});

Deno.test("OPTIONS: CORS preflight succeeds without a token", async () => {
  const { deps } = fakeDeps();
  const res = await handleApiRequest(apiRequest("OPTIONS", "/billers"), deps);
  assertEquals(res.status, 204);
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  assert(res.headers.get("access-control-allow-methods")?.includes("POST"));
});

Deno.test("auth: every route rejects a missing or invalid session", async () => {
  const { deps } = fakeDeps();

  const noToken = await handleApiRequest(apiRequest("GET", "/billers"), deps);
  assertEquals(noToken.status, 401);

  const wrongSecret = await issueSessionJwt({
    userId: USER_A.id,
    stellarAddress: USER_A.address,
    issuer: "x",
    secret: "the-wrong-secret",
    ttlSeconds: 3600,
  });
  const bad = await handleApiRequest(apiRequest("GET", "/billers", { token: wrongSecret }), deps);
  assertEquals(bad.status, 401);
  assertEquals((await bad.json()).code, "unauthorized");
});

Deno.test("GET /billers: returns the catalogue, including both ids", async () => {
  const { deps } = fakeDeps();
  const res = await handleApiRequest(apiRequest("GET", "/billers", { token: await tokenFor(USER_A) }), deps);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.length, 2);
  assertEquals(body[0].serviceId, "ikeja-electric");
  assertEquals(body[0].onchainBillerId, "ikeja_electric");
});

Deno.test("POST /bills/verify: verifies a customer reference against the biller", async () => {
  const { deps } = fakeDeps();
  const res = await handleApiRequest(
    apiRequest("POST", "/bills/verify", {
      token: await tokenFor(USER_A),
      body: { billerId: "ikeja-electric", customerRef: "04521", meterType: "prepaid" },
    }),
    deps,
  );
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.billerName, "Ikeja Electric");
  assertEquals(body.customerRef, "04521");
  assertEquals(body.amountKobo, 500000);
});

Deno.test("POST /bills/verify: unknown biller is a 404, not a VTpass call", async () => {
  let called = false;
  const { deps } = fakeDeps({
    verify: async () => {
      called = true;
      return { customerName: "x", amountKobo: 1 };
    },
  });
  const res = await handleApiRequest(
    apiRequest("POST", "/bills/verify", {
      token: await tokenFor(USER_A),
      body: { billerId: "not-a-biller", customerRef: "1" },
    }),
    deps,
  );
  assertEquals(res.status, 404);
  assertEquals(called, false);
});

Deno.test("POST /payment-orders: the server owns the quote (rate, stroops, order_ref, expiry)", async () => {
  const now = new Date("2026-11-11T10:00:00.000Z");
  const { deps } = fakeDeps({ now, quoteTtlSeconds: 600 });
  const token = await tokenFor(USER_A);

  const res = await handleApiRequest(
    apiRequest("POST", "/payment-orders", {
      token,
      body: {
        billerId: "ikeja-electric",
        customerRef: "04521",
        meterType: "prepaid",
        phone: "0803 123 4567",
        amountKobo: 1850000,
        assetCode: "USDC",
        stellarAddress: USER_A.address,
        idempotencyKey: "order-1",
      },
    }),
    deps,
  );

  assertEquals(res.status, 201);
  const order = await res.json();
  assertEquals(order.status, "quote");
  assertEquals(order.billerServiceId, "ikeja-electric");
  assertEquals(order.onchainBillerId, "ikeja_electric");
  assertEquals(order.rateNgnPerAsset, 1500);
  // ₦18,500 at ₦1,500/USDC = 12.333333... USDC -> 123,333,334 stroops (rounded UP)
  assertEquals(order.assetAmountStroops, "123333334");
  assertEquals(order.orderRefHex, "01".repeat(32));
  assertEquals(order.expiresAt, "2026-11-11T10:10:00.000Z");
});

Deno.test("POST /payment-orders: replaying the same idempotency key returns the same order, 200", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const body = {
    billerId: "ikeja-electric",
    customerRef: "04521",
    meterType: "prepaid",
    phone: "0803 123 4567",
    amountKobo: 1850000,
    assetCode: "USDC",
    stellarAddress: USER_A.address,
    idempotencyKey: "same-key",
  };

  const firstRes = await handleApiRequest(apiRequest("POST", "/payment-orders", { token, body }), deps);
  assertEquals(firstRes.status, 201);
  const first = await firstRes.json();

  const secondRes = await handleApiRequest(apiRequest("POST", "/payment-orders", { token, body }), deps);
  assertEquals(secondRes.status, 200);
  const second = await secondRes.json();

  assertEquals(first.id, second.id);
  assertEquals(state.orders.length, 1);
});

Deno.test("POST /payment-orders: reusing a key with different terms is a 409", async () => {
  const { deps } = fakeDeps();
  const token = await tokenFor(USER_A);
  await createOrderFor(deps, token, { idempotencyKey: "same-key" });

  const res = await handleApiRequest(
    apiRequest("POST", "/payment-orders", {
      token,
      body: {
        billerId: "ikeja-electric",
        customerRef: "04521",
        meterType: "prepaid",
        phone: "0803 123 4567",
        amountKobo: 1850001,
        assetCode: "USDC",
        stellarAddress: USER_A.address,
        idempotencyKey: "same-key",
      },
    }),
    deps,
  );
  assertEquals(res.status, 409);
  assertEquals((await res.json()).code, "idempotency_conflict");
});

Deno.test("POST /payment-orders: rejects bad amounts, assets, addresses and missing idempotency keys", async () => {
  const { deps } = fakeDeps();
  const token = await tokenFor(USER_A);
  const base = {
    billerId: "ikeja-electric",
    customerRef: "04521",
    meterType: "prepaid",
    phone: "0803 123 4567",
    amountKobo: 1850000,
    assetCode: "USDC",
    stellarAddress: USER_A.address,
    idempotencyKey: "k",
  };

  for (const patch of [
    { amountKobo: 0 },
    { amountKobo: -5 },
    { amountKobo: 1.5 },
    { amountKobo: "1850000" },
    { assetCode: "BTC" },
    { stellarAddress: "not-an-address" },
    // A well-formed address that is not the signed-in wallet.
    { stellarAddress: USER_B.address },
    { idempotencyKey: "" },
  ]) {
    const res = await handleApiRequest(
      apiRequest("POST", "/payment-orders", { token, body: { ...base, ...patch } }),
      deps,
    );
    assertEquals(res.status, 400, `expected 400 for ${JSON.stringify(patch)}, got ${res.status}`);
  }
});

Deno.test("GET /payment-orders: only ever returns the caller's own orders", async () => {
  const { deps, state } = fakeDeps();
  const tokenA = await tokenFor(USER_A);
  const tokenB = await tokenFor(USER_B);
  await createOrderFor(deps, tokenA, { idempotencyKey: "a" });
  await createOrderFor(deps, tokenB, { idempotencyKey: "b", stellarAddress: USER_B.address });
  assertEquals(state.orders.length, 2);

  const res = await handleApiRequest(apiRequest("GET", "/payment-orders", { token: tokenA }), deps);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.length, 1);
  assertEquals(body[0].idempotencyKey, undefined); // not leaked
});

Deno.test("POST /:id/onchain-confirmed: verifies the event, then funds BEFORE settling, then marks paid", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "ab".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex, { amountStroops: 123_333_334n }));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );

  assertEquals(res.status, 200);
  const updated = await res.json();
  assertEquals(updated.status, "paid");
  assertEquals(updated.onchainTxHash, txHash);
  assertEquals(updated.providerRef, "stub-provider-ref");
  assertEquals(state.calls, [
    `markOrderFunded(${order.id})`,
    `markOrderPaying(${order.id})`,
    `payViaVtpass(${order.id})`,
    `markOrderPaid(${order.id})`,
  ]);
});

Deno.test("POST /:id/onchain-confirmed: overpayment is accepted (the quote is a floor)", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "cd".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex, { amountStroops: 123_333_334n + 1n }));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(res.status, 200);
  assertEquals((await res.json()).status, "paid");
});

Deno.test("POST /:id/onchain-confirmed: rejects a mismatched order_ref and never settles", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "ef".repeat(32);
  state.events.set(txHash, eventFor("99".repeat(32)));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(res.status, 400);
  assertEquals((await res.json()).code, "order_ref_mismatch");
  assertEquals(state.calls, []);
  assertEquals(order.status, "quote");
});

Deno.test("POST /:id/onchain-confirmed: rejects underpayment, a different payer, biller and asset", async () => {
  const cases: Array<{ patch: Partial<OnchainPayment>; code: string }> = [
    { patch: { amountStroops: 123_333_333n }, code: "underpaid" },
    { patch: { payer: USER_B.address }, code: "payer_mismatch" },
    { patch: { billerId: "mtn" }, code: "biller_mismatch" },
    { patch: { token: XLM_TOKEN }, code: "asset_mismatch" },
  ];

  for (const { patch, code } of cases) {
    const { deps, state } = fakeDeps();
    const token = await tokenFor(USER_A);
    const order = await createOrderFor(deps, token);
    const txHash = "12".repeat(32);
    state.events.set(txHash, eventFor(order.orderRefHex, patch));

    const res = await handleApiRequest(
      apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
      deps,
    );
    assertEquals(res.status, 400, code);
    assertEquals((await res.json()).code, code);
    assertEquals(state.calls, [], code);
  }
});

Deno.test("POST /:id/onchain-confirmed: a duplicate confirmation is idempotent and never pays twice", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "34".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));

  const first = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(first.status, 200);
  const callsAfterFirst = [...state.calls];

  // Second confirmation for the same order: the order is already past
  // `quote`, so it returns its state without re-verifying or re-settling.
  const second = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(second.status, 200);
  assertEquals((await second.json()).status, "paid");
  assertEquals(state.calls, callsAfterFirst);
});

Deno.test("POST /:id/onchain-confirmed: losing the status race returns the winner's order, never settles twice", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "5a".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));

  // Simulate another confirmation winning between this request's read and
  // its conditional UPDATE: the row is no longer `quote`.
  deps.orchestration.markOrderFunded = () => {
    state.calls.push(`markOrderFunded(${order.id})`);
    return Promise.reject(new OrderRaceError(order.id, "funded"));
  };

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );

  assertEquals(res.status, 200);
  // No markOrderPaying / payViaVtpass: the loser must not settle again.
  assertEquals(state.calls, [`markOrderFunded(${order.id})`]);
});

Deno.test("POST /:id/onchain-confirmed: cross-order reuse is caught by order_ref, not a tx-hash lock", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const first = await createOrderFor(deps, token, { idempotencyKey: "one" });
  const second = await createOrderFor(deps, token, { idempotencyKey: "two" });
  const txHash = "56".repeat(32);
  // This tx funded `first` only (one event, first's order_ref).
  state.events.set(txHash, eventFor(first.orderRefHex));

  const ok = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${first.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(ok.status, 200);

  // A second order citing the same tx is no longer 409-rejected: the tx's
  // event carries first's order_ref, not second's, so the order_ref check
  // rejects it. A batched tx (one tx, two pay ops, two order_refs) is legal
  // and would pass; the unguessable order_ref is the guard, not the tx hash.
  const secondRes = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${second.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(secondRes.status, 400);
  assertEquals((await secondRes.json()).code, "order_ref_mismatch");
});

Deno.test("POST /:id/onchain-confirmed: another user's order is indistinguishable from a missing one", async () => {
  const { deps, state } = fakeDeps();
  const order = await createOrderFor(deps, await tokenFor(USER_A));
  const txHash = "78".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, {
      token: await tokenFor(USER_B),
      body: { txHash },
    }),
    deps,
  );
  assertEquals(res.status, 404);
  assertEquals(state.calls, []);
});

Deno.test("POST /:id/onchain-confirmed: a settlement failure is recorded as failed, not paid", async () => {
  const { deps, state } = fakeDeps({ payResult: { error: "biller rejected the payment" } });
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "9a".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(res.status, 200);
  const updated = await res.json();
  assertEquals(updated.status, "failed");
  assertEquals(updated.failureReason, "biller rejected the payment");
  assertEquals(updated.onchainTxHash, txHash);
});

Deno.test("POST /:id/onchain-confirmed: rejects a malformed tx hash and order id", async () => {
  const { deps } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);

  const badHash = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash: "nope" } }),
    deps,
  );
  assertEquals(badHash.status, 400);

  const badId = await handleApiRequest(
    apiRequest("POST", `/payment-orders/not-a-uuid/onchain-confirmed`, {
      token,
      body: { txHash: "ab".repeat(32) },
    }),
    deps,
  );
  assertEquals(badId.status, 400);
});

Deno.test("unknown routes are a 404, not a crash", async () => {
  const { deps } = fakeDeps();
  const res = await handleApiRequest(apiRequest("GET", "/nope", { token: await tokenFor(USER_A) }), deps);
  assertEquals(res.status, 404);
});

Deno.test("ApiError is a real Error subclass (so `instanceof` survives bundling)", () => {
  const err = new ApiError(409, "x", "y");
  assert(err instanceof Error);
  assertEquals(err.status, 409);
  assertEquals(err.code, "y");
});

Deno.test("POST /:id/onchain-confirmed: a payment made after expiry + grace is recorded, never settled, refund owed", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token); // expires 10:10, grace to 10:15
  const txHash = "b1".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex, { ledgerClosedAt: new Date("2026-11-11T10:15:01.000Z") }));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(res.status, 200);
  const updated = await res.json();
  assertEquals(updated.status, "failed");
  assertEquals(updated.onchainTxHash, txHash);
  assert(updated.failureReason.includes("owed a full refund"));
  assertEquals(state.calls, [
    `markOrderFunded(${order.id})`,
    `markOrderPaying(${order.id})`,
    `markOrderFailed(${order.id})`,
  ]);
});

Deno.test("POST /:id/onchain-confirmed: a timely payment confirmed days late still settles", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  deps.now = () => new Date("2026-11-14T10:00:00.000Z");
  const txHash = "b2".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals((await res.json()).status, "paid");
});

Deno.test("POST /:id/onchain-confirmed: a funded order resumes from its recorded payment, not a newly named one", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const { id, orderRefHex } = await createOrderFor(deps, token);
  const recorded = "b3".repeat(32);
  const second = "b4".repeat(32);
  const row = state.orders.find((o) => o.id === id)!;
  row.status = "funded";
  row.onchainTxHash = recorded;
  state.events.set(recorded, eventFor(orderRefHex));
  state.events.set(second, eventFor(orderRefHex, { ledgerClosedAt: new Date("2026-12-01T00:00:00.000Z") }));

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${id}/onchain-confirmed`, { token, body: { txHash: second } }),
    deps,
  );
  const updated = await res.json();
  assertEquals(updated.status, "paid");
  assertEquals(updated.onchainTxHash, recorded);
});

Deno.test("rate limit: over the limit is a 429 the browser can read, and does no work", async () => {
  const { deps, state } = fakeDeps({ maxHits: 1 });
  const token = await tokenFor(USER_A);
  await createOrderFor(deps, token);
  const res = await handleApiRequest(
    apiRequest("POST", "/payment-orders", { token, body: { billerId: "ikeja-electric" } }),
    deps,
  );
  assertEquals(res.status, 429);
  assertEquals((await res.json()).code, "rate_limited");
  assertEquals(res.headers.get("retry-after"), "37");
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  assert(res.headers.get("access-control-expose-headers")?.toLowerCase().includes("retry-after"));
  assertEquals(state.orders.length, 1);
});

Deno.test("rate limit: counted per user and per route group, so confirming is never starved", async () => {
  const { deps } = fakeDeps({ maxHits: 1 });
  const a = await tokenFor(USER_A);
  const verify = (token: string) =>
    handleApiRequest(
      apiRequest("POST", "/bills/verify", { token, body: { billerId: "mtn", customerRef: "08031234567" } }),
      deps,
    ).then((r) => r.status);
  assertEquals(await verify(a), 200);
  assertEquals(await verify(a), 429);
  assertEquals(await verify(await tokenFor(USER_B)), 200);

  const order = await createOrderFor(deps, a);
  const confirm = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token: a, body: { txHash: "nope" } }),
    deps,
  );
  assertEquals(confirm.status, 400, "reached the handler, not the limiter");
});

Deno.test("rate limit: a paid user can retry confirmation many times a minute", async () => {
  const { deps } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  for (let i = 0; i < 100; i++) {
    const res = await handleApiRequest(
      apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash: "cc".repeat(32) } }),
      deps,
    );
    assertEquals((await res.json()).code, "onchain_verification_failed");
  }
});

Deno.test("rate limit: preflights and unauthenticated requests never touch the limiter", async () => {
  const { deps, state } = fakeDeps();
  await handleApiRequest(apiRequest("OPTIONS", "/billers"), deps);
  await handleApiRequest(apiRequest("GET", "/billers"), deps);
  assertEquals(state.limited, []);
});

async function postOrder(deps: ApiDeps, patch: Record<string, unknown>): Promise<Response> {
  return await handleApiRequest(
    apiRequest("POST", "/payment-orders", {
      token: await tokenFor(USER_A),
      body: {
        billerId: "ikeja-electric",
        customerRef: "04521",
        meterType: "prepaid",
        phone: "0803 123 4567",
        amountKobo: 1850000,
        assetCode: "USDC",
        stellarAddress: USER_A.address,
        idempotencyKey: crypto.randomUUID(),
        ...patch,
      },
    }),
    deps,
  );
}

Deno.test("bounds: amounts outside the minimum and maximum are refused in naira", async () => {
  const { deps } = fakeDeps();
  assertEquals((await postOrder(deps, { amountKobo: 5_000 })).status, 201);
  assertEquals((await postOrder(deps, { amountKobo: 10_000_000 })).status, 201);

  const low = await postOrder(deps, { amountKobo: 4_999 });
  assertEquals(low.status, 400);
  assertEquals(await low.json(), { error: "The smallest amount you can pay is ₦50.", code: "invalid_request" });
  const high = await postOrder(deps, { amountKobo: 10_000_001 });
  assertEquals(high.status, 400);
  assertEquals(await high.json(), { error: "The most you can pay at once is ₦100,000.", code: "invalid_request" });
  assertEquals((await postOrder(deps, { amountKobo: Number.MAX_SAFE_INTEGER })).status, 400);
});

Deno.test("bounds: customerRef accepts real-world formats and refuses the rest, on both routes", async () => {
  const { deps } = fakeDeps();
  const verify = async (customerRef: string) =>
    (await handleApiRequest(
      apiRequest("POST", "/bills/verify", {
        token: await tokenFor(USER_A),
        body: { billerId: "ikeja-electric", customerRef, meterType: "prepaid" },
      }),
      deps,
    )).status;
  for (const ok of ["04521", "+234 801 234 5678", "0101-1602-14529", "WAEC/2026/001", " 45012345678 "]) {
    assertEquals([await verify(ok), (await postOrder(deps, { customerRef: ok })).status], [200, 201], ok);
  }
  for (const bad of ["1".repeat(41), "<script>", "0452\n1", "0452\u0000", "٠٤٥٢١", "a;b", "---"]) {
    assertEquals([await verify(bad), (await postOrder(deps, { customerRef: bad })).status], [400, 400], bad);
  }
});

Deno.test("bounds: idempotencyKey is limited in length and characters", async () => {
  const { deps } = fakeDeps();
  assertEquals((await postOrder(deps, { idempotencyKey: "k".repeat(128) })).status, 201);
  for (const bad of ["k".repeat(129), "a b", "a,b", "clé"]) {
    assertEquals((await postOrder(deps, { idempotencyKey: bad })).status, 400, bad);
  }
});

Deno.test("bounds: an oversized body is a 413, whether or not it declares its length", async () => {
  const { deps } = fakeDeps();
  const token = await tokenFor(USER_A);
  const big = JSON.stringify({ billerId: "mtn", customerRef: "0801", junk: "x".repeat(10_000) });
  const url = "http://localhost/functions/v1/api/bills/verify";
  const headers = { authorization: `Bearer ${token}` };
  const streamed = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(big));
      c.close();
    },
  });
  for (const body of [big, streamed]) {
    const res = await handleApiRequest(new Request(url, { method: "POST", headers, body }), deps);
    assertEquals(res.status, 413);
    assertEquals((await res.json()).code, "body_too_large");
  }
});

Deno.test("an unexpected failure says so plainly and leaks nothing", async () => {
  const { deps } = fakeDeps();
  deps.listBillers = () => Promise.reject(new Error("password authentication failed for user postgres"));
  const res = await handleApiRequest(apiRequest("GET", "/billers", { token: await tokenFor(USER_A) }), deps);
  assertEquals(res.status, 500);
  assertEquals(await res.json(), {
    error: "Something went wrong on our side. Please try again in a moment.",
    code: "internal",
  });
});

Deno.test("POST /:id/onchain-confirmed: a late payment B cannot fail an order timely payment A just funded", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const { id, orderRefHex } = await createOrderFor(deps, token);
  const row = state.orders.find((o) => o.id === id)!;
  const a = "c1".repeat(32);
  const b = "c2".repeat(32);
  state.events.set(b, eventFor(orderRefHex, { ledgerClosedAt: new Date("2026-11-11T11:00:00.000Z") }));

  // B's request reads the order as `quote`; A is recorded while B is still
  // being verified on-chain.
  const verify = deps.verifyOnchainPayment;
  deps.getOrderForUser = () => Promise.resolve({ ...row });
  deps.verifyOnchainPayment = async (hash, ref) => {
    const payment = await verify(hash, ref);
    row.status = "funded";
    row.onchainTxHash = a;
    return payment;
  };

  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${id}/onchain-confirmed`, { token, body: { txHash: b } }),
    deps,
  );
  assertEquals(res.status, 200);
  const updated = await res.json();
  assertEquals([updated.status, updated.onchainTxHash], ["funded", a]);
  assertEquals(state.calls, []);
});

Deno.test("POST /:id/onchain-confirmed: a payment under review is a clear 409, never settled", async () => {
  const { deps, state } = fakeDeps();
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "d1".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));
  deps.hasFinding = (id, hash) => Promise.resolve(id === order.id && hash === txHash);
  const res = await handleApiRequest(
    apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
    deps,
  );
  assertEquals(res.status, 409);
  const body = await res.json();
  assertEquals(body.code, "payment_under_review");
  assert(body.error.includes("do not pay again"));
  assertEquals(state.calls, []);
});

// --- settlement details -----------------------------------------------------

const errorOf = async (res: Response) => [res.status, (await res.json()).code];

Deno.test("electricity needs a meter type and a Nigerian phone, before any quote exists", async () => {
  const { deps, state } = fakeDeps();
  for (
    const bad of [
      { meterType: undefined },
      { meterType: "PREPAID" },
      { phone: undefined },
      { phone: "+44 7911 123456" },
      { phone: "0803 123 456" },
      { phone: 8031234567 },
    ]
  ) {
    assertEquals(await errorOf(await postOrder(deps, bad)), [400, "invalid_request"], JSON.stringify(bad));
  }
  assertEquals(state.orders, []);
});

Deno.test("the phone is stored in one form, and never sent back", async () => {
  const { deps, state } = fakeDeps();
  const res = await postOrder(deps, { phone: "+234 803-123-4567" });
  assertEquals(res.status, 201);
  assertEquals(state.orders[0].payerPhone, "2348031234567");
  assert(!(await res.text()).includes("8031234567"));
});

Deno.test("airtime goes to a checked phone number, which is also the contact number", async () => {
  const { deps, state } = fakeDeps();
  assertEquals((await postOrder(deps, { billerId: "mtn", customerRef: "+234 803 123 4567", phone: undefined })).status, 201);
  assertEquals([state.orders[0].customerRef, state.orders[0].payerPhone], ["08031234567", "2348031234567"]);
  assertEquals(await errorOf(await postOrder(deps, { billerId: "mtn", customerRef: "0801" })), [400, "invalid_request"]);
});

Deno.test("a biller we cannot settle is never listed, checked or quoted", async () => {
  const { deps, state } = fakeDeps({ canSettle: (b) => b.category !== "airtime" });
  const token = await tokenFor(USER_A);
  const list = await (await handleApiRequest(apiRequest("GET", "/billers", { token }), deps)).json();
  assertEquals(list.map((b: { serviceId: string }) => b.serviceId), ["ikeja-electric"]);
  const body = { billerId: "mtn", customerRef: "08031234567" };
  assertEquals(
    await errorOf(await handleApiRequest(apiRequest("POST", "/bills/verify", { token, body }), deps)),
    [404, "unknown_biller"],
  );
  assertEquals(await errorOf(await postOrder(deps, body)), [404, "unknown_biller"]);
  assertEquals(state.orders, []);
});

Deno.test("an unclear purchase comes back as paying; asking again delivers the token without buying twice", async () => {
  const opts: FakeOptions = { payResult: { pending: "timeout" } };
  const { deps, state } = fakeDeps(opts);
  const token = await tokenFor(USER_A);
  const order = await createOrderFor(deps, token);
  const txHash = "ab".repeat(32);
  state.events.set(txHash, eventFor(order.orderRefHex));
  const confirm = async () =>
    await (await handleApiRequest(
      apiRequest("POST", `/payment-orders/${order.id}/onchain-confirmed`, { token, body: { txHash } }),
      deps,
    )).json();

  assertEquals((await confirm()).status, "paying");
  assertEquals((await confirm()).status, "paying");
  opts.answer = { providerRef: "p", receipt: { token: "26362054405982757802" } };
  const done = await confirm();
  assertEquals([done.status, done.token], ["paid", "26362054405982757802"]);
  assertEquals(state.calls.filter((c) => c.startsWith("payViaVtpass")).length, 1);
});

// --- ask for light ---------------------------------------------------------

const SECRET = "5e".repeat(32);
const watchKeyOf = async (secret: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
const askStatus = (deps: ApiDeps, body: Record<string, unknown> = {}) =>
  handleApiRequest(
    apiRequest("POST", "/requests/status", {
      body: { secret: SECRET, billerId: "ikeja-electric", customerRef: "04521", ...body },
    }),
    deps,
  );

Deno.test("ask for light: the asker sees the token, and nothing that identifies the payer's wallet", async () => {
  const { deps, state } = fakeDeps();
  const watchKey = await watchKeyOf(SECRET);
  await createOrderFor(deps, await tokenFor(USER_A), { watchKey });
  // A price that was only looked at is not a payment.
  assertEquals(await (await askStatus(deps)).json(), { payments: [] });

  Object.assign(state.orders[0], { status: "paid", token: "1234", units: "9 kWh", onchainTxHash: "ab".repeat(32) });
  const res = await askStatus(deps);
  assertEquals(res.status, 200);
  const text = await res.text();
  const [payment] = JSON.parse(text).payments;
  assertEquals(Object.keys(payment).sort(), ["amountKobo", "createdAt", "status", "token", "units"]);
  assertEquals(payment.token, "1234");
  for (const secret of [USER_A.address, "ab".repeat(32), "2348031234567", watchKey]) assert(!text.includes(secret));
});

Deno.test("ask for light: the key in the link, another meter, or another secret opens nothing", async () => {
  const { deps, state } = fakeDeps();
  const watchKey = await watchKeyOf(SECRET);
  await createOrderFor(deps, await tokenFor(USER_A), { watchKey });
  Object.assign(state.orders[0], { status: "paid", token: "1234" });
  for (const body of [{ secret: watchKey }, { secret: "77".repeat(32) }, { customerRef: "999" }, { billerId: "mtn" }]) {
    assertEquals(await (await askStatus(deps, body)).json(), { payments: [] });
  }
  for (const secret of ["", "short", 5, null, "5E".repeat(32), ["5e".repeat(32)]]) {
    assertEquals((await askStatus(deps, { secret })).status, 400);
  }
});

Deno.test("ask for light: a second relative is stopped, unless the first payment bought nothing", async () => {
  const { deps, state } = fakeDeps();
  const watchKey = await watchKeyOf(SECRET);
  const first = await createOrderFor(deps, await tokenFor(USER_A), { watchKey });
  const second = async (extra: Record<string, unknown> = {}) =>
    await handleApiRequest(
      apiRequest("POST", "/payment-orders", {
        token: await tokenFor(USER_B),
        body: {
          billerId: "ikeja-electric", customerRef: "04521", meterType: "prepaid", phone: "0803 123 4567",
          amountKobo: 500000, assetCode: "XLM", stellarAddress: USER_B.address,
          idempotencyKey: crypto.randomUUID(), watchKey, ...extra,
        },
      }),
      deps,
    );
  for (const status of ["funded", "paying", "paid"] as const) {
    state.orders.find((o) => o.id === first.id)!.status = status;
    const res = await second();
    assertEquals(res.status, 409);
    assertEquals((await res.json()).code, "request_already_paid");
  }
  // Someone who pays a different meter with this key blocks nobody.
  assertEquals((await second({ customerRef: "777" })).status, 201);
  for (const status of ["failed", "refunded"] as const) {
    state.orders.find((o) => o.id === first.id)!.status = status;
    assertEquals((await second()).status, 201);
  }
  assertEquals((await second({ watchKey: "nonsense" })).status, 400);
});

Deno.test("ask for light: public routes list only electricity, are rate limited, and open nothing else", async () => {
  const { deps, state } = fakeDeps();
  const list = await handleApiRequest(apiRequest("GET", "/requests/billers"), deps);
  assertEquals(await list.json(), [{ serviceId: "ikeja-electric", displayName: "Ikeja Electric" }]);
  for (const [method, path] of [["GET", "/requests"], ["GET", "/requests/status"], ["POST", "/requests/billers"], ["GET", "/requests/../payment-orders"], ["GET", "/billers"], ["GET", "/payment-orders"]]) {
    const { status } = await handleApiRequest(apiRequest(method, path), deps);
    assert(status === 404 || status === 401, `${method} ${path} gave ${status}`);
  }

  const limited = fakeDeps({ maxHits: 1 });
  assertEquals((await askStatus(limited.deps)).status, 200);
  assertEquals((await askStatus(limited.deps)).status, 429);
  assert(!limited.state.limited.some((key) => key.includes(SECRET)), "the secret must not be stored as a counter key");
  assertEquals(state.calls, []);
});
