import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { batchGet, commit, fromFields, getDocument, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, docName, fail, getCaller, json } from "./access";
import { myShiftsForLine, shiftsForLine } from "./scheduling";
import type { LineMyShift, LineShift } from "./scheduling";
import { publicSettings } from "./siteSettings";
import type { SiteSettings, ThemeId } from "../src/siteConfig";

// R26 (2026-12-08, D-066): LINE bot on a LINE Official Account in the same provider as LINE Login, so a LINE user
// ID in a webhook is the same as the LINE sub the site stores. Replies only (Reply API: no monthly message quota);
// the bot never pushes. Every reply is a Flex Message.
//
// - POST /api/line/webhook                 LINE Platform → here. Checks X-Line-Signature, answers 200 at once and
//                                          handles the events afterwards (waitUntil).
//   Group chat: only the bound group, and only when the sender is an active admin, answers /本週班表 (/weekList)
//   and /下週班表 (/nextWeek). A super admin binds the group with /綁定群組. Anything else in a group: no reply.
//   One-to-one chat: an active volunteer or admin gets 我的班表 (with a quick-reply button); anyone else gets a
//   short card saying the account is only for the unit's members.
// - GET  /api/admin/line-bot/status        super admin: configured or not, bot name, webhook URL and whether LINE uses
//                                          it, bound group
// - POST /api/admin/line-bot/unbind        super admin: forget the bound group
//
// The request log keeps only the path (no user ID, group ID, text or reply token).

export const LINE_PATH = "systemIntegrations/lineMessaging";
const LINE_API = "https://api.line.me/v2/bot";
const USER_ID = /^U[0-9a-f]{32}$/;
const GROUP_ID = /^C[0-9a-f]{32}$/;
const TAIPEI_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const MAX_SHIFTS_PER_DAY = 8;
const MAX_MY_SHIFTS = 10;
const encoder = new TextEncoder();

/** Main colour of each theme (same as --brand in styles.css), for card headers and buttons. */
export const THEME_COLORS: Record<ThemeId, string> = {
  forest: "#1e6746", harbor: "#1f5c8f", terracotta: "#9e4127", berry: "#77406f", graphite: "#34444f",
};

export const COMMANDS = {
  thisWeek: ["/本週班表", "/weekList", "/weeklist"],
  nextWeek: ["/下週班表", "/nextWeek", "/nextweek"],
  bind: ["/綁定群組"],
  mine: ["我的班表", "/我的班表", "班表"],
};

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
const pad = (n: number) => String(n).padStart(2, "0");
function hm(iso: string): string { const p = taipeiParts(Date.parse(iso)); return pad(p.hh) + ":" + pad(p.mm); }
function dayLabel(ms: number): string { const p = taipeiParts(ms); return p.m + "/" + p.d + "（" + WEEKDAYS[p.w] + "）"; }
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
function unitName(settings: SiteSettings): string {
  if (settings.orgName) return settings.orgName;
  if (settings.subtitle && settings.subtitle !== "Volunteer Flow Sync") return settings.subtitle;
  return settings.siteName;
}

// ---------------------------------------------------------------- Flex Message builders

function span(t: string, extra: Flex = {}): Flex { return { type: "text", text: text(t), wrap: true, size: "sm", ...extra }; }
function header(title: string, color: string, sub?: string): Flex {
  const contents: Flex[] = [{ type: "text", text: text(title, 60), weight: "bold", color: "#ffffff", size: "md", wrap: true }];
  if (sub) contents.push({ type: "text", text: text(sub, 60), color: "#ffffffcc", size: "xs", wrap: true });
  return { type: "box", layout: "vertical", backgroundColor: color, paddingAll: "12px", contents };
}
function button(label: string, uri: string, color: string): Flex {
  return { type: "box", layout: "vertical", contents: [{ type: "button", style: "primary", color, height: "sm", action: { type: "uri", label: text(label, 20), uri } }] };
}
function bubble(head: Flex, body: Flex[], footer?: Flex): Flex {
  const out: Flex = { type: "bubble", size: "mega", header: head, body: { type: "box", layout: "vertical", spacing: "md", contents: body.length ? body : [span("—")] } };
  if (footer) out.footer = footer;
  return out;
}
function flex(altText: string, contents: Flex, quickReply = false): Flex {
  const message: Flex = { type: "flex", altText: text(altText, 390), contents };
  if (quickReply) message.quickReply = { items: [{ type: "action", action: { type: "message", label: "我的班表", text: "我的班表" } }] };
  return message;
}

