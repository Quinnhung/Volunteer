import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DriveFolderError, decrypt, encrypt, ensureSubfolder, getDriveAccessToken, DRIVE_FILES_URL, DRIVE_UPLOAD_URL, INTEGRATION_PATH } from "./drive";
import { verifyCsrf } from "./session";
import type { Caller } from "./access";
import { getCaller, uploaderCode } from "./access";

// R14 (2026-12-04): approved volunteers and all admins can upload photos / videos. Files are still written with the
// super admin's Drive connection (one Drive, date folders), so each file name gets the uploader's short code at the end
// (volunteer number if an admin set one, otherwise the last 4 characters of the LINE ID), e.g. IMG_1234_V012.jpg,
// and the Drive description records the uploader's name. Uploaders see their own list; admins see everyone's.
// R29 (2026-12-08, D-070): the page makes the date folder first (POST /api/photos/folders) and then uploads up to three
// files at once; the lists come grouped by activity date (count and size per date, the date folder for admins); a
// wrong upload can be deleted (DELETE /api/photos/files/{id}): by the uploader within 24 hours of uploading, by an
// admin at any time. The Drive file goes to the Drive trash (the super admin can restore it there for 30 days), the
// upload record is deleted and the deletion is written to the audit log with the file name.

export const CHUNK_SIZE = 8388608;
export const PHOTO_MAX_BYTES = 31457280;
export const SESSION_URI_AAD = "vfs:drive-session-uri:v1";
export const UPLOAD_SESSION_DAYS = 6;
/** R29: how long uploaders may delete their own files */
export const OWN_DELETE_HOURS = 24;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
type Meta = Record<string, string | number | boolean | Date | null>;
type UploadDoc = Meta & { ownerSub?: string; driveSessionUriEncrypted?: string; fileName?: string; originalFileName?: string; uploaderCode?: string; uploaderName?: string; mimeType?: string; kind?: string; totalBytes?: number; uploadedBytes?: number; date?: string; folderId?: string; status?: string; expiresAt?: string; driveFileId?: string };
const TYPES: Record<string, { kind: "photo" | "video"; mimeType: string }> = {
  ".jpg": { kind: "photo", mimeType: "image/jpeg" }, ".jpeg": { kind: "photo", mimeType: "image/jpeg" },
  // R25: some Android gallery apps name JPEG files .jfif; the first chunk is still checked for the JPEG header
  ".jfif": { kind: "photo", mimeType: "image/jpeg" },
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
type Auth = { ctx: FirestoreContext; userSub: string; sessionHash: string; caller: Caller };
/** Approved volunteers and active admins may upload. */
async function auth(request: Request, env: Env): Promise<Auth | Response> {
  const ctx = await getFirestoreContext(env);
  const caller = await getCaller(request, env, ctx);
  if (!caller) return json({ error: "LOGIN_REQUIRED" }, 401);
  if (!caller.adminRole && caller.volunteerStatus !== "active") return json({ error: "FORBIDDEN" }, 403);
  return { ctx, userSub: caller.userSub, sessionHash: caller.sessionHash, caller };
}
function isAuth(value: Auth | Response): value is Response {
  return value instanceof Response;
}
/** "IMG_1234.JPG" + "V012" -> "IMG_1234_V012.JPG" (kept within 200 characters). */
export function taggedFileName(fileName: string, code: string): string {
  const dot = fileName.lastIndexOf(".");
  const ext = dot < 0 ? "" : fileName.slice(dot);
  const base = dot < 0 ? fileName : fileName.slice(0, dot);
  const suffix = "_" + code;
  const room = 200 - Array.from(ext).length - Array.from(suffix).length;
  return Array.from(base).slice(0, Math.max(1, room)).join("") + suffix + ext;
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
// R24: date folders are made in the "照片" subfolder of the main folder. A date folder recorded under another
// parent (made before R24 in the main folder, or in a 照片 folder that was deleted) is not reused: new uploads
// for that date get a new folder in the current 照片 folder, and the record points to it from then on.
async function ensureDateFolder(ctx: FirestoreContext, env: Env, accessToken: string, date: string): Promise<string | Response> {
  const [existing, main] = await Promise.all([getDocument(ctx, "driveFolders/" + date), getDocument(ctx, INTEGRATION_PATH)]);
  const vals = fromFields(existing.fields);
  const mainFields = fromFields(main.fields);
  if (typeof mainFields.folderId !== "string" || !mainFields.folderId || mainFields.status !== "connected") return json({ error: "DRIVE_NOT_CONNECTED" }, 409);
  const photosId = typeof mainFields.photosFolderId === "string" ? mainFields.photosFolderId : "";
  if (existing.exists && typeof vals.folderId === "string" && vals.folderId && photosId && vals.parentFolderId === photosId) return vals.folderId;
  let parentFolderId: string;
  try { parentFolderId = await ensureSubfolder(ctx, accessToken, "photos", mainFields); }
  catch (error) {
    if (error instanceof DriveFolderError) return json({ error: error.code === "DRIVE_REQUEST_FAILED" ? "DRIVE_FOLDER_FAILED" : error.code }, error.status);
    throw error;
  }
  if (existing.exists && typeof vals.folderId === "string" && vals.folderId && vals.parentFolderId === parentFolderId) return vals.folderId;
  const response = await fetch(DRIVE_FILES_URL + "?fields=id", { method: "POST",
    headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ name: date, mimeType: "application/vnd.google-apps.folder", parents: [parentFolderId] }) });
  const quota = await driveFailure(response); if (quota) return quota;
  if (!response.ok) return json({ error: "DRIVE_FOLDER_FAILED" }, 502);
  const result = await response.json() as { id?: string };
  if (!result.id) return json({ error: "DRIVE_FOLDER_FAILED" }, 502);
  const fields = { folderId: result.id, parentFolderId, createdAt: new Date() };
  const write = existing.exists && existing.updateTime
    ? { update: { name: docName(ctx, "driveFolders/" + date), fields: toFields(fields) }, currentDocument: { updateTime: existing.updateTime } }
    : create("driveFolders/" + date, ctx, fields);
  try {
    await commit(ctx, [write]);
    return result.id;
  } catch (error) {
    if (!(error instanceof FirestoreError) || !["ALREADY_EXISTS", "FAILED_PRECONDITION"].includes(error.grpcStatus)) throw error;
    const reread = await getDocument(ctx, "driveFolders/" + date);
    const winner = fromFields(reread.fields);
    if (reread.exists && typeof winner.folderId === "string" && winner.folderId && winner.parentFolderId === parentFolderId) {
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
  const code = uploaderCode(a.caller);
  const uploaderName = a.caller.realName || a.caller.displayName;
  const driveName = taggedFileName(fileName, code);
  const sessionResponse = await fetch(DRIVE_UPLOAD_URL + "?uploadType=resumable&fields=id,name,size,mimeType", {
    method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": type.mimeType, "X-Upload-Content-Length": String(size) },
    body: JSON.stringify({ name: driveName, parents: [folderId], mimeType: type.mimeType,
      description: "上傳者：" + (uploaderName || "（未提供姓名）") + "（" + code + "）；原始檔名：" + fileName }) });
  const quota = await driveFailure(sessionResponse); if (quota) return quota;
  const uri = sessionResponse.headers.get("Location");
  if (!sessionResponse.ok || !uri) return json({ error: "DRIVE_SESSION_FAILED" }, 502);
  const now = new Date();
  const uploadId = randomId();
  await commit(a.ctx, [create("driveUploadSessions/" + uploadId, a.ctx, {
    ownerSub: a.userSub, driveSessionUriEncrypted: await encrypt(env, uri, SESSION_URI_AAD), fileName: driveName,
    originalFileName: fileName, uploaderCode: code, uploaderName, mimeType: type.mimeType,
    kind: type.kind, totalBytes: size, uploadedBytes: 0, date, folderId, status: "active",
    createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + UPLOAD_SESSION_DAYS * 86400000),
  })]);
  return json({ uploadId, chunkSize: CHUNK_SIZE, uploadedBytes: 0, totalBytes: size, kind: type.kind, fileName: driveName }, 201);
}
/** R29: makes sure the date folder exists before the page starts several uploads at the same time. */
async function prepareFolder(request: Request, env: Env, url: URL): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const origin = await checkMutation(request, url, a.sessionHash, env); if (origin) return origin;
  let body: { date?: unknown };
  try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_DATE" }, 400); }
  const date = typeof body.date === "string" ? body.date : "";
  if (!validDate(date)) return json({ error: "INVALID_DATE" }, 400);
  const tok = await token(env, a.ctx); if (tok instanceof Response) return tok;
  const folderId = await ensureDateFolder(a.ctx, env, tok, date); if (folderId instanceof Response) return folderId;
  return json({ ok: true, date });
}

