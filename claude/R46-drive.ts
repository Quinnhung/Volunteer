import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { isSessionConfigured, readSession, verifyCsrf } from "./session";
import { kvGetJson, kvPutJson } from "./kv";
import { defaultSettings } from "../src/siteConfig";

const STATE_COOKIE = "__Host-vfs_drive_oauth";
const STATE_TTL_SECONDS = 600;
const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
export const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
/** R46 (D-088): the account's storage (works with the drive.file permission; `fields` is required) */
const DRIVE_ABOUT_URL = "https://www.googleapis.com/drive/v3/about?fields=storageQuota";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SCOPES = "openid email " + DRIVE_SCOPE;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SETTINGS_PATH = "system/siteSettings";
export const INTEGRATION_PATH = "systemIntegrations/googleDrive";
const AAD = "vfs:drive-refresh-token:v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type Access = { userSub: string; sessionHash: string };
export type Denied = { error: "LOGIN_REQUIRED" | "FORBIDDEN"; status: 401 | 403 };
type Integration = Record<string, string | number | boolean | null>;
type TokenResponse = { access_token?: string; refresh_token?: string; id_token?: string; scope?: string; expires_in?: number };
let accessCache: { token: string; expiresAtMs: number } | null = null;
let refreshPromise: Promise<string> | null = null;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }});
}
function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}
function clearCookie(): string {
  return STATE_COOKIE + "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
}
function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function decodeBase64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}
function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}
function randomToken(length = 32): string { return b64url(randomBytes(length)); }
async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function pkce(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
}
function keyBytes(env: Env): Uint8Array {
  try {
    const value = env.DRIVE_TOKEN_ENCRYPTION_KEY?.trim();
    if (!value) throw new Error();
    const bytes = decodeBase64(value);
    if (bytes.length !== 32) throw new Error();
    return bytes;
  } catch { throw new Error("DRIVE_ENCRYPTION_KEY_INVALID"); }
}
export function isDriveConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() &&
    env.GOOGLE_OAUTH_CALLBACK_URL?.trim() && env.DRIVE_OWNER_EMAIL?.trim() && isSessionConfigured(env) &&
    (() => { try { return keyBytes(env).length === 32; } catch { return false; } })());
}
export async function encrypt(env: Env, token: string, aad = AAD): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(keyBytes(env)).buffer,
    { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = randomBytes(12);
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(iv).buffer,
    additionalData: encoder.encode(aad) }, key, encoder.encode(token));
  return "v1." + b64url(iv) + "." + b64url(new Uint8Array(cipher));
}
export async function decrypt(env: Env, value: string, aad = AAD): Promise<string> {
  try {
    const parts = value.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") throw new Error();
    const iv = decodeBase64(parts[1]), cipher = decodeBase64(parts[2]);
    if (iv.length !== 12 || cipher.length < 16) throw new Error();
    const key = await crypto.subtle.importKey("raw", new Uint8Array(keyBytes(env)).buffer,
      { name: "AES-GCM" }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(iv).buffer,
      additionalData: encoder.encode(aad) }, key, new Uint8Array(cipher).buffer);
    return decoder.decode(plain);
  } catch { throw new Error("DRIVE_TOKEN_DECRYPT_FAILED"); }
}
export async function requireSuperAdmin(request: Request, env: Env, ctx: FirestoreContext): Promise<Access | Denied> {
  const session = await readSession(request, env, ctx);
  if (!session) return { error: "LOGIN_REQUIRED", status: 401 };
  const admin = await getDocument(ctx, "admins/" + session.userSub);
  const values = fromFields(admin.fields);
  if (!admin.exists || values.status !== "active" || values.role !== "super_admin")
    return { error: "FORBIDDEN", status: 403 };
  return { userSub: session.userSub, sessionHash: session.sessionHash };
}
function denied(value: Access | Denied): value is Denied { return "error" in value; }

