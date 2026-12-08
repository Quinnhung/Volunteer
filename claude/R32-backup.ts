import type { Env } from "./env";
import type { FirestoreContext, FsValue } from "./firestore";
import { commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DRIVE_FILES_URL, DRIVE_UPLOAD_URL, DriveFolderError, INTEGRATION_PATH, ensureSubfolder, getDriveAccessToken } from "./drive";
import { auditWrite, checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import type { Cell, Tab } from "./sheets";
import { ExportError, ensureSpreadsheet, writeTabs } from "./sheets";
import { privacyOf } from "./siteSettings";
import { fieldOf } from "../src/siteConfig";
import { logEntry } from "./requestLog";

// R24 (2026-12-05): system log spreadsheet (for viewing) and JSON backups (for restoring). Super admin only.
//
// - GET  /api/admin/backup/status         last automatic and manual backups, backup files, system log spreadsheet
// - POST /api/admin/backup/sheet          rewrites the "系統紀錄" spreadsheet (summary, 12 months of the audit log,
//                                         one tab per kind of data) in the "系統紀錄與備份" folder
// - POST /api/admin/backup/manual/start   starts a manual backup; returns a signed job
// - POST /api/admin/backup/manual/part    reads one page (up to 1000 documents) of one collection; the browser keeps
//                                         the signed pages, so no request reads the whole database
// - POST /api/admin/backup/manual/finish  checks every page signature and that no page is missing, then saves one
//                                         JSON file
// - scheduled (wrangler.jsonc crons)      automatic backup every Sunday 03:00 Taiwan time (Saturday 19:00 UTC)
//
// A backup keeps every field exactly as Firestore stores it ({"integerValue": "3"}, {"timestampValue": "…"}), so a
// restore can write the documents back unchanged. Each backup is a new file named with its date; automatic and
// manual backups keep the newest 4 each and older files are deleted. Not backed up: sessions, systemIntegrations
// (encrypted Drive authorization), issueReportLimits, driveUploadSessions and the POC test collections.

export const STATUS_PATH = "system/backupStatus";
export const KEEP_FILES = 4;
export const PAGE_SIZE = 1000;
const JOB_TTL_MS = 60 * 60_000;
const AUTO_MAX_PAGES = 30; // subrequest budget of one scheduled run on the free plan (50 in total)
const ATTENTION_MS = 8 * 24 * 3600_000;
const TAIPEI_MS = 8 * 3600_000;
const SHEET_NAME = "系統紀錄";
const CELL_MAX = 50_000; // Google Sheets limit per cell
const encoder = new TextEncoder();

export const BACKUP_COLLECTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "users", label: "帳號" },
  { id: "volunteerApplications", label: "志工申請" },
  { id: "volunteers", label: "志工" },
  { id: "admins", label: "管理員" },
  { id: "tasks", label: "任務" },
  { id: "shifts", label: "班次" },
  { id: "registrations", label: "登記" },
  { id: "announcements", label: "公告" },
  { id: "photoUploads", label: "上傳紀錄" },
  { id: "driveFolders", label: "資料夾對照" },
  { id: "issueReports", label: "問題回報" },
  { id: "system", label: "網站設定" },
  { id: "privacyNotices", label: "個資告知版本" },
  { id: "auditLogs", label: "操作紀錄" },
];
const COLLECTION_IDS = new Set(BACKUP_COLLECTIONS.map((c) => c.id));
/** Documents of a backed-up collection that are left out (the backup status itself). */
const SKIP_IDS: Record<string, Set<string>> = { system: new Set(["backupStatus"]) };

/** Chinese for every audit action code; unknown codes are shown as they are. */
export const ACTION_LABELS: Record<string, string> = {
  application_submit: "送出志工申請",
  application_approve: "核准志工申請",
  application_reject: "拒絕志工申請",
  admin_grant: "設為管理員",
  admin_revoke: "停用管理員",
  admin_title: "修改管理員職稱",
  volunteer_rename: "修改志工姓名",
  volunteer_code: "修改志工編號",
  volunteer_revoke: "註銷志工資格",
  volunteer_suspend: "停權志工",
  volunteer_restore: "恢復志工",
  task_create: "新增任務",
  task_update: "修改任務",
  task_copy: "複製任務",
  task_delete: "刪除任務",
  task_archive: "關閉封存任務",
  shift_create: "新增班次",
  shift_batch_create: "批次新增班次",
  shift_update: "修改班次",
  shift_delete: "刪除班次",
  registration_assign: "代排志工",
  registration_assign_over: "超額代排",
  registration_promote: "候補遞補",
  registration_admin_cancel: "管理員取消登記",
  registration_start_change: "修改登記開始時間",
  attendance_mark: "標記出勤",
  announcement_create: "新增公告",
  announcement_update: "修改公告",
  announcement_delete: "刪除公告",
  issue_report_status: "變更問題回報狀態",
  issue_report_delete: "刪除問題回報",
  drive_connect: "連線 Google 雲端硬碟",
  sheets_sync: "同步報表試算表",
  site_settings_update: "修改網站設定",
  privacy_notice_update: "修改個資告知",
  system_log_sync: "同步系統紀錄試算表",
  backup_manual: "手動備份資料庫",
  line_group_bind: "綁定 LINE 群組",
  line_group_unbind: "解除綁定 LINE 群組",
  photo_delete: "刪除上傳的照片或影片",
  invite_create: "產生邀請連結",
  invite_revoke: "撤銷邀請連結",
  invite_use: "使用邀請連結加入",
  member_gate_close: "關閉新成員門禁",
  member_gate_open: "開放新成員加入",
};

