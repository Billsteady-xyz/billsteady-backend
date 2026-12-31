// VTpass client: check a meter, buy, and ask what became of a purchase.
//
// Written from VTpass's public documentation (vtpass.com/documentation, read
// 2026-12-30). NOT yet run against a sandbox account: none exists.
//
// The rule that matters: a purchase has three outcomes, not two. VTpass says
// to treat a timeout, a missing reply, or any reply it does not document as
// PENDING. Calling one of those "failed" would refund a bill that was paid.
import type { SettlementResult } from "./payment-orchestration.ts";

export type MeterType = "prepaid" | "postpaid";

export interface VtpassVerifyResult {
  customerName: string;
  /** Naira. Null when the payer chooses the amount (prepaid electricity). */
  amountDue: number | null;
  /** Naira. Null when VTpass gives no minimum. */
  minimumAmount: number | null;
  raw: unknown;
}

export interface VtpassPurchase {
  requestId: string;
  serviceID: string;
  amountKobo: number;
  /** 0803... */
  phone: string;
  /** Electricity only. */
  meter?: { number: string; type: MeterType };
}

export interface VtpassClient {
  verifyMerchant(opts: { serviceID: string; billersCode: string; type?: MeterType }): Promise<VtpassVerifyResult>;
  /** Never throws: anything unclear is `pending`. */
  pay(purchase: VtpassPurchase): Promise<SettlementResult>;
  /** Never throws. Asks about an earlier purchase; cannot buy anything. */
  requery(requestId: string): Promise<SettlementResult>;
}

export class VtpassError extends Error {
  constructor(
    message: string,
    public readonly raw: unknown,
    /** rejected: VTpass answered, and the customer number is no good.
     * unavailable: no usable answer, so it says nothing about the number. */
    public readonly kind: "rejected" | "unavailable" = "unavailable",
  ) {
    super(message);
    this.name = "VtpassError";
  }
}

/** Bounded so a hung VTpass cannot hold an Edge Function invocation. */
const FETCH_TIMEOUT_MS = 15_000;
/** Longer, since a purchase cut short has to be chased. Still well under the
 * web app's own 45 seconds. */
const PAY_TIMEOUT_MS = 25_000;

/** Codes that mean "nothing was bought" in reply to /pay. Everything not
 * listed is pending, including 014 (id already used), 019 (likely duplicate)
 * and 083 (system error). */
const PAY_FAILED = new Set([
  "010", "011", "012", "013", "016", "017", "018", "020", "021", "022", "023", "024", "027", "028", "030", "031",
  "032", "034", "035", "040", "085", "087", "091",
]);
/** Codes that mean the purchase failed in reply to /requery. Much shorter:
 * "invalid credentials" here is about the question, not the purchase. And 015
 * (id not known) can simply mean that /pay has not reached them yet. */
const REQUERY_FAILED = new Set(["016", "040", "091"]);

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? v as Json : {});
const asText = (v: unknown): string | null => {
  const text = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return text && text.toUpperCase() !== "N/A" ? text : null;
};
const asNaira = (v: unknown): number | null => {
  const text = asText(v);
  const n = text === null ? NaN : Number(text);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * YYYYMMDDHHmm in Lagos time, then part of the order id. VTpass refuses an id
 * whose date is not today, so it is made once, just before paying, and saved.
 */
export function createRequestId(orderId: string, now: Date = new Date()): string {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000); // UTC+1, no daylight saving
  return lagos.toISOString().replace(/\D/g, "").slice(0, 12) + orderId.replace(/-/g, "").slice(0, 20);
}

