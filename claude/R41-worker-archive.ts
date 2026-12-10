import type { Env } from "./env";
import type { FirestoreContext, FsValue } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, runQueryPage, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DRIVE_UPLOAD_URL, DriveFolderError, INTEGRATION_PATH, ensureSubfolder, getDriveAccessToken } from "./drive";
import { auditWrite, checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { JobConflict, deleteJobWrite, loadJob, saveJob } from "./batchJobs";
import { kvGetBytes, kvPutBytes } from "./kv";
import { ExportError, appendRows, ensureSpreadsheet, prepareTabs, safeText, writeHeaders, type Cell } from "./sheets";
import { forgetServiceTotals, taipeiYearRange } from "./roster";
import { parseHistory, type ServiceYear } from "./scheduling";
import { DAYS, STATE_PATH, USER_DAYS } from "./photos";
import { KIND_LABEL, kindOf, type TaskKind } from "../src/taskKinds";

// R40 (2026-12-10, D-081): 年度封存 — once a year (in January) the super admin moves last year's service out of the
// live database, so the free Firestore quota is not used up by data that only grows. Super admin only, on 資料報表,
// in two halves that the page runs in steps (like the backup, R37):
//
// 1. 產生封存檔 (nothing is changed yet): the year's shifts (by start time, Taiwan time), their tasks, sign-ups, photo
//    upload records (by activity date), photo date summaries and audit entries are read; the raw documents go to a
//    JSON file and a readable spreadsheet in the Drive folder 「年度封存」. It stops with a list of what to fix first
//    when a task of that year is not 關閉封存, a task also has shifts in another year, or attendance is not marked.
// 2. 確認封存 (after the super admin has checked the files): archiveYears/{year} (the year's summary for admins) and
//    every volunteer's serviceHistory/{sub} (their own 歷年服務紀錄) are written, then the year's sign-ups, photo upload
//    records and date summaries, audit entries, shifts and tasks are deleted. Photo files stay in Drive. If the daily
//    quota runs out, the page continues the next day from where it stopped (batchJobs/annualArchive).
//
// - GET  /api/admin/archive                  admins: archived years (super admin also: years that can be archived, job)
// - GET  /api/admin/archive/years/{year}     admins: one year's summary (tasks, people and hours, photo folders)
// - POST /api/admin/archive/start            super admin: { year }
// - POST /api/admin/archive/step             super admin: { job } — the next step of either half
// - POST /api/admin/archive/confirm          super admin: { job } — starts the second half (only when the files are ready)
// - POST /api/admin/archive/cancel           super admin: { job } — drops a first half (never a second half)

const JOB = "annualArchive";
const YEARS = "archiveYears";
export const HISTORY = "serviceHistory";
const TAIPEI_MS = 8 * 3600_000;
const HOUR_MS = 3600_000;
const SHIFT_PAGE = 300;
const PAGE = 500;
const STEP_PAGES = 2;
const IN_LIMIT = 30;
const REG_QUERIES = 6;
const CROSS_QUERIES = 5;
const TASK_READS = 300;
const NAME_READS = 300;
const HISTORY_PEOPLE = 100;
const DELETE_MAX = 450;
const MAX_PIECES = 36;
const STATE_MAX_CHARS = 900_000;
const PIECE_TTL_SECONDS = 8 * 3600;
/** a first half that has not finished in this time starts again (its parts in KV expire) */
const BUILD_TTL_MS = 6 * HOUR_MS;
/** the files must be confirmed within a day, so nothing changes in between */
const READY_TTL_MS = 24 * HOUR_MS;
const PROBLEMS_SHOWN = 50;
const encoder = new TextEncoder();

type Values = ReturnType<typeof fromFields>;
type Phase = "shifts" | "tasks" | "cross" | "regs" | "photos" | "photoDays" | "audit" | "json" | "sheet" | "records"
  | "ready" | "blocked" | "history" | "delete" | "finish";
const BUILD_PHASES: Phase[] = ["shifts", "tasks", "cross", "regs", "photos", "photoDays", "audit", "json", "sheet", "records"];
const DELETE_STAGES = ["registrations", "photoUploads", "photoUserDays", "photoDays", "auditLogs", "shifts", "tasks"] as const;
const STAGE_LABEL: Record<(typeof DELETE_STAGES)[number], string> = {
  registrations: "登記紀錄", photoUploads: "照片上傳紀錄", photoUserDays: "照片日期統計（個人）", photoDays: "照片日期統計",
  auditLogs: "操作紀錄", shifts: "班次", tasks: "任務",
};
const PHASE_LABEL: Record<Phase, string> = {
  shifts: "讀取班次", tasks: "讀取任務", cross: "檢查跨年任務", regs: "讀取登記與出席", photos: "讀取照片上傳紀錄", photoDays: "讀取照片日期",
  audit: "讀取操作紀錄", json: "儲存封存檔（JSON）", sheet: "建立試算表", records: "寫入服務紀錄", ready: "封存檔已完成，等待確認",
  blocked: "需要先處理的事項", history: "寫入志工的歷年服務紀錄", delete: "刪除線上資料", finish: "完成",
};

/** R41 (D-082): present = every attendance; hours = service hours (值勤); trainingHours = 增能課程; events = 活動 attended */
type Counts = { tasks: number; shifts: number; registrations: number; present: number; hours: number; trainingHours: number; events: number; people: number; photos: number; photoDays: number; auditLogs: number };
type ShiftInfo = [taskId: string, startAt: string, endAt: string, status: string, location: string, hours: number, capacity: number | "", registered: number];
type TaskInfo = { title: string; location: string; status: string; kind: string };
/** count / hours: 值勤; R41: courses and events apart (an item's type comes from its task) */
type Person = { name: string; count: number; hours: number; trainingCount?: number; trainingHours?: number; eventCount?: number; items: Array<[date: string, task: string, hours: number]> };
type Cursor = { value: string; id: string; text?: boolean } | null;
export type ArchiveState = {
  id: string; by: string; year: string; startedAt: string; builtAt?: string; confirmedAt?: string;
  phase: Phase;
  /** JSON parts in KV, the collection whose "[" is open, whether a document was written in it */
  pieces: string[]; bytes: number; section: string; first: boolean;
  after: Cursor; index: number;
  shifts: Record<string, ShiftInfo>;
  taskIds: string[];
  tasks: Record<string, TaskInfo>;
  /** LINE sub -> name (from the roster, or the name saved at sign-up), times present, hours, [date, taskId, hours] */
  people: Record<string, Person>;
  absent: number;
  photoDays: Array<[date: string, folderId: string, count: number]>;
  problems: string[]; problemCount: number;
  counts: Counts;
  files?: { jsonId: string; jsonUrl: string; jsonName: string; sheetId: string; sheetUrl: string };
  stage?: number; deleted?: Record<string, number>;
};

export class ArchiveError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function num(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? value : 0; }
function ms(value: unknown): number | null { const t = typeof value === "string" ? Date.parse(value) : NaN; return Number.isNaN(t) ? null : t; }
function taipei(value: unknown): { date: string; time: string; dateTime: string } {
  const t = ms(value);
  if (t === null) return { date: "", time: "", dateTime: "" };
  const iso = new Date(t + TAIPEI_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16), dateTime: iso.slice(0, 10) + " " + iso.slice(11, 16) };
}
function stamp(now: Date): string {
  const iso = new Date(now.getTime() + TAIPEI_MS).toISOString();
  return iso.slice(0, 10).replace(/-/g, "") + "-" + iso.slice(11, 13) + iso.slice(14, 16);
}
const round1 = (n: number) => Math.round(n * 10) / 10;
function yearRange(year: string): { from: Date; to: Date; firstDay: string; lastDay: string } {
  const y = Number(year);
  return { from: new Date(Date.UTC(y, 0, 1) - TAIPEI_MS), to: new Date(Date.UTC(y + 1, 0, 1) - TAIPEI_MS), firstDay: year + "-01-01", lastDay: year + "-12-31" };
}
function hoursOf(shift: Values): number {
  const stored = num(shift.durationHours);
  if (stored >= 1) return stored;
  const start = ms(shift.startAt) ?? 0, end = ms(shift.endAt) ?? start;
  return Math.max(1, Math.round((end - start) / HOUR_MS));
}
const folderUrl = (id: string) => (id ? "https://drive.google.com/drive/folders/" + encodeURIComponent(id) : "");
function problem(state: ArchiveState, text: string): void {
  state.problemCount += 1;
  if (state.problems.length < PROBLEMS_SHOWN) state.problems.push(text);
}
function taskTitle(state: ArchiveState, taskId: string): string {
  return state.tasks[taskId]?.title || "（已刪除的任務）";
}
function emptyCounts(): Counts {
  return { tasks: 0, shifts: 0, registrations: 0, present: 0, hours: 0, trainingHours: 0, events: 0, people: 0, photos: 0, photoDays: 0, auditLogs: 0 };
}
const kindOfTask = (state: ArchiveState, taskId: string): TaskKind => kindOf(state.tasks[taskId]?.kind);
function clone(state: ArchiveState): ArchiveState {
  return JSON.parse(JSON.stringify(state)) as ArchiveState;
}

