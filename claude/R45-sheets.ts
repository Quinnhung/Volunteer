import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, runQueryPage, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DRIVE_FILES_URL, DriveFolderError, INTEGRATION_PATH, ensureSubfolder, getDriveAccessToken } from "./drive";
import { auditWrite, checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { JobConflict, deleteJobWrite, loadJob, saveJob } from "./batchJobs";
import { overOf } from "./scheduling";

// R13 (2026-12-04): export data to one Google Sheets spreadsheet in the connected Drive folder.
// Each sync overwrites six tabs (說明, 志工名冊, 登記紀錄, 服務時數, 任務班次, R14: 照片上傳); any other tab the owner adds
// for their own reports (formulas, pivot tables) is left untouched. Uses the existing drive.file connection,
// so the app can only touch the spreadsheet it created. Requires the Google Sheets API to be enabled.
// R24: the spreadsheet lives in the "報表" subfolder of the main folder; one made earlier in the main folder is moved there.
// R37: written in steps (see "the report is written in steps" below).

const SHEETS_URL = "https://sheets.googleapis.com/v4/spreadsheets";
const EXPORT_PATH = "systemIntegrations/googleSheetsExport";
const SPREADSHEET_NAME = "Volunteer Flow Sync 資料";
const TAIPEI_MS = 8 * 3600_000;
const HOUR_MS = 3600_000;

type Values = Record<string, string | number | boolean | null>;
export type Cell = string | number;
export type Tab = { title: string; sheetId: number; frozen: boolean; rows: Cell[][] };

function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function num(value: unknown): number { return typeof value === "number" ? value : 0; }
function ms(value: unknown): number | null { const t = typeof value === "string" ? Date.parse(value) : NaN; return Number.isNaN(t) ? null : t; }

/** Text from people (names, titles, places) must never be read as a formula. */
export function safeText(value: unknown): string {
  const text = str(value);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}
function taipei(value: unknown): { date: string; time: string; month: string; dateTime: string } {
  const t = ms(value);
  if (t === null) return { date: "", time: "", month: "", dateTime: "" };
  const iso = new Date(t + TAIPEI_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16), month: "'" + iso.slice(0, 7), dateTime: iso.slice(0, 10) + " " + iso.slice(11, 16) };
}
function durationsOf(shift: Values): { min: number; max: number | "" } {
  const stored = num(shift.durationHours);
  if (Number.isInteger(stored) && stored >= 1) {
    const max = num(shift.durationMaxHours);
    return { min: stored, max: Number.isInteger(max) && max > stored ? max : "" };
  }
  const start = ms(shift.startAt) ?? 0;
  const end = ms(shift.endAt) ?? start;
  return { min: Math.max(1, Math.round((end - start) / HOUR_MS)), max: "" };
}

const TASK_STATUS: Record<string, string> = { draft: "草稿", published: "已發布", closed: "已關閉封存" };
// R41 (D-082): two more task types
const KIND: Record<string, string> = { fixed: "固定班次", flexible: "彈性時段", training: "增能課程", event: "活動" };
const SHIFT_STATUS: Record<string, string> = { open: "開放登記", closed: "停止登記", cancelled: "已取消" };
const REG_STATUS: Record<string, string> = { active: "已登記", waitlisted: "候補", cancelled: "已取消" };

export class ExportError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

export async function google(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + token);
  if (init.body) headers.set("Content-Type", "application/json");
  return fetch(url, { ...init, headers });
}

export async function sheetsCall(token: string, url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await google(token, url, init);
  if (response.ok) return response.json();
  const text = await response.text().catch(() => "");
  if (response.status === 403 && /SERVICE_DISABLED|has not been used|is disabled/i.test(text)) throw new ExportError("SHEETS_API_DISABLED", 409);
  if (response.status === 404) throw new ExportError("SPREADSHEET_MISSING", 409);
  throw new ExportError("SHEETS_REQUEST_FAILED", 502);
}

// R37 (D-078): the report is written in steps — the page asks for the next step until done:
//   start    Drive, the spreadsheet and its six tabs (emptied, headers written); tasks, volunteers and their LINE
//            names are kept in the job (small)
//   shifts   60 shifts at a time in start-time order: their rows in 任務班次, their sign-ups (shiftId IN …) in 登記紀錄,
//            and the attendance totals for 志工名冊 and 服務時數
//   photos   500 uploads at a time in upload-time order: 照片上傳
//   summary  說明, 志工名冊, 服務時數; the export status and the audit entry
// Before R37 one request read everything (every task, shift, sign-up and upload) and could pass the free plan's
// 10 ms of CPU once there was a year of data.

