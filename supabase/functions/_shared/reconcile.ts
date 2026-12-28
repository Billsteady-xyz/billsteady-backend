// The safety net under the API's onchain-confirmed route.
//
// That route only runs if the user's browser survives long enough to call
// it. If the tab dies after the payment, money has moved and nobody has told
// us. This job asks the chain instead:
//
//   1. Scan the router's recent BillPaid events and confirm any that belong
//      to an order still in `quote`.
//   2. Resume orders left in `funded` by a crash, re-checking the payment on
//      record first.
//   3. Report orders stuck in `paying`. Never touch them: the biller may
//      already have been paid, so both re-paying and auto-failing could lose
//      real money. A person has to look.
//
// Safe to run at the same time as the API and as itself: it uses the same
// confirmPayment(), whose conditional UPDATEs let exactly one worker through.
import type { PaymentOrder } from "./api-handler.ts";
import { confirmPayment, type ConfirmPaymentDeps } from "./payment-check.ts";
import { type OnchainPayment, orderRefToHex } from "./payment-event-indexer.ts";
import { type BillPaidScan, OnchainVerificationError } from "./stellar-rpc.ts";

/** After this long, `paying` means a crash, not work in progress. */
const STUCK_PAYING_MS = 10 * 60 * 1000;
/** Leave a just-funded order to the API request that is working on it. */
const FUNDED_RESUME_AFTER_MS = 60 * 1000;

export interface StuckOrder {
  id: string;
  updatedAt: string;
  onchainTxHash: string | null;
}

/** A payment by the order's own wallet that must not be acted on without a
 * person. Stored (migration 0011), because a report that only exists in an
 * HTTP response is forgotten as soon as the scan moves on. */
export interface PaymentFinding {
  kind: "rejected_payment" | "duplicate_payment" | "ambiguous_payment";
  orderId: string;
  txHash: string;
  payer: string;
  /** The token and amount that actually moved. */
  token: string;
  amountStroops: bigint;
  reason: string;
}

export interface ReconcileDeps extends ConfirmPaymentDeps {
  now(): Date;
  /** Stop starting new work after this long, so the platform never kills
   * the run in the middle of a settlement. */
  timeBudgetMs: number;
  scanPayments(): Promise<BillPaidScan>;
  verifyOnchainPayment(txHash: string, orderRefHex: string): Promise<OnchainPayment>;
  getOrdersByRefs(orderRefHexes: string[]): Promise<PaymentOrder[]>;
  listFundedOrders(updatedBefore: Date): Promise<PaymentOrder[]>;
  listStuckPaying(updatedBefore: Date): Promise<StuckOrder[]>;
  /** Idempotent, and never touches a finding that already exists. */
  recordFinding(finding: PaymentFinding): Promise<void>;
  /** Everything in the open_payment_issues view, from any run. */
  countOpenIssues(): Promise<number>;
}

export interface OperatorItem {
  kind:
    /** In `paying` over 10 minutes: check with the biller before acting. */
    | "stuck_paying"
    /** The payer paid for this order, but not what it asked for. */
    | "rejected_payment"
    /** A second payment for an order that already has one: refund owed. */
    | "duplicate_payment"
    /** The same order paid twice in one transaction. */
    | "ambiguous_payment"
    /** `funded`, but the RPC no longer has the transaction to re-check. */
    | "unverifiable_funded";
  orderId: string;
  txHash: string | null;
  detail: string;
}

