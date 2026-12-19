import type { Env } from "./env";
import type { FirestoreContext, FsValue } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, runQuery, runQueryPage, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DRIVE_FILES_URL, DRIVE_UPLOAD_URL, DriveFolderError, INTEGRATION_PATH, driveSpace, ensureSubfolder, getDriveAccessToken } from "./drive";
import type { DriveSpace } from "./drive";
import { auditWrite, checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import type { Cell } from "./sheets";
import { ExportError, appendRows, ensureSpreadsheet, prepareTabs, writeHeaders } from "./sheets";
import { JobConflict, deleteJobWrite, loadJob, saveJob } from "./batchJobs";
import { kvGetBytes, kvPutBytes } from "./kv";
import { privacyOf } from "./siteSettings";
import { fieldOf } from "../src/siteConfig";
import { logEntry } from "./requestLog";

// R24 (2026-12-05): system log spreadsheet (for viewing) and JSON backups (for restoring). Super admin only.
//
// - GET  /api/admin/backup/status         last automatic and manual backups, backup files, system log spreadsheet
// - POST /api/admin/backup/sheet/start    R37: starts rewriting the "系統紀錄" spreadsheet (summary, 12 months of the
//                                         audit log, one tab per kind of data) in the "系統紀錄與備份" folder
// - POST /api/admin/backup/sheet/step     R37: writes the next part (one page of one kind of data, or of the audit
//                                         log); the page asks again until it says done
// - POST /api/admin/backup/manual/start   starts a manual backup
// - POST /api/admin/backup/manual/step    R37: reads the next part (up to 2 pages of 500 documents) into Workers KV
// - POST /api/admin/backup/manual/finish  R37: joins the parts and saves one JSON file
// - scheduled (wrangler.jsonc crons)      R37: automatic backup every Sunday 03:00～04:00 Taiwan time, one step every
//                                         2 minutes (Saturday 19:00～19:58 UTC); the run after the last part saves it
//
// R37 (D-078): nothing reads or writes the whole database in one request any more (the free plan allows 10 ms of CPU
// and 50 outside calls per request). Where a job has got to is kept in batchJobs (batchJobs.ts). A backup's parts are
// the exact bytes of the file, kept in Workers KV for 2 hours; the last step only joins them (no JSON is parsed).
//
// A backup keeps every field exactly as Firestore stores it ({"integerValue": "3"}, {"timestampValue": "…"}), so a
// restore can write the documents back unchanged. Each backup is a new file named with its date; automatic and
// manual backups keep the newest 4 each and older files are deleted. Not backed up: sessions, systemIntegrations
// (encrypted Drive authorization), issueReportLimits, driveUploadSessions and the POC test collections.

export const STATUS_PATH = "system/backupStatus";
export const KEEP_FILES = 4;
export const PAGE_SIZE = 500;
const JOB_TTL_MS = 60 * 60_000;
/** R37: one step reads at most 2 pages or about 1.5 MB */
export const STEP_PAGES = 2;
const STEP_BYTES = 1_500_000;
/** R37: a backup has at most 30 parts (the step that saves the file reads them all: outside-call budget) */
export const MAX_PIECES = 30;
export const PIECE_TTL_SECONDS = 2 * 3600;
/** R37: cron "*\/2 19 * * SAT" — the run at 19:58 UTC is the last chance to finish this week's backup.
 * R55 (D-096): a second cron "*\/2 19 * * SUN" (Monday 03:00～03:58 Taiwan time) tries again when Sunday's backup did not
 * succeed (for example Workers KV had used up its daily writes); when Sunday's succeeded, each Monday run only reads
 * the job and stops. */
export const RETRY_WEEKDAY = 1;
export const AUTO_LAST_MINUTE = 58;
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
  // R40: what the annual archive keeps online — each volunteer's earlier years and each year's summary
  { id: "serviceHistory", label: "歷年服務紀錄" },
  { id: "archiveYears", label: "年度封存摘要" },
  { id: "auditLogs", label: "操作紀錄" },
];
const COLLECTION_IDS = new Set(BACKUP_COLLECTIONS.map((c) => c.id));
/** Documents of a backed-up collection that are left out (the backup status itself). */
const SKIP_IDS: Record<string, Set<string>> = { system: new Set(["backupStatus"]) };

/** Chinese for every audit action code; unknown codes are shown as they are. */
export const ACTION_LABELS: Record<string, string> = {
  application_submit: "送出志工申請",
  application_approve: "核准志工申請",
  application_reject: "退回志工申請",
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
  attendance_mark: "標記出席",
  announcement_create: "新增公告",
  announcement_update: "修改公告",
  announcement_delete: "刪除公告",
  issue_report_status: "變更問題回報狀態",
  issue_report_delete: "刪除問題回報",
  drive_connect: "連線 Google 雲端硬碟",
  // R47 (D-089): 「同步到 Google 試算表」 is now 「匯出到雲端硬碟 → 匯出資料報表」 (the code stays)
  sheets_sync: "匯出資料報表",
  duty_record_export: "匯出志工執勤紀錄表",
  photo_watermark: "照片加浮水印",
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
  // R45 (D-086): how new members join is worded 自由申請／僅限邀請 (was 門禁 開放／關閉); the codes stay
  member_gate_close: "新成員加入方式改為僅限邀請",
  member_gate_open: "新成員加入方式改為自由申請",
  backfill_open: "開啟補登服務紀錄",
  backfill_close: "關閉補登服務紀錄",
  service_import: "補登服務紀錄",
  // R40
  annual_archive_build: "產生年度封存檔",
  annual_archive_confirm: "確認年度封存",
  annual_archive_done: "年度封存完成",
  annual_archive_cancel: "取消年度封存",
  // R44
  restore_missing: "從備份補回資料",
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
  BACKUP_TOO_LARGE: "資料量超過分批備份的上限（或排程時間內讀不完）",
  BACKUP_READ_FAILED: "讀取資料庫失敗",
  BACKUP_FAILED: "備份失敗",
  // R37
  BACKUP_STORAGE_UNAVAILABLE: "暫存空間（Workers KV）無法使用",
  BACKUP_TEMP_MISSING: "暫存的備份資料不完整",
  BACKUP_INCOMPLETE: "排程時間內沒有完成",
};