const SHIFT_PAGE = 60;
const PHOTO_PAGE = 500;
const IN_LIMIT = 30;
const JOB_TTL_MS = 60 * 60_000;
const REG_FIELDS = ["shiftId", "volunteerSub", "status", "attendance", "serviceHours", "realName", "source", "registeredAt", "waitlistedAt", "startAt"];
const PHOTO_FIELDS = ["status", "date", "fileName", "originalFileName", "kind", "sizeBytes", "uploaderName", "uploaderCode", "uploadedAt"];
const TASK_FIELDS = ["title", "status", "kind", "location", "totalCapacity"];
const REPORT_TABS = [
  { title: "說明", sheetId: 101, frozen: false },
  { title: "志工名冊", sheetId: 102, frozen: true },
  { title: "登記紀錄", sheetId: 103, frozen: true },
  { title: "服務時數", sheetId: 104, frozen: true },
  { title: "任務班次", sheetId: 105, frozen: true },
  { title: "照片上傳", sheetId: 106, frozen: true },
];
// R41 (D-082): the two totals are 值勤 (duty) only, as before courses and events existed; the new totals are added at the
// end so existing formulas keep working
const VOLUNTEER_HEADER: Cell[] = ["姓名", "識別碼", "LINE 名稱", "狀態", "核准日期", "最近登入", "值勤出席次數", "值勤服務時數", "增能課程次數", "訓練時數", "活動次數"];
const REG_HEADER: Cell[] = [
  "班次日期", "開始時間", "月份", "任務", "任務狀態", "時間長度（小時）", "時間長度上限（小時）", "地點",
  "志工姓名", "LINE 名稱", "登記狀態", "來源", "登記時間", "出勤", "服務時數", "任務類型", "志工選的開始時間",
];
const HOURS_HEADER: Cell[] = ["月份", "志工姓名", "LINE 名稱", "值勤出席次數", "服務時數", "增能課程次數", "訓練時數", "活動次數"];
const SHIFT_HEADER: Cell[] = [
  "班次日期", "開始時間", "任務", "任務狀態", "時間長度（小時）", "時間長度上限（小時）", "地點", "名額", "已登記", "候補", "班次狀態",
  "任務類型", "結束時間", "任務合計名額", "超額人數",
];
const PHOTO_HEADER: Cell[] = ["上傳日期", "雲端檔名", "原始檔名", "種類", "大小（MB）", "上傳者", "識別碼", "上傳時間"];

type ReportState = {
  id: string; by: string; startedAt: string;
  sheetId: string; url: string; created: boolean;
  phase: "shifts" | "photos" | "summary";
  shiftAfter: { value: string; id: string } | null;
  photoAfter: { value: string; id: string } | null;
  tasks: Record<string, Values>;
  volunteers: Record<string, Values>;
  /** LINE ID -> LINE name and last login (users), for volunteers and anyone met in the sign-ups */
  users: Record<string, [string, string]>;
  /** R41: [值勤次數, 服務時數, 課程次數, 訓練時數, 活動次數] */
  totals: Record<string, [number, number, number, number, number]>;
  monthly: Record<string, { month: string; sub: string; name: string; count: number; hours: number; trainingCount?: number; trainingHours?: number; eventCount?: number }>;
  counts: { volunteers: number; registrations: number; shifts: number; photos: number };
};

const USERS_PER_READ = 300;
async function readUsers(ctx: FirestoreContext, subs: string[], into: Record<string, [string, string]>): Promise<void> {
  for (let i = 0; i < subs.length; i += USERS_PER_READ) {
    const docs = await batchGet(ctx, subs.slice(i, i + USERS_PER_READ).map((sub) => "users/" + sub));
    for (const sub of subs.slice(i, i + USERS_PER_READ)) {
      const user = fromFields(docs.get("users/" + sub)?.fields);
      into[sub] = [str(user.displayName), str(user.lastLoginAt)];
    }
  }
}

function reportHelpers(state: ReportState) {
  const lineName = (sub: string) => safeText(state.users[sub]?.[0] || str(state.volunteers[sub]?.displayName));
  return { lineName };
}

