// The one database write SEP-10 login needs: map a verified Stellar
// address to a public.users row, creating it on first login.
//
// PostgREST's upsert (`on_conflict=stellar_address`,
// `resolution=merge-duplicates`) is used instead of "select, then insert":
// two first-time logins from the same wallet can race, and the upsert is
// the only version that is correct without a retry loop. `stellar_address`
// carries a UNIQUE constraint (0004_pivot.sql), which is what makes the
// conflict target valid.
import type { PostgrestClient } from "./supabase-rest.ts";

export interface UserStore {
  findOrCreateUserByStellarAddress(stellarAddress: string): Promise<{ id: string }>;
}

interface UserRow {
  id: string;
}

export function createUserStore(client: PostgrestClient): UserStore {
  return {
    async findOrCreateUserByStellarAddress(stellarAddress: string) {
      const rows = await client.insert<UserRow>(
        "users",
        { stellar_address: stellarAddress },
        { onConflict: "stellar_address", resolution: "merge-duplicates" },
      );
      if (rows.length === 0 || typeof rows[0].id !== "string") {
        throw new Error("user upsert returned no row");
      }
      return { id: rows[0].id };
    },
  };
}
