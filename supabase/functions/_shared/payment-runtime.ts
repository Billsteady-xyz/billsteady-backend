// The settlement half of the composition root, shared by `api` and
// `reconcile`. Both can settle an order, so they must agree on the mode, the
// router, and the tokens; one copy makes that true by construction.
import { requireEnv } from "./env.ts";
import type { AssetCode } from "./api-handler.ts";
import type { OrchestrationDeps } from "./payment-orchestration.ts";

const DEFAULT_STELLAR_RPC_URL = "https://soroban-testnet.stellar.org";

// The Stellar Asset Contract (SAC) addresses `pay()` may move, for the two
// supported assets. These are testnet defaults, mirroring the web app's
// testnet defaults (src/lib/stellar.ts) - off testnet both MUST be set via
// env (loadTokenAddresses refuses to start otherwise), exactly as the web requires VITE_ROUTER_CONTRACT_ID/VITE_USDC_ISSUER.
// Confirmed against Circle's published Stellar testnet USDC issuer and the
// native SAC address, not guessed.
const XLM_NATIVE_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_TESTNET_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/**
 * Call once at boot. Off testnet the defaults above are wrong: every real
 * payment would look like it was made in the wrong asset, so a missing
 * address must stop the function from starting.
 */
export function loadTokenAddresses(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): (assetCode: AssetCode) => string {
  const testnet = (env("SEP10_NETWORK_PASSPHRASE") || TESTNET_PASSPHRASE) === TESTNET_PASSPHRASE &&
    (env("STELLAR_RPC_URL") || DEFAULT_STELLAR_RPC_URL).includes("testnet");
  const address = (name: string, testnetDefault: string): string => {
    const value = env(name) || (testnet ? testnetDefault : "");
    if (!value) throw new Error(`${name} must be set explicitly when the network or RPC is not testnet`);
    return value;
  };
  const addresses: Record<AssetCode, string> = {
    XLM: address("XLM_TOKEN_ADDRESS", XLM_NATIVE_TESTNET),
    USDC: address("USDC_TOKEN_ADDRESS", USDC_TESTNET_SAC),
  };
  return (assetCode) => addresses[assetCode];
}

export function onchainConfig(): { rpcUrl: string; routerContractId: string } {
  return {
    rpcUrl: Deno.env.get("STELLAR_RPC_URL") ?? DEFAULT_STELLAR_RPC_URL,
    routerContractId: requireEnv("ROUTER_CONTRACT_ID"),
  };
}

/** Stored as failure_reason and shown to the user as written. */
export const SETTLEMENT_UNAVAILABLE_REASON =
  "We could not pay this biller, so the bill has not been paid. You are owed a full refund.";

export function createSettler(demoMode: boolean): OrchestrationDeps["payViaVtpass"] {
  return (order) => {
    if (demoMode) {
      return Promise.resolve({ providerRef: `demo-${crypto.randomUUID()}`, receipt: { mode: "demo" } });
    }
    // Honest, recorded failure: VTpass /pay is not implemented (no sandbox
    // account, and it needs a payer phone this order does not carry). The
    // order is already `funded`, so it lands in `failed`, not `paid`.
    console.error(`settlement: VTpass /pay is not implemented; order ${order.id} is owed a refund`);
    return Promise.resolve({ error: SETTLEMENT_UNAVAILABLE_REASON });
  };
}
