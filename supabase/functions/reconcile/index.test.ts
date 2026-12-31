import { assertEquals } from "jsr:@std/assert@1";
import { handleReconcileRequest } from "./index.ts";
import type { ReconcileSummary } from "../_shared/reconcile.ts";

const SECRET = "s".repeat(40);
const summary = { status: "clean", needsOperator: [], errors: [] } as unknown as ReconcileSummary;

function setup(secret: string | undefined, result: ReconcileSummary | Error = summary) {
  let runs = 0;
  return {
    runs: () => runs,
    call: (init: RequestInit) =>
      handleReconcileRequest(new Request("https://x/functions/v1/reconcile", init), {
        secret,
        run: () => {
          runs++;
          return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
        },
      }),
  };
}
const post = (auth?: string): RequestInit => ({ method: "POST", headers: auth ? { authorization: auth } : {} });

Deno.test("reconcile endpoint: runs for the right secret", async () => {
  const s = setup(SECRET);
  const res = await s.call(post(`Bearer ${SECRET}`));
  assertEquals(res.status, 200);
  assertEquals((await res.json()).status, "clean");
  assertEquals(s.runs(), 1);
});

Deno.test("reconcile endpoint: a missing, wrong, prefix or padded secret is a 401 and never runs", async () => {
  const s = setup(SECRET);
  for (const auth of [undefined, "Bearer nope", `Bearer ${SECRET.slice(1)}`, `Bearer ${SECRET}s`, SECRET, "Bearer "]) {
    assertEquals((await s.call(post(auth))).status, 401, String(auth));
  }
  assertEquals(s.runs(), 0);
});

Deno.test("reconcile endpoint: fails closed when the secret is unset or too short to be one", async () => {
  for (const secret of [undefined, "", "short"]) {
    const s = setup(secret);
    assertEquals((await s.call(post(`Bearer ${secret ?? ""}`))).status, 503);
    assertEquals((await s.call(post("Bearer undefined"))).status, 503);
    assertEquals(s.runs(), 0);
  }
});

Deno.test("reconcile endpoint: POST only", async () => {
  const s = setup(SECRET);
  for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
    const res = await s.call({ method, headers: { authorization: `Bearer ${SECRET}` } });
    assertEquals(res.status, 405);
  }
  assertEquals(s.runs(), 0);
});

Deno.test("reconcile endpoint: a run with errors, or a crash, is a 500 so the scheduler can see it", async () => {
  const partial = setup(SECRET, { ...summary, status: "incomplete", errors: ["scan: boom"] });
  const res = await partial.call(post(`Bearer ${SECRET}`));
  assertEquals(res.status, 500);
  assertEquals((await res.json()).errors, ["scan: boom"]);
  assertEquals((await setup(SECRET, new Error("secret detail")).call(post(`Bearer ${SECRET}`))).status, 500);
});

Deno.test("reconcile endpoint: a finished run that needs a person is a 200 that says so", async () => {
  const s = setup(SECRET, { ...summary, status: "needs_person", openIssues: 2 });
  const res = await s.call(post(`Bearer ${SECRET}`));
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals([body.status, body.openIssues], ["needs_person", 2]);
});
