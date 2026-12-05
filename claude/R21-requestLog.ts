// R21: one short log line per API request, for Cloudflare Workers Logs.
//
// Cloudflare's own invocation logs are turned off in wrangler.jsonc because they record the
// full request URL: admin paths carry LINE sub values (…/registrations/{sub}/…) and the login
// callbacks carry one-time codes in the query string. This line keeps only what helps during
// the pilot: method, the path with every ID replaced by ":id", status, the error code from a
// JSON error response, and the time taken. No query string, headers, body, name or LINE sub.

/** Path segments made only of lowercase letters and hyphens are route words; everything else is an ID. */
const ROUTE_WORD = /^[a-z][a-z-]{0,39}$/;
/** Error codes in this codebase are upper-case constants such as SHIFT_FULL. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,59}$/;

export function safePath(pathname: string): string {
  const parts = pathname.split("/").slice(1, 12);
  const kept = parts.map(part => (part === "" || ROUTE_WORD.test(part) ? part : ":id"));
  return ("/" + kept.join("/")).slice(0, 200);
}

export interface RequestLogEntry {
  method: string;
  path: string;
  status: number;
  error?: string;
  ms: number;
}

export function logEntry(method: string, pathname: string, status: number, ms: number, error?: unknown): RequestLogEntry {
  const entry: RequestLogEntry = {
    method: /^[A-Z]{3,7}$/.test(method) ? method : "OTHER",
    path: safePath(pathname),
    status,
    ms: Math.max(0, Math.round(ms)),
  };
  if (typeof error === "string" && ERROR_CODE.test(error)) entry.error = error;
  return entry;
}

/** Reads the `error` field of a JSON error response without consuming the original body. */
export async function errorCodeOf(response: Response): Promise<string | undefined> {
  if (response.status < 400) return undefined;
  const type = response.headers.get("Content-Type") ?? "";
  if (!type.includes("application/json")) return undefined;
  try {
    const body = await response.clone().json() as { error?: unknown };
    return typeof body?.error === "string" && ERROR_CODE.test(body.error) ? body.error : undefined;
  } catch {
    return undefined;
  }
}