// R24: the main folder holds three subfolders made by the site. The site finds every folder by its ID, so the
// owner may rename the main folder; a subfolder that was deleted (or put in the trash) is created again.
// R40: a fourth one, 年度封存, holds the annual archive files (archive.ts); it is made the first time a year is archived.
export type SubfolderKind = "photos" | "reports" | "backup" | "archive";
export const SUBFOLDERS: Record<SubfolderKind, { field: string; name: string }> = {
  photos: { field: "photosFolderId", name: "照片" },
  reports: { field: "reportsFolderId", name: "報表" },
  backup: { field: "backupFolderId", name: "系統紀錄與備份" },
  archive: { field: "archiveFolderId", name: "年度封存" },
};
export class DriveFolderError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}
/** ID of one subfolder of the main folder, created when it is missing or in the trash. `values` (the
 * googleDrive integration fields) is read when not given and updated in place with a new ID. */
export async function ensureSubfolder(ctx: FirestoreContext, accessToken: string, kind: SubfolderKind,
  values?: Integration): Promise<string> {
  const vals = values ?? fromFields((await getDocument(ctx, INTEGRATION_PATH)).fields);
  const mainId = typeof vals.folderId === "string" ? vals.folderId : "";
  if (vals.status !== "connected" || !mainId) throw new DriveFolderError("DRIVE_NOT_CONNECTED", 409);
  const def = SUBFOLDERS[kind];
  const stored = typeof vals[def.field] === "string" ? vals[def.field] as string : "";
  const auth = { Authorization: "Bearer " + accessToken };
  if (stored) {
    const found = await fetch(DRIVE_FILES_URL + "/" + encodeURIComponent(stored) + "?fields=id,trashed", { headers: auth });
    if (found.ok) {
      const file = await found.json() as { trashed?: boolean };
      if (file.trashed !== true) return stored;
    } else if (found.status !== 404) throw new DriveFolderError("DRIVE_REQUEST_FAILED", 502);
  }
  // re-read right before creating: another request may have just made this subfolder
  const fresh = await getDocument(ctx, INTEGRATION_PATH);
  const freshId = fromFields(fresh.fields)[def.field];
  if (typeof freshId === "string" && freshId && freshId !== stored) { vals[def.field] = freshId; return freshId; }
  const created = await fetch(DRIVE_FILES_URL + "?fields=id", { method: "POST",
    headers: { ...auth, "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ name: def.name, mimeType: FOLDER_MIME, parents: [mainId] }) });
  if (created.status === 404) throw new DriveFolderError("DRIVE_FOLDER_MISSING", 409);
  if (!created.ok) throw new DriveFolderError("DRIVE_FOLDER_FAILED", 502);
  const folder = await created.json() as { id?: string };
  if (!folder.id) throw new DriveFolderError("DRIVE_FOLDER_FAILED", 502);
  try {
    await commit(ctx, [{ update: { name: "projects/" + ctx.projectId + "/databases/(default)/documents/" + INTEGRATION_PATH,
      fields: toFields({ [def.field]: folder.id }) }, updateMask: { fieldPaths: [def.field] },
      currentDocument: fresh.updateTime ? { updateTime: fresh.updateTime } : { exists: true } }]);
  } catch (error) {
    if (!(error instanceof FirestoreError) || error.grpcStatus !== "FAILED_PRECONDITION") throw error;
    // the document changed in between: keep the other request's folder when it made one, else retry once
    const again = fromFields((await getDocument(ctx, INTEGRATION_PATH)).fields)[def.field];
    if (typeof again === "string" && again && again !== stored) {
      try { await fetch(DRIVE_FILES_URL + "/" + encodeURIComponent(folder.id), { method: "DELETE", headers: auth }); } catch { /* empty folder */ }
      vals[def.field] = again;
      return again;
    }
    await commit(ctx, [{ update: { name: "projects/" + ctx.projectId + "/databases/(default)/documents/" + INTEGRATION_PATH,
      fields: toFields({ [def.field]: folder.id }) }, updateMask: { fieldPaths: [def.field] }, currentDocument: { exists: true } }]);
  }
  vals[def.field] = folder.id;
  return folder.id;
}
/** Name for a new main folder: the site name from the site settings (R24). */
async function mainFolderName(fs: FirestoreContext): Promise<string> {
  try {
    const settings = fromFields((await getDocument(fs, SETTINGS_PATH)).fields);
    const name = typeof settings.siteName === "string" ? settings.siteName.trim() : "";
    if (name) return name;
  } catch { /* fall back to the default name */ }
  return defaultSettings().siteName;
}
function cookieValue(request: Request): string | null {
  return (request.headers.get("Cookie") ?? "").split(";").map(p => p.trim())
    .find(p => p.startsWith(STATE_COOKIE + "="))?.slice(STATE_COOKIE.length + 1) ?? null;
}
async function integration(env: Env, ctx?: FirestoreContext): Promise<{ ctx: FirestoreContext; doc: Awaited<ReturnType<typeof getDocument>>; values: Integration }> {
  const fs = ctx ?? await getFirestoreContext(env);
  const doc = await getDocument(fs, INTEGRATION_PATH);
  return { ctx: fs, doc, values: fromFields(doc.fields) };
}
function subfolderIds(values: Integration, reused: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  if (!reused) return result;
  for (const def of Object.values(SUBFOLDERS)) {
    const id = values[def.field];
    if (typeof id === "string" && id) result[def.field] = id;
  }
  return result;
}
async function connect(request: Request, env: Env): Promise<Response> {
  if (!isDriveConfigured(env)) return redirect("/?drive=error&reason=not_configured");
  const fs = await getFirestoreContext(env);
  const auth = await requireSuperAdmin(request, env, fs);
  if (denied(auth)) return redirect("/?drive=error&reason=forbidden");
  const state = randomToken(32), verifier = randomToken(32);
  const payload = { state, codeVerifier: verifier, sessionHash: auth.sessionHash, expiresAt: Date.now() + 600000 };
  const encoded = b64url(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_HASH_SECRET!),
    encoder.encode("drive-oauth:" + encoded));
  const authorize = new URL(GOOGLE_AUTHORIZE_URL);
  const params: Record<string,string> = { client_id: env.GOOGLE_OAUTH_CLIENT_ID!, redirect_uri: env.GOOGLE_OAUTH_CALLBACK_URL!,
    response_type: "code", scope: SCOPES, access_type: "offline", prompt: "consent",
    login_hint: env.DRIVE_OWNER_EMAIL!, state, code_challenge: await pkce(verifier), code_challenge_method: "S256" };
  for (const [key,value] of Object.entries(params)) authorize.searchParams.set(key,value);
  return redirect(authorize.toString(), STATE_COOKIE + "=" + encoded + "." + b64url(new Uint8Array(signature)) +
    "; Path=/; Max-Age=" + STATE_TTL_SECONDS + "; HttpOnly; Secure; SameSite=Lax");
}
function callbackResult(reason?: string): Response {
  return redirect(reason ? "/?drive=error&reason=" + encodeURIComponent(reason) : "/?drive=connected", clearCookie());
}
async function callback(request: Request, env: Env): Promise<Response> {
  if (!isDriveConfigured(env)) return callbackResult("not_configured");
  const url = new URL(request.url);
  if (url.searchParams.has("error")) return callbackResult("denied");
  const code = url.searchParams.get("code"), state = url.searchParams.get("state"), value = cookieValue(request);
  if (!code || !state || !value) return callbackResult("state_invalid");
  try {
    const parts = value.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return callbackResult("state_invalid");
    const valid = await crypto.subtle.verify("HMAC", await hmacKey(env.SESSION_HASH_SECRET!),
      new Uint8Array(decodeBase64(parts[1])).buffer, encoder.encode("drive-oauth:" + parts[0]));
    if (!valid) return callbackResult("state_invalid");
    const payload = JSON.parse(decoder.decode(decodeBase64(parts[0]))) as {
      state?: string; codeVerifier?: string; sessionHash?: string; expiresAt?: number };
    if (!payload.state || !payload.codeVerifier || !payload.sessionHash || typeof payload.expiresAt !== "number" ||
      payload.expiresAt < Date.now() || payload.state !== state) return callbackResult("state_invalid");
    const fs = await getFirestoreContext(env);
    const auth = await requireSuperAdmin(request, env, fs);
    if (denied(auth) || auth.sessionHash !== payload.sessionHash) return callbackResult("forbidden");
    const tokenResponse = await fetch(GOOGLE_TOKEN_URL, { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.GOOGLE_OAUTH_CLIENT_ID!, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
        redirect_uri: env.GOOGLE_OAUTH_CALLBACK_URL!, grant_type: "authorization_code", code_verifier: payload.codeVerifier }) });
    if (!tokenResponse.ok) return callbackResult("token_exchange_failed");
    const tokens = await tokenResponse.json() as TokenResponse;
    if (!tokens.refresh_token) return callbackResult("no_refresh_token");
    if (!tokens.access_token || !tokens.id_token) return callbackResult("token_exchange_failed");
    if (!(tokens.scope ?? "").split(/\s+/).includes(DRIVE_SCOPE)) return callbackResult("scope_missing");
    let claims: { iss?: string; aud?: string; exp?: number; email_verified?: boolean; email?: string };
    try { claims = JSON.parse(decoder.decode(decodeBase64(tokens.id_token.split(".")[1]))) as typeof claims; }
    catch { return callbackResult("account_mismatch"); }
    const email = env.DRIVE_OWNER_EMAIL!.trim().toLowerCase();
    if (!(claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com") ||
      claims.aud !== env.GOOGLE_OAUTH_CLIENT_ID || typeof claims.exp !== "number" ||
      claims.exp <= Math.floor(Date.now()/1000) || claims.email_verified !== true ||
      typeof claims.email !== "string" || claims.email.trim().toLowerCase() !== email) return callbackResult("account_mismatch");
    const old = await integration(env, fs);
    let folderId = typeof old.values.folderId === "string" ? old.values.folderId : "";
    if (folderId) {
      const getFolder = await fetch(DRIVE_FILES_URL + "/" + encodeURIComponent(folderId) + "?fields=id,name,trashed",
        { headers: { Authorization: "Bearer " + tokens.access_token } });
      if (getFolder.status === 404) folderId = "";
      else if (getFolder.status !== 200) return callbackResult("drive_failed");
      else { const folder = await getFolder.json() as { trashed?: boolean }; if (folder.trashed === true) folderId = ""; }
    }
    // R24: a reused main folder keeps its subfolders; a new one gets the site name and new subfolders later
    const reused = Boolean(folderId);
    let folderName = typeof old.values.folderName === "string" ? old.values.folderName : "";
    if (!folderId) {
      folderName = await mainFolderName(fs);
      const createFolder = await fetch(DRIVE_FILES_URL + "?fields=id,name", { method: "POST",
        headers: { Authorization: "Bearer " + tokens.access_token, "Content-Type": "application/json" },
        body: JSON.stringify({ name: folderName, mimeType: FOLDER_MIME }) });
      if (!createFolder.ok) return callbackResult("drive_failed");
      const folder = await createFolder.json() as { id?: string };
      if (!folder.id) return callbackResult("drive_failed");
      folderId = folder.id;
    }
    const encrypted = await encrypt(env, tokens.refresh_token);
    const now = new Date();
    const auditId = Array.from(randomBytes(20), b => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62]).join("");
    const integrationWrite = { update: { name: "projects/" + fs.projectId + "/databases/(default)/documents/" + INTEGRATION_PATH,
      fields: toFields({ status: "connected", connectedEmail: email, scope: tokens.scope ?? "", refreshTokenEncrypted: encrypted,
        folderId, folderName, connectedAt: now, connectedBySub: auth.userSub, ...subfolderIds(old.values, reused) }) } };
    const auditWrite = { update: { name: "projects/" + fs.projectId + "/databases/(default)/documents/auditLogs/" + auditId,
      fields: toFields({ action: "drive_connect", actorSub: auth.userSub, targetSub: auth.userSub,
        target: INTEGRATION_PATH, createdAt: now }) }, currentDocument: { exists: false } };
    try { await commit(fs, [integrationWrite, auditWrite]); }
    catch { return callbackResult("store_failed"); }
    // R23: a new connection replaces the token in KV too (another account may have been connected before)
    await rememberDriveToken(env, tokens.access_token, Date.now() + Math.max(0, (tokens.expires_in ?? 3600) * 1000));
    refreshPromise = null;
    return callbackResult();
  } catch { return callbackResult("internal"); }
}
/**
 * R46 (D-088): used and total space of the connected account (bytes). `limit` is null when the account has no limit;
 * with a Google Workspace organization's pooled storage both numbers are the organization's. null when it cannot be
 * read (never throws: the space is shown for information only).
 */