function shiftBox(shift: LineShift): Flex {
  const time = hm(shift.startAt) + "–" + hm(shift.endAt) + (shift.flexible ? "（彈性時段）" : "");
  const names = shift.registered.map((r) => r.name + (shift.flexible && r.startAt ? " " + hm(r.startAt) : "")).join("、");
  const need = shift.remaining === null ? "不限人數" : shift.remaining > 0 ? "還缺 " + shift.remaining + " 人" : "已額滿";
  const contents: Flex[] = [
    span(time + "　" + shift.taskTitle, { weight: "bold" }),
    span("已登記（" + shift.registered.length + "）：" + (names || "尚無"), { color: "#444444" }),
    span(need, { color: shift.remaining !== null && shift.remaining > 0 ? "#b45309" : "#666666", size: "xs" }),
  ];
  if (shift.waitlisted.length) contents.push(span("候補：" + shift.waitlisted.join("、"), { color: "#666666", size: "xs" }));
  if (shift.location) contents.push(span("地點：" + shift.location, { color: "#666666", size: "xs" }));
  return { type: "box", layout: "vertical", spacing: "xs", contents };
}

/** One card per day with shifts (a week has at most 7, under LINE's 12-card limit). */
export function weekMessage(shifts: LineShift[], fromMs: number, label: string, settings: SiteSettings, site: string): Flex {
  const color = THEME_COLORS[settings.theme] ?? THEME_COLORS.forest;
  const range = dayLabel(fromMs) + "～" + dayLabel(fromMs + 6 * DAY_MS);
  const link = button("到網站登記", site + "/#open", color);
  if (shifts.length === 0) {
    return flex(label + "：沒有排班", bubble(header(label, color, range), [span(label + "沒有排班。")], link));
  }
  const days = new Map<number, LineShift[]>();
  for (const shift of shifts) {
    const p = taipeiParts(Date.parse(shift.startAt));
    const key = Date.UTC(p.y, p.m - 1, p.d) - TAIPEI_MS;
    days.set(key, [...(days.get(key) ?? []), shift]);
  }
  const bubbles = [...days.entries()].sort((a, b) => a[0] - b[0]).map(([day, list]) => {
    const body: Flex[] = list.slice(0, MAX_SHIFTS_PER_DAY).flatMap((shift, i) => (i ? [{ type: "separator" } as Flex, shiftBox(shift)] : [shiftBox(shift)]));
    if (list.length > MAX_SHIFTS_PER_DAY) body.push(span("還有 " + (list.length - MAX_SHIFTS_PER_DAY) + " 個班次，請到網站查看", { color: "#666666", size: "xs" }));
    return bubble(header(dayLabel(day), color, label), body, link);
  });
  const missing = shifts.reduce((sum, s) => sum + (s.remaining ?? 0), 0);
  const alt = label + " " + range + "：" + shifts.length + " 個班次" + (missing ? "，還缺 " + missing + " 人" : "");
  return flex(alt, bubbles.length === 1 ? bubbles[0] : { type: "carousel", contents: bubbles });
}

