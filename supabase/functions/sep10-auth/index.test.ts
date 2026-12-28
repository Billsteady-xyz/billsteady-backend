import { assert, assertEquals } from "jsr:@std/assert@1";
import { Keypair, Networks, TransactionBuilder } from "npm:@stellar/stellar-sdk@13";
import { handleRequest, type Deps } from "./index.ts";
import { verifySessionJwt } from "../_shared/supabase-jwt.ts";

const SERVER = Keypair.random();
const HOME_DOMAIN = "billsteady.app";

function baseDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    serverSecret: SERVER.secret(),
    homeDomain: HOME_DOMAIN,
    webAuthDomain: HOME_DOMAIN,
    networkPassphrase: Networks.TESTNET,
    jwtSecret: "test-secret-at-least-32-bytes-long-for-hs256",
    jwtIssuer: "billsteady-backend",
    jwtTtlSeconds: 3600,
    findOrCreateUserByStellarAddress: async (address) => ({ id: `user-for-${address}` }),
    consumeChallenge: () => Promise.resolve(true),
    rateLimit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
    ...overrides,
  };
}

Deno.test("GET without ?account returns 400", async () => {
  const res = await handleRequest(new Request("https://x/sep10-auth"), baseDeps());
  assertEquals(res.status, 400);
});

Deno.test("GET with ?account returns a challenge transaction", async () => {
  const client = Keypair.random();
  const res = await handleRequest(
    new Request(`https://x/sep10-auth?account=${client.publicKey()}`),
    baseDeps(),
  );
  assertEquals(res.status, 200);
  const body = await res.json();
  assert(typeof body.transaction === "string" && body.transaction.length > 0);
  assertEquals(body.network_passphrase, Networks.TESTNET);
});

Deno.test("POST with a valid signed challenge issues a session JWT for the right user", async () => {
  const client = Keypair.random();
  const deps = baseDeps();

  const challengeRes = await handleRequest(
    new Request(`https://x/sep10-auth?account=${client.publicKey()}`),
    deps,
  );
  const { transaction } = await challengeRes.json();

  const tx = TransactionBuilder.fromXDR(transaction, Networks.TESTNET);
  tx.sign(client);
  const signed = tx.toEnvelope().toXDR("base64").toString();

  const verifyRes = await handleRequest(
    new Request("https://x/sep10-auth", { method: "POST", body: JSON.stringify({ transaction: signed }) }),
    deps,
  );
  assertEquals(verifyRes.status, 200);
  const { token } = await verifyRes.json();

  const verified = await verifySessionJwt(token, deps.jwtSecret, deps.jwtIssuer);
  assert(verified.ok);
  if (verified.ok) {
    assertEquals(verified.claims.sub, `user-for-${client.publicKey()}`);
    assertEquals(verified.claims.stellar_address, client.publicKey());
  }
});

Deno.test("POST with an unsigned challenge is rejected with 401, and never calls findOrCreateUser", async () => {
  const client = Keypair.random();
  let userLookupCalled = false;
  const deps = baseDeps({
    findOrCreateUserByStellarAddress: async (address) => {
      userLookupCalled = true;
      return { id: `user-for-${address}` };
    },
  });

  const challengeRes = await handleRequest(
    new Request(`https://x/sep10-auth?account=${client.publicKey()}`),
    deps,
  );
  const { transaction } = await challengeRes.json();

  // Never signed by the client.
  const verifyRes = await handleRequest(
    new Request("https://x/sep10-auth", { method: "POST", body: JSON.stringify({ transaction }) }),
    deps,
  );
  assertEquals(verifyRes.status, 401);
  assertEquals(userLookupCalled, false, "an unverified challenge must never reach the user-creation step");
});

Deno.test("POST with a missing transaction field returns 400", async () => {
  const res = await handleRequest(
    new Request("https://x/sep10-auth", { method: "POST", body: JSON.stringify({}) }),
    baseDeps(),
  );
  assertEquals(res.status, 400);
});

Deno.test("OPTIONS returns a CORS preflight response, not 405", async () => {
  // A browser sends this before the signed-challenge POST because
  // Content-Type: application/json is not CORS-safelisted. A 405 here
  // blocks sign-in entirely on a real deployed function.
  const res = await handleRequest(new Request("https://x/sep10-auth", { method: "OPTIONS" }), baseDeps());
  assertEquals(res.status, 204);
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  assert((res.headers.get("access-control-allow-methods") ?? "").includes("POST"));
  assert((res.headers.get("access-control-allow-headers") ?? "").includes("content-type"));
});

