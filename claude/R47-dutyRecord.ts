import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { batchGet, commit, fromFields, getDocument, runQuery, runQueryPage, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { DriveFolderError, INTEGRATION_PATH, ensureSubfolder, getDriveAccessToken } from "./drive";
import { checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { JobConflict, deleteJobWrite, loadJob, saveJob } from "./batchJobs";
import { ExportError, ensureSpreadsheet, sheetsCall } from "./sheets";
import { isDuty, kindOf } from "../src/taskKinds";

// R47 (2026-12-11, D-089): 志工執勤紀錄表 — the paper record the team has kept in Excel, made from the site's attendance.
// - 月執勤紀錄表: one row per day (with 任務名稱: per day and task), a column per volunteer (real name, by 志工編號),
//   each cell the hours of that volunteer's present duty sign-ups that day in start order ("3", or "3/3" for two
//   shifts = 2 times); 服務人次 and 交通誤餐費 (100 per time) per row; 時數總計, 服務次數 and 帳戶轉匯總額 (100 per
//   time) per volunteer; 合計次數 and 合計金額.
// - 年執勤紀錄表: the same with one row per month (with 任務名稱: per month and task); a cell is that month's hours.
// Only 值勤 counts (固定班次、彈性時段); 增能課程 and 活動 are left out. Every number is worked out here and written as
// a value (no formulas: a cell like "3/3" cannot be counted by a formula). Each table is its own Google spreadsheet in
// the Drive folder 報表, named like its title; exporting the same month again rewrites the same file (same link).
// Months: this year's months up to the current one, and last year's until it has been archived (R40) — so January's
// export of December works. Read in steps (R37): 60 shifts of the period and their sign-ups per step, then one step
// writes the spreadsheet.
//
// - GET  /api/admin/reports/duty          admins: years and months that can be exported, files made before
// - POST /api/admin/reports/duty/start    admins: { kind: "month"|"year", year, month?, withTask, onlyServed }
// - POST /api/admin/reports/duty/step     admins: { job } — until done

export const DUTY_JOB = "dutyRecord";
export const FILES_PATH = "systemIntegrations/dutyRecordFiles";
export const FEE_PER_TIME = 100;
export const TAB_TITLE = "執勤紀錄表";
export const FONT = "Noto Sans TC";
const SHIFT_PAGE = 60;
const IN_LIMIT = 30;
const JOB_TTL_MS = 60 * 60_000;
/** sign-ups kept in the job at most (a year of a large team is well below) */
export const ENTRY_MAX = 30_000;
const TAIPEI_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;
const SHEETS_URL = "https://sheets.googleapis.com/v4/spreadsheets";

export type DutyKind = "month" | "year";
type Values = ReturnType<typeof fromFields>;
const str = (value: unknown) => (typeof value === "string" ? value : "");

/** Year and month (1–12) in Taiwan time. */
export function taipeiYearMonth(nowMs: number): { year: number; month: number } {
  const d = new Date(nowMs + TAIPEI_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}
/** Start of a month in Taiwan time (month 13 = January of the next year). */
const monthStart = (year: number, month: number) => new Date(Date.UTC(year, month - 1, 1) - TAIPEI_MS);
/** The months that can be exported: this year up to the current month; last year (all 12) when `lastYear` is true. */
export function dutyYears(nowMs: number, lastYear: boolean): Array<{ year: number; months: number[] }> {
  const now = taipeiYearMonth(nowMs);
  const years = [{ year: now.year, months: Array.from({ length: now.month }, (_, i) => i + 1) }];
  if (lastYear) years.push({ year: now.year - 1, months: Array.from({ length: 12 }, (_, i) => i + 1) });
  return years;
}
export function dutyTitle(kind: DutyKind, year: number, month: number | null): string {
  return kind === "month" ? `${year}年${month}月份志工執勤紀錄表` : `${year}年度志工執勤紀錄表`;
}
/** Field-name prefix of the file in FILES_PATH (m2026_09, y2026). */
export function fileKey(kind: DutyKind, year: number, month: number | null): string {
  return kind === "month" ? `m${year}_${String(month).padStart(2, "0")}` : `y${year}`;
}
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Last year can be exported until its archive has started (archiveYears/{year} is written then), and only if it has
 * shifts at all (a site that started this year has nothing to offer). */
async function lastYearOpen(ctx: FirestoreContext, nowMs: number): Promise<boolean> {
  const year = taipeiYearMonth(nowMs).year - 1;
  const [archived, shifts] = await Promise.all([
    getDocument(ctx, "archiveYears/" + year),
    runQuery(ctx, "shifts", { filters: [
      { field: "startAt", op: "GREATER_THAN_OR_EQUAL", value: monthStart(year, 1) },
      { field: "startAt", op: "LESS_THAN", value: monthStart(year, 13) },
    ], select: ["startAt"], limit: 1 }),
  ]);
  return !archived.exists && shifts.length > 0;
}

// ---------------------------------------------------------------- the table

export type DutyPerson = { sub: string; name: string; code: string; active: boolean };
/** One present duty sign-up: Taiwan date, minutes from midnight of the shift's start, task, person, hours. */
export type DutyEntry = { date: string; minute: number; taskId: string; taskTitle: string; sub: string; name: string; hours: number };
export type DutyInput = {
  kind: DutyKind; year: number; month: number | null; withTask: boolean; onlyServed: boolean;
  /** last month shown in a year table (12 for last year) */
  lastMonth: number;
  volunteers: DutyPerson[]; entries: DutyEntry[];
};
export type DutyRow = { task: string; when: string; cells: Array<number | string>; times: number; fee: number };
export type DutyTable = {
  title: string; kind: DutyKind; withTask: boolean;
  people: Array<{ sub: string; name: string }>;
  rows: DutyRow[];
  totals: { hours: number[]; times: number[]; fees: number[]; allTimes: number; allFee: number };
};

const round2 = (n: number) => Math.round(n * 100) / 100;
/** By 志工編號 (numbers in order: V2 before V10), then those without a number by name. */
function byCode(a: { code: string; name: string }, b: { code: string; name: string }): number {
  if (a.code && b.code) return a.code.localeCompare(b.code, "zh-Hant", { numeric: true }) || a.name.localeCompare(b.name, "zh-Hant");
  if (a.code || b.code) return a.code ? -1 : 1;
  return a.name.localeCompare(b.name, "zh-Hant");
}

export function buildDutyTable(input: DutyInput): DutyTable {
  const { kind, withTask } = input;
  const served = new Set(input.entries.map((e) => e.sub));
  const known = new Map(input.volunteers.map((v) => [v.sub, v]));
  const people: DutyPerson[] = [];
  for (const v of input.volunteers) if (served.has(v.sub) || (!input.onlyServed && v.active)) people.push(v);
  // someone who served but is no longer on the roster keeps the name saved at sign-up
  for (const sub of served) if (!known.has(sub)) people.push({ sub, name: input.entries.find((e) => e.sub === sub)?.name || "（已不在名冊）", code: "", active: false });
  people.sort(byCode);
  const column = new Map(people.map((p, i) => [p.sub, i]));

  type Acc = { task: string; when: string; order: number; byPerson: Map<number, Array<[number, number]>>; times: number };
  const rows = new Map<string, Acc>();
  const rowOf = (key: string, task: string, when: string, order: number): Acc => {
    let row = rows.get(key);
    if (!row) { row = { task, when, order, byPerson: new Map(), times: 0 }; rows.set(key, row); }
    row.order = Math.min(row.order, order);
    return row;
  };
  if (kind === "year" && !withTask) {
    // every month up to the last one, even a month without duty
    for (let m = 1; m <= input.lastMonth; m++) rowOf(pad2(m), "", pad2(m) + "月", m * 100_000);
  }
  for (const e of input.entries) {
    const mm = e.date.slice(5, 7);
    const dayOrder = Number(e.date.slice(8, 10)) * 1440 + e.minute;
    const key = kind === "month" ? (withTask ? e.date + "|" + e.taskId : e.date) : (withTask ? mm + "|" + e.taskId : mm);
    const when = kind === "month" ? mm + "月" + e.date.slice(8, 10) + "日" : mm + "月";
    const order = kind === "month" ? Number(e.date.replace(/-/g, "")) * 10_000 + e.minute : Number(mm) * 100_000 + dayOrder;
    const row = rowOf(key, withTask ? e.taskTitle : "", when, order);
    const col = column.get(e.sub)!;
    const list = row.byPerson.get(col) ?? [];
    list.push([dayOrder, e.hours]);
    row.byPerson.set(col, list);
    row.times += 1;
  }
  const sorted = [...rows.values()].sort((a, b) => a.order - b.order || a.task.localeCompare(b.task, "zh-Hant"));
  const hours = people.map(() => 0);
  const times = people.map(() => 0);
  const out: DutyRow[] = sorted.map((row) => {
    const cells: Array<number | string> = people.map(() => "");
    for (const [col, list] of row.byPerson) {
      list.sort((a, b) => a[0] - b[0]);
      hours[col] = round2(hours[col] + list.reduce((s, [, h]) => s + h, 0));
      times[col] += list.length;
      if (kind === "year") cells[col] = round2(list.reduce((s, [, h]) => s + h, 0));
      else cells[col] = list.length === 1 ? list[0][1] : list.map(([, h]) => String(h)).join("/");
    }
    return { task: row.task, when: row.when, cells, times: row.times, fee: row.times * FEE_PER_TIME };
  });
  const allTimes = times.reduce((s, n) => s + n, 0);
  return {
    title: dutyTitle(kind, input.year, input.month), kind, withTask,
    people: people.map((p) => ({ sub: p.sub, name: p.name })),
    rows: out,
    totals: { hours, times, fees: times.map((n) => n * FEE_PER_TIME), allTimes, allFee: allTimes * FEE_PER_TIME },
  };
}

// ---------------------------------------------------------------- the spreadsheet

type Color = { red: number; green: number; blue: number };
const hex = (h: string): Color => ({ red: parseInt(h.slice(1, 3), 16) / 255, green: parseInt(h.slice(3, 5), 16) / 255, blue: parseInt(h.slice(5, 7), 16) / 255 });
const INK = hex("#1F2933");
const MUTED = hex("#5F6B7A");
const HEAD_FILL = hex("#DDE4EC");
const FOOT_FILL = hex("#EEF2F6");
const BAND_FILL = hex("#F7F9FB");
const LINE = hex("#A9B4C0");
const FRAME = hex("#3E4C59");
/** above this many volunteer columns the names are written top to bottom (narrower columns) */
export const VERTICAL_NAMES_FROM = 17;

type Cell = number | string;
/** Batch update requests that lay out `table` on the sheet `sheetId` (values, merges, borders, sizes, fonts). */
export function dutySheetRequests(table: DutyTable, sheetId: number, exportedAt: string): { requests: Array<Record<string, unknown>>; rowCount: number; columnCount: number } {
  const labels = table.withTask ? 2 : 1;
  const n = table.people.length;
  const cols = labels + n + 2;
  const timesCol = labels + n;
  const feeCol = timesCol + 1;
  const headRow = 2;
  const first = 3;
  const dataRows = Math.max(1, table.rows.length);
  const foot = first + dataRows;
  const rowCount = foot + 3;
  const whenLabel = table.kind === "month" ? "日期" : "月份";
  const vertical = n >= VERTICAL_NAMES_FROM;

  const grid: Cell[][] = Array.from({ length: rowCount }, () => Array.from({ length: cols }, () => ""));
  grid[0][0] = table.title;
  grid[1][0] = "匯出時間 " + exportedAt + "（台灣時間）｜只計值勤（固定班次、彈性時段）的出席"
    + (table.kind === "month" ? "；同一格「3/3」表示當天做了 2 班，算 2 次" : "；格子是當月的時數合計")
    + "｜交通誤餐費每人次 " + FEE_PER_TIME + " 元";
  const header: Cell[] = [...(table.withTask ? ["任務名稱"] : []), whenLabel, ...table.people.map((p) => p.name), "服務人次", "交通誤餐費"];
  grid[headRow] = header;
  if (table.rows.length === 0) grid[first][0] = "這段期間沒有值勤出席紀錄";
  table.rows.forEach((row, i) => {
    grid[first + i] = [...(table.withTask ? [row.task] : []), row.when, ...row.cells, row.times, row.fee];
  });
  const footLabels = ["時數總計", "服務次數", "帳戶轉匯總額"];
  const footValues = [table.totals.hours, table.totals.times, table.totals.fees];
  for (let r = 0; r < 3; r++) {
    grid[foot + r][0] = footLabels[r];
    footValues[r].forEach((v, i) => { grid[foot + r][labels + i] = v; });
  }
  grid[foot][timesCol] = "合計次數";
  grid[foot][feeCol] = "合計金額";
  grid[foot + 1][timesCol] = table.totals.allTimes;
  grid[foot + 1][feeCol] = table.totals.allFee;

  const range = (r0: number, r1: number, c0: number, c1: number) => ({ sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
  const solid = { style: "SOLID", color: LINE };
  const thick = { style: "SOLID_MEDIUM", color: FRAME };
  const requests: Array<Record<string, unknown>> = [];
  // the title, line and header stay on screen (and print on every page with 「重複凍結的列」); columns are not frozen
  // because the title is merged across all of them (Sheets refuses to freeze part of a merged cell)
  requests.push({ updateSheetProperties: {
    properties: { sheetId, gridProperties: { rowCount, columnCount: cols, frozenRowCount: first, hideGridlines: true } },
    fields: "gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount,gridProperties.hideGridlines",
  } });
  // values (text never as a formula: names and titles go in as text)
  requests.push({ updateCells: {
    start: { sheetId, rowIndex: 0, columnIndex: 0 },
    rows: grid.map((row) => ({ values: row.map((v) => ({ userEnteredValue: typeof v === "number" ? { numberValue: v } : { stringValue: v } })) })),
    fields: "userEnteredValue",
  } });
  // the whole sheet: font, centred
  requests.push({ repeatCell: { range: range(0, rowCount, 0, cols), cell: { userEnteredFormat: {
    textFormat: { fontFamily: FONT, fontSize: 10, foregroundColor: INK }, horizontalAlignment: "CENTER", verticalAlignment: "MIDDLE", wrapStrategy: "CLIP",
  } }, fields: "userEnteredFormat(textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)" } });
  // title and the line under it
  requests.push({ mergeCells: { range: range(0, 1, 0, cols), mergeType: "MERGE_ALL" } });
  requests.push({ mergeCells: { range: range(1, 2, 0, cols), mergeType: "MERGE_ALL" } });
  requests.push({ repeatCell: { range: range(0, 1, 0, cols), cell: { userEnteredFormat: { textFormat: { fontFamily: FONT, fontSize: 16, bold: true, foregroundColor: INK } } }, fields: "userEnteredFormat.textFormat" } });
  requests.push({ repeatCell: { range: range(1, 2, 0, cols), cell: { userEnteredFormat: { textFormat: { fontFamily: FONT, fontSize: 9, foregroundColor: MUTED } } }, fields: "userEnteredFormat.textFormat" } });
  // header
  requests.push({ repeatCell: { range: range(headRow, headRow + 1, 0, cols), cell: { userEnteredFormat: {
    backgroundColor: HEAD_FILL, textFormat: { fontFamily: FONT, fontSize: 10, bold: true, foregroundColor: INK }, wrapStrategy: "WRAP",
  } }, fields: "userEnteredFormat(backgroundColor,textFormat,wrapStrategy)" } });
  if (vertical && n) {
    requests.push({ repeatCell: { range: range(headRow, headRow + 1, labels, labels + n), cell: { userEnteredFormat: { textRotation: { vertical: true } } }, fields: "userEnteredFormat.textRotation" } });
  }
  // data rows: task names on the left, light bands, the money as 1,000
  if (table.rows.length === 0) {
    requests.push({ mergeCells: { range: range(first, first + 1, 0, cols), mergeType: "MERGE_ALL" } });
    requests.push({ repeatCell: { range: range(first, first + 1, 0, cols), cell: { userEnteredFormat: { textFormat: { fontFamily: FONT, fontSize: 10, foregroundColor: MUTED } } }, fields: "userEnteredFormat.textFormat" } });
  } else {
    if (table.withTask) requests.push({ repeatCell: { range: range(first, foot, 0, 1), cell: { userEnteredFormat: { horizontalAlignment: "LEFT", wrapStrategy: "WRAP" } }, fields: "userEnteredFormat(horizontalAlignment,wrapStrategy)" } });
    for (let r = 1; r < table.rows.length; r += 2) {
      requests.push({ repeatCell: { range: range(first + r, first + r + 1, 0, cols), cell: { userEnteredFormat: { backgroundColor: BAND_FILL } }, fields: "userEnteredFormat.backgroundColor" } });
    }
  }
  // totals
  requests.push({ repeatCell: { range: range(foot, rowCount, 0, cols), cell: { userEnteredFormat: {
    backgroundColor: FOOT_FILL, textFormat: { fontFamily: FONT, fontSize: 10, bold: true, foregroundColor: INK },
  } }, fields: "userEnteredFormat(backgroundColor,textFormat)" } });
  if (labels > 1) for (let r = 0; r < 3; r++) requests.push({ mergeCells: { range: range(foot + r, foot + r + 1, 0, labels), mergeType: "MERGE_ALL" } });
  requests.push({ mergeCells: { range: range(foot + 1, foot + 3, timesCol, timesCol + 1), mergeType: "MERGE_ALL" } });
  requests.push({ mergeCells: { range: range(foot + 1, foot + 3, feeCol, feeCol + 1), mergeType: "MERGE_ALL" } });
  const money = { numberFormat: { type: "NUMBER", pattern: "#,##0" } };
  requests.push({ repeatCell: { range: range(first, foot, feeCol, feeCol + 1), cell: { userEnteredFormat: money }, fields: "userEnteredFormat.numberFormat" } });
  if (n) requests.push({ repeatCell: { range: range(foot + 2, foot + 3, labels, labels + n), cell: { userEnteredFormat: money }, fields: "userEnteredFormat.numberFormat" } });
  requests.push({ repeatCell: { range: range(foot + 1, foot + 3, feeCol, feeCol + 1), cell: { userEnteredFormat: money }, fields: "userEnteredFormat.numberFormat" } });
  // lines: thin inside, a heavier frame, under the header, above the totals, around the label and total columns
  requests.push({ updateBorders: { range: range(headRow, rowCount, 0, cols), top: thick, bottom: thick, left: thick, right: thick, innerHorizontal: solid, innerVertical: solid } });
  requests.push({ updateBorders: { range: range(headRow, headRow + 1, 0, cols), bottom: thick } });
  requests.push({ updateBorders: { range: range(foot, foot + 1, 0, cols), top: thick } });
  requests.push({ updateBorders: { range: range(headRow, rowCount, labels, labels + 1), left: thick } });
  requests.push({ updateBorders: { range: range(headRow, rowCount, timesCol, timesCol + 1), left: thick } });
  // sizes (pixels)
  const longestTask = Math.max(4, ...table.rows.map((r) => [...r.task].length));
  const widths = [
    ...(table.withTask ? [Math.min(220, Math.max(110, longestTask * 14 + 20))] : []),
    table.kind === "month" ? 84 : 64,
    ...table.people.map(() => (vertical ? 40 : 64)),
    72, 88,
  ];
  widths.forEach((px, i) => requests.push({ updateDimensionProperties: { range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px }, fields: "pixelSize" } }));
  const longestName = Math.max(2, ...table.people.map((p) => [...p.name].length));
  const heights: Array<[number, number, number]> = [
    [0, 1, 42], [1, 2, 22],
    [headRow, headRow + 1, vertical ? Math.max(48, longestName * 15 + 16) : 40],
    [first, rowCount, 28],
  ];
  for (const [a, b, px] of heights) requests.push({ updateDimensionProperties: { range: { sheetId, dimension: "ROWS", startIndex: a, endIndex: b }, properties: { pixelSize: px }, fields: "pixelSize" } });
  return { requests, rowCount, columnCount: cols };
}

// ---------------------------------------------------------------- the job

type DutyState = {
  id: string; by: string; startedAt: string;
  kind: DutyKind; year: number; month: number | null; lastMonth: number; withTask: boolean; onlyServed: boolean;
  from: string; to: string;
  phase: "read" | "write" | "writing";
  after: { value: string; id: string } | null;
  /** [sub, real name, 志工編號, active] */
  volunteers: Array<[string, string, string, boolean]>;
  /** task ID -> [title, is duty] */
  tasks: Record<string, [string, boolean]>;
  /** people met in the sign-ups (index into the entries) and the name saved at sign-up */
  people: Array<[string, string]>;
  taskIds: string[];
  /** [Taiwan day number, minutes from midnight, task index, person index, hours] */
  entries: Array<[number, number, number, number, number]>;
  shifts: number;
};

const dayText = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
function taipeiDay(iso: string): { day: number; minute: number } | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const local = t + TAIPEI_MS;
  return { day: Math.floor(local / DAY_MS), minute: Math.floor((local % DAY_MS) / 60_000) };
}

export function inputOf(state: DutyState): DutyInput {
  return {
    kind: state.kind, year: state.year, month: state.month, withTask: state.withTask, onlyServed: state.onlyServed, lastMonth: state.lastMonth,
    volunteers: state.volunteers.map(([sub, name, code, active]) => ({ sub, name, code, active })),
    entries: state.entries.map(([day, minute, task, person, hours]) => ({
      date: dayText(day), minute, taskId: state.taskIds[task], taskTitle: state.tasks[state.taskIds[task]]?.[0] ?? "",
      sub: state.people[person][0], name: state.people[person][1], hours,
    })),
  };
}

async function start(ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const kind = body.kind === "month" || body.kind === "year" ? body.kind : null;
  const year = typeof body.year === "number" && Number.isInteger(body.year) ? body.year : NaN;
  const month = kind === "month" && typeof body.month === "number" && Number.isInteger(body.month) ? body.month : null;
  if (!kind || Number.isNaN(year) || (kind === "month" && month === null) || typeof body.withTask !== "boolean" || typeof body.onlyServed !== "boolean") {
    return fail("DUTY_PERIOD_INVALID", 400);
  }
  const nowMs = Date.now();
  const now = taipeiYearMonth(nowMs);
  let lastMonth: number;
  if (year === now.year) lastMonth = now.month;
  else if (year === now.year - 1 && await lastYearOpen(ctx, nowMs)) lastMonth = 12;
  else return fail("DUTY_PERIOD_INVALID", 400);
  if (month !== null && (month < 1 || month > lastMonth)) return fail("DUTY_PERIOD_INVALID", 400);
  const integration = fromFields((await getDocument(ctx, INTEGRATION_PATH)).fields);
  if (integration.status !== "connected" || !str(integration.folderId)) return fail(integration.status === "reauth_required" ? "DRIVE_REAUTH_REQUIRED" : "DRIVE_NOT_CONNECTED", 409);
  const volunteers = await runQuery(ctx, "volunteers", { select: ["realName", "volunteerCode", "status"], limit: 5000 });
  const from = month !== null ? monthStart(year, month) : monthStart(year, 1);
  const to = month !== null ? monthStart(year, month + 1) : monthStart(year, lastMonth + 1);
  const state: DutyState = {
    id: randomId(16), by: actor, startedAt: new Date(nowMs).toISOString(),
    kind, year, month, lastMonth, withTask: body.withTask, onlyServed: body.onlyServed,
    from: from.toISOString(), to: to.toISOString(), phase: "read", after: null,
    volunteers: volunteers.map((doc) => { const v = fromFields(doc.fields); return [doc.id, str(v.realName), str(v.volunteerCode), v.status === "active"]; }),
    tasks: {}, people: [], taskIds: [], entries: [], shifts: 0,
  };
  // one export at a time: a new start replaces an unfinished one
  await saveJob(ctx, DUTY_JOB, state, null);
  return json({ job: state.id, title: dutyTitle(kind, year, month) });
}

/** 60 shifts of the period in start order, their tasks (new ones) and present sign-ups. */
async function readStep(ctx: FirestoreContext, state: DutyState): Promise<DutyState> {
  const shifts = await runQueryPage(ctx, "shifts", {
    orderBy: "startAt", limit: SHIFT_PAGE, after: state.after, select: ["taskId", "startAt", "status"],
    filters: [{ field: "startAt", op: "GREATER_THAN_OR_EQUAL", value: new Date(state.from) }, { field: "startAt", op: "LESS_THAN", value: new Date(state.to) }],
  });
  const next: DutyState = { ...state, tasks: { ...state.tasks }, people: [...state.people], taskIds: [...state.taskIds], entries: [...state.entries], shifts: state.shifts + shifts.length };
  const values = shifts.map((doc) => ({ id: doc.id, v: fromFields(doc.fields) as Values }));
  const newTasks = [...new Set(values.map(({ v }) => str(v.taskId)).filter((id) => id && !(id in next.tasks)))];
  if (newTasks.length) {
    const docs = await batchGet(ctx, newTasks.map((id) => "tasks/" + id));
    for (const id of newTasks) {
      const task = fromFields(docs.get("tasks/" + id)?.fields);
      next.tasks[id] = [str(task.title), isDuty(kindOf(task.kind))];
    }
  }
  const duty = values.filter(({ v }) => v.status !== "cancelled" && next.tasks[str(v.taskId)]?.[1] === true);
  const byId = new Map(duty.map(({ id, v }) => [id, v]));
  const ids = duty.map(({ id }) => id);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_LIMIT) chunks.push(ids.slice(i, i + IN_LIMIT));
  const regs = (await Promise.all(chunks.map((chunk) => runQuery(ctx, "registrations", {
    filters: [{ field: "shiftId", op: "IN", value: chunk }], select: ["shiftId", "volunteerSub", "status", "attendance", "serviceHours", "realName"], limit: 5000,
  })))).flat();
  const personIndex = new Map(next.people.map(([sub], i) => [sub, i]));
  const taskIndex = new Map(next.taskIds.map((id, i) => [id, i]));
  // in shift order, then by document, so a step gives the same result every time
  regs.sort((a, b) => ids.indexOf(str(fromFields(a.fields).shiftId)) - ids.indexOf(str(fromFields(b.fields).shiftId)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const doc of regs) {
    const reg = fromFields(doc.fields);
    if (reg.status !== "active" || reg.attendance !== "present") continue;
    const shift = byId.get(str(reg.shiftId));
    const when = shift ? taipeiDay(str(shift.startAt)) : null;
    const sub = str(reg.volunteerSub);
    if (!shift || !when || !sub) continue;
    let p = personIndex.get(sub);
    if (p === undefined) { p = next.people.length; next.people.push([sub, str(reg.realName)]); personIndex.set(sub, p); }
    const taskId = str(shift.taskId);
    let t = taskIndex.get(taskId);
    if (t === undefined) { t = next.taskIds.length; next.taskIds.push(taskId); taskIndex.set(taskId, t); }
    next.entries.push([when.day, when.minute, t, p, typeof reg.serviceHours === "number" ? reg.serviceHours : 0]);
  }
  if (next.entries.length > ENTRY_MAX) throw new ExportError("DUTY_TOO_LARGE", 413);
  if (shifts.length < SHIFT_PAGE) next.phase = "write";
  else { const last = values[values.length - 1]; next.after = { value: str(last.v.startAt), id: last.id }; }
  return next;
}

/** Writes the table into its own spreadsheet (made the first time, the same file after that). */
async function writeStep(env: Env, ctx: FirestoreContext, state: DutyState, actor: string): Promise<Response> {
  const [integration, filesDoc] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, FILES_PATH)]);
  const drive = fromFields(integration.fields);
  if (!integration.exists || drive.status !== "connected" || !str(drive.folderId)) throw new ExportError(drive.status === "reauth_required" ? "DRIVE_REAUTH_REQUIRED" : "DRIVE_NOT_CONNECTED", 409);
  const token = await getDriveAccessToken(env, ctx);
  const folder = await ensureSubfolder(ctx, token, "reports", drive);
  const key = fileKey(state.kind, state.year, state.month);
  const stored = fromFields(filesDoc.fields);
  const table = buildDutyTable(inputOf(state));
  const sheet = await ensureSpreadsheet(token, str(stored[key + "_id"]), str(stored[key + "_url"]), folder, table.title);
  const base = SHEETS_URL + "/" + encodeURIComponent(sheet.id);
  const meta = await sheetsCall(token, base + "?fields=sheets.properties(sheetId,title)") as { sheets?: Array<{ properties?: { sheetId?: number; title?: string } }> };
  const existing = (meta.sheets ?? []).map((s) => s.properties ?? {});
  const used = new Set(existing.map((p) => p.sheetId));
  let sheetId = 7001;
  while (used.has(sheetId)) sheetId += 1;
  const exportedAt = new Date(Date.now() + TAIPEI_MS).toISOString().slice(0, 16).replace("T", " ");
  const laid = dutySheetRequests(table, sheetId, exportedAt);
  // a fresh tab every time (no leftover merges or formats); the old one and, in a new file, the blank first sheet go;
  // tabs someone added by hand stay
  const requests: Array<Record<string, unknown>> = [
    { addSheet: { properties: { sheetId, title: TAB_TITLE + " " + sheetId, index: 0, gridProperties: { rowCount: laid.rowCount, columnCount: laid.columnCount } } } },
  ];
  for (const p of existing) {
    if (typeof p.sheetId !== "number") continue;
    if (p.title === TAB_TITLE || (sheet.created && p.title !== TAB_TITLE)) requests.push({ deleteSheet: { sheetId: p.sheetId } });
  }
  requests.push({ updateSheetProperties: { properties: { sheetId, title: TAB_TITLE }, fields: "title" } });
  requests.push(...laid.requests);
  await sheetsCall(token, base + ":batchUpdate", { method: "POST", body: JSON.stringify({ requests }) });
  const now = new Date();
  await commit(ctx, [
    deleteJobWrite(ctx, DUTY_JOB),
    { update: { name: docName(ctx, FILES_PATH), fields: toFields({ [key + "_id"]: sheet.id, [key + "_url"]: sheet.url, [key + "_at"]: now }) },
      updateMask: { fieldPaths: [key + "_id", key + "_url", key + "_at"] } },
    { update: { name: docName(ctx, "auditLogs/" + randomId()), fields: toFields({ action: "duty_record_export", actorSub: actor, target: FILES_PATH, targetName: table.title, createdAt: now }) },
      currentDocument: { exists: false } },
  ]);
  return json({ done: true, title: table.title, url: sheet.url, created: sheet.created,
    counts: { rows: table.rows.length, people: table.people.length, times: table.totals.allTimes } });
}

