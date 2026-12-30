// The `api` Edge Function: the real composition root for api-handler.ts.
//
// Everything that decides whether a bill gets paid lives behind this
// handler. This file only:
//   - reads configuration from the environment (once, at boot),
//   - constructs the PostgREST store, the Stellar RPC verifier, the rate
//     source and the VTpass client,
//   - hands them to handleApiRequest().
//
// Settlement mode is explicit, never "are the VTpass keys missing":
//
//   BILLSTEADY_DEMO_MODE=true  -> verify + pay are stubs. Impossible to
//                                 enable by accident: it is set by name.
//   BILLSTEADY_DEMO_MODE unset -> VTpass, for real. The keys are required,
//                                 and test money must meet the test VTpass
//                                 (see assertVtpassMatchesNetwork).
import {
  type ApiDeps,
  type Biller,
  type BillVerification,
  ApiError,
  DEFAULT_MAX_ORDER_AMOUNT_KOBO,
  MIN_ORDER_AMOUNT_KOBO,
  handleApiRequest,
} from "../_shared/api-handler.ts";
import { positiveIntEnv, requireEnv } from "../_shared/env.ts";
import { loadSettlement, loadTokenAddresses, onchainConfig } from "../_shared/payment-runtime.ts";
import { fetchNgnRates } from "../_shared/rates.ts";
import { createRateLimiter } from "../_shared/rate-limit.ts";
import { createApiStore } from "../_shared/supabase-db.ts";
import { createPostgrestClient } from "../_shared/supabase-rest.ts";
import { createOnchainVerifier, type OnchainVerificationCode, OnchainVerificationError } from "../_shared/stellar-rpc.ts";
import { type MeterType, VtpassError } from "../_shared/vtpass.ts";

const DEFAULT_QUOTE_TTL_SECONDS = 600;
/** Shown to someone who has just paid, so each one says what to do next. */
const VERIFICATION_MESSAGES: Record<OnchainVerificationCode, string> = {
  rpc_error: "We could not reach the Stellar network to check your payment. Please try again in a moment.",
  tx_not_found: "We cannot see that payment on the Stellar network yet. Please wait a few seconds and try again.",
  tx_failed: "That transaction did not go through on the Stellar network, so no bill was paid.",
  event_not_found: "That transaction is not a BillSteady payment.",
  order_ref_not_found: "That transaction did not pay for this order.",
  ambiguous_event: "That transaction paid for this order more than once. Please contact support.",
};

export function buildDeps(): ApiDeps {
  const maxOrderAmountKobo = positiveIntEnv("MAX_ORDER_AMOUNT_KOBO", DEFAULT_MAX_ORDER_AMOUNT_KOBO);
  if (maxOrderAmountKobo < MIN_ORDER_AMOUNT_KOBO) {
    throw new Error(`MAX_ORDER_AMOUNT_KOBO must be at least ${MIN_ORDER_AMOUNT_KOBO}`);
  }

  const client = createPostgrestClient({
    url: requireEnv("SUPABASE_URL"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  });

  const settlement = loadSettlement();
  const expectedTokenAddress = loadTokenAddresses();
  const verifyOnchain = createOnchainVerifier(onchainConfig());

  const store = createApiStore(client, settlement);

  async function verifyBillerCustomer(
    biller: Biller,
    customerRef: string,
    meterType: MeterType | null,
  ): Promise<BillVerification> {
    if (!settlement.vtpass) return { customerName: "Test customer", amountKobo: biller.demoAmountKobo };
    // VTpass has no name to check for a phone number.
    if (biller.category === "airtime") return { customerName: biller.displayName, amountKobo: null };
    try {
      const result = await settlement.vtpass.verifyMerchant({
        serviceID: biller.serviceId,
        billersCode: customerRef,
        type: meterType ?? undefined,
      });
      // VTpass reports naira; the rest of this codebase is integer kobo.
      const kobo = (naira: number | null) => (naira === null ? null : Math.round(naira * 100));
      return {
        customerName: result.customerName,
        amountKobo: kobo(result.amountDue),
        minAmountKobo: kobo(result.minimumAmount),
      };
    } catch (err) {
      console.error(`api: VTpass verify failed: ${err instanceof Error ? err.message : "unknown error"}`);
      if (err instanceof VtpassError && err.kind === "rejected") {
        throw new ApiError(
          400,
          "We could not find that meter. Check the number, and whether it is prepaid or postpaid.",
          "unknown_customer",
        );
      }
      throw new ApiError(503, "We could not check that number right now. Please try again in a moment.", "biller_unavailable");
    }
  }

  return {
    ...store,
    jwtSecret: requireEnv("SESSION_JWT_SECRET"),
    jwtIssuer: Deno.env.get("SESSION_JWT_ISSUER") ?? "billsteady",
    rateLimit: createRateLimiter(client),
    now: () => new Date(),
    quoteTtlSeconds: positiveIntEnv("QUOTE_TTL_SECONDS", DEFAULT_QUOTE_TTL_SECONDS),
    maxOrderAmountKobo,
    generateOrderRef: () => crypto.getRandomValues(new Uint8Array(32)),
    canSettle: settlement.canSettle,
    verifyBillerCustomer,
    getRates: () => fetchNgnRates(),
    expectedTokenAddress,
    async verifyOnchainPayment(txHash: string, expectedOrderRefHex?: string) {
      try {
        return await verifyOnchain(txHash, expectedOrderRefHex);
      } catch (err) {
        if (err instanceof OnchainVerificationError) {
          console.error(`api: could not verify ${txHash}: ${err.code}: ${err.message}`);
          throw new ApiError(400, VERIFICATION_MESSAGES[err.code], "onchain_verification_failed");
        }
        throw err;
      }
    },
  };
}

if (import.meta.main) {
  const deps = buildDeps();
  Deno.serve((req) => handleApiRequest(req, deps));
}
