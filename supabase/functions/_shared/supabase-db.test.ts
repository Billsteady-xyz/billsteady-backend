import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { ApiError, type CreateOrderInput } from "./api-handler.ts";
import { OrderRaceError } from "./errors.ts";
import { createApiStore, createReconcileStore, type PaymentOrderDbRow } from "./supabase-db.ts";
import { PostgrestError, type PostgrestClient } from "./supabase-rest.ts";

interface RecordedCall {
  method: "select" | "insert" | "update";
  table: string;
  params: Record<string, unknown>;
  body?: unknown;
}

type Responder = (call: RecordedCall) => unknown[] | Promise<unknown[]>;

function fakeClient(responses: Partial<Record<RecordedCall["method"], Responder>> = {}) {
  const calls: RecordedCall[] = [];

  const client: PostgrestClient = {
    async select<T>(table: string, params = {}) {
      const call: RecordedCall = { method: "select", table, params: params as Record<string, unknown> };
      calls.push(call);
      return ((await responses.select?.(call)) ?? []) as T[];
    },
    async insert<T>(table: string, rows: unknown, opts = {}) {
      const call: RecordedCall = {
        method: "insert",
        table,
        params: { ...opts },
        body: rows,
      };
      calls.push(call);
      return ((await responses.insert?.(call)) ?? []) as T[];
    },
    async update<T>(table: string, params: Record<string, unknown>, patch: unknown) {
      const call: RecordedCall = { method: "update", table, params, body: patch };
      calls.push(call);
      return ((await responses.update?.(call)) ?? []) as T[];
    },
    rpc<T>(fn: string) {
      return Promise.resolve((fn === "count_open_payment_issues" ? 3 : null) as T);
    },
  };

  return { client, calls };
}

const USER_ID = "11111111-1111-4111-8111-111111111111";
const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function orderRow(overrides: Partial<PaymentOrderDbRow> = {}): PaymentOrderDbRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    user_id: USER_ID,
    status: "quote",
    biller_service_id: "ikeja-electric",
    onchain_biller_id: "ikeja_electric",
    biller_name: "Ikeja Electric",
    customer_ref: "04521",
    amount_kobo: 1850000,
    asset_code: "USDC",
    asset_amount_stroops_text: "123333334",
    rate_ngn_per_asset: 1500,
    order_ref_hex: "11".repeat(32),
    stellar_address: ADDRESS,
    onchain_tx_hash: null,
    provider_ref: null,
    failure_reason: null,
    payer_phone: "2348031234567",
    meter_type: "prepaid",
    provider_request_id: null,
    receipt_token: null,
    receipt_units: null,
    refunds: [],
    created_at: "2026-11-11T10:00:00.000Z",
    expires_at: "2026-11-11T10:10:00.000Z",
    ...overrides,
  };
}

const BILLER = {
  serviceId: "ikeja-electric",
  onchainBillerId: "ikeja_electric",
  category: "electricity" as const,
  displayName: "Ikeja Electric",
  customerRefLabel: "Meter number",
  demoAmountKobo: 500000,
};

function createInput(overrides: Partial<CreateOrderInput> = {}): CreateOrderInput {
  return {
    userId: USER_ID,
    biller: BILLER,
    customerRef: "04521",
    payerPhone: "2348031234567",
    meterType: "prepaid",
    amountKobo: 1850000,
    assetCode: "USDC",
    assetAmountStroops: 123333334n,
    rateNgnPerAsset: 1500,
    orderRef: new Uint8Array(32).fill(0x11),
    idempotencyKey: "key-1",
    stellarAddress: ADDRESS,
    expiresAt: new Date("2026-11-11T10:10:00.000Z"),
    watchKey: null,
    ...overrides,
  };
}

const NO_PAY = {
  payViaVtpass: () => Promise.resolve({ providerRef: "unused", receipt: null }),
  querySettlement: () => Promise.resolve({ pending: "unused" }),
};

