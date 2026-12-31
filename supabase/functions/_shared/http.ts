// Response helpers shared by the browser-facing functions (api, sep10-auth),
// so their CORS headers and 429s cannot drift apart.

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  // Not on the CORS safelist: without this, browser code cannot read it.
  "Access-Control-Expose-Headers": "Retry-After",
  "Access-Control-Max-Age": "86400",
};

/** BigInts become decimal strings, never lossy JS numbers. */
export function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value)),
    { status, headers: { "content-type": "application/json", ...CORS_HEADERS, ...headers } },
  );
}

export function tooManyRequests(retryAfterSeconds: number): Response {
  const wait = retryAfterSeconds === 1 ? "1 second" : `${retryAfterSeconds} seconds`;
  return json(
    { error: `Too many requests. Please wait ${wait} and try again.`, code: "rate_limited" },
    429,
    { "Retry-After": String(retryAfterSeconds) },
  );
}

/** The body as text, or null once it passes `maxBytes`. Counts bytes as they
 * arrive: Content-Length can be absent or wrong. */
export async function readBoundedText(req: Request, maxBytes: number): Promise<string | null> {
  if (!req.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > maxBytes) return null; // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
