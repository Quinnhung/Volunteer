import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { QUOTA_TEXT, batchGet, commit, firestoreQuotaHits, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, docName, fail, getCaller, json, uploaderCode } from "./access";
import { changeText } from "../src/changeNote";
import { CANCEL_HOURS, adminTodoForLine, clearChangeNotes, myShiftsForLine, serviceRecords, shiftsForLine, volunteerShiftData, volunteerShiftItems } from "./scheduling";
import type { LineMyShift, LineShift, VolunteerShiftItem } from "./scheduling";
import { announcementsForLine } from "./announcements";
import { DRIVE_WARN_SHARE, STATUS_PATH, driveSpaceOf, needsAttention } from "./backup";
import { publicSettings } from "./siteSettings";
import type { SiteSettings, ThemeId } from "../src/siteConfig";
import { defaultSettings, tabNameIn } from "../src/siteConfig";
import { emptyTotals, totalsLine } from "../src/taskKinds";
import { clockRange, hourText, whenText } from "../src/timeText";
import { WEBHOOK_BODY_LIMIT, readLimitedBytes } from "./body";

// R26 (2026-12-08, D-066): LINE bot on a LINE Official Account in the same provider as LINE Login, so a LINE user
// ID in a webhook is the same as the LINE sub the site stores. Replies only (Reply API: no monthly message quota);
// the bot never pushes. Every reply is a Flex Message.
// R28 (2026-12-08, D-069): the full command set. LINE is for looking things up; signing up, cancelling and uploading
// photos stay on the site (buttons at the bottom of the cards open the right tab). Chinese words for buttons and the
// rich menu, English slash words for typing; English words ignore upper/lower case.
// R38 (2026-12-10, D-079): the bot uses the site's tab names (網站設定 → 功能表名稱) in cards, buttons and quick replies.
// 可登記班次 became 任務清單 (as the site's tab did in R34); the old word and the default names always still work, and a
// renamed 我的班表／任務清單／上傳照片 works as a command too.
//
// - POST /api/line/webhook                 LINE Platform → here. Checks X-Line-Signature, answers 200 at once and
//                                          handles the events afterwards (waitUntil).
//   Group chat (only the bound group, only an active admin; anything else gets no reply):
//     /綁定群組 /bind (super admin) · /今日任務 /today · /明日任務 /tomorrow · /本週任務 /week · /下週任務 /nextWeek ·
//     /未來N天任務 /nextN (N = 1～12) · /有名額任務 /open · /群組指令 /adminHelp
//   R46 (D-087): 班表／班次 became 任務 (a 任務 can be duty, a course or an event); every older word still works
//   (/今日班表, /本週班表, /有名額班次, /缺額班次 …), and 周 is read as 週 in every command (never in the name after /查志工).
//   /本週任務 starts today (the days already gone are left out).
//   One-to-one chat, active volunteer or admin:
//     我的班表 /my · 任務清單 (可登記班次) /shifts · 我的時數 /hours · 最新公告 /news · 上傳照片 /photo ·
//     功能選單 說明 /help (and any other text)
//   One-to-one chat, admins only (never answered in a group, so nothing private is posted there):
//     /待辦 /管理 /status · /查志工 <姓名或編號> (/查 <…>) · the group schedule commands above
//   Anyone else (not an active volunteer or admin) gets a short welcome card saying the account is for the unit's members.
// R45 (D-086): the words on the cards are inviting rather than pressing (尚有 N 位, 有名額班次, 歡迎登記, 未出席); the old
// command /缺額班次 still works.
// - GET  /api/admin/line-bot/status        super admin: configured or not, bot name, webhook URL and whether LINE uses
//                                          it, bound group
// - POST /api/admin/line-bot/unbind        super admin: forget the bound group
//
// The request log keeps only the path (no user ID, group ID, text, name searched for or reply token).

export const LINE_PATH = "systemIntegrations/lineMessaging";
const LINE_API = "https://api.line.me/v2/bot";
const USER_ID = /^U[0-9a-f]{32}$/;
const GROUP_ID = /^C[0-9a-f]{32}$/;
const TAIPEI_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const MAX_SHIFTS_PER_DAY = 8;
const MAX_MY_SHIFTS = 10;
// R34 (D-075): the "到網站登記" buttons open "/#gaps" — the site's 任務清單 on 有名額 (shifts that can be signed up for
// now and still have places).
/** R28: 有名額班次 (R45; was 缺額班次) and 任務清單 (R38; was 可登記班次) look this many days ahead and list at most LIST_MAX shifts */
export const LIST_DAYS = 14;
/** R46: /未來N天任務 shows one card per day, and LINE allows at most 12 cards in a carousel */
export const NEXT_DAYS_MAX = 12;
/** R46: LINE refuses a carousel over 50 KB; the cards are made smaller (fewer shifts per day) to stay under this */
const CAROUSEL_BYTES_MAX = 45_000;
export const LIST_MAX = 10;
const HOURS_RECENT = 5;
const NEWS_MAX = 5;
export const LOOKUP_MAX = 5;
const encoder = new TextEncoder();

/** Main colour of each theme (same as --brand in styles.css), for card headers and buttons. */
export const THEME_COLORS: Record<ThemeId, string> = {
  forest: "#1e6746", harbor: "#1f5c8f", terracotta: "#9e4127", berry: "#77406f", graphite: "#34444f",
};

/** Command words. English words are matched without regard to upper/lower case. /查志工 takes a name or number after it. */
export const COMMANDS = {
  bind: ["/綁定群組", "/bind"],
  // R46 (D-087): the first word is the one shown on the cards; the others are older words and short forms
  today: ["/今日任務", "/今天任務", "/今日班表", "/today"],
  tomorrow: ["/明日任務", "/明天任務", "/明日班表", "/tomorrow"],
  thisWeek: ["/本週任務", "/本週班表", "/week", "/weekList"],
  nextWeek: ["/下週任務", "/下週班表", "/nextWeek"],
  /** R46: /未來N天任務 — the number is read by parseCommand (NEXT_DAYS), these words are not matched as they are */
  nextDays: [] as string[],
  open: ["/有名額任務", "/有名額班次", "/缺額班次", "/缺額任務", "/open"],
  groupHelp: ["/群組指令", "/指令", "/adminHelp"],
  mine: ["我的班表", "/我的班表", "班表", "/my"],
  shifts: ["任務清單", "/任務清單", "可登記班次", "/可登記班次", "/shifts"],
  // R55 (D-096): shown as 服務紀錄 (the site's word); 我的時數 still works (rich menus may send it)
  hours: ["服務紀錄", "/服務紀錄", "我的時數", "/我的時數", "/hours"],
  news: ["最新公告", "/最新公告", "/news"],
  photo: ["上傳照片", "/上傳照片", "/photo"],
  help: ["功能選單", "/功能選單", "說明", "/說明", "/help"],
  todo: ["/待辦", "待辦", "/管理", "/status"],
  lookup: ["/查志工", "/查"],
};
type CommandKey = keyof typeof COMMANDS;
const GROUP_COMMANDS: CommandKey[] = ["bind", "today", "tomorrow", "thisWeek", "nextWeek", "nextDays", "open", "groupHelp"];
const SCHEDULE_COMMANDS: CommandKey[] = ["today", "tomorrow", "thisWeek", "nextWeek", "nextDays", "open", "groupHelp"];

type WaitUntil = (promise: Promise<unknown>) => void;
type LineEvent = {
  type?: string; replyToken?: string; mode?: string;
  source?: { type?: string; userId?: string; groupId?: string };
  message?: { type?: string; text?: string };
};
type Flex = Record<string, unknown>;

export function isLineBotConfigured(env: Env): boolean {
  return Boolean(env.LINE_MESSAGING_CHANNEL_SECRET && env.LINE_MESSAGING_ACCESS_TOKEN);
}

