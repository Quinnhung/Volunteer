// R52 (2026-12, D-094): the volunteer screens in larger type and simpler layout (長者友善版面). While it is being tried
// it is opened from "/new": the page remembers the choice on this device (logging in through LINE always comes back to
// "/") and the header offers 「回到舊版」. Only the volunteer screens, the announcement at the top, the header and the
// home page change; the admin screens stay as they are. 「字體：標準／大」 is also remembered on this device (a display
// preference, not personal data) and only enlarges the volunteer screens, the announcement and the header.

const UI_KEY = "vfs-ui";
const FONT_KEY = "vfs-font";
export type FontSize = "normal" | "large";

function read(key: string): string {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}
function write(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* not remembered */ }
}

/** "/new" (or "/new/…") switches this device to the new screens and leaves the address as "/" (keeping "#…"). */
export function takeNewPath(loc: Pick<Location, "pathname" | "search" | "hash"> = window.location): boolean {
  if (!/^\/new(\/|\/index\.html)?$/.test(loc.pathname)) return false;
  write(UI_KEY, "simple");
  try { window.history.replaceState({}, "", "/" + loc.search + loc.hash); } catch { /* the address stays */ }
  return true;
}
export function simpleUi(): boolean { return read(UI_KEY) === "simple"; }
export function leaveSimpleUi(): void { write(UI_KEY, null); }

export function readFont(): FontSize { return read(FONT_KEY) === "large" ? "large" : "normal"; }
export function saveFont(size: FontSize): void { write(FONT_KEY, size === "large" ? "large" : null); }

const WEEKDAY = "日一二三四五六";
const OFFSET_MS = 8 * 3600_000;
/** "12/20（六）" in Taiwan time */
export function dayText(iso: string): string {
  const d = new Date(Date.parse(iso) + OFFSET_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEKDAY[d.getUTCDay()]}）`;
}
/** "上午 9:00", "下午 2:30", "晚上 7:00" in Taiwan time */
export function clockText(iso: string): string {
  const d = new Date(Date.parse(iso) + OFFSET_MS);
  const h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, "0");
  const part = h < 12 ? "上午" : h === 12 ? "中午" : h < 18 ? "下午" : "晚上";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${part} ${h12}:${m}`;
}
/** "今天", "明天", "後天" or "" (Taiwan dates) */
export function nearDay(iso: string, nowMs = Date.now()): string {
  const day = (ms: number) => Math.floor((ms + OFFSET_MS) / 86400_000);
  const diff = day(Date.parse(iso)) - day(nowMs);
  return diff === 0 ? "今天" : diff === 1 ? "明天" : diff === 2 ? "後天" : "";
}