/** Pure. What a /pay or /requery reply says about the purchase. */
export function readTransaction(
  httpStatus: number,
  body: unknown,
  requestId: string,
  from: "pay" | "requery",
): SettlementResult {
  const reply = asObject(body);
  const code = asText(reply.code);
  if (httpStatus >= 500 || code === null) return { pending: `VTpass answered ${httpStatus} with no usable code` };

  if (code === "000") {
    const tx = asObject(asObject(reply.content).transactions);
    if (tx.status !== "delivered") return { pending: `VTpass status ${asText(tx.status) ?? "missing"}` };
    const answeredId = asText(reply.requestId);
    if (answeredId !== null && answeredId !== requestId) {
      return { pending: "VTpass answered about a different purchase" };
    }
    // "Token : 2636 2054 ...". Kept short: the full reply repeats the
    // customer's name, address and phone number.
    const token = (asText(reply.token) ?? asText(reply.purchased_code))?.replace(/^token\s*:\s*/i, "") || null;
    return {
      providerRef: asText(tx.transactionId) ?? requestId,
      receipt: { requestId, token, units: asText(reply.units), transactionDate: asText(reply.transaction_date) },
    };
  }
  return (from === "pay" ? PAY_FAILED : REQUERY_FAILED).has(code)
    ? { error: `VTpass code ${code}` }
    : { pending: `VTpass code ${code}` };
}

export function createVtpassClient(opts: {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
}): VtpassClient {
  const doFetch = opts.fetchImpl ?? fetch;

  async function post(path: string, body: Json, timeoutMs: number): Promise<{ status: number; body: unknown }> {
    const res = await doFetch(`${opts.baseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": opts.apiKey,
        "secret-key": opts.secretKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async function transact(from: "pay" | "requery", requestId: string, body: Json): Promise<SettlementResult> {
    try {
      const reply = await post(`/${from}`, { request_id: requestId, ...body }, from === "pay" ? PAY_TIMEOUT_MS : FETCH_TIMEOUT_MS);
      return readTransaction(reply.status, reply.body, requestId, from);
    } catch (err) {
      return { pending: `no answer from VTpass /${from}: ${err instanceof Error ? err.name : "unknown error"}` };
    }
  }

  return {
    async verifyMerchant({ serviceID, billersCode, type }) {
      const { status, body } = await post(
        "/merchant-verify",
        { billersCode, serviceID, ...(type ? { type } : {}) },
        FETCH_TIMEOUT_MS,
      );
      if (status < 200 || status > 299 || !body || typeof body !== "object") {
        throw new VtpassError(`VTpass verify failed with status ${status}`, body);
      }

      // HTTP 200 with a business code. 000 is success; 020 is documented as
      // "biller confirmed".
      const code = asText((body as Json).code);
      if (code !== null && code !== "000" && code !== "020") {
        throw new VtpassError(`VTpass verify failed with code ${code}`, body);
      }

      const content = (body as Json).content;
      if (!content || typeof content !== "object") {
        throw new VtpassError("VTpass verify response missing content", body);
      }
      const info = content as Json;
      const customerName = info.Customer_Name;
      if (info.WrongBillersCode === true || typeof customerName !== "string" || customerName.length === 0) {
        throw new VtpassError("VTpass does not know this customer number", body, "rejected");
      }
      if (asText(info.Can_Vend)?.toLowerCase() === "no") {
        throw new VtpassError("VTpass cannot sell to this meter", body, "rejected");
      }
      const actual = asText(info.Meter_Type)?.toLowerCase();
      if (type && (actual === "prepaid" || actual === "postpaid") && actual !== type) {
        throw new VtpassError(`this meter is ${actual}`, body, "rejected");
      }

      return {
        customerName,
        amountDue: asNaira(info.Current_Bill_Amount),
        minimumAmount: asNaira(info.Min_Purchase_Amount) ?? asNaira(info.Minimum_Amount),
        raw: body,
      };
    },

    pay({ requestId, serviceID, amountKobo, phone, meter }) {
      return transact("pay", requestId, {
        serviceID,
        amount: amountKobo / 100, // VTpass takes naira
        phone,
        ...(meter ? { billersCode: meter.number, variation_code: meter.type } : {}),
      });
    },

    requery(requestId) {
      return transact("requery", requestId, {});
    },
  };
}