/** R29: who may delete an upload, and until when (null = any time). */
export function deleteRule(item: { uploadedBy?: unknown; uploadedAt?: unknown }, caller: Pick<Caller, "userSub" | "adminRole">, nowMs: number): { allowed: boolean; until: string | null } {
  if (caller.adminRole) return { allowed: true, until: null };
  if (item.uploadedBy !== caller.userSub) return { allowed: false, until: null };
  const at = typeof item.uploadedAt === "string" ? Date.parse(item.uploadedAt) : NaN;
  if (!Number.isFinite(at)) return { allowed: false, until: null };
  const until = at + OWN_DELETE_HOURS * 3600_000;
  return { allowed: nowMs < until, until: new Date(until).toISOString() };
}

/** R29: deletes a wrong upload — Drive file to the trash, record removed, audit log. A file already gone from Drive
 * (deleted by hand) only has its record removed. */
async function deleteFile(request: Request, env: Env, url: URL, id: string): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const origin = await checkMutation(request, url, a.sessionHash, env); if (origin) return origin;
  if (!/^[A-Za-z0-9]{20}$/.test(id)) return json({ error: "NOT_FOUND" }, 404);
  const path = "photoUploads/" + id;
  const snap = await getDocument(a.ctx, path);
  const item = fromFields(snap.fields);
  // someone else's upload is "not found" for a volunteer, so nobody can probe for IDs
  if (!snap.exists || (!a.caller.adminRole && item.uploadedBy !== a.userSub)) return json({ error: "NOT_FOUND" }, 404);
  const rule = deleteRule(item, a.caller, Date.now());
  if (!rule.allowed) return json({ error: "DELETE_WINDOW_PASSED", hours: OWN_DELETE_HOURS }, 403);
  const fileId = typeof item.driveFileId === "string" ? item.driveFileId : "";
  let driveTrashed = false;
  if (fileId) {
    const tok = await token(env, a.ctx); if (tok instanceof Response) return tok;
    const response = await fetch(DRIVE_FILES_URL + "/" + encodeURIComponent(fileId) + "?fields=id,trashed", {
      method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify({ trashed: true }) });
    if (response.ok) driveTrashed = true;
    else if (response.status !== 404) return json({ error: "DRIVE_DELETE_FAILED" }, 502);
  }
  const now = new Date();
  const fileName = typeof item.fileName === "string" ? item.fileName : "";
  try {
    await commit(a.ctx, [
      { delete: docName(a.ctx, path), currentDocument: { exists: true } },
      { update: { name: docName(a.ctx, "auditLogs/" + randomId()), fields: toFields({ action: "photo_delete", actorSub: a.userSub, target: path,
          targetName: fileName + (typeof item.date === "string" && item.date ? "（活動日期 " + item.date + "）" : ""), createdAt: now }) },
        currentDocument: { exists: false } },
    ]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.status === 404 || error.grpcStatus === "NOT_FOUND")) return json({ ok: true, deleted: false });
    throw error;
  }
  return json({ ok: true, deleted: true, driveTrashed });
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
      folderId: data.folderId ?? "", uploadedBy: userSub, uploadedAt: now, status: "completed",
      originalFileName: data.originalFileName ?? result.name, uploaderCode: data.uploaderCode ?? "", uploaderName: data.uploaderName ?? "" }),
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
function uploadItem(id: string, v: Meta, admin: boolean, caller?: Pick<Caller, "userSub" | "adminRole">, nowMs = Date.now()) {
  const item: Record<string, unknown> = {
    id, fileName: v.fileName ?? "", originalFileName: v.originalFileName ?? v.fileName ?? "", kind: v.kind ?? "photo",
    sizeBytes: typeof v.sizeBytes === "number" ? v.sizeBytes : 0, date: v.date ?? "", uploadedAt: v.uploadedAt ?? null,
  };
  // R29: whether the person looking may delete it (own uploads within 24 hours; admins always)
  if (caller) {
    const rule = deleteRule({ uploadedBy: v.uploadedBy ?? (admin ? undefined : caller.userSub), uploadedAt: v.uploadedAt }, caller, nowMs);
    item.canDelete = rule.allowed;
    item.deleteUntil = rule.allowed ? rule.until : null;
  }
  if (admin) item.folderId = typeof v.folderId === "string" ? v.folderId : "";
  if (admin) {
    item.uploaderName = v.uploaderName ?? "";
    item.uploaderCode = v.uploaderCode ?? "";
    item.fileUrl = typeof v.driveFileId === "string" && v.driveFileId ? "https://drive.google.com/file/d/" + encodeURIComponent(v.driveFileId) + "/view" : null;
  }
  return item;
}
function byNewest(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return (Date.parse(String(b.uploadedAt ?? "")) || 0) - (Date.parse(String(a.uploadedAt ?? "")) || 0);
}
/** R29: newest activity date first, then newest upload, so pages follow the date groups */
function byDateThenNewest(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const da = String(a.date ?? ""), db = String(b.date ?? "");
  return da === db ? byNewest(a, b) : da < db ? 1 : -1;
}