// ---------------------------------------------------------------- signature

function b64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
/** X-Line-Signature: base64 HMAC-SHA256 of the raw body with the channel secret. Compared in constant time. */
export async function validSignature(secret: string, body: Uint8Array<ArrayBuffer>, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, body)));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------- time and text

function taipeiParts(ms: number) {
  const d = new Date(ms + TAIPEI_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), w: d.getUTCDay(), hh: d.getUTCHours(), mm: d.getUTCMinutes() };
}
const iso = (value: unknown): string => (typeof value === "string" ? value : "");
// R55 (D-096): times as on the site — "下午 14:00–16:00", "12/20（日）下午 14:00" (src/timeText.ts)
const hm = hourText;
function dayLabel(ms: number): string { const p = taipeiParts(ms); return p.m + "/" + p.d + "（" + WEEKDAYS[p.w] + "）"; }
const dateTime = whenText;
/** 00:00 Taiwan time of the day containing `nowMs`, plus `days` days. */
export function dayStart(nowMs: number, days = 0): number {
  const p = taipeiParts(nowMs);
  return Date.UTC(p.y, p.m - 1, p.d + days) - TAIPEI_MS;
}
/** Monday 00:00 Taiwan time of the week containing `nowMs`, plus `weeks` weeks (Taiwan weeks run Monday to Sunday). */
export function weekStart(nowMs: number, weeks = 0): number {
  const p = taipeiParts(nowMs);
  const offset = (p.w + 6) % 7;
  return Date.UTC(p.y, p.m - 1, p.d - offset + weeks * 7) - TAIPEI_MS;
}
/** LINE refuses empty text; long text is cut so a card stays well under the size limit. */
function text(value: string, max = 300): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return "—";
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}
function hoursText(hours: number): string {
  const rounded = Math.round(hours * 10) / 10;
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + " 小時";
}
function unitName(settings: SiteSettings): string {
  if (settings.orgName) return settings.orgName;
  if (settings.subtitle && settings.subtitle !== "Volunteer Flow Sync") return settings.subtitle;
  return settings.siteName;
}
const colorOf = (settings: SiteSettings) => THEME_COLORS[settings.theme] ?? THEME_COLORS.forest;

/** R38 (D-079): the site's tab names, for card titles, buttons and quick replies. */
export type TabNames = { mine: string; open: string; photos: string; tasks: string; roster: string; reports: string; system: string };
export function namesOf(settings: SiteSettings): TabNames {
  return { mine: tabNameIn(settings, "mine"), open: tabNameIn(settings, "open"), photos: tabNameIn(settings, "photos"),
    tasks: tabNameIn(settings, "tasks"), roster: tabNameIn(settings, "roster"), reports: tabNameIn(settings, "reports"),
    system: tabNameIn(settings, "system") };
}
/** R38: tab names that are also one-to-one commands. The words in COMMANDS (the default names) always work too. */
const NAMED_COMMANDS: Array<[keyof TabNames, CommandKey]> = [["mine", "mine"], ["open", "shifts"], ["photos", "photo"]];

// ---------------------------------------------------------------- Flex Message builders

const GREY = "#666666", AMBER = "#b45309", GREEN = "#15803d", ALERT = "#c2410c";
function span(t: string, extra: Flex = {}): Flex { return { type: "text", text: text(t), wrap: true, size: "sm", ...extra }; }
function note(t: string): Flex { return span(t, { color: GREY, size: "xs" }); }
function header(title: string, color: string, sub?: string): Flex {
  const contents: Flex[] = [{ type: "text", text: text(title, 60), weight: "bold", color: "#ffffff", size: "md", wrap: true }];
  if (sub) contents.push({ type: "text", text: text(sub, 60), color: "#ffffffcc", size: "xs", wrap: true });
  return { type: "box", layout: "vertical", backgroundColor: color, paddingAll: "12px", contents };
}
/** Footer with one to three link buttons (the first one filled, the others outlined). */
function buttons(color: string, links: Array<[string, string]>): Flex {
  return { type: "box", layout: "vertical", spacing: "sm", contents: links.map(([label, uri], i): Flex => ({
    type: "button", style: i === 0 ? "primary" : "secondary", ...(i === 0 ? { color } : {}), height: "sm",
    action: { type: "uri", label: text(label, 20), uri },
  })) };
}
function button(label: string, uri: string, color: string): Flex { return buttons(color, [[label, uri]]); }
function bubble(head: Flex, body: Flex[], footer?: Flex): Flex {
  const out: Flex = { type: "bubble", size: "mega", header: head, body: { type: "box", layout: "vertical", spacing: "md", contents: body.length ? body : [span("—")] } };
  if (footer) out.footer = footer;
  return out;
}
/** Rows with a separator between them. */
function rows(items: Flex[]): Flex[] { return items.flatMap((item, i) => (i ? [{ type: "separator" } as Flex, item] : [item])); }
function stack(contents: Flex[]): Flex { return { type: "box", layout: "vertical", spacing: "xs", contents }; }

/** Quick-reply buttons under one-to-one answers (LINE allows 13; labels at most 20 characters; tab names at most 8). */
export function quickItems(admin: boolean, settings: SiteSettings): Array<[string, string]> {
  const n = namesOf(settings);
  const items: Array<[string, string]> = [n.mine, n.open, "服務紀錄", "最新公告", n.photos, "功能選單"].map((word) => [word, word]);
  if (admin) items.splice(5, 0, ["待辦", "/待辦"]);
  return items;
}
function flex(altText: string, contents: Flex, quick?: Array<[string, string]>): Flex {
  const message: Flex = { type: "flex", altText: text(altText, 390), contents };
  if (quick?.length) message.quickReply = { items: quick.slice(0, 13).map(([label, said]) => ({ type: "action", action: { type: "message", label: text(label, 20), text: said } })) };
  return message;
}

/** R41 (D-082): 增能課程 and 活動 are labelled like 彈性時段 */
function kindNote(kind: string | undefined, flexible: boolean): string {
  return kind === "training" ? "（增能課程）" : kind === "event" ? "（活動）" : flexible ? "（彈性時段）" : "";
}

function shiftBox(shift: LineShift): Flex {
  const time = clockRange(shift.startAt, shift.endAt) + kindNote(shift.taskKind, shift.flexible);
  const names = shift.registered.map((r) => r.name + (shift.flexible && r.startAt ? " " + hm(r.startAt) : "")).join("、");
  const need = shift.remaining === null ? "不限人數" : shift.remaining > 0 ? "還有 " + shift.remaining + " 個名額" : "已額滿";
  const contents: Flex[] = [
    span(time + "　" + shift.taskTitle, { weight: "bold" }),
    span("已登記（" + shift.registered.length + "）：" + (names || "歡迎登記"), { color: "#444444" }),
    span(need, { color: shift.remaining !== null && shift.remaining > 0 ? AMBER : GREY, size: "xs" }),
  ];
  if (shift.waitlisted.length) contents.push(note("候補：" + shift.waitlisted.join("、")));
  if (shift.location) contents.push(note("地點：" + shift.location));
  return stack(contents);
}
function dayBody(list: LineShift[], perDay = MAX_SHIFTS_PER_DAY): Flex[] {
  const body = rows(list.slice(0, perDay).map(shiftBox));
  if (list.length > perDay) body.push(note("還有 " + (list.length - perDay) + " 個班次，請到網站查看"));
  return body;
}
function rangeLabel(fromMs: number, toMs: number): string {
  const last = toMs - DAY_MS;
  return last <= fromMs ? dayLabel(fromMs) : dayLabel(fromMs) + "～" + dayLabel(last);
}
function missingOf(shifts: LineShift[]): number { return shifts.reduce((sum, s) => sum + (s.remaining ?? 0), 0); }