type RawDoc = { id: string; fields: Record<string, FsValue> };
type Kind = "auto" | "manual";
type FileInfo = { id: string; name: string; createdAt: string; size: number };
type Values = ReturnType<typeof fromFields>;

class BackupError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function taipeiDate(ms: number): string {
  return new Date(ms + TAIPEI_MS).toISOString().slice(0, 10);
}
function taipeiWeekday(ms: number): number {
  return new Date(ms + TAIPEI_MS).getUTCDay();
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
const NOTE = "每筆文件的 fields 是 Firestore REST API 的原始格式（數字、時間未轉換），還原時直接寫回同名集合的同一個文件 ID。";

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
async function uploadBackup(token: string, folderId: string, kind: Kind, name: string, body: Blob): Promise<FileInfo> {
  const start = await fetch(DRIVE_UPLOAD_URL + "?uploadType=resumable&fields=id,name,createdTime,size", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/json" },
    body: JSON.stringify({ name, parents: [folderId], mimeType: "application/json", appProperties: { vfsBackup: kind } }),
  });
  if (start.status === 404) throw new BackupError("DRIVE_FOLDER_MISSING", 409);
  if (start.status === 403 && /storageQuotaExceeded/.test(await start.text().catch(() => ""))) throw new BackupError("DRIVE_STORAGE_FULL", 507);
  const location = start.headers.get("Location");
  if (!start.ok || !location) throw new BackupError("BACKUP_UPLOAD_FAILED", 502);
  // R37: the body is a Blob of the stored parts, so the file is never turned into one big string here
  const put = await fetch(location, { method: "PUT", headers: { "Content-Type": "application/json" }, body });
  if (!put.ok) throw new BackupError("BACKUP_UPLOAD_FAILED", 502);
  const file = await put.json() as { id?: string; name?: string; createdTime?: string; size?: string };
  if (!file.id) throw new BackupError("BACKUP_UPLOAD_FAILED", 502);
  return { id: file.id, name: file.name ?? name, createdAt: file.createdTime ?? new Date().toISOString(), size: Number(file.size ?? body.size) };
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

type StatusUpdate = { ok: boolean; error?: string; file?: FileInfo; files?: FileInfo[] | null; by?: string; space?: DriveSpace | null };
async function recordStatus(ctx: FirestoreContext, kind: Kind, now: Date, update: StatusUpdate): Promise<void> {
  await commit(ctx, [statusWrite(ctx, kind, now, update)]);
}
function statusWrite(ctx: FirestoreContext, kind: Kind, now: Date, update: StatusUpdate): Record<string, unknown> {
  const fields: Record<string, string | boolean | Date | null> = {
    [kind + "At"]: now, [kind + "Ok"]: update.ok, [kind + "Error"]: update.ok ? "" : (update.error ?? "BACKUP_FAILED"),
  };
  if (update.ok && update.file) {
    fields[kind + "SuccessAt"] = now;
    fields[kind + "File"] = update.file.name;
  }
  if (update.files) fields[kind + "Files"] = JSON.stringify(update.files.map((f) => ({ name: f.name, createdAt: f.createdAt, size: f.size })));
  if (update.by) fields[kind + "By"] = update.by;
  // R46 (D-088): the Drive space, read after each saved backup (the weekly check)
  const spaceFields: Record<string, number | Date | null> = update.space
    ? { driveUsage: update.space.usage, driveLimit: update.space.limit, driveTrash: update.space.trash, driveCheckedAt: now } : {};
  return { update: { name: docName(ctx, STATUS_PATH), fields: toFields({ ...fields, ...spaceFields }) }, updateMask: { fieldPaths: [...Object.keys(fields), ...Object.keys(spaceFields)] } };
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
/** R46 (D-088): warn when the Drive is this full — photos, backups and the annual archive stop when it is full */
export const DRIVE_WARN_SHARE = 0.9;
export type DriveSpaceNote = { usage: number; limit: number | null; trash: number; checkedAt: string; share: number | null; warn: boolean };
export function driveSpaceOf(values: ReturnType<typeof fromFields>): DriveSpaceNote | null {
  const usage = values.driveUsage, limit = values.driveLimit, trash = values.driveTrash;
  if (typeof usage !== "number" || typeof values.driveCheckedAt !== "string") return null;
  const cap = typeof limit === "number" && limit > 0 ? limit : null;
  const share = cap ? usage / cap : null;
  return { usage, limit: cap, trash: typeof trash === "number" ? trash : 0, checkedAt: values.driveCheckedAt, share, warn: share !== null && share >= DRIVE_WARN_SHARE };
}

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

/** R41: what the folded sections of 系統設定 and 資料報表 say while closed — an annual archive waiting for its second half
 * to finish (or for its files to be confirmed). */
type ArchiveNote = { year: string; state: "unfinished" | "ready" } | null;
function archiveNoteOf(job: { phase?: string; year?: string; builtAt?: string } | null | undefined): ArchiveNote {
  if (!job || typeof job.year !== "string") return null;
  if (job.phase === "history" || job.phase === "delete" || job.phase === "finish") return { year: job.year, state: "unfinished" };
  const built = typeof job.builtAt === "string" ? Date.parse(job.builtAt) : NaN;
  if (job.phase === "ready" && Date.now() - built <= 24 * 3600_000) return { year: job.year, state: "ready" };
  return null;
}

async function statusResponse(ctx: FirestoreContext): Promise<Response> {
  const [integration, stored, autoJob, archiveJob] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, STATUS_PATH),
    loadJob<BackupState>(ctx, "backupAuto"), loadJob<{ phase?: string; year?: string; builtAt?: string }>(ctx, "annualArchive")]);
  const drive = fromFields(integration.fields);
  const values = fromFields(stored.fields);
  const folder = str(drive.backupFolderId);
  return json({
    driveConnected: integration.exists && drive.status === "connected" && Boolean(str(drive.folderId)),
    folderUrl: folder ? "https://drive.google.com/drive/folders/" + encodeURIComponent(folder) : null,
    sheet: { url: str(values.sheetUrl) || null, syncedAt: values.sheetSyncedAt ?? null },
    // R37: this week's automatic backup is still being read (Sunday 03:00～04:00)
    auto: { ...kindStatus(values, "auto"), running: Boolean(autoJob && !autoJob.state.result && autoJob.state.key === taipeiDate(Date.now())) },
    manual: kindStatus(values, "manual"),
    attention: needsAttention(values, Date.now()),
    keep: KEEP_FILES,
    // R41: shown on the folded sections — Drive needs connecting again, an annual archive is waiting
    driveStatus: integration.exists ? str(drive.status) || "not_connected" : "not_connected",
    archive: archiveNoteOf(archiveJob?.state),
    // R46 (D-088): the Drive space at the last saved backup
    driveSpace: driveSpaceOf(values),
  });
}

