import { assertEquals } from "jsr:@std/assert@1";
import { clientIp, createRateLimiter } from "./rate-limit.ts";
import type { PostgrestClient } from "./supabase-rest.ts";

function clientReturning(result: unknown) {
  const calls: unknown[] = [];
  const client = {
    rpc: (fn: string, args: unknown) => {
      calls.push([fn, args]);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  } as unknown as PostgrestClient;
  return { client, calls };
}

Deno.test("limiter: passes key, limit and window to the database and returns its answer", async () => {
  const { client, calls } = clientReturning([{ allowed: false, retry_after_seconds: 42 }]);
  assertEquals(await createRateLimiter(client)("k", 5, 60), { allowed: false, retryAfterSeconds: 42 });
  assertEquals(calls, [["consume_rate_limit", { p_key: "k", p_limit: 5, p_window_seconds: 60 }]]);
});

Deno.test("limiter: fails open when the database errors or answers nonsense", async () => {
  for (const bad of [new Error("db down"), [], null, [{ allowed: "no" }], { allowed: false }]) {
    assertEquals(await createRateLimiter(clientReturning(bad).client)("k", 5, 60), {
      allowed: true,
      retryAfterSeconds: 0,
    });
  }
});

const ip = (headers: Record<string, string>) => clientIp(new Request("https://x", { headers }));

Deno.test("clientIp: Cloudflare's header beats a spoofed x-forwarded-for", () => {
  assertEquals(ip({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4, 203.0.113.9" }), "203.0.113.9");
});

Deno.test("clientIp: falls back to the first x-forwarded-for hop, then to one shared bucket", () => {
  assertEquals(ip({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" }), "198.51.100.7");
  assertEquals(ip({}), "unknown");
  assertEquals(ip({ "x-forwarded-for": "'; drop table--" }), "unknown");
  assertEquals(ip({ "cf-connecting-ip": "9".repeat(5000) }), "unknown");
});

Deno.test("clientIp: an IPv6 client is one /64, however many addresses it rotates through", () => {
  const expected = "2001:db8:1:2::/64";
  for (const a of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd", "2001:db8:1:2:3::"]) {
    assertEquals(ip({ "cf-connecting-ip": a }), expected, a);
  }
  assertEquals(ip({ "cf-connecting-ip": "2001:db8::1" }), "2001:db8:0:0::/64");
  assertEquals(ip({ "cf-connecting-ip": "::ffff:203.0.113.9" }), "203.0.113.9");
});