/**
 * One card per day with shifts, for [fromMs, toMs) (R46: the range is the real one — /本週任務 from today, /未來N天任務
 * for N days; at most NEXT_DAYS_MAX days, LINE's carousel limit). `emptyText` is said when there is nothing.
 */
export function weekMessage(shifts: LineShift[], fromMs: number, label: string, settings: SiteSettings, site: string,
  toMs = fromMs + 7 * DAY_MS, emptyText = label.replace(/任務$/, "") + "沒有安排任務。"): Flex {
  const color = colorOf(settings);
  const range = rangeLabel(fromMs, toMs);
  const link = button("到網站登記", site + "/#gaps", color);
  if (shifts.length === 0) {
    return flex(label + " " + range + "：沒有安排任務", bubble(header(label, color, range), [span(emptyText)], link));
  }
  const days = new Map<number, LineShift[]>();
  for (const shift of shifts) {
    const key = dayStart(Date.parse(shift.startAt));
    days.set(key, [...(days.get(key) ?? []), shift]);
  }
  const ordered = [...days.entries()].sort((a, b) => a[0] - b[0]);
  // R46: many busy days could pass LINE's 50 KB; show fewer shifts per day (the rest are on the site) until it fits
  let perDay = MAX_SHIFTS_PER_DAY;
  let contents: Flex;
  for (;;) {
    const bubbles = ordered.map(([day, list]) => bubble(header(dayLabel(day), color, label), dayBody(list, perDay), link));
    contents = bubbles.length === 1 ? bubbles[0] : { type: "carousel", contents: bubbles };
    if (perDay <= 2 || new TextEncoder().encode(JSON.stringify(contents)).length <= CAROUSEL_BYTES_MAX) break;
    perDay -= 1;
  }
  const missing = missingOf(shifts);
  const alt = label + " " + range + "：" + shifts.length + " 個班次" + (missing ? "，還有 " + missing + " 個名額" : "");
  return flex(alt, contents);
}

/** R28: 今日任務 / 明日任務 (R46; were 今日班表 / 明日班表) — one card for one day. */
export function dayMessage(shifts: LineShift[], dayMs: number, label: string, settings: SiteSettings, site: string): Flex {
  const color = colorOf(settings);
  const link = button("到網站登記", site + "/#gaps", color);
  if (shifts.length === 0) return flex(label + " " + dayLabel(dayMs) + "：沒有安排任務", bubble(header(label, color, dayLabel(dayMs)), [span(label.slice(0, 2) + "沒有安排任務。")], link));
  const missing = missingOf(shifts);
  const alt = label + " " + dayLabel(dayMs) + "：" + shifts.length + " 個班次" + (missing ? "，還有 " + missing + " 個名額" : "");
  return flex(alt, bubble(header(label, color, dayLabel(dayMs)), dayBody(shifts), link));
}

type ListShift = Pick<VolunteerShiftItem, "taskTitle" | "location" | "startAt" | "endAt" | "remaining" | "kind" | "signupState" | "myStatus" | "latestStartAt">
  & { signupOpensAt?: unknown; status?: unknown }
  & { taskKind?: string };
function timeRange(item: Pick<ListShift, "startAt" | "endAt" | "kind" | "taskKind">): string {
  return dateTime(iso(item.startAt)) + "–" + hm(iso(item.endAt)) + kindNote(item.taskKind, item.kind === "flexible");
}

/** R28: 有名額任務 (R46; R45 有名額班次, before that 缺額班次; group, admins) — shifts in the next LIST_DAYS days that
 * are open for sign-up and still have places. */
export function openShifts(items: ListShift[], nowMs: number): ListShift[] {
  const until = nowMs + LIST_DAYS * DAY_MS;
  // R55 (D-096): like 有名額 on the site, also shifts whose sign-up has not opened yet (labelled 「… 開始登記」)
  return items.filter((item) => item.status !== "cancelled" && (Date.parse(iso(item.startAt)) || 0) < until &&
    ((item.signupState === "open" && item.remaining !== null && item.remaining > 0) || (item.signupState === "not_yet" && item.remaining !== 0)));
}
export function openMessage(items: ListShift[], settings: SiteSettings, site: string): Flex {
  const color = colorOf(settings);
  const body = rows(items.slice(0, LIST_MAX).map((item) => stack([
    span(timeRange(item), { weight: "bold" }), span(item.taskTitle), roomSpan(item),
    ...(item.location ? [note("地點：" + item.location)] : []),
  ])));
  if (items.length === 0) body.push(span("未來 " + LIST_DAYS + " 天的任務皆已額滿。"));
  if (items.length > LIST_MAX) body.push(note("還有 " + (items.length - LIST_MAX) + " 個，請點下方按鈕到網站看全部"));
  const missing = items.reduce((sum, item) => sum + (item.remaining ?? 0), 0);
  const alt = items.length ? "有名額任務：未來 " + LIST_DAYS + " 天有 " + items.length + " 個班次，還有 " + missing + " 個名額" : "有名額任務：未來 " + LIST_DAYS + " 天的任務皆已額滿";
  return flex(alt, bubble(header("有名額任務", color, "未來 " + LIST_DAYS + " 天"), body, button("到網站登記", site + "/#gaps", color)));
}

/** R28: 任務清單 (one-to-one; R38, was 可登記班次) — shifts in the next LIST_DAYS days that are open for sign-up and that
 * this person has not signed up for or joined the waitlist of (full ones can still be waitlisted). */
export function signupShifts(items: ListShift[], nowMs: number): ListShift[] {
  const until = nowMs + LIST_DAYS * DAY_MS;
  // R55 (D-096): also shifts whose sign-up has not opened yet, as on the site
  return items.filter((item) => (item.signupState === "open" || (item.signupState === "not_yet" && item.remaining !== 0)) && item.status !== "cancelled" &&
    item.myStatus !== "active" && item.myStatus !== "waitlisted" && (Date.parse(iso(item.startAt)) || 0) < until);
}
/** R55 (D-096): the status line under a shift, in the site's words */
function roomSpan(item: ListShift): Flex {
  if (item.signupState === "not_yet" && typeof item.signupOpensAt === "string") return span(dateTime(item.signupOpensAt) + " 開始登記", { color: GREY, size: "xs" });
  const room = item.remaining === null ? ["還有名額", GREEN] : item.remaining > 0 ? ["還有 " + item.remaining + " 個名額", GREEN] : ["已額滿，可加入候補", AMBER];
  return span(room[0], { color: room[1], size: "xs" });
}
export function shiftsMessage(items: ListShift[], settings: SiteSettings, site: string, quick: Array<[string, string]>): Flex {
  const color = colorOf(settings);
  const title = namesOf(settings).open;
  // R38: the same words as the site's cards (R55, D-096: 還有 N 個名額, 已額滿，可加入候補, 「… 開始登記」)
  const body = rows(items.slice(0, LIST_MAX).map((item) => {
    return stack([span(timeRange(item), { weight: "bold" }), span(item.taskTitle), roomSpan(item),
      ...(item.location ? [note("地點：" + item.location)] : [])]);
  }));
  if (items.length === 0) body.push(span("未來 " + LIST_DAYS + " 天沒有可以登記的班次。"));
  if (items.length > LIST_MAX) body.push(note("還有 " + (items.length - LIST_MAX) + " 個，請點下方按鈕到網站看全部"));
  body.push(note("登記請到網站操作。"));
  const alt = title + "：未來 " + LIST_DAYS + " 天" + (items.length ? "有 " + items.length + " 個可登記或候補的班次" : "沒有可以登記的班次");
  return flex(alt, bubble(header(title, color, "未來 " + LIST_DAYS + " 天可登記或候補"), body, button("到網站登記", site + "/#gaps", color)), quick);
}

