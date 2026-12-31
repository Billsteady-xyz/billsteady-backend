// The safety net under the API's onchain-confirmed route.
//
// That route only runs if the user's browser survives long enough to call
// it. If the tab dies after the payment, money has moved and nobody has told
// us. This job asks the chain instead:
//
//   1. Resume orders left in `funded` by a crash, re-checking the payment on
//      record first.
//   2. Read the router's BillPaid events from where the last run ended, and
//      confirm any that belong to an order still in `quote`.
//   3. Ask the biller about orders left in `paying`, and record a clear
//      answer. Never pay again and never guess: without a clear answer the
//      order stays put and is reported, because the biller may already have
//      been paid.
//
// Events are handled a page at a time, and the position is saved after each
// page. order_refs are free to make up, so anyone can flood the router with
// cheap payments: that may delay a real one behind them, never hide it.
//
// The position only moves past a page when every payment on it has been
// dealt with for good - settled, failed, or recorded as a finding - and
// anything unreadable is recorded in scan_gaps, because nothing before the
// position is ever read again.
//
// Safe to run at the same time as the API and as itself: it uses the same
// confirmPayment(), whose conditional UPDATEs let exactly one worker through.
import type { PaymentOrder } from "./api-handler.ts";
import { OrderRaceError } from "./errors.ts";
import { confirmPayment, type ConfirmPaymentDeps } from "./payment-check.ts";
import { type PaymentOrderRow, resolvePayingOrder } from "./payment-orchestration.ts";
import { type OnchainPayment, orderRefToHex } from "./payment-event-indexer.ts";
import { type BillPaidPage, OnchainVerificationError } from "./stellar-rpc.ts";

/** After this long, `paying` means a crash, not work in progress. */
const STUCK_PAYING_MS = 10 * 60 * 1000;
/** Leave a just-funded order to the API request that is working on it. */
const FUNDED_RESUME_AFTER_MS = 60 * 1000;
/** Longer than a purchase can take before it gives up. */
const REQUERY_AFTER_MS = 2 * 60 * 1000;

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

/** Something the scan went past without being able to read it. Stored, since
 * the scan never comes back. */
export interface ScanGap {
  kind: "missed_ledgers" | "malformed_events";
  fromLedger: number;
  toLedger: number;
  /** null for missed ledgers: nobody knows. */
  eventCount: number | null;
  /** A few examples, not all of them. */
  txHashes: string[];
}

export interface ReconcileDeps extends ConfirmPaymentDeps {
  now(): Date;
  /** Stop starting new work after this long, so the platform never kills
   * the run in the middle of a settlement. */
  timeBudgetMs: number;
  loadCursor(): Promise<string | null>;
  saveCursor(cursor: string): Promise<void>;
  scanPages(savedCursor: string | null): AsyncIterable<BillPaidPage>;
  verifyOnchainPayment(txHash: string, orderRefHex: string): Promise<OnchainPayment>;
  getOrdersByRefs(orderRefHexes: string[]): Promise<PaymentOrder[]>;
  listFundedOrders(updatedBefore: Date): Promise<PaymentOrder[]>;
  listStuckPaying(updatedBefore: Date): Promise<StuckOrder[]>;
  listPayingOrders(updatedBefore: Date): Promise<PaymentOrderRow[]>;
  /** Idempotent, and never touches a finding that already exists. */
  recordFinding(finding: PaymentFinding): Promise<void>;
  /** Idempotent. */
  recordScanGap(gap: ScanGap): Promise<void>;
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
    /** `funded`, but its payment has a finding, so it will not be settled. */
    | "held_payment"
    /** `funded`, but the RPC no longer has the transaction to re-check. */
    | "unverifiable_funded";
  orderId: string;
  txHash: string | null;
  detail: string;
}

export interface ReconcileSummary {
  /**
   * incomplete   - errors, or not enough time: part of the work is left for
   *                the next run. Fine once, a problem if it keeps happening.
   * needs_person - the run finished, and there is money a person must look
   *                at: from this run, or still open from an earlier one.
   * clean        - the run finished and nothing is waiting.
   */
  status: "clean" | "needs_person" | "incomplete";
  /** Unresolved findings, failed orders (refund owed) and stuck orders, from
   * this run and every earlier one. null if they could not be counted. */
  openIssues: number | null;
  scan: {
    pages: number;
    payments: number;
    fromLedger: number | null;
    tip: number | null;
    /** false: there is more to read, which the next run will continue with. */
    reachedTip: boolean;
    malformed: number;
  };
  settled: number;
  refundOwed: number;
  /** The biller has not given a clear answer yet. Asked again next run. */
  awaitingBiller: number;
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
  const spent = (fraction: number) => deps.now().getTime() - startedAt > deps.timeBudgetMs * fraction;
  const ago = (ms: number) => new Date(startedAt - ms);