Deno.test("error responses also carry CORS headers, so the browser can read them", async () => {
  const res = await handleRequest(new Request("https://x/sep10-auth"), baseDeps());
  assertEquals(res.status, 400);
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
});

Deno.test("unsupported method returns 405", async () => {
  const res = await handleRequest(new Request("https://x/sep10-auth", { method: "DELETE" }), baseDeps());
  assertEquals(res.status, 405);
});

Deno.test("sign-in is rate limited per client IP, with a readable 429", async () => {
  const keys: string[] = [];
  const deps = baseDeps({
    rateLimit: (key) => {
      keys.push(key);
      return Promise.resolve({ allowed: false, retryAfterSeconds: 12 });
    },
  });
  for (const method of ["GET", "POST"]) {
    const res = await handleRequest(
      new Request("https://x/sep10-auth", { method, headers: { "cf-connecting-ip": "203.0.113.9" } }),
      deps,
    );
    assertEquals(res.status, 429);
    assertEquals(res.headers.get("retry-after"), "12");
    assertEquals(res.headers.get("access-control-allow-origin"), "*");
    assertEquals((await res.json()).code, "rate_limited");
  }
  assertEquals(keys, ["sep10:203.0.113.9", "sep10:203.0.113.9"]);
  const preflight = await handleRequest(new Request("https://x/sep10-auth", { method: "OPTIONS" }), deps);
  assertEquals(preflight.status, 204);
});

async function signedChallenge(deps: Deps, client: Keypair, extraSigner?: Keypair): Promise<string> {
  const res = await handleRequest(new Request(`https://x/sep10-auth?account=${client.publicKey()}`), deps);
  const tx = TransactionBuilder.fromXDR((await res.json()).transaction, Networks.TESTNET);
  tx.sign(client);
  if (extraSigner) tx.sign(extraSigner);
  return tx.toEnvelope().toXDR("base64").toString();
}
const submit = (deps: Deps, body: BodyInit) =>
  handleRequest(new Request("https://x/sep10-auth", { method: "POST", body }), deps);

Deno.test("a signed challenge works once: a replay gets no session", async () => {
  const used = new Set<string>();
  const deps = baseDeps({
    consumeChallenge: (hash) => {
      assert(/^[0-9a-f]{64}$/.test(hash));
      const first = !used.has(hash);
      used.add(hash);
      return Promise.resolve(first);
    },
  });
  const client = Keypair.random();
  const body = JSON.stringify({ transaction: await signedChallenge(deps, client) });
  assertEquals((await submit(deps, body)).status, 200);

  const replay = await submit(deps, body);
  assertEquals(replay.status, 401);
  const json = await replay.json();
  assertEquals(json.code, "challenge_used");
  assertEquals(json.token, undefined);

  // A new challenge for the same wallet is unaffected.
  assertEquals((await submit(deps, JSON.stringify({ transaction: await signedChallenge(deps, client) }))).status, 200);
});

Deno.test("an invalid challenge is never recorded as used", async () => {
  let recorded = 0;
  const deps = baseDeps({
    consumeChallenge: () => {
      recorded++;
      return Promise.resolve(true);
    },
  });
  for (const transaction of ["garbage", "", await signedChallenge(deps, Keypair.random()).then((t) => t.slice(8))]) {
    assertEquals((await submit(deps, JSON.stringify({ transaction }))).status, 401);
  }
  assertEquals(recorded, 0);
});

Deno.test("GET with something that is not a Stellar account is a 400, not a crash", async () => {
  for (const account of ["nope", "G".repeat(56), Keypair.random().secret()]) {
    const res = await handleRequest(new Request(`https://x/sep10-auth?account=${account}`), baseDeps());
    assertEquals(res.status, 400);
    assertEquals(res.headers.get("access-control-allow-origin"), "*");
  }
});

Deno.test("a database failure during sign-in is a readable 500 with CORS headers and no detail", async () => {
  const failing = () => Promise.reject(new Error("connection to 10.0.0.5 refused"));
  for (const overrides of [{ consumeChallenge: failing }, { findOrCreateUserByStellarAddress: failing }]) {
    const deps = baseDeps(overrides);
    const res = await submit(deps, JSON.stringify({ transaction: await signedChallenge(deps, Keypair.random()) }));
    assertEquals(res.status, 500);
    assertEquals(res.headers.get("access-control-allow-origin"), "*");
    assert(!(await res.text()).includes("10.0.0.5"));
  }
});

Deno.test("an oversized sign-in body is a 413", async () => {
  const res = await submit(baseDeps(), JSON.stringify({ transaction: "A".repeat(20_000) }));
  assertEquals(res.status, 413);
});