export function myMessage(items: LineMyShift[], name: string, settings: SiteSettings, site: string, quick: Array<[string, string]> = quickItems(false, settings), nowMs = Date.now()): Flex {
  const color = colorOf(settings);
  const n = namesOf(settings);
  const body: Flex[] = [];
  for (const item of items.slice(0, MAX_MY_SHIFTS)) {
    const start = item.myStartAt ?? item.startAt;
    const parts: Flex[] = [span(dateTime(start) + "–" + hm(item.endAt), { weight: "bold" })];
    // R57 (D-098): shown once after an admin changed the date／time or place (cleared after this reply)
    if (changeText(item.change)) parts.push(span(changeText(item.change), { color: ALERT, weight: "bold", size: "sm" }));
    parts.push(span(item.taskTitle + kindNote(item.taskKind, false)));
    parts.push(span(item.status === "active" ? "✓ 你已登記" : "候補中", { color: item.status === "active" ? GREEN : AMBER, size: "xs" }));
    if (item.status === "active") {
      const deadline = Date.parse(start) - CANCEL_HOURS * 3600_000;
      // R55 (D-096): the site's words
      parts.push(note(nowMs < deadline ? dateTime(new Date(deadline).toISOString()) + "後，不可自行取消" : "不可取消，如需請假，請聯繫廠內人員"));
    }
    if (item.location) parts.push(note("地點：" + item.location));
    body.push(stack(parts));
  }
  const list = rows(body);
  if (items.length === 0) list.push(span("目前沒有登記的班次。"));
  if (items.length > MAX_MY_SHIFTS) list.push(note("還有 " + (items.length - MAX_MY_SHIFTS) + " 個，請到網站查看"));
  const alt = n.mine + "：" + (items.length ? items.length + " 個班次，最近 " + dayLabel(Date.parse(items[0].myStartAt ?? items[0].startAt)) : "目前沒有登記的班次");
  return flex(alt, bubble(header(n.mine, color, text(name, 30)), list,
    buttons(color, [["到網站「" + n.mine + "」", site + "/#mine"], ["找有名額的班次", site + "/#gaps"]])), quick);
}

type Records = Awaited<ReturnType<typeof serviceRecords>>;
/** R28: 我的時數 — the same totals as 服務紀錄 on the site's 我的班表, and the last few shifts. R40 (D-081): this year
 * only, with a small line saying earlier years are on the site. */
export function hoursMessage(records: Records, name: string, settings: SiteSettings, site: string, quick: Array<[string, string]>): Flex {
  const color = colorOf(settings);
  // R41 (D-082): three lines — 執勤 (service hours), 增能課程 (training hours), 活動 (times)
  const t = records.totals ?? emptyTotals();
  const body: Flex[] = [stack([
    note(records.year + "年"),
    span("執勤 " + t.dutyCount + " 次・服務時數 " + hoursText(t.dutyHours), { weight: "bold", size: "md" }),
    span("增能課程 " + t.trainingCount + " 次・" + hoursText(t.trainingHours), { weight: "bold" }),
    span("活動 " + t.eventCount + " 次", { weight: "bold" }),
  ])];
  const recent = records.items.slice(0, HOURS_RECENT);
  if (recent.length) {
    body.push({ type: "separator" }, note("最近 " + recent.length + " 次"));
    for (const item of recent) {
      const state = item.attendance === "present"
        ? item.kind === "event" ? "出席活動" : "出席" + (item.serviceHours !== null ? " " + hoursText(item.serviceHours) : "")
        : item.attendance === "absent" ? "未出席" : "待確認";
      body.push(stack([span(dayLabel(Date.parse(iso(item.startAt))) + "　" + item.taskTitle + kindNote(item.kind, false)),
        span(state, { color: item.attendance === "present" ? GREEN : item.attendance === "absent" ? GREY : AMBER, size: "xs" })]));
    }
  } else {
    body.push(note(records.year + "年還沒有服務紀錄。"));
  }
  body.push({ type: "text", text: "歷年紀錄請到網站查看", size: "xs", color: GREY, wrap: false });
  const alt = "服務紀錄：" + records.year + "年執勤 " + t.dutyCount + " 次，" + hoursText(t.dutyHours) +
    (t.trainingCount ? "；增能課程 " + t.trainingCount + " 次，" + hoursText(t.trainingHours) : "") + (t.eventCount ? "；活動 " + t.eventCount + " 次" : "");
  return flex(alt, bubble(header("服務紀錄", color, text(name, 30)), body, button("到網站「" + namesOf(settings).mine + "」看服務紀錄", site + "/#mine", color)), quick);
}

type NewsItem = { title: string; text: string; pinned: boolean; publishedAt: string | null };
/** R28: 最新公告 — pinned announcements with a short summary, then the newest titles. */
export function newsMessage(items: NewsItem[], settings: SiteSettings, site: string, quick: Array<[string, string]>): Flex {
  const color = colorOf(settings);
  const body = rows(items.slice(0, NEWS_MAX).map((item) => {
    const parts: Flex[] = [span((item.pinned ? "📌 " : "") + item.title, { weight: "bold" })];
    if (item.publishedAt) parts.push(note(dayLabel(Date.parse(item.publishedAt))));
    if (item.pinned && item.text.trim()) parts.push(span(text(item.text, 80), { color: "#444444", size: "xs" }));
    return stack(parts);
  }));
  if (items.length === 0) body.push(span("目前沒有公告。"));
  const alt = items.length ? "最新公告：" + items[0].title : "最新公告：目前沒有公告";
  return flex(alt, bubble(header("最新公告", color, unitName(settings)), body, button("到網站看全文", site + "/", color)), quick);
}

/** R28: 上傳照片 — the code added to the names of photos this person uploads, and a button to the upload page. */
export function photoMessage(code: string, settings: SiteSettings, site: string, quick: Array<[string, string]>): Flex {
  const color = colorOf(settings);
  const title = namesOf(settings).photos;
  return flex(title + "：你的檔名識別碼是 " + code, bubble(header(title, color), [
    span("你的檔名識別碼：" + code, { weight: "bold" }),
    span("在網站上傳的照片，檔名會自動加上這個識別碼，方便管理員知道是誰拍的。"),
    note("請用網站上傳原始檔；用 LINE 傳照片會被壓縮。"),
  ], button("到網站「" + title + "」", site + "/#photos", color)), quick);
}

export function helpMessage(settings: SiteSettings, site: string, admin = false): Flex {
  const color = colorOf(settings);
  const n = namesOf(settings);
  const line = (cmd: string, what: string) => stack([span(cmd, { weight: "bold" }), note(what)]);
  const body: Flex[] = [
    span("點下方按鈕，或直接傳下面的文字："),
    line(n.mine, "接下來登記和候補的班次、可取消期限"),
    line(n.open, "未來 " + LIST_DAYS + " 天還能登記或候補的班次"),
    line("服務紀錄", "今年的出席次數、服務時數與最近紀錄"),
    line("最新公告", "置頂公告與最新公告"),
    line(n.photos, "檔名識別碼與上傳頁面"),
  ];
  if (admin) {
    body.push({ type: "separator" }, note("管理員（只在私訊回覆）"),
      line("/待辦", "待審核、待確認出席、候補等待處理的數量"),
      line("/查志工 姓名或編號", "某位志工的排班與累計時數"),
      line(GROUP_WORDS, "全隊的任務（和群組指令相同，可先在私訊看卡片）"));
  }
  body.push(note("登記、取消與上傳照片請到網站操作。"));
  return flex("功能選單：" + [n.mine, n.open, "服務紀錄", "最新公告", n.photos].join("、"), bubble(header(unitName(settings), color, "功能選單"), body, button("開啟網站", site + "/", color)), quickItems(admin, settings));
}

