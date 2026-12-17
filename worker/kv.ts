import type { Env } from "./env";

// R23 (2026-12-05): small helpers around the optional Workers KV binding (VFS_CACHE).
// KV is a cache only. Every read and write is allowed to fail (no binding, free-plan daily limit reached, network):
// a failed read counts as "not cached" and a failed write is ignored, so the Worker falls back to Firestore / Google
// and the site keeps working, only slower. Values are never logged.
//
// Keys (all versioned so a format change can use a new key):
//   gtoken:v1:<hash>     Firestore access token of the Worker service account   (expires ~10 min before Google's expiry)
//   drive-token:v1       Google Drive access token of the connected account   (expires ~10 min before Google's expiry)
//   public:site:v1       display settings for /api/public/site                  (written on save; filled on a miss for 1 h)
//   public:news:v1       public announcements for /api/public/announcements     (written on change; filled on a miss for 1 h)
//   backup:v1:<job>:<n>:<rand> R37: one piece of a JSON backup being made (bytes, 2 hours; joined and uploaded to
//                        Google Drive when the last piece is read, see backup.ts)
//   roster-totals:v2     R36 (R41: v2, by task type): 志工名冊's 出席／時數 per volunteer, keyed by a hash of the LINE ID (filled on a miss for
//                        10 min; removed when attendance is marked or a sign-up is cancelled by an admin)
//   thumbs:v1:<hash>:<date> R49: one person's small photo thumbnails (240 px JPEG data: URLs) of one activity date, for
//                        their other devices (7 days from the last addition; at most 200; hash of the LINE ID, see photos.ts)
//   watermark:folders:v1 R50: the date folders the watermark script listed (IDs, names), so /run accepts only those (10 min)

export const KV_MIN_TTL = 60; // Cloudflare's minimum expirationTtl

export async function kvGetJson<T>(env: Env, key: string): Promise<T | null> {
  if (!env.VFS_CACHE) return null;
  try {
    const raw = await env.VFS_CACHE.get(key);
    return raw === null ? null : JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** ttlSeconds: undefined = keep until replaced; otherwise at least 60 seconds. */
export async function kvPutJson(env: Env, key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
  if (!env.VFS_CACHE) return false;
  try {
    const options = ttlSeconds === undefined ? undefined : { expirationTtl: Math.max(KV_MIN_TTL, Math.floor(ttlSeconds)) };
    await env.VFS_CACHE.put(key, JSON.stringify(value), options);
    return true;
  } catch {
    return false;
  }
}

/** R37: stores bytes (a piece of a backup file); false when KV is missing or refuses (e.g. the daily write limit). */
export async function kvPutBytes(env: Env, key: string, bytes: Uint8Array, ttlSeconds: number): Promise<boolean> {
  if (!env.VFS_CACHE) return false;
  try {
    await env.VFS_CACHE.put(key, bytes, { expirationTtl: Math.max(KV_MIN_TTL, Math.floor(ttlSeconds)) });
    return true;
  } catch {
    return false;
  }
}

/** R37: bytes stored with kvPutBytes; null when missing (not written, expired, or not yet visible here). */
export async function kvGetBytes(env: Env, key: string): Promise<ArrayBuffer | null> {
  if (!env.VFS_CACHE) return null;
  try {
    return await env.VFS_CACHE.get(key, "arrayBuffer");
  } catch {
    return null;
  }
}

/** R36: removes a cached value; a failure is ignored (the value then expires by its own time). */
export async function kvDelete(env: Env, key: string): Promise<boolean> {
  if (!env.VFS_CACHE || typeof env.VFS_CACHE.delete !== "function") return false;
  try {
    await env.VFS_CACHE.delete(key);
    return true;
  } catch {
    return false;
  }
}

/** Short, stable hash for key names (not for security). */
export async function keyHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