// ---------- backups in steps (R37) ----------

/** Where a backup has got to. The parts in KV are the exact bytes of the file between its header and its end. */
type BackupState = {
  id: string; kind: Kind; by?: string;
  /** automatic: the Taiwan date of the Sunday run, so one job per week */
  key?: string;
  startedAt: string;
  /** collection being read (index into BACKUP_COLLECTIONS), the last document ID read in it, whether its "[" and a
   * first document have been written */
  c: number; after: string; open: boolean; first: boolean;
  counts: Record<string, number>;
  pieces: string[]; bytes: number;
  /** every collection read */
  done: boolean;
  /** automatic: this week's result is recorded */
  result?: "ok" | "failed";
};

function newBackupState(kind: Kind, now: Date, by?: string, key?: string): BackupState {
  return {
    id: randomId(16), kind, ...(by ? { by } : {}), ...(key ? { key } : {}), startedAt: now.toISOString(),
    c: 0, after: "", open: false, first: true,
    counts: Object.fromEntries(BACKUP_COLLECTIONS.map((c) => [c.id, 0])), pieces: [], bytes: 0, done: false,
  };
}

/** Drive must be connected and KV available before a backup starts. */
async function checkReady(env: Env, ctx: FirestoreContext): Promise<void> {
  const drive = fromFields((await getDocument(ctx, INTEGRATION_PATH)).fields);
  if (drive.status !== "connected" || !str(drive.folderId)) {
    throw new BackupError(drive.status === "reauth_required" ? "DRIVE_REAUTH_REQUIRED" : "DRIVE_NOT_CONNECTED", 409);
  }
  if (!env.VFS_CACHE) throw new BackupError("BACKUP_STORAGE_UNAVAILABLE", 503);
}

/** Reads the next part (at most STEP_PAGES pages) and keeps its bytes in KV. */
async function readStep(env: Env, ctx: FirestoreContext, state: BackupState): Promise<BackupState> {
  if (state.done) return state;
  if (state.pieces.length >= MAX_PIECES) throw new BackupError("BACKUP_TOO_LARGE", 507);
  const next: BackupState = { ...state, counts: { ...state.counts }, pieces: [...state.pieces] };
  const out: string[] = [];
  let size = 0, pages = 0;
  const emit = (text: string) => { out.push(text); size += text.length; };
  while (!next.done && pages < STEP_PAGES && size < STEP_BYTES) {
    const collection = BACKUP_COLLECTIONS[next.c];
    if (!next.open) {
      emit((next.c > 0 ? "," : "") + JSON.stringify(collection.id) + ":[");
      next.open = true;
      next.first = true;
    }
    const page = await readPage(ctx, collection.id, next.after);
    pages += 1;
    for (const doc of page.docs) {
      emit((next.first ? "" : ",") + JSON.stringify({ id: doc.id, fields: doc.fields }));
      next.first = false;
    }
    next.counts[collection.id] = (next.counts[collection.id] ?? 0) + page.docs.length;
    if (page.done) {
      emit("]");
      next.c += 1;
      next.after = "";
      next.open = false;
      if (next.c >= BACKUP_COLLECTIONS.length) next.done = true;
    } else {
      next.after = page.last;
    }
  }
  const bytes = encoder.encode(out.join(""));
  // a random ending: a step that loses the race to save the job leaves its own part behind, never overwrites one
  const key = "backup:v1:" + state.id + ":" + state.pieces.length + ":" + randomId(8);
  if (!(await kvPutBytes(env, key, bytes, PIECE_TTL_SECONDS))) throw new BackupError("BACKUP_STORAGE_UNAVAILABLE", 503);
  next.pieces.push(key);
  next.bytes += bytes.length;
  return next;
}