/** R46 (D-087): the group commands as shown on the cards and in 系統設定 */
export const GROUP_WORDS = "/今日任務 /明日任務 /本週任務 /下週任務 /未來5天任務 /有名額任務";

/** R28: /群組指令 — what admins can type in the bound group. */
export function groupHelpMessage(settings: SiteSettings): Flex {
  const color = colorOf(settings);
  const line = (cmd: string, what: string) => stack([span(cmd, { weight: "bold" }), note(what)]);
  return flex("群組指令：" + GROUP_WORDS, bubble(header("群組指令", color, "管理員在這個群組輸入"), [
    line("/今日任務（/today）", "今天的任務、地點與執勤人員"),
    line("/明日任務（/tomorrow）", "明天的任務與執勤人員"),
    line("/本週任務（/week）", "今天到本週日的任務"),
    line("/下週任務（/nextWeek）", "下週一到週日的任務與名額"),
    line("/未來5天任務（/next5）", "從今天起 5 天的任務；天數可改 1～" + NEXT_DAYS_MAX + "，例如 /未來3天"),
    line("/有名額任務（/open）", "未來 " + LIST_DAYS + " 天還有名額的任務"),
    note("「週」「周」都可以；舊的指令（例如 /今日班表、/有名額班次）也照樣可用。"),
    note("只有管理員輸入才會回覆。/待辦、/查志工 請私訊機器人使用。"),
  ]));
}

/** R46: /未來N天任務 with N outside 1～NEXT_DAYS_MAX */
export function nextDaysLimitMessage(settings: SiteSettings, quick?: Array<[string, string]>): Flex {
  return noticeMessage("未來幾天的任務", "一次最多查 " + NEXT_DAYS_MAX + " 天，請輸入 1～" + NEXT_DAYS_MAX + " 天，例如 /未來5天任務。" +
    "要看更久以後，可以輸入 /有名額任務（未來 " + LIST_DAYS + " 天還有名額的任務）或到網站查看。", settings, quick);
}

/** Answer to anyone who is not an active volunteer or admin of this unit. R45 (D-086): a welcome, not a refusal. */
export function outsiderMessage(settings: SiteSettings): Flex {
  const color = colorOf(settings);
  const unit = unitName(settings);
  const welcome = "歡迎來到「" + unit + "」！此帳號提供本隊成員查詢班表使用。";
  return flex(welcome, bubble(header(unit, color), [
    span(welcome),
    note("本隊志工若剛完成加入手續，請等管理員核准後再試。"),
  ]));
}

function noticeMessage(title: string, message: string, settings: SiteSettings, quick?: Array<[string, string]>): Flex {
  return flex(message, bubble(header(title, colorOf(settings)), [span(message)]), quick);
}

// ---------------------------------------------------------------- admin: /待辦 and /查志工

export type Todo = {
  pendingApplications: number; pendingAttendance: number; waitlistShifts: number; waitlistWithRoom: number;
  /** super admin only */
  newIssues?: number; backup?: { at: string | null; ok: boolean | null; attention: boolean; driveShare?: number | null };
};
export function todoMessage(todo: Todo, settings: SiteSettings, site: string, quick: Array<[string, string]>): Flex {
  const color = colorOf(settings);
  const n = namesOf(settings);
  const item = (label: string, count: number, unit: string, extra = "") => ({
    type: "box", layout: "horizontal", contents: [
      span(label, { flex: 5 }),
      span(count + " " + unit + extra, { flex: 4, align: "end", weight: count ? "bold" : "regular", color: count ? AMBER : GREY }),
    ],
  } as Flex);
  const body: Flex[] = [
    item("待審核加入申請", todo.pendingApplications, "筆"),
    item("待確認出席", todo.pendingAttendance, "人次"),
    item("有候補的班次", todo.waitlistShifts, "個"),
  ];
  if (todo.waitlistWithRoom) body.push(note("其中 " + todo.waitlistWithRoom + " 個已有空位，可以遞補候補的人。"));
  const links: Array<[string, string]> = [[n.tasks, site + "/#tasks"], [n.roster, site + "/#roster"]];
  if (todo.newIssues !== undefined) {
    body.push({ type: "separator" }, item("未處理問題回報", todo.newIssues, "筆"));
    const b = todo.backup;
    const backupText = !b || !b.at ? "還沒有執行過自動備份" : "上次自動備份 " + dateTime(b.at) + (b.ok === false ? " 失敗" : " 成功");
    body.push(span(backupText, { color: b?.attention ? AMBER : GREY, size: "xs" }));
    // R46 (D-088): the Drive is nearly full (photos and backups stop when it is full)
    if (b?.driveShare != null && b.driveShare >= DRIVE_WARN_SHARE) body.push(span("雲端硬碟已用 " + Math.floor(b.driveShare * 100) + "%，請清理空間", { color: AMBER, size: "xs" }));
    // R38: 系統紀錄與備份 is at the bottom of 資料報表 (R24), not in 系統設定 (where 問題回報 is)
    if (b?.attention) body.push(span("備份需要處理，請到「" + n.reports + " → 系統紀錄與備份」查看。", { color: AMBER, size: "xs" }));
    links.push([n.system, site + "/#system"]);
    if (b?.attention) links.push([n.reports, site + "/#reports"]);
  }
  const total = todo.pendingApplications + todo.pendingAttendance + todo.waitlistShifts + (todo.newIssues ?? 0);
  const alt = "待辦：申請 " + todo.pendingApplications + "、待確認出席 " + todo.pendingAttendance + "、候補班次 " + todo.waitlistShifts +
    (todo.newIssues !== undefined ? "、問題回報 " + todo.newIssues : "");
  return flex(alt, bubble(header("待辦", color, total ? "有 " + total + " 項待處理" : "目前沒有待處理事項"), body, buttons(color, links)), quick);
}

