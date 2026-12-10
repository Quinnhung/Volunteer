// R18 (2026-12-04): LINE promotion text for one or more tasks, built from their upcoming open shifts.
// The admin edits the text in a box before copying it, so this only needs a sensible first draft in the style the
// volunteer coordinators already post, e.g.
//   📢【12月份值勤任務】   (R22: "新增" removed; two months read "12～1月份")
//   📌 堆肥及咖啡渣作業
//   📅 12/02～12/11，上班日開放
//   🕣 值勤時段：上午8:30起 或 下午15:00起
//   👥 合計6個名額。
// Pure functions (no React, no browser APIs) so they can be tested in Node.
// R41 (D-082): 增能課程 and 活動 read 【12月份增能課程】／【12月份活動】 when every task is that type; when types are
// mixed the header stays 值勤任務 and those tasks are labelled 【增能課程】／【活動】 before their name. Their wording
// leaves out 「值勤」 (時段, 內容).

export type PromoShift = {
  startAt: string; durationHours: number; durationMaxHours: number | null; capacity: number | null; registeredCount: number;
  status: string; location: string; note: string; signupClosesAt: string | null;
};
/** R20: flexible tasks also pass their total places, the people already signed up (all slots) and the minimum hours. */
export type PromoTask = {
  title: string; description: string; location: string;
  kind?: string; totalCapacity?: number | null; activeTotal?: number | null; minHours?: number | null;
};
export type PromoItem = { task: PromoTask; shifts: PromoShift[] };

const OFFSET_MS = 8 * 3600_000;
const WEEKDAYS = "日一二三四五六";
const pad = (value: number) => String(value).padStart(2, "0");

