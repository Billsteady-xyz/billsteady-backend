// Research survey: saves one anonymous answer, or deletes it by its code.
// Public by design (no sign-in), so it accepts only known values, never
// returns stored data, and never logs an answer.
import { requireEnv } from "../_shared/env.ts";
import { CORS_HEADERS, json, readBoundedText, tooManyRequests } from "../_shared/http.ts";
import { clientIp, createRateLimiter, type RateLimiter } from "../_shared/rate-limit.ts";
import { createPostgrestClient } from "../_shared/supabase-rest.ts";

export interface Deps {
  rateLimit: RateLimiter;
  save: (row: Record<string, unknown>) => Promise<void>;
  remove: (codeHash: string) => Promise<boolean>;
}

const CHOICES = {
  country: ["uk", "ireland", "europe", "us_canada", "gulf", "nigeria", "other"],
  paid: ["direct", "sent_money", "both", "no"],
  times: ["1_2", "3_5", "6_plus", "not_sure"],
  knew: ["asked", "reminder", "guessed", "lights_out", "other"],
  lights_out: ["never", "once", "more", "not_sure"],
  meter: ["prepaid", "postpaid", "not_sure"],
} as const;
const REQUIRED = new Set(["country", "paid"]);
const TEXT_LIMITS = { used: 200, hardest: 500, contact: 120 } as const;

/** Many people can share one mobile address, so this is only a brake. */
const PER_IP_PER_HOUR = 30;
const MAX_BODY_BYTES = 8_192;

const bad = (error: string) => json({ error, code: "invalid" }, 400);

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "method not allowed", code: "method" }, 405);
  try {
    const ip = clientIp(req);
    if (ip) {
      const rate = await deps.rateLimit(`survey:${ip}`, PER_IP_PER_HOUR, 3600);
      if (!rate.allowed) return tooManyRequests(rate.retryAfterSeconds);
    }
    const text = await readBoundedText(req, MAX_BODY_BYTES);
    if (text === null) return bad("That's too long.");
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return bad("Could not read your answers.");
    }

    if (body.action === "delete") {
      if (typeof body.code !== "string" || !/^[0-9a-f]{32}$/.test(body.code)) return bad("That code isn't right.");
      return json({ deleted: await deps.remove(await sha256Hex(body.code)) }, 200);
    }

    const row: Record<string, unknown> = {};
    for (const [field, allowed] of Object.entries(CHOICES)) {
      const value = body[field];
      if (value === undefined || value === null || value === "") {
        if (REQUIRED.has(field)) return bad("Please answer the first two questions.");
        continue;
      }
      if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) return bad("Please pick one of the answers.");
      row[field] = value;
    }
    for (const [field, max] of Object.entries(TEXT_LIMITS)) {
      const value = body[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") return bad("Could not read your answers.");
      const clean = value.trim();
      if (clean.length > max) return bad(`Please keep that under ${max} characters.`);
      if (clean) row[field] = clean;
    }
    if (typeof body.source === "string" && /^[a-z0-9-]{1,40}$/.test(body.source)) row.source = body.source;

    row.joins_test = body.joins_test === true;
    row.consented = body.consented === true;
    if (row.joins_test) {
      if (!row.contact) return bad("Please add an email or WhatsApp number so we can reach you.");
      if (!row.consented) return bad("Please tick the box so we may contact you.");
    } else {
      delete row.contact; // Never keep a contact we have no use for.
    }

    // Bots fill in every field, including the one people can't see.
    if (typeof body.website === "string" && body.website !== "") return json({ code: "0".repeat(32) }, 201);

    const code = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    await deps.save({ ...row, delete_code_hash: await sha256Hex(code) });
    return json({ code }, 201);
  } catch (err) {
    // The database error can quote the answer, so log only its type.
    console.error("survey: failed", err instanceof Error ? err.name : "unknown");
    return json({ error: "Something went wrong on our side. Please try again.", code: "internal" }, 500);
  }
}

if (import.meta.main) {
  const client = createPostgrestClient({
    url: requireEnv("SUPABASE_URL"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  });
  const deps: Deps = {
    rateLimit: createRateLimiter(client),
    save: async (row) => {
      await client.insert("survey_responses", row, { select: "id" });
    },
    remove: async (hash) => (await client.rpc<unknown>("delete_survey_response", { p_code_hash: hash })) === true,
  };
  Deno.serve((req) => handleRequest(req, deps));
}
