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
// stays in api-handler.ts, next to the other order checks.
import { scValToNative, xdr } from "npm:@stellar/stellar-sdk@13";
import { type BillPaidEvent, parseBillPaidEvent } from "./payment-event-indexer.ts";

export type OnchainVerificationCode =
  | "rpc_error"
  | "tx_not_found"
  | "tx_failed"
  | "event_not_found";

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
  type?: string;
  ledger?: number;
  contractId?: string;
  txHash?: string;
  topic?: unknown[];
  value?: unknown;
}

interface GetTransactionResult {
  status?: string;
  ledger?: number;
}

interface GetEventsResult {
  events?: RpcEvent[];
  cursor?: string;
}

function decodeScVal(encoded: unknown): unknown {
  if (typeof encoded !== "string") return null;
  try {
    return scValToNative(xdr.ScVal.fromXDR(encoded, "base64"));
  } catch {
    return null;
  }
}

export function createOnchainVerifier(config: OnchainVerifierConfig): (txHash: string) => Promise<BillPaidEvent> {
  const doFetch = config.fetchImpl ?? fetch;
  let nextId = 1;

  async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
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
  }

  return async function verifyOnchainPayment(txHash: string): Promise<BillPaidEvent> {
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

    // The event is emitted in the transaction's own ledger. Start there and
    // let RPC run to the latest ledger (endLedger is omitted deliberately:
    // the tx's ledger may *be* the latest, so ledger + 1 is not always a
    // valid bound), then match the tx hash locally.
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
        if (event.type !== "contract") continue;
        if (event.contractId !== config.routerContractId) continue;
        if (event.txHash?.toLowerCase() !== normalized) continue;

        const parsed = parseBillPaidEvent({
          type: event.type,
          topic: (event.topic ?? []).map(decodeScVal),
          value: decodeScVal(event.value),
        });
        if (parsed) return parsed;
      }

      // A short page means there is nothing after it.
      if (!result.cursor || events.length === 0) break;
      cursor = result.cursor;
    }

    throw new OnchainVerificationError(
      "no BillPaid event from the BillPaymentRouter was found for this transaction",
      "event_not_found",
    );
  };
}
