// NGN/asset rates and the kobo -> stroops conversion.
//
// Same public CoinGecko endpoint the web app used to call directly. It now
// lives server-side so the quote (and the amount the on-chain payment must
// cover) is authoritative, rather than a number the client computed and
// then asked the backend to bless. See issue #46 (rate lock) and #23
// (verify the on-chain amount against the quote).
//
// Rounding is always UP: a biller must never be underpaid because a
// conversion rounded down. The tiny overpayment (at most 1 stroop) stays
// with the settlement address, not the user.

const ENDPOINT = "https://api.coingecko.com/api/v3/simple/price?ids=stellar,usd-coin&vs_currencies=ngn";

/** Bounded so a hung CoinGecko cannot hold an Edge Function invocation. */
const FETCH_TIMEOUT_MS = 15_000;

export interface NgnRates {
  xlmToNgn: number;
  usdcToNgn: number;
}

export async function fetchNgnRates(fetchImpl: typeof fetch = fetch): Promise<NgnRates> {
  const res = await fetchImpl(ENDPOINT, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`rate lookup failed: ${res.status}`);

  const data = await res.json().catch(() => null);
  const xlmToNgn = (data as { stellar?: { ngn?: unknown } } | null)?.stellar?.ngn;
  const usdcToNgn = (data as { "usd-coin"?: { ngn?: unknown } } | null)?.["usd-coin"]?.ngn;

  if (typeof xlmToNgn !== "number" || !Number.isFinite(xlmToNgn) || xlmToNgn <= 0) {
    throw new Error("rate lookup returned no usable XLM/NGN rate");
  }
  if (typeof usdcToNgn !== "number" || !Number.isFinite(usdcToNgn) || usdcToNgn <= 0) {
    throw new Error("rate lookup returned no usable USDC/NGN rate");
  }
  return { xlmToNgn, usdcToNgn };
}

/** 8 decimal places of rate precision, so an integer-only calculation can stay exact. */
const RATE_SCALE = 100_000_000n;
const STROOPS_PER_UNIT = 10_000_000n;
const KOBO_PER_NAIRA = 100n;

/**
 * naira amount (integer kobo) -> the asset amount needed, in stroops
 * (7-decimal i128 base units), rounded UP.
 *
 * Integer math throughout: amount_kobo * 10^7 * 10^8 / (100 * rate*10^8).
 * A float would be wrong for money, and doing the division in float and
 * rounding afterwards can still underpay on a boundary.
 */
export function koboToAssetStroops(amountKobo: bigint, ngnPerAsset: number): bigint {
  if (amountKobo <= 0n) throw new Error("amountKobo must be positive");
  if (!Number.isFinite(ngnPerAsset) || ngnPerAsset <= 0) throw new Error("ngnPerAsset must be a positive finite number");

  const rateScaled = BigInt(Math.round(ngnPerAsset * Number(RATE_SCALE)));
  if (rateScaled <= 0n) throw new Error("ngnPerAsset is too small to convert");

  const numerator = amountKobo * STROOPS_PER_UNIT * RATE_SCALE;
  const denominator = KOBO_PER_NAIRA * rateScaled;
  return (numerator + denominator - 1n) / denominator;
}