async function reportStart(env: Env, ctx: FirestoreContext, actor: string): Promise<Response> {
  const [integration, stored] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, EXPORT_PATH)]);
  const drive = fromFields(integration.fields);
  if (!integration.exists || drive.status !== "connected" || !str(drive.folderId)) return fail("DRIVE_NOT_CONNECTED", 409);
  let token: string;
  try {
    token = await getDriveAccessToken(env, ctx);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "DRIVE_NOT_CONNECTED" || code === "DRIVE_REAUTH_REQUIRED") return fail(code, 409);
    return fail("DRIVE_TOKEN_REFRESH_FAILED", 502);
  }
  const reportsFolderId = await ensureSubfolder(ctx, token, "reports", drive);
  const values = fromFields(stored.fields);
  const sheet = await ensureSpreadsheet(token, str(values.spreadsheetId), str(values.url), reportsFolderId, SPREADSHEET_NAME);
  await prepareTabs(token, sheet.id, REPORT_TABS, sheet.created);
  await writeHeaders(token, sheet.id, [
    { title: "說明", rows: [["Volunteer Flow Sync 資料匯出"], ["同步中…（完成後這裡會顯示同步時間）"]] },
    { title: "登記紀錄", rows: [REG_HEADER] },
    { title: "任務班次", rows: [SHIFT_HEADER] },
    { title: "照片上傳", rows: [PHOTO_HEADER] },
  ]);
  const [tasks, volunteers] = await Promise.all([
    runQuery(ctx, "tasks", { select: TASK_FIELDS, limit: 5000 }),
    runQuery(ctx, "volunteers", { limit: 5000 }),
  ]);
  const users: Record<string, [string, string]> = {};
  await readUsers(ctx, volunteers.map((doc) => doc.id), users);
  const state: ReportState = {
    id: randomId(16), by: actor, startedAt: new Date().toISOString(), sheetId: sheet.id, url: sheet.url, created: sheet.created,
    phase: "shifts", shiftAfter: null, photoAfter: null,
    tasks: Object.fromEntries(tasks.map((doc) => [doc.id, fromFields(doc.fields)])),
    volunteers: Object.fromEntries(volunteers.map((doc) => [doc.id, fromFields(doc.fields)])),
    users, totals: {}, monthly: {}, counts: { volunteers: volunteers.length, registrations: 0, shifts: 0, photos: 0 },
  };
  // the spreadsheet is remembered at once, so a sync that stops half-way does not make another one next time
  await saveJob(ctx, "reportSheet", state, null, [
    { update: { name: docName(ctx, EXPORT_PATH), fields: toFields({ spreadsheetId: sheet.id, url: sheet.url }) }, updateMask: { fieldPaths: ["spreadsheetId", "url"] } },
  ]);
  return json({ job: state.id, url: sheet.url, created: sheet.created });
}

