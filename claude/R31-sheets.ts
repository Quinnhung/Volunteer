import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DRIVE_FILES_URL, DriveFolderError, INTEGRATION_PATH, ensureSubfolder, getDriveAccessToken } from "./drive";
import { auditWrite, checkWrite, docName, fail, getCaller, json } from "./access";
import { overOf } from "./scheduling";

// R13 (2026-12-04): export data to one Google Sheets spreadsheet in the connected Drive folder.
// Each sync overwrites six tabs (說明, 志工名冊, 登記紀錄, 服務時數, 任務班次, R14: 照片上傳); any other tab the owner adds
// for their own reports (formulas, pivot tables) is left untouched. Uses the existing drive.file connection,
// so the app can only touch the spreadsheet it created. Requires the Google Sheets API to be enabled.
// R24: the spreadsheet lives in the "報表" subfolder of the main folder; one made earlier in the main folder is moved there.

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
const KIND: Record<string, string> = { fixed: "固定班次", flexible: "彈性時段" };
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

/** Builds the five tabs from Firestore data. */
async function buildTabs(ctx: FirestoreContext, now: Date): Promise<{ tabs: Tab[]; counts: Record<string, number> }> {
  const [tasks, shifts, regs, volunteers, photos] = await Promise.all([
    runQuery(ctx, "tasks", { limit: 5000 }),
    runQuery(ctx, "shifts", { limit: 20000 }),
    runQuery(ctx, "registrations", { limit: 50000 }),
    runQuery(ctx, "volunteers", { limit: 5000 }),
    runQuery(ctx, "photoUploads", { limit: 50000 }),
  ]);
  const taskById = new Map(tasks.map((doc) => [doc.id, fromFields(doc.fields)]));
  const shiftById = new Map(shifts.map((doc) => [doc.id, fromFields(doc.fields)]));
  const volunteerById = new Map(volunteers.map((doc) => [doc.id, fromFields(doc.fields)]));
  const subs = [...new Set([...volunteers.map((doc) => doc.id), ...regs.map((doc) => str(fromFields(doc.fields).volunteerSub))].filter(Boolean))];
  const users = new Map<string, Values>();
  for (let i = 0; i < subs.length; i += 100) {
    const docs = await batchGet(ctx, subs.slice(i, i + 100).map((sub) => "users/" + sub));
    for (const [path, doc] of docs) users.set(path.slice("users/".length), fromFields(doc.fields));
  }
  const lineName = (sub: string) => safeText(str(users.get(sub)?.displayName) || str(volunteerById.get(sub)?.displayName));
  const nowMs = now.getTime();

  // registrations (+ per volunteer and per month totals)
  const totals = new Map<string, { count: number; hours: number }>();
  const monthly = new Map<string, { month: string; sub: string; name: string; count: number; hours: number }>();
  const regRows: Cell[][] = [];
  const regSorted = regs.map((doc) => fromFields(doc.fields))
    .sort((a, b) => (ms(shiftById.get(str(a.shiftId))?.startAt) ?? 0) - (ms(shiftById.get(str(b.shiftId))?.startAt) ?? 0));
  for (const reg of regSorted) {
    const shift = shiftById.get(str(reg.shiftId));
    if (!shift) continue;
    const task = taskById.get(str(shift.taskId)) ?? {};
    const when = taipei(shift.startAt);
    const d = durationsOf(shift);
    const sub = str(reg.volunteerSub);
    const active = reg.status === "active";
    const started = (ms(shift.startAt) ?? Infinity) <= nowMs;
    const present = active && reg.attendance === "present";
    const hours = present && typeof reg.serviceHours === "number" ? reg.serviceHours : "";
    const attendance = !active || !started || shift.status === "cancelled" ? "" : present ? "出席" : reg.attendance === "absent" ? "缺席" : "未確認";
    // R25: the current name from the roster (a name changed later shows everywhere); the name saved at sign-up otherwise
    const realName = safeText(volunteerById.get(sub)?.realName) || safeText(reg.realName);
    regRows.push([
      when.date, when.time, when.month, safeText(task.title), TASK_STATUS[str(task.status)] ?? "", d.min, d.max, safeText(shift.location || task.location),
      realName, lineName(sub), REG_STATUS[str(reg.status)] ?? "", reg.source === "admin" ? "管理員代排" : "志工登記",
      taipei(reg.registeredAt ?? reg.waitlistedAt).dateTime, attendance, hours,
      // R20 (added at the end so existing formulas keep working)
      KIND[str(task.kind)] ?? "固定班次", reg.startAt ? taipei(reg.startAt).time : "",
    ]);
    if (present) {
      const h = typeof hours === "number" ? hours : 0;
      const total = totals.get(sub) ?? { count: 0, hours: 0 };
      total.count += 1; total.hours += h; totals.set(sub, total);
      const key = when.month + "|" + sub;
      const m = monthly.get(key) ?? { month: when.month, sub, name: safeText(volunteerById.get(sub)?.realName) || realName, count: 0, hours: 0 };
      m.count += 1; m.hours += h; monthly.set(key, m);
    }
  }

  const volunteerRows: Cell[][] = volunteers
    .map((doc) => ({ id: doc.id, v: fromFields(doc.fields) }))
    .sort((a, b) => str(a.v.realName).localeCompare(str(b.v.realName), "zh-Hant"))
    .map(({ id, v }) => [
      safeText(v.realName), safeText(str(v.volunteerCode) || id.slice(-4).toUpperCase()), lineName(id), v.status === "suspended" ? "已停權" : "啟用中", taipei(v.approvedAt).date,
      taipei(users.get(id)?.lastLoginAt).dateTime, totals.get(id)?.count ?? 0, totals.get(id)?.hours ?? 0,
    ]);

  const hourRows: Cell[][] = [...monthly.values()]
    .sort((a, b) => a.month.localeCompare(b.month) || a.name.localeCompare(b.name, "zh-Hant"))
    .map((m) => [m.month, m.name, lineName(m.sub), m.count, m.hours]);

  const shiftRows: Cell[][] = shifts
    .map((doc) => fromFields(doc.fields))
    .sort((a, b) => (ms(a.startAt) ?? 0) - (ms(b.startAt) ?? 0))
    .map((shift) => {
      const task = taskById.get(str(shift.taskId)) ?? {};
      const when = taipei(shift.startAt);
      const d = durationsOf(shift);
      return [
        when.date, when.time, safeText(task.title), TASK_STATUS[str(task.status)] ?? "", d.min, d.max, safeText(shift.location || task.location),
        shift.flexible === true && typeof shift.capacity !== "number" ? "不限" : num(shift.capacity), num(shift.registeredCount), num(shift.waitlistCount), SHIFT_STATUS[str(shift.status)] ?? "",
        // R20
        KIND[str(task.kind)] ?? "固定班次", taipei(shift.endAt).time, task.kind === "flexible" ? num(task.totalCapacity) : "",
        // R31: people beyond the places (computed; the task total of a flexible task is not counted here)
        overOf(shift),
      ];
    });

  const photoRows: Cell[][] = photos
    .map((doc) => fromFields(doc.fields))
    .filter((p) => p.status === "completed")
    .sort((a, b) => (ms(a.uploadedAt) ?? 0) - (ms(b.uploadedAt) ?? 0))
    .map((p) => [
      str(p.date), safeText(p.fileName), safeText(p.originalFileName || p.fileName), p.kind === "video" ? "影片" : "照片",
      Math.round(num(p.sizeBytes) / 104857.6) / 10, safeText(p.uploaderName), safeText(p.uploaderCode), taipei(p.uploadedAt).dateTime,
    ]);

  const synced = taipei(now.toISOString()).dateTime;
  const tabs: Tab[] = [
    { title: "說明", sheetId: 101, frozen: false, rows: [
      ["Volunteer Flow Sync 資料匯出"],
      ["最後同步時間（台灣時間）", synced],
      [""],
      ["「志工名冊」「登記紀錄」「服務時數」「任務班次」「照片上傳」和本分頁，每次同步都會整個覆寫，請不要在這些分頁手動修改。"],
      ["要做報表，請另外新增分頁，用公式或樞紐分析表引用上面的分頁；你自己新增的分頁不會被覆寫。"],
      ["服務時數只計算管理員標記「出席」的登記；日期與時間都是台灣時間。"],
    ] },
    { title: "志工名冊", sheetId: 102, frozen: true, rows: [["姓名", "識別碼", "LINE 名稱", "狀態", "核准日期", "最近登入", "累計出席次數", "累計服務時數"], ...volunteerRows] },
    { title: "登記紀錄", sheetId: 103, frozen: true, rows: [[
      "班次日期", "開始時間", "月份", "任務", "任務狀態", "時間長度（小時）", "時間長度上限（小時）", "地點",
      "志工姓名", "LINE 名稱", "登記狀態", "來源", "登記時間", "出勤", "服務時數", "任務類型", "志工選的開始時間",
    ], ...regRows] },
    { title: "服務時數", sheetId: 104, frozen: true, rows: [["月份", "志工姓名", "LINE 名稱", "出席次數", "服務時數"], ...hourRows] },
    { title: "任務班次", sheetId: 105, frozen: true, rows: [[
      "班次日期", "開始時間", "任務", "任務狀態", "時間長度（小時）", "時間長度上限（小時）", "地點", "名額", "已登記", "候補", "班次狀態",
      "任務類型", "結束時間", "任務合計名額", "超額人數",
    ], ...shiftRows] },
    { title: "照片上傳", sheetId: 106, frozen: true, rows: [["上傳日期", "雲端檔名", "原始檔名", "種類", "大小（MB）", "上傳者", "識別碼", "上傳時間"], ...photoRows] },
  ];
  return { tabs, counts: { volunteers: volunteerRows.length, registrations: regRows.length, shifts: shiftRows.length, photos: photoRows.length } };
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

/** Overwrites the listed tabs (other tabs are kept). R24: the system log uses "RAW" so no text is read as a formula. */
export async function writeTabs(token: string, spreadsheetId: string, tabs: Tab[], created: boolean,
  valueInputOption: "USER_ENTERED" | "RAW" = "USER_ENTERED"): Promise<void> {
  const base = SHEETS_URL + "/" + encodeURIComponent(spreadsheetId);
  const meta = await sheetsCall(token, base + "?fields=sheets.properties(sheetId,title)") as { sheets?: Array<{ properties?: { sheetId?: number; title?: string } }> };
  const existing = (meta.sheets ?? []).map((sheet) => sheet.properties ?? {});
  const requests: Array<Record<string, unknown>> = [];
  const usedIds = new Set(existing.map((p) => p.sheetId));
  for (const tab of tabs) {
    const found = existing.find((p) => p.title === tab.title);
    if (found && typeof found.sheetId === "number") { tab.sheetId = found.sheetId; continue; }
    while (usedIds.has(tab.sheetId)) tab.sheetId += 1000;
    usedIds.add(tab.sheetId);
    requests.push({ addSheet: { properties: { sheetId: tab.sheetId, title: tab.title } } });
  }
  if (created) {
    // the blank first sheet of a new spreadsheet is replaced by our tabs
    for (const p of existing) if (!tabs.some((tab) => tab.title === p.title) && typeof p.sheetId === "number") requests.push({ deleteSheet: { sheetId: p.sheetId } });
  }
  for (const tab of tabs) {
    requests.push({ updateSheetProperties: { properties: { sheetId: tab.sheetId, gridProperties: { frozenRowCount: tab.frozen ? 1 : 0 } }, fields: "gridProperties.frozenRowCount" } });
  }
  await sheetsCall(token, base + ":batchUpdate", { method: "POST", body: JSON.stringify({ requests }) });
  const range = (title: string) => "'" + title + "'";
  await sheetsCall(token, base + "/values:batchClear", { method: "POST", body: JSON.stringify({ ranges: tabs.map((tab) => range(tab.title)) }) });
  await sheetsCall(token, base + "/values:batchUpdate", {
    method: "POST",
    body: JSON.stringify({ valueInputOption, data: tabs.map((tab) => ({ range: range(tab.title) + "!A1", values: tab.rows })) }),
  });
}

async function sync(env: Env, ctx: FirestoreContext, actor: string): Promise<Response> {
  const [integration, stored] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, EXPORT_PATH)]);
  const drive = fromFields(integration.fields);
  const folderId = str(drive.folderId);
  if (!integration.exists || drive.status !== "connected" || !folderId) return fail("DRIVE_NOT_CONNECTED", 409);
  let token: string;
  try {
    token = await getDriveAccessToken(env, ctx);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "DRIVE_NOT_CONNECTED" || code === "DRIVE_REAUTH_REQUIRED") return fail(code, 409);
    return fail("DRIVE_TOKEN_REFRESH_FAILED", 502);
  }
  const now = new Date();
  try {
    const { tabs, counts } = await buildTabs(ctx, now);
    const reportsFolderId = await ensureSubfolder(ctx, token, "reports", drive);
    const values = fromFields(stored.fields);
    const sheet = await ensureSpreadsheet(token, str(values.spreadsheetId), str(values.url), reportsFolderId, SPREADSHEET_NAME);
    await writeTabs(token, sheet.id, tabs, sheet.created);
    await commit(ctx, [
      {
        update: { name: docName(ctx, EXPORT_PATH), fields: toFields({ spreadsheetId: sheet.id, url: sheet.url, lastSyncedAt: now, lastSyncedBy: actor }) },
      },
      auditWrite(ctx, actor, "sheets_sync", EXPORT_PATH, now),
    ]);
    return json({ url: sheet.url, syncedAt: now.toISOString(), created: sheet.created, counts });
  } catch (error) {
    if (error instanceof ExportError || error instanceof DriveFolderError) return fail(error.code, error.status);
    throw error;
  }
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
  if (path !== "/api/admin/reports/sheets" && path !== "/api/admin/reports/sheets/sync") {
    return path.startsWith("/api/admin/reports/") ? fail("NOT_FOUND", 404) : null;
  }
  const isSync = path.endsWith("/sync");
  if (request.method !== (isSync ? "POST" : "GET")) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (!isSync) return await status(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    return await sync(env, ctx, caller.userSub);
  } catch {
    return fail("SHEETS_INTERNAL_ERROR", 500);
  }
}