  const summary: ReconcileSummary = {
    status: "clean",
    openIssues: null,
    scan: {
      pages: 0,
      payments: 0,
      fromLedger: null,
      tip: null,
      reachedTip: false,
      malformed: 0,
    },
    settled: 0,
    refundOwed: 0,
    awaitingBiller: 0,
    alreadyRecorded: 0,
    raced: 0,
    unknownOrders: 0,
    foreignPayments: 0,
    deferred: 0,
    needsOperator: [],
    errors: [],
  };
  /** Orders that hit an error this run. A later payment must not be tried on
   * one of these: the earlier payment comes first, next time. */
  const interrupted = new Set<string>();

  /** One finding per token that moved: amounts in different tokens cannot be
   * added up, and each has to be refunded in its own. */
  async function find(kind: PaymentFinding["kind"], order: PaymentOrder, group: OnchainPayment[], reason: string) {
    const { txHash, payer } = group[0];
    summary.needsOperator.push({ kind, orderId: order.id, txHash, detail: reason });
    for (const token of new Set(group.map((p) => p.token))) {
      const amountStroops = group.reduce((sum, p) => p.token === token ? sum + p.amountStroops : sum, 0n);
      await deps.recordFinding({ kind, orderId: order.id, txHash, payer, token, amountStroops, reason });
    }
  }

  /** Compares a payment with the one already on record for its order. */
  async function compareWithRecorded(order: PaymentOrder, known: string | null, group: OnchainPayment[]) {
    if (known === group[0].txHash) summary.alreadyRecorded++;
    else await find("duplicate_payment", order, group, `order already funded by ${known}`);
  }

  /** true once the payment is this order's payment on record. */
  async function confirm(order: PaymentOrder, payment: OnchainPayment): Promise<boolean> {
    const result = await confirmPayment(order, payment, deps);
    switch (result.outcome) {
      case "settled":
        summary.settled++;
        return true;
      case "refund_owed":
        summary.refundOwed++;
        return true;
      case "pending":
        summary.awaitingBiller++;
        return true;
      case "rejected":
        await find("rejected_payment", order, [payment], result.code);
        return false;
      case "held":
        // In `quote` the finding says it all. A `funded` order would wait
        // here forever unnoticed once its finding is resolved, so say so.
        if (order.status === "funded") {
          summary.needsOperator.push({
            kind: "held_payment",
            orderId: order.id,
            txHash: payment.txHash,
            detail: "has a finding in payment_findings, so it will not be settled",
          });
        }
        return false;
      case "raced": {
        // Someone else moved the order. Usually with this same payment; if
        // with another one, this payment is money owed back.
        summary.raced++;
        const [fresh] = await deps.getOrdersByRefs([order.orderRefHex]);
        if (!fresh?.onchainTxHash) throw new Error("lost a race, but the order has no payment on record");
        if (fresh.onchainTxHash === payment.txHash) return true;
        await compareWithRecorded(fresh, fresh.onchainTxHash, [payment]);
        return false;
      }
    }
  }

