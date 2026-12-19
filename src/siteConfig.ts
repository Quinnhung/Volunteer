// R22 (2026-12-05): site settings ("網站設定") shared by the Worker and the page.
// One unit = one deployment; the texts that differ per unit are kept in Firestore (system/siteSettings) and edited
// by the super admin. Built-in defaults live here; the stored document only holds fields that differ from them.
// Pure module (no React, no browser or Worker APIs) so both sides and the tests can import it.

export const THEMES = [
  { id: "forest", name: "森林綠", note: "預設" },
  { id: "harbor", name: "海港藍", note: "管理員為琥珀色" },
  { id: "terracotta", name: "暖陶橘", note: "" },
  { id: "berry", name: "莓果紫", note: "超級管理員為琥珀色" },
  { id: "graphite", name: "石墨灰", note: "" },
] as const;
export type ThemeId = (typeof THEMES)[number]["id"];
export const DEFAULT_THEME: ThemeId = "forest";
export const isTheme = (value: unknown): value is ThemeId => THEMES.some(theme => theme.id === value);

export const TAB_KEYS = ["mine", "open", "photos", "apply", "tasks", "roster", "news", "reports", "system", "site"] as const;
export type TabKey = (typeof TAB_KEYS)[number];
export const GROUP_KEYS = ["volunteer", "admin", "super"] as const;
export type GroupKey = (typeof GROUP_KEYS)[number];

type Kind = "line" | "multiline" | "mark" | "phone" | "lineId" | "email";
export type FieldDef = {
  key: string;
  label: string;
  def: string;
  max: number;
  kind: Kind;
  /** may be set to "" to hide it (otherwise an empty value means "use the default") */
  blankable?: boolean;
  hint?: string;
};

// R34 (D-075): every default menu name is four characters; 可登記班次 → 任務清單 (not every shift there can be signed up
// for), 報表 → 資料報表. A name changed in 網站設定 still wins over these.
const TAB_DEFAULTS: Record<TabKey, string> = {
  mine: "我的班表", open: "任務清單", photos: "上傳照片", apply: "志工申請", tasks: "任務管理",
  roster: "志工名冊", news: "公告管理", reports: "資料報表", system: "系統設定", site: "網站設定",
};
const GROUP_DEFAULTS: Record<GroupKey, string> = { volunteer: "志工操作", admin: "管理員", super: "超級管理員" };
const cap = (key: string) => key[0].toUpperCase() + key.slice(1);
export const tabField = (key: TabKey) => "tab" + cap(key);
export const groupField = (key: GroupKey) => "group" + cap(key);
/** R38 (D-079): a tab's default name (what the LINE bot always understands, e.g. from a rich menu). */
export const defaultTabName = (key: TabKey) => TAB_DEFAULTS[key];
/** R38 (D-079): a tab's name as the site shows it (網站設定 wins over the default); the LINE bot's cards use it too. */
export function tabNameIn(settings: SiteSettings, key: TabKey): string {
  const value = settings[tabField(key)];
  return typeof value === "string" && value.trim() ? value.trim() : TAB_DEFAULTS[key];
}

