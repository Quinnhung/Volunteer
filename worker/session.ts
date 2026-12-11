import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { commit, fromFields, getDocument, runQuery, toFields } from "./firestore";

const encoder = new TextEncoder();

export const SESSION_COOKIE = "__Host-vfs_session";
export const SESSION_ABSOLUTE_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_IDLE_SECONDS = 14 * 24 * 60 * 60;
export const SESSION_TOUCH_SECONDS = 60 * 60;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hmac(env: Env, data: string): Promise<Uint8Array> {
  const secret = env.SESSION_HASH_SECRET;
  if (!secret || secret.length < 32) throw new Error("SESSION_NOT_CONFIGURED");
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return new Uint8Array(signature);
}

export function isSessionConfigured(env: Env): boolean {
  return Boolean(
    env.SESSION_HASH_SECRET &&
    env.SESSION_HASH_SECRET.length >= 32 &&
    env.GCP_SERVICE_ACCOUNT_JSON,
  );
}

export async function hashSessionId(env: Env, sessionId: string): Promise<string> {
  return base64UrlEncode(await hmac(env, "session:" + sessionId));
}

export async function csrfTokenFor(env: Env, sessionHash: string): Promise<string> {
  return base64UrlEncode(await hmac(env, "csrf:" + sessionHash));
}

export async function verifyCsrf(
  env: Env,
  sessionHash: string,
  supplied: string | null,
): Promise<boolean> {
  if (!supplied) return false;
  return sameText(await csrfTokenFor(env, sessionHash), supplied);
}

/** R36: two texts are equal (compared through their hashes, so the time taken does not depend on where they differ) */
async function sameText(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < x.length; i += 1) difference |= x[i] ^ y[i];
  return difference === 0;
}

/**
 * R36 (D-077): "<value>.<signature>", the signature being the first 16 bytes of HMAC(purpose + ":" + value) with
 * SESSION_HASH_SECRET. Used for the login cookie and invitation codes, so a made-up or altered value is turned away
 * before any database read (every read counts against the free plan's daily limit).
 */
export async function signValue(env: Env, purpose: string, value: string): Promise<string> {
  return value + "." + base64UrlEncode((await hmac(env, purpose + ":" + value)).slice(0, 16));
}

/** The value inside a signed text, or null when the signature does not match. */
export async function verifySigned(env: Env, purpose: string, signed: string): Promise<string | null> {
  const dot = signed.lastIndexOf(".");
  if (dot <= 0) return null;
  const value = signed.slice(0, dot);
  return (await sameText(await signValue(env, purpose, value), signed)) ? value : null;
}

/** R36: cookie value = 43-character session ID + "." + 22-character signature */
export const SESSION_VALUE = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/;
const SESSION_PURPOSE = "session-cookie";

export function sessionCookie(cookieValue: string): string {
  return SESSION_COOKIE + "=" + cookieValue +
    "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + SESSION_ABSOLUTE_SECONDS;
}

export function clearSessionCookie(): string {
  return SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

/** R36: the session ID from a correctly signed cookie; a cookie from before R36 (no signature) is not accepted. */
async function sessionIdFromRequest(request: Request, env: Env): Promise<string | null> {
  const cookie = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(SESSION_COOKIE + "="));
  if (!cookie) return null;
  const value = cookie.slice(SESSION_COOKIE.length + 1);
  if (!SESSION_VALUE.test(value)) return null;
  return verifySigned(env, SESSION_PURPOSE, value);
}

function documentName(ctx: FirestoreContext, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}

export async function createSessionWrites(
  env: Env,
  ctx: FirestoreContext,
  userSub: string,
): Promise<{ cookieValue: string; sessionHash: string; write: Record<string, unknown> }> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const sessionId = base64UrlEncode(random);
  const sessionHash = await hashSessionId(env, sessionId);
  const cookieValue = await signValue(env, SESSION_PURPOSE, sessionId);
  const now = new Date();
  const write: Record<string, unknown> = {
    update: {
      name: documentName(ctx, "sessions/" + sessionHash),
      fields: toFields({
        userSub,
        createdAt: now,
        expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_SECONDS * 1000),
        lastSeenAt: now,
      }),
    },
    currentDocument: { exists: false },
  };
  return { cookieValue, sessionHash, write };
}

export async function readSession(
  request: Request,
  env: Env,
  ctx: FirestoreContext,
): Promise<{ userSub: string; sessionHash: string } | null> {
  // R36: an unsigned or wrongly signed cookie ends here, without reading the database
  const sessionId = await sessionIdFromRequest(request, env);
  if (!sessionId) return null;

  const sessionHash = await hashSessionId(env, sessionId);
  const doc = await getDocument(ctx, "sessions/" + sessionHash);
  if (!doc.exists) return null;
  if (doc.fields && Object.prototype.hasOwnProperty.call(doc.fields, "revokedAt")) return null;

  const values = fromFields(doc.fields);
  if (typeof values.userSub !== "string" ||
      typeof values.expiresAt !== "string" ||
      typeof values.lastSeenAt !== "string") return null;

  const now = Date.now();
  const expiresAt = Date.parse(values.expiresAt);
  const lastSeenAt = Date.parse(values.lastSeenAt);
  if (!Number.isFinite(expiresAt) || !Number.isFinite(lastSeenAt)) return null;
  if (now >= expiresAt || now >= lastSeenAt + SESSION_IDLE_SECONDS * 1000) return null;

  if (now - lastSeenAt > SESSION_TOUCH_SECONDS * 1000) {
    try {
      await commit(ctx, [{
        update: {
          name: documentName(ctx, "sessions/" + sessionHash),
          fields: toFields({ lastSeenAt: new Date(now) }),
        },
        updateMask: { fieldPaths: ["lastSeenAt"] },
        currentDocument: { exists: true },
      }]);
    } catch {
      // A failed activity timestamp update must not invalidate an otherwise valid session.
    }
  }

  return { userSub: values.userSub, sessionHash };
}

export async function revokeSession(
  ctx: FirestoreContext,
  sessionHash: string,
): Promise<void> {
  await commit(ctx, [{
    update: {
      name: documentName(ctx, "sessions/" + sessionHash),
      fields: toFields({ revokedAt: new Date() }),
    },
    updateMask: { fieldPaths: ["revokedAt"] },
    currentDocument: { exists: true },
  }]);
}

/** R46 (D-088): sessions that ended more than this long ago are removed by the weekly run */
export const SESSION_KEEP_AFTER_END_MS = 7 * 24 * 3600_000;
/** at most this many per run (one commit; a week rarely has more) */
export const SESSION_CLEAN_MAX = 300;

/**
 * R46 (D-088, SEC-API-06): removes sessions whose 30-day end passed more than a week ago. Ended sessions are useless
 * (getSession refuses them) but were never deleted, so the collection only grew. Never throws; returns how many went.
 */
export async function removeEndedSessions(ctx: FirestoreContext, nowMs = Date.now()): Promise<number> {
  try {
    const docs = await runQuery(ctx, "sessions", {
      filters: [{ field: "expiresAt", op: "LESS_THAN", value: new Date(nowMs - SESSION_KEEP_AFTER_END_MS) }], select: ["expiresAt"], limit: SESSION_CLEAN_MAX,
    });
    const ids = docs.map((doc) => doc.id).filter((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id));
    if (ids.length === 0) return 0;
    await commit(ctx, ids.map((id) => ({ delete: "projects/" + ctx.projectId + "/databases/(default)/documents/sessions/" + id })));
    return ids.length;
  } catch {
    return 0;
  }
}

