import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { loadTokenAddresses } from "./payment-runtime.ts";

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