Deno.test("listBillers: active only, ordered, and maps snake_case rows", async () => {
  const { client, calls } = fakeClient({
    select: () => [{
      service_id: "ikeja-electric",
      onchain_biller_id: "ikeja_electric",
      category: "electricity",
      display_name: "Ikeja Electric",
      customer_ref_label: "Meter number",
      demo_amount_kobo: 500000,
    }],
  });
  const store = createApiStore(client, NO_PAY);

  const billers = await store.listBillers();
  assertEquals(billers, [BILLER]);
  assertEquals(calls[0].table, "billers");
  assertEquals(calls[0].params.active, "eq.true");
  assert(String(calls[0].params.order).includes("display_name.asc"));
});

Deno.test("getBillerByServiceId: returns null for an unknown or inactive biller", async () => {
  const { client } = fakeClient({ select: () => [] });
  const store = createApiStore(client, NO_PAY);
  assertEquals(await store.getBillerByServiceId("nope"), null);
});

Deno.test("createOrder: sends bytea hex, stroops as text, and provider=vtpass", async () => {
  const { client, calls } = fakeClient({
    insert: () => [orderRow()],
  });
  const store = createApiStore(client, NO_PAY);

  const result = await store.createOrder(createInput());
  assertEquals(result.created, true);
  assertEquals(result.order.assetAmountStroops, 123333334n);
  assertEquals(result.order.orderRefHex, "11".repeat(32));

  assertEquals(calls[0].table, "payment_orders");
  const row = calls[0].body as Record<string, unknown>;
  assertEquals(row.order_ref, `\\x${"11".repeat(32)}`);
  // A JS number here could lose precision for large amounts.
  assertEquals(row.asset_amount_stroops, "123333334");
  assertEquals(row.provider, "vtpass");
  assertEquals(row.status, "quote");
  assertEquals(row.amount_kobo, 1850000);
});

Deno.test("createOrder: asks the insert to return the same aliased columns toPaymentOrder reads", async () => {
  // Without select=, PostgREST returns raw columns: no
  // asset_amount_stroops_text, so BigInt(undefined) threw and every new
  // quote 500'd on the live project (the order row was still written).
  const { client, calls } = fakeClient({ insert: () => [orderRow()] });
  const store = createApiStore(client, NO_PAY);

  await store.createOrder(createInput());

  const select = String(calls[0].params.select ?? "");
  assert(select.includes("asset_amount_stroops_text:asset_amount_stroops::text"), `select was: ${select}`);
  assert(select.split(",").includes("order_ref_hex"), `select was: ${select}`);
});

Deno.test("createOrder: a unique violation replays the original order when the terms match", async () => {
  let inserted = false;
  const { client, calls } = fakeClient({
    insert: () => {
      inserted = true;
      throw new PostgrestError(409, { code: "23505" }, "duplicate key");
    },
    select: () => [orderRow()],
  });
  const store = createApiStore(client, NO_PAY);

  const result = await store.createOrder(createInput());
  assert(inserted);
  assertEquals(result.created, false);
  assertEquals(result.order.id, orderRow().id);
  // The replay must be scoped to the requesting user, not just the key.
  assertEquals(calls[1].params.idempotency_key, "eq.key-1");
  assertEquals(calls[1].params.user_id, `eq.${USER_ID}`);
});

Deno.test("createOrder: reusing an idempotency key with different terms is a 409", async () => {
  const { client } = fakeClient({
    insert: () => {
      throw new PostgrestError(409, { code: "23505" }, "duplicate key");
    },
    select: () => [orderRow()],
  });
  const store = createApiStore(client, NO_PAY);

  const err = await assertRejects(
    () => store.createOrder(createInput({ amountKobo: 999 })),
    ApiError,
  );
  assertEquals((err as ApiError).status, 409);
  assertEquals((err as ApiError).code, "idempotency_conflict");
});

Deno.test("createOrder: a non-unique database error is not swallowed", async () => {
  const { client } = fakeClient({
    insert: () => {
      throw new PostgrestError(400, { code: "23503" }, "foreign key violation");
    },
  });
  const store = createApiStore(client, NO_PAY);
  await assertRejects(() => store.createOrder(createInput()), PostgrestError);
});