export type DriveSpace = { usage: number; limit: number | null; trash: number };
export async function driveSpace(token: string): Promise<DriveSpace | null> {
  try {
    const response = await fetch(DRIVE_ABOUT_URL, { headers: { Authorization: "Bearer " + token } });
    if (!response.ok) return null;
    const quota = (await response.json() as { storageQuota?: Record<string, unknown> }).storageQuota ?? {};
    const number = (value: unknown) => (typeof value === "string" && /^[0-9]{1,16}$/.test(value) ? Number(value) : null);
    const usage = number(quota.usage);
    if (usage === null) return null;
    return { usage, limit: number(quota.limit), trash: number(quota.usageInDriveTrash) ?? 0 };
  } catch {
    return null;
  }
}

async function status(request: Request, env: Env): Promise<Response> {
  const fs = await getFirestoreContext(env);
  const auth = await requireSuperAdmin(request, env, fs);
  if (denied(auth)) return json({ error: auth.error }, auth.status);
  const configured = isDriveConfigured(env), { doc, values } = await integration(env, fs);
  const connected = doc.exists && values.status === "connected";
  // R46: the space now (the panel is only drawn when its fold is opened)
  let space: DriveSpace | null = null;
  if (connected && configured) {
    try { space = await driveSpace(await getDriveAccessToken(env, fs)); } catch { space = null; }
  }
  return json({ configured, connected, status: doc.exists ? values.status ?? "not_connected" : "not_connected",
    connectedEmail: connected ? values.connectedEmail ?? null : null, folderName: connected ? values.folderName ?? null : null,
    folderId: connected ? values.folderId ?? null : null, connectedAt: connected ? values.connectedAt ?? null : null, space });
}
// R23: the Drive access token is also kept in Workers KV (until ~10 minutes before Google's expiry), so other Worker
// instances do not each refresh it. Read order: memory -> KV -> Google. Never logged or returned to the page.
const DRIVE_TOKEN_KEY = "drive-token:v1";
async function rememberDriveToken(env: Env, token: string, expiresAtMs: number): Promise<void> {
  accessCache = { token, expiresAtMs };
  const ttl = Math.floor((expiresAtMs - Date.now()) / 1000) - 600;
  if (ttl >= 60) await kvPutJson(env, DRIVE_TOKEN_KEY, { token, expiresAtMs: expiresAtMs - 300000 }, ttl);
}