export const ERROR_LABELS: Record<string, string> = {
  DRIVE_NOT_CONNECTED: "雲端硬碟未連線",
  DRIVE_REAUTH_REQUIRED: "雲端硬碟需要重新連線",
  DRIVE_TOKEN_REFRESH_FAILED: "無法取得雲端硬碟授權",
  DRIVE_FOLDER_MISSING: "雲端硬碟主資料夾不見了",
  DRIVE_FOLDER_FAILED: "無法建立資料夾",
  DRIVE_REQUEST_FAILED: "雲端硬碟暫時無法連線",
  DRIVE_STORAGE_FULL: "雲端硬碟空間已滿",
  BACKUP_UPLOAD_FAILED: "備份檔上傳失敗",
  BACKUP_TOO_LARGE: "資料量超過免費方案單次排程的上限",
  BACKUP_READ_FAILED: "讀取資料庫失敗",
  BACKUP_FAILED: "備份失敗",
};

type RawDoc = { id: string; fields: Record<string, FsValue> };
type Kind = "auto" | "manual";
type FileInfo = { id: string; name: string; createdAt: string; size: number };

class BackupError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function fromB64url(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
}
async function hmac(env: Env, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_HASH_SECRET ?? ""), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}
/** Compares two signatures without stopping at the first different character. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function taipeiText(ms: number): string {
  const iso = new Date(ms + TAIPEI_MS).toISOString();
  return iso.slice(0, 10) + " " + iso.slice(11, 16);
}
function fileStamp(now: Date): string {
  const iso = new Date(now.getTime() + TAIPEI_MS).toISOString();
  return iso.slice(0, 10) + "-" + iso.slice(11, 13) + iso.slice(14, 16);
}

// ---------- reading the database ----------

/** One page of one collection in document-name order. */
async function readPage(ctx: FirestoreContext, collection: string, after: string): Promise<{ docs: RawDoc[]; last: string; done: boolean }> {
  let rows: Awaited<ReturnType<typeof runQuery>>;
  try {
    rows = await runQuery(ctx, collection, { orderBy: "__name__", limit: PAGE_SIZE, startAfterId: after || undefined });
  } catch {
    throw new BackupError("BACKUP_READ_FAILED", 502);
  }
  const skip = SKIP_IDS[collection];
  const docs = rows.filter((row) => !skip?.has(row.id)).map((row) => ({ id: row.id, fields: row.fields ?? {} }));
  return { docs, last: rows.length ? rows[rows.length - 1].id : after, done: rows.length < PAGE_SIZE };
}
function pageText(docs: RawDoc[]): string {
  return docs.map((doc) => JSON.stringify({ id: doc.id, fields: doc.fields })).join(",");
}

/** The JSON file: header, counts, then every collection as an array of {id, fields}. */
function assemble(kind: Kind, now: Date, parts: Map<string, string[]>, counts: Record<string, number>): string {
  const header = {
    format: "volunteer-flow-sync-backup",
    version: 1,
    kind,
    createdAt: now.toISOString(),
    note: "每筆文件的 fields 是 Firestore REST API 的原始格式（數字、時間未轉換），還原時直接寫回同名集合的同一個文件 ID。",
    counts,
  };
  const head = JSON.stringify(header);
  const body = BACKUP_COLLECTIONS.map((c) => JSON.stringify(c.id) + ":[" + (parts.get(c.id) ?? []).filter(Boolean).join(",") + "]").join(",");
  return head.slice(0, -1) + ',"collections":{' + body + "}}";
}

// ---------- Drive ----------

