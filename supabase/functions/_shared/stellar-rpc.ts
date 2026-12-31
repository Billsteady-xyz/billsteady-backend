// Verifies an on-chain BillPaymentRouter.pay() transaction from Stellar
// RPC - the step that makes the client's `txHash` evidence rather than a
// claim.
//
// The HTTP handler treats a tx hash as a lookup key only. This module turns
// that key into a verified event, and the handler then checks the event's
// payer, biller_id, order_ref and amount against its own database row
// before anything is marked funded. A hash on its own proves nothing.
//
// Flow:
//   1. getTransaction - the tx must exist and have status SUCCESS. A
//      failed tx can emit no payment event, and NOT_FOUND (an old or fake
//      hash) is not evidence of anything.
//   2. getEvents for that exact ledger, filtered to the configured router
//      contract. Soroban RPC has no "events by tx hash" query, but events
//      carry their txHash, so the matching event is selected locally.
//   3. Decode the base64 ScVals with the SDK's own scValToNative - the same
//      decoder that produced the shape parseBillPaidEvent expects - and
//      hand the result to the parser.
//
// Nothing here decides whether a payment covers an order; that comparison
// lives in payment-check.ts, shared by the API and the reconcile job.
//
// createBillPaidScanner (bottom of the file) is the other direction: no tx
// hash, just "which payments reached the router recently?", for reconcile.
import { scValToNative, xdr } from "npm:@stellar/stellar-sdk@13";
import { type BillPaidEvent, type OnchainPayment, orderRefToHex, parseBillPaidEvent } from "./payment-event-indexer.ts";

export type OnchainVerificationCode =
  | "rpc_error"
  | "tx_not_found"
  | "tx_failed"
  | "event_not_found"
  | "order_ref_not_found"
  | "ambiguous_event";

export class OnchainVerificationError extends Error {
  constructor(message: string, public readonly code: OnchainVerificationCode) {
    super(message);
    this.name = "OnchainVerificationError";
  }
}

export interface OnchainVerifierConfig {
  /** Soroban RPC endpoint, e.g. https://soroban-testnet.stellar.org */
  rpcUrl: string;
  /** The BillPaymentRouter contract id (C...). Events from any other
   * contract are ignored even if a caller fabricates a matching hash. */
  routerContractId: string;
  fetchImpl?: typeof fetch;
}

interface RpcEvent {
  id?: string;
  inSuccessfulContractCall?: boolean;
  type?: string;
  ledger?: number;
  ledgerClosedAt?: string;
  contractId?: string;
  txHash?: string;
  topic?: unknown[];
  value?: unknown;
}

interface GetTransactionResult {
  status?: string;
  ledger?: number;
  /** Ledger close time, unix seconds (a string on current RPC versions). */
  createdAt?: string | number;
}

interface GetEventsResult {
  events?: RpcEvent[];
  cursor?: string;
}

interface GetHealthResult {
  latestLedger?: number;
  oldestLedger?: number;
}

function decodeScVal(encoded: unknown): unknown {
  if (typeof encoded !== "string") return null;
  try {
    return scValToNative(xdr.ScVal.fromXDR(encoded, "base64"));
  } catch {
    return null;
  }
}

/** The event's own close time, else the transaction's (same ledger). */
function closeTime(event: RpcEvent, tx?: GetTransactionResult): Date | null {
  const fromEvent = Date.parse(event.ledgerClosedAt ?? "");
  if (Number.isFinite(fromEvent)) return new Date(fromEvent);
  const seconds = Number(tx?.createdAt);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
}

type Rpc = <T>(method: string, params: Record<string, unknown>) => Promise<T>;

function createRpc(config: Pick<OnchainVerifierConfig, "rpcUrl" | "fetchImpl">): Rpc {
  const doFetch = config.fetchImpl ?? fetch;
  let nextId = 1;

  return async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(config.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new OnchainVerificationError(
        `could not reach Stellar RPC: ${err instanceof Error ? err.message : String(err)}`,
        "rpc_error",
      );
    }

    const body = await res.json().catch(() => null) as
      | { result?: T; error?: { message?: string } }
      | null;

    if (!res.ok) {
      throw new OnchainVerificationError(`Stellar RPC ${method} returned HTTP ${res.status}`, "rpc_error");
    }
    if (!body || body.error) {
      throw new OnchainVerificationError(
        `Stellar RPC ${method} failed: ${body?.error?.message ?? "no result"}`,
        "rpc_error",
      );
    }
    return body.result as T;
  };
}

/** The router's own BillPaid events only; null for anything else. */
function decodeBillPaid(event: RpcEvent, routerContractId: string): BillPaidEvent | null {
  if (event.type !== "contract" || event.contractId !== routerContractId) return null;
  return parseBillPaidEvent({
    type: event.type,
    topic: (event.topic ?? []).map(decodeScVal),
    value: decodeScVal(event.value),
  });
}