/** 60 shifts in start-time order: 任務班次 rows, and the sign-ups of those shifts in 登記紀錄 (same order as before). */
async function reportShiftStep(ctx: FirestoreContext, state: ReportState): Promise<{ next: ReportState; writes: Array<{ title: string; rows: Cell[][] }> }> {
  const shifts = await runQueryPage(ctx, "shifts", { orderBy: "startAt", limit: SHIFT_PAGE, after: state.shiftAfter });
  const ids = shifts.map((doc) => doc.id);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_LIMIT) chunks.push(ids.slice(i, i + IN_LIMIT));
  const regDocs = (await Promise.all(chunks.map((chunk) =>
    runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "IN", value: chunk }], select: REG_FIELDS, limit: 5000 })))).flat();
  const next: ReportState = { ...state, users: { ...state.users }, totals: { ...state.totals }, monthly: { ...state.monthly }, counts: { ...state.counts } };
  // LINE names of people who signed up but are no longer volunteers
  const unknown = [...new Set(regDocs.map((doc) => str(fromFields(doc.fields).volunteerSub)).filter((sub) => sub && !(sub in next.users)))];
  if (unknown.length) await readUsers(ctx, unknown, next.users);
  const { lineName } = reportHelpers(next);
  const byShift = new Map<string, Array<{ id: string; values: Values }>>();
  for (const doc of regDocs) {
    const values = fromFields(doc.fields);
    const list = byShift.get(str(values.shiftId)) ?? [];
    list.push({ id: doc.id, values });
    byShift.set(str(values.shiftId), list);
  }
  const nowMs = Date.parse(state.startedAt);
  const regRows: Cell[][] = [];
  const shiftRows: Cell[][] = [];
  for (const doc of shifts) {
    const shift = fromFields(doc.fields);
    const task = state.tasks[str(shift.taskId)] ?? {};
    const when = taipei(shift.startAt);
    const d = durationsOf(shift);
    shiftRows.push([
      when.date, when.time, safeText(task.title), TASK_STATUS[str(task.status)] ?? "", d.min, d.max, safeText(shift.location || task.location),
      shift.flexible === true && typeof shift.capacity !== "number" ? "不限" : num(shift.capacity), num(shift.registeredCount), num(shift.waitlistCount), SHIFT_STATUS[str(shift.status)] ?? "",
      // R20
      KIND[str(task.kind)] ?? "固定班次", taipei(shift.endAt).time, task.kind === "flexible" ? num(task.totalCapacity) : "",
      // R31: people beyond the places (computed; the task total of a flexible task is not counted here)
      overOf(shift),
    ]);
    const regs = (byShift.get(doc.id) ?? []).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const { values: reg } of regs) {
      const sub = str(reg.volunteerSub);
      const active = reg.status === "active";
      const started = (ms(shift.startAt) ?? Infinity) <= nowMs;
      const present = active && reg.attendance === "present";
      const kind = str(task.kind);
      // R41: an event (活動) has no hours
      const hours = present && kind !== "event" && typeof reg.serviceHours === "number" ? reg.serviceHours : "";
      const attendance = !active || !started || shift.status === "cancelled" ? "" : present ? "出席" : reg.attendance === "absent" ? "未出席" : "未確認"; // R45 (D-086): was 缺席
      // R25: the current name from the roster (a name changed later shows everywhere); the name saved at sign-up otherwise
      const realName = safeText(state.volunteers[sub]?.realName) || safeText(reg.realName);
      regRows.push([
        when.date, when.time, when.month, safeText(task.title), TASK_STATUS[str(task.status)] ?? "", d.min, d.max, safeText(shift.location || task.location),
        realName, lineName(sub), REG_STATUS[str(reg.status)] ?? "", reg.source === "admin" ? "管理員代排" : "志工登記",
        taipei(reg.registeredAt ?? reg.waitlistedAt).dateTime, attendance, hours,
        // R20 (added at the end so existing formulas keep working)
        KIND[str(task.kind)] ?? "固定班次", reg.startAt ? taipei(reg.startAt).time : "",
      ]);
      if (present) {
        const h = typeof hours === "number" ? hours : 0;
        const t = next.totals[sub] ?? [0, 0, 0, 0, 0];
        const key = when.month + "|" + sub;
        const m = next.monthly[key] ?? { month: when.month, sub, name: safeText(state.volunteers[sub]?.realName) || realName, count: 0, hours: 0 };
        if (kind === "event") {
          next.totals[sub] = [t[0], t[1], t[2], t[3], (t[4] ?? 0) + 1];
          next.monthly[key] = { ...m, eventCount: (m.eventCount ?? 0) + 1 };
        } else if (kind === "training") {
          next.totals[sub] = [t[0], t[1], (t[2] ?? 0) + 1, (t[3] ?? 0) + h, t[4] ?? 0];
          next.monthly[key] = { ...m, trainingCount: (m.trainingCount ?? 0) + 1, trainingHours: (m.trainingHours ?? 0) + h };
        } else {
          next.totals[sub] = [t[0] + 1, t[1] + h, t[2] ?? 0, t[3] ?? 0, t[4] ?? 0];
          next.monthly[key] = { ...m, count: m.count + 1, hours: m.hours + h };
        }
      }
    }
  }
  next.counts.shifts += shiftRows.length;
  next.counts.registrations += regRows.length;
  if (shifts.length < SHIFT_PAGE) {
    next.phase = "photos";
  } else {
    const last = shifts[shifts.length - 1];
    next.shiftAfter = { value: str(fromFields(last.fields).startAt), id: last.id };
  }
  return { next, writes: [{ title: "任務班次", rows: shiftRows }, { title: "登記紀錄", rows: regRows }] };
}

