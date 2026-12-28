// SEP-10 (Stellar Web Auth) HTTP handler: GET issues a challenge, POST
// verifies a signed challenge and issues a BillSteady session JWT. This is
// the primary login path (see supabase-jwt.ts's header comment for why a
// self-issued JWT instead of a GoTrue session).
import { Keypair } from "npm:@stellar/stellar-sdk@13";
import { positiveIntEnv, requireEnv } from "../_shared/env.ts";
import { CORS_HEADERS, json, tooManyRequests } from "../_shared/http.ts";
import { clientIp, createRateLimiter, type RateLimiter } from "../_shared/rate-limit.ts";
import { buildChallenge, verifyChallenge } from "../_shared/stellar-webauth.ts";
import { issueSessionJwt } from "../_shared/supabase-jwt.ts";
import { createPostgrestClient } from "../_shared/supabase-rest.ts";
import { createUserStore } from "../_shared/user-store.ts";

export interface Deps {
  serverSecret: string;
  homeDomain: string;
  webAuthDomain: string;
  networkPassphrase: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtTtlSeconds: number;
  rateLimit: RateLimiter;
  /** Looks up (or creates, on first login) the public.users row for this
   * stellar address, returning its id - the value issueSessionJwt puts in
   * the token's `sub` claim. */
  findOrCreateUserByStellarAddress: (stellarAddress: string) => Promise<{ id: string }>;
}

/** Requests per client IP per minute. A sign-in takes two, so this is about
 * 60 sign-ins. High because Nigerian mobile networks put many customers
 * behind one shared address, and they must not lock each other out. */
const SIGN_IN_LIMIT = 120;
const SIGN_IN_WINDOW_SECONDS = 60;

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  // A cross-origin POST with Content-Type: application/json is preflighted.
  // Without this branch the browser sees a 405 with no allow headers and
  // silently blocks sign-in entirely, even though the wallet connect
  // succeeded. api-handler.ts already does this; keep the two in step.
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const rate = await deps.rateLimit(`sep10:${clientIp(req)}`, SIGN_IN_LIMIT, SIGN_IN_WINDOW_SECONDS);
  if (!rate.allowed) return tooManyRequests(rate.retryAfterSeconds);

  const url = new URL(req.url);

  if (req.method === "GET") {
    const account = url.searchParams.get("account");
    if (!account) return json({ error: "missing required query param: account" }, 400);

    const challenge = buildChallenge({
      serverSecret: deps.serverSecret,
      clientAccountId: account,
      homeDomain: deps.homeDomain,
      webAuthDomain: deps.webAuthDomain,
      networkPassphrase: deps.networkPassphrase,
    });
    return json(challenge, 200);
  }

  if (req.method === "POST") {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid JSON body" }, 400);
    }
    if (typeof body !== "object" || body === null || typeof (body as Record<string, unknown>).transaction !== "string") {
      return json({ error: "missing required field: transaction" }, 400);
    }
    const signedChallengeXdr = (body as { transaction: string }).transaction;

    const serverAccountId = Keypair.fromSecret(deps.serverSecret).publicKey();
    const result = verifyChallenge({
      signedChallengeXdr,
      serverAccountId,
      networkPassphrase: deps.networkPassphrase,
      homeDomain: deps.homeDomain,
      webAuthDomain: deps.webAuthDomain,
    });

    if (!result.ok) return json({ error: `challenge verification failed: ${result.reason}` }, 401);

    const user = await deps.findOrCreateUserByStellarAddress(result.clientAccountId);
    const token = await issueSessionJwt({
      userId: user.id,
      stellarAddress: result.clientAccountId,
      issuer: deps.jwtIssuer,
      secret: deps.jwtSecret,
      ttlSeconds: deps.jwtTtlSeconds,
    });

    return json({ token }, 200);
  }

  return json({ error: "method not allowed" }, 405);
}

// Live composition. The DB write is a single upsert on
// users.stellar_address (see _shared/user-store.ts); it is still
// unverified against a real Supabase/PostgREST deployment because none has
// been provisioned - see README.md and issue #1.
if (import.meta.main) {
  const client = createPostgrestClient({
    url: requireEnv("SUPABASE_URL"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  });
  const users = createUserStore(client);

  const deps: Deps = {
    serverSecret: requireEnv("SEP10_SERVER_SECRET"),
    homeDomain: Deno.env.get("SEP10_HOME_DOMAIN") ?? "billsteady.app",
    webAuthDomain: requireEnv("SEP10_WEB_AUTH_DOMAIN"),
    networkPassphrase: Deno.env.get("SEP10_NETWORK_PASSPHRASE") ?? "Test SDF Network ; September 2015",
    jwtSecret: requireEnv("SESSION_JWT_SECRET"),
    jwtIssuer: Deno.env.get("SESSION_JWT_ISSUER") ?? "billsteady",
    jwtTtlSeconds: positiveIntEnv("SESSION_JWT_TTL_SECONDS", 3600),
    rateLimit: createRateLimiter(client),
    findOrCreateUserByStellarAddress: (address) => users.findOrCreateUserByStellarAddress(address),
  };

  Deno.serve((req) => handleRequest(req, deps));
}