async function driveToken(env: Env, ctx: FirestoreContext): Promise<string> {
  try { return await getDriveAccessToken(env, ctx); }
  catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "DRIVE_NOT_CONNECTED" || code === "DRIVE_REAUTH_REQUIRED") throw new BackupError(code, 409);
    throw new BackupError("DRIVE_TOKEN_REFRESH_FAILED", 502);
  }
}
async function backupFolder(ctx: FirestoreContext, token: string): Promise<{ folderId: string; values: ReturnType<typeof fromFields> }> {
  const values = fromFields((await getDocument(ctx, INTEGRATION_PATH)).fields);
  try {
    return { folderId: await ensureSubfolder(ctx, token, "backup", values), values };
  } catch (error) {
    if (error instanceof DriveFolderError) throw new BackupError(error.code, error.status);
    throw error;
  }
}
/** Saves the file with a resumable upload (no 5 MB limit), tagged so old backups can be found and deleted. */
async function uploadBackup(token: string, folderId: string, kind: Kind, name: string, text: string): Promise<FileInfo> {
  const start = await fetch(DRIVE_UPLOAD_URL + "?uploadType=resumable&fields=id,name,createdTime,size", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/json" },
    body: JSON.stringify({ name, parents: [folderId], mimeType: "application/json", appProperties: { vfsBackup: kind } }),
  });
  if (start.status === 404) throw new BackupError("DRIVE_FOLDER_MISSING", 409);
  if (start.status === 403 && /storageQuotaExceeded/.test(await start.text().catch(() => ""))) throw new BackupError("DRIVE_STORAGE_FULL", 507);
  const location = start.headers.get("Location");
  if (!start.ok || !location) throw new BackupError("BACKUP_UPLOAD_FAILED", 502);
  const bytes = encoder.encode(text);
  const put = await fetch(location, { method: "PUT", headers: { "Content-Type": "application/json" }, body: bytes });
  if (!put.ok) throw new BackupError("BACKUP_UPLOAD_FAILED", 502);
  const file = await put.json() as { id?: string; name?: string; createdTime?: string; size?: string };
  if (!file.id) throw new BackupError("BACKUP_UPLOAD_FAILED", 502);
  return { id: file.id, name: file.name ?? name, createdAt: file.createdTime ?? new Date().toISOString(), size: Number(file.size ?? bytes.length) };
}
/** Keeps the newest KEEP_FILES backups of one kind in the folder and deletes the rest. */
async function prune(token: string, folderId: string, kind: Kind): Promise<FileInfo[] | null> {
  const q = "'" + folderId + "' in parents and trashed = false and appProperties has { key='vfsBackup' and value='" + kind + "' }";
  const params = new URLSearchParams({ q, orderBy: "createdTime desc", pageSize: "50", fields: "files(id,name,createdTime,size)" });
  const list = await fetch(DRIVE_FILES_URL + "?" + params.toString(), { headers: { Authorization: "Bearer " + token } });
  if (!list.ok) return null;
  const files = ((await list.json() as { files?: Array<{ id?: string; name?: string; createdTime?: string; size?: string }> }).files ?? [])
    .filter((f) => f.id)
    .map((f) => ({ id: f.id!, name: f.name ?? "", createdAt: f.createdTime ?? "", size: Number(f.size ?? 0) }))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  const kept = files.slice(0, KEEP_FILES);
  for (const old of files.slice(KEEP_FILES)) {
    try { await fetch(DRIVE_FILES_URL + "/" + encodeURIComponent(old.id), { method: "DELETE", headers: { Authorization: "Bearer " + token } }); }
    catch { /* tried again after the next backup */ }
  }
  return kept;
}

// ---------- status document ----------

type StatusUpdate = { ok: boolean; error?: string; file?: FileInfo; files?: FileInfo[] | null; by?: string };
async function recordStatus(ctx: FirestoreContext, kind: Kind, now: Date, update: StatusUpdate): Promise<void> {
  const fields: Record<string, string | boolean | Date | null> = {
    [kind + "At"]: now, [kind + "Ok"]: update.ok, [kind + "Error"]: update.ok ? "" : (update.error ?? "BACKUP_FAILED"),
  };
  if (update.ok && update.file) {
    fields[kind + "SuccessAt"] = now;
    fields[kind + "File"] = update.file.name;
  }
  if (update.files) fields[kind + "Files"] = JSON.stringify(update.files.map((f) => ({ name: f.name, createdAt: f.createdAt, size: f.size })));
  if (update.by) fields[kind + "By"] = update.by;
  await commit(ctx, [{ update: { name: docName(ctx, STATUS_PATH), fields: toFields(fields) }, updateMask: { fieldPaths: Object.keys(fields) } }]);
}
function filesOf(value: unknown): Array<{ name: string; createdAt: string; size: number }> {
  try {
    const list = JSON.parse(str(value)) as unknown;
    if (!Array.isArray(list)) return [];
    return list.filter((f): f is { name: string; createdAt: string; size: number } =>
      Boolean(f) && typeof f === "object" && typeof (f as { name?: unknown }).name === "string").slice(0, KEEP_FILES);
  } catch { return []; }
}
function ms(value: unknown): number { const t = typeof value === "string" ? Date.parse(value) : NaN; return Number.isNaN(t) ? 0 : t; }