/** Joins the parts (header + parts + counts) and saves the file; keeps the newest 4 of its kind. */
async function saveBackupFile(env: Env, ctx: FirestoreContext, state: BackupState): Promise<{ file: FileInfo; files: FileInfo[] | null; space: DriveSpace | null }> {
  const pieces = await Promise.all(state.pieces.map((key) => kvGetBytes(env, key)));
  // a part written moments ago in another Cloudflare location may not be visible yet: try again shortly
  if (pieces.some((piece) => piece === null)) throw new BackupError("BACKUP_TEMP_MISSING", 503);
  const head = '{"format":"volunteer-flow-sync-backup","version":1,"kind":' + JSON.stringify(state.kind) +
    ',"createdAt":' + JSON.stringify(state.startedAt) + ',"note":' + JSON.stringify(NOTE) + ',"collections":{';
  const tail = '},"counts":' + JSON.stringify(state.counts) + "}";
  const body = new Blob([head, ...(pieces as ArrayBuffer[]), tail], { type: "application/json" });
  const token = await driveToken(env, ctx);
  const { folderId } = await backupFolder(ctx, token);
  const name = "備份-" + (state.kind === "auto" ? "自動" : "手動") + "-" + fileStamp(new Date(state.startedAt)) + ".json";
  const file = await uploadBackup(token, folderId, state.kind, name, body);
  const files = await prune(token, folderId, state.kind);
  return { file, files, space: await driveSpace(token) };
}

function cronLog(status: number, started: number, error?: string): void {
  const line = JSON.stringify(logEntry("CRON", "/cron/backup", status, Date.now() - started, error));
  if (status >= 500) console.error(line); else console.log(line);
}

/**
 * One scheduled run of the weekly automatic backup (cron every 2 minutes, Sunday 03:00～03:58 Taiwan time). The first
 * run of the day starts this week's job, each run reads one part, the run after the last part saves the file. Never
 * throws; the result goes to system/backupStatus. `now` is the scheduled time of the run.
 */
export async function runAutoBackupStep(env: Env, now = new Date()): Promise<{ ok: boolean; stage: string; error?: string }> {
  const started = Date.now();
  let ctx: FirestoreContext;
  try { ctx = await getFirestoreContext(env); }
  catch {
    cronLog(500, started, "FIRESTORE_UNAVAILABLE");
    return { ok: false, stage: "failed", error: "FIRESTORE_UNAVAILABLE" };
  }
  const key = taipeiDate(now.getTime());
  const last = now.getUTCMinutes() >= AUTO_LAST_MINUTE;
  try {
    const loaded = await loadJob<BackupState>(ctx, "backupAuto");
    if (loaded && loaded.state.key === key && loaded.state.result) return { ok: loaded.state.result === "ok", stage: "skipped" };
    // R55 (D-096): Monday's runs are only a second try
    if (taipeiWeekday(now.getTime()) === RETRY_WEEKDAY && loaded && loaded.state.key === taipeiDate(now.getTime() - 24 * 3600_000) && loaded.state.result === "ok") {
      return { ok: true, stage: "not-needed" };
    }
    if (!loaded || loaded.state.key !== key) {
      // an earlier week's job that never finished (runs skipped, or too much data) is recorded as failed
      if (loaded && !loaded.state.result) {
        try { await recordStatus(ctx, "auto", new Date(loaded.state.startedAt), { ok: false, error: "BACKUP_INCOMPLETE" }); } catch { /* best effort */ }
      }
      await checkReady(env, ctx);
      const state = await readStep(env, ctx, newBackupState("auto", now, undefined, key));
      await saveJob(ctx, "backupAuto", state, null);
      cronLog(200, started);
      return { ok: true, stage: "read" };
    }
    const state = loaded.state;
    if (!state.done) {
      // reading the last part now would leave no run to save the file
      if (last) throw new BackupError("BACKUP_TOO_LARGE", 507);
      await saveJob(ctx, "backupAuto", await readStep(env, ctx, state), loaded.updateTime);
      cronLog(200, started);
      return { ok: true, stage: "read" };
    }
    try {
      const { file, files, space } = await saveBackupFile(env, ctx, state);
      await saveJob(ctx, "backupAuto", { ...state, result: "ok" }, loaded.updateTime, [statusWrite(ctx, "auto", now, { ok: true, file, files, space })]);
      cronLog(200, started);
      return { ok: true, stage: "saved" };
    } catch (error) {
      if (error instanceof BackupError && error.code === "BACKUP_TEMP_MISSING" && !last) {
        cronLog(503, started, error.code);
        return { ok: false, stage: "waiting", error: error.code };
      }
      throw error;
    }
  } catch (error) {
    // another run saved the job first: it is doing the work
    if (error instanceof JobConflict) return { ok: true, stage: "busy" };
    const code = error instanceof BackupError ? error.code : "BACKUP_FAILED";
    try {
      const failed: BackupState = { ...newBackupState("auto", now, undefined, key), result: "failed" };
      await saveJob(ctx, "backupAuto", failed, null, [statusWrite(ctx, "auto", now, { ok: false, error: code })]);
    } catch { /* the log line below still shows it */ }
    cronLog(500, started, code);
    return { ok: false, stage: "failed", error: code };
  }
}