// Lengths are chosen for a 360 px phone: names in the header and menu stay on one line (the header shortens a long
// site name with "…"), the home page card wraps.
export const BRAND_FIELDS: FieldDef[] = [
  { key: "siteName", label: "網站名稱", def: "志工服務平台", max: 16, kind: "line", hint: "標題列、首頁大標題與瀏覽器分頁標題" },
  { key: "subtitle", label: "副標或英文名稱", def: "Volunteer Flow Sync", max: 40, kind: "line", blankable: true, hint: "首頁標誌旁的小字" },
  { key: "orgName", label: "單位名稱", def: "", max: 30, kind: "line", hint: "首頁與每頁最下方；也會加在瀏覽器分頁標題後面" },
  { key: "mark", label: "標誌字", def: "V", max: 2, kind: "mark", hint: "1～2 個字，顯示在方形標誌裡" },
];
export const HOME_FIELDS: FieldDef[] = [
  { key: "lead", label: "導語", def: "登記志工班次、查看公告與服務時數，也能上傳活動照片。", max: 120, kind: "multiline", blankable: true },
  { key: "firstUse", label: "「第一次使用」說明", def: "第一次使用？用 LINE 登入後填寫真實姓名送出申請，管理員核准後就能登記班次。", max: 120, kind: "multiline", blankable: true },
  { key: "f1Title", label: "特色 1 標題", def: "登記班次", max: 10, kind: "line", blankable: true },
  { key: "f1Text", label: "特色 1 說明", def: "看可參加的活動，直接登記", max: 30, kind: "line", blankable: true },
  { key: "f2Title", label: "特色 2 標題", def: "服務紀錄", max: 10, kind: "line", blankable: true },
  { key: "f2Text", label: "特色 2 說明", def: "出席與服務時數一目了然", max: 30, kind: "line", blankable: true },
  { key: "f3Title", label: "特色 3 標題", def: "活動照片", max: 10, kind: "line", blankable: true },
  { key: "f3Text", label: "特色 3 說明", def: "用手機上傳原始照片、影片", max: 30, kind: "line", blankable: true },
  { key: "footer", label: "頁尾文字", def: "V1 · 試營運", max: 40, kind: "line", blankable: true },
  { key: "phone", label: "聯絡電話", def: "", max: 20, kind: "phone", hint: "例如 02-2345-6789 轉 12" },
  { key: "lineId", label: "LINE 官方帳號", def: "", max: 100, kind: "lineId", hint: "@ 開頭的 ID，或 https://lin.ee/ 開頭的加好友網址" },
  { key: "email", label: "Email", def: "", max: 100, kind: "email" },
];
export const MENU_FIELDS: FieldDef[] = [
  ...TAB_KEYS.map(key => ({ key: tabField(key), label: TAB_DEFAULTS[key], def: TAB_DEFAULTS[key], max: 8, kind: "line" as Kind })),
  ...GROUP_KEYS.map(key => ({ key: groupField(key), label: GROUP_DEFAULTS[key], def: GROUP_DEFAULTS[key], max: 8, kind: "line" as Kind })),
];
export const TEXT_FIELDS: FieldDef[] = [...BRAND_FIELDS, ...HOME_FIELDS, ...MENU_FIELDS];
export const TEXT_KEYS = TEXT_FIELDS.map(field => field.key);
const FIELD_BY_KEY = new Map(TEXT_FIELDS.map(field => [field.key, field]));
export const fieldOf = (key: string) => FIELD_BY_KEY.get(key);

/**
 * Everything the page needs to show the site: texts (defaults filled in), the colour set, and (R32) whether new members
 * need an invitation ("closed") or anyone may log in and apply ("open", the default).
 */
export type SiteSettings = Record<string, string> & { theme: ThemeId; memberGate: MemberGate };
export type MemberGate = "open" | "closed";
/** R32: shown instead of the 「第一次使用」 text while the gate is closed (D-073). R45 (D-086): an invitation, not a
 * refusal; a login that was turned away gets NOT_MEMBER_TEXT in front of it. */
export const GATE_CLOSED_TEXT = "網站僅限本廠志工使用。";
export const NOT_MEMBER_TEXT = "此 LINE 帳號尚未加入本隊。";

export function defaultSettings(): SiteSettings {
  const result: Record<string, string> = {};
  for (const field of TEXT_FIELDS) result[field.key] = field.def;
  return { ...result, theme: DEFAULT_THEME, memberGate: "open" } as SiteSettings;
}