/** True when the last automatic backup failed (or none ran for 8 days) and no manual backup has covered it since. */
export function needsAttention(values: ReturnType<typeof fromFields>, nowMs: number): boolean {
  const autoAt = ms(values.autoAt), manualOkAt = ms(values.manualSuccessAt);
  if (!autoAt) return false; // nothing scheduled has run yet
  if (values.autoOk === false && manualOkAt <= autoAt) return true;
  const lastGood = Math.max(ms(values.autoSuccessAt), manualOkAt);
  return nowMs - lastGood > ATTENTION_MS;
}

function kindStatus(values: ReturnType<typeof fromFields>, kind: Kind) {
  const error = str(values[kind + "Error"]);
  return {
    at: values[kind + "At"] ?? null,
    ok: typeof values[kind + "Ok"] === "boolean" ? values[kind + "Ok"] : null,
    error: error || null,
    errorText: error ? ERROR_LABELS[error] ?? error : null,
    file: str(values[kind + "File"]) || null,
    successAt: values[kind + "SuccessAt"] ?? null,
    files: filesOf(values[kind + "Files"]),
  };
}

async function statusResponse(ctx: FirestoreContext): Promise<Response> {
  const [integration, stored] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, STATUS_PATH)]);
  const drive = fromFields(integration.fields);
  const values = fromFields(stored.fields);
  const folder = str(drive.backupFolderId);
  return json({
    driveConnected: integration.exists && drive.status === "connected" && Boolean(str(drive.folderId)),
    folderUrl: folder ? "https://drive.google.com/drive/folders/" + encodeURIComponent(folder) : null,
    sheet: { url: str(values.sheetUrl) || null, syncedAt: values.sheetSyncedAt ?? null },
    auto: kindStatus(values, "auto"),
    manual: kindStatus(values, "manual"),
    attention: needsAttention(values, Date.now()),
    keep: KEEP_FILES,
  });
}

// ---------- automatic backup ----------

/** Reads every collection page by page in one run; stops before the free plan's subrequest limit. */
async function readAll(ctx: FirestoreContext): Promise<{ parts: Map<string, string[]>; counts: Record<string, number> }> {
  const parts = new Map<string, string[]>();
  const counts: Record<string, number> = {};
  let pages = 0;
  for (const collection of BACKUP_COLLECTIONS) {
    let after = "";
    const texts: string[] = [];
    counts[collection.id] = 0;
    for (;;) {
      pages += 1;
      if (pages > AUTO_MAX_PAGES) throw new BackupError("BACKUP_TOO_LARGE", 507);
      const page = await readPage(ctx, collection.id, after);
      texts.push(pageText(page.docs));
      counts[collection.id] += page.docs.length;
      if (page.done) break;
      after = page.last;
    }
    parts.set(collection.id, texts);
  }
  return { parts, counts };
}

/** Weekly automatic backup (scheduled handler). Never throws; the result goes to system/backupStatus. */
export async function runAutoBackup(env: Env, now = new Date()): Promise<{ ok: boolean; error?: string }> {
  const started = Date.now();
  let ctx: FirestoreContext;
  try { ctx = await getFirestoreContext(env); }
  catch {
    console.error(JSON.stringify(logEntry("CRON", "/cron/backup", 500, Date.now() - started, "FIRESTORE_UNAVAILABLE")));
    return { ok: false, error: "FIRESTORE_UNAVAILABLE" };
  }
  try {
    const token = await driveToken(env, ctx);
    const { folderId } = await backupFolder(ctx, token);
    const { parts, counts } = await readAll(ctx);
    const file = await uploadBackup(token, folderId, "auto", "備份-自動-" + fileStamp(now) + ".json", assemble("auto", now, parts, counts));
    const files = await prune(token, folderId, "auto");
    await recordStatus(ctx, "auto", now, { ok: true, file, files });
    console.log(JSON.stringify(logEntry("CRON", "/cron/backup", 200, Date.now() - started)));
    return { ok: true };
  } catch (error) {
    const code = error instanceof BackupError ? error.code : "BACKUP_FAILED";
    try { await recordStatus(ctx, "auto", now, { ok: false, error: code }); } catch { /* logged below */ }
    console.error(JSON.stringify(logEntry("CRON", "/cron/backup", 500, Date.now() - started, code)));
    return { ok: false, error: code };
  }
}

// ---------- manual backup in batches ----------

type Job = { id: string; sub: string; at: number };
type Part = { c: string; p: number; a: string; l: string; d: boolean; n: number; t: string; s: string };