// ---------------------------------------------------------------- the JSON file, written in parts (KV)

/** Adds documents to the part being written: opens the collection's list first when another one is open. */
function emit(state: ArchiveState, out: string[], section: string, docs: Array<{ id: string; fields?: Record<string, FsValue> }>): void {
  if (state.section !== section) {
    out.push((state.section ? "]," : "") + JSON.stringify(section) + ":[");
    state.section = section;
    state.first = true;
  }
  for (const doc of docs) {
    out.push((state.first ? "" : ",") + JSON.stringify({ id: doc.id, fields: doc.fields ?? {} }));
    state.first = false;
  }
}
async function savePiece(env: Env, state: ArchiveState, out: string[]): Promise<void> {
  if (out.length === 0) return;
  if (state.pieces.length >= MAX_PIECES) throw new ArchiveError("ARCHIVE_TOO_LARGE", 507);
  const bytes = encoder.encode(out.join(""));
  // a random ending: a step that loses the race to save the job leaves its own part behind, never overwrites one
  const key = "archive:v1:" + state.id + ":" + state.pieces.length + ":" + randomId(8);
  if (!(await kvPutBytes(env, key, bytes, PIECE_TTL_SECONDS))) throw new ArchiveError("ARCHIVE_STORAGE_UNAVAILABLE", 503);
  state.pieces.push(key);
  state.bytes += bytes.length;
}

// ---------------------------------------------------------------- first half: reading and checking

async function shiftStep(ctx: FirestoreContext, state: ArchiveState, out: string[]): Promise<void> {
  const range = yearRange(state.year);
  for (let page = 0; page < STEP_PAGES && state.phase === "shifts"; page += 1) {
    const docs = await runQueryPage(ctx, "shifts", {
      orderBy: "startAt", limit: SHIFT_PAGE, after: state.after,
      filters: [{ field: "startAt", op: "GREATER_THAN_OR_EQUAL", value: range.from }, { field: "startAt", op: "LESS_THAN", value: range.to }],
    });
    emit(state, out, "shifts", docs);
    for (const doc of docs) {
      const s = fromFields(doc.fields);
      const taskId = str(s.taskId);
      state.shifts[doc.id] = [taskId, str(s.startAt), str(s.endAt), str(s.status), str(s.location), hoursOf(s),
        s.flexible === true && typeof s.capacity !== "number" ? "" : num(s.capacity), num(s.registeredCount)];
      if (taskId && !state.taskIds.includes(taskId)) state.taskIds.push(taskId);
    }
    state.counts.shifts += docs.length;
    if (docs.length < SHIFT_PAGE) { state.phase = "tasks"; state.after = null; state.index = 0; }
    else state.after = { value: str(fromFields(docs[docs.length - 1].fields).startAt), id: docs[docs.length - 1].id };
  }
}