export interface ReconcileSummary {
  /**
   * incomplete   - something in `errors` stopped part of the run.
   * needs_person - the run finished, and there is money a person must look
   *                at: from this run, or still open from an earlier one.
   * clean        - the run finished and nothing is waiting.
   */
  status: "clean" | "needs_person" | "incomplete";
  /** Unresolved findings, failed orders (refund owed) and stuck orders, from
   * this run and every earlier one. null if they could not be counted. */
  openIssues: number | null;
  scan: Omit<BillPaidScan, "payments" | "error"> & { payments: number };
  settled: number;
  refundOwed: number;
  alreadyRecorded: number;
  raced: number;
  /** Events whose order_ref matches no order here. */
  unknownOrders: number;
  /** order_refs are public once paid, so anyone can reuse one. Not the
   * order's wallet, so not this user's money: counted, not alerted on. */
  foreignPayments: number;
  /** Left for the next run because the time budget was spent. */
  deferred: number;
  needsOperator: OperatorItem[];
  errors: string[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function reconcilePayments(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const startedAt = deps.now().getTime();
  const outOfTime = () => deps.now().getTime() - startedAt > deps.timeBudgetMs;
  const ago = (ms: number) => new Date(startedAt - ms);

  const { payments, error: scanError, ...scan } = await deps.scanPayments();
  const summary: ReconcileSummary = {
    status: "clean",
    openIssues: null,
    scan: { ...scan, payments: payments.length },
    settled: 0,
    refundOwed: 0,
    alreadyRecorded: 0,
    raced: 0,
    unknownOrders: 0,
    foreignPayments: 0,
    deferred: 0,
    needsOperator: [],
    errors: [],
  };
  if (scanError) summary.errors.push(`scan: ${scanError}`);

  async function find(kind: PaymentFinding["kind"], order: PaymentOrder, group: OnchainPayment[], reason: string) {
    const { txHash, payer, token } = group[0];
    summary.needsOperator.push({ kind, orderId: order.id, txHash, detail: reason });
    await deps.recordFinding({
      kind,
      orderId: order.id,
      txHash,
      payer,
      token,
      amountStroops: group.reduce((sum, p) => sum + p.amountStroops, 0n),
      reason,
    });
  }

  async function confirm(order: PaymentOrder, payment: OnchainPayment): Promise<"done" | "rejected"> {
    const result = await confirmPayment(order, payment, deps);
    switch (result.outcome) {
      case "settled":
        summary.settled++;
        return "done";
      case "refund_owed":
        summary.refundOwed++;
        return "done";
      case "raced":
        summary.raced++;
        return "done";
      case "rejected":
        await find("rejected_payment", order, [payment], result.code);
        return "rejected";
    }
  }

  // --- 1. payments the API never heard about ------------------------------
  try {
    // Grouped the way the API sees them: (transaction, order_ref).
    const groups = new Map<string, OnchainPayment[]>();
    for (const p of payments) {
      const key = `${p.txHash}:${orderRefToHex(p.orderRef)}`;
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    const refs = [...new Set(payments.map((p) => orderRefToHex(p.orderRef)))];
    const orders = new Map((await deps.getOrdersByRefs(refs)).map((o) => [o.orderRefHex, o]));
    /** order id -> the tx recorded for it, before or during this run. */
    const recorded = new Map<string, string | null>();

    for (const group of groups.values()) {
      const payment = group[0];
      const order = orders.get(orderRefToHex(payment.orderRef));
      if (!order) {
        summary.unknownOrders++;
        continue;
      }
      if (payment.payer !== order.stellarAddress) {
        summary.foreignPayments++;
        continue;
      }
      if (outOfTime()) {
        summary.deferred++;
        continue;
      }
      try {
        if (order.status !== "quote" || recorded.has(order.id)) {
          const known = recorded.get(order.id) ?? order.onchainTxHash;
          if (known === payment.txHash) summary.alreadyRecorded++;
          else await find("duplicate_payment", order, group, `order already funded by ${known}`);
          continue;
        }
        if (group.length > 1) {
          const parts = group.map((p) => `${p.amountStroops} of ${p.token}`).join(", ");
          await find("ambiguous_payment", order, group, `paid ${group.length} times in one transaction: ${parts}`);
          continue;
        }
        if (await confirm(order, payment) === "done") recorded.set(order.id, payment.txHash);
      } catch (err) {
        summary.errors.push(`order ${order.id}: ${message(err)}`);
      }
    }
  } catch (err) {
    summary.errors.push(`matching payments: ${message(err)}`);
  }

  // --- 2. funded, then interrupted ------------------------------------------
  try {
    for (const order of await deps.listFundedOrders(ago(FUNDED_RESUME_AFTER_MS))) {
      if (outOfTime()) {
        summary.deferred++;
        continue;
      }
      try {
        if (!order.onchainTxHash) throw new OnchainVerificationError("no transaction on record", "tx_not_found");
        await confirm(order, await deps.verifyOnchainPayment(order.onchainTxHash, order.orderRefHex));
      } catch (err) {
        if (err instanceof OnchainVerificationError && err.code !== "rpc_error") {
          summary.needsOperator.push({
            kind: "unverifiable_funded",
            orderId: order.id,
            txHash: order.onchainTxHash,
            detail: err.message,
          });
        } else {
          summary.errors.push(`order ${order.id}: ${message(err)}`);
        }
      }
    }
  } catch (err) {
    summary.errors.push(`resuming funded orders: ${message(err)}`);
  }

  // --- 3. paying for too long: report only ----------------------------------
  try {
    for (const order of await deps.listStuckPaying(ago(STUCK_PAYING_MS))) {
      summary.needsOperator.push({
        kind: "stuck_paying",
        orderId: order.id,
        txHash: order.onchainTxHash,
        detail: `in paying since ${order.updatedAt}`,
      });
    }
  } catch (err) {
    summary.errors.push(`listing stuck orders: ${message(err)}`);
  }

  try {
    summary.openIssues = await deps.countOpenIssues();
  } catch (err) {
    summary.errors.push(`counting open issues: ${message(err)}`);
  }

  if (summary.errors.length > 0) summary.status = "incomplete";
  else if (summary.openIssues !== 0 || summary.needsOperator.length > 0 || summary.scan.malformed > 0) {
    summary.status = "needs_person";
  }
  return summary;
}