async function signJob(env: Env, job: Job): Promise<string> {
  const body = b64url(encoder.encode(JSON.stringify(job)));
  return body + "." + await hmac(env, "vfs-backup-job:v1\n" + body);
}
async function readJob(env: Env, token: unknown, sub: string): Promise<Job | null> {
  if (typeof token !== "string" || token.length > 600) return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  if (!same(sig, await hmac(env, "vfs-backup-job:v1\n" + body))) return null;
  try {
    const job = JSON.parse(fromB64url(body)) as Job;
    if (typeof job.id !== "string" || job.sub !== sub || typeof job.at !== "number" || Date.now() - job.at > JOB_TTL_MS || job.at > Date.now() + 60_000) return null;
    return job;
  } catch { return null; }
}
function partMessage(jobId: string, part: Omit<Part, "s">): string {
  return ["vfs-backup-part:v1", jobId, part.c, String(part.p), part.a, part.l, part.d ? "1" : "0", String(part.n), part.t].join("\n");
}

async function manualStart(env: Env, ctx: FirestoreContext, sub: string): Promise<Response> {
  const drive = fromFields((await getDocument(ctx, INTEGRATION_PATH)).fields);
  if (drive.status !== "connected" || !str(drive.folderId)) return fail(drive.status === "reauth_required" ? "DRIVE_REAUTH_REQUIRED" : "DRIVE_NOT_CONNECTED", 409);
  const job = await signJob(env, { id: randomId(16), sub, at: Date.now() });
  return json({ job, collections: BACKUP_COLLECTIONS, pageSize: PAGE_SIZE });
}

async function manualPart(env: Env, ctx: FirestoreContext, sub: string, body: Record<string, unknown>): Promise<Response> {
  const job = await readJob(env, body.job, sub);
  if (!job) return fail("BACKUP_JOB_INVALID", 409);
  const collection = str(body.collection), after = str(body.after), page = body.page;
  if (!COLLECTION_IDS.has(collection) || typeof page !== "number" || !Number.isInteger(page) || page < 0 || page > 999 ||
    after.length > 1500 || after.includes("/") || (page === 0) !== (after === "")) return fail("BACKUP_PART_INVALID", 400);
  const read = await readPage(ctx, collection, after);
  const part = { c: collection, p: page, a: after, l: read.last, d: read.done, n: read.docs.length, t: pageText(read.docs) };
  return json({ part: { ...part, s: await hmac(env, partMessage(job.id, part)) } });
}

/** Checks that the pages are complete and unchanged: every collection from its first page to a last page, each
 * page starting where the previous one ended, every signature valid. */
async function checkParts(env: Env, jobId: string, value: unknown): Promise<{ parts: Map<string, string[]>; counts: Record<string, number> } | null> {
  if (!Array.isArray(value) || value.length > 20000) return null;
  const parts = new Map<string, string[]>();
  const counts: Record<string, number> = {};
  let i = 0;
  for (const collection of BACKUP_COLLECTIONS) {
    const texts: string[] = [];
    counts[collection.id] = 0;
    let expectedAfter = "", page = 0, done = false;
    while (!done) {
      const raw = value[i] as Partial<Part> | undefined;
      i += 1;
      if (!raw || typeof raw !== "object" || raw.c !== collection.id || raw.p !== page || raw.a !== expectedAfter ||
        typeof raw.l !== "string" || typeof raw.d !== "boolean" || typeof raw.n !== "number" || typeof raw.t !== "string" || typeof raw.s !== "string") return null;
      const part = raw as Part;
      if (!same(part.s, await hmac(env, partMessage(jobId, part)))) return null;
      texts.push(part.t);
      counts[collection.id] += part.n;
      expectedAfter = part.l;
      done = part.d;
      page += 1;
    }
    parts.set(collection.id, texts);
  }
  return i === value.length ? { parts, counts } : null;
}

async function manualFinish(env: Env, ctx: FirestoreContext, sub: string, body: Record<string, unknown>): Promise<Response> {
  const job = await readJob(env, body.job, sub);
  if (!job) return fail("BACKUP_JOB_INVALID", 409);
  const checked = await checkParts(env, job.id, body.parts);
  if (!checked) return fail("BACKUP_PART_INVALID", 400);
  const now = new Date();
  try {
    const token = await driveToken(env, ctx);
    const { folderId } = await backupFolder(ctx, token);
    const file = await uploadBackup(token, folderId, "manual", "備份-手動-" + fileStamp(now) + ".json", assemble("manual", now, checked.parts, checked.counts));
    const files = await prune(token, folderId, "manual");
    await recordStatus(ctx, "manual", now, { ok: true, file, files, by: sub });
    await commit(ctx, [auditWrite(ctx, sub, "backup_manual", STATUS_PATH, now)]);
    return json({ file: { name: file.name, createdAt: file.createdAt, size: file.size }, counts: checked.counts });
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    try { await recordStatus(ctx, "manual", now, { ok: false, error: error.code, by: sub }); } catch { /* the response still says what failed */ }
    return fail(error.code, error.status);
  }
}