export function createOnchainVerifier(config: OnchainVerifierConfig): (
  txHash: string,
  expectedOrderRefHex?: string,
) => Promise<OnchainPayment> {
  const rpc = createRpc(config);

  return async function verifyOnchainPayment(
    txHash: string,
    expectedOrderRefHex?: string,
  ): Promise<OnchainPayment> {
    const normalized = txHash.toLowerCase();

    const tx = await rpc<GetTransactionResult>("getTransaction", { hash: normalized });
    if (tx.status === "NOT_FOUND") {
      throw new OnchainVerificationError("transaction not found on-chain", "tx_not_found");
    }
    if (tx.status !== "SUCCESS") {
      throw new OnchainVerificationError(`transaction did not succeed (status ${tx.status ?? "unknown"})`, "tx_failed");
    }
    if (typeof tx.ledger !== "number") {
      throw new OnchainVerificationError("transaction result did not include a ledger", "rpc_error");
    }

    // A transaction can contain many operations, so a batched pay(A) + pay(B)
    // emits two BillPaid events sharing one hash, one per order_ref. That is
    // legal: the unguessable, server-generated order_ref (unique per order)
    // is the true idempotency link, not the tx hash (0008 relaxed 0007's
    // tx-hash uniqueness for exactly this reason). When the caller supplies
    // the order ref it is confirming, only the event with that ref is
    // evidence for this order; the other events in the same tx are skipped.
    // Two events with the SAME order ref remain ambiguous - that is one
    // payment claimed twice - and is rejected rather than settled.
    let match: OnchainPayment | null = null;
    let pastLedger = false;
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const params: Record<string, unknown> = cursor
        ? {
          pagination: { cursor },
          filters: [{ type: "contract", contractIds: [config.routerContractId] }],
        }
        : {
          startLedger: tx.ledger,
          filters: [{ type: "contract", contractIds: [config.routerContractId] }],
        };

      const result = await rpc<GetEventsResult>("getEvents", params);
      const events = result.events ?? [];

      for (const event of events) {
        if (typeof event.ledger === "number" && event.ledger > tx.ledger) {
          // Events are in ledger order, so this tx has nothing further on.
          pastLedger = true;
          break;
        }
        if (event.txHash?.toLowerCase() !== normalized) continue;

        const parsed = decodeBillPaid(event, config.routerContractId);
        if (!parsed) continue;
        if (expectedOrderRefHex && orderRefToHex(parsed.orderRef) !== expectedOrderRefHex) continue;
        if (match) {
          throw new OnchainVerificationError(
            "this transaction contains more than one matching BillPaid event",
            "ambiguous_event",
          );
        }
        const ledgerClosedAt = closeTime(event, tx);
        if (!ledgerClosedAt) {
          throw new OnchainVerificationError("Stellar RPC did not report when the payment's ledger closed", "rpc_error");
        }
        match = { ...parsed, txHash: normalized, ledgerClosedAt };
      }

      // A short page means there is nothing after it.
      if (pastLedger || !result.cursor || events.length === 0) break;
      cursor = result.cursor;
    }

    if (match) return match;

    throw new OnchainVerificationError(
      expectedOrderRefHex
        ? "no BillPaid event for this order reference was found in that transaction"
        : "no BillPaid event from the BillPaymentRouter was found for this transaction",
      expectedOrderRefHex ? "order_ref_not_found" : "event_not_found",
    );
  };
}

export interface BillPaidScannerConfig extends OnchainVerifierConfig {
  /** How far back to look when there is no saved cursor to continue from. */
  lookbackLedgers: number;
  pageLimit?: number;
}

export interface BillPaidPage {
  /** In ledger order, oldest first. All of one transaction's payments are on
   * the same page. */
  payments: OnchainPayment[];
  /** bill_paid events this code could not read: how many, which ledgers they
   * span, and a few to look at. Money may have moved. */
  malformed: { fromLedger: number; toLedger: number; count: number; txHashes: string[] } | null;
  /** Pass this to a later scan to continue after this page. */
  resumeCursor: string | null;
  fromLedger: number;
  tip: number;
  /** Nothing newer to read. */
  atTip: boolean;
  /** Ledgers the RPC dropped before anyone scanned them, inclusive. Set on
   * the first page only. */
  missedLedgers: { from: number; to: number } | null;
}

/** Ledger encoded in an event cursor ("<toid>-<index>", ledger = toid >> 32). */
function cursorLedger(cursor: string): number {
  try {
    return Number(BigInt(cursor.split("-")[0]) >> 32n);
  } catch {
    return -1;
  }
}

/** The oldest ledger moves forward while we work; stay clear of the edge. */
const RETENTION_MARGIN = 10;
/** A cursor this far past the tip is not a lagging RPC node: the chain itself
 * is shorter, i.e. testnet was reset. */