async function taskStep(ctx: FirestoreContext, state: ArchiveState, out: string[]): Promise<void> {
  const ids = state.taskIds.slice(state.index, state.index + TASK_READS);
  for (let i = 0; i < ids.length; i += 100) {
    const docs = await batchGet(ctx, ids.slice(i, i + 100).map((id) => "tasks/" + id));
    const found: Array<{ id: string; fields?: Record<string, FsValue> }> = [];
    for (const id of ids.slice(i, i + 100)) {
      const doc = docs.get("tasks/" + id);
      if (!doc?.exists) continue;
      found.push({ id, fields: doc.fields });
      const t = fromFields(doc.fields);
      state.tasks[id] = { title: str(t.title), location: str(t.location), status: str(t.status), kind: str(t.kind) };
      if (t.status !== "closed") problem(state, "任務「" + str(t.title) + "」還沒有關閉封存（任務管理 → 關閉封存）");
    }
    emit(state, out, "tasks", found);
    state.counts.tasks += found.length;
  }
  if (ids.length === 0) emit(state, out, "tasks", []);
  state.index += ids.length;
  if (state.index >= state.taskIds.length) { state.phase = "cross"; state.index = 0; }
}

/** A task of this year with shifts in another year (made before R39's one-year rule) cannot be archived in part. */
async function crossStep(ctx: FirestoreContext, state: ArchiveState): Promise<void> {
  const range = yearRange(state.year);
  for (let q = 0; q < CROSS_QUERIES && state.index < state.taskIds.length; q += 1) {
    const chunk = state.taskIds.slice(state.index, state.index + IN_LIMIT);
    const docs = await runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "IN", value: chunk }], select: ["taskId", "startAt"], limit: 5000 });
    const other = new Map<string, Set<string>>();
    for (const doc of docs) {
      const s = fromFields(doc.fields);
      const at = ms(s.startAt);
      if (at === null || (at >= range.from.getTime() && at < range.to.getTime())) continue;
      const set = other.get(str(s.taskId)) ?? new Set<string>();
      set.add(taipei(s.startAt).date.slice(0, 4));
      other.set(str(s.taskId), set);
    }
    for (const [taskId, years] of other) {
      problem(state, "任務「" + taskTitle(state, taskId) + "」也有 " + [...years].sort().join("、") + " 年的班次（同一個任務的班次要在同一年，請把其他年份的班次移到另一個任務）");
    }
    state.index += chunk.length;
  }
  if (state.index >= state.taskIds.length) { state.phase = "regs"; state.index = 0; }
}

/** Sign-ups of the year's shifts: who served, how long, and attendance still to mark. Names from the roster. */
async function regStep(ctx: FirestoreContext, state: ArchiveState, out: string[]): Promise<void> {
  const ids = Object.keys(state.shifts).sort();
  const docs: Array<{ id: string; fields?: Record<string, FsValue> }> = [];
  for (let q = 0; q < REG_QUERIES && state.index < ids.length; q += 1) {
    const chunk = ids.slice(state.index, state.index + IN_LIMIT);
    docs.push(...await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "IN", value: chunk }], limit: 5000 }));
    state.index += chunk.length;
  }
  emit(state, out, "registrations", docs);
  state.counts.registrations += docs.length;
  const newSubs = new Set<string>();
  const pending = new Map<string, number>();
  const rows: Array<{ sub: string; shiftId: string; hours: number; savedName: string }> = [];
  for (const doc of docs) {
    const r = fromFields(doc.fields);
    const shift = state.shifts[str(r.shiftId)];
    if (!shift || r.status !== "active" || shift[3] === "cancelled") continue;
    if (r.attendance === "present") {
      const sub = str(r.volunteerSub);
      if (!sub) continue;
      rows.push({ sub, shiftId: str(r.shiftId), hours: num(r.serviceHours), savedName: str(r.realName) });
      if (!(sub in state.people)) newSubs.add(sub);
    } else if (r.attendance === "absent") {
      state.absent += 1;
    } else {
      pending.set(str(r.shiftId), (pending.get(str(r.shiftId)) ?? 0) + 1);
    }
  }
  const names = new Map<string, string>();
  const subs = [...newSubs];
  for (let i = 0; i < subs.length; i += NAME_READS) {
    const got = await batchGet(ctx, subs.slice(i, i + NAME_READS).map((sub) => "volunteers/" + sub));
    for (const sub of subs.slice(i, i + NAME_READS)) {
      const name = str(fromFields(got.get("volunteers/" + sub)?.fields).realName);
      if (name) names.set(sub, name);
    }
  }
  for (const row of rows) {
    const shift = state.shifts[row.shiftId];
    const person = state.people[row.sub] ?? { name: names.get(row.sub) || row.savedName || "（未知）", count: 0, hours: 0, items: [] };
    // R41 (D-082): by the task's type — 值勤 hours, 增能課程 training hours, 活動 times (no hours)
    const kind = kindOfTask(state, shift[0]);
    const hours = kind === "event" ? 0 : row.hours;
    if (kind === "event") {
      person.eventCount = (person.eventCount ?? 0) + 1;
      state.counts.events += 1;
    } else if (kind === "training") {
      person.trainingCount = (person.trainingCount ?? 0) + 1;
      person.trainingHours = round1((person.trainingHours ?? 0) + hours);
      state.counts.trainingHours = round1(state.counts.trainingHours + hours);
    } else {
      person.count += 1;
      person.hours = round1(person.hours + hours);
      state.counts.hours = round1(state.counts.hours + hours);
    }
    person.items.push([taipei(shift[1]).date, shift[0], hours]);
    state.people[row.sub] = person;
    state.counts.present += 1;
  }
  for (const [shiftId, n] of pending) {
    const shift = state.shifts[shiftId];
    problem(state, taipei(shift[1]).dateTime + "「" + taskTitle(state, shift[0]) + "」有 " + n + " 位還沒有確認出席（任務管理 → 出席）");
  }
  if (state.index >= ids.length) {
    state.counts.people = Object.keys(state.people).length;
    // nothing more is read when something has to be fixed first: the super admin starts again afterwards
    state.phase = state.problemCount > 0 ? "blocked" : "photos";
    state.index = 0;
    state.after = null;
  }
}