async function manualStart(env: Env, ctx: FirestoreContext, sub: string): Promise<Response> {
  await checkReady(env, ctx);
  const state = newBackupState("manual", new Date(), sub);
  await saveJob(ctx, "backupManual", state, null);
  return json({ job: state.id, collections: BACKUP_COLLECTIONS, pageSize: PAGE_SIZE });
}

async function loadManual(ctx: FirestoreContext, sub: string, job: unknown) {
  const loaded = await loadJob<BackupState>(ctx, "backupManual");
  if (!loaded || typeof job !== "string" || loaded.state.id !== job || loaded.state.by !== sub || loaded.state.result) return null;
  const age = Date.now() - Date.parse(loaded.state.startedAt);
  return age >= 0 && age <= JOB_TTL_MS ? loaded : null;
}

function progressOf(state: BackupState) {
  const docs = Object.values(state.counts).reduce((a, b) => a + b, 0);
  return { done: state.done, index: state.c, total: BACKUP_COLLECTIONS.length, label: BACKUP_COLLECTIONS[state.c]?.label ?? null, docs };
}

async function manualStep(env: Env, ctx: FirestoreContext, sub: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await loadManual(ctx, sub, body.job);
  if (!loaded) return fail("BACKUP_JOB_INVALID", 409);
  if (loaded.state.done) return json(progressOf(loaded.state));
  const next = await readStep(env, ctx, loaded.state);
  await saveJob(ctx, "backupManual", next, loaded.updateTime);
  return json(progressOf(next));
}

async function manualFinish(env: Env, ctx: FirestoreContext, sub: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await loadManual(ctx, sub, body.job);
  if (!loaded) return fail("BACKUP_JOB_INVALID", 409);
  if (!loaded.state.done) return fail("BACKUP_NOT_READY", 409);
  const now = new Date();
  try {
    const { file, files, space } = await saveBackupFile(env, ctx, loaded.state);
    await saveJob(ctx, "backupManual", { ...loaded.state, result: "ok" }, loaded.updateTime, [
      statusWrite(ctx, "manual", now, { ok: true, file, files, by: sub, space }),
      auditWrite(ctx, sub, "backup_manual", STATUS_PATH, now),
    ]);
    return json({ file: { name: file.name, createdAt: file.createdAt, size: file.size }, counts: loaded.state.counts });
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    // the page tries again a few seconds later; the job is kept
    if (error.code === "BACKUP_TEMP_MISSING") return fail(error.code, error.status);
    try {
      await saveJob(ctx, "backupManual", { ...loaded.state, result: "failed" }, null, [statusWrite(ctx, "manual", now, { ok: false, error: error.code, by: sub })]);
    } catch { /* the response still says what failed */ }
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
  waitlistCount: "候補", attendance: "出席", serviceHours: "服務時數", location: "地點", note: "說明",
  description: "任務說明", kind: "類型", publishedAt: "發布時間", pinned: "置頂", audience: "對象", body: "內容",
  date: "日期", fileName: "雲端檔名", originalFileName: "原始檔名", sizeBytes: "大小（位元組）", uploadedBy: "上傳者",
  uploadedAt: "上傳時間", uploaderName: "上傳者姓名", uploaderCode: "上傳者識別碼", folderId: "資料夾 ID",
  parentFolderId: "上層資料夾 ID", category: "類別", message: "內容", contact: "聯絡方式", page: "頁面",
  reporterName: "回報者", reporterSub: "回報者帳號", handledAt: "處理時間", handledBy: "處理者", seq: "序號",
  html: "全文", version: "版本", grantedAt: "授權時間", grantedBy: "授權者", revokedAt: "停用／註銷時間", revokedBy: "停用／註銷者",
  action: "動作", actorSub: "操作人", target: "對象", targetSub: "對象帳號",
  presentYear: "出席年度", presentKind: "出席時的任務類型", shiftsChangedAt: "班次變更時間",
};
const FIRST_FIELDS = ["status", "realName", "displayName", "volunteerCode", "title", "role", "startAt", "date", "createdAt"];

function settingLabel(key: string): string {
  if (/^(tab|group)[A-Z]/.test(key)) return "功能表名稱（預設「" + (fieldOf(key)?.def ?? key) + "」）";
  const labels: Record<string, string> = { theme: "主題色", privacyVersion: "個資告知版本", privacyHtml: "個資告知全文", privacySeq: "個資告知序號",
    updatedAt: "更新時間", updatedBy: "修改者", completedAt: "第一位超級管理員建立時間", completedBySub: "建立者",
    doneAt: "完成時間",
    // R46: the Drive space read after each saved backup
    driveUsage: "雲端硬碟已用（位元組）", driveLimit: "雲端硬碟總空間（位元組，空白＝無上限）", driveTrash: "雲端硬碟垃圾桶（位元組）",
    driveCheckedAt: "雲端硬碟空間檢查時間" };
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
    case "archiveYears": return id + " 年度封存";
    case "restore": return (BACKUP_COLLECTIONS.find((c) => c.id === id)?.label ?? id) + (targetName ? "：" + targetName : "");
    case "invites": return "邀請連結" + (targetName ? "（" + targetName + "）" : "");
    case "system": return id === "siteSettings" ? "網站設定" : id === "backupStatus" ? "系統紀錄與備份"
      : id === "serviceImport" ? "補登服務紀錄" + (targetName ? "（" + targetName + "）" : "") : target;
    case "systemIntegrations": return id === "googleDrive" ? "雲端硬碟連線" : id === "googleSheetsExport" ? "報表試算表" : id === "lineMessaging" ? "LINE 機器人"
      : id === "dutyRecordFiles" ? "志工執勤紀錄表" + (targetName ? "：" + targetName : "") : target;
    default: return target;
  }
}