export type Person = { sub: string; realName: string; code: string; status: string };
function normalized(value: string): string { return value.replace(/\s+/g, "").toLowerCase(); }
/** Volunteers whose number (exact) or real name (part of it) matches; exact number, then exact name, then the rest. */
export function findPeople(people: Person[], query: string): Person[] {
  const q = normalized(query);
  if (!q) return [];
  const rank = (p: Person) => (normalized(p.code) === q ? 0 : normalized(p.realName) === q ? 1 : normalized(p.realName).includes(q) ? 2 : 9);
  return people.filter((p) => rank(p) < 9).sort((a, b) => rank(a) - rank(b) || a.realName.localeCompare(b.realName, "zh-Hant"));
}
type Detail = Awaited<ReturnType<typeof volunteerShiftData>>;
export function lookupMessage(query: string, found: Person[], detail: Detail | null, settings: SiteSettings, site: string, quick: Array<[string, string]>): Flex {
  const color = colorOf(settings);
  const rosterName = namesOf(settings).roster;
  const roster = button("到網站「" + rosterName + "」", site + "/#roster", color);
  if (found.length === 0) {
    return flex("查志工：找不到「" + query + "」", bubble(header("查志工", color), [span("找不到符合「" + text(query, 30) + "」的志工。"), note("請輸入姓名的一部分或志工編號，例如：/查志工 王小明")], roster), quick);
  }
  if (found.length > 1 || !detail) {
    const shown = found.slice(0, LOOKUP_MAX);
    const body = rows(shown.map((p) => stack([span(p.realName || "（未填姓名）", { weight: "bold" }), note("編號 " + p.code + (p.status === "suspended" ? "・已停權" : ""))])));
    if (found.length > LOOKUP_MAX) body.push(note("還有 " + (found.length - LOOKUP_MAX) + " 位符合，請輸入更完整的姓名或志工編號。"));
    body.push(note("點下方按鈕查看其中一位。"));
    const picks: Array<[string, string]> = shown.map((p) => [(p.realName || "未填姓名").slice(0, 12) + " " + p.code, "/查志工 " + p.code]);
    return flex("查志工：「" + query + "」有 " + found.length + " 位符合", bubble(header("查志工", color, "有 " + found.length + " 位符合"), body, roster), [...picks, ...quick].slice(0, 13));
  }
  const person = found[0];
  const body: Flex[] = [stack([
    // R41: by type, like 我的時數 (kinds with nothing are left out)
    span(detail.year + "年 " + totalsLine(detail.yearTotals ?? emptyTotals(), "還沒有出席紀錄"), { weight: "bold" }),
    note("編號 " + person.code + (person.status === "suspended" ? "・已停權" : "")),
  ]), { type: "separator" }, note("接下來的班次")];
  const upcoming = detail.upcoming.slice(0, LOOKUP_MAX);
  for (const item of upcoming) {
    const start = item.myStartAt ?? iso(item.startAt);
    body.push(stack([span(dateTime(start) + "　" + item.taskTitle),
      span(item.status === "waitlisted" ? "候補中" : item.started ? "進行中" : "已登記", { color: item.status === "waitlisted" ? AMBER : GREEN, size: "xs" })]));
  }
  if (upcoming.length === 0) body.push(span("沒有登記的班次。"));
  if (detail.upcoming.length > LOOKUP_MAX) body.push(note("還有 " + (detail.upcoming.length - LOOKUP_MAX) + " 個，請到「" + rosterName + "」查看"));
  const alt = "查志工：" + (person.realName || person.code) + "，" + detail.year + "年執勤 " + detail.yearPresentCount + " 次，接下來 " + detail.upcoming.length + " 個班次";
  return flex(alt, bubble(header(person.realName || "（未填姓名）", color, "查志工"), body, roster), quick);
}

async function todoFor(ctx: FirestoreContext, superAdmin: boolean): Promise<Todo> {
  const [applications, work, issues, backup] = await Promise.all([
    runQuery(ctx, "volunteerApplications", { filters: [{ field: "status", op: "EQUAL", value: "pending" }], select: ["status"], limit: 1000 }),
    adminTodoForLine(ctx),
    superAdmin ? runQuery(ctx, "issueReports", { select: ["status"], limit: 1000 }) : Promise.resolve(null),
    superAdmin ? getDocument(ctx, STATUS_PATH) : Promise.resolve(null),
  ]);
  const todo: Todo = { pendingApplications: applications.length, ...work };
  if (superAdmin) {
    // same rule as the problem report list: anything not marked done is new
    todo.newIssues = (issues ?? []).filter((doc) => fromFields(doc.fields).status !== "done").length;
    const values = fromFields(backup?.fields);
    todo.backup = { at: typeof values.autoAt === "string" ? values.autoAt : null, ok: typeof values.autoOk === "boolean" ? values.autoOk : null, attention: needsAttention(values, Date.now()),
      driveShare: driveSpaceOf(values)?.share ?? null };
  }
  return todo;
}

async function lookupFor(ctx: FirestoreContext, query: string): Promise<{ found: Person[]; detail: Detail | null }> {
  const docs = await runQuery(ctx, "volunteers", { select: ["realName", "volunteerCode", "status"], limit: 5000 });
  const people = docs.map((doc) => {
    const v = fromFields(doc.fields);
    return { sub: doc.id, realName: typeof v.realName === "string" ? v.realName : "", status: typeof v.status === "string" ? v.status : "",
      code: uploaderCode({ userSub: doc.id, volunteerCode: typeof v.volunteerCode === "string" ? v.volunteerCode : "" }) };
  });
  const found = findPeople(people, query);
  return { found, detail: found.length === 1 ? await volunteerShiftData(ctx, found[0].sub) : null };
}

// ---------------------------------------------------------------- webhook