export function myMessage(items: LineMyShift[], name: string, settings: SiteSettings, site: string): Flex {
  const color = THEME_COLORS[settings.theme] ?? THEME_COLORS.forest;
  const body: Flex[] = [];
  for (const item of items.slice(0, MAX_MY_SHIFTS)) {
    if (body.length) body.push({ type: "separator" });
    const start = item.myStartAt ?? item.startAt;
    const time = dayLabel(Date.parse(start)) + " " + hm(start) + "–" + hm(item.endAt);
    const rows: Flex[] = [span(time, { weight: "bold" }), span(item.taskTitle)];
    rows.push(span(item.status === "active" ? "已登記" : "候補中", { color: item.status === "active" ? "#15803d" : "#b45309", size: "xs" }));
    if (item.location) rows.push(span("地點：" + item.location, { color: "#666666", size: "xs" }));
    body.push({ type: "box", layout: "vertical", spacing: "xs", contents: rows });
  }
  if (items.length === 0) body.push(span("目前沒有登記的班次。"));
  if (items.length > MAX_MY_SHIFTS) body.push(span("還有 " + (items.length - MAX_MY_SHIFTS) + " 個，請到網站查看", { color: "#666666", size: "xs" }));
  const alt = "我的班表：" + (items.length ? items.length + " 個班次，最近 " + dayLabel(Date.parse(items[0].myStartAt ?? items[0].startAt)) : "目前沒有登記的班次");
  return flex(alt, bubble(header("我的班表", color, text(name, 30)), body, button("到網站看我的班表", site + "/#mine", color)), true);
}

export function helpMessage(settings: SiteSettings, site: string): Flex {
  const color = THEME_COLORS[settings.theme] ?? THEME_COLORS.forest;
  return flex("點「我的班表」查看自己的班次", bubble(header(unitName(settings), color), [
    span("點下面的「我的班表」，或傳「我的班表」，就能查看自己接下來的班次。"),
  ], button("開啟網站", site + "/", color)), true);
}

/** Answer to anyone who is not an active volunteer or admin of this unit. */
export function outsiderMessage(settings: SiteSettings): Flex {
  const color = THEME_COLORS[settings.theme] ?? THEME_COLORS.forest;
  const unit = unitName(settings);
  return flex("這是「" + unit + "」成員專用的帳號，外部人員無法使用。", bubble(header(unit, color), [
    span("這是「" + unit + "」成員專用的帳號，外部人員無法使用。"),
    span("本隊志工若剛完成加入手續，請等管理員核准後再試。", { color: "#666666", size: "xs" }),
  ]));
}

