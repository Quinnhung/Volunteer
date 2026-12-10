// R39 (2026-12-10, D-080): 補登服務紀錄 — past service pasted from a spreadsheet, one row per person per shift.
// Shared by the page (checking and grouping before anything is sent) and the Worker (checking again what it is sent).
// Nothing here touches the network or the page.

/** Columns of the template, in order. 志工編號 or 姓名 identifies the volunteer (the number wins when both are filled). */
export const BACKFILL_COLUMNS = ["日期", "開始時間", "時數", "活動名稱", "地點", "志工編號", "姓名"] as const;
export const MAX_ROWS = 2000;
/** One request carries at most this many shifts and people (well inside the Worker's limits; see worker/backfill.ts). */
export const REQUEST_SHIFTS = 40;
export const REQUEST_PEOPLE = 150;
export const MAX_HOURS = 8;
const TAIPEI_MS = 8 * 3600_000;
const TITLE_MAX = 60;
const LOCATION_MAX = 100;

export type Person = { sub: string; name: string; code: string; status: string };
export type Row = {
  line: number;
  date: string; time: string; hours: number; title: string; location: string; code: string; name: string;
  sub: string | null; matchedName: string;
  errors: string[]; warnings: string[];
};
export type ShiftEntry = { title: string; location: string; date: string; time: string; people: Array<{ sub: string; hours: number }> };

const pad = (n: number) => String(n).padStart(2, "0");
const clean = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const key = (value: string) => value.replace(/\s+/g, "").toLowerCase();