async function reply(env: Env, replyToken: string, messages: Flex[]): Promise<boolean> {
  try {
    const response = await fetch(LINE_API + "/message/reply", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.LINE_MESSAGING_ACCESS_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ replyToken, messages }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
async function send(env: Env, token: string, message: Flex, done: string): Promise<string> {
  return (await reply(env, token, [message])) ? done : "reply_failed";
}

type Member = { volunteer: boolean; admin: boolean; superAdmin: boolean; name: string; code: string };
async function memberOf(ctx: FirestoreContext, sub: string): Promise<Member> {
  const docs = await batchGet(ctx, ["volunteers/" + sub, "admins/" + sub, "users/" + sub]);
  const volunteer = fromFields(docs.get("volunteers/" + sub)?.fields);
  const admin = fromFields(docs.get("admins/" + sub)?.fields);
  const user = fromFields(docs.get("users/" + sub)?.fields);
  const isAdmin = admin.status === "active" && (admin.role === "admin" || admin.role === "super_admin");
  const name = (typeof volunteer.realName === "string" && volunteer.realName) || (typeof user.displayName === "string" && user.displayName) || "";
  const code = uploaderCode({ userSub: sub, volunteerCode: typeof volunteer.volunteerCode === "string" ? volunteer.volunteerCode : "" });
  return { volunteer: volunteer.status === "active", admin: isAdmin, superAdmin: isAdmin && admin.role === "super_admin", name, code };
}

/** The command in a message and, for /查志工, what follows it. Full-width spaces count as spaces. With the site settings
 * (one-to-one chat), a renamed 我的班表／任務清單／上傳照片 tab name (with or without "/") is understood as well (R38). */
export function parseCommand(raw: string, settings?: SiteSettings): { cmd: CommandKey; arg: string } | null {
  const value = raw.replace(/　/g, " ").trim();
  // the name or number after /查志工 is kept as typed (R46: a volunteer named 周… must still be found)
  const lookup = value.match(/^(\/查志工|\/查)(?:\s+([\s\S]*))?$/);
  if (lookup) return { cmd: "lookup", arg: (lookup[2] ?? "").trim().slice(0, 30) };
  const lower = sameWeek(value).toLowerCase();
  for (const [key, words] of Object.entries(COMMANDS) as Array<[CommandKey, string[]]>) {
    if (key !== "lookup" && words.some((word) => sameWeek(word).toLowerCase() === lower)) return { cmd: key, arg: "" };
  }
  const days = nextDaysOf(lower);
  if (days !== null) return { cmd: "nextDays", arg: String(days) };
  if (settings) {
    const names = namesOf(settings);
    for (const [tab, cmd] of NAMED_COMMANDS) {
      const name = sameWeek(names[tab]).toLowerCase();
      if (lower === name || lower === "/" + name) return { cmd, arg: "" };
    }
  }
  return null;
}

/** R46: 周 and 週 are the same word in commands (input methods offer either). */
function sameWeek(text: string): string {
  return text.replace(/周/g, "週");
}
const CHINESE_NUMBERS: Record<string, number> = {
  一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12,
};
/**
 * R46: /未來N天任務, /未來N天, /近N天任務, /近N天, /nextN → N (any whole number; the reply says when it is not 1～12).
 * N may be typed with full-width digits or as 一～十二. null when the text is not one of these.
 */
export function nextDaysOf(lower: string): number | null {
  const match = lower.match(/^\/(?:未來|近)\s*([0-9０-９]{1,3}|[一二兩三四五六七八九十]{1,2})\s*天(?:任務)?$/) ?? lower.match(/^\/next\s*([0-9]{1,3})$/);
  if (!match) return null;
  const word = match[1].replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  if (/^[0-9]+$/.test(word)) return Number(word);
  return CHINESE_NUMBERS[word] ?? 99; // e.g. 二十: more than the limit, so the reply explains it
}

/**
 * R46 (D-087): the days a schedule command covers, [from, to) in Taiwan days, its card title and what an empty card says.
 * /本週任務 starts today (the days already gone this week are left out); /未來N天任務 is today and the next N-1 days.
 */
export function scheduleRange(cmd: "today" | "tomorrow" | "thisWeek" | "nextWeek" | "nextDays", nowMs: number, days = 5): { from: number; to: number; label: string; empty: string } {
  switch (cmd) {
    case "today": return { from: dayStart(nowMs, 0), to: dayStart(nowMs, 1), label: "今日任務", empty: "今日沒有安排任務。" };
    case "tomorrow": return { from: dayStart(nowMs, 1), to: dayStart(nowMs, 2), label: "明日任務", empty: "明日沒有安排任務。" };
    case "thisWeek": return { from: Math.max(dayStart(nowMs, 0), weekStart(nowMs, 0)), to: weekStart(nowMs, 1), label: "本週任務",
      empty: "本週接下來沒有安排任務。可以輸入 /下週任務 或 /未來5天任務 看接下來的安排。" };
    case "nextWeek": return { from: weekStart(nowMs, 1), to: weekStart(nowMs, 2), label: "下週任務", empty: "下週沒有安排任務。" };
    case "nextDays": return { from: dayStart(nowMs, 0), to: dayStart(nowMs, days), label: "未來" + days + "天任務",
      empty: "未來 " + days + " 天沒有安排任務。可以輸入 /有名額任務 看未來 " + LIST_DAYS + " 天還有名額的任務。" };
  }
}

/** 今日／明日／本週／下週任務, 未來N天任務 and 有名額任務 (group, or an admin in one-to-one chat). */
async function scheduleReply(env: Env, ctx: FirestoreContext, token: string, cmd: CommandKey, arg: string, settings: SiteSettings, site: string, quick?: Array<[string, string]>): Promise<string> {
  const nowMs = Date.now();
  let message: Flex;
  let done = "week_sent";
  if (cmd === "groupHelp") {
    message = groupHelpMessage(settings);
    done = "group_help";
  } else if (cmd === "open") {
    message = openMessage(openShifts(await volunteerShiftItems(ctx, null), nowMs), settings, site);
    done = "open_sent";
  } else if (cmd === "today" || cmd === "tomorrow") {
    const { from, to, label } = scheduleRange(cmd, nowMs);
    message = dayMessage(await shiftsForLine(ctx, from, to), from, label, settings, site);
    done = "day_sent";
  } else if (cmd === "nextDays" && !(Number.isInteger(Number(arg)) && Number(arg) >= 1 && Number(arg) <= NEXT_DAYS_MAX)) {
    message = nextDaysLimitMessage(settings);
    done = "days_limit";
  } else {
    const { from, to, label, empty } = scheduleRange(cmd === "nextDays" ? "nextDays" : cmd === "nextWeek" ? "nextWeek" : "thisWeek", nowMs, Number(arg));
    message = weekMessage(await shiftsForLine(ctx, from, to), from, label, settings, site, to, empty);
    if (cmd === "nextDays") done = "days_sent";
  }
  if (quick) message.quickReply = flex("x", {}, quick).quickReply;
  return send(env, token, message, done);
}

/**
 * Handles one event; returns what was done (for the status record and the tests), never throws. R46 (D-088): `database`
 * may be a function that connects only when called, so group chat that is not a command never touches Firestore, KV or
 * Google (the bot gets every message of the group).
 */
export async function handleEvent(env: Env, database: FirestoreContext | (() => Promise<FirestoreContext>), event: LineEvent, site: string): Promise<string> {
  const quotaBefore = firestoreQuotaHits();
  const connect = typeof database === "function" ? database : () => Promise.resolve(database);
  try {
    if (event.mode && event.mode !== "active") return "standby";
    const source = event.source ?? {};
    const userId = source.userId ?? "";
    const token = event.replyToken ?? "";
    // the bot left a group, or was removed: remember it when it was the bound group
    if (event.type === "leave" && source.type === "group") {
      const ctx = await connect();
      const doc = await getDocument(ctx, LINE_PATH);
      if (fromFields(doc.fields).groupId === source.groupId) {
        await commit(ctx, [{ update: { name: docName(ctx, LINE_PATH), fields: toFields({ groupStatus: "left", groupLeftAt: new Date() }) }, updateMask: { fieldPaths: ["groupStatus", "groupLeftAt"] } }]);
        return "group_left";
      }
      return "ignored";
    }
    const isMessage = event.type === "message" && event.message?.type === "text";
    if (source.type === "group") {
      if (!isMessage || !GROUP_ID.test(source.groupId ?? "") || !USER_ID.test(userId) || !token) return "ignored";
      const parsed = parseCommand(event.message?.text ?? "");
      const cmd = parsed?.cmd;
      // /待辦, /查志工 and the personal commands are never answered in a group
      if (!cmd || !GROUP_COMMANDS.includes(cmd)) return "ignored";
      const ctx = await connect();
      const [member, doc, settings] = await Promise.all([memberOf(ctx, userId), getDocument(ctx, LINE_PATH), publicSettings(env, false)]);
      if (!member.admin) return "ignored";
      const bound = fromFields(doc.fields);
      const boundGroup = typeof bound.groupId === "string" ? bound.groupId : "";
      if (cmd === "bind") {
        if (!member.superAdmin) return "ignored";
        if (boundGroup && boundGroup !== source.groupId && bound.groupStatus !== "left") {
          await reply(env, token, [noticeMessage("無法綁定", "已經綁定另一個群組。請先到網站「" + namesOf(settings).system + " → LINE 機器人」解除綁定。", settings)]);
          return "bind_refused";
        }
        const now = new Date();
        await commit(ctx, [
          { update: { name: docName(ctx, LINE_PATH), fields: toFields({ groupId: source.groupId!, groupStatus: "bound", boundAt: now, boundBySub: userId }) },
            updateMask: { fieldPaths: ["groupId", "groupStatus", "boundAt", "boundBySub"] } },
          auditWrite(ctx, userId, "line_group_bind", LINE_PATH, now),
        ]);
        await reply(env, token, [noticeMessage("已綁定這個群組", "管理員在這個群組傳 /群組指令，就能看到可以查詢的排班指令。", settings)]);
        return "bound";
      }
      if (boundGroup !== source.groupId || bound.groupStatus === "left") return "ignored";
      return scheduleReply(env, ctx, token, cmd, parsed!.arg, settings, site);
    }
    if (source.type === "user") {
      if (!USER_ID.test(userId) || !token) return "ignored";
      if (!(event.type === "follow" || isMessage)) return "ignored";
      const ctx = await connect();
      const [member, settings] = await Promise.all([memberOf(ctx, userId), publicSettings(env, false)]);
      if (!member.volunteer && !member.admin) return send(env, token, outsiderMessage(settings), "outsider");
      const parsed = isMessage ? parseCommand(event.message?.text ?? "", settings) : null;
      const cmd = parsed?.cmd;
      const quick = quickItems(member.admin, settings);
      switch (cmd) {
        case "mine": {
          const mine = await myShiftsForLine(ctx, userId);
          const result = await send(env, token, myMessage(mine, member.name, settings, site, quick), "mine_sent");
          // R57: the change notes shown in this reply are not shown again (site or LINE)
          const shown = mine.slice(0, MAX_MY_SHIFTS).filter((item) => changeText(item.change) && item.shiftId).map((item) => item.shiftId!);
          if (shown.length && result === "mine_sent") await clearChangeNotes(ctx, userId, shown);
          return result;
        }
        case "shifts": return send(env, token, shiftsMessage(signupShifts(await volunteerShiftItems(ctx, userId), Date.now()), settings, site, quick), "shifts_sent");
        case "hours": return send(env, token, hoursMessage(await serviceRecords(ctx, userId), member.name, settings, site, quick), "hours_sent");
        case "news": return send(env, token, newsMessage(await announcementsForLine(env, ctx, NEWS_MAX), settings, site, quick), "news_sent");
        case "photo": return send(env, token, photoMessage(member.code, settings, site, quick), "photo_sent");
        default: break;
      }
      if (member.admin && cmd === "todo") return send(env, token, todoMessage(await todoFor(ctx, member.superAdmin), settings, site, quick), "todo_sent");
      if (member.admin && cmd === "lookup") {
        if (!parsed!.arg) return send(env, token, noticeMessage("查志工", "請在指令後面加上姓名或志工編號，例如：/查志工 王小明", settings, quick), "lookup_sent");
        const { found, detail } = await lookupFor(ctx, parsed!.arg);
        return send(env, token, lookupMessage(parsed!.arg, found, detail, settings, site, quick), "lookup_sent");
      }
      if (member.admin && cmd && SCHEDULE_COMMANDS.includes(cmd)) return scheduleReply(env, ctx, token, cmd, parsed!.arg, settings, site, quick);
      return send(env, token, helpMessage(settings, site, member.admin), "help");
    }
    return "ignored"; // multi-person chats ("room") and other event types
  } catch {
    // R36: Firestore's daily free limit is used up — a one-to-one chat is told why (groups get no answer, as before)
    if (firestoreQuotaHits() !== quotaBefore && event.source?.type === "user" && event.replyToken) {
      try {
        // colours and names from the cached settings; the defaults when those need the database too
        const settings = await publicSettings(env, false).catch(() => defaultSettings());
        return (await reply(env, event.replyToken, [noticeMessage("暫時無法查詢", QUOTA_TEXT, settings)])) ? "quota_notice" : "reply_failed";
      } catch {
        return "error";
      }
    }
    return "error";
  }
}

const NO_REPLY = new Set(["ignored", "standby", "group_left", "reply_failed", "error"]);
async function handleEvents(env: Env, events: LineEvent[], site: string): Promise<string[]> {
  // R46 (D-088): connect to Firestore only when an event needs it (one connection for all the events of this delivery)
  let connecting: Promise<FirestoreContext> | null = null;
  const connect = () => (connecting ??= getFirestoreContext(env));
  const results: string[] = [];
  for (const event of events.slice(0, 20)) results.push(await handleEvent(env, connect, event, site));
  const replied = results.filter((r) => !NO_REPLY.has(r)).length;
  const failed = results.filter((r) => r === "reply_failed" || r === "error").length;
  if (replied || failed) {
    const fields: Record<string, Date | boolean> = failed ? { lastEventAt: new Date(), lastReplyOk: false } : { lastEventAt: new Date(), lastReplyOk: true, lastReplyAt: new Date() };
    try {
      const ctx = await connect();
      await commit(ctx, [{ update: { name: docName(ctx, LINE_PATH), fields: toFields(fields) }, updateMask: { fieldPaths: Object.keys(fields) } }]);
    } catch { /* status only */ }
  }
  return results;
}

export async function handleLineWebhook(request: Request, env: Env, waitUntil?: WaitUntil): Promise<Response> {
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  if (!isLineBotConfigured(env)) return fail("LINE_BOT_NOT_CONFIGURED", 503);
  // R42: the size is checked before reading (index.ts refuses a larger Content-Length; reading stops at the limit)
  const body = await readLimitedBytes(request, WEBHOOK_BODY_LIMIT);
  if (body === null) return fail("PAYLOAD_TOO_LARGE", 413);
  if (!(await validSignature(env.LINE_MESSAGING_CHANNEL_SECRET!, body, request.headers.get("X-Line-Signature")))) return fail("INVALID_SIGNATURE", 401);
  let events: LineEvent[] = [];
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { events?: unknown };
    events = Array.isArray(parsed.events) ? parsed.events as LineEvent[] : [];
  } catch {
    return fail("INVALID_JSON", 400);
  }
  // the "Verify" button in the LINE console sends no events
  if (events.length === 0) return json({ ok: true });
  const work = handleEvents(env, events, new URL(request.url).origin).catch(() => []);
  if (waitUntil) waitUntil(work); else await work;
  return json({ ok: true });
}

// ---------------------------------------------------------------- super admin panel

async function lineGet(env: Env, path: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(LINE_API + path, { headers: { Authorization: "Bearer " + env.LINE_MESSAGING_ACCESS_TOKEN } });
    return response.ok ? await response.json() as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function status(env: Env, ctx: FirestoreContext, origin: string): Promise<Response> {
  const webhookUrl = origin + "/api/line/webhook";
  const values = fromFields((await getDocument(ctx, LINE_PATH)).fields);
  const groupId = typeof values.groupId === "string" ? values.groupId : "";
  const base = {
    configured: isLineBotConfigured(env), webhookUrl,
    group: groupId ? { status: values.groupStatus === "left" ? "left" : "bound", boundAt: values.boundAt ?? null, leftAt: values.groupLeftAt ?? null, name: null as string | null } : null,
    lastEventAt: values.lastEventAt ?? null, lastReplyAt: values.lastReplyAt ?? null, lastReplyOk: typeof values.lastReplyOk === "boolean" ? values.lastReplyOk : null,
    bot: null as null | { name: string; basicId: string }, webhook: null as null | { endpoint: string; active: boolean; matches: boolean }, tokenOk: null as boolean | null,
  };
  if (!base.configured) return json(base);
  const [info, endpoint, summary] = await Promise.all([
    lineGet(env, "/info"), lineGet(env, "/channel/webhook/endpoint"),
    groupId && values.groupStatus !== "left" ? lineGet(env, "/group/" + encodeURIComponent(groupId) + "/summary") : Promise.resolve(null),
  ]);
  base.tokenOk = info !== null;
  if (info) base.bot = { name: String(info.displayName ?? ""), basicId: String(info.basicId ?? "") };
  if (endpoint) base.webhook = { endpoint: String(endpoint.endpoint ?? ""), active: endpoint.active === true, matches: endpoint.endpoint === webhookUrl };
  if (base.group && summary) base.group.name = String(summary.groupName ?? "");
  return json(base);
}

export async function handleLineBotRequest(request: Request, env: Env, url: URL, waitUntil?: WaitUntil): Promise<Response | null> {
  if (url.pathname === "/api/line/webhook") return handleLineWebhook(request, env, waitUntil);
  if (!url.pathname.startsWith("/api/admin/line-bot/")) return null;
  const routes: Record<string, "GET" | "POST"> = { "/api/admin/line-bot/status": "GET", "/api/admin/line-bot/unbind": "POST" };
  const method = routes[url.pathname];
  if (!method) return fail("NOT_FOUND", 404);
  if (request.method !== method) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (caller.adminRole !== "super_admin") return fail("FORBIDDEN", 403);
    if (method === "GET") return await status(env, ctx, url.origin);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const doc = await getDocument(ctx, LINE_PATH);
    if (!doc.exists || !fromFields(doc.fields).groupId) return json({ ok: true, changed: false });
    const now = new Date();
    await commit(ctx, [
      { update: { name: docName(ctx, LINE_PATH), fields: toFields({ groupStatus: "unbound", unboundAt: now }) },
        updateMask: { fieldPaths: ["groupId", "groupStatus", "boundAt", "boundBySub", "groupLeftAt", "unboundAt"] } },
      auditWrite(ctx, caller.userSub, "line_group_unbind", LINE_PATH, now),
    ]);
    return json({ ok: true, changed: true });
  } catch {
    return fail("LINE_BOT_INTERNAL_ERROR", 500);
  }
}
