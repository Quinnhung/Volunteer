import { THEMES, defaultSettings, groupField, mergeSettings, tabField } from "./siteConfig";
import type { GroupKey, SiteSettings, TabKey } from "./siteConfig";

// R22 (2026-12-05): the site settings in use on this page.
// App loads them from /api/public/site and calls useSite(); other components read the names through tabName() and
// groupName() while rendering (App re-renders everything below it when the settings change).
// The last settings are kept in this browser, so after the first visit there is no flash of the default names.

const STORE_KEY = "vfs-site";
const SAVED_KEY = "vfs-site-saved";
let current: SiteSettings = readStored() ?? defaultSettings();

function readStored(): SiteSettings | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? mergeSettings(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function currentSite(): SiteSettings {
  return current;
}

/** Use these settings on the page: names, colours, browser title. */
export function applySite(settings: SiteSettings): void {
  current = settings;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* storage unavailable */ }
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = THEMES.some(theme => theme.id === settings.theme) ? settings.theme : "forest";
    document.title = siteTitle(settings);
  }
}

export function siteTitle(settings: SiteSettings): string {
  const second = settings.orgName || settings.subtitle;
  return second ? `${settings.siteName}｜${second}` : settings.siteName;
}

/** The browser that just saved settings skips the Worker's 60-second copy for a while. */
export function markSiteSaved(): void {
  try { localStorage.setItem(SAVED_KEY, String(Date.now())); } catch { /* storage unavailable */ }
}
export function siteUrl(): string {
  let saved = 0;
  try { saved = Number(localStorage.getItem(SAVED_KEY) ?? 0); } catch { /* storage unavailable */ }
  return Date.now() - saved < 90_000 ? "/api/public/site?fresh=1" : "/api/public/site";
}

export const tabName = (key: TabKey) => current[tabField(key)];
export const groupName = (key: GroupKey) => current[groupField(key)];

/** Replaces {tab:open} style placeholders in fixed messages with the menu names in use. */
export function withTabNames(text: string): string {
  return text.replace(/\{tab:([a-z]+)\}/g, (whole, key: string) => current[tabField(key as TabKey)] ?? whole);
}