const MAX_CURSOR_LEAD = 1_000;

/**
 * Reads the router's BillPaid events page by page, so the caller can act on
 * each page, save its place and stop whenever it likes. Throws
 * OnchainVerificationError if the RPC fails; pages already yielded stand.
 */
export function createBillPaidScanner(
  config: BillPaidScannerConfig,
): (savedCursor: string | null) => AsyncGenerator<BillPaidPage> {
  const rpc = createRpc(config);
  const pageLimit = config.pageLimit ?? 500;

  return async function* scanBillPaidEvents(savedCursor) {
    const health = await rpc<GetHealthResult>("getHealth", {});
    const tip = health.latestLedger;
    if (typeof tip !== "number") {
      throw new OnchainVerificationError("Stellar RPC getHealth did not report a latest ledger", "rpc_error");
    }
    const oldest = health.oldestLedger ?? 0;

    let cursor: string | null = null;
    let fromLedger = Math.min(tip, Math.max(tip - config.lookbackLedgers, oldest + RETENTION_MARGIN));
    let missedLedgers: BillPaidPage["missedLedgers"] = null;
    const savedLedger = savedCursor ? cursorLedger(savedCursor) : -1;
    if (savedCursor && savedLedger >= 0 && savedLedger <= tip + MAX_CURSOR_LEAD) {
      if (savedLedger >= tip) {
        yield {
          payments: [],
          malformed: null,
          resumeCursor: savedCursor,
          fromLedger: savedLedger,
          tip,
          atTip: true,
          missedLedgers: null,
        };
        return;
      }
      if (savedLedger < oldest) {
        fromLedger = Math.min(tip, oldest + RETENTION_MARGIN);
        // From the saved ledger itself: a cursor can stop part way through it.
        missedLedgers = { from: savedLedger, to: fromLedger - 1 };
      } else {
        cursor = savedCursor;
        fromLedger = savedLedger;
      }
    }

    const seen = new Set<string>();
    while (true) {
      const result = await rpc<GetEventsResult>("getEvents", {
        ...(cursor ? {} : { startLedger: fromLedger }),
        filters: [{ type: "contract", contractIds: [config.routerContractId] }],
        pagination: { limit: pageLimit, ...(cursor ? { cursor } : {}) },
      });
      let events = result.events ?? [];
      let next = result.cursor ?? null;

      // An empty page is NOT the end: one call scans a limited number of
      // ledgers (10,000 on testnet) and returns a cursor for the rest. Only
      // a cursor at the tip ends the scan - and not after a full page,
      // because the tip ledger may hold more events.
      const full = events.length >= pageLimit;
      const atTip = !next || (!full && cursorLedger(next) >= tip);

      if (full) {
        // The last transaction may continue on the next page. Leave all of
        // it for then, so its payments are always judged together.
        const cutHash = events[events.length - 1]?.txHash;
        let keep = events.length;
        while (keep > 0 && events[keep - 1]?.txHash === cutHash) keep--;
        const lastKept = events[keep - 1]?.id;
        if (lastKept) {
          events = events.slice(0, keep);
          next = lastKept;
        }
      }
      if (!atTip && next === cursor) {
        throw new OnchainVerificationError("Stellar RPC getEvents made no progress", "rpc_error");
      }

      const page: BillPaidPage = {
        payments: [],
        malformed: null,
        resumeCursor: next,
        fromLedger,
        tip,
        atTip,
        missedLedgers,
      };
      missedLedgers = null;
      for (const event of events) {
        if (!event || event.contractId !== config.routerContractId) continue;
        if (event.inSuccessfulContractCall === false) continue;
        if (event.id) {
          // A repeat would look like the same order being paid twice.
          if (seen.has(event.id)) continue;
          seen.add(event.id);
        }
        const parsed = decodeBillPaid(event, config.routerContractId);
        const ledgerClosedAt = closeTime(event);
        if (parsed) {
          // A payment we can read, minus what the RPC should have said about
          // it. That is the RPC's fault: stop here and try again later.
          if (!ledgerClosedAt || !event.txHash) {
            throw new OnchainVerificationError("Stellar RPC left out a payment's close time or tx hash", "rpc_error");
          }
          page.payments.push({ ...parsed, txHash: event.txHash.toLowerCase(), ledgerClosedAt });
        } else if (decodeScVal(event.topic?.[0]) === "bill_paid") {
          const ledger = event.ledger ?? fromLedger;
          page.malformed ??= { fromLedger: ledger, toLedger: ledger, count: 0, txHashes: [] };
          page.malformed.toLedger = ledger;
          page.malformed.count++;
          if (page.malformed.txHashes.length < 5) page.malformed.txHashes.push(event.txHash ?? "unknown");
        }
      }
      yield page;
      if (atTip) return;
      cursor = next;
    }
  };
}