function noticeMessage(title: string, message: string, settings: SiteSettings): Flex {
  const color = THEME_COLORS[settings.theme] ?? THEME_COLORS.forest;
  return flex(message, bubble(header(title, color), [span(message)]));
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

type Member = { volunteer: boolean; admin: boolean; superAdmin: boolean; name: string };
async function memberOf(ctx: FirestoreContext, sub: string): Promise<Member> {
  const docs = await batchGet(ctx, ["volunteers/" + sub, "admins/" + sub, "users/" + sub]);
  const volunteer = fromFields(docs.get("volunteers/" + sub)?.fields);
  const admin = fromFields(docs.get("admins/" + sub)?.fields);
  const user = fromFields(docs.get("users/" + sub)?.fields);
  const isAdmin = admin.status === "active" && (admin.role === "admin" || admin.role === "super_admin");
  const name = (typeof volunteer.realName === "string" && volunteer.realName) || (typeof user.displayName === "string" && user.displayName) || "";
  return { volunteer: volunteer.status === "active", admin: isAdmin, superAdmin: isAdmin && admin.role === "super_admin", name };
}

function command(raw: string): keyof typeof COMMANDS | null {
  const value = raw.trim();
  for (const [key, words] of Object.entries(COMMANDS) as Array<[keyof typeof COMMANDS, string[]]>) {
    if (words.includes(value)) return key;
  }
  return null;
}

/** Handles one event; returns what was done (for the status record and the tests), never throws. */
export async function handleEvent(env: Env, ctx: FirestoreContext, event: LineEvent, site: string): Promise<string> {
  try {
    if (event.mode && event.mode !== "active") return "standby";
    const source = event.source ?? {};
    const userId = source.userId ?? "";
    const token = event.replyToken ?? "";
    // the bot left a group, or was removed: remember it when it was the bound group
    if (event.type === "leave" && source.type === "group") {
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
      const cmd = command(event.message?.text ?? "");
      if (cmd !== "thisWeek" && cmd !== "nextWeek" && cmd !== "bind") return "ignored";
      const [member, doc, settings] = await Promise.all([memberOf(ctx, userId), getDocument(ctx, LINE_PATH), publicSettings(env, false)]);
      if (!member.admin) return "ignored";
      const bound = fromFields(doc.fields);
      const boundGroup = typeof bound.groupId === "string" ? bound.groupId : "";
      if (cmd === "bind") {
        if (!member.superAdmin) return "ignored";
        if (boundGroup && boundGroup !== source.groupId && bound.groupStatus !== "left") {
          await reply(env, token, [noticeMessage("無法綁定", "已經綁定另一個群組。請先到網站「系統設定 → LINE 機器人」解除綁定。", settings)]);
          return "bind_refused";
        }
        const now = new Date();
        await commit(ctx, [
          { update: { name: docName(ctx, LINE_PATH), fields: toFields({ groupId: source.groupId!, groupStatus: "bound", boundAt: now, boundBySub: userId }) },
            updateMask: { fieldPaths: ["groupId", "groupStatus", "boundAt", "boundBySub"] } },
          auditWrite(ctx, userId, "line_group_bind", LINE_PATH, now),
        ]);
        await reply(env, token, [noticeMessage("已綁定這個群組", "管理員在這個群組傳 /本週班表 或 /下週班表，就能查看排班。", settings)]);
        return "bound";
      }
      if (boundGroup !== source.groupId || bound.groupStatus === "left") return "ignored";
      const from = weekStart(Date.now(), cmd === "nextWeek" ? 1 : 0);
      const shifts = await shiftsForLine(ctx, from, from + 7 * DAY_MS);
      const ok = await reply(env, token, [weekMessage(shifts, from, cmd === "nextWeek" ? "下週班表" : "本週班表", settings, site)]);
      return ok ? "week_sent" : "reply_failed";
    }
    if (source.type === "user") {
      if (!USER_ID.test(userId) || !token) return "ignored";
      if (!(event.type === "follow" || isMessage)) return "ignored";
      const [member, settings] = await Promise.all([memberOf(ctx, userId), publicSettings(env, false)]);
      if (!member.volunteer && !member.admin) {
        return (await reply(env, token, [outsiderMessage(settings)])) ? "outsider" : "reply_failed";
      }
      if (isMessage && command(event.message?.text ?? "") === "mine") {
        const items = await myShiftsForLine(ctx, userId);
        return (await reply(env, token, [myMessage(items, member.name, settings, site)])) ? "mine_sent" : "reply_failed";
      }
      return (await reply(env, token, [helpMessage(settings, site)])) ? "help" : "reply_failed";
    }
    return "ignored"; // multi-person chats ("room") and other event types
  } catch {
    return "error";
  }
}

async function handleEvents(env: Env, events: LineEvent[], site: string): Promise<string[]> {
  const ctx = await getFirestoreContext(env);
  const results: string[] = [];
  for (const event of events.slice(0, 20)) results.push(await handleEvent(env, ctx, event, site));
  const replied = results.filter((r) => ["week_sent", "mine_sent", "help", "outsider", "bound", "bind_refused"].includes(r)).length;
  const failed = results.filter((r) => r === "reply_failed" || r === "error").length;
  if (replied || failed) {
    const fields: Record<string, Date | boolean> = failed ? { lastEventAt: new Date(), lastReplyOk: false } : { lastEventAt: new Date(), lastReplyOk: true, lastReplyAt: new Date() };
    try { await commit(ctx, [{ update: { name: docName(ctx, LINE_PATH), fields: toFields(fields) }, updateMask: { fieldPaths: Object.keys(fields) } }]); } catch { /* status only */ }
  }
  return results;
}

export async function handleLineWebhook(request: Request, env: Env, waitUntil?: WaitUntil): Promise<Response> {
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  if (!isLineBotConfigured(env)) return fail("LINE_BOT_NOT_CONFIGURED", 503);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > 1_000_000) return fail("PAYLOAD_TOO_LARGE", 413);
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
