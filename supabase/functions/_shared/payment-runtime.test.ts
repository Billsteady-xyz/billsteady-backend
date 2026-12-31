import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import type { Biller } from "./api-handler.ts";
import type { PaymentOrderRow, SettlementResult } from "./payment-orchestration.ts";
import {
  assertVtpassMatchesNetwork,
  createSettlement,
  loadTokenAddresses,
  SETTLEMENT_UNAVAILABLE_REASON,
} from "./payment-runtime.ts";
import type { VtpassClient } from "./vtpass.ts";

const load = (env: Record<string, string>) => loadTokenAddresses((name) => env[name]);
const MAINNET = "Public Global Stellar Network ; September 2015";

Deno.test("token addresses: testnet has defaults, which env can override", () => {
  assertEquals(load({})("XLM").slice(0, 5), "CDLZF");
  assertEquals(load({ SEP10_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015" })("USDC").slice(0, 5), "CBIEL");
  assertEquals(load({ USDC_TOKEN_ADDRESS: "CX" })("USDC"), "CX");
});

Deno.test("token addresses: off testnet both must be set, or the function does not start", () => {
  const networks: Array<Record<string, string>> = [
    { SEP10_NETWORK_PASSPHRASE: MAINNET },
    { STELLAR_RPC_URL: "https://mainnet.example" },
  ];
  for (const network of networks) {
    assertThrows(() => load(network), Error, "XLM_TOKEN_ADDRESS");
    assertThrows(() => load({ ...network, XLM_TOKEN_ADDRESS: "CX" }), Error, "USDC_TOKEN_ADDRESS");
    const both = load({ ...network, XLM_TOKEN_ADDRESS: "CX", USDC_TOKEN_ADDRESS: "CU" });
    assertEquals([both("XLM"), both("USDC")], ["CX", "CU"]);
  }
});

Deno.test("VTpass and Stellar must both be test or both be live", () => {
  const TEST_API = "https://sandbox.vtpass.com/api";
  const LIVE_API = "https://vtpass.com/api";
  const live = { SEP10_NETWORK_PASSPHRASE: MAINNET, STELLAR_RPC_URL: "https://mainnet.example" };
  const check = (url: string, env: Record<string, string>) => assertVtpassMatchesNetwork(url, (n) => env[n]);
  check(TEST_API, {});
  check(LIVE_API, live);
  // Free testnet coins must never buy real electricity.
  assertThrows(() => check(LIVE_API, {}), Error, "all be live");
  assertThrows(() => check(LIVE_API, { SEP10_NETWORK_PASSPHRASE: MAINNET }), Error, "all be live");
  assertThrows(() => check(LIVE_API, { STELLAR_RPC_URL: "https://mainnet.example" }), Error, "all be live");
  // Real money must never buy a pretend token.
  assertThrows(() => check(TEST_API, live), Error, "all be live");
  assertThrows(() => check("http://vtpass.com/api", live), Error, "https");
  assertThrows(() => check("https://sandbox.vtpass.com.evil.example/api", {}), Error, "all be live");
});

const ORDER: PaymentOrderRow = {
  id: "order-1",
  status: "paying",
  userId: "u",
  billerId: "ikeja-electric",
  billerName: "Ikeja Electric",
  customerRef: "1111111111111",
  amountKobo: 500000,
  assetCode: "XLM",
  assetAmountStroops: 1n,
  onchainTxHash: "h",
  payerPhone: "2348031234567",
  meterType: "prepaid",
  providerRequestId: "req-1",
};

function fakeVtpass(result: SettlementResult) {
  const calls: unknown[] = [];
  const answer = (call: unknown) => {
    calls.push(call);
    return Promise.resolve(result);
  };
  const client: VtpassClient = {
    verifyMerchant: () => Promise.reject(new Error("unused")),
    pay: answer,
    requery: answer,
  };
  return { settlement: createSettlement(client), calls };
}

Deno.test("settlement: buys with the order's own details, and never with details missing", async () => {
  const { settlement, calls } = fakeVtpass({ pending: "x" });
  await settlement.payViaVtpass(ORDER);
  assertEquals(calls, [{
    requestId: "req-1",
    serviceID: "ikeja-electric",
    amountKobo: 500000,
    phone: "08031234567",
    meter: { number: "1111111111111", type: "prepaid" },
  }]);
  assertEquals(await settlement.payViaVtpass({ ...ORDER, payerPhone: null }), { error: SETTLEMENT_UNAVAILABLE_REASON });
  assertEquals(calls.length, 1);
});

Deno.test("settlement: the user never sees VTpass's codes, and pending stays pending", async () => {
  assertEquals(await fakeVtpass({ error: "VTpass code 018" }).settlement.querySettlement(ORDER), {
    error: SETTLEMENT_UNAVAILABLE_REASON,
  });
  assertEquals(await fakeVtpass({ pending: "p" }).settlement.querySettlement(ORDER), { pending: "p" });
});

Deno.test("settlement: live mode offers only what it can buy; demo offers everything", () => {
  const biller = (category: Biller["category"]) => ({ category }) as Biller;
  const all = ["electricity", "airtime", "data", "cable", "school"] as const;
  assertEquals(all.filter((c) => fakeVtpass({ pending: "" }).settlement.canSettle(biller(c))), ["electricity", "airtime"]);
  assertEquals(all.filter((c) => createSettlement(null).canSettle(biller(c))).length, 5);
});