// R15 (2026-12-04): filters and search for upload lists. The list is filtered here (not in the browser) so a search
// covers every upload, not only the first page. Only single-field queries are used, so no composite index is needed.
export const LIST_PAGE = 30;
const LIST_MAX = 500;
const MINE_SCAN = 2000;
const ALL_SCAN = 5000;
const LIST_FIELDS = ["fileName", "originalFileName", "kind", "sizeBytes", "date", "uploadedAt"];
export type ListQuery = { date: string; kind: "" | "photo" | "video"; q: string; uploader: string; limit: number };

/** date = YYYY-MM-DD (one day) or YYYY-MM (whole month); kind = photo|video; q = search text; uploader = file-name code. */
export function parseListQuery(raw: string): ListQuery {
  const params = new URL(raw).searchParams;
  const date = params.get("date") ?? "";
  const kind = params.get("kind") ?? "";
  const uploader = (params.get("uploader") ?? "").toUpperCase();
  const limit = Number(params.get("limit") ?? "");
  return {
    date: /^\d{4}-\d{2}(-\d{2})?$/.test(date) ? date : "",
    kind: kind === "photo" || kind === "video" ? kind : "",
    q: Array.from((params.get("q") ?? "").trim().toLowerCase()).slice(0, 50).join(""),
    uploader: /^[A-Z0-9-]{1,12}$/.test(uploader) ? uploader : "",
    limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, LIST_MAX) : LIST_PAGE,
  };
}