/** Test hook: forget the Drive token kept in memory. */
export function clearDriveTokenMemory(): void {
  accessCache = null;
  refreshPromise = null;
}

export async function getDriveAccessToken(env: Env, ctx: FirestoreContext): Promise<string> {
  if (accessCache && accessCache.expiresAtMs - Date.now() > 300000) return accessCache.token;
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const stored = await kvGetJson<{ token: string; expiresAtMs: number }>(env, DRIVE_TOKEN_KEY);
    if (stored && typeof stored.token === "string" && typeof stored.expiresAtMs === "number" && stored.expiresAtMs - Date.now() > 300000) {
      accessCache = { token: stored.token, expiresAtMs: stored.expiresAtMs };
      return stored.token;
    }
    const { values } = await integration(env, ctx);
    if (values.status !== "connected" || typeof values.refreshTokenEncrypted !== "string") throw new Error("DRIVE_NOT_CONNECTED");
    const token = await decrypt(env, values.refreshTokenEncrypted);
    const response = await fetch(GOOGLE_TOKEN_URL, { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.GOOGLE_OAUTH_CLIENT_ID!, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
        refresh_token: token, grant_type: "refresh_token" }) });
    if (response.status === 400) {
      let invalidGrant = false;
      try { invalidGrant = (await response.json() as { error?: string }).error === "invalid_grant"; } catch {}
      if (invalidGrant) {
        await commit(ctx, [{ update: { name: "projects/" + ctx.projectId + "/databases/(default)/documents/" + INTEGRATION_PATH,
          fields: toFields({ status: "reauth_required", updatedAt: new Date() }) },
          updateMask: { fieldPaths: ["status", "updatedAt"] }, currentDocument: { exists: true } }]);
        throw new Error("DRIVE_REAUTH_REQUIRED");
      }
    }
    if (!response.ok) throw new Error("DRIVE_TOKEN_REFRESH_FAILED:" + response.status);
    const data = await response.json() as TokenResponse;
    if (!data.access_token) throw new Error("DRIVE_TOKEN_REFRESH_FAILED:" + response.status);
    await rememberDriveToken(env, data.access_token, Date.now() + Math.max(0, (data.expires_in ?? 3600) * 1000));
    return data.access_token;
  })();
  try { return await refreshPromise; }
  catch (error) { refreshPromise = null; throw error; }
  finally { refreshPromise = null; }
}
async function upload(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("Origin") !== url.origin) return json({ error: "ORIGIN_MISMATCH" }, 403);
  const fs = await getFirestoreContext(env);
  const auth = await requireSuperAdmin(request, env, fs);
  if (denied(auth)) return json({ error: auth.error }, auth.status);
  if (!await verifyCsrf(env, auth.sessionHash, request.headers.get("X-CSRF-Token"))) return json({ error: "CSRF_INVALID" }, 403);
  let token: string;
  try { token = await getDriveAccessToken(env, fs); }
  catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "DRIVE_NOT_CONNECTED" || code === "DRIVE_REAUTH_REQUIRED") return json({ error: code }, 409);
    return json({ error: "DRIVE_TOKEN_REFRESH_FAILED" }, 502);
  }
  try {
    const { values } = await integration(env, fs);
    const folderId = typeof values.folderId === "string" ? values.folderId : "";
    if (!folderId) return json({ error: "DRIVE_NOT_CONNECTED" }, 409);
    const iso = new Date().toISOString(), name = "連線測試-" + iso + ".txt", boundary = "vfs_" + randomToken(18);
    const metadata = JSON.stringify({ name, parents: [folderId], mimeType: "text/plain" });
    const body = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + metadata +
      "\r\n--" + boundary + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" +
      "Volunteer Flow Sync Google Drive 連線測試 " + iso + "\r\n--" + boundary + "--";
    const response = await fetch(DRIVE_UPLOAD_URL + "?uploadType=multipart&fields=id,name", { method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary }, body });
    if (response.status === 404) return json({ error: "DRIVE_FOLDER_MISSING" }, 409);
    if (!response.ok) return json({ error: "DRIVE_UPLOAD_FAILED" }, 502);
    const result = await response.json() as { id?: string; name?: string };
    if (!result.id || !result.name) return json({ error: "DRIVE_UPLOAD_FAILED" }, 502);
    return json({ ok: true, fileId: result.id, name: result.name });
  } catch { return json({ error: "DRIVE_UPLOAD_FAILED" }, 502); }
}
export async function handleDriveRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/admin/drive/")) return null;
  try {
    if (url.pathname === "/api/admin/drive/connect") {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      return await connect(request, env);
    }
    if (url.pathname === "/api/admin/drive/callback") {
      if (request.method !== "GET") return callbackResult("internal");
      return await callback(request, env);
    }
    if (url.pathname === "/api/admin/drive/status") {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      return await status(request, env);
    }
    if (url.pathname === "/api/admin/drive/test-upload") {
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      return await upload(request, env, url);
    }
    return json({ error: "NOT_FOUND" }, 404);
  } catch {
    if (url.pathname === "/api/admin/drive/connect") return redirect("/?drive=error&reason=internal");
    if (url.pathname === "/api/admin/drive/callback") return callbackResult("internal");
    return json({ error: "DRIVE_INTERNAL_ERROR" }, 500);
  }
}
