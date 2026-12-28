// Environment readers shared by every function's composition root. All of
// them fail at boot on a bad value rather than run with a broken config.

export function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`missing required env var ${name}`);
  return value;
}

export function envFlag(name: string): boolean {
  const value = Deno.env.get(name);
  return value === "true" || value === "1";
}

/** e.g. SESSION_JWT_TTL_SECONDS="1h" must fail here, not become NaN and make
 * every issued token fail verification. */
export function positiveIntEnv(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}