  /** false if anything on the page still has to be done. Never throws. */
  async function handlePage(payments: OnchainPayment[]): Promise<boolean> {
    let complete = true;

    // Grouped the way the API sees them: (transaction, order_ref).
    const groups = new Map<string, OnchainPayment[]>();
    for (const p of payments) {
      const key = `${p.txHash}:${orderRefToHex(p.orderRef)}`;
      const group = groups.get(key);
      if (group) group.push(p);
      else groups.set(key, [p]);
    }

    let orders: Map<string, PaymentOrder>;
    try {
      const refs = [...new Set(payments.map((p) => orderRefToHex(p.orderRef)))];
      orders = new Map((await deps.getOrdersByRefs(refs)).map((o) => [o.orderRefHex, o]));
    } catch (err) {
      summary.errors.push(`looking up orders: ${message(err)}`);
      return false;
    }
    /** order id -> tx recorded while handling this page, when `orders` was
     * already read. */
    const recorded = new Map<string, string>();

    for (const group of groups.values()) {
      const payment = group[0];
      const order = orders.get(orderRefToHex(payment.orderRef));
      if (!order) {
        summary.unknownOrders++;
        continue;
      }
      const own = group.filter((p) => p.payer === order.stellarAddress);
      summary.foreignPayments += group.length - own.length;
      if (own.length === 0) continue;
      if (interrupted.has(order.id) || spent(1)) {
        summary.deferred++;
        complete = false;
        continue;
      }
      try {
        if (order.status !== "quote" || recorded.has(order.id)) {
          await compareWithRecorded(order, recorded.get(order.id) ?? order.onchainTxHash, own);
        } else if (group.length > 1) {
          // Counting strangers' payments too, because the API does.
          await find("ambiguous_payment", order, own, `paid ${group.length} times in one transaction`);
        } else if (await confirm(order, payment)) {
          recorded.set(order.id, payment.txHash);
        }
      } catch (err) {
        summary.errors.push(`order ${order.id}: ${message(err)}`);
        interrupted.add(order.id);
        complete = false;
      }
    }
    return complete;
  }

  // --- 0. waiting for the biller's answer ------------------------------------
  // First and on a quarter of the budget: someone is waiting for their token.
  try {
    for (const order of await deps.listPayingOrders(ago(REQUERY_AFTER_MS))) {
      if (spent(0.25)) {
        summary.deferred++;
        continue;
      }
      try {
        const result = await resolvePayingOrder(order, deps.orchestration);
        if (result.ok) summary.settled++;
        else if (result.recordedFailure) summary.refundOwed++;
        else summary.awaitingBiller++;
      } catch (err) {
        if (err instanceof OrderRaceError) summary.raced++;
        else summary.errors.push(`order ${order.id}: ${message(err)}`);
      }
    }
  } catch (err) {
    summary.errors.push(`asking about paying orders: ${message(err)}`);
  }

  // --- 1. funded, then interrupted -------------------------------------------
  // First, and on half the budget at most, so that neither this nor a flood
  // of events in the scan can starve the other.
  try {
    for (const order of await deps.listFundedOrders(ago(FUNDED_RESUME_AFTER_MS))) {
      if (spent(0.5)) {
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

  // --- 2. payments the API never heard about ---------------------------------
  try {
    let canAdvance = true;
    for await (const page of deps.scanPages(await deps.loadCursor())) {
      summary.scan.pages++;
      summary.scan.payments += page.payments.length;
      summary.scan.fromLedger ??= page.fromLedger;
      summary.scan.tip = page.tip;
      summary.scan.malformed += page.malformed?.count ?? 0;
      // One row a page, however many events: anyone can send unreadable ones.
      const gaps: ScanGap[] = [];
      if (page.malformed) {
        const { fromLedger, toLedger, count, txHashes } = page.malformed;
        gaps.push({ kind: "malformed_events", fromLedger, toLedger, eventCount: count, txHashes });
      }
      if (page.missedLedgers) {
        const { from, to } = page.missedLedgers;
        summary.errors.push(
          `the RPC no longer has ledgers ${from}-${to}, which were never scanned: check them in a block explorer`,
        );
        gaps.push({ kind: "missed_ledgers", fromLedger: from, toLedger: to, eventCount: null, txHashes: [] });
      }
      try {
        for (const gap of gaps) await deps.recordScanGap(gap);
      } catch (err) {
        summary.errors.push(`recording a scan gap: ${message(err)}`);
        canAdvance = false;
      }

      // After an incomplete page, keep helping later orders, but leave the
      // position where it is so the next run comes back to that page.
      if (!(await handlePage(page.payments))) canAdvance = false;
      if (canAdvance && page.resumeCursor) await deps.saveCursor(page.resumeCursor);

      summary.scan.reachedTip = page.atTip;
      if (spent(1)) break;
    }
  } catch (err) {
    summary.errors.push(`scan: ${message(err)}`);
  }

  // --- 3. paying for too long: report only -----------------------------------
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

  if (summary.errors.length > 0 || summary.deferred > 0 || !summary.scan.reachedTip) summary.status = "incomplete";
  else if (summary.openIssues !== 0 || summary.needsOperator.length > 0 || summary.scan.malformed > 0) {
    summary.status = "needs_person";
  }
  return summary;
}