async function photoStep(ctx: FirestoreContext, state: ArchiveState, out: string[]): Promise<void> {
  const range = yearRange(state.year);
  for (let page = 0; page < STEP_PAGES && state.phase === "photos"; page += 1) {
    const docs = await runQueryPage(ctx, "photoUploads", {
      orderBy: "date", limit: PAGE, after: state.after,
      filters: [{ field: "date", op: "GREATER_THAN_OR_EQUAL", value: range.firstDay }, { field: "date", op: "LESS_THAN", value: String(Number(state.year) + 1) + "-01-01" }],
    });
    emit(state, out, "photoUploads", docs);
    state.counts.photos += docs.filter((doc) => fromFields(doc.fields).status === "completed").length;
    if (docs.length < PAGE) { state.phase = "photoDays"; state.after = null; }
    else state.after = { value: str(fromFields(docs[docs.length - 1].fields).date), id: docs[docs.length - 1].id, text: true };
  }
}

async function photoDayStep(ctx: FirestoreContext, state: ArchiveState, out: string[]): Promise<void> {
  const range = yearRange(state.year);
  const docs = await runQuery(ctx, DAYS, {
    filters: [{ field: "date", op: "GREATER_THAN_OR_EQUAL", value: range.firstDay }, { field: "date", op: "LESS_THAN", value: String(Number(state.year) + 1) + "-01-01" }],
    limit: 400,
  });
  emit(state, out, "photoDays", docs);
  state.photoDays = docs
    .map((doc) => { const d = fromFields(doc.fields); return [str(d.date) || doc.id, str(d.folderId), num(d.count)] as [string, string, number]; })
    .filter((d) => d[2] > 0)
    .sort((a, b) => a[0].localeCompare(b[0]));
  state.counts.photoDays = state.photoDays.length;
  state.phase = "audit";
  state.after = null;
}

async function auditStep(ctx: FirestoreContext, state: ArchiveState, out: string[]): Promise<void> {
  const range = yearRange(state.year);
  for (let page = 0; page < STEP_PAGES && state.phase === "audit"; page += 1) {
    const docs = await runQueryPage(ctx, "auditLogs", {
      orderBy: "createdAt", limit: PAGE, after: state.after,
      filters: [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: range.from }, { field: "createdAt", op: "LESS_THAN", value: range.to }],
    });
    emit(state, out, "auditLogs", docs);
    state.counts.auditLogs += docs.length;
    if (docs.length < PAGE) {
      state.after = null;
      const c = state.counts;
      if (c.shifts + c.photos + c.photoDays + c.auditLogs === 0) {
        problem(state, state.year + " 年沒有可以封存的資料");
        state.phase = "blocked";
      } else {
        state.phase = "json";
      }
    } else {
      state.after = { value: str(fromFields(docs[docs.length - 1].fields).createdAt), id: docs[docs.length - 1].id };
    }
  }
}

// ---------------------------------------------------------------- first half: the files in Drive

async function driveToken(env: Env, ctx: FirestoreContext): Promise<string> {
  try { return await getDriveAccessToken(env, ctx); }
  catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "DRIVE_NOT_CONNECTED" || code === "DRIVE_REAUTH_REQUIRED") throw new ArchiveError(code, 409);
    throw new ArchiveError("DRIVE_TOKEN_REFRESH_FAILED", 502);
  }
}
async function archiveFolder(ctx: FirestoreContext, token: string): Promise<string> {
  try { return await ensureSubfolder(ctx, token, "archive"); }
  catch (error) {
    if (error instanceof DriveFolderError) throw new ArchiveError(error.code, error.status);
    throw error;
  }
}

const NOTE = "每筆文件的 fields 是 Firestore REST API 的原始格式（數字、時間未轉換）；這一年的資料在網站上已刪除，只保存在這個檔案和同名試算表。照片檔案仍在「照片」資料夾。";
async function jsonStep(env: Env, ctx: FirestoreContext, state: ArchiveState): Promise<void> {
  const pieces = await Promise.all(state.pieces.map((key) => kvGetBytes(env, key)));
  // a part written moments ago in another Cloudflare location may not be visible yet: the page asks again shortly
  if (pieces.some((piece) => piece === null)) throw new ArchiveError("ARCHIVE_TEMP_MISSING", 503);
  const head = '{"format":"volunteer-flow-sync-annual-archive","version":1,"year":' + JSON.stringify(state.year) +
    ',"createdAt":' + JSON.stringify(state.startedAt) + ',"note":' + JSON.stringify(NOTE) + ',"collections":{';
  const tail = (state.section ? "]" : "") + '},"counts":' + JSON.stringify(state.counts) + "}";
  const body = new Blob([head, ...(pieces as ArrayBuffer[]), tail], { type: "application/json" });
  const token = await driveToken(env, ctx);
  const folderId = await archiveFolder(ctx, token);
  const name = state.year + "年度封存資料-" + stamp(new Date()) + ".json";
  const start = await fetch(DRIVE_UPLOAD_URL + "?uploadType=resumable&fields=id,webViewLink", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "application/json" },
    body: JSON.stringify({ name, parents: [folderId], mimeType: "application/json", appProperties: { vfsArchive: state.year } }),
  });
  if (start.status === 404) throw new ArchiveError("DRIVE_FOLDER_MISSING", 409);
  if (start.status === 403 && /storageQuotaExceeded/.test(await start.text().catch(() => ""))) throw new ArchiveError("DRIVE_STORAGE_FULL", 507);
  const location = start.headers.get("Location");
  if (!start.ok || !location) throw new ArchiveError("ARCHIVE_UPLOAD_FAILED", 502);
  const put = await fetch(location, { method: "PUT", headers: { "Content-Type": "application/json" }, body });
  if (!put.ok) throw new ArchiveError("ARCHIVE_UPLOAD_FAILED", 502);
  const file = await put.json() as { id?: string; webViewLink?: string };
  if (!file.id) throw new ArchiveError("ARCHIVE_UPLOAD_FAILED", 502);
  state.files = { jsonId: file.id, jsonUrl: file.webViewLink ?? "https://drive.google.com/file/d/" + encodeURIComponent(file.id) + "/view", jsonName: name, sheetId: "", sheetUrl: "" };
  state.phase = "sheet";
}

