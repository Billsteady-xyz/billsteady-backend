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
  handleApiRequest,
} from "../_shared/api-handler.ts";
import { fetchNgnRates } from "../_shared/rates.ts";
import { createApiStore } from "../_shared/supabase-db.ts";
import { createPostgrestClient } from "../_shared/supabase-rest.ts";
import { createOnchainVerifier, OnchainVerificationError } from "../_shared/stellar-rpc.ts";
import { createVtpassClient } from "../_shared/vtpass.ts";

const DEFAULT_QUOTE_TTL_SECONDS = 600;
const DEFAULT_STELLAR_RPC_URL = "https://soroban-testnet.stellar.org";

// The Stellar Asset Contract (SAC) addresses `pay()` may move, for the two
// supported assets. These are testnet defaults, mirroring the web app's
// testnet defaults (src/lib/stellar.ts) - on mainnet both MUST be set via
// env, exactly as the web requires VITE_ROUTER_CONTRACT_ID/VITE_USDC_ISSUER.
// Confirmed against Circle's published Stellar testnet USDC issuer and the
// native SAC address, not guessed.
const XLM_NATIVE_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_TESTNET_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`missing required env var ${name}`);
  return value;
}

function envFlag(name: string): boolean {
  const value = Deno.env.get(name);
  return value === "true" || value === "1";
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

export function buildDeps(): ApiDeps {
  const demoMode = envFlag("BILLSTEADY_DEMO_MODE");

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

  const verifyOnchain = createOnchainVerifier({
    rpcUrl: Deno.env.get("STELLAR_RPC_URL") ?? DEFAULT_STELLAR_RPC_URL,
    routerContractId: requireEnv("ROUTER_CONTRACT_ID"),
  });

  const store = createApiStore(client, {
    payViaVtpass() {
      if (demoMode) {
        return Promise.resolve({ providerRef: `demo-${crypto.randomUUID()}`, receipt: { mode: "demo" } });
      }
      // Honest, recorded failure - see the header comment. The order is
      // already `funded` by the time this is called, so it lands in
      // `failed` (refund owed), not `paid`.
      return Promise.resolve({
        error:
          "VTpass payment settlement is not implemented yet: no sandbox account, and /pay needs a payer phone this order does not carry",
      });
    },
  });

  async function verifyBillerCustomer(biller: Biller, customerRef: string): Promise<BillVerification> {
    if (!vtpass) {
      return {
        customerName: `Demo customer (${biller.displayName} stub)`,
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
    now: () => new Date(),
    quoteTtlSeconds: positiveIntEnv("QUOTE_TTL_SECONDS", DEFAULT_QUOTE_TTL_SECONDS),
    generateOrderRef: () => crypto.getRandomValues(new Uint8Array(32)),
    verifyBillerCustomer,
    getRates: () => fetchNgnRates(),
    expectedTokenAddress: (assetCode) =>
      assetCode === "XLM"
        ? (Deno.env.get("XLM_TOKEN_ADDRESS") ?? XLM_NATIVE_TESTNET)
        : (Deno.env.get("USDC_TOKEN_ADDRESS") ?? USDC_TESTNET_SAC),
    async verifyOnchainPayment(txHash: string, expectedOrderRefHex?: string) {
      try {
        return await verifyOnchain(txHash, expectedOrderRefHex);
      } catch (err) {
        if (err instanceof OnchainVerificationError) {
          throw new ApiError(400, err.message, "onchain_verification_failed");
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
