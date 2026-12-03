import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { decrypt, encrypt, getDriveAccessToken, DRIVE_FILES_URL, DRIVE_UPLOAD_URL, INTEGRATION_PATH, requireSuperAdmin } from "./drive";
import { verifyCsrf } from "./session";

export const CHUNK_SIZE = 8388608;
export const PHOTO_MAX_BYTES = 31457280;
export const SESSION_URI_AAD = "vfs:drive-session-uri:v1";
export const UPLOAD_SESSION_DAYS = 6;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
type Meta = Record<string, string | number | boolean | null>;
type UploadDoc = Meta & { ownerSub?: string; driveSessionUriEncrypted?: string; fileName?: string; mimeType?: string; kind?: string; totalBytes?: number; uploadedBytes?: number; date?: string; folderId?: string; status?: string; expiresAt?: string; driveFileId?: string };
const TYPES: Record<string, { kind: "photo" | "video"; mimeType: string }> = {
  ".jpg": { kind: "photo", mimeType: "image/jpeg" }, ".jpeg": { kind: "photo", mimeType: "image/jpeg" },
  ".png": { kind: "photo", mimeType: "image/png" }, ".heic": { kind: "photo", mimeType: "image/heic" },
  ".heif": { kind: "photo", mimeType: "image/heif" }, ".mp4": { kind: "video", mimeType: "video/mp4" },
  ".mov": { kind: "video", mimeType: "video/quicktime" },
};
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }});
}
function randomId(length = 20): string {
  const bytes = new Uint8Array(length); crypto.getRandomValues(bytes);
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join("");
}
function docName(ctx: FirestoreContext, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}
function update(path: string, ctx: FirestoreContext, fields: Meta, mask: string[]): Record<string, unknown> {
  return { update: { name: docName(ctx, path), fields: toFields(fields) },
    updateMask: { fieldPaths: mask }, currentDocument: { exists: true } };
}
function create(path: string, ctx: FirestoreContext, fields: Meta): Record<string, unknown> {
  return { update: { name: docName(ctx, path), fields: toFields(fields) }, currentDocument: { exists: false } };
}
async function auth(request: Request, env: Env): Promise<{ ctx: FirestoreContext; userSub: string; sessionHash: string } | Response> {
  const ctx = await getFirestoreContext(env);
  const result = await requireSuperAdmin(request, env, ctx);
  if ("error" in result) return json({ error: result.error }, result.status);
  return { ctx, userSub: result.userSub, sessionHash: result.sessionHash };
}
function isAuth(value: { ctx: FirestoreContext; userSub: string; sessionHash: string } | Response): value is Response {
  return value instanceof Response;
}
async function checkMutation(request: Request, url: URL, sessionHash: string, env: Env): Promise<Response | null> {
  if (request.headers.get("Origin") !== url.origin) return json({ error: "ORIGIN_MISMATCH" }, 403);
  if (!await verifyCsrf(env, sessionHash, request.headers.get("X-CSRF-Token"))) return json({ error: "CSRF_INVALID" }, 403);
  return null;
}
async function token(env: Env, ctx: FirestoreContext): Promise<string | Response> {
  try { return await getDriveAccessToken(env, ctx); }
  catch (e) {
    const message = e instanceof Error ? e.message : "";
    if (message === "DRIVE_NOT_CONNECTED" || message === "DRIVE_REAUTH_REQUIRED") return json({ error: message }, 409);
    return json({ error: "DRIVE_TOKEN_REFRESH_FAILED" }, 502);
  }
}
function driveError(response: Response): Response | null {
  if (response.status === 403) {
    return response.json().then((data: unknown) => {
      const reason = (data as { error?: { errors?: Array<{ reason?: string }> } })?.error?.errors?.[0]?.reason;
      return reason === "storageQuotaExceeded" ? json({ error: "DRIVE_STORAGE_FULL" }, 507) : null;
    }) as unknown as Response | null;
  }
  return null;
}
async function driveFailure(response: Response): Promise<Response | null> {
  if (response.status !== 403) return null;
  try {
    const data = await response.json() as { error?: { errors?: Array<{ reason?: string }> } };
    if (data.error?.errors?.[0]?.reason === "storageQuotaExceeded") return json({ error: "DRIVE_STORAGE_FULL" }, 507);
  } catch {}
  return null;
}
function taiwanTomorrow(): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const val = (k: string) => parts.find(p => p.type === k)?.value ?? "";
  const date = new Date(Date.UTC(Number(val("year")), Number(val("month")) - 1, Number(val("day")) + 1));
  return date.toISOString().slice(0, 10);
}
function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "2020-01-01" || value > taiwanTomorrow()) return false;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
async function ensureDateFolder(ctx: FirestoreContext, env: Env, accessToken: string, date: string): Promise<string | Response> {
  const existing = await getDocument(ctx, "driveFolders/" + date);
  const vals = fromFields(existing.fields);
  if (existing.exists && typeof vals.folderId === "string" && vals.folderId) return vals.folderId;
  const main = await getDocument(ctx, INTEGRATION_PATH);
  const mainFields = fromFields(main.fields);
  const parentFolderId = typeof mainFields.folderId === "string" ? mainFields.folderId : "";
  if (!parentFolderId || mainFields.status !== "connected") return json({ error: "DRIVE_NOT_CONNECTED" }, 409);
  const response = await fetch(DRIVE_FILES_URL + "?fields=id", { method: "POST",
    headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ name: date, mimeType: "application/vnd.google-apps.folder", parents: [parentFolderId] }) });
  const quota = await driveFailure(response); if (quota) return quota;
  if (!response.ok) return json({ error: "DRIVE_FOLDER_FAILED" }, 502);
  const result = await response.json() as { id?: string };
  if (!result.id) return json({ error: "DRIVE_FOLDER_FAILED" }, 502);
  try {
    await commit(ctx, [create("driveFolders/" + date, ctx, { folderId: result.id, parentFolderId, createdAt: new Date() })]);
    return result.id;
  } catch (error) {
    if (!(error instanceof FirestoreError) || !["ALREADY_EXISTS", "FAILED_PRECONDITION"].includes(error.grpcStatus)) throw error;
    const reread = await getDocument(ctx, "driveFolders/" + date);
    const winner = fromFields(reread.fields);
    if (reread.exists && typeof winner.folderId === "string" && winner.folderId) {
      try { await fetch(DRIVE_FILES_URL + "/" + encodeURIComponent(result.id), { method: "DELETE", headers: { Authorization: "Bearer " + accessToken } }); } catch {}
      return winner.folderId;
    }
    throw error;
  }
}
function extension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot).toLowerCase();
}
function validFileName(name: string): boolean {
  return name.length >= 1 && name.length <= 200 && !/[\u0000-\u001f\u007f/\\]/.test(name);
}
async function createUpload(request: Request, env: Env, url: URL): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const origin = await checkMutation(request, url, a.sessionHash, env); if (origin) return origin;
  let body: { fileName?: unknown; size?: unknown; date?: unknown };
  try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_FILE_NAME" }, 400); }
  const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
  if (!validFileName(fileName)) return json({ error: "INVALID_FILE_NAME" }, 400);
  const type = TYPES[extension(fileName)];
  if (!type) return json({ error: "UNSUPPORTED_TYPE" }, 400);
  const size = body.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return json({ error: "INVALID_SIZE" }, 400);
  if (type.kind === "photo" && size > PHOTO_MAX_BYTES) return json({ error: "PHOTO_TOO_LARGE" }, 400);
  const date = typeof body.date === "string" ? body.date : "";
  if (!validDate(date)) return json({ error: "INVALID_DATE" }, 400);
  const tok = await token(env, a.ctx); if (tok instanceof Response) return tok;
  const folderId = await ensureDateFolder(a.ctx, env, tok, date); if (folderId instanceof Response) return folderId;
  const sessionResponse = await fetch(DRIVE_UPLOAD_URL + "?uploadType=resumable&fields=id,name,size,mimeType", {
    method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": type.mimeType, "X-Upload-Content-Length": String(size) },
    body: JSON.stringify({ name: fileName, parents: [folderId], mimeType: type.mimeType }) });
  const quota = await driveFailure(sessionResponse); if (quota) return quota;
  const uri = sessionResponse.headers.get("Location");
  if (!sessionResponse.ok || !uri) return json({ error: "DRIVE_SESSION_FAILED" }, 502);
  const now = new Date();
  const uploadId = randomId();
  await commit(a.ctx, [create("driveUploadSessions/" + uploadId, a.ctx, {
    ownerSub: a.userSub, driveSessionUriEncrypted: await encrypt(env, uri, SESSION_URI_AAD), fileName, mimeType: type.mimeType,
    kind: type.kind, totalBytes: size, uploadedBytes: 0, date, folderId, status: "active",
    createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + UPLOAD_SESSION_DAYS * 86400000),
  })]);
  return json({ uploadId, chunkSize: CHUNK_SIZE, uploadedBytes: 0, totalBytes: size, kind: type.kind }, 201);
}
async function loadUpload(ctx: FirestoreContext, uploadId: string, userSub: string): Promise<{ doc: UploadDoc; exists: boolean } | Response> {
  const snap = await getDocument(ctx, "driveUploadSessions/" + uploadId);
  const data = fromFields(snap.fields) as UploadDoc;
  if (!snap.exists || data.ownerSub !== userSub) return json({ error: "NOT_FOUND" }, 404);
  return { doc: data, exists: true };
}
function uploadResponse(data: UploadDoc, status = 200): Response {
  const out: Record<string, unknown> = { status: data.status, uploadedBytes: data.uploadedBytes ?? 0,
    totalBytes: data.totalBytes, fileName: data.fileName, kind: data.kind };
  if (data.status === "completed" && data.driveFileId) out.fileId = data.driveFileId;
  return json(out, status);
}
async function mark(ctx: FirestoreContext, uploadId: string, fields: Meta, mask: string[]): Promise<void> {
  await commit(ctx, [update("driveUploadSessions/" + uploadId, ctx, fields, mask)]);
}
async function expired(ctx: FirestoreContext, uploadId: string, data: UploadDoc): Promise<Response> {
  await mark(ctx, uploadId, { status: "expired", updatedAt: new Date() }, ["status", "updatedAt"]);
  return json({ error: "UPLOAD_NOT_ACTIVE", status: "expired" }, 410);
}
function checkActive(uploadId: string, data: UploadDoc, ctx: FirestoreContext): Response | null {
  if (data.status === "completed") return json({ error: "ALREADY_COMPLETED", fileId: data.driveFileId }, 409);
  if (["cancelled", "expired", "failed"].includes(String(data.status))) return json({ error: "UPLOAD_NOT_ACTIVE", status: data.status }, 410);
  if (data.status !== "active") return json({ error: "UPLOAD_NOT_ACTIVE", status: data.status }, 410);
  if (typeof data.expiresAt !== "string" || Date.parse(data.expiresAt) <= Date.now()) {
    // Expiration is marked by the endpoint before returning.
    return json({ error: "EXPIRED_PENDING", status: "expired" }, 410);
  }
  return null;
}
async function getUri(env: Env, data: UploadDoc): Promise<string> {
  if (typeof data.driveSessionUriEncrypted !== "string") throw new Error("SESSION_URI_INVALID");
  return decrypt(env, data.driveSessionUriEncrypted, SESSION_URI_AAD);
}
function rangeBytes(response: Response): number {
  const range = response.headers.get("Range");
  const match = range?.match(/^bytes=0-(\d+)$/);
  return match ? Number(match[1]) + 1 : 0;
}
async function finish(ctx: FirestoreContext, uploadId: string, data: UploadDoc, result: { id?: string; name?: string; size?: string | number; mimeType?: string }, userSub: string): Promise<Response> {
  if (!result.id || !result.name) return json({ error: "DRIVE_UPLOAD_FAILED", retryable: true }, 502);
  const now = new Date();
  const size = typeof result.size === "number" ? result.size : Number(result.size ?? data.totalBytes);
  await commit(ctx, [
    update("driveUploadSessions/" + uploadId, ctx, { status: "completed", uploadedBytes: data.totalBytes ?? 0,
      driveFileId: result.id, completedAt: now, updatedAt: now }, ["status", "uploadedBytes", "driveFileId", "completedAt", "updatedAt"]),
    create("photoUploads/" + uploadId, ctx, { driveFileId: result.id, fileName: result.name,
      mimeType: data.mimeType ?? "", kind: data.kind ?? "photo", sizeBytes: size, date: data.date ?? "",
      folderId: data.folderId ?? "", uploadedBy: userSub, uploadedAt: now, status: "completed" }),
  ]);
  return json({ status: "completed", fileId: result.id, name: result.name });
}
async function putChunk(request: Request, env: Env, url: URL, uploadId: string): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const origin = await checkMutation(request, url, a.sessionHash, env); if (origin) return origin;
  if (!/^[A-Za-z0-9]{20}$/.test(uploadId)) return json({ error: "NOT_FOUND" }, 404);
  const loaded = await loadUpload(a.ctx, uploadId, a.userSub); if (loaded instanceof Response) return loaded;
  const data = loaded.doc;
  if (data.status === "completed") return json({ error: "ALREADY_COMPLETED", fileId: data.driveFileId }, 409);
  if (["cancelled", "expired", "failed"].includes(String(data.status))) return json({ error: "UPLOAD_NOT_ACTIVE", status: data.status }, 410);
  if (typeof data.expiresAt !== "string" || Date.parse(data.expiresAt) <= Date.now()) return await expired(a.ctx, uploadId, data);
  const offset = Number(url.searchParams.get("offset"));
  if (!Number.isInteger(offset) || offset !== data.uploadedBytes) return json({ error: "OFFSET_MISMATCH", uploadedBytes: data.uploadedBytes ?? 0 }, 409);
  const bytes = await request.arrayBuffer(), len = bytes.byteLength, total = data.totalBytes ?? 0;
  if (len <= 0 || len > CHUNK_SIZE || offset + len > total || (offset + len < total && len % 262144 !== 0)) return json({ error: "INVALID_CHUNK" }, 400);
  if (offset === 0 && !signatureOk(new Uint8Array(bytes), data.mimeType ?? "")) {
    await mark(a.ctx, uploadId, { status: "failed", updatedAt: new Date() }, ["status", "updatedAt"]);
    return json({ error: "FILE_SIGNATURE_MISMATCH" }, 400);
  }
  let uri: string;
  try { uri = await getUri(env, data); } catch { return json({ error: "DRIVE_UPLOAD_FAILED", retryable: false }, 502); }
  const response = await fetch(uri, { method: "PUT", headers: { "Content-Length": String(len),
    "Content-Range": "bytes " + offset + "-" + (offset + len - 1) + "/" + total }, body: bytes });
  const quota = await driveFailure(response); if (quota) return quota;
  if (response.status === 308) {
    const uploadedBytes = rangeBytes(response);
    await mark(a.ctx, uploadId, { uploadedBytes, updatedAt: new Date() }, ["uploadedBytes", "updatedAt"]);
    return json({ status: "active", uploadedBytes, totalBytes: total });
  }
  if (response.status === 200 || response.status === 201) {
    const result = await response.json() as { id?: string; name?: string; size?: string | number; mimeType?: string };
    return finish(a.ctx, uploadId, data, result, a.userSub);
  }
  if (response.status === 404 || response.status === 410) return await expired(a.ctx, uploadId, data);
  return json({ error: "DRIVE_UPLOAD_FAILED", retryable: true }, 502);
}
function signatureOk(bytes: Uint8Array, mime: string): boolean {
  const eq = (arr: number[]) => arr.every((v, i) => bytes[i] === v);
  const brand = decoder.decode(bytes.slice(8, 12));
  const heif = ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(brand);
  if (mime === "image/jpeg") return eq([0xff, 0xd8, 0xff]);
  if (mime === "image/png") return eq([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === "image/heic" || mime === "image/heif") return decoder.decode(bytes.slice(4, 8)) === "ftyp" && heif;
  if (mime === "video/mp4" || mime === "video/quicktime") {
    const box = decoder.decode(bytes.slice(4, 8));
    return (box === "ftyp" && !heif) || ["moov", "mdat", "wide", "free", "skip"].includes(box);
  }
  return false;
}
async function queryUpload(request: Request, env: Env, uploadId: string): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  if (!/^[A-Za-z0-9]{20}$/.test(uploadId)) return json({ error: "NOT_FOUND" }, 404);
  const loaded = await loadUpload(a.ctx, uploadId, a.userSub); if (loaded instanceof Response) return loaded;
  const data = loaded.doc;
  if (data.status !== "active") return uploadResponse(data);
  if (typeof data.expiresAt !== "string" || Date.parse(data.expiresAt) <= Date.now()) return await expired(a.ctx, uploadId, data);
  let uri: string;
  try { uri = await getUri(env, data); } catch { return json({ error: "DRIVE_STATUS_FAILED" }, 502); }
  const response = await fetch(uri, { method: "PUT", headers: { "Content-Length": "0",
    "Content-Range": "bytes */" + (data.totalBytes ?? 0) } });
  const quota = await driveFailure(response); if (quota) return quota;
  if (response.status === 308) {
    const uploadedBytes = rangeBytes(response);
    await mark(a.ctx, uploadId, { uploadedBytes, updatedAt: new Date() }, ["uploadedBytes", "updatedAt"]);
    return json({ status: "active", uploadedBytes, totalBytes: data.totalBytes, fileName: data.fileName, kind: data.kind });
  }
  if (response.status === 200 || response.status === 201) {
    const result = await response.json() as { id?: string; name?: string; size?: string | number; mimeType?: string };
    return finish(a.ctx, uploadId, data, result, a.userSub);
  }
  if (response.status === 404 || response.status === 410) return await expired(a.ctx, uploadId, data);
  return json({ error: "DRIVE_STATUS_FAILED" }, 502);
}
async function cancelUpload(request: Request, env: Env, url: URL, uploadId: string): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const origin = await checkMutation(request, url, a.sessionHash, env); if (origin) return origin;
  if (!/^[A-Za-z0-9]{20}$/.test(uploadId)) return json({ error: "NOT_FOUND" }, 404);
  const loaded = await loadUpload(a.ctx, uploadId, a.userSub); if (loaded instanceof Response) return loaded;
  const data = loaded.doc;
  if (data.status === "completed") return json({ error: "ALREADY_COMPLETED", fileId: data.driveFileId }, 409);
  try { const uri = await getUri(env, data); await fetch(uri, { method: "DELETE" }); } catch {}
  await mark(a.ctx, uploadId, { status: "cancelled", updatedAt: new Date() }, ["status", "updatedAt"]);
  return json({ status: "cancelled" });
}
export async function handlePhotoRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/photos/uploads" && !url.pathname.startsWith("/api/photos/uploads/")) return null;
  try {
    if (url.pathname === "/api/photos/uploads") {
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      return await createUpload(request, env, url);
    }
    const match = url.pathname.match(/^\/api\/photos\/uploads\/([^/]+)$/);
    if (!match) return json({ error: "NOT_FOUND" }, 404);
    const uploadId = match[1];
    if (request.method === "PUT") return await putChunk(request, env, url, uploadId);
    if (request.method === "GET") return await queryUpload(request, env, uploadId);
    if (request.method === "DELETE") return await cancelUpload(request, env, url, uploadId);
    return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  } catch { return json({ error: "PHOTO_INTERNAL_ERROR" }, 500); }
}