const LINE_URL = /^https:\/\/(lin\.ee|line\.me|page\.line\.me)\/[A-Za-z0-9._~\/?=&%@+#-]{1,90}$/;
const LINE_ID = /^@?[A-Za-z0-9._-]{2,30}$/;
const EMAIL = /^[^\s@<>"'()]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const PHONE = /^[0-9+()#*\- 轉分機]{3,20}$/;

/**
 * Cleans one value. Returns the text to keep ("" = empty), or null when it is not allowed.
 * Empty is always accepted here; the caller decides whether empty means "default" or "hidden".
 */
export function cleanField(field: FieldDef, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const multiline = field.kind === "multiline";
  const normalized = value.replace(/\r\n?/g, "\n");
  if ((multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(normalized)) return null;
  const text = multiline ? normalized.trim().replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n") : normalized.trim();
  if (text === "") return "";
  if (Array.from(text).length > field.max) return null;
  if (field.kind === "mark" && /\s/.test(text)) return null;
  if (field.kind === "phone" && !PHONE.test(text)) return null;
  if (field.kind === "lineId" && !LINE_URL.test(text) && !LINE_ID.test(text)) return null;
  if (field.kind === "email" && !EMAIL.test(text)) return null;
  return text;
}

/** Settings from stored overrides (or a public API answer): unknown or invalid values fall back to the default. */
export function mergeSettings(raw: unknown): SiteSettings {
  const result = defaultSettings();
  if (!raw || typeof raw !== "object") return result;
  const source = raw as Record<string, unknown>;
  for (const field of TEXT_FIELDS) {
    const value = source[field.key];
    if (value === undefined || value === null) continue;
    const text = cleanField(field, value);
    if (text === null) continue;
    if (text !== "" || field.blankable) result[field.key] = text;
  }
  if (isTheme(source.theme)) result.theme = source.theme;
  if (source.memberGate === "closed") result.memberGate = "closed";
  return result;
}

/** tel: address for a phone number (extension removed), or null. */
export function telHref(phone: string): string | null {
  const main = phone.split(/#|轉|分機/)[0].replace(/[^0-9+]/g, "");
  return main.length >= 3 ? "tel:" + main : null;
}

/** Add-friend address and the text to show for a LINE official account. */
export function lineContact(value: string): { href: string; text: string } | null {
  if (!value) return null;
  if (LINE_URL.test(value)) return { href: value, text: "加入 LINE 官方帳號" };
  if (!LINE_ID.test(value)) return null;
  const id = value.replace(/^@/, "");
  return { href: "https://line.me/R/ti/p/%40" + encodeURIComponent(id), text: "@" + id };
}

// ---------------------------------------------------------------- privacy notice (個資告知)
// Every saved change becomes a new version "YYYY-MM-DD-vN" (Taiwan date, N counts up from the built-in version), and
// the full text of each version is kept. Applications record the version the applicant agreed to.
// R55 (D-096): the built-in notice is kept word for word (people agreed to this version), so it still says 出勤
export const DEFAULT_PRIVACY_VERSION = "2026-12-05-v2";
export const DEFAULT_PRIVACY_SEQ = 2;
export const DEFAULT_PRIVACY_HTML =
  "<p>本平台蒐集您的真實姓名、LINE 顯示名稱與 LINE 帳號識別碼，以及您的班次登記、出勤與服務時數、上傳的照片與影片（檔名會加上您的志工編號），" +
  "用於確認志工身分、排班聯繫、服務與活動紀錄，不會提供給第三方。資料保存在本平台使用的 Google 雲端資料庫，管理員可匯出到管理用的 Google 試算表與雲端硬碟。" +
  "資料在本平台營運期間保存，停止使用本平台時將全部刪除；您可以隨時聯絡管理員查詢、更正或刪除您的資料。</p>";
export const PRIVACY_TEXT_MAX = 3000;
export const PRIVACY_HTML_MAX = 12000;
export const PRIVACY_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}-v\d{1,5}$/;

export function privacyVersion(seq: number, now: Date): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10) + "-v" + seq;
}