async function step(env: Env, ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const loaded = await loadJob<DutyState>(ctx, DUTY_JOB);
  const age = loaded ? Date.now() - Date.parse(loaded.state.startedAt) : Infinity;
  if (!loaded || loaded.state.id !== body.job || loaded.state.by !== actor || age < 0 || age > JOB_TTL_MS) return fail("SYNC_JOB_INVALID", 409);
  const state = loaded.state;
  // the spreadsheet is being written by another request for this job (a resent step)
  if (state.phase === "writing") return fail("BUSY_TRY_AGAIN", 409);
  if (state.phase === "write") {
    // claimed first, so two requests never write the spreadsheet at the same time
    await saveJob(ctx, DUTY_JOB, { ...state, phase: "writing" }, loaded.updateTime);
    try {
      return await writeStep(env, ctx, state, actor);
    } catch (error) {
      try { await commit(ctx, [deleteJobWrite(ctx, DUTY_JOB)]); } catch { /* the job expires after an hour anyway */ }
      throw error;
    }
  }
  const next = await readStep(ctx, state);
  await saveJob(ctx, DUTY_JOB, next, loaded.updateTime);
  return json({ done: false, phase: next.phase, counts: { shifts: next.shifts, times: next.entries.length } });
}

async function status(ctx: FirestoreContext): Promise<Response> {
  const nowMs = Date.now();
  const [integration, filesDoc, lastYear] = await Promise.all([getDocument(ctx, INTEGRATION_PATH), getDocument(ctx, FILES_PATH), lastYearOpen(ctx, nowMs)]);
  const drive = fromFields(integration.fields);
  const stored = fromFields(filesDoc.fields);
  const files: Record<string, { url: string; at: string | null }> = {};
  for (const [field, value] of Object.entries(stored)) {
    const m = field.match(/^((?:m\d{4}_\d{2})|(?:y\d{4}))_url$/);
    if (m && typeof value === "string") files[m[1]] = { url: value, at: typeof stored[m[1] + "_at"] === "string" ? stored[m[1] + "_at"] as string : null };
  }
  return json({
    driveConnected: integration.exists && drive.status === "connected" && Boolean(str(drive.folderId)),
    years: dutyYears(nowMs, lastYear), files, feePerTime: FEE_PER_TIME,
  });
}

export async function handleDutyRecordRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const routes: Record<string, "GET" | "POST"> = {
    "/api/admin/reports/duty": "GET",
    "/api/admin/reports/duty/start": "POST",
    "/api/admin/reports/duty/step": "POST",
  };
  const method = routes[url.pathname];
  if (!method) return null;
  if (request.method !== method) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (method === "GET") return await status(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (url.pathname.endsWith("/start")) return await start(ctx, caller.userSub, body);
    return await step(env, ctx, caller.userSub, body);
  } catch (error) {
    if (error instanceof ExportError || error instanceof DriveFolderError) return fail(error.code, error.status);
    if (error instanceof JobConflict) return fail("BUSY_TRY_AGAIN", 409);
    if (error instanceof Error && (error.message === "DRIVE_NOT_CONNECTED" || error.message === "DRIVE_REAUTH_REQUIRED")) return fail(error.message, 409);
    if (error instanceof Error && error.message.startsWith("DRIVE_TOKEN_REFRESH_FAILED")) return fail("DRIVE_TOKEN_REFRESH_FAILED", 502);
    return fail("DUTY_EXPORT_FAILED", 500);
  }
}
