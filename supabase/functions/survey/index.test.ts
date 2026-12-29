import { assertEquals } from "jsr:@std/assert@1";
import { type Deps, handleRequest } from "./index.ts";

function setup(over: Partial<Deps> = {}) {
  const saved: Record<string, unknown>[] = [];
  const deps: Deps = {
    rateLimit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
    save: (row) => (saved.push(row), Promise.resolve()),
    remove: (hash) => Promise.resolve(saved.some((r) => r.delete_code_hash === hash)),
    ...over,
  };
  const post = (body: unknown) =>
    handleRequest(
      new Request("https://x/survey", {
        method: "POST",
        headers: { "cf-connecting-ip": "1.2.3.4" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      deps,
    );
  return { saved, post };
}
const ok = { country: "uk", paid: "direct" };

Deno.test("survey: saves an answer and its code deletes it", async () => {
  const { saved, post } = setup();
  const res = await post({ ...ok, knew: "asked", hardest: "  waiting  ", source: "reddit-nigeria", extra: "ignored" });
  assertEquals(res.status, 201);
  const { code } = await res.json();
  assertEquals(saved.length, 1);
  assertEquals(saved[0].hardest, "waiting");
  assertEquals("extra" in saved[0], false);
  assertEquals(JSON.stringify(saved[0]).includes(code), false, "the code itself is never stored");
  assertEquals(await (await post({ action: "delete", code })).json(), { deleted: true });
  assertEquals(await (await post({ action: "delete", code: "f".repeat(32) })).json(), { deleted: false });
});

Deno.test("survey: refuses bad input", async () => {
  const { saved, post } = setup();
  for (
    const body of [
      "not json", "[]", {}, { country: "uk" }, { country: "mars", paid: "no" }, { ...ok, hardest: "x".repeat(501) },
      { ...ok, joins_test: true, consented: true }, { ...ok, joins_test: true, contact: "a@b.c" },
      { ...ok, hardest: "x".repeat(9000) }, { action: "delete", code: "nope" },
    ]
  ) assertEquals((await post(body)).status, 400, JSON.stringify(body).slice(0, 60));
  assertEquals(saved.length, 0);
});

Deno.test("survey: a contact is dropped unless the person joins the test", async () => {
  const { saved, post } = setup();
  await post({ ...ok, contact: "a@b.c", consented: true });
  assertEquals("contact" in saved[0], false);
});

Deno.test("survey: bots are not saved, limits and failures are answered cleanly", async () => {
  const bot = setup();
  assertEquals((await bot.post({ ...ok, website: "spam" })).status, 201);
  assertEquals(bot.saved.length, 0);
  const limited = setup({ rateLimit: () => Promise.resolve({ allowed: false, retryAfterSeconds: 9 }) });
  assertEquals((await limited.post(ok)).status, 429);
  const broken = setup({ save: () => Promise.reject(new Error("row contains a@b.c")) });
  const res = await broken.post(ok);
  assertEquals(res.status, 500);
  assertEquals((await res.text()).includes("a@b.c"), false);
});