// ---------- system log spreadsheet in steps (R37) ----------

// R40: the archive's two collections hold long JSON texts (a year's service in one cell would pass the 50,000-character
// limit of a cell); they are in the backup files only
const LOG_COLLECTIONS = BACKUP_COLLECTIONS.filter((c) => c.id !== "auditLogs" && c.id !== "serviceHistory" && c.id !== "archiveYears");
const SETTINGS_HEADER: Cell[] = ["文件", "欄位", "說明", "內容"];
const AUDIT_HEADER: Cell[] = ["時間", "操作人", "動作", "對象"];
const LOG_TABS = [
  { title: "摘要", sheetId: 201, frozen: true },
  { title: "操作紀錄", sheetId: 202, frozen: true },
  ...LOG_COLLECTIONS.map((c, i) => ({ title: c.label, sheetId: 203 + i, frozen: true })),
];

type LogState = {
  id: string; by: string; startedAt: string;
  sheetId: string; url: string; created: boolean;
  phase: "data" | "audit" | "summary";
  /** data: collection being written (index into LOG_COLLECTIONS) and the last document ID written */
  c: number; after: string;
  /** columns of each data tab so far (a field seen later is added at the end; earlier rows leave it empty) */
  columns: Record<string, string[]>;
  counts: Record<string, number>;
  /** LINE ID -> [name, volunteer number], for the 操作人 and *By columns */
  people: Record<string, [string, string]>;
  /** "tasks/ID", "shifts/ID", "announcements/ID" -> readable name, for the 操作紀錄 targets */
  names: Record<string, string>;
  auditAfter: { value: string; id: string } | null;
  auditCount: number;
  privacy: string;
};

function peopleOf(state: LogState): People {
  return new Map(Object.entries(state.people).map(([sub, [name, code]]) => [sub, { name, code }]));
}

/** Columns of a data tab: on its first page the known fields first, then the others by name; later pages add any
 * new field at the end (so rows already written keep their places). */
export function growColumns(columns: string[], docs: Array<{ fields: Record<string, FsValue> }>): string[] {
  const keys = new Set<string>();
  for (const doc of docs) for (const key of Object.keys(doc.fields)) keys.add(key);
  const known = new Set(columns);
  const fresh = [...keys].filter((k) => !known.has(k)).sort();
  if (columns.length === 0) return [...FIRST_FIELDS.filter((k) => keys.has(k)), ...fresh.filter((k) => !FIRST_FIELDS.includes(k))];
  return [...columns, ...fresh];
}
function headerOf(columns: string[]): Cell[] {
  return ["文件 ID", ...columns.map((k) => FIELD_LABELS[k] ? FIELD_LABELS[k] + "（" + k + "）" : k)];
}

async function logStart(env: Env, ctx: FirestoreContext, sub: string): Promise<Response> {
  const now = new Date();
  const token = await driveToken(env, ctx);
  const { folderId } = await backupFolder(ctx, token);
  const status = fromFields((await getDocument(ctx, STATUS_PATH)).fields);
  const sheet = await ensureSpreadsheet(token, str(status.sheetId), str(status.sheetUrl), folderId, SHEET_NAME);
  await prepareTabs(token, sheet.id, LOG_TABS, sheet.created);
  await writeHeaders(token, sheet.id, [
    { title: "摘要", rows: [["項目", "內容"], ["同步中…", ""]] },
    { title: "操作紀錄", rows: [AUDIT_HEADER] },
    ...LOG_COLLECTIONS.map((c) => ({ title: c.label, rows: [c.id === "system" ? SETTINGS_HEADER : ["文件 ID"] as Cell[]] })),
  ], "RAW");
  // names for the 操作人 and *By columns (three small collections, only the fields needed)
  const [users, applications, volunteers] = await Promise.all([
    runQuery(ctx, "users", { select: ["displayName"], limit: 5000 }),
    runQuery(ctx, "volunteerApplications", { select: ["realName"], limit: 5000 }),
    runQuery(ctx, "volunteers", { select: ["realName", "volunteerCode"], limit: 5000 }),
  ]);
  const people: Record<string, [string, string]> = {};
  const text = (fields: Record<string, FsValue> | undefined, key: string) => str(plain(fields?.[key]));
  for (const doc of users) people[doc.id] = [text(doc.fields, "displayName"), ""];
  for (const doc of applications) people[doc.id] = [text(doc.fields, "realName") || people[doc.id]?.[0] || "", ""];
  for (const doc of volunteers) people[doc.id] = [text(doc.fields, "realName") || people[doc.id]?.[0] || "", text(doc.fields, "volunteerCode")];
  const state: LogState = {
    id: randomId(16), by: sub, startedAt: now.toISOString(), sheetId: sheet.id, url: sheet.url, created: sheet.created,
    phase: "data", c: 0, after: "", columns: {}, counts: {}, people, names: {}, auditAfter: null, auditCount: 0,
    privacy: privacyText(privacyOf({})),
  };
  // the spreadsheet is remembered at once, so a sync that stops half-way does not make another one next time
  const sheetFields = { sheetId: sheet.id, sheetUrl: sheet.url };
  await saveJob(ctx, "systemLog", state, null, [
    { update: { name: docName(ctx, STATUS_PATH), fields: toFields(sheetFields) }, updateMask: { fieldPaths: Object.keys(sheetFields) } },
  ]);
  return json({ job: state.id, total: LOG_COLLECTIONS.length + 2, url: sheet.url, created: sheet.created });
}