Deno.test("getOrderForUser: scopes by both id and user_id", async () => {
  const { client, calls } = fakeClient({ select: () => [orderRow()] });
  const store = createApiStore(client, NO_PAY);

  const order = await store.getOrderForUser(orderRow().id, USER_ID);
  assertEquals(order?.id, orderRow().id);
  assertEquals(calls[0].params.id, `eq.${orderRow().id}`);
  assertEquals(calls[0].params.user_id, `eq.${USER_ID}`);
});

Deno.test("listOrders: only the caller's orders, newest first, capped", async () => {
  const { client, calls } = fakeClient({ select: () => [orderRow()] });
  const store = createApiStore(client, NO_PAY);

  const orders = await store.listOrders(USER_ID, 50);
  assertEquals(orders.length, 1);
  assertEquals(calls[0].params.user_id, `eq.${USER_ID}`);
  assertEquals(calls[0].params.order, "created_at.desc");
  assertEquals(calls[0].params.limit, 50);
  assertEquals(calls[0].params.status, "neq.quote", "unpaid quotes must not crowd out payments");
});

Deno.test("orchestration: getOrderByOrderRefHex returns the VTpass service id, not the on-chain id", async () => {
  const { client, calls } = fakeClient({ select: () => [orderRow({ onchain_tx_hash: "ab".repeat(32) })] });
  const store = createApiStore(client, NO_PAY);

  const row = await store.orchestration.getOrderByOrderRefHex("11".repeat(32));
  assertEquals(row?.onchainTxHash, "ab".repeat(32));
  assertEquals(row?.billerId, "ikeja-electric");
  assertEquals(row?.assetAmountStroops, 123333334n);
  assertEquals(calls[0].params.order_ref_hex, `eq.${"11".repeat(32)}`);
});

Deno.test("orchestration: getOrderByOrderRefHex returns null when nothing matches", async () => {
  const { client } = fakeClient({ select: () => [] });
  const store = createApiStore(client, NO_PAY);
  assertEquals(await store.orchestration.getOrderByOrderRefHex("ff".repeat(32)), null);
});

Deno.test("markOrderFunded: conditional on status=quote, and a lost race throws OrderRaceError", async () => {
  const { client, calls } = fakeClient({ update: () => [{ id: orderRow().id }] });
  const store = createApiStore(client, NO_PAY);

  await store.orchestration.markOrderFunded(orderRow().id, "ab".repeat(32));
  assertEquals(calls[0].table, "payment_orders");
  assertEquals(calls[0].params, { id: `eq.${orderRow().id}`, status: "eq.quote" });
  assertEquals((calls[0].body as Record<string, unknown>).status, "funded");
  assertEquals((calls[0].body as Record<string, unknown>).onchain_tx_hash, "ab".repeat(32));

  const losing = createApiStore(fakeClient({ update: () => [] }).client, NO_PAY);
  await assertRejects(
    () => losing.orchestration.markOrderFunded(orderRow().id, "ab".repeat(32)),
    OrderRaceError,
  );
});

Deno.test("markOrderPaid: records the provider ref and receipt, conditional on paying", async () => {
  const { client, calls } = fakeClient({ update: () => [{ id: orderRow().id }] });
  const store = createApiStore(client, NO_PAY);

  await store.orchestration.markOrderPaid(orderRow().id, {
    providerRef: "vtpass-123",
    receipt: { token: "abc" },
  });

  assertEquals(calls[0].params.status, "eq.paying");
  assertEquals(calls[0].body, {
    status: "paid",
    provider_ref: "vtpass-123",
    receipt: { token: "abc" },
  });
});

Deno.test("markOrderFailed: records a reason and never moves to paid", async () => {
  const { client, calls } = fakeClient({ update: () => [{ id: orderRow().id }] });
  const store = createApiStore(client, NO_PAY);

  await store.orchestration.markOrderFailed(orderRow().id, "biller rejected the payment");
  assertEquals(calls[0].params.status, "eq.paying");
  assertEquals((calls[0].body as Record<string, unknown>).status, "failed");
  assertEquals((calls[0].body as Record<string, unknown>).failure_reason, "biller rejected the payment");
});

