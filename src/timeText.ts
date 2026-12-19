// R55 (2026-12-19, D-096): one way to write dates and times for volunteers, on the site and in the LINE bot.
// - day: "12/20（日）" (weekday in one character, never 「週」)
// - time: 24-hour clock with a word for the part of the day in front: "上午 9:00", "中午 12:30", "下午 14:00",
//   "晚上 19:05" (the hour without a leading zero). A range has the word only once: "下午 14:00–16:00",
//   "上午 10:00–13:00".
// - day and time together: "12/20（日）下午 14:00" (the full-width bracket already separates them).
// Admin screens and the exported sheets keep the plain 24-hour clock ("14:00").
// Everything is in Taiwan time (UTC+8, no daylight saving).

const WEEKDAY = "日一二三四五六";
const OFFSET_MS = 8 * 3600_000;
const local = (iso: string) => new Date(Date.parse(iso) + OFFSET_MS);

/** "上午" (0:00–11:59), "中午" (12:00–12:59), "下午" (13:00–17:59), "晚上" (18:00–23:59) */
export function dayPart(hour: number): string {
  return hour < 12 ? "上午" : hour === 12 ? "中午" : hour < 18 ? "下午" : "晚上";
}
/** "12/20（日）" in Taiwan time */
export function dayText(iso: string): string {
  const d = local(iso);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEKDAY[d.getUTCDay()]}）`;
}
/** "14:00", "9:05" — the plain clock, for the end of a range */
export function hourText(iso: string): string {
  const d = local(iso);
  return `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}
/** "上午 9:00", "中午 12:30", "下午 14:00", "晚上 19:05" */
export function clockText(iso: string): string {
  return `${dayPart(local(iso).getUTCHours())} ${hourText(iso)}`;
}
/** "下午 14:00–16:00": the part-of-day word only at the start */
export function clockRange(startIso: string, endIso: string): string {
  return `${clockText(startIso)}–${hourText(endIso)}`;
}
/** "12/20（日）下午 14:00" */
export function whenText(iso: string): string {
  return dayText(iso) + clockText(iso);
}
/** "今天", "明天", "後天" or "" (Taiwan dates) */
export function nearDay(iso: string, nowMs = Date.now()): string {
  const day = (ms: number) => Math.floor((ms + OFFSET_MS) / 86400_000);
  const diff = day(Date.parse(iso)) - day(nowMs);
  return diff === 0 ? "今天" : diff === 1 ? "明天" : diff === 2 ? "後天" : "";
}