function privacyText(privacy: ReturnType<typeof privacyOf>): string {
  return privacy.version + (privacy.isDefault ? "（內建）" : "");
}

type SheetWrite = { title: string; header?: Cell[]; rows: Cell[][] };

/** One page of one kind of data. */
async function logDataStep(ctx: FirestoreContext, state: LogState): Promise<{ next: LogState; writes: SheetWrite[] }> {
  const collection = LOG_COLLECTIONS[state.c];
  const page = await readPage(ctx, collection.id, state.after);
  const people = peopleOf(state);
  const next: LogState = { ...state, counts: { ...state.counts }, columns: { ...state.columns }, names: { ...state.names } };
  const writes: SheetWrite[] = [];
  const text = (doc: RawDoc, key: string) => str(plain(doc.fields[key]));
  if (collection.id === "system") {
    const rows: Cell[][] = [];
    for (const doc of page.docs) {
      for (const key of Object.keys(doc.fields).sort()) rows.push([doc.id, key, settingLabel(key), cell(key, doc.fields[key], people)]);
      if (doc.id === "siteSettings") next.privacy = privacyText(privacyOf(fromFields(doc.fields)));
    }
    writes.push({ title: collection.label, rows });
  } else {
    const columns = growColumns(next.columns[collection.id] ?? [], page.docs);
    next.columns[collection.id] = columns;
    writes.push({ title: collection.label, rows: page.docs.map((doc) => [doc.id, ...columns.map((k) => (doc.fields[k] ? cell(k, doc.fields[k], people) : ""))]) });
    for (const doc of page.docs) {
      if (collection.id === "tasks") next.names["tasks/" + doc.id] = text(doc, "title");
      if (collection.id === "announcements") next.names["announcements/" + doc.id] = text(doc, "title");
      if (collection.id === "shifts") {
        const start = Date.parse(text(doc, "startAt"));
        next.names["shifts/" + doc.id] = (next.names["tasks/" + text(doc, "taskId")] ?? "") + (Number.isNaN(start) ? "" : " " + taipeiText(start));
      }
    }
  }
  next.counts[collection.id] = (next.counts[collection.id] ?? 0) + page.docs.length;
  if (page.done) {
    // the header is written last, when every field of this kind of data is known
    if (collection.id !== "system") writes[0].header = headerOf(next.columns[collection.id] ?? []);
    next.c += 1;
    next.after = "";
    if (next.c >= LOG_COLLECTIONS.length) next.phase = "audit";
  } else {
    next.after = page.last;
  }
  return { next, writes };
}

/** One page of the last 12 months of the audit log, newest first. */
async function logAuditStep(ctx: FirestoreContext, state: LogState): Promise<{ next: LogState; writes: SheetWrite[] }> {
  const since = new Date(Date.parse(state.startedAt) - 365 * 24 * 3600_000);
  const page = await runQueryPage(ctx, "auditLogs", {
    orderBy: "createdAt", direction: "DESCENDING", limit: PAGE_SIZE, after: state.auditAfter,
    filters: [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: since }],
  });
  const people = peopleOf(state);
  const names = new Map(Object.entries(state.names));
  const docs = page.map((row) => ({ id: row.id, fields: row.fields ?? {} }));
  const text = (doc: RawDoc, key: string) => str(plain(doc.fields[key]));
  const rows = docs.map((doc) => {
    const at = Date.parse(text(doc, "createdAt"));
    const action = text(doc, "action");
    return [Number.isNaN(at) ? "" : taipeiText(at), personText(people, text(doc, "actorSub")), ACTION_LABELS[action] ?? action,
      targetText(text(doc, "target"), text(doc, "targetSub"), people, names, text(doc, "targetName"))] as Cell[];
  });
  const next: LogState = { ...state, auditCount: state.auditCount + docs.length };
  if (docs.length < PAGE_SIZE) {
    next.phase = "summary";
  } else {
    const last = docs[docs.length - 1];
    next.auditAfter = { value: text(last, "createdAt"), id: last.id };
  }
  return { next, writes: [{ title: "操作紀錄", rows }] };
}

async function writeLog(env: Env, ctx: FirestoreContext, state: LogState, writes: SheetWrite[]): Promise<void> {
  if (!writes.some((w) => w.rows.length || w.header)) return;
  const token = await driveToken(env, ctx);
  for (const w of writes) if (w.rows.length) await appendRows(token, state.sheetId, w.title, w.rows, "RAW");
  const headers = writes.filter((w) => w.header).map((w) => ({ title: w.title, rows: [w.header!] }));
  if (headers.length) await writeHeaders(token, state.sheetId, headers, "RAW");
}

