// The `api` Edge Function: the real composition root for api-handler.ts.
//
// Everything that decides whether a bill gets paid lives behind this
// handler. This file only:
//   - reads configuration from the environment (once, at boot),
//   - constructs the PostgREST store, the Stellar RPC verifier, the rate
//     source and the VTpass client,
//   - hands them to handleApiRequest().
//
// Settlement is deliberately split by an explicit mode rather than by
// "are the VTpass keys missing":
//
//   BILLSTEADY_DEMO_MODE=true  -> verify + pay are stubs. Safe for local
//                                 development/E2E, impossible to enable by
//                                 accident because it must be set by name.
//   BILLSTEADY_DEMO_MODE unset -> VTpass keys are required. Bill
//                                 verification goes to VTpass for real.
//                                 Payment settlement is NOT implemented
//                                 yet (no sandbox account, and VTpass's
//                                 /pay needs a payer phone this order does
//                                 not carry) and returns a recorded failure
//                                 - it never pretends an order was paid.
//
// That last point matters: a real on-chain payment with a failed
// settlement must surface as `failed` (refund owed), never as `paid`.
import {
  type ApiDeps,
  type Biller,
  type BillVerification,
  ApiError,
  DEFAULT_MAX_ORDER_AMOUNT_KOBO,
  MIN_ORDER_AMOUNT_KOBO,
  handleApiRequest,
} from "../_shared/api-handler.ts";
import { envFlag, positiveIntEnv, requireEnv } from "../_shared/env.ts";
import { createSettler, loadTokenAddresses, onchainConfig } from "../_shared/payment-runtime.ts";
import { fetchNgnRates } from "../_shared/rates.ts";
import { createRateLimiter } from "../_shared/rate-limit.ts";
import { createApiStore } from "../_shared/supabase-db.ts";
import { createPostgrestClient } from "../_shared/supabase-rest.ts";
import { createOnchainVerifier, type OnchainVerificationCode, OnchainVerificationError } from "../_shared/stellar-rpc.ts";
import { createVtpassClient } from "../_shared/vtpass.ts";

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
  const demoMode = envFlag("BILLSTEADY_DEMO_MODE");

  const maxOrderAmountKobo = positiveIntEnv("MAX_ORDER_AMOUNT_KOBO", DEFAULT_MAX_ORDER_AMOUNT_KOBO);
  if (maxOrderAmountKobo < MIN_ORDER_AMOUNT_KOBO) {
    throw new Error(`MAX_ORDER_AMOUNT_KOBO must be at least ${MIN_ORDER_AMOUNT_KOBO}`);
  }

  const client = createPostgrestClient({
    url: requireEnv("SUPABASE_URL"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  });

  const vtpass = demoMode
    ? null
    : createVtpassClient({
      baseUrl: requireEnv("VTPASS_BASE_URL"),
      apiKey: requireEnv("VTPASS_API_KEY"),
      secretKey: requireEnv("VTPASS_SECRET_KEY"),
    });

  const expectedTokenAddress = loadTokenAddresses();
  const verifyOnchain = createOnchainVerifier(onchainConfig());

  const store = createApiStore(client, { payViaVtpass: createSettler(demoMode) });

  async function verifyBillerCustomer(biller: Biller, customerRef: string): Promise<BillVerification> {
    if (!vtpass) {
      return {
        customerName: "Test customer",
        amountKobo: biller.demoAmountKobo,
      };
    }
    const result = await vtpass.verifyMerchant({
      serviceID: biller.serviceId,
      billersCode: customerRef,
    });
    return {
      customerName: result.customerName,
      // VTpass reports naira; the rest of this codebase is integer kobo.
      amountKobo: result.amountDue === null ? null : Math.round(result.amountDue * 100),
    };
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
