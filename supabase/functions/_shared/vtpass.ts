// VTpass merchant-verify client: confirms a meter/smartcard/customer
// reference is real before a payment order is created, and (for services
// that return one) the amount due.
//
// Endpoint shape here follows VTpass's publicly documented API
// (`POST {baseUrl}/merchant-verify` with `api-key`/`secret-key` headers and
// a `{billersCode, serviceID}` body, response `{code, content: {...}}`) -
// this is the commonly-documented pattern, but exactly like TERMII_BASE_URL
// elsewhere in this repo, it has NOT been confirmed against a real VTpass
// sandbox account (none exists yet - see billsteady-backend issue #4).
// Treat every field name here as provisional until checked against a real
// response.
export interface VtpassVerifyResult {
  customerName: string;
  /** Null for services (e.g. prepaid electricity) where VTpass doesn't
   * return a fixed amount from verification alone - the caller provides
   * the amount to pay in that case. Non-null for fixed-amount services
   * (e.g. postpaid electricity, some cable bundles). */
  amountDue: number | null;
  raw: unknown;
}

export interface VtpassClient {
  verifyMerchant(opts: { serviceID: string; billersCode: string }): Promise<VtpassVerifyResult>;
}

export class VtpassError extends Error {
  constructor(message: string, public readonly raw: unknown) {
    super(message);
    this.name = "VtpassError";
  }
}

/** Bounded so a hung VTpass cannot hold an Edge Function invocation. */
const FETCH_TIMEOUT_MS = 15_000;

export function createVtpassClient(opts: {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  fetchImpl?: typeof fetch;
}): VtpassClient {
  const doFetch = opts.fetchImpl ?? fetch;

  return {
    async verifyMerchant({ serviceID, billersCode }) {
      const res = await doFetch(`${opts.baseUrl}/merchant-verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-key": opts.apiKey,
          "secret-key": opts.secretKey,
        },
        body: JSON.stringify({ billersCode, serviceID }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      const body = await res.json().catch(() => null);

      if (!res.ok || !body || typeof body !== "object") {
        throw new VtpassError(`VTpass verify failed with status ${res.status}`, body);
      }

      // VTpass returns HTTP 200 with a business code; `000` is success. Any
      // other code must not be treated as a verified bill just because a
      // content object came with it. The exact code set is still
      // unconfirmed against a sandbox (issue #4), so only reject what is
      // unambiguously not the documented success code.
      const code = (body as Record<string, unknown>).code;
      if (typeof code === "string" && code !== "000") {
        throw new VtpassError(`VTpass verify failed with code ${code}`, body);
      }

      const content = (body as Record<string, unknown>).content;
      if (!content || typeof content !== "object") {
        throw new VtpassError("VTpass verify response missing content", body);
      }

      const customerName = (content as Record<string, unknown>).Customer_Name;
      if (typeof customerName !== "string" || customerName.length === 0) {
        throw new VtpassError("VTpass verify response missing Customer_Name", body);
      }

      const rawAmount = (content as Record<string, unknown>).Current_Bill_Amount;
      const amountDue = typeof rawAmount === "string" || typeof rawAmount === "number" ? Number(rawAmount) : null;

      return {
        customerName,
        amountDue: amountDue !== null && Number.isFinite(amountDue) ? amountDue : null,
        raw: body,
      };
    },
  };
}
