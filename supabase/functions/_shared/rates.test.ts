import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { fetchNgnRates, koboToAssetStroops } from "./rates.ts";

Deno.test("koboToAssetStroops: exact conversion at a round rate", () => {
  // ₦18,500 at ₦3,500/XLM = 5.2857142857... XLM -> 52,857,143 stroops (ceil)
  assertEquals(koboToAssetStroops(1_850_000n, 3500), 52_857_143n);
});

Deno.test("koboToAssetStroops: rounds UP, never down (a biller must not be underpaid)", () => {
  // ₦1 at ₦3,000/XLM = 0.000333... XLM = 3333.33 stroops -> 3334
  assertEquals(koboToAssetStroops(100n, 3000), 3_334n);
  // A conversion that lands exactly never gets bumped: ₦1 at ₦100/XLM = 0.01 XLM = 100,000 stroops.
  assertEquals(koboToAssetStroops(100n, 100), 100_000n);
});

Deno.test("koboToAssetStroops: USDC (roughly 1:1 with USD) is sane", () => {
  // ₦1,500 at ₦1,500/USDC = exactly 1 USDC = 10,000,000 stroops
  assertEquals(koboToAssetStroops(150_000n, 1500), 10_000_000n);
});

Deno.test("koboToAssetStroops: rejects zero/negative amounts and unusable rates", () => {
  assertThrows(() => koboToAssetStroops(0n, 3500));
  assertThrows(() => koboToAssetStroops(-1n, 3500));
  assertThrows(() => koboToAssetStroops(100n, 0));
  assertThrows(() => koboToAssetStroops(100n, Number.NaN));
  assertThrows(() => koboToAssetStroops(100n, Number.POSITIVE_INFINITY));
});

Deno.test("fetchNgnRates: parses the real CoinGecko response shape", async () => {
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ stellar: { ngn: 3487.21 }, "usd-coin": { ngn: 1498.6 } }), {
      status: 200,
    })) as typeof fetch;

  const rates = await fetchNgnRates(fakeFetch);
  assertEquals(rates, { xlmToNgn: 3487.21, usdcToNgn: 1498.6 });
});

Deno.test("fetchNgnRates: throws rather than returning a fabricated or partial rate", async () => {
  const missing = (async () => new Response(JSON.stringify({ stellar: { ngn: 1 } }), { status: 200 })) as typeof fetch;
  await assertThrowsAsync(() => fetchNgnRates(missing));

  const notOk = (async () => new Response("nope", { status: 429 })) as typeof fetch;
  await assertThrowsAsync(() => fetchNgnRates(notOk));

  const zero = (async () =>
    new Response(JSON.stringify({ stellar: { ngn: 0 }, "usd-coin": { ngn: 1 } }), { status: 200 })) as typeof fetch;
  await assertThrowsAsync(() => fetchNgnRates(zero));
});

async function assertThrowsAsync(fn: () => Promise<unknown>): Promise<void> {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  assert(threw, "expected the promise to reject");
}
