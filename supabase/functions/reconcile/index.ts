// The `reconcile` Edge Function: called on a schedule (see DEPLOY.md), never
// by a user. All the logic is in _shared/reconcile.ts; this file is the
// secret check and the wiring.
import { envFlag, positiveIntEnv, requireEnv } from "../_shared/env.ts";
import { createSettler, loadTokenAddresses, onchainConfig } from "../_shared/payment-runtime.ts";
import { reconcilePayments, type ReconcileSummary } from "../_shared/reconcile.ts";
import { createBillPaidScanner, createOnchainVerifier } from "../_shared/stellar-rpc.ts";
import { createApiStore, createReconcileStore } from "../_shared/supabase-db.ts";
import { createPostgrestClient } from "../_shared/supabase-rest.ts";

/** Anything shorter is a placeholder, not a secret: treat it as unset. */
const MIN_SECRET_LENGTH = 32;
/** Only for a first run, or after reconcile_state is cleared: about seven
 * days at 5 seconds a ledger, which is all the testnet RPC keeps. Shorter
 * history is clamped. After that each run continues where the last ended. */
const DEFAULT_LOOKBACK_LEDGERS = 120_960;
/** Supabase stops a free-tier function at 150 seconds. */
const TIME_BUDGET_MS = 90_000;

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Constant time: hashing first makes both sides 32 bytes, so neither the
 * content nor the length of the secret shows in the timing. */
async function secretsMatch(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function handleReconcileRequest(
  req: Request,
  deps: { secret: string | undefined; run: () => Promise<ReconcileSummary> },
): Promise<Response> {
  if (req.method !== "POST") {
    return Response.json({ error: "method not allowed", code: "method_not_allowed" }, {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  if (!deps.secret || deps.secret.length < MIN_SECRET_LENGTH) {
    console.error(`reconcile: RECONCILE_SECRET is unset or under ${MIN_SECRET_LENGTH} characters; refusing to run`);
    return Response.json({ error: "reconcile is not configured", code: "not_configured" }, { status: 503 });
  }
  const header = req.headers.get("authorization") ?? "";
  const given = header.toLowerCase().startsWith("bearer ") ? header.slice("bearer ".length) : "";
  if (!(await secretsMatch(given, deps.secret))) {
    return Response.json({ error: "unauthorized", code: "unauthorized" }, { status: 401 });
  }

  try {
    const summary = await deps.run();
    const line = `reconcile: ${JSON.stringify(summary)}`;
    if (summary.status === "clean") console.log(line);
    else console.error(line);
    return Response.json(summary, { status: summary.status === "incomplete" ? 500 : 200 });
  } catch (err) {
    console.error("reconcile: run failed", err instanceof Error ? err.message : err);
    return Response.json({ error: "reconcile failed", code: "internal" }, { status: 500 });
  }
}

function buildRun(): () => Promise<ReconcileSummary> {
  const client = createPostgrestClient({
    url: requireEnv("SUPABASE_URL"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  });
  const { orchestration, hasFinding } = createApiStore(client, {
    payViaVtpass: createSettler(envFlag("BILLSTEADY_DEMO_MODE")),
  });
  const chain = onchainConfig();
  const expectedTokenAddress = loadTokenAddresses();
  const lookbackLedgers = positiveIntEnv("RECONCILE_LOOKBACK_LEDGERS", DEFAULT_LOOKBACK_LEDGERS);

  return () =>
    reconcilePayments({
      ...createReconcileStore(client, chain.routerContractId),
      orchestration,
      hasFinding,
      expectedTokenAddress,
      now: () => new Date(),
      timeBudgetMs: TIME_BUDGET_MS,
      scanPages: createBillPaidScanner({ ...chain, lookbackLedgers }),
      verifyOnchainPayment: createOnchainVerifier(chain),
    });
}

if (import.meta.main) {
  const run = buildRun();
  Deno.serve((req) => handleReconcileRequest(req, { secret: Deno.env.get("RECONCILE_SECRET"), run }));
}