async function logSummary(env: Env, ctx: FirestoreContext, state: LogState, updateTime: string, sub: string): Promise<Response> {
  const now = new Date();
  const [statusDoc, integration] = await Promise.all([getDocument(ctx, STATUS_PATH), getDocument(ctx, INTEGRATION_PATH)]);
  const status = fromFields(statusDoc.fields);
  const drive = fromFields(integration.fields);
  const result = (kind: Kind) => {
    const at = ms(status[kind + "At"]);
    if (!at) return "尚未執行";
    const error = str(status[kind + "Error"]);
    return taipeiText(at) + (status[kind + "Ok"] === true ? "　成功：" + str(status[kind + "File"]) : "　失敗：" + (ERROR_LABELS[error] ?? error));
  };
  const driveText = drive.status === "connected" ? "已連線" : drive.status === "reauth_required" ? "需要重新連線" : "未連線";
  const summary: Cell[][] = [
    ["項目", "內容"],
    ["匯出時間", taipeiText(Date.parse(state.startedAt))],
    ["", ""],
    ["資料筆數", ""],
    ...LOG_COLLECTIONS.map((c) => [c.label, state.counts[c.id] ?? 0] as Cell[]),
    ["操作紀錄（最近 12 個月）", state.auditCount],
    ["", ""],
    ["目前個資告知版本", state.privacy],
    ["雲端硬碟連線狀態", driveText],
    ["上次自動備份", result("auto")],
    ["上次手動備份", result("manual")],
    ["", ""],
    ["說明", "這份試算表只供查看，每次同步會整個覆寫；要還原資料，請用同一個資料夾裡的 JSON 備份檔。"],
  ];
  const fields = { sheetId: state.sheetId, sheetUrl: state.url, sheetSyncedAt: now, sheetSyncedBy: sub };
  const token = await driveToken(env, ctx);
  await writeHeaders(token, state.sheetId, [{ title: "摘要", rows: summary }], "RAW");
  // the job ends with the status and the audit entry (only once, even if two pages asked at the same moment)
  try {
    await commit(ctx, [
      { ...deleteJobWrite(ctx, "systemLog"), currentDocument: { updateTime } },
      { update: { name: docName(ctx, STATUS_PATH), fields: toFields(fields) }, updateMask: { fieldPaths: Object.keys(fields) } },
      auditWrite(ctx, sub, "system_log_sync", STATUS_PATH, now),
    ]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) throw new JobConflict();
    throw error;
  }
  return json({ done: true, url: state.url, syncedAt: now.toISOString(), created: state.created, tabs: LOG_TABS.length, auditCount: state.auditCount });
}

async function logStep(env: Env, ctx: FirestoreContext, sub: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await loadJob<LogState>(ctx, "systemLog");
  const age = loaded ? Date.now() - Date.parse(loaded.state.startedAt) : Infinity;
  if (!loaded || loaded.state.id !== body.job || loaded.state.by !== sub || age < 0 || age > JOB_TTL_MS) return fail("SYNC_JOB_INVALID", 409);
  const state = loaded.state;
  if (state.phase === "summary") return await logSummary(env, ctx, state, loaded.updateTime, sub);
  const { next, writes } = state.phase === "data" ? await logDataStep(ctx, state) : await logAuditStep(ctx, state);
  // saved before writing, so a step that loses the race never writes the same rows twice; a failed write ends the job
  await saveJob(ctx, "systemLog", next, loaded.updateTime);
  try {
    await writeLog(env, ctx, next, writes);
  } catch (error) {
    try { await commit(ctx, [deleteJobWrite(ctx, "systemLog")]); } catch { /* the job expires after an hour anyway */ }
    throw error;
  }
  const label = next.phase === "data" ? LOG_COLLECTIONS[next.c].label : next.phase === "audit" ? "操作紀錄" : "摘要";
  return json({ done: false, index: next.phase === "data" ? next.c : LOG_COLLECTIONS.length + (next.phase === "audit" ? 0 : 1), total: LOG_COLLECTIONS.length + 2, label });
}

// ---------- routes ----------

export async function handleBackupRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/admin/backup/")) return null;
  const routes: Record<string, "GET" | "POST"> = {
    "/api/admin/backup/status": "GET",
    "/api/admin/backup/sheet/start": "POST",
    "/api/admin/backup/sheet/step": "POST",
    "/api/admin/backup/manual/start": "POST",
    "/api/admin/backup/manual/step": "POST",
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
    if (path === "/api/admin/backup/sheet/start") return await logStart(env, ctx, caller.userSub);
    if (path === "/api/admin/backup/manual/start") return await manualStart(env, ctx, caller.userSub);
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (path === "/api/admin/backup/sheet/step") return await logStep(env, ctx, caller.userSub, body);
    if (path === "/api/admin/backup/manual/step") return await manualStep(env, ctx, caller.userSub, body);
    return await manualFinish(env, ctx, caller.userSub, body);
  } catch (error) {
    if (error instanceof BackupError || error instanceof ExportError) return fail(error.code, error.status);
    if (error instanceof DriveFolderError) return fail(error.code, error.status);
    // R37: another step of the same job saved first
    if (error instanceof JobConflict) return fail("BUSY_TRY_AGAIN", 409);
    return fail("BACKUP_INTERNAL_ERROR", 500);
  }
}
