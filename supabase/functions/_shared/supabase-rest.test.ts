import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  createPostgrestClient,
  isUniqueViolation,
  PostgrestError,
} from "./supabase-rest.ts";

// A fake fetch that records what the client sent and returns a canned
// response, so the PostgREST client's request-building (URL, method,
// headers, body, Prefer) is exercised without a network.
function fakeFetch(opts: {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
} = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const target = typeof url === "string" ? url : url.toString();
    calls.push({ url: target, init: init ?? {} });
    const status = opts.status ?? 200;
    const body = opts.body === undefined ? "" : JSON.stringify(opts.body);
    return new Response(body, { status, headers: opts.headers ?? {} });
  };
  return { calls, fetchImpl };
}

Deno.test("strips a trailing slash and targets /rest/v1/<table>", async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co/",
    serviceRoleKey: "key",
    fetchImpl,
  });

  await client.select("payment_orders");

  const u = new URL(calls[0].url);
  assertEquals(u.origin, "https://abcdefgh.supabase.co");
  assertEquals(u.pathname, "/rest/v1/payment_orders");
});

Deno.test("sends the service-role key as both apikey and Bearer Authorization", async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "secret-key",
    fetchImpl,
  });

  await client.select("users");

  const headers = calls[0].init.headers as Record<string, string>;
  assertEquals(headers.apikey, "secret-key");
  assertEquals(headers.Authorization, "Bearer secret-key");
  assertEquals(headers["Content-Type"], "application/json");
});

Deno.test("select serializes filters/order/limit and skips undefined values", async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  await client.select("payment_orders", {
    select: "id,status",
    order: "created_at.desc",
    limit: 50,
    status: "eq.quote",
    ignored: undefined,
  });

  const u = new URL(calls[0].url);
  assertEquals(calls[0].init.method, "GET");
  assertEquals(u.searchParams.get("select"), "id,status");
  assertEquals(u.searchParams.get("order"), "created_at.desc");
  assertEquals(u.searchParams.get("limit"), "50");
  assertEquals(u.searchParams.get("status"), "eq.quote");
  assertEquals(u.searchParams.has("ignored"), false);
});

Deno.test("insert posts JSON with Prefer return=representation and on_conflict", async () => {
  const { calls, fetchImpl } = fakeFetch({ body: [{ id: "x" }] });
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  await client.insert("users", { stellar_address: "GAAAA" }, { onConflict: "stellar_address" });

  const u = new URL(calls[0].url);
  assertEquals(calls[0].init.method, "POST");
  assertEquals(u.searchParams.get("on_conflict"), "stellar_address");
  const headers = calls[0].init.headers as Record<string, string>;
  assertEquals(headers.Prefer, "return=representation");
  assertEquals(calls[0].init.body, JSON.stringify({ stellar_address: "GAAAA" }));
});

Deno.test("insert adds resolution to Prefer when an upsert resolution is requested", async () => {
  const { calls, fetchImpl } = fakeFetch({ body: [] });
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  await client.insert(
    "users",
    { stellar_address: "GAAAA" },
    { onConflict: "stellar_address", resolution: "merge-duplicates" },
  );

  const headers = calls[0].init.headers as Record<string, string>;
  assertEquals(headers.Prefer, "return=representation,resolution=merge-duplicates");
});

Deno.test("insert sends select= so the returned representation has the caller's column shape", async () => {
  const { calls, fetchImpl } = fakeFetch({ status: 201, body: [{ id: "x" }] });
  const client = createPostgrestClient({ url: "https://abcdefgh.supabase.co", serviceRoleKey: "key", fetchImpl });

  await client.insert("payment_orders", { a: 1 }, { select: "id,stroops_text:stroops::text" });

  const u = new URL(calls[0].url);
  assertEquals(u.searchParams.get("select"), "id,stroops_text:stroops::text");
});

Deno.test("update issues PATCH with Prefer return=representation", async () => {
  const { calls, fetchImpl } = fakeFetch({ body: [{ id: "x", status: "paid" }] });
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  await client.update("payment_orders", { id: "eq.123" }, { status: "paid" });

  assertEquals(calls[0].init.method, "PATCH");
  const headers = calls[0].init.headers as Record<string, string>;
  assertEquals(headers.Prefer, "return=representation");
  assertEquals(calls[0].init.body, JSON.stringify({ status: "paid" }));
});

Deno.test("a non-2xx response throws PostgrestError with the SQLSTATE code", async () => {
  const { fetchImpl } = fakeFetch({
    status: 409,
    body: { code: "23505", details: "duplicate key", message: "already exists" },
  });
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  let caught: unknown;
  try {
    await client.insert("users", { stellar_address: "GAAAA" });
  } catch (err) {
    caught = err;
  }

  assertEquals(caught instanceof PostgrestError, true);
  assertEquals((caught as PostgrestError).status, 409);
  assertEquals((caught as PostgrestError).code, "23505");
  assertEquals(isUniqueViolation(caught), true);
});

Deno.test("a non-JSON error body still throws with a fallback message", async () => {
  const { fetchImpl } = fakeFetch({ status: 500, body: "boom" });
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  await assertRejects(
    () => client.select("payment_orders"),
    PostgrestError,
    "PostgREST 500",
  );
});

Deno.test("a 200 with an empty body resolves to []", async () => {
  const { fetchImpl } = fakeFetch({ status: 200, body: undefined });
  const client = createPostgrestClient({
    url: "https://abcdefgh.supabase.co",
    serviceRoleKey: "key",
    fetchImpl,
  });

  const rows = await client.select("payment_orders");
  assertEquals(rows, []);
});

Deno.test("rpc: POSTs the arguments to /rpc/<fn> and returns the raw result, false included", async () => {
  const { calls, fetchImpl } = fakeFetch({ body: false });
  const client = createPostgrestClient({ url: "https://abcdefgh.supabase.co", serviceRoleKey: "k", fetchImpl });
  assertEquals(await client.rpc<boolean>("some_fn", { p_a: 1 }), false);
  assertEquals(new URL(calls[0].url).pathname, "/rest/v1/rpc/some_fn");
  assertEquals(calls[0].init.method, "POST");
  assertEquals(calls[0].init.body, '{"p_a":1}');
});