// ---------- system log spreadsheet ----------

type People = Map<string, { name: string; code: string }>;
function personText(people: People, sub: string): string {
  if (!sub) return "";
  if (sub === "manual-console") return "手動建立";
  if (sub === "system") return "系統";
  const person = people.get(sub);
  const code = person?.code || sub.slice(-4).toUpperCase();
  return (person?.name || "未知帳號") + "（" + code + "）";
}
function plain(input: unknown): unknown {
  if (!input || typeof input !== "object") return null;
  const value = input as Record<string, unknown>;
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("timestampValue" in value) return value.timestampValue;
  if ("nullValue" in value) return null;
  if ("mapValue" in value) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries((value.mapValue as { fields?: Record<string, unknown> } | undefined)?.fields ?? {})) out[k] = plain(v);
    return out;
  }
  if ("arrayValue" in value) return ((value.arrayValue as { values?: unknown[] } | undefined)?.values ?? []).map((v) => plain(v));
  if ("referenceValue" in value) return value.referenceValue;
  return null;
}
const PERSON_FIELD = /(By|Sub)$/;
function cell(key: string, value: FsValue, people: People): Cell {
  let text: string;
  if ("timestampValue" in value) return taipeiText(Date.parse(value.timestampValue));
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue ? "是" : "否";
  if ("nullValue" in value) return "";
  if ("stringValue" in value) {
    text = value.stringValue;
    if (PERSON_FIELD.test(key) && text && people.has(text)) text = personText(people, text);
  } else {
    text = JSON.stringify(plain(value));
  }
  return text.length > CELL_MAX ? text.slice(0, CELL_MAX - 20) + "…（已截斷）" : text;
}
const FIELD_LABELS: Record<string, string> = {
  status: "狀態", realName: "姓名", displayName: "LINE 名稱", volunteerCode: "志工編號", title: "標題", role: "角色",
  createdAt: "建立時間", updatedAt: "更新時間", createdBy: "建立者", updatedBy: "修改者", lastLoginAt: "最近登入",
  appliedAt: "申請時間", approvedAt: "核准時間", approvedBy: "核准者", reviewedAt: "審核時間", reviewedBy: "審核者",
  consentVersion: "同意的個資告知版本", consentedAt: "同意時間", taskId: "任務 ID", shiftId: "班次 ID",
  volunteerSub: "志工", startAt: "開始時間", endAt: "結束時間", capacity: "名額", registeredCount: "已登記",
  waitlistCount: "候補", attendance: "出勤", serviceHours: "服務時數", location: "地點", note: "說明",
  description: "任務說明", kind: "類型", publishedAt: "發布時間", pinned: "置頂", audience: "對象", body: "內容",
  date: "日期", fileName: "雲端檔名", originalFileName: "原始檔名", sizeBytes: "大小（位元組）", uploadedBy: "上傳者",
  uploadedAt: "上傳時間", uploaderName: "上傳者姓名", uploaderCode: "上傳者識別碼", folderId: "資料夾 ID",
  parentFolderId: "上層資料夾 ID", category: "類別", message: "內容", contact: "聯絡方式", page: "頁面",
  reporterName: "回報者", reporterSub: "回報者帳號", handledAt: "處理時間", handledBy: "處理者", seq: "序號",
  html: "全文", version: "版本", grantedAt: "授權時間", grantedBy: "授權者", revokedAt: "停用／註銷時間", revokedBy: "停用／註銷者",
  action: "動作", actorSub: "操作人", target: "對象", targetSub: "對象帳號",
};
const FIRST_FIELDS = ["status", "realName", "displayName", "volunteerCode", "title", "role", "startAt", "date", "createdAt"];

