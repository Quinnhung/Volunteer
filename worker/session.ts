import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { commit, fromFields, getDocument, toFields } from "./firestore";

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
  const expected = await csrfTokenFor(env, sessionHash);
  const [expectedHash, suppliedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const left = new Uint8Array(expectedHash);
  const right = new Uint8Array(suppliedHash);
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left[i] ^ right[i];
  return difference === 0;
}

export function sessionCookie(sessionId: string): string {
  return SESSION_COOKIE + "=" + sessionId +
    "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + SESSION_ABSOLUTE_SECONDS;
}

export function clearSessionCookie(): string {
  return SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

function sessionIdFromRequest(request: Request): string | null {
  const cookie = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(SESSION_COOKIE + "="));
  if (!cookie) return null;
  const value = cookie.slice(SESSION_COOKIE.length + 1);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

function documentName(ctx: FirestoreContext, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}

export async function createSessionWrites(
  env: Env,
  ctx: FirestoreContext,
  userSub: string,
): Promise<{ sessionId: string; sessionHash: string; write: Record<string, unknown> }> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const sessionId = base64UrlEncode(random);
  const sessionHash = await hashSessionId(env, sessionId);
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
  return { sessionId, sessionHash, write };
}

export async function readSession(
  request: Request,
  env: Env,
  ctx: FirestoreContext,
): Promise<{ userSub: string; sessionHash: string } | null> {
  const sessionId = sessionIdFromRequest(request);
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
