import { useEffect, useState } from "react";

// R55 (2026-12-19, D-096): after a new version is deployed, a page that is already open (a phone's browser tab, or
// the LINE in-app browser that keeps pages for a long time) still runs the old program. Every time the page comes back
// to the front, and every 30 minutes while it stays open (at most once every 5 minutes), it reads the home page
// (index.html, a static file: no Worker request, no database read) and compares the program file named there with
// its own. When they differ it shows 「網站已更新，請按這裡重新整理」; it never reloads by itself, so an upload in
// progress is not cut off.

const CHECK_EVERY_MS = 30 * 60_000;
const MIN_GAP_MS = 5 * 60_000;
const SCRIPT = /\/assets\/index-[\w-]+\.js/;

/** the program file this page runs, e.g. "/assets/index-BSqAwdQv.js" (null in development) */
export function ownScript(doc: Pick<Document, "querySelector"> = document): string | null {
  const src = doc.querySelector('script[type="module"][src*="/assets/index-"]')?.getAttribute("src") ?? "";
  return src.match(SCRIPT)?.[0] ?? null;
}
/** the program file named in a fresh index.html, or null when it cannot be read */
export function scriptIn(html: string): string | null {
  return html.match(SCRIPT)?.[0] ?? null;
}
/** true when the site has a newer program than this page */
export async function newerVersion(own: string | null, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!own) return false;
  try {
    const response = await fetcher("/", { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) return false;
    const latest = scriptIn(await response.text());
    return latest !== null && latest !== own;
  } catch { return false; }
}

export function useUpdateCheck(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const own = ownScript();
    if (!own) return;
    let last = 0;
    let stopped = false;
    const check = () => {
      if (stopped || document.visibilityState === "hidden" || Date.now() - last < MIN_GAP_MS) return;
      last = Date.now();
      void newerVersion(own).then(found => { if (found && !stopped) { setReady(true); stopped = true; } });
    };
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(check, CHECK_EVERY_MS);
    last = Date.now(); // the page has just loaded the newest program
    return () => { stopped = true; document.removeEventListener("visibilitychange", onVisible); window.clearInterval(timer); };
  }, []);
  return ready;
}