const SHIFT_STATUS: Record<string, string> = { open: "開放登記", closed: "停止登記", cancelled: "已取消" };
const ARCHIVE_TABS = [
  { title: "說明", sheetId: 201, frozen: false },
  { title: "任務", sheetId: 202, frozen: true },
  { title: "班次", sheetId: 203, frozen: true },
  { title: "服務紀錄", sheetId: 204, frozen: true },
  { title: "志工時數", sheetId: 205, frozen: true },
  { title: "照片日期", sheetId: 206, frozen: true },
];
const TASK_HEADER: Cell[] = ["任務", "任務類型", "地點", "第一天", "最後一天", "班次數", "出席人數", "出席人次", "時數（值勤＝服務時數、增能課程＝訓練時數）"];
const SHIFT_HEADER: Cell[] = ["日期", "開始時間", "結束時間", "任務", "地點", "時間長度（小時）", "名額", "已登記", "班次狀態"];
const RECORD_HEADER: Cell[] = ["日期", "任務", "任務類型", "志工姓名", "時數"];
const PEOPLE_HEADER: Cell[] = ["志工姓名", "值勤出席次數", "服務時數", "增能課程次數", "訓練時數", "活動次數"];
const PHOTO_HEADER: Cell[] = ["活動日期", "檔案數", "雲端資料夾"];

/** R41: kind is the task's type label (固定班次／彈性時段／增能課程／活動); an event's hours are 0 */
export type TaskSummary = { title: string; kind: string; location: string; first: string; last: string; shifts: number; people: number; times: number; hours: number; attendees: Array<[name: string, count: number, hours: number]> };
/** The year's tasks with their dates, shifts, attendees and hours (the 年度摘要 admins see after the archive). */
export function taskSummaries(state: ArchiveState): TaskSummary[] {
  const byTask = new Map<string, TaskSummary & { subs: Map<string, [string, number, number]> }>();
  for (const [, shift] of Object.entries(state.shifts)) {
    const [taskId, startAt, , status, location] = shift;
    const date = taipei(startAt).date;
    const t = byTask.get(taskId) ?? { title: taskTitle(state, taskId), kind: KIND_LABEL[kindOfTask(state, taskId)], location: state.tasks[taskId]?.location || location, first: date, last: date,
      shifts: 0, people: 0, times: 0, hours: 0, attendees: [], subs: new Map() };
    if (status !== "cancelled") t.shifts += 1;
    if (date < t.first) t.first = date;
    if (date > t.last) t.last = date;
    if (!t.location && location) t.location = location;
    byTask.set(taskId, t);
  }
  for (const [sub, person] of Object.entries(state.people)) {
    for (const [, taskId, hours] of person.items) {
      const t = byTask.get(taskId);
      if (!t) continue;
      const a = t.subs.get(sub) ?? [person.name, 0, 0];
      a[1] += 1; a[2] = round1(a[2] + hours);
      t.subs.set(sub, a);
      t.times += 1;
      t.hours = round1(t.hours + hours);
    }
  }
  return [...byTask.values()]
    .map(({ subs, ...t }) => ({ ...t, people: subs.size, attendees: [...subs.values()].sort((a, b) => a[0].localeCompare(b[0], "zh-Hant")) }))
    .sort((a, b) => a.first.localeCompare(b.first) || a.title.localeCompare(b.title, "zh-Hant"));
}

async function sheetStep(env: Env, ctx: FirestoreContext, state: ArchiveState): Promise<void> {
  const token = await driveToken(env, ctx);
  const folderId = await archiveFolder(ctx, token);
  try {
    const sheet = await ensureSpreadsheet(token, "", "", folderId, state.year + "年度服務紀錄");
    await prepareTabs(token, sheet.id, ARCHIVE_TABS, true);
    const shifts = Object.values(state.shifts).sort((a, b) => a[1].localeCompare(b[1]));
    await writeHeaders(token, sheet.id, [
      { title: "說明", rows: [
        [state.year + " 年度服務紀錄（年度封存）"],
        ["產生時間（台灣時間）", taipei(new Date().toISOString()).dateTime],
        ["任務", state.counts.tasks], ["班次", state.counts.shifts], ["出席人次（全部類型）", state.counts.present], ["服務時數（值勤）", state.counts.hours],
        ["訓練時數（增能課程）", state.counts.trainingHours], ["活動出席人次", state.counts.events],
        ["志工人數", state.counts.people], ["照片與影片", state.counts.photos], ["操作紀錄", state.counts.auditLogs],
        [""],
        ["一年是 1 月 1 日到 12 月 31 日（台灣時間），以班次的開始時間決定年份；時數只計算管理員標記「出席」的登記。"],
        ["增能課程的出席記為訓練時數、活動只記次數，都不算進服務時數。"],
        ["完整的原始資料在同一個資料夾的 JSON 檔：" + (state.files?.jsonName ?? "")],
      ] },
      { title: "任務", rows: [TASK_HEADER] },
      { title: "班次", rows: [SHIFT_HEADER] },
      { title: "照片日期", rows: [PHOTO_HEADER] },
    ]);
    await appendRows(token, sheet.id, "任務", taskSummaries(state).map((t) => [safeText(t.title), t.kind, safeText(t.location), t.first, t.last, t.shifts, t.people, t.times, t.hours]));
    await appendRows(token, sheet.id, "班次", shifts.map(([taskId, startAt, endAt, status, location, hours, capacity, registered]) => [
      taipei(startAt).date, taipei(startAt).time, taipei(endAt).time, safeText(taskTitle(state, taskId)), safeText(location || state.tasks[taskId]?.location),
      hours, capacity === "" ? "不限" : capacity, registered, SHIFT_STATUS[status] ?? "",
    ]));
    await appendRows(token, sheet.id, "照片日期", state.photoDays.map(([date, folder, count]) => [date, count, folderUrl(folder)]));
    if (state.files) { state.files.sheetId = sheet.id; state.files.sheetUrl = sheet.url; }
  } catch (error) {
    if (error instanceof ExportError) throw new ArchiveError(error.code, error.status);
    throw error;
  }
  state.phase = "records";
}