/** "2026-03-15", "2026/3/15", "2026.3.15", or the ROC year "115/3/15" → "2026-03-15"; null when not a real date. */
export function parseDate(value: string): string | null {
  const m = clean(value).match(/^(\d{2,4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/);
  if (!m) return null;
  let y = Number(m[1]);
  if (y >= 100 && y < 1000) y += 1911; // 民國年
  if (y < 2000 || y > 2100) return null;
  const mo = Number(m[2]), d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return y + "-" + pad(mo) + "-" + pad(d);
}

/** "9:00", "09:30", "9:00:00", "下午 2:00", "2:00 PM" → "HH:MM"; "" when empty; null when not a time. */
export function parseTime(value: string): string | null {
  const text = clean(value);
  if (!text) return "";
  const m = text.match(/^(上午|下午|AM|PM)?\s*(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(AM|PM|上午|下午)?$/i);
  if (!m) return null;
  let h = Number(m[2]);
  const min = m[3] === undefined ? 0 : Number(m[3]);
  const half = (m[1] ?? m[4] ?? "").toUpperCase();
  if (half === "PM" || half === "下午") { if (h < 12) h += 12; } else if ((half === "AM" || half === "上午") && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return pad(h) + ":" + pad(min);
}

/** Whole hours 1～8 ("3", "3.0", "3 小時"); null otherwise. */
export function parseHours(value: string): number | null {
  const m = clean(value).match(/^(\d+)(?:\.0+)?\s*(?:小時|hr|hrs|h)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= MAX_HOURS ? n : null;
}

/** The moment a shift starts, from a Taiwan date and time. */
export function startMs(date: string, time: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  return Date.UTC(y, mo - 1, d, h, mi) - TAIPEI_MS;
}

/** Rows of a pasted spreadsheet: tab-separated (copied from Excel or Google Sheets) or comma-separated (a CSV file). */
export function splitRows(text: string): string[][] {
  const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const tabbed = lines.some((line) => line.includes("\t"));
  return lines.map((line) => (tabbed ? line.split("\t") : splitCsvLine(line)));
}
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cell = "", quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { out.push(cell); cell = ""; } else cell += c;
  }
  out.push(cell);
  return out;
}

/** Finds the volunteer: by number (exactly), otherwise by the full name, which must be unique. */
export function matchPerson(people: Person[], code: string, name: string): { person: Person | null; error: string; warning: string } {
  if (code) {
    const matches = people.filter((p) => p.code && key(p.code) === key(code));
    if (matches.length === 0) return { person: null, error: "名冊裡沒有志工編號 " + code, warning: "" };
    // R42: the same number on two volunteers is refused instead of guessing (fix it in 志工名冊 first)
    if (matches.length > 1) return { person: null, error: "名冊裡有 " + matches.length + " 位志工編號都是 " + code + "，請先到志工名冊改正", warning: "" };
    const found = matches[0];
    const warning = name && key(name) !== key(found.name) ? "姓名和名冊不同（名冊：" + found.name + "），以志工編號為準" : "";
    return { person: found, error: "", warning };
  }
  if (!name) return { person: null, error: "沒有填志工編號或姓名", warning: "" };
  const found = people.filter((p) => key(p.name) === key(name));
  if (found.length === 0) return { person: null, error: "名冊裡找不到「" + name + "」，請確認姓名或改填志工編號", warning: "" };
  if (found.length > 1) return { person: null, error: "名冊裡有 " + found.length + " 位「" + name + "」，請改填志工編號", warning: "" };
  return { person: found[0], error: "", warning: "" };
}

/** Checks every row. A first row with the column names is skipped; empty rows are ignored. */
export function checkRows(text: string, people: Person[], nowMs: number): { rows: Row[]; tooMany: boolean } {
  const lines = splitRows(text);
  const rows: Row[] = [];
  const seen = new Map<string, number>();
  lines.forEach((cells, index) => {
    const value = (i: number) => clean(cells[i] ?? "");
    if (cells.every((cell) => !clean(cell))) return;
    if (index === 0 && value(0) === BACKFILL_COLUMNS[0]) return; // header
    const row: Row = { line: index + 1, date: "", time: "", hours: 0, title: value(3), location: value(4), code: value(5), name: value(6),
      sub: null, matchedName: "", errors: [], warnings: [] };
    const date = parseDate(value(0));
    if (!date) row.errors.push("日期看不懂（例如 2026-03-15 或 2026/3/15）"); else row.date = date;
    const time = parseTime(value(1));
    if (time === null) row.errors.push("開始時間看不懂（例如 09:00）");
    else if (time === "") { row.time = "09:00"; row.warnings.push("沒有填開始時間，以 09:00 計"); }
    else if (!/:(00|30)$/.test(time)) row.errors.push("開始時間要是整點或半點");
    else row.time = time;
    const hours = parseHours(value(2));
    if (hours === null) row.errors.push("時數要是 1～" + MAX_HOURS + " 的整數"); else row.hours = hours;
    if (!row.title) row.errors.push("沒有填活動名稱");
    else if (row.title.length > TITLE_MAX) row.errors.push("活動名稱超過 " + TITLE_MAX + " 字");
    if (row.location.length > LOCATION_MAX) row.errors.push("地點超過 " + LOCATION_MAX + " 字");
    if (row.date && row.time && startMs(row.date, row.time) > nowMs) row.errors.push("班次還沒開始，不能補登");
    const match = matchPerson(people, row.code, row.name);
    if (match.error) row.errors.push(match.error);
    if (match.warning) row.warnings.push(match.warning);
    if (match.person) { row.sub = match.person.sub; row.matchedName = match.person.name; }
    if (match.person && match.person.status !== "active") row.warnings.push("這位志工目前不是啟用中");
    if (row.sub && row.date && row.time && row.title) {
      const same = row.date + " " + row.time + " " + key(row.title) + " " + row.sub;
      const first = seen.get(same);
      if (first) row.errors.push("和第 " + first + " 列重複（同一人、同一活動、同一時間）"); else seen.set(same, row.line);
    }
    rows.push(row);
  });
  return { rows: rows.slice(0, MAX_ROWS), tooMany: rows.length > MAX_ROWS };
}

/** Rows without errors, grouped into shifts (same 活動名稱, 日期 and 開始時間), in time order. */
export function groupShifts(rows: Row[]): ShiftEntry[] {
  const shifts = new Map<string, ShiftEntry>();
  for (const row of rows) {
    if (row.errors.length || !row.sub) continue;
    const id = row.date + " " + row.time + " " + key(row.title);
    let shift = shifts.get(id);
    if (!shift) { shift = { title: row.title, location: row.location, date: row.date, time: row.time, people: [] }; shifts.set(id, shift); }
    if (!shift.location && row.location) shift.location = row.location;
    shift.people.push({ sub: row.sub, hours: row.hours });
  }
  return [...shifts.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time) || a.title.localeCompare(b.title, "zh-Hant"));
}

/** Splits the shifts into requests of at most REQUEST_SHIFTS shifts and REQUEST_PEOPLE people (a big shift is split). */
export function requestsOf(shifts: ShiftEntry[], maxShifts = REQUEST_SHIFTS, maxPeople = REQUEST_PEOPLE): ShiftEntry[][] {
  const out: ShiftEntry[][] = [];
  let current: ShiftEntry[] = [], people = 0;
  const flush = () => { if (current.length) out.push(current); current = []; people = 0; };
  for (const shift of shifts) {
    for (let i = 0; i < shift.people.length;) {
      if (current.length >= maxShifts || people >= maxPeople) flush();
      const part = shift.people.slice(i, i + (maxPeople - people));
      current.push({ ...shift, people: part });
      people += part.length;
      i += part.length;
    }
  }
  flush();
  return out;
}

/** The year a shift belongs to (Taiwan date): an activity becomes one task per year. */
export const yearOf = (date: string) => date.slice(0, 4);
export const taskKey = (title: string, date: string) => yearOf(date) + " " + key(title);

/** Totals for the check screen. */
export function totalsOf(rows: Row[]) {
  const ok = rows.filter((row) => !row.errors.length && row.sub);
  const people = new Map<string, { name: string; count: number; hours: number }>();
  for (const row of ok) {
    const item = people.get(row.sub!) ?? { name: row.matchedName, count: 0, hours: 0 };
    item.count += 1; item.hours += row.hours;
    people.set(row.sub!, item);
  }
  const shifts = groupShifts(ok);
  return {
    rows: rows.length, ok: ok.length, errors: rows.filter((row) => row.errors.length).length,
    hours: ok.reduce((sum, row) => sum + row.hours, 0),
    tasks: new Set(shifts.map((s) => taskKey(s.title, s.date))).size, shifts: shifts.length,
    years: [...new Set(shifts.map((s) => yearOf(s.date)))].sort(),
    people: [...people.values()].sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name, "zh-Hant")),
  };
}

/** The template as CSV (UTF-8 with BOM so Excel shows the Chinese correctly): the column names and two example rows. */
export function templateCsv(): string {
  return "﻿" + [BACKFILL_COLUMNS.join(","), "2026-03-15,09:00,3,淨灘,福隆海灘,V001,王小明", "2026-03-15,09:00,3,淨灘,福隆海灘,,陳小華"].join("\r\n") + "\r\n";
}
