// Orchestrates what happens once an on-chain BillPaymentRouter.pay() is
// confirmed: mark the matching payment_order funded, THEN - and only then -
// call VTpass to actually settle with the biller.
//
// This ordering is the one thing in this file that must never be reordered
// or made "fire and forget": calling VTpass before the on-chain payment is
// durably recorded as funded would mean fronting the biller payment on the
// hope the chain payment lands, which is exactly the custodial-style risk
// the whole non-custodial pivot exists to avoid. handleConfirmedOnchainPayment
// has no code path that reaches payViaVtpass without markOrderFunded having
// already resolved - see payment-orchestration.test.ts's ordering assertion.
import { type PaymentOrderStatus, transition } from "./payment-order-state-machine.ts";
import { OrderRaceError } from "./errors.ts";
import type { BillPaidEvent } from "./payment-event-indexer.ts";
import { orderRefToHex } from "./payment-event-indexer.ts";
import { createRequestId, type MeterType } from "./vtpass.ts";

export interface PaymentOrderRow {
  id: string;
  status: PaymentOrderStatus;
  userId: string;
  /** VTpass serviceID of the biller (e.g. 'ikeja-electric'), which is what
   * payViaVtpass needs - NOT the Symbol-safe on-chain id. */
  billerId: string;
  billerName: string;
  customerRef: string;
  amountKobo: number;
  assetCode: "XLM" | "USDC";
  assetAmountStroops: bigint;
  /** The payment on record, set when the order was funded. */
  onchainTxHash: string | null;
  /** 234XXXXXXXXXX. Null on orders older than migration 0014. */
  payerPhone: string | null;
  meterType: MeterType | null;
  /** Set when the order moved to `paying`. */
  providerRequestId: string | null;
}

export interface VtpassPayResult {
  providerRef: string;
  receipt: unknown;
}

/** `error` is certain: nothing was bought. `pending` is not knowing, and must
 * never be treated as a failure: the biller may have been paid. */
export type SettlementResult = VtpassPayResult | { error: string } | { pending: string };

export interface OrchestrationDeps {
  getOrderByOrderRefHex: (orderRefHex: string) => Promise<PaymentOrderRow | null>;
  markOrderFunded: (orderId: string, onchainTxHash: string) => Promise<void>;
  /** Saves `providerRequestId` in the same write, before anything is bought. */
  markOrderPaying: (orderId: string, providerRequestId: string) => Promise<void>;
  payViaVtpass: (order: PaymentOrderRow) => Promise<SettlementResult>;
  /** What became of a purchase already attempted. Buys nothing. */
  querySettlement: (order: PaymentOrderRow) => Promise<SettlementResult>;
  markOrderPaid: (orderId: string, result: VtpassPayResult) => Promise<void>;
  markOrderFailed: (orderId: string, reason: string) => Promise<void>;
}

export type OrchestrationResult =
  | { ok: true; orderId: string }
  | {
    ok: false;
    reason: string;
    orderId?: string;
    /** true when this call moved the order to `failed` (refund owed); absent
     * when it did nothing, e.g. the order had already been settled. */
    recordedFailure?: true;
    /** true when the biller's answer is unknown and the order was left in
     * `paying`. resolvePayingOrder() finds out later. */
    pending?: true;
  };

/** Records the biller's answer for an order in `paying`. */
async function recordSettlement(
  orderId: string,
  result: SettlementResult,
  deps: OrchestrationDeps,
): Promise<OrchestrationResult> {
  if ("pending" in result) {
    console.error(`settlement: order ${orderId} left in paying: ${result.pending}`);
    return { ok: false, reason: result.pending, orderId, pending: true };
  }
  if ("error" in result) {
    await deps.markOrderFailed(orderId, result.error);
    return { ok: false, reason: result.error, orderId, recordedFailure: true };
  }
  await deps.markOrderPaid(orderId, result);
  return { ok: true, orderId };
}