async function recordStep(env: Env, ctx: FirestoreContext, state: ArchiveState): Promise<void> {
  const token = await driveToken(env, ctx);
  const people = Object.values(state.people).sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  const records: Cell[][] = [];
  for (const person of people) {
    for (const [date, taskId, hours] of [...person.items].sort((a, b) => a[0].localeCompare(b[0]))) {
      const kind = kindOfTask(state, taskId);
      records.push([date, safeText(taskTitle(state, taskId)), KIND_LABEL[kind], safeText(person.name), kind === "event" ? "" : hours]);
    }
  }
  records.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  try {
    // written from A1 with the header (not appended), so the same step run again writes the same rows
    await writeHeaders(token, state.files!.sheetId, [
      { title: "服務紀錄", rows: [RECORD_HEADER, ...records] },
      { title: "志工時數", rows: [PEOPLE_HEADER, ...people.map((p) => [safeText(p.name), p.count, p.hours, p.trainingCount ?? 0, p.trainingHours ?? 0, p.eventCount ?? 0])] },
    ]);
  } catch (error) {
    if (error instanceof ExportError) throw new ArchiveError(error.code, error.status);
    throw error;
  }
  state.phase = "ready";
  state.builtAt = new Date().toISOString();
}

// ---------------------------------------------------------------- second half: history, then deleting

/** What a volunteer sees for this year in 歷年服務紀錄 (newest first). */
function yearOfPerson(state: ArchiveState, person: Person): ServiceYear {
  // R41: an item's fourth value is its type when it is a course or an event
  const items = [...person.items].sort((a, b) => b[0].localeCompare(a[0])).map(([date, taskId, hours]): ServiceYear["items"][number] => {
    const kind = kindOfTask(state, taskId);
    return kind === "training" || kind === "event" ? [date, taskTitle(state, taskId), hours, kind] : [date, taskTitle(state, taskId), hours];
  });
  return {
    year: state.year, count: person.count, hours: person.hours,
    ...(person.trainingCount ? { trainingCount: person.trainingCount, trainingHours: person.trainingHours ?? 0 } : {}),
    ...(person.eventCount ? { eventCount: person.eventCount } : {}),
    items,
  };
}
/** Adds (or replaces) one year in a volunteer's history; running it twice gives the same result. */
export function mergeHistory(raw: unknown, entry: ServiceYear): string {
  const years = parseHistory(raw).filter((y) => y.year !== entry.year);
  years.push(entry);
  years.sort((a, b) => b.year.localeCompare(a.year));
  return JSON.stringify(years);
}

async function historyStep(ctx: FirestoreContext, state: ArchiveState): Promise<void> {
  const subs = Object.keys(state.people).sort();
  const chunk = subs.slice(state.index, state.index + HISTORY_PEOPLE);
  if (chunk.length) {
    const docs = await batchGet(ctx, chunk.map((sub) => HISTORY + "/" + sub));
    const now = new Date();
    await commit(ctx, chunk.map((sub) => ({
      update: { name: docName(ctx, HISTORY + "/" + sub), fields: toFields({
        years: mergeHistory(fromFields(docs.get(HISTORY + "/" + sub)?.fields).years, yearOfPerson(state, state.people[sub])), updatedAt: now,
      }) },
    })));
  }
  state.index += chunk.length;
  if (state.index >= subs.length) { state.phase = "delete"; state.stage = 0; state.index = 0; state.deleted = {}; }
}

/** Up to DELETE_MAX documents of the current kind are deleted per step; a step that finds fewer moves on. */
async function deleteStep(ctx: FirestoreContext, state: ArchiveState): Promise<void> {
  const range = yearRange(state.year);
  const nextYearDay = String(Number(state.year) + 1) + "-01-01";
  const stage = DELETE_STAGES[state.stage ?? 0];
  let paths: string[] = [];
  let finished = false;
  if (stage === "registrations") {
    const ids = Object.keys(state.shifts).sort();
    while (state.index < ids.length && paths.length < DELETE_MAX - 150) {
      const chunk = ids.slice(state.index, state.index + IN_LIMIT);
      const docs = await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "IN", value: chunk }], select: ["shiftId"], limit: 5000 });
      paths.push(...docs.map((doc) => "registrations/" + doc.id));
      state.index += chunk.length;
    }
    finished = state.index >= ids.length;
  } else if (stage === "shifts" || stage === "tasks") {
    const ids = stage === "shifts" ? Object.keys(state.shifts).sort() : [...state.taskIds].sort();
    paths = ids.slice(state.index, state.index + DELETE_MAX).map((id) => stage + "/" + id);
    state.index += paths.length;
    finished = state.index >= ids.length;
  } else {
    const filters = stage === "auditLogs"
      ? [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL" as const, value: range.from }, { field: "createdAt", op: "LESS_THAN" as const, value: range.to }]
      : [{ field: "date", op: "GREATER_THAN_OR_EQUAL" as const, value: range.firstDay }, { field: "date", op: "LESS_THAN" as const, value: nextYearDay }];
    const collection = stage === "photoUserDays" ? USER_DAYS : stage === "photoDays" ? DAYS : stage;
    const docs = await runQuery(ctx, collection, { filters, select: [stage === "auditLogs" ? "createdAt" : "date"], limit: DELETE_MAX });
    paths = docs.map((doc) => collection + "/" + doc.id);
    finished = docs.length < DELETE_MAX;
  }
  for (let i = 0; i < paths.length; i += DELETE_MAX) {
    await commit(ctx, paths.slice(i, i + DELETE_MAX).map((path) => ({ delete: docName(ctx, path) })));
  }
  state.deleted = { ...state.deleted, [stage]: (state.deleted?.[stage] ?? 0) + paths.length };
  if (finished) {
    state.stage = (state.stage ?? 0) + 1;
    state.index = 0;
    if (state.stage >= DELETE_STAGES.length) state.phase = "finish";
  }
}

// ---------------------------------------------------------------- summary kept for admins

/** archiveYears/{year}: the summary (one JSON text, so reading a year costs one read) and the links to the files. */
function yearDocument(state: ArchiveState, status: "archiving" | "done", now: Date): Record<string, string | number | Date> {
  const summary = {
    year: state.year, counts: state.counts,
    tasks: taskSummaries(state),
    photoDays: state.photoDays.map(([date, folder, count]) => [date, count, folderUrl(folder)]),
  };
  return {
    year: state.year, status, summary: JSON.stringify(summary),
    tasks: state.counts.tasks, shifts: state.counts.shifts, present: state.counts.present, hours: state.counts.hours,
    trainingHours: state.counts.trainingHours, events: state.counts.events,
    people: state.counts.people, photos: state.counts.photos, auditLogs: state.counts.auditLogs,
    jsonUrl: state.files?.jsonUrl ?? "", sheetUrl: state.files?.sheetUrl ?? "", archivedAt: now,
  };
}

