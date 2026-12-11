// R42 (2026-12-10, D-083): size limits for request bodies.
//
// Cloudflare accepts request bodies up to 100 MB on the free plan. Reading one that large would stop the Worker
// (CPU and memory) and could disturb other requests handled by the same copy, so:
//   1. index.ts refuses any /api/ request whose Content-Length is above the limit for its path (413 PAYLOAD_TOO_LARGE)
//      before anything else runs;
//   2. the readers below stop reading once the limit is passed (for bodies sent without a Content-Length).
// The limits are far above what the site's own pages send (the largest JSON body is a site-settings save of a few
// dozen KB; photo pieces are at most 8 MiB).

/** JSON bodies of signed-in requests (site settings with the privacy notice are the largest, well under this). */
export const JSON_BODY_LIMIT = 256 * 1024;
/** Entry points that work without logging in: 問題回報 and checking an invitation link (a few hundred bytes). */
export const ANONYMOUS_BODY_LIMIT = 16 * 1024;
/** LINE Messaging API webhook (LINE sends small JSON batches of events). */
export const WEBHOOK_BODY_LIMIT = 1_000_000;
/** One piece of a photo or video upload (worker/photos.ts CHUNK_SIZE). */
export const UPLOAD_PIECE_LIMIT = 8 * 1024 * 1024;
/** R44: one batch of documents from a backup file (super admin, 從備份補回); one document can be close to 1 MB. */
export const RESTORE_BODY_LIMIT = 2 * 1024 * 1024;
export const RESTORE_BATCH_PATH = "/api/admin/restore/batch";

/** The largest body accepted for this request; null when the method carries no body. */
export function bodyLimitFor(method: string, pathname: string): number | null {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  if (pathname === "/api/issue-reports" || pathname === "/api/invites/check") return ANONYMOUS_BODY_LIMIT;
  if (pathname === "/api/line/webhook") return WEBHOOK_BODY_LIMIT;
  if (method === "PUT" && pathname.startsWith("/api/photos/uploads/")) return UPLOAD_PIECE_LIMIT;
  if (method === "POST" && pathname === RESTORE_BATCH_PATH) return RESTORE_BODY_LIMIT;
  return JSON_BODY_LIMIT;
}

/** True when the request says (Content-Length) that its body is larger than the limit. */
export function declaredTooLarge(request: Request, limit: number): boolean {
  const header = request.headers.get("Content-Length");
  if (header === null || header.trim() === "") return false;
  const length = Number(header);
  return !Number.isFinite(length) || length < 0 || length > limit;
}

/** Reads the whole body as bytes, or null when it is larger than the limit (reading stops there). */
export async function readLimitedBytes(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (declaredTooLarge(request, limit)) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Reads the whole body as UTF-8 text, or null when it is larger than the limit. */
export async function readLimitedText(request: Request, limit: number): Promise<string | null> {
  const bytes = await readLimitedBytes(request, limit);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}
