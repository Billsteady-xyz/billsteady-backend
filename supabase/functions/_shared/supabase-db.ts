// PostgREST-backed implementation of the API's storage interfaces.
//
// The HTTP handler (api-handler.ts) and the orchestrator
// (payment-orchestration.ts) are deliberately pure with respect to the
// outside world - everything they need is injected. This file is the real
// implementation of that injection point, and the only place in the API
// path that talks to Postgres.
//
// Two details that are easy to get wrong and are therefore explicit here:
//
//   1. `asset_amount_stroops` is numeric(38,0). PostgREST serializes
//      numeric as a JSON number, and JSON numbers are IEEE-754 doubles, so
//      a large amount could silently lose precision. Every select casts it
//      to text and this file parses it with BigInt. Same for the insert:
//      the value is sent as a string, never a JS number.
//   2. Every status transition is a conditional UPDATE
//      (`where id = ... and status = <expected from>`). If the UPDATE
//      matches zero rows, another confirmation won the race, so this
//      throws OrderRaceError rather than writing a status the state
//      machine did not authorise.
import {
  type ApiStore,
  type AssetCode,
  type Biller,
  type CreateOrderInput,
  type CreateOrderResult,
  type PaymentOrder,
  ApiError,
} from "./api-handler.ts";
import { OrderRaceError } from "./errors.ts";
import type { OrchestrationDeps, PaymentOrderRow, SettlementResult, VtpassPayResult } from "./payment-orchestration.ts";
import type { ReconcileDeps } from "./reconcile.ts";
import type { PaymentOrderStatus } from "./payment-order-state-machine.ts";
import { type PostgrestClient, isUniqueViolation } from "./supabase-rest.ts";

/** Database row shape for `public.payment_orders` after 0005. */
export interface PaymentOrderDbRow {
  id: string;
  user_id: string;
  status: PaymentOrderStatus;
  biller_service_id: string;
  onchain_biller_id: string;
  biller_name: string;
  customer_ref: string;
  amount_kobo: number;
  asset_code: AssetCode;
  /** Cast to text in the select, see the file header. */
  asset_amount_stroops_text: string;
  rate_ngn_per_asset: number;
  order_ref_hex: string;
  stellar_address: string;
  onchain_tx_hash: string | null;
  provider_ref: string | null;
  failure_reason: string | null;
  payer_phone: string | null;
  meter_type: PaymentOrder["meterType"];
  provider_request_id: string | null;
  receipt_token: string | null;
  receipt_units: string | null;
  refunds: Array<{ refund_tx_hash: string }>;
  created_at: string;
  expires_at: string;
}

interface BillerDbRow {
  service_id: string;
  onchain_biller_id: string;
  category: Biller["category"];
  display_name: string;
  customer_ref_label: string;
  demo_amount_kobo: number | null;
}

// Everything the API needs, with bigint-y columns cast to text so they
// survive PostgREST's JSON encoding. Kept in one constant so every select
// path (list, get, lookup by ref/tx) returns the same shape.
const ORDER_COLUMNS = [
  "id",
  "user_id",
  "status",
  "biller_service_id",
  "onchain_biller_id",
  "biller_name",
  "customer_ref",
  "amount_kobo",
  "asset_code",
  "asset_amount_stroops_text:asset_amount_stroops::text",
  "rate_ngn_per_asset",
  "order_ref_hex",
  "stellar_address",
  "onchain_tx_hash",
  "provider_ref",
  "failure_reason",
  "payer_phone",
  "meter_type",
  "provider_request_id",
  "receipt_token:receipt->>token",
  "receipt_units:receipt->>units",
  "refunds(refund_tx_hash)",
  "created_at",
  "expires_at",
].join(",");

const BILLER_COLUMNS = [
  "service_id",
  "onchain_biller_id",
  "category",
  "display_name",
  "customer_ref_label",
  "demo_amount_kobo",
].join(",");

