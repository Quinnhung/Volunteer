// R52 (2026-12, D-094): the volunteer screens in larger type and simpler layout (長者友善版面). R53 (D-095): they are
// the only screens (no 「回到舊版」); the admin tabs keep their own layout. 「字體：標準／大」 is remembered on this
// device (a display preference, not personal data) and only enlarges the volunteer screens, the announcement and the
// header.

const OLD_UI_KEY = "vfs-ui";
const FONT_KEY = "vfs-font";
export type FontSize = "normal" | "large";

function read(key: string): string {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}
function write(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* not remembered */ }
}

/**
 * R53 (D-095): these screens are the only ones now. An old "/new" link (or "/new/…") opens the site and leaves the
 * address as "/" (keeping "?…" and "#…"); the R52 choice kept on the device is no longer needed.
 */
export function takeNewPath(loc: Pick<Location, "pathname" | "search" | "hash"> = window.location): boolean {
  write(OLD_UI_KEY, null);
  if (!/^\/new(\/|\/index\.html)?$/.test(loc.pathname)) return false;
  try { window.history.replaceState({}, "", "/" + loc.search + loc.hash); } catch { /* the address stays */ }
  return true;
}

export function readFont(): FontSize { return read(FONT_KEY) === "large" ? "large" : "normal"; }
export function saveFont(size: FontSize): void { write(FONT_KEY, size === "large" ? "large" : null); }

// R55 (D-096): the date and time words are shared with the LINE bot (src/timeText.ts)
export { clockText, dayText, nearDay } from "./timeText";
