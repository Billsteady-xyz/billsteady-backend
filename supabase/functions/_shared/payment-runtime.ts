// The settlement half of the composition root, shared by `api` and
// `reconcile`. Both can settle an order, so they must agree on the mode, the
// router, and the tokens; one copy makes that true by construction.
import { requireEnv } from "./env.ts";
import type { AssetCode } from "./api-handler.ts";
import type { OrchestrationDeps } from "./payment-orchestration.ts";

const DEFAULT_STELLAR_RPC_URL = "https://soroban-testnet.stellar.org";

// The Stellar Asset Contract (SAC) addresses `pay()` may move, for the two
// supported assets. These are testnet defaults, mirroring the web app's
// testnet defaults (src/lib/stellar.ts) - on mainnet both MUST be set via
// env, exactly as the web requires VITE_ROUTER_CONTRACT_ID/VITE_USDC_ISSUER.
// Confirmed against Circle's published Stellar testnet USDC issuer and the
// native SAC address, not guessed.
const XLM_NATIVE_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_TESTNET_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

export function expectedTokenAddress(assetCode: AssetCode): string {
  return assetCode === "XLM"
    ? (Deno.env.get("XLM_TOKEN_ADDRESS") ?? XLM_NATIVE_TESTNET)
    : (Deno.env.get("USDC_TOKEN_ADDRESS") ?? USDC_TESTNET_SAC);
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