Deno.test("payViaVtpass is the injected implementation, called with the order row", async () => {
  const { client } = fakeClient({
    select: () => [orderRow()],
  });
  let paidOrderId: string | undefined;
  const store = createApiStore(client, {
    ...NO_PAY,
    payViaVtpass(order) {
      paidOrderId = order.id;
      return Promise.resolve({ providerRef: "x", receipt: null });
    },
  });

  const row = await store.orchestration.getOrderByOrderRefHex("11".repeat(32));
  await store.orchestration.payViaVtpass(row!);
  assertEquals(paidOrderId, orderRow().id);
});

Deno.test("settlement details: written on create, saved with paying, and the token read back", async () => {
  const { client, calls } = fakeClient({
    insert: () => [orderRow({ receipt_token: "1234", receipt_units: "79.9 kWh" })],
    update: () => [{ id: "x" }],
  });
  const store = createApiStore(client, NO_PAY);
  const { order } = await store.createOrder(createInput());
  await store.orchestration.markOrderPaying("x", "202612300900abc");
  const inserted = calls[0].body as Record<string, unknown>;
  assertEquals([inserted.payer_phone, inserted.meter_type], ["2348031234567", "prepaid"]);
  assertEquals([order.token, order.units], ["1234", "79.9 kWh"]);
  assertEquals(calls[1].params.status, "eq.funded");
  assertEquals(calls[1].body, { status: "paying", provider_request_id: "202612300900abc" });
});

Deno.test("createOrder: the same key with another phone or meter type is a different payment", async () => {
  for (const change of [{ payerPhone: "2348099999999" }, { meterType: "postpaid" as const }]) {
    const { client } = fakeClient({
      insert: () => {
        throw new PostgrestError(409, { code: "23505" }, "duplicate key");
      },
      select: () => [orderRow()],
    });
    const err = await assertRejects(() => createApiStore(client, NO_PAY).createOrder(createInput(change)), ApiError);
    assertEquals(err.code, "idempotency_conflict");
  }
});

Deno.test("a refund's transaction reaches the order", async () => {
  const { client, calls } = fakeClient({
    select: () => [orderRow({ status: "refunded", refunds: [{ refund_tx_hash: "ab" }] })],
  });
  const [order] = await createApiStore(client, NO_PAY).listOrders(USER_ID, 50);
  assertEquals(order.refundTxHashes, ["ab"]);
  assert(String(calls[0].params.select).includes("refunds(refund_tx_hash)"));
});

Deno.test("a request's payments are looked up by key, biller and meter, never as mere quotes", async () => {
  const { client, calls } = fakeClient({ insert: () => [orderRow()], select: () => [orderRow({ status: "paid" })] });
  const store = createApiStore(client, NO_PAY);
  await store.createOrder(createInput({ watchKey: "ab".repeat(32) }));
  assertEquals((calls[0].body as Record<string, unknown>).watch_key, "ab".repeat(32));
  await store.listRequestPayments("ab".repeat(32), "ikeja-electric", "04521");
  const { params } = calls[1];
  assertEquals(params.watch_key, `eq.${"ab".repeat(32)}`);
  assertEquals(params.biller_service_id, "eq.ikeja-electric");
  assertEquals(params.customer_ref, "eq.04521");
  assertEquals(params.status, "neq.quote");
});

// --- createReconcileStore ---------------------------------------------------

Deno.test("reconcile store: looks orders up by ref in bounded batches", async () => {
  const { client, calls } = fakeClient({ select: () => [orderRow()] });
  const refs = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(64, "0"));
  const orders = await createReconcileStore(client, "CROUTER").getOrdersByRefs(refs);
  assertEquals(calls.length, 3);
  assertEquals(calls[0].params.order_ref_hex, `in.(${refs.slice(0, 50).join(",")})`);
  assertEquals(orders.length, 3);
  assertEquals(orders[0].assetAmountStroops, 123333334n);
});

Deno.test("reconcile store: no refs means no query", async () => {
  const { client, calls } = fakeClient();
  assertEquals(await createReconcileStore(client, "CROUTER").getOrdersByRefs([]), []);
  assertEquals(calls.length, 0);
});