/** Taiwan date "YYYY-MM-DD" and minutes since midnight. */
function local(iso: string): { date: string; minutes: number } {
  const shifted = new Date(Date.parse(iso) + OFFSET_MS);
  return { date: shifted.toISOString().slice(0, 10), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
}
const weekday = (date: string) => new Date(date + "T00:00:00Z").getUTCDay();
const nextDay = (date: string) => new Date(Date.parse(date + "T00:00:00Z") + 86400_000).toISOString().slice(0, 10);
const md = (date: string) => `${Number(date.slice(5, 7))}/${date.slice(8, 10)}`;
const mdw = (date: string) => `${md(date)}（${WEEKDAYS[weekday(date)]}）`;
const clock = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;
/** "上午8:30" / "下午15:00" (the 24-hour style the coordinators use) */
const ampm = (minutes: number) => minutes < 720 ? `上午${Math.floor(minutes / 60)}:${pad(minutes % 60)}` : `下午${clock(minutes)}`;

/** Shifts a volunteer could still sign up for. */
export function promotable(shifts: PromoShift[], now = Date.now()): PromoShift[] {
  return shifts
    .filter(shift => shift.status === "open" && Date.parse(shift.startAt) > now && (!shift.signupClosesAt || Date.parse(shift.signupClosesAt) > now))
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
}

/**
 * "12/02～12/11，上班日開放", "11/19～11/23，11/25～11/30，上班日開放" or "12/20（六），12/27（六）".
 * When every date is a working day, weekends do not break a range.
 */
export function dateRangesText(dates: string[]): string {
  const sorted = [...new Set(dates)].sort();
  if (sorted.length === 0) return "";
  const workdaysOnly = sorted.every(date => weekday(date) >= 1 && weekday(date) <= 5);
  const follows = (last: string, date: string) => {
    let day = nextDay(last);
    while (day < date && workdaysOnly && (weekday(day) === 0 || weekday(day) === 6)) day = nextDay(day);
    return day === date;
  };
  const runs: Array<{ start: string; end: string }> = [];
  for (const date of sorted) {
    const last = runs[runs.length - 1];
    if (last && follows(last.end, date)) last.end = date;
    else runs.push({ start: date, end: date });
  }
  const text = runs.map(run => run.start === run.end ? mdw(run.start) : `${md(run.start)}～${md(run.end)}`).join("，");
  return workdaysOnly && runs.some(run => run.start !== run.end) ? text + "，上班日開放" : text;
}

/** "09:00～12:00" for a fixed length, "上午8:30起" when the length is a range or the slot is flexible. */
function slotText(shift: PromoShift, flexible: boolean): string {
  const start = local(shift.startAt).minutes;
  return shift.durationMaxHours || flexible ? `${ampm(start)}起` : `${clock(start)}～${clock(start + shift.durationHours * 60)}`;
}

function sentence(text: string): string {
  return /[。！？!?.]$/.test(text) ? text : text + "。";
}

const TYPE_WORD: Record<string, string> = { training: "增能課程", event: "活動" };
/** The lines for one task (without the header and the link). `labelled`: put 【增能課程】／【活動】 before the name. */
export function taskLines(item: PromoItem, number: number | null, now = Date.now(), labelled = false): string[] {
  const shifts = promotable(item.shifts, now);
  const typeWord = TYPE_WORD[item.task.kind ?? ""];
  const duty = !typeWord;
  const lines = [`📌 ${number === null ? "" : number + ". "}${labelled && typeWord ? `【${typeWord}】` : ""}${item.task.title}`];
  if (shifts.length === 0) {
    lines.push("📅 目前沒有開放登記的班次");
    return lines;
  }
  const flexible = item.task.kind === "flexible";
  const dates = [...new Set(shifts.map(shift => local(shift.startAt).date))];
  const slots = [...new Map(shifts.map(shift => [slotText(shift, flexible), local(shift.startAt).minutes])).entries()].sort((a, b) => a[1] - b[1]).map(([text]) => text);
  if (dates.length === 1 && slots.length === 1) {
    lines.push(`📅 ${mdw(dates[0])} ${slots[0]}`);
  } else {
    lines.push(`📅 ${dateRangesText(dates)}`);
    lines.push(`🕣 ${duty ? "值勤時段" : "時段"}：${slots.join(" 或 ")}`);
  }
  if (flexible) {
    // R20: the task total (people × days for the whole period), not the sum of the slots
    const total = item.task.totalCapacity ?? 0;
    const left = Math.max(0, total - (item.task.activeTotal ?? 0));
    lines.push(`👥 合計${total}個名額${left < total ? `（尚餘${left}個）` : ""}。`);
  } else {
    const total = shifts.reduce((sum, shift) => sum + (shift.capacity ?? 0), 0);
    const left = shifts.reduce((sum, shift) => sum + Math.max(0, (shift.capacity ?? 0) - shift.registeredCount), 0);
    lines.push(shifts.length === 1
      ? `👥 名額：${total}位${left < total ? `（尚餘${left}位）` : ""}`
      : `👥 合計${total}個名額${left < total ? `（尚餘${left}個）` : ""}。`);
  }
  const ranges = [...new Set(shifts.filter(shift => shift.durationMaxHours).map(shift => `${shift.durationHours}～${shift.durationMaxHours}`))];
  const notes = [...new Set(shifts.map(shift => shift.note.trim()).filter(Boolean))];
  const extra = flexible
    ? ["可自行安排到場時間", `值勤至少${item.task.minHours ?? shifts[0].durationHours}小時`, ...notes]
    : [...notes, ...(ranges.length === 1 ? [`每次${duty ? "值勤" : ""}約${ranges[0]}小時`] : [])];
  if (extra.length) lines.push(`⏰ ${sentence(extra.map(text => text.replace(/[。．.]$/, "")).join("，"))}`);
  const places = [...new Set(shifts.map(shift => shift.location.trim()).filter(Boolean))];
  const place = places.length ? places.join("、") : item.task.location.trim();
  if (place) lines.push(`📍 地點：${place}`);
  const description = item.task.description.trim();
  if (description) lines.push(/^(服務)?內容/.test(description) ? description : `${duty ? "服務內容" : "內容"}：${description}`);
  return lines;
}

/** Full message: header with the month(s), one block per task, then the sign-up link. */
export function buildPromo(items: PromoItem[], link: string, now = Date.now()): string {
  const dates = items.flatMap(item => promotable(item.shifts, now).map(shift => local(shift.startAt).date)).sort();
  const months = [...new Set(dates.map(date => Number(date.slice(5, 7))))];
  if (months.length === 0) months.push(Number(local(new Date(now).toISOString()).date.slice(5, 7)));
  const monthText = months.length === 1 ? `${months[0]}月份` : `${months[0]}～${months[months.length - 1]}月份`;
  const words = [...new Set(items.map(item => TYPE_WORD[item.task.kind ?? ""] ?? "值勤任務"))];
  const headerWord = words.length === 1 ? words[0] : "值勤任務";
  const blocks = items.map((item, index) => taskLines(item, items.length > 1 ? index + 1 : null, now, words.length > 1).join("\n"));
  return [
    `📢【${monthText}${headerWord}】`,
    ...blocks,
    `👉 登記班次（請用 LINE 登入）：\n${link}`,
    "🌱 歡迎大家踴躍參與，謝謝！",
  ].join("\n\n");
}