/** One tab per kind of data: the document ID, then every field that appears (known fields first). */
function dataTab(title: string, docs: RawDoc[], people: People): Tab {
  const keys = new Set<string>();
  for (const doc of docs) for (const key of Object.keys(doc.fields)) keys.add(key);
  const ordered = [...FIRST_FIELDS.filter((k) => keys.has(k)), ...[...keys].filter((k) => !FIRST_FIELDS.includes(k)).sort()];
  const header: Cell[] = ["文件 ID", ...ordered.map((k) => FIELD_LABELS[k] ? FIELD_LABELS[k] + "（" + k + "）" : k)];
  const rows: Cell[][] = docs.map((doc) => [doc.id, ...ordered.map((k) => (doc.fields[k] ? cell(k, doc.fields[k], people) : ""))]);
  return { title, sheetId: 0, frozen: true, rows: [header, ...rows] };
}
function settingLabel(key: string): string {
  if (/^(tab|group)[A-Z]/.test(key)) return "功能表名稱（預設「" + (fieldOf(key)?.def ?? key) + "」）";
  const labels: Record<string, string> = { theme: "主題色", privacyVersion: "個資告知版本", privacyHtml: "個資告知全文", privacySeq: "個資告知序號",
    updatedAt: "更新時間", updatedBy: "修改者", completedAt: "第一位超級管理員建立時間", completedBySub: "建立者" };
  return labels[key] ?? fieldOf(key)?.label ?? key;
}
function targetText(target: string, targetSub: string, people: People, names: Map<string, string>, targetName = ""): string {
  if (targetSub) return personText(people, targetSub);
  const [collection, id = ""] = target.split("/");
  switch (collection) {
    case "photoUploads": return "上傳的檔案：" + (targetName || id);
    case "tasks": return "任務：" + (names.get("tasks/" + id) ?? id);
    case "shifts": return "班次：" + (names.get("shifts/" + id) ?? id);
    case "registrations": {
      const [shiftId, sub = ""] = id.split("__");
      return "登記：" + personText(people, sub) + "／" + (names.get("shifts/" + shiftId) ?? shiftId) + (targetName ? "（" + targetName + "）" : "");
    }
    case "announcements": return "公告：" + (names.get("announcements/" + id) ?? id);
    case "issueReports": return "問題回報 " + id;
    case "volunteers": case "admins": case "users": case "volunteerApplications": return personText(people, id);
    case "privacyNotices": return "個資告知 " + id;
    case "invites": return "邀請連結" + (targetName ? "（" + targetName + "）" : "");
    case "system": return id === "siteSettings" ? "網站設定" : id === "backupStatus" ? "系統紀錄與備份" : target;
    case "systemIntegrations": return id === "googleDrive" ? "雲端硬碟連線" : id === "googleSheetsExport" ? "報表試算表" : id === "lineMessaging" ? "LINE 機器人" : target;
    default: return target;
  }
}

async function buildLogTabs(ctx: FirestoreContext, now: Date, status: ReturnType<typeof fromFields>, drive: ReturnType<typeof fromFields>): Promise<Tab[]> {
  const since = new Date(now.getTime() - 365 * 24 * 3600_000);
  const others = BACKUP_COLLECTIONS.filter((c) => c.id !== "auditLogs");
  const [lists, audit] = await Promise.all([
    Promise.all(others.map((c) => runQuery(ctx, c.id, { limit: 50000 }))),
    runQuery(ctx, "auditLogs", { filters: [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: since }], limit: 50000 }),
  ]);
  const data = new Map<string, RawDoc[]>();
  others.forEach((c, i) => {
    const skip = SKIP_IDS[c.id];
    data.set(c.id, lists[i].filter((row) => !skip?.has(row.id)).map((row) => ({ id: row.id, fields: row.fields ?? {} })));
  });
  const people: People = new Map();
  const text = (doc: RawDoc, key: string) => str(plain(doc.fields[key]));
  for (const doc of data.get("users") ?? []) people.set(doc.id, { name: text(doc, "displayName"), code: "" });
  for (const doc of data.get("volunteerApplications") ?? []) people.set(doc.id, { name: text(doc, "realName") || people.get(doc.id)?.name || "", code: "" });
  for (const doc of data.get("volunteers") ?? []) people.set(doc.id, { name: text(doc, "realName") || people.get(doc.id)?.name || "", code: text(doc, "volunteerCode") });
  const names = new Map<string, string>();
  for (const doc of data.get("tasks") ?? []) names.set("tasks/" + doc.id, text(doc, "title"));
  for (const doc of data.get("announcements") ?? []) names.set("announcements/" + doc.id, text(doc, "title"));
  for (const doc of data.get("shifts") ?? []) {
    const start = Date.parse(text(doc, "startAt"));
    names.set("shifts/" + doc.id, (names.get("tasks/" + text(doc, "taskId")) ?? "") + (Number.isNaN(start) ? "" : " " + taipeiText(start)));
  }

  const auditRows = audit.map((row) => ({ id: row.id, fields: row.fields ?? {} }))
    .map((doc) => ({ at: Date.parse(text(doc, "createdAt")), doc }))
    .sort((a, b) => b.at - a.at)
    .map(({ at, doc }) => {
      const action = text(doc, "action");
      return [Number.isNaN(at) ? "" : taipeiText(at), personText(people, text(doc, "actorSub")), ACTION_LABELS[action] ?? action,
        targetText(text(doc, "target"), text(doc, "targetSub"), people, names, text(doc, "targetName"))] as Cell[];
    });

  const settings = (data.get("system") ?? []).find((d) => d.id === "siteSettings");
  const privacy = privacyOf(fromFields(settings?.fields));
  const result = (kind: Kind) => {
    const at = ms(status[kind + "At"]);
    if (!at) return "尚未執行";
    const error = str(status[kind + "Error"]);
    return taipeiText(at) + (status[kind + "Ok"] === true ? "　成功：" + str(status[kind + "File"]) : "　失敗：" + (ERROR_LABELS[error] ?? error));
  };
  const driveText = drive.status === "connected" ? "已連線" : drive.status === "reauth_required" ? "需要重新連線" : "未連線";
  const summary: Cell[][] = [
    ["項目", "內容"],
    ["匯出時間", taipeiText(now.getTime())],
    ["", ""],
    ["資料筆數", ""],
    ...others.map((c) => [c.label, (data.get(c.id) ?? []).length] as Cell[]),
    ["操作紀錄（最近 12 個月）", auditRows.length],
    ["", ""],
    ["目前個資告知版本", privacy.version + (privacy.isDefault ? "（內建）" : "")],
    ["雲端硬碟連線狀態", driveText],
    ["上次自動備份", result("auto")],
    ["上次手動備份", result("manual")],
    ["", ""],
    ["說明", "這份試算表只供查看，每次同步會整個覆寫；要還原資料，請用同一個資料夾裡的 JSON 備份檔。"],
  ];
  const settingRows: Cell[][] = [["文件", "欄位", "說明", "內容"]];
  for (const doc of data.get("system") ?? []) {
    for (const key of Object.keys(doc.fields).sort()) settingRows.push([doc.id, key, settingLabel(key), cell(key, doc.fields[key], people)]);
  }
  const tabs: Tab[] = [
    { title: "摘要", sheetId: 201, frozen: true, rows: summary },
    { title: "操作紀錄", sheetId: 202, frozen: true, rows: [["時間", "操作人", "動作", "對象"], ...auditRows] },
  ];
  let sheetId = 203;
  for (const c of others) {
    if (c.id === "system") { tabs.push({ title: c.label, sheetId: sheetId++, frozen: true, rows: settingRows }); continue; }
    const tab = dataTab(c.label, data.get(c.id) ?? [], people);
    tab.sheetId = sheetId++;
    tabs.push(tab);
  }
  return tabs;
}

