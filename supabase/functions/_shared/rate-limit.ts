// Postgres-backed fixed-window rate limiting (migration 0009).
//
// Fails OPEN. The limiter curbs abuse; it is not what authorises anything -
// the session, the on-chain checks and the conditional UPDATEs do that, and
// none of them depend on it. If its one query fails, refusing requests would
// turn a small fault into a full outage and could lock out someone who has
// already paid and is trying to confirm. The failure is logged.
import type { PostgrestClient } from "./supabase-rest.ts";

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export type RateLimiter = (key: string, limit: number, windowSeconds: number) => Promise<RateLimitDecision>;

/** A slow limiter must not become the slowest part of every request. */
const LIMITER_TIMEOUT_MS = 2_000;

export function createRateLimiter(client: PostgrestClient): RateLimiter {
  return async (key, limit, windowSeconds) => {
    try {
      const rows = await client.rpc<Array<{ allowed: unknown; retry_after_seconds: unknown }>>(
        "consume_rate_limit",
        { p_key: key, p_limit: limit, p_window_seconds: windowSeconds },
        { timeoutMs: LIMITER_TIMEOUT_MS },
      );
      const row = Array.isArray(rows) ? rows[0] : undefined;
      if (typeof row?.allowed !== "boolean") throw new Error("unexpected consume_rate_limit result");
      if (row.allowed) return { allowed: true, retryAfterSeconds: 0 };
      return { allowed: false, retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || 1) };
    } catch (err) {
      console.error("rate limit: check failed, allowing the request", err instanceof Error ? err.message : err);
      return { allowed: true, retryAfterSeconds: 0 };
    }
  };
}

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

/** IPv4 as is; IPv6 as its /64, because one subscriber gets a whole /64 and
 * can use a new address for every request. null if it is not an address. */
function normalizeIp(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (value.length > 45) return null;
  const v4 = value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
  if (IPV4_RE.test(v4)) return v4;
  if (!value.includes(":") || !/^[0-9a-f:]+$/.test(value)) return null;

  const [head, tail] = value.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = value.includes("::")
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return null;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":")}::/64`;
}

/**
 * The client address to count sign-in attempts against. What is trusted:
 *
 *   1. `cf-connecting-ip`. Hosted Supabase sits behind Cloudflare, which
 *      sets this to the address that really connected.
 *   2. Otherwise the first `x-forwarded-for` hop. A client CAN forge this:
 *      proxies append to whatever it sent, so the first entry may be made
 *      up. The last entry is no better, as it may be Supabase's own proxy -
 *      one shared bucket that would lock everyone out together. Between a
 *      limit that can be dodged and one that can block every user, this
 *      picks the first.
 *
 * So treat the sign-in limit as a brake on ordinary abuse, not a wall. What
 * keeps accounts safe is the wallet signature.
 *
 * null when neither header holds an address. Callers must not limit on that:
 * it would put every user in the world in one bucket.
 */
export function clientIp(req: Request): string | null {
  const cloudflare = normalizeIp(req.headers.get("cf-connecting-ip") ?? "");
  if (cloudflare) return cloudflare;
  return normalizeIp((req.headers.get("x-forwarded-for") ?? "").split(",")[0]);
}