// ---------------------------------------------------------------- requests

function view(state: ArchiveState | null) {
  if (!state) return null;
  const building = BUILD_PHASES.includes(state.phase);
  const age = Date.now() - Date.parse(state.startedAt);
  const readyAge = state.builtAt ? Date.now() - Date.parse(state.builtAt) : 0;
  return {
    id: state.id, year: state.year, phase: state.phase, label: PHASE_LABEL[state.phase],
    expired: (building && age > BUILD_TTL_MS) || (state.phase === "ready" && readyAge > READY_TTL_MS),
    second: state.phase === "history" || state.phase === "delete" || state.phase === "finish",
    counts: state.counts, problems: state.problems, problemCount: state.problemCount,
    files: state.files ? { jsonUrl: state.files.jsonUrl, jsonName: state.files.jsonName, sheetUrl: state.files.sheetUrl } : null,
    deleteLabel: state.phase === "delete" ? STAGE_LABEL[DELETE_STAGES[state.stage ?? 0]] : null,
    deleted: state.deleted ?? null,
    startedAt: state.startedAt, builtAt: state.builtAt ?? null,
  };
}

async function status(ctx: FirestoreContext, superAdmin: boolean): Promise<Response> {
  const current = taipeiYearRange().year;
  const [years, job, earliest] = await Promise.all([
    runQuery(ctx, YEARS, { select: ["year", "status", "tasks", "shifts", "present", "hours", "trainingHours", "events", "people", "photos", "auditLogs", "jsonUrl", "sheetUrl", "archivedAt", "doneAt"], limit: 100 }),
    superAdmin ? loadJob<ArchiveState>(ctx, JOB) : Promise.resolve(null),
    superAdmin ? runQueryPage(ctx, "shifts", { orderBy: "startAt", limit: 1, select: ["startAt"] }) : Promise.resolve([]),
  ]);
  const list = years.map((doc) => {
    const y = fromFields(doc.fields);
    return { year: str(y.year) || doc.id, status: y.status === "done" ? "done" : "archiving", tasks: num(y.tasks), shifts: num(y.shifts), present: num(y.present), hours: num(y.hours),
      trainingHours: num(y.trainingHours), events: num(y.events),
      people: num(y.people), photos: num(y.photos), auditLogs: num(y.auditLogs), jsonUrl: str(y.jsonUrl) || null, sheetUrl: str(y.sheetUrl) || null,
      archivedAt: y.archivedAt ?? null, doneAt: y.doneAt ?? null };
  }).sort((a, b) => b.year.localeCompare(a.year));
  const done = new Set(list.filter((y) => y.status === "done").map((y) => y.year));
  // years before this one that still have shifts online (the oldest shift tells where to start), oldest first
  const first = earliest.length ? taipei(fromFields(earliest[0].fields).startAt).date.slice(0, 4) : "";
  const candidates: string[] = [];
  if (superAdmin) {
    const from = first ? Number(first) : Number(current) - 1;
    for (let y = Math.max(from, Number(current) - 10); y < Number(current); y += 1) if (!done.has(String(y))) candidates.push(String(y));
  }
  return json({ currentYear: current, years: list, ...(superAdmin ? { candidates, job: view(job?.state ?? null) } : {}) });
}

async function yearSummary(ctx: FirestoreContext, year: string): Promise<Response> {
  const doc = await getDocument(ctx, YEARS + "/" + year);
  const y = fromFields(doc.fields);
  if (!doc.exists || typeof y.summary !== "string") return fail("NOT_FOUND", 404);
  // the summary is passed on as it was stored (no need to read it here)
  return new Response('{"year":' + JSON.stringify(year) + ',"status":' + JSON.stringify(y.status === "done" ? "done" : "archiving") +
    ',"jsonUrl":' + JSON.stringify(str(y.jsonUrl)) + ',"sheetUrl":' + JSON.stringify(str(y.sheetUrl)) + ',"summary":' + y.summary + "}",
    { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

async function start(env: Env, ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const year = typeof body.year === "string" ? body.year : "";
  const current = taipeiYearRange().year;
  if (!/^\d{4}$/.test(year) || Number(year) < 2000 || year >= current) return fail("ARCHIVE_YEAR_INVALID", 400);
  const [integration, existing, loaded] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, YEARS + "/" + year), loadJob<ArchiveState>(ctx, JOB)]);
  const drive = fromFields(integration.fields);
  if (drive.status !== "connected" || !str(drive.folderId)) return fail(drive.status === "reauth_required" ? "DRIVE_REAUTH_REQUIRED" : "DRIVE_NOT_CONNECTED", 409);
  if (!env.VFS_CACHE) return fail("ARCHIVE_STORAGE_UNAVAILABLE", 503);
  if (fromFields(existing.fields).status === "done") return fail("ARCHIVE_ALREADY_DONE", 409);
  const old = view(loaded?.state ?? null);
  // the second half of an archive is never dropped: it must be finished first (it continues where it stopped)
  if (old && old.second) return fail("ARCHIVE_IN_PROGRESS", 409, { year: old.year });
  // a year whose second half started but whose job is gone (batchJobs deleted by hand): part of its data is already
  // deleted, so reading it again would give volunteers an incomplete year; the JSON file in Drive has all of it
  if (existing.exists) return fail("ARCHIVE_STATE_MISSING", 409, { year });
  const now = new Date();
  const state: ArchiveState = {
    id: randomId(16), by: actor, year, startedAt: now.toISOString(), phase: "shifts",
    pieces: [], bytes: 0, section: "", first: true, after: null, index: 0,
    shifts: {}, taskIds: [], tasks: {}, people: {}, absent: 0, photoDays: [], problems: [], problemCount: 0, counts: emptyCounts(),
  };
  await saveJob(ctx, JOB, state, null);
  return json({ job: state.id, ...view(state) });
}

