import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import type { PostgrestClient } from "./supabase-rest.ts";
import { createUserStore } from "./user-store.ts";

Deno.test("upserts on stellar_address so a first-login race cannot create two users", async () => {
  const calls: Array<{ table: string; rows: unknown; opts: unknown }> = [];
  const client: PostgrestClient = {
    select() {
      throw new Error("a select-then-insert would race; the store must upsert");
    },
    insert<T>(table: string, rows: unknown, opts = {}) {
      calls.push({ table, rows, opts });
      return Promise.resolve([{ id: "11111111-1111-4111-8111-111111111111" }] as T[]);
    },
    update() {
      throw new Error("not used");
    },
    rpc() {
      throw new Error("not used");
    },
  };

  const store = createUserStore(client);
  const user = await store.findOrCreateUserByStellarAddress(
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  );

  assertEquals(user.id, "11111111-1111-4111-8111-111111111111");
  assertEquals(calls, [{
    table: "users",
    rows: { stellar_address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
    opts: { onConflict: "stellar_address", resolution: "merge-duplicates" },
  }]);
});

Deno.test("fails loudly if the upsert returns no row", async () => {
  const client: PostgrestClient = {
    select() {
      return Promise.resolve([]);
    },
    insert() {
      return Promise.resolve([]);
    },
    update() {
      return Promise.resolve([]);
    },
    rpc() {
      throw new Error("not used");
    },
  };

  const store = createUserStore(client);
  await assertRejects(() =>
    store.findOrCreateUserByStellarAddress("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF")
  );
});