/**
 * Finds out what became of an order stuck in `paying`, by asking about the
 * purchase already made. It never buys again. Safe to run while the original
 * request is still going: the conditional UPDATEs let one of them through, and
 * the other throws OrderRaceError.
 */
export async function resolvePayingOrder(
  order: PaymentOrderRow,
  deps: OrchestrationDeps,
): Promise<OrchestrationResult> {
  if (order.status !== "paying") return { ok: false, reason: `order is ${order.status}`, orderId: order.id };
  if (!order.providerRequestId) {
    return { ok: false, reason: "no purchase id on record", orderId: order.id, pending: true };
  }
  return recordSettlement(order.id, await deps.querySettlement(order), deps);
}

export async function handleConfirmedOnchainPayment(
  event: BillPaidEvent,
  onchainTxHash: string,
  deps: OrchestrationDeps,
  opts: {
    /** Set when the payment is real but must not be settled (it arrived
     * after the quote expired). The order still walks funded -> paying ->
     * failed so the money is on record, but the biller is never called. */
    refundReason?: string;
  } = {},
): Promise<OrchestrationResult> {
  const orderRefHex = orderRefToHex(event.orderRef);
  const order = await deps.getOrderByOrderRefHex(orderRefHex);
  if (!order) {
    return { ok: false, reason: `no payment_order matches order_ref ${orderRefHex}` };
  }

  // Reach a durable "funded" state before VTpass can ever be called.
  //
  // - "quote"  -> this is a fresh confirmation: transition and record the
  //               on-chain tx, exactly as before.
  // - "funded" -> a redelivered event for an order that was already marked
  //               funded (a crash between markOrderFunded and settlement,
  //               an RPC re-poll, or a client retry). Resume from here
  //               rather than abandon the order in a stuck "funded" state:
  //               the one rule is that once funds land, we settle or refund.
  //               Only for the payment on record: see the hash check below.
  // - anything past "funded" -> already settled or refunded; never call
  //               VTpass again on a redelivered event.
  let status = order.status;
  if (status === "quote") {
    const toFunded = transition(status, "funded");
    if (!toFunded.ok) {
      return { ok: false, reason: toFunded.reason, orderId: order.id };
    }
    // The on-chain payment is now durably recorded as funded. Only after
    // this await resolves does VTpass ever get called.
    await deps.markOrderFunded(order.id, onchainTxHash);
    status = "funded";
  } else if (status !== "funded") {
    return { ok: false, reason: `order already ${status}`, orderId: order.id };
  } else if (order.onchainTxHash !== onchainTxHash) {
    // Funded by a different payment. `opts` was decided from THIS payment,
    // so acting on it would let a late one fail an order that a timely one
    // funded (or the reverse). The payment on record decides.
    throw new OrderRaceError(order.id, "paying");
  }

  const toPaying = transition(status, "paying");
  if (!toPaying.ok) {
    // Unreachable given LEGAL_TRANSITIONS (funded -> paying is always
    // legal), but handled explicitly rather than assumed, matching how
    // every other transition in this file is checked.
    return { ok: false, reason: toPaying.reason, orderId: order.id };
  }
  // markOrderPaying is a conditional UPDATE (status = 'funded'); if a
  // concurrent worker already resumed this order, this throws
  // OrderRaceError and the loser must not call VTpass again.
  const providerRequestId = createRequestId(order.id);
  await deps.markOrderPaying(order.id, providerRequestId);

  if (opts.refundReason !== undefined) {
    await deps.markOrderFailed(order.id, opts.refundReason);
    return { ok: false, reason: opts.refundReason, orderId: order.id, recordedFailure: true };
  }

  let result: SettlementResult;
  try {
    result = await deps.payViaVtpass({ ...order, status: "paying", providerRequestId });
  } catch (err) {
    // Not a failure: the purchase may have gone through before this threw.
    result = { pending: err instanceof Error ? err.message : String(err) };
  }
  return recordSettlement(order.id, result, deps);
}