async function load(ctx: FirestoreContext, actor: string, body: Record<string, unknown>) {
  const loaded = await loadJob<ArchiveState>(ctx, JOB);
  if (!loaded || loaded.state.id !== body.job) throw new ArchiveError("ARCHIVE_JOB_INVALID", 409);
  const v = view(loaded.state)!;
  // R40: any super admin may continue the second half (it must not stop half-way); the first half is the starter's
  if (!v.second && loaded.state.by !== actor) throw new ArchiveError("ARCHIVE_JOB_INVALID", 409);
  if (v.expired) throw new ArchiveError("ARCHIVE_EXPIRED", 409);
  return loaded;
}

function checkSize(state: ArchiveState): void {
  if (JSON.stringify(state).length > STATE_MAX_CHARS) throw new ArchiveError("ARCHIVE_TOO_LARGE", 507);
}

async function step(env: Env, ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await load(ctx, actor, body);
  const state = clone(loaded.state);
  const now = new Date();
  const extra: Array<Record<string, unknown>> = [];
  switch (state.phase) {
    case "ready": case "blocked": return json({ done: true, ...view(state) });
    case "json": await jsonStep(env, ctx, state); break;
    case "sheet": await sheetStep(env, ctx, state); break;
    case "records": {
      await recordStep(env, ctx, state);
      extra.push(auditWrite(ctx, actor, "annual_archive_build", YEARS + "/" + state.year, now));
      break;
    }
    case "history": await historyStep(ctx, state); break;
    case "delete": await deleteStep(ctx, state); break;
    case "finish": {
      // the year's summary is marked done, the photo summaries are rebuilt from the uploads left (photos.ts), the job ends
      await commit(ctx, [
        { ...deleteJobWrite(ctx, JOB), currentDocument: { updateTime: loaded.updateTime } },
        { update: { name: docName(ctx, YEARS + "/" + state.year), fields: toFields({ status: "done", doneAt: now }) }, updateMask: { fieldPaths: ["status", "doneAt"] } },
        { delete: docName(ctx, STATE_PATH) },
        auditWrite(ctx, actor, "annual_archive_done", YEARS + "/" + state.year, now),
      ]).catch((error) => {
        if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) throw new JobConflict();
        throw error;
      });
      await forgetServiceTotals(env);
      return json({ done: true, finished: true, year: state.year, deleted: state.deleted ?? {}, counts: state.counts });
    }
    default: {
      // reading: one part of the JSON file per step
      const out: string[] = [];
      if (state.phase === "shifts") await shiftStep(ctx, state, out);
      else if (state.phase === "tasks") await taskStep(ctx, state, out);
      else if (state.phase === "cross") await crossStep(ctx, state);
      else if (state.phase === "regs") await regStep(ctx, state, out);
      else if (state.phase === "photos") await photoStep(ctx, state, out);
      else if (state.phase === "photoDays") await photoDayStep(ctx, state, out);
      else if (state.phase === "audit") await auditStep(ctx, state, out);
      await savePiece(env, state, out);
    }
  }
  checkSize(state);
  await saveJob(ctx, JOB, state, loaded.updateTime, extra);
  const v = view(state)!;
  // (the steps above change the phase; TypeScript only sees the switch)
  const phase = state.phase as Phase;
  return json({ done: phase === "ready" || phase === "blocked", ...v });
}

async function confirm(ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await load(ctx, actor, body);
  if (loaded.state.phase !== "ready") return fail("ARCHIVE_NOT_READY", 409);
  const now = new Date();
  const state: ArchiveState = { ...clone(loaded.state), phase: "history", index: 0, confirmedAt: now.toISOString() };
  // the summary is written first, so admins can read the year while (and after) its online data is deleted
  await saveJob(ctx, JOB, state, loaded.updateTime, [
    { update: { name: docName(ctx, YEARS + "/" + state.year), fields: toFields(yearDocument(state, "archiving", now)) } },
    auditWrite(ctx, actor, "annual_archive_confirm", YEARS + "/" + state.year, now),
  ]);
  return json({ ...view(state) });
}

async function cancel(ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await loadJob<ArchiveState>(ctx, JOB);
  if (!loaded || loaded.state.id !== body.job) return fail("ARCHIVE_JOB_INVALID", 409);
  if (view(loaded.state)!.second) return fail("ARCHIVE_IN_PROGRESS", 409);
  await commit(ctx, [{ ...deleteJobWrite(ctx, JOB), currentDocument: { updateTime: loaded.updateTime } },
    auditWrite(ctx, actor, "annual_archive_cancel", YEARS + "/" + loaded.state.year, new Date())]);
  return json({ cancelled: true });
}

export async function handleArchiveRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/api/admin/archive" && !path.startsWith("/api/admin/archive/")) return null;
  const yearMatch = /^\/api\/admin\/archive\/years\/(\d{4})$/.exec(path);
  const route = yearMatch ? "year" : ({ "/api/admin/archive": "status", "/api/admin/archive/start": "start", "/api/admin/archive/step": "step",
    "/api/admin/archive/confirm": "confirm", "/api/admin/archive/cancel": "cancel" } as Record<string, string>)[path];
  if (!route) return fail("NOT_FOUND", 404);
  if (request.method !== (route === "status" || route === "year" ? "GET" : "POST")) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    const superAdmin = caller.adminRole === "super_admin";
    if (route === "status") return await status(ctx, superAdmin);
    if (route === "year") return await yearSummary(ctx, yearMatch![1]);
    if (!superAdmin) return fail("FORBIDDEN", 403);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (route === "start") return await start(env, ctx, caller.userSub, body);
    if (route === "confirm") return await confirm(ctx, caller.userSub, body);
    if (route === "cancel") return await cancel(ctx, caller.userSub, body);
    return await step(env, ctx, caller.userSub, body);
  } catch (error) {
    if (error instanceof JobConflict) return fail("BUSY_TRY_AGAIN", 409);
    if (error instanceof ArchiveError) return fail(error.code, error.status);
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("BUSY_TRY_AGAIN", 409);
    // a used-up daily quota becomes 503 DB_QUOTA_EXCEEDED in index.ts; the page continues the next day
    return fail("ARCHIVE_INTERNAL_ERROR", 500);
  }
}
