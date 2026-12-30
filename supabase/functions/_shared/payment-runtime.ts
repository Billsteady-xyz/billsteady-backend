// The settlement half of the composition root, shared by `api` and
// `reconcile`. Both can settle an order, so they must agree on the mode, the
// router, and the tokens; one copy makes that true by construction.
import { envFlag, requireEnv } from "./env.ts";
import type { AssetCode, Biller } from "./api-handler.ts";
import type { OrchestrationDeps, PaymentOrderRow, SettlementResult } from "./payment-orchestration.ts";
import { toLocalPhone } from "./phone.ts";
import { createVtpassClient, type VtpassClient } from "./vtpass.ts";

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

/**
 * Real money must buy real electricity, and test money must not. Testnet coins
 * are free, so paired with the live VTpass account they would hand out free
 * electricity; mainnet coins paired with the sandbox would take money and
 * deliver nothing. Refuses to start on either, or on anything in between.
 */
export function assertVtpassMatchesNetwork(
  baseUrl: string,
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): void {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:") throw new Error("VTPASS_BASE_URL must use https");
  const sandbox = url.hostname === "sandbox.vtpass.com";
  const testPassphrase = (env("SEP10_NETWORK_PASSPHRASE") || TESTNET_PASSPHRASE) === TESTNET_PASSPHRASE;
  const testRpc = (env("STELLAR_RPC_URL") || DEFAULT_STELLAR_RPC_URL).includes("testnet");
  if (sandbox !== testPassphrase || sandbox !== testRpc) {
    throw new Error(
      "VTPASS_BASE_URL, SEP10_NETWORK_PASSPHRASE and STELLAR_RPC_URL must all be test, or all be live",
    );
  }
}

/** Categories we can buy with what an order carries. Data, TV and exams also
 * need a plan code that nothing collects yet, so they are not offered: taking
 * the money first and owing a refund is not an option. */
const SETTLEABLE: readonly Biller["category"][] = ["electricity", "airtime"];

export interface Settlement {
  /** null in demo mode. */
  vtpass: VtpassClient | null;
  canSettle(biller: Biller): boolean;
  payViaVtpass: OrchestrationDeps["payViaVtpass"];
  querySettlement: OrchestrationDeps["querySettlement"];
}

/** Shaped like a real 20-digit token, and useless on any meter. */
const DEMO_TOKEN = "00000000000000000000";

export function createSettlement(vtpass: VtpassClient | null): Settlement {
  if (!vtpass) {
    const settle = (order: PaymentOrderRow) =>
      Promise.resolve({
        providerRef: `demo-${crypto.randomUUID()}`,
        receipt: { mode: "demo", token: order.meterType === "prepaid" ? DEMO_TOKEN : null },
      });
    return { vtpass, canSettle: () => true, payViaVtpass: settle, querySettlement: settle };
  }

  /** VTpass's code goes to the log; the user gets a sentence. */
  const forUser = (order: PaymentOrderRow, result: SettlementResult): SettlementResult => {
    if (!("error" in result)) return result;
    console.error(`settlement: order ${order.id} is owed a refund: ${result.error}`);
    return { error: SETTLEMENT_UNAVAILABLE_REASON };
  };

  return {
    vtpass,
    canSettle: (biller) => SETTLEABLE.includes(biller.category),
    async payViaVtpass(order) {
      const { providerRequestId: requestId, payerPhone, meterType } = order;
      // An order from before migration 0014: nothing has been bought yet.
      if (!requestId || !payerPhone) return forUser(order, { error: "order lacks a phone number or purchase id" });
      return forUser(
        order,
        await vtpass.pay({
          requestId,
          serviceID: order.billerId,
          amountKobo: order.amountKobo,
          phone: toLocalPhone(payerPhone),
          meter: meterType ? { number: order.customerRef, type: meterType } : undefined,
        }),
      );
    },
    async querySettlement(order) {
      if (!order.providerRequestId) return { pending: "no purchase id on record" };
      return forUser(order, await vtpass.requery(order.providerRequestId));
    },
  };
}

/** Call once at boot. BILLSTEADY_DEMO_MODE=true buys nothing; otherwise the
 * VTpass settings are required. */
export function loadSettlement(): Settlement {
  if (envFlag("BILLSTEADY_DEMO_MODE")) return createSettlement(null);
  const baseUrl = requireEnv("VTPASS_BASE_URL");
  assertVtpassMatchesNetwork(baseUrl);
  return createSettlement(createVtpassClient({
    baseUrl,
    apiKey: requireEnv("VTPASS_API_KEY"),
    secretKey: requireEnv("VTPASS_SECRET_KEY"),
  }));
}