async function syncSheet(env: Env, ctx: FirestoreContext, sub: string): Promise<Response> {
  const now = new Date();
  try {
    const token = await driveToken(env, ctx);
    const { folderId, values: drive } = await backupFolder(ctx, token);
    const status = fromFields((await getDocument(ctx, STATUS_PATH)).fields);
    const tabs = await buildLogTabs(ctx, now, status, drive);
    const sheet = await ensureSpreadsheet(token, str(status.sheetId), str(status.sheetUrl), folderId, SHEET_NAME);
    await writeTabs(token, sheet.id, tabs, sheet.created, "RAW");
    const fields = { sheetId: sheet.id, sheetUrl: sheet.url, sheetSyncedAt: now, sheetSyncedBy: sub };
    await commit(ctx, [
      { update: { name: docName(ctx, STATUS_PATH), fields: toFields(fields) }, updateMask: { fieldPaths: Object.keys(fields) } },
      auditWrite(ctx, sub, "system_log_sync", STATUS_PATH, now),
    ]);
    return json({ url: sheet.url, syncedAt: now.toISOString(), created: sheet.created, tabs: tabs.length, auditCount: tabs[1].rows.length - 1 });
  } catch (error) {
    if (error instanceof BackupError || error instanceof ExportError) return fail(error.code, error.status);
    throw error;
  }
}

// ---------- routes ----------

export async function handleBackupRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/admin/backup/")) return null;
  const routes: Record<string, "GET" | "POST"> = {
    "/api/admin/backup/status": "GET",
    "/api/admin/backup/sheet": "POST",
    "/api/admin/backup/manual/start": "POST",
    "/api/admin/backup/manual/part": "POST",
    "/api/admin/backup/manual/finish": "POST",
  };
  const method = routes[path];
  if (!method) return fail("NOT_FOUND", 404);
  if (request.method !== method) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (caller.adminRole !== "super_admin") return fail("FORBIDDEN", 403);
    if (method === "GET") return await statusResponse(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    if (path === "/api/admin/backup/sheet") return await syncSheet(env, ctx, caller.userSub);
    if (path === "/api/admin/backup/manual/start") return await manualStart(env, ctx, caller.userSub);
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (path === "/api/admin/backup/manual/part") return await manualPart(env, ctx, caller.userSub, body);
    return await manualFinish(env, ctx, caller.userSub, body);
  } catch (error) {
    if (error instanceof BackupError) return fail(error.code, error.status);
    return fail("BACKUP_INTERNAL_ERROR", 500);
  }
}