function toPaymentOrder(row: PaymentOrderDbRow): PaymentOrder {
  return {
    id: row.id,
    status: row.status,
    billerServiceId: row.biller_service_id,
    onchainBillerId: row.onchain_biller_id,
    billerName: row.biller_name,
    customerRef: row.customer_ref,
    amountKobo: Number(row.amount_kobo),
    assetCode: row.asset_code,
    assetAmountStroops: BigInt(row.asset_amount_stroops_text),
    rateNgnPerAsset: Number(row.rate_ngn_per_asset),
    orderRefHex: row.order_ref_hex,
    stellarAddress: row.stellar_address,
    onchainTxHash: row.onchain_tx_hash,
    providerRef: row.provider_ref,
    failureReason: row.failure_reason,
    payerPhone: row.payer_phone,
    meterType: row.meter_type,
    token: row.receipt_token,
    units: row.receipt_units,
    refundTxHashes: row.refunds.map((r) => r.refund_tx_hash),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function toBiller(row: BillerDbRow): Biller {
  return {
    serviceId: row.service_id,
    onchainBillerId: row.onchain_biller_id,
    category: row.category,
    displayName: row.display_name,
    customerRefLabel: row.customer_ref_label,
    demoAmountKobo: row.demo_amount_kobo === null ? null : Number(row.demo_amount_kobo),
  };
}

function toOrderRow(row: PaymentOrderDbRow): PaymentOrderRow {
  return {
    id: row.id,
    status: row.status,
    userId: row.user_id,
    billerId: row.biller_service_id,
    billerName: row.biller_name,
    customerRef: row.customer_ref,
    amountKobo: Number(row.amount_kobo),
    assetCode: row.asset_code,
    assetAmountStroops: BigInt(row.asset_amount_stroops_text),
    onchainTxHash: row.onchain_tx_hash,
    payerPhone: row.payer_phone,
    meterType: row.meter_type,
    providerRequestId: row.provider_request_id,
  };
}

/** bytea is sent to PostgREST in its hex input format, e.g. "\\x2a2a...". */
function byteaHex(bytes: Uint8Array): string {
  return `\\x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface ApiStoreOptions {
  /**
   * Settles a funded order with VTpass. Injected rather than imported so
   * that the live/stub decision (and the "no sandbox account yet" refusal)
   * lives in the composition root, and so tests never need a network.
   */
  payViaVtpass: (order: PaymentOrderRow) => Promise<SettlementResult>;
  querySettlement: (order: PaymentOrderRow) => Promise<SettlementResult>;
}

export function createApiStore(client: PostgrestClient, opts: ApiStoreOptions): ApiStore {
  async function findOrderByIdempotencyKey(key: string, userId: string): Promise<PaymentOrder | null> {
    const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
      select: ORDER_COLUMNS,
      idempotency_key: `eq.${key}`,
      user_id: `eq.${userId}`,
      limit: 1,
    });
    return rows.length > 0 ? toPaymentOrder(rows[0]) : null;
  }

  /**
   * Conditional status UPDATE. `from` is what the caller's state machine
   * said the row was; matching on it (not just the id) is what prevents a
   * second worker from applying a transition twice or moving a row
   * backward.
   */
  async function transitionOrder(
    orderId: string,
    from: PaymentOrderStatus,
    to: PaymentOrderStatus,
    patch: Record<string, unknown> = {},
  ): Promise<void> {
    const rows = await client.update<{ id: string }>(
      "payment_orders",
      { id: `eq.${orderId}`, status: `eq.${from}` },
      { status: to, ...patch },
    );
    if (rows.length === 0) throw new OrderRaceError(orderId, to);
  }

  const orchestration: OrchestrationDeps = {
    async getOrderByOrderRefHex(orderRefHex: string) {
      const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
        select: ORDER_COLUMNS,
        order_ref_hex: `eq.${orderRefHex}`,
        limit: 1,
      });
      return rows.length === 0 ? null : toOrderRow(rows[0]);
    },

    async markOrderFunded(orderId: string, onchainTxHash: string) {
      await transitionOrder(orderId, "quote", "funded", { onchain_tx_hash: onchainTxHash });
    },

    async markOrderPaying(orderId: string, providerRequestId: string) {
      await transitionOrder(orderId, "funded", "paying", { provider_request_id: providerRequestId });
    },

    async markOrderPaid(orderId: string, result: VtpassPayResult) {
      await transitionOrder(orderId, "paying", "paid", {
        provider_ref: result.providerRef,
        receipt: result.receipt,
      });
    },

    async markOrderFailed(orderId: string, reason: string) {
      await transitionOrder(orderId, "paying", "failed", { failure_reason: reason });
    },

    payViaVtpass: opts.payViaVtpass,
    querySettlement: opts.querySettlement,
  };

  return {
    async listBillers() {
      const rows = await client.select<BillerDbRow>("billers", {
        select: BILLER_COLUMNS,
        active: "eq.true",
        order: "category.asc,display_name.asc",
      });
      return rows.map(toBiller);
    },

    async getBillerByServiceId(serviceId: string) {
      const rows = await client.select<BillerDbRow>("billers", {
        select: BILLER_COLUMNS,
        service_id: `eq.${serviceId}`,
        active: "eq.true",
        limit: 1,
      });
      return rows.length > 0 ? toBiller(rows[0]) : null;
    },

    async createOrder(input: CreateOrderInput): Promise<CreateOrderResult> {
      const row = {
        user_id: input.userId,
        biller_service_id: input.biller.serviceId,
        onchain_biller_id: input.biller.onchainBillerId,
        biller_name: input.biller.displayName,
        customer_ref: input.customerRef,
        payer_phone: input.payerPhone,
        meter_type: input.meterType,
        amount_kobo: input.amountKobo,
        provider: "vtpass",
        idempotency_key: input.idempotencyKey,
        status: "quote",
        stellar_address: input.stellarAddress,
        asset_code: input.assetCode,
        order_ref: byteaHex(input.orderRef),
        asset_amount_stroops: input.assetAmountStroops.toString(),
        rate_ngn_per_asset: input.rateNgnPerAsset,
        expires_at: input.expiresAt.toISOString(),
        watch_key: input.watchKey,
      };

      try {
        // A plain insert, deliberately not an upsert: an idempotent replay
        // must return the *original* order (including its original rate),
        // not silently overwrite it with the caller's new terms.
        const inserted = await client.insert<PaymentOrderDbRow>("payment_orders", row, { select: ORDER_COLUMNS });
        return { order: toPaymentOrder(inserted[0]), created: true };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;

        // A concurrent request with the same idempotency key won the
        // insert race. PostgREST mapped that to 409/23505; replay the
        // winner's order if the terms are the same, otherwise it is a
        // genuine key reuse.
        const existing = await findOrderByIdempotencyKey(input.idempotencyKey, input.userId);
        if (!existing) {
          // Not the idempotency key that collided - the only other UNIQUE
          // on this insert is order_ref, which is generated randomly. Treat
          // it as a conflict rather than retrying silently.
          throw new ApiError(409, "We could not create this payment. Please try again.", "conflict");
        }
        assertSameTerms(existing, input);
        return { order: existing, created: false };
      }
    },

    async listOrders(userId: string, limit: number) {
      const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
        select: ORDER_COLUMNS,
        user_id: `eq.${userId}`,
        // Prices that were only looked at are not payments. Left in, fifty of
        // them would push a paid bill or an owed refund out of the list.
        status: "neq.quote",
        order: "created_at.desc",
        limit,
      });
      return rows.map(toPaymentOrder);
    },

    async listRequestPayments(watchKey: string, serviceId: string, customerRef: string) {
      const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
        select: ORDER_COLUMNS,
        watch_key: `eq.${watchKey}`,
        biller_service_id: `eq.${serviceId}`,
        customer_ref: `eq.${customerRef}`,
        status: "neq.quote",
        order: "created_at.desc",
        limit: 5,
      });
      return rows.map(toPaymentOrder);
    },

    async getOrderForUser(orderId: string, userId: string) {
      const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
        select: ORDER_COLUMNS,
        id: `eq.${orderId}`,
        user_id: `eq.${userId}`,
        limit: 1,
      });
      return rows.length > 0 ? toPaymentOrder(rows[0]) : null;
    },

    async hasFinding(orderId: string, txHash: string) {
      const rows = await client.select("payment_findings", {
        select: "id",
        order_id: `eq.${orderId}`,
        tx_hash: `eq.${txHash}`,
        limit: 1,
      });
      return rows.length > 0;
    },

    orchestration,
  };
}

/** order_ref filters are 65 characters each and travel in the URL. */
const REF_BATCH = 50;
const RECONCILE_LIST_LIMIT = 500;
const REQUERY_LIST_LIMIT = 50;

export function createReconcileStore(
  client: PostgrestClient,
  routerContractId: string,
): Pick<
  ReconcileDeps,
  | "loadCursor"
  | "saveCursor"
  | "getOrdersByRefs"
  | "listFundedOrders"
  | "listStuckPaying"
  | "listPayingOrders"
  | "recordFinding"
  | "recordScanGap"
  | "countOpenIssues"
> {
  return {
    async loadCursor() {
      const rows = await client.select<{ cursor: string }>("reconcile_state", {
        select: "cursor",
        router_contract_id: `eq.${routerContractId}`,
        limit: 1,
      });
      return rows[0]?.cursor ?? null;
    },

    async saveCursor(cursor) {
      await client.insert("reconcile_state", {
        router_contract_id: routerContractId,
        cursor,
        updated_at: new Date().toISOString(),
      }, { onConflict: "router_contract_id", resolution: "merge-duplicates" });
    },

    async getOrdersByRefs(refs) {
      const orders: PaymentOrder[] = [];
      for (let i = 0; i < refs.length; i += REF_BATCH) {
        const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
          select: ORDER_COLUMNS,
          order_ref_hex: `in.(${refs.slice(i, i + REF_BATCH).join(",")})`,
        });
        orders.push(...rows.map(toPaymentOrder));
      }
      return orders;
    },

    async listFundedOrders(updatedBefore) {
      const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
        select: ORDER_COLUMNS,
        status: "eq.funded",
        updated_at: `lt.${updatedBefore.toISOString()}`,
        order: "updated_at.asc",
        limit: RECONCILE_LIST_LIMIT,
      });
      return rows.map(toPaymentOrder);
    },

    async listPayingOrders(updatedBefore) {
      const rows = await client.select<PaymentOrderDbRow>("payment_orders", {
        select: ORDER_COLUMNS,
        status: "eq.paying",
        updated_at: `lt.${updatedBefore.toISOString()}`,
        // Newest first: a few that never get an answer must not use up every
        // run ahead of the ones that would.
        order: "updated_at.desc",
        limit: REQUERY_LIST_LIMIT,
      });
      return rows.map(toOrderRow);
    },

    async recordFinding(f) {
      // ignore-duplicates: a finding someone already resolved stays resolved.
      await client.insert("payment_findings", {
        kind: f.kind,
        order_id: f.orderId,
        tx_hash: f.txHash,
        payer: f.payer,
        token: f.token,
        amount_stroops: f.amountStroops.toString(),
        reason: f.reason,
      }, { onConflict: "order_id,tx_hash,kind,token", resolution: "ignore-duplicates" });
    },

    async recordScanGap(gap) {
      await client.insert("scan_gaps", {
        router_contract_id: routerContractId,
        kind: gap.kind,
        from_ledger: gap.fromLedger,
        to_ledger: gap.toLedger,
        event_count: gap.eventCount,
        tx_hashes: gap.txHashes,
      }, { onConflict: "router_contract_id,kind,from_ledger,to_ledger,tx_hashes", resolution: "ignore-duplicates" });
    },

    async countOpenIssues() {
      const count = await client.rpc<unknown>("count_open_payment_issues", {});
      if (typeof count !== "number") throw new Error("unexpected count_open_payment_issues result");
      return count;
    },

    async listStuckPaying(updatedBefore) {
      const rows = await client.select<{ id: string; updated_at: string; onchain_tx_hash: string | null }>(
        "payment_orders",
        {
          select: "id,updated_at,onchain_tx_hash",
          status: "eq.paying",
          updated_at: `lt.${updatedBefore.toISOString()}`,
          order: "updated_at.asc",
          limit: RECONCILE_LIST_LIMIT,
        },
      );
      return rows.map((r) => ({ id: r.id, updatedAt: r.updated_at, onchainTxHash: r.onchain_tx_hash }));
    },
  };
}

function assertSameTerms(existing: PaymentOrder, input: CreateOrderInput): void {
  const same =
    existing.billerServiceId === input.biller.serviceId &&
    existing.customerRef === input.customerRef &&
    existing.payerPhone === input.payerPhone &&
    existing.meterType === input.meterType &&
    existing.amountKobo === input.amountKobo &&
    existing.assetCode === input.assetCode &&
    existing.stellarAddress === input.stellarAddress;
  if (!same) {
    throw new ApiError(409, "The details of this payment changed. Please start again to get a new price.", "idempotency_conflict");
  }
}