/** 500 uploads in upload-time order. */
async function reportPhotoStep(ctx: FirestoreContext, state: ReportState): Promise<{ next: ReportState; writes: Array<{ title: string; rows: Cell[][] }> }> {
  const photos = await runQueryPage(ctx, "photoUploads", { orderBy: "uploadedAt", limit: PHOTO_PAGE, select: PHOTO_FIELDS, after: state.photoAfter });
  const rows: Cell[][] = photos
    .map((doc) => fromFields(doc.fields))
    .filter((p) => p.status === "completed")
    .map((p) => [
      str(p.date), safeText(p.fileName), safeText(p.originalFileName || p.fileName), p.kind === "video" ? "影片" : "照片",
      Math.round(num(p.sizeBytes) / 104857.6) / 10, safeText(p.uploaderName), safeText(p.uploaderCode), taipei(p.uploadedAt).dateTime,
    ]);
  const next: ReportState = { ...state, counts: { ...state.counts, photos: state.counts.photos + rows.length } };
  if (photos.length < PHOTO_PAGE) {
    next.phase = "summary";
  } else {
    const last = photos[photos.length - 1];
    next.photoAfter = { value: str(fromFields(last.fields).uploadedAt), id: last.id };
  }
  return { next, writes: [{ title: "照片上傳", rows }] };
}

/** 說明, 志工名冊 and 服務時數 from what the steps added up; then the status and the audit entry. */
async function reportSummary(env: Env, ctx: FirestoreContext, state: ReportState, updateTime: string, actor: string): Promise<Response> {
  const { lineName } = reportHelpers(state);
  const volunteerRows: Cell[][] = Object.entries(state.volunteers)
    .sort((a, b) => str(a[1].realName).localeCompare(str(b[1].realName), "zh-Hant"))
    .map(([id, v]) => [
      safeText(v.realName), safeText(str(v.volunteerCode) || id.slice(-4).toUpperCase()), lineName(id), v.status === "suspended" ? "已停權" : "啟用中", taipei(v.approvedAt).date,
      taipei(state.users[id]?.[1] || null).dateTime, state.totals[id]?.[0] ?? 0, state.totals[id]?.[1] ?? 0,
      state.totals[id]?.[2] ?? 0, state.totals[id]?.[3] ?? 0, state.totals[id]?.[4] ?? 0,
    ]);
  const hourRows: Cell[][] = Object.values(state.monthly)
    .sort((a, b) => a.month.localeCompare(b.month) || a.name.localeCompare(b.name, "zh-Hant"))
    .map((m) => [m.month, m.name, lineName(m.sub), m.count, m.hours, m.trainingCount ?? 0, m.trainingHours ?? 0, m.eventCount ?? 0]);
  const now = new Date();
  const synced = taipei(now.toISOString()).dateTime;
  const token = await getDriveAccessToken(env, ctx);
  await writeHeaders(token, state.sheetId, [
    { title: "說明", rows: [
      ["Volunteer Flow Sync 資料匯出"],
      ["最後同步時間（台灣時間）", synced],
      [""],
      ["「志工名冊」「登記紀錄」「服務時數」「任務班次」「照片上傳」和本分頁，每次同步都會整個覆寫，請不要在這些分頁手動修改。"],
      ["要做報表，請另外新增分頁，用公式或樞紐分析表引用上面的分頁；你自己新增的分頁不會被覆寫。"],
      ["服務時數只計算管理員標記「出席」的登記；日期與時間都是台灣時間。"],
      ["任務類型是「增能課程」的出席記為訓練時數，「活動」只記次數，都不算進服務時數；「值勤出席次數」「值勤服務時數」只算固定班次與彈性時段。"],
    ] },
    { title: "志工名冊", rows: [VOLUNTEER_HEADER] },
    { title: "服務時數", rows: [HOURS_HEADER] },
  ]);
  await appendRows(token, state.sheetId, "志工名冊", volunteerRows);
  await appendRows(token, state.sheetId, "服務時數", hourRows);
  try {
    await commit(ctx, [
      { ...deleteJobWrite(ctx, "reportSheet"), currentDocument: { updateTime } },
      { update: { name: docName(ctx, EXPORT_PATH), fields: toFields({ spreadsheetId: state.sheetId, url: state.url, lastSyncedAt: now, lastSyncedBy: actor }) } },
      auditWrite(ctx, actor, "sheets_sync", EXPORT_PATH, now),
    ]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) throw new JobConflict();
    throw error;
  }
  return json({ done: true, url: state.url, syncedAt: now.toISOString(), created: state.created,
    counts: { volunteers: volunteerRows.length, registrations: state.counts.registrations, shifts: state.counts.shifts, photos: state.counts.photos } });
}

