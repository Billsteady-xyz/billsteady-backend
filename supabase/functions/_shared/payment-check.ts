// The one place that decides what a verified on-chain payment means for an
// order. Both callers - the API's onchain-confirmed route and the reconcile
// job - go through confirmPayment(), so they cannot drift apart: whichever
// one sees a payment first reaches the same conclusion.
//
// Three outcomes, not two:
//   settle - the payment covers the order: pay the biller.
//   refund - the money really moved for this order, but too late to honour
//            the locked price. Record it and mark a refund as owed. Never
//            pay the biller, never drop it silently.
//   reject - this payment is not evidence for this order. Change nothing.
import type { PaymentOrder } from "./api-handler.ts";
import { OrderRaceError } from "./errors.ts";
import {
  handleConfirmedOnchainPayment,
  type OrchestrationDeps,
} from "./payment-orchestration.ts";
import { type OnchainPayment, orderRefToHex } from "./payment-event-indexer.ts";

/**
 * How long after `expires_at` a payment's ledger may close and still get the
 * locked price. Covers a user who signs in the last seconds of the quote and
 * a slow network, without leaving the rate open to picking.
 */
export const LATE_PAYMENT_GRACE_SECONDS = 300;

/** Stored as failure_reason and shown to the user as written. */
export const LATE_PAYMENT_REASON =
  "This payment arrived after its price quote expired, so we did not pay the biller. You are owed a full refund.";

export type PaymentRejectionCode =
  | "order_ref_mismatch"
  | "biller_mismatch"
  | "payer_mismatch"
  | "asset_mismatch"
  | "underpaid";

export type PaymentCheck =
  | { outcome: "settle" }
  | { outcome: "refund"; reason: string }
  | { outcome: "reject"; code: PaymentRejectionCode; message: string };

export type CheckableOrder = Pick<
  PaymentOrder,
  "orderRefHex" | "onchainBillerId" | "stellarAddress" | "assetCode" | "assetAmountStroops" | "expiresAt"
>;

/** Pure. `expectedTokenAddress` is the SAC address for `order.assetCode`. */
export function checkPaymentForOrder(
  order: CheckableOrder,
  payment: OnchainPayment,
  expectedTokenAddress: string,
): PaymentCheck {
  const reject = (code: PaymentRejectionCode, message: string): PaymentCheck => ({ outcome: "reject", code, message });

  // The order_ref is the unguessable 32-byte link between the row and the
  // on-chain call. Everything below narrows the event to this exact
  // payer/biller/asset.
  if (orderRefToHex(payment.orderRef) !== order.orderRefHex) {
    return reject("order_ref_mismatch", "That on-chain payment is for a different order.");
  }
  if (payment.billerId !== order.onchainBillerId) {
    return reject("biller_mismatch", "That on-chain payment went to a different biller than this order.");
  }
  if (payment.payer !== order.stellarAddress) {
    return reject("payer_mismatch", "That on-chain payment came from a different wallet than this order.");
  }
  // The amount alone is meaningless if it moved in the wrong token: without
  // this a payer could settle an order with a worthless self-minted token
  // and have a real bill paid with the merchant-of-record's money.
  if (payment.token !== expectedTokenAddress) {
    return reject("asset_mismatch", `That on-chain payment was not made in ${order.assetCode}, which this order needs.`);
  }
  // Overpayment is fine (the quote is a floor); underpayment never is.
  if (payment.amountStroops < order.assetAmountStroops) {
    return reject("underpaid", "That on-chain payment was smaller than the quoted amount.");
  }

  // Judged by when the ledger closed, never by when we heard about it: a
  // timely payment whose confirmation reaches us hours later still settles.
  const deadline = Date.parse(order.expiresAt) + LATE_PAYMENT_GRACE_SECONDS * 1000;
  const paidAt = payment.ledgerClosedAt.getTime();
  if (!Number.isFinite(deadline) || !Number.isFinite(paidAt)) {
    // NaN compares false with everything, which would read as "on time".
    throw new Error("cannot judge payment time: unparseable expiry or ledger close time");
  }
  if (paidAt > deadline) return { outcome: "refund", reason: LATE_PAYMENT_REASON };

  return { outcome: "settle" };
}

export interface ConfirmPaymentDeps {
  expectedTokenAddress(assetCode: PaymentOrder["assetCode"]): string;
  orchestration: OrchestrationDeps;
  /** Is there any finding, open or resolved, for this order and tx? */
  hasFinding(orderId: string, txHash: string): Promise<boolean>;
}

export type ConfirmPaymentResult =
  | { outcome: "rejected"; code: PaymentRejectionCode; message: string }
  /** Another worker got to the order first. Read it again; do not retry. */
  | { outcome: "raced" }
  /** This payment was once put aside for a person, who may already have
   * refunded it. Nothing was changed. */
  | { outcome: "held" }
  | { outcome: "settled" }
  /** The money is on record, but the biller has not given a clear answer. */
  | { outcome: "pending" }
  /** Recorded as `failed`: the user is owed a refund. */
  | { outcome: "refund_owed"; reason: string };

export async function confirmPayment(
  order: PaymentOrder,
  payment: OnchainPayment,
  deps: ConfirmPaymentDeps,
): Promise<ConfirmPaymentResult> {
  const check = checkPaymentForOrder(order, payment, deps.expectedTokenAddress(order.assetCode));
  if (check.outcome === "reject") return { outcome: "rejected", code: check.code, message: check.message };

  // The answer to checkPaymentForOrder can change (a corrected token address,
  // say), but a refund cannot be taken back. Once a payment has a finding,
  // only an operator deleting that finding lets it through.
  if (await deps.hasFinding(order.id, payment.txHash)) return { outcome: "held" };

  try {
    const result = await handleConfirmedOnchainPayment(payment, payment.txHash, deps.orchestration, {
      refundReason: check.outcome === "refund" ? check.reason : undefined,
    });
    if (result.ok) return { outcome: "settled" };
    if (result.pending) return { outcome: "pending" };
    return result.recordedFailure ? { outcome: "refund_owed", reason: result.reason } : { outcome: "raced" };
  } catch (err) {
    // The loser of a race matched no row in its conditional UPDATE and must
    // not call the biller again.
    if (err instanceof OrderRaceError) return { outcome: "raced" };
    throw err;
  }
}
