// Minimal PostgREST client for the Edge Functions.
//
// Deliberately not supabase-js: the functions only need a handful of
// table operations, and a ~100-line client keeps the dependency surface
// (and the amount of behaviour that has to be trusted) small. It talks to
// PostgREST exactly the way supabase-js does - the service-role key goes
// in both `apikey` and `Authorization` - and always uses
// `Prefer: return=representation` so callers can tell a conditional UPDATE
// that matched a row from one that matched none (the concurrency guard in
// supabase-db.ts depends on that).
//
// Never log the key or the request headers.

export interface PostgrestConfig {
  /** Project URL, e.g. https://abcdefgh.supabase.co (no trailing slash). */
  url: string;
  /** service_role key. Bypasses RLS by design: this is server-only code. */
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}

export type QueryValue = string | number | boolean | undefined;

export interface QueryParams {
  select?: string;
  order?: string;
  limit?: number;
  /** Any other key is a PostgREST column filter, e.g. { status: "eq.quote" }. */
  [column: string]: QueryValue;
}

export class PostgrestError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = "PostgrestError";
  }

  /** PostgreSQL SQLSTATE, e.g. "23505" for a unique violation. */
  get code(): string | undefined {
    return typeof this.body === "object" && this.body !== null
      ? ((this.body as Record<string, unknown>).code as string | undefined)
      : undefined;
  }

  get details(): string | undefined {
    return typeof this.body === "object" && this.body !== null
      ? ((this.body as Record<string, unknown>).details as string | undefined)
      : undefined;
  }
}

export function isUniqueViolation(err: unknown): err is PostgrestError {
  return err instanceof PostgrestError && err.code === "23505";
}

export interface InsertOptions {
  /** Column(s) for `ON CONFLICT`, e.g. "stellar_address". */
  onConflict?: string;
  /** "merge-duplicates" or "ignore-duplicates". */
  resolution?: "merge-duplicates" | "ignore-duplicates";
  /** PostgREST `select=` for the returned representation, e.g. aliased
   * casts. Without it the response has the table's raw columns. */
  select?: string;
}

export interface PostgrestClient {
  select<T>(table: string, params?: QueryParams): Promise<T[]>;
  insert<T>(table: string, rows: unknown, opts?: InsertOptions): Promise<T[]>;
  update<T>(table: string, params: QueryParams, patch: unknown): Promise<T[]>;
  /** Calls a Postgres function. The result is whatever PostgREST returns for
   * it: an array for a table-returning function, a bare value for a scalar. */
  rpc<T>(fn: string, args: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T>;
}

function toQueryString(params: QueryParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

export function createPostgrestClient(config: PostgrestConfig): PostgrestClient {
  const base = `${config.url.replace(/\/+$/, "")}/rest/v1`;
  const doFetch = config.fetchImpl ?? fetch;

  async function request<T>(method: string, path: string, body?: unknown, prefer?: string, timeoutMs = 15_000): Promise<T[]> {
    const headers: Record<string, string> = {
      apikey: config.serviceRoleKey,
      Authorization: `Bearer ${config.serviceRoleKey}`,
      "Content-Type": "application/json",
    };
    if (prefer) headers.Prefer = prefer;

    const res = await doFetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const message = typeof parsed === "object" && parsed !== null
        ? String((parsed as Record<string, unknown>).message ?? `PostgREST ${res.status}`)
        : `PostgREST ${res.status}`;
      throw new PostgrestError(res.status, parsed, message);
    }

    return (parsed ?? []) as T[];
  }

  return {
    select<T>(table: string, params: QueryParams = {}): Promise<T[]> {
      return request<T>("GET", `/${table}${toQueryString(params)}`);
    },

    insert<T>(table: string, rows: unknown, opts: InsertOptions = {}): Promise<T[]> {
      const params: QueryParams = {};
      if (opts.onConflict) params.on_conflict = opts.onConflict;
      if (opts.select) params.select = opts.select;
      const prefer = ["return=representation"];
      if (opts.resolution) prefer.push(`resolution=${opts.resolution}`);
      return request<T>("POST", `/${table}${toQueryString(params)}`, rows, prefer.join(","));
    },

    update<T>(table: string, params: QueryParams, patch: unknown): Promise<T[]> {
      return request<T>("PATCH", `/${table}${toQueryString(params)}`, patch, "return=representation");
    },

    async rpc<T>(fn: string, args: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<T> {
      return await request<unknown>("POST", `/rpc/${fn}`, args, undefined, opts.timeoutMs) as T;
    },
  };
}