async function reportStep(env: Env, ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await loadJob<ReportState>(ctx, "reportSheet");
  const age = loaded ? Date.now() - Date.parse(loaded.state.startedAt) : Infinity;
  if (!loaded || loaded.state.id !== body.job || loaded.state.by !== actor || age < 0 || age > JOB_TTL_MS) return fail("SYNC_JOB_INVALID", 409);
  const state = loaded.state;
  if (state.phase === "summary") return await reportSummary(env, ctx, state, loaded.updateTime, actor);
  const { next, writes } = state.phase === "shifts" ? await reportShiftStep(ctx, state) : await reportPhotoStep(ctx, state);
  // saved before writing, so a step that loses the race never writes the same rows twice; a failed write ends the job
  await saveJob(ctx, "reportSheet", next, loaded.updateTime);
  try {
    if (writes.some((w) => w.rows.length)) {
      const token = await getDriveAccessToken(env, ctx);
      for (const w of writes) await appendRows(token, next.sheetId, w.title, w.rows);
    }
  } catch (error) {
    try { await commit(ctx, [deleteJobWrite(ctx, "reportSheet")]); } catch { /* the job expires after an hour anyway */ }
    throw error;
  }
  return json({ done: false, phase: next.phase, label: next.phase === "shifts" ? "任務班次與登記紀錄" : next.phase === "photos" ? "照片上傳" : "志工名冊與服務時數",
    counts: next.counts });
}

/** Finds a spreadsheet made by the site (creating it in `folderId` when missing or trashed) and moves it into
 * `folderId` when it is somewhere else (R24). */
export async function ensureSpreadsheet(token: string, storedId: string, storedUrl: string, folderId: string, name: string): Promise<{ id: string; url: string; created: boolean }> {
  if (storedId) {
    const response = await google(token, DRIVE_FILES_URL + "/" + encodeURIComponent(storedId) + "?fields=id,trashed,webViewLink,parents");
    if (response.ok) {
      const file = await response.json() as { id?: string; trashed?: boolean; webViewLink?: string; parents?: string[] };
      if (file.id && file.trashed !== true) {
        const parents = file.parents ?? [];
        if (!parents.includes(folderId)) {
          // moving is a convenience: the spreadsheet still works where it is when the move fails
          const params = new URLSearchParams({ addParents: folderId, fields: "id" });
          if (parents.length) params.set("removeParents", parents.join(","));
          try { await google(token, DRIVE_FILES_URL + "/" + encodeURIComponent(file.id) + "?" + params.toString(), { method: "PATCH", body: "{}" }); } catch { /* ignore */ }
        }
        return { id: file.id, url: file.webViewLink ?? storedUrl, created: false };
      }
    } else if (response.status !== 404) {
      throw new ExportError("DRIVE_REQUEST_FAILED", 502);
    }
  }
  const create = await google(token, DRIVE_FILES_URL + "?fields=id,webViewLink", {
    method: "POST",
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.spreadsheet", parents: [folderId] }),
  });
  if (create.status === 404) throw new ExportError("DRIVE_FOLDER_MISSING", 409);
  if (!create.ok) throw new ExportError("DRIVE_REQUEST_FAILED", 502);
  const file = await create.json() as { id?: string; webViewLink?: string };
  if (!file.id) throw new ExportError("DRIVE_REQUEST_FAILED", 502);
  return { id: file.id, url: file.webViewLink ?? "https://docs.google.com/spreadsheets/d/" + file.id + "/edit", created: true };
}

/**
 * R37: makes sure the listed tabs exist (other tabs are kept), freezes their header row and empties them. Rows are
 * then written step by step: headers with writeHeaders, data with appendRows.
 */
