import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DriveFolderError, decrypt, encrypt, ensureSubfolder, getDriveAccessToken, DRIVE_FILES_URL, DRIVE_UPLOAD_URL, INTEGRATION_PATH } from "./drive";
import { verifyCsrf } from "./session";
import type { Caller } from "./access";
import { getCaller, uploaderCode } from "./access";
import { JSON_BODY_LIMIT, readLimitedText } from "./body";

// R14 (2026-12-04): approved volunteers and all admins can upload photos / videos. Files are still written with the
// super admin's Drive connection (one Drive, date folders), so each file name gets the uploader's short code at the end
// (volunteer number if an admin set one, otherwise the last 4 characters of the LINE ID), e.g. IMG_1234_V012.jpg,
// and the Drive description records the uploader's name. Uploaders see their own list; admins see everyone's.
// R29 (2026-12-08, D-070): the page makes the date folder first (POST /api/photos/folders) and then uploads up to three
// files at once; the lists come grouped by activity date (count and size per date, the date folder for admins); a
// wrong upload can be deleted (DELETE /api/photos/files/{id}): by the uploader within 24 hours of uploading, by an
// admin at any time. The Drive file goes to the Drive trash (the super admin can restore it there for 30 days), the
// upload record is deleted and the deletion is written to the audit log with the file name.
// R35 (2026-12, D-076): reading the lists used to read every upload record each time (and after every finished file),
// which would use up the free Firestore reads once photos add up. Now each finished upload also adds to three small
// summaries in the same commit — per activity date (photoDays), per uploader and date (photoUserDays) and per uploader
// (photoUsers) — and a delete takes it off again. The lists read only these summaries; the files of one date are read
// when that date is opened. Summaries for uploads made before R35 (or after photoStats/summary is deleted, e.g. when
// clearing the beta data) are rebuilt from photoUploads the next time a list is opened.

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
  try { body = JSON.parse((await readLimitedText(request, JSON_BODY_LIMIT)) ?? "") as typeof body; } catch { return json({ error: "INVALID_FILE_NAME" }, 400); }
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
  try { body = JSON.parse((await readLimitedText(request, JSON_BODY_LIMIT)) ?? "") as typeof body; } catch { return json({ error: "INVALID_DATE" }, 400); }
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
      // R35: taken off the summaries in the same commit
      ...summaryWrites(a.ctx, { date: typeof item.date === "string" ? item.date : "", sub: typeof item.uploadedBy === "string" ? item.uploadedBy : "",
        sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : 0, kind: typeof item.kind === "string" ? item.kind : "photo" }, -1, now),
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
  // R35: the summaries change in the same commit, so they never count a file whose record was not written (or twice)
  await commit(ctx, [
    update("driveUploadSessions/" + uploadId, ctx, { status: "completed", uploadedBytes: data.totalBytes ?? 0,
      driveFileId: result.id, completedAt: now, updatedAt: now }, ["status", "uploadedBytes", "driveFileId", "completedAt", "updatedAt"]),
    create("photoUploads/" + uploadId, ctx, { driveFileId: result.id, fileName: result.name,
      mimeType: data.mimeType ?? "", kind: data.kind ?? "photo", sizeBytes: size, date: data.date ?? "",
      folderId: data.folderId ?? "", uploadedBy: userSub, uploadedAt: now, status: "completed",
      originalFileName: data.originalFileName ?? result.name, uploaderCode: data.uploaderCode ?? "", uploaderName: data.uploaderName ?? "" }),
    ...summaryWrites(ctx, { date: data.date ?? "", sub: userSub, sizeBytes: Number.isFinite(size) ? size : 0, kind: data.kind ?? "photo",
      folderId: data.folderId ?? "", uploaderName: data.uploaderName ?? "", uploaderCode: data.uploaderCode ?? "" }, 1, now),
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

// ---------------------------------------------------------------- R35: summaries (D-076)
export const DAYS = "photoDays";
export const USER_DAYS = "photoUserDays";
export const USERS = "photoUsers";
export const STATE_PATH = "photoStats/summary";
export const SUMMARY_VERSION = 1;
/** files of one date read at a time; date summaries read for a list */
export const DAY_SCAN = 1000;
const SUMMARY_SCAN = 3000;
/** a rebuild reads at most this many upload records (enough for a year of a small team) */
export const REBUILD_SCAN = 5000;
const COMMIT_MAX = 450;
const LIST_FIELDS = ["fileName", "originalFileName", "kind", "sizeBytes", "date", "uploadedAt", "uploadedBy"];
const DAY_ID = /^\d{4}-\d{2}-\d{2}$/;
const SUB_ID = /^[A-Za-z0-9_-]{1,100}$/;
export const userDayId = (sub: string, date: string) => sub + "_" + date;
const folderUrl = (folderId: unknown) => typeof folderId === "string" && folderId ? "https://drive.google.com/drive/folders/" + encodeURIComponent(folderId) : null;

type SummaryItem = { date: string; sub: string; sizeBytes: number; kind: string; folderId?: string; uploaderName?: string; uploaderCode?: string };
/** R35: adds one file to (sign 1) or takes it off (sign -1) the three summaries, as commit writes (increments, no read needed). */
export function summaryWrites(ctx: FirestoreContext, item: SummaryItem, sign: 1 | -1, now: Date): Array<Record<string, unknown>> {
  if (!DAY_ID.test(item.date) || !SUB_ID.test(item.sub)) return [];
  const counts = (fields: Meta) => {
    const mask = Object.keys(fields);
    return {
      update: { fields: toFields(fields) }, updateMask: { fieldPaths: mask },
      updateTransforms: [
        { fieldPath: "count", increment: { integerValue: String(sign) } },
        { fieldPath: "bytes", increment: { integerValue: String(sign * Math.max(0, Math.round(item.sizeBytes))) } },
        { fieldPath: "videos", increment: { integerValue: String(item.kind === "video" ? sign : 0) } },
      ],
    };
  };
  const adding = sign === 1;
  const folder: Meta = adding && item.folderId ? { folderId: item.folderId } : {};
  const person: Meta = adding ? { name: item.uploaderName ?? "", code: item.uploaderCode ?? "" } : {};
  const write = (path: string, fields: Meta) => { const w = counts(fields); return { ...w, update: { name: docName(ctx, path), ...w.update } }; };
  return [
    write(DAYS + "/" + item.date, { date: item.date, updatedAt: now, ...folder }),
    write(USER_DAYS + "/" + userDayId(item.sub, item.date), { sub: item.sub, date: item.date, updatedAt: now, ...folder }),
    write(USERS + "/" + item.sub, { sub: item.sub, updatedAt: now, ...person }),
  ];
}

type Totals = { count: number; bytes: number; videos: number };
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
/** R35: the summaries computed from upload records (used to rebuild them) */
export function computeSummaries(rows: Array<Record<string, unknown>>) {
  const days = new Map<string, Totals & { date: string; folderId: string }>();
  const userDays = new Map<string, Totals & { sub: string; date: string; folderId: string }>();
  const users = new Map<string, Totals & { sub: string; name: string; code: string; latest: number }>();
  for (const row of rows) {
    const date = String(row.date ?? ""), sub = String(row.uploadedBy ?? "");
    if (!DAY_ID.test(date) || !SUB_ID.test(sub)) continue;
    const bytes = Math.max(0, Math.round(num(row.sizeBytes))), video = row.kind === "video" ? 1 : 0;
    const folderId = typeof row.folderId === "string" ? row.folderId : "";
    const at = Date.parse(String(row.uploadedAt ?? "")) || 0;
    const day = days.get(date) ?? { date, folderId: "", count: 0, bytes: 0, videos: 0 };
    day.count += 1; day.bytes += bytes; day.videos += video; if (folderId) day.folderId = folderId;
    days.set(date, day);
    const key = userDayId(sub, date);
    const userDay = userDays.get(key) ?? { sub, date, folderId: "", count: 0, bytes: 0, videos: 0 };
    userDay.count += 1; userDay.bytes += bytes; userDay.videos += video; if (folderId) userDay.folderId = folderId;
    userDays.set(key, userDay);
    const user = users.get(sub) ?? { sub, name: "", code: "", latest: -1, count: 0, bytes: 0, videos: 0 };
    user.count += 1; user.bytes += bytes; user.videos += video;
    if (at >= user.latest) { user.latest = at; user.name = String(row.uploaderName ?? ""); user.code = String(row.uploaderCode ?? ""); }
    users.set(sub, user);
  }
  return { days, userDays, users };
}

/**
 * R35: rebuilds the three summaries from photoUploads: writes every summary in full and deletes summaries that no
 * longer have files. Runs when photoStats/summary is missing (uploads made before R35, or the beta data was cleared).
 * The state document is written last with a precondition, so of two rebuilds running at the same time only one
 * records itself.
 */
export async function rebuildSummaries(ctx: FirestoreContext, state: { exists: boolean; updateTime?: string }): Promise<void> {
  const [uploads, oldDays, oldUserDays, oldUsers] = await Promise.all([
    runQuery(ctx, "photoUploads", { limit: REBUILD_SCAN, select: ["date", "sizeBytes", "kind", "uploadedBy", "folderId", "uploaderName", "uploaderCode", "uploadedAt"] }),
    runQuery(ctx, DAYS, { limit: SUMMARY_SCAN * 3, select: ["date"] }),
    runQuery(ctx, USER_DAYS, { limit: SUMMARY_SCAN * 3, select: ["date"] }),
    runQuery(ctx, USERS, { limit: SUMMARY_SCAN, select: ["sub"] }),
  ]);
  const { days, userDays, users } = computeSummaries(uploads.map((doc) => fromFields(doc.fields)));
  const now = new Date();
  const writes: Array<Record<string, unknown>> = [];
  const put = (path: string, fields: Meta) => writes.push({ update: { name: docName(ctx, path), fields: toFields(fields) } });
  for (const d of days.values()) put(DAYS + "/" + d.date, { date: d.date, count: d.count, bytes: d.bytes, videos: d.videos, updatedAt: now, ...(d.folderId ? { folderId: d.folderId } : {}) });
  for (const [id, d] of userDays) put(USER_DAYS + "/" + id, { sub: d.sub, date: d.date, count: d.count, bytes: d.bytes, videos: d.videos, updatedAt: now, ...(d.folderId ? { folderId: d.folderId } : {}) });
  for (const u of users.values()) put(USERS + "/" + u.sub, { sub: u.sub, name: u.name, code: u.code, count: u.count, bytes: u.bytes, videos: u.videos, updatedAt: now });
  const keep = (collection: string, ids: Set<string>) => (doc: { id: string }) => { if (!ids.has(doc.id)) writes.push({ delete: docName(ctx, collection + "/" + doc.id) }); };
  oldDays.forEach(keep(DAYS, new Set(days.keys())));
  oldUserDays.forEach(keep(USER_DAYS, new Set(userDays.keys())));
  oldUsers.forEach(keep(USERS, new Set(users.keys())));
  const marker = { update: { name: docName(ctx, STATE_PATH), fields: toFields({ version: SUMMARY_VERSION, builtAt: now, files: uploads.length }) },
    currentDocument: state.exists && state.updateTime ? { updateTime: state.updateTime } : { exists: false } };
  for (let i = 0; i < writes.length; i += COMMIT_MAX) await commit(ctx, writes.slice(i, i + COMMIT_MAX));
  try { await commit(ctx, [marker]); }
  catch (error) {
    // another list request rebuilt them at the same time and recorded it first: its result is the same
    if (!(error instanceof FirestoreError) || !["ALREADY_EXISTS", "FAILED_PRECONDITION"].includes(error.grpcStatus)) throw error;
  }
}
async function ensureSummaries(ctx: FirestoreContext, state: { exists: boolean; fields?: Record<string, unknown>; updateTime?: string }): Promise<void> {
  const version = state.exists ? fromFields(state.fields as never).version : 0;
  if (typeof version === "number" && version >= SUMMARY_VERSION) return;
  await rebuildSummaries(ctx, state);
}

type DaySummary = { date: string; count: number; bytes: number; videos: number; folderUrl?: string | null };
/** summaries with files, newest date first */
function daysFrom(docs: Array<{ fields: Record<string, unknown> | undefined }>, admin: boolean): DaySummary[] {
  return docs.map((doc) => fromFields(doc.fields as never))
    .filter((v) => DAY_ID.test(String(v.date ?? "")) && num(v.count) > 0)
    .map((v) => ({ date: String(v.date), count: num(v.count), bytes: Math.max(0, num(v.bytes)), videos: Math.max(0, num(v.videos)), ...(admin ? { folderUrl: folderUrl(v.folderId) } : {}) }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}
const sum = (days: DaySummary[]) => ({ all: days.reduce((n, d) => n + d.count, 0), bytes: days.reduce((n, d) => n + d.bytes, 0) });
/** R35: uploaders are chosen by a key derived from the LINE ID, so the LINE ID itself is never sent to the page */
export async function uploaderKey(sub: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode("vfs-uploader:" + sub)));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}
const UPLOADER_KEY = /^[0-9a-f]{16}$/;
function dayParam(request: Request): string {
  const date = new URL(request.url).searchParams.get("date") ?? "";
  return DAY_ID.test(date) ? date : "";
}

/** R35: my dates (count and size per date), my file-name code and whether Drive is ready. */
async function listMine(request: Request, env: Env): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const docs = await batchGet(a.ctx, [INTEGRATION_PATH, STATE_PATH]);
  await ensureSummaries(a.ctx, docs.get(STATE_PATH) ?? { exists: false });
  const integration = docs.get(INTEGRATION_PATH) ?? { exists: false, fields: undefined };
  const drive = fromFields(integration.fields);
  const days = daysFrom(await runQuery(a.ctx, USER_DAYS, { filters: [{ field: "sub", op: "EQUAL", value: a.userSub }], limit: SUMMARY_SCAN }), false);
  return json({
    days, ...sum(days),
    uploaderCode: uploaderCode(a.caller), photoMaxBytes: PHOTO_MAX_BYTES,
    driveConnected: integration.exists && drive.status === "connected" && typeof drive.folderId === "string" && drive.folderId !== "",
  });
}
/** R35: my files of one date, newest first. Two equality filters need no composite index; if the database still
 * asks for one, the date alone is queried and the files filtered here. */
async function listMineDay(request: Request, env: Env): Promise<Response> {
  const a = await auth(request, env); if (isAuth(a)) return a;
  const date = dayParam(request); if (!date) return json({ error: "INVALID_DATE" }, 400);
  let docs;
  try {
    docs = await runQuery(a.ctx, "photoUploads", { filters: [{ field: "date", op: "EQUAL", value: date }, { field: "uploadedBy", op: "EQUAL", value: a.userSub }], limit: DAY_SCAN, select: LIST_FIELDS });
  } catch (error) {
    if (!(error instanceof FirestoreError) || error.grpcStatus !== "FAILED_PRECONDITION") throw error;
    docs = await runQuery(a.ctx, "photoUploads", { filters: [{ field: "date", op: "EQUAL", value: date }], limit: DAY_SCAN, select: LIST_FIELDS });
  }
  const nowMs = Date.now();
  const items = docs.map((doc) => ({ id: doc.id, v: fromFields(doc.fields) })).filter(({ v }) => v.uploadedBy === a.userSub)
    .map(({ id, v }) => uploadItem(id, v, false, a.caller, nowMs)).sort(byNewest);
  return json({ date, items });
}
async function adminCaller(request: Request, env: Env): Promise<{ ctx: FirestoreContext; caller: Caller } | Response> {
  const ctx = await getFirestoreContext(env);
  const caller = await getCaller(request, env, ctx);
  if (!caller) return json({ error: "LOGIN_REQUIRED" }, 401);
  if (!caller.adminRole) return json({ error: "FORBIDDEN" }, 403);
  return { ctx, caller };
}
/** R35: everyone's dates (or one uploader's, ?uploader=<key>) with the Drive date folder, and the uploaders to choose from. */
async function listAll(request: Request, env: Env): Promise<Response> {
  const a = await adminCaller(request, env); if (a instanceof Response) return a;
  const { ctx } = a;
  await ensureSummaries(ctx, await getDocument(ctx, STATE_PATH));
  const wanted = new URL(request.url).searchParams.get("uploader") ?? "";
  const [dayDocs, userDocs] = await Promise.all([
    wanted ? Promise.resolve(null) : runQuery(ctx, DAYS, { limit: SUMMARY_SCAN }),
    runQuery(ctx, USERS, { limit: SUMMARY_SCAN }),
  ]);
  const people = await Promise.all(userDocs.map(async (doc) => ({ sub: doc.id, key: await uploaderKey(doc.id), v: fromFields(doc.fields) })));
  const uploaders = people.filter((p) => num(p.v.count) > 0)
    .map((p) => ({ key: p.key, name: String(p.v.name ?? ""), code: String(p.v.code ?? ""), count: num(p.v.count) }))
    .sort((x, y) => x.name.localeCompare(y.name, "zh-Hant") || x.code.localeCompare(y.code));
  let days: DaySummary[];
  if (wanted) {
    const person = UPLOADER_KEY.test(wanted) ? people.find((p) => p.key === wanted) : undefined;
    days = person ? daysFrom(await runQuery(ctx, USER_DAYS, { filters: [{ field: "sub", op: "EQUAL", value: person.sub }], limit: SUMMARY_SCAN }), true) : [];
  } else {
    days = daysFrom(dayDocs ?? [], true);
  }
  return json({ days, ...sum(days), uploaders });
}
/** R35: everyone's files of one date (or one uploader's), newest first, with uploader name, code and Drive link. */
async function listAllDay(request: Request, env: Env): Promise<Response> {
  const a = await adminCaller(request, env); if (a instanceof Response) return a;
  const date = dayParam(request); if (!date) return json({ error: "INVALID_DATE" }, 400);
  const wanted = new URL(request.url).searchParams.get("uploader") ?? "";
  const docs = await runQuery(a.ctx, "photoUploads", { filters: [{ field: "date", op: "EQUAL", value: date }], limit: DAY_SCAN,
    select: [...LIST_FIELDS, "uploaderName", "uploaderCode", "driveFileId"] });
  const nowMs = Date.now();
  const rows = await Promise.all(docs.map(async (doc) => {
    const v = fromFields(doc.fields);
    return { key: typeof v.uploadedBy === "string" ? await uploaderKey(v.uploadedBy) : "", item: uploadItem(doc.id, v, true, a.caller, nowMs) };
  }));
  const items = rows.filter((row) => !wanted || row.key === wanted).map((row) => row.item).sort(byNewest);
  return json({ date, items });
}
export async function handlePhotoRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  // R35: date summaries, and the files of one date
  const lists: Record<string, (request: Request, env: Env) => Promise<Response>> = {
    "/api/photos/mine": listMine, "/api/photos/mine/day": listMineDay, "/api/admin/photos": listAll, "/api/admin/photos/day": listAllDay,
  };
  const list = lists[url.pathname];
  if (list) {
    if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    try { return await list(request, env); }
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