/** Filter, count and page a list of uploads; date and uploader choices are counted over the whole list. */
export function filterUploads(rows: Array<Record<string, unknown>>, query: ListQuery, admin: boolean) {
  const text = (row: Record<string, unknown>) => [row.fileName, row.originalFileName, ...(admin ? [row.uploaderName, row.uploaderCode] : [])]
    .map((value) => String(value ?? "").toLowerCase()).join("\n");
  const matched = rows.filter((row) => {
    const date = String(row.date ?? "");
    if (query.date && !(query.date.length === 7 ? date.startsWith(query.date + "-") : date === query.date)) return false;
    if (query.kind && row.kind !== query.kind) return false;
    if (admin && query.uploader && String(row.uploaderCode ?? "").toUpperCase() !== query.uploader) return false;
    return !query.q || text(row).includes(query.q);
  }).sort(byDateThenNewest);
  // R29: count and size of the matching files per activity date (all pages), and the date folder for admins
  const groups = new Map<string, { date: string; count: number; bytes: number; folderUrl?: string | null }>();
  for (const row of matched) {
    const date = String(row.date ?? "");
    const group = groups.get(date) ?? { date, count: 0, bytes: 0, ...(admin ? { folderUrl: null } : {}) };
    group.count += 1;
    group.bytes += typeof row.sizeBytes === "number" ? row.sizeBytes : 0;
    if (admin && !group.folderUrl && typeof row.folderId === "string" && row.folderId) group.folderUrl = "https://drive.google.com/drive/folders/" + encodeURIComponent(row.folderId);
    groups.set(date, group);
  }
  const dateCounts = new Map<string, number>();
  for (const row of rows) {
    const date = String(row.date ?? "");
    if (date) dateCounts.set(date, (dateCounts.get(date) ?? 0) + 1);
  }
  const result: Record<string, unknown> = {
    items: matched.slice(0, query.limit).map((row) => { const { folderId: _f, ...rest } = row; void _f; return rest; }),
    groups: [...groups.values()],
    total: matched.length,
    all: rows.length,
    dates: [...dateCounts].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([date, count]) => ({ date, count })),
  };
  if (admin) {
    const people = new Map<string, { code: string; name: string; count: number; latest: number }>();
    for (const row of rows) {
      const code = String(row.uploaderCode ?? "").toUpperCase();
      if (!code) continue;
      const at = Date.parse(String(row.uploadedAt ?? "")) || 0;
      const entry = people.get(code) ?? { code, name: "", count: 0, latest: -1 };
      entry.count += 1;
      if (at >= entry.latest) { entry.latest = at; entry.name = String(row.uploaderName ?? ""); }
      people.set(code, entry);
    }
    result.uploaders = [...people.values()]
      .sort((a, b) => a.name.localeCompare(b.name, "zh-Hant") || a.code.localeCompare(b.code))
      .map(({ code, name, count }) => ({ code, name, count }));
  }
  return result;
}