export async function prepareTabs(token: string, spreadsheetId: string, tabs: Array<{ title: string; sheetId: number; frozen: boolean }>,
  created: boolean): Promise<void> {
  const base = SHEETS_URL + "/" + encodeURIComponent(spreadsheetId);
  const meta = await sheetsCall(token, base + "?fields=sheets.properties(sheetId,title)") as { sheets?: Array<{ properties?: { sheetId?: number; title?: string } }> };
  const existing = (meta.sheets ?? []).map((sheet) => sheet.properties ?? {});
  const requests: Array<Record<string, unknown>> = [];
  const usedIds = new Set(existing.map((p) => p.sheetId));
  const ids = new Map<string, number>();
  for (const tab of tabs) {
    const found = existing.find((p) => p.title === tab.title);
    if (found && typeof found.sheetId === "number") { ids.set(tab.title, found.sheetId); continue; }
    let id = tab.sheetId;
    while (usedIds.has(id)) id += 1000;
    usedIds.add(id);
    ids.set(tab.title, id);
    requests.push({ addSheet: { properties: { sheetId: id, title: tab.title } } });
  }
  if (created) {
    // the blank first sheet of a new spreadsheet is replaced by our tabs
    for (const p of existing) if (!tabs.some((tab) => tab.title === p.title) && typeof p.sheetId === "number") requests.push({ deleteSheet: { sheetId: p.sheetId } });
  }
  for (const tab of tabs) {
    requests.push({ updateSheetProperties: { properties: { sheetId: ids.get(tab.title), gridProperties: { frozenRowCount: tab.frozen ? 1 : 0 } }, fields: "gridProperties.frozenRowCount" } });
  }
  await sheetsCall(token, base + ":batchUpdate", { method: "POST", body: JSON.stringify({ requests }) });
  await sheetsCall(token, base + "/values:batchClear", { method: "POST", body: JSON.stringify({ ranges: tabs.map((tab) => tabRange(tab.title)) }) });
}

function tabRange(title: string): string { return "'" + title + "'"; }

/** Writes rows from A1 of each tab (a header row, or a whole small tab). R24: the system log uses "RAW". */
export async function writeHeaders(token: string, spreadsheetId: string, blocks: Array<{ title: string; rows: Cell[][] }>,
  valueInputOption: "USER_ENTERED" | "RAW" = "USER_ENTERED"): Promise<void> {
  if (blocks.length === 0) return;
  await sheetsCall(token, SHEETS_URL + "/" + encodeURIComponent(spreadsheetId) + "/values:batchUpdate", {
    method: "POST",
    body: JSON.stringify({ valueInputOption, data: blocks.map((b) => ({ range: tabRange(b.title) + "!A1", values: b.rows })) }),
  });
}

/** Adds rows below what the tab already has (Google adds rows and columns to the sheet as needed). */
export async function appendRows(token: string, spreadsheetId: string, title: string, rows: Cell[][],
  valueInputOption: "USER_ENTERED" | "RAW" = "USER_ENTERED"): Promise<void> {
  if (rows.length === 0) return;
  const params = new URLSearchParams({ valueInputOption, insertDataOption: "OVERWRITE" });
  await sheetsCall(token, SHEETS_URL + "/" + encodeURIComponent(spreadsheetId) + "/values/" + encodeURIComponent(tabRange(title) + "!A1") + ":append?" + params.toString(), {
    method: "POST",
    body: JSON.stringify({ values: rows }),
  });
}

async function status(ctx: FirestoreContext): Promise<Response> {
  const [integration, stored] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, EXPORT_PATH)]);
  const drive = fromFields(integration.fields);
  const values = fromFields(stored.fields);
  return json({
    driveConnected: integration.exists && drive.status === "connected" && Boolean(str(drive.folderId)),
    url: str(values.url) || null,
    lastSyncedAt: values.lastSyncedAt ?? null,
  });
}

export async function handleSheetsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const routes: Record<string, "GET" | "POST"> = {
    "/api/admin/reports/sheets": "GET",
    // R37: in steps (start, then step until done)
    "/api/admin/reports/sheets/start": "POST",
    "/api/admin/reports/sheets/step": "POST",
  };
  const method = routes[path];
  if (!method) return path.startsWith("/api/admin/reports/") ? fail("NOT_FOUND", 404) : null;
  if (request.method !== method) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (method === "GET") return await status(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    if (path.endsWith("/start")) return await reportStart(env, ctx, caller.userSub);
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    return await reportStep(env, ctx, caller.userSub, body);
  } catch (error) {
    if (error instanceof ExportError || error instanceof DriveFolderError) return fail(error.code, error.status);
    if (error instanceof JobConflict) return fail("BUSY_TRY_AGAIN", 409);
    // Google Drive authorization (getDriveAccessToken) in a step
    if (error instanceof Error && (error.message === "DRIVE_NOT_CONNECTED" || error.message === "DRIVE_REAUTH_REQUIRED")) return fail(error.message, 409);
    if (error instanceof Error && error.message.startsWith("DRIVE_TOKEN_REFRESH_FAILED")) return fail("DRIVE_TOKEN_REFRESH_FAILED", 502);
    return fail("SHEETS_INTERNAL_ERROR", 500);
  }
}