Deno.test("reconcile store: funded and stuck-paying lists filter by status and age, oldest first", async () => {
  const { client, calls } = fakeClient({
    select: (call) =>
      call.params.status === "eq.paying" ? [{ id: "x", updated_at: "2026-11-11T10:00:00Z", onchain_tx_hash: "h" }] : [],
  });
  const store = createReconcileStore(client, "CROUTER");
  const cutoff = new Date("2026-11-11T11:50:00.000Z");
  await store.listFundedOrders(cutoff);
  const stuck = await store.listStuckPaying(cutoff);
  assertEquals(calls[0].params.status, "eq.funded");
  assertEquals(calls[0].params.updated_at, "lt.2026-11-11T11:50:00.000Z");
  assertEquals(calls[0].params.order, "updated_at.asc");
  assertEquals(calls[1].params.updated_at, "lt.2026-11-11T11:50:00.000Z");
  assertEquals(stuck, [{ id: "x", updatedAt: "2026-11-11T10:00:00Z", onchainTxHash: "h" }]);
});

Deno.test("reconcile store: a finding is inserted once and never overwrites the existing row", async () => {
  const { client, calls } = fakeClient();
  const store = createReconcileStore(client, "CROUTER");
  await store.recordFinding({
    kind: "duplicate_payment",
    orderId: "o",
    txHash: "ab",
    payer: "G",
    token: "C",
    amountStroops: 12345678901234567890n,
    reason: "r",
  });
  assertEquals(calls[0].table, "payment_findings");
  assertEquals(calls[0].params.onConflict, "order_id,tx_hash,kind,token");
  assertEquals(calls[0].params.resolution, "ignore-duplicates");
  assertEquals(calls[0].body, {
    kind: "duplicate_payment",
    order_id: "o",
    tx_hash: "ab",
    payer: "G",
    token: "C",
    amount_stroops: "12345678901234567890",
    reason: "r",
  });
  assertEquals(await store.countOpenIssues(), 3);
});

Deno.test("reconcile store: the cursor is one row per router", async () => {
  const { client, calls } = fakeClient({ select: () => [{ cursor: "c1" }] });
  const store = createReconcileStore(client, "CROUTER");
  assertEquals(await store.loadCursor(), "c1");
  assertEquals([calls[0].table, calls[0].params.router_contract_id], ["reconcile_state", "eq.CROUTER"]);
  await store.saveCursor("c2");
  assertEquals(calls[1].params.onConflict, "router_contract_id");
  assertEquals(calls[1].params.resolution, "merge-duplicates");
  const body = calls[1].body as Record<string, unknown>;
  assertEquals([body.router_contract_id, body.cursor], ["CROUTER", "c2"]);
  assert(Number.isFinite(Date.parse(String(body.updated_at))));
  assertEquals(await createReconcileStore(fakeClient().client, "CROUTER").loadCursor(), null);
});

Deno.test("store: hasFinding looks at every finding for that payment, resolved or not", async () => {
  const { client, calls } = fakeClient({ select: () => [{ id: 1 }] });
  assertEquals(await createApiStore(client, NO_PAY).hasFinding("o", "h"), true);
  assertEquals(calls[0].table, "payment_findings");
  assertEquals(calls[0].params, { select: "id", order_id: "eq.o", tx_hash: "eq.h", limit: 1 });
  assertEquals(await createApiStore(fakeClient().client, NO_PAY).hasFinding("o", "h"), false);
});

Deno.test("reconcile store: a scan gap is inserted once per router and range", async () => {
  const { client, calls } = fakeClient();
  await createReconcileStore(client, "CROUTER").recordScanGap({
    kind: "malformed_events",
    fromLedger: 5,
    toLedger: 7,
    eventCount: 2,
    txHashes: ["ab"],
  });
  assertEquals(calls[0].table, "scan_gaps");
  assertEquals(calls[0].params.onConflict, "router_contract_id,kind,from_ledger,to_ledger,tx_hashes");
  assertEquals(calls[0].params.resolution, "ignore-duplicates");
  assertEquals(calls[0].body, {
    router_contract_id: "CROUTER",
    kind: "malformed_events",
    from_ledger: 5,
    to_ledger: 7,
    event_count: 2,
    tx_hashes: ["ab"],
  });
});