/** The caller's own completed uploads (filtered and paged), plus their file-name code and whether Drive is ready. */
async function listMine(request: Request, env: Env): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const [docs, integration] = await Promise.all([
    runQuery(a.ctx, "photoUploads", { filters: [{ field: "uploadedBy", op: "EQUAL", value: a.userSub }], limit: MINE_SCAN, select: LIST_FIELDS }),
    getDocument(a.ctx, INTEGRATION_PATH),
  ]);
  const drive = fromFields(integration.fields);
  const nowMs = Date.now();
  const rows = docs.map((doc) => uploadItem(doc.id, fromFields(doc.fields), false, a.caller, nowMs));
  return json({
    ...filterUploads(rows, parseListQuery(request.url), false),
    uploaderCode: uploaderCode(a.caller), photoMaxBytes: PHOTO_MAX_BYTES,
    driveConnected: integration.exists && drive.status === "connected" && typeof drive.folderId === "string" && drive.folderId !== "",
  });
}
/** Everyone's uploads for admins (filtered and paged), with uploader name and code. */
async function listAll(request: Request, env: Env): Promise<Response> {
  const ctx = await getFirestoreContext(env);
  const caller = await getCaller(request, env, ctx);
  if (!caller) return json({ error: "LOGIN_REQUIRED" }, 401);
  if (!caller.adminRole) return json({ error: "FORBIDDEN" }, 403);
  const docs = await runQuery(ctx, "photoUploads", { limit: ALL_SCAN, select: [...LIST_FIELDS, "uploaderName", "uploaderCode", "driveFileId", "folderId", "uploadedBy"] });
  const nowMs = Date.now();
  const rows = docs.map((doc) => uploadItem(doc.id, fromFields(doc.fields), true, caller, nowMs));
  return json(filterUploads(rows, parseListQuery(request.url), true));
}
export async function handlePhotoRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/photos/mine" || url.pathname === "/api/admin/photos") {
    if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    try { return url.pathname === "/api/photos/mine" ? await listMine(request, env) : await listAll(request, env); }
    catch { return json({ error: "PHOTO_INTERNAL_ERROR" }, 500); }
  }
  // R29: date folder first, and deleting a wrong upload
  if (url.pathname === "/api/photos/folders") {
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    try { return await prepareFolder(request, env, url); } catch { return json({ error: "PHOTO_INTERNAL_ERROR" }, 500); }
  }
  const fileMatch = url.pathname.match(/^\/api\/photos\/files\/([^/]+)$/);
  if (fileMatch) {
    if (request.method !== "DELETE") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    try { return await deleteFile(request, env, url, fileMatch[1]); } catch { return json({ error: "PHOTO_INTERNAL_ERROR" }, 500); }
  }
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