// R26 (2026-12-08): LINE bot (D-066) — webhook signature, members-only replies, 我的班表, group binding and
// /本週班表 /下週班表, Flex Message limits, super admin status and unbind, logs without IDs.
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
  GOOGLE_OAUTH_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "csecret", GOOGLE_OAUTH_CALLBACK_URL: ORIGIN + "/api/admin/drive/callback",
  DRIVE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"), DRIVE_OWNER_EMAIL: "owner@example.org" };

// ---------- Firestore mock: versions, transactions (optimistic), runQuery ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-04T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const txs = new Map<string, Map<string, number>>(); let txSeq = 0;
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let sub = 0; let abortRate = 0;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const val = (v: any) => v?.stringValue ?? v?.timestampValue ?? (v?.integerValue !== undefined ? Number(v.integerValue) : v?.booleanValue ?? null);
function matches(fields: any, f: any): boolean {
  const left = fields?.[f.field.fieldPath]; if (!left) return false;
  if (f.op === "IN") return f.value.arrayValue.values.some((x: any) => x.stringValue === left.stringValue);
  const rv = f.value.timestampValue ?? f.value.stringValue;
  const lv = left.timestampValue ?? left.stringValue;
  if (f.op === "EQUAL") return lv === rv;
  if (f.value.timestampValue) { const a = Date.parse(lv), b = Date.parse(rv); return f.op === "GREATER_THAN_OR_EQUAL" ? a >= b : a < b; }
  return f.op === "GREATER_THAN_OR_EQUAL" ? lv >= rv : lv < rv;
}
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input); sub++;
  await sleep(Math.random() * 6);
  if (url === "https://oauth2.googleapis.com/token") {
    const isRefresh = typeof init.body === "string" ? init.body.includes("refresh_token") : String(init.body).includes("refresh_token");
    if (isRefresh) { driveRefreshes++; return res(200, { access_token: "drive-tok", expires_in: 3599 }); }
    return res(200, { access_token: "fs-tok", expires_in: 3599 });
  }
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") {
    let tx = body.transaction;
    if (body.newTransaction) { tx = "tx" + (++txSeq); txs.set(tx, new Map()); }
    const reads = tx ? txs.get(tx) : null;
    if (tx && !reads) return err(409, "ABORTED");
    return res(200, body.documents.map((n: string, i: number) => {
      const p = n.slice(PREFIX.length); const d = store.get(p);
      reads?.set(p, d ? d.v : -1);
      const item: any = d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n };
      if (i === 0 && body.newTransaction) item.transaction = tx;
      return item;
    }));
  }
  if (url === BASE + ":rollback") { txs.delete(body.transaction); return res(200, {}); }
  if (url === BASE + ":commit") {
    if (body.transaction) {
      const reads = txs.get(body.transaction);
      if (!reads) return err(409, "ABORTED");
      txs.delete(body.transaction);
      for (const [p, v] of reads) if ((store.get(p)?.v ?? -1) !== v) return err(409, "ABORTED");
      if (Math.random() < abortRate) return err(409, "ABORTED");
    }
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length); const cd = w.currentDocument;
      if (cd?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (cd?.exists === true && !store.has(p)) return err(404, "NOT_FOUND");
      if (cd?.updateTime !== undefined && store.get(p)?.ut !== cd.updateTime) return err(400, "FAILED_PRECONDITION"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      const merged: any = w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields;
      if (w.updateMask) for (const k of w.updateMask.fieldPaths) if (!(k in w.update.fields)) delete merged[k];
      store.set(p, { fields: merged, v: (cur?.v ?? 0) + 1, ut: nextUT() }); }
    return res(200, {});
  }
  if (url === BASE + ":runQuery") {
    const q = body.structuredQuery; const coll = q.from[0].collectionId;
    const filters = q.where?.compositeFilter ? q.where.compositeFilter.filters.map((f: any) => f.fieldFilter) : q.where ? [q.where.fieldFilter] : [];
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    if (q.orderBy) { const k = q.orderBy[0].field.fieldPath; docs.sort((a, b) => String(val(a[1].fields[k])).localeCompare(String(val(b[1].fields[k])))); }
    docs = docs.slice(0, q.limit ?? 1e9);
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};


let driveRefreshes = 0;

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const F = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k,
  v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v }]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: F(o), v: 1, ut: nextUT() });
const SUPER = "U" + "s".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32), NON = "U" + "n".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [V1, "=HYPERLINK(\"x\")"], [V2, "小華"], [NON, "路人"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active" });
set("volunteers/" + SUPER, { status: "active", realName: "洪管理", displayName: "Quinn", approvedAt: new Date("2026-12-01T02:00:00Z") });
set("volunteers/" + V1, { status: "active", realName: "=SUM(1,2)", displayName: "x", approvedAt: new Date("2026-12-02T02:00:00Z") });
set("volunteers/" + V2, { status: "active", realName: "王小華", displayName: "小華", approvedAt: new Date("2026-12-03T02:00:00Z") });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string, origin = ORIGIN) => ({ Cookie: acct[s].ck, Origin: origin, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}, origin = ORIGIN) => call("POST", path, H(s, origin), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const audits = (action: string) => [...store.values()].filter(d => d.fields.action?.stringValue === action).length;




// ================================================================ R26: LINE bot
import { createHmac } from "node:crypto";
import { readFileSync as readFile } from "node:fs";
import { join as joinPath } from "node:path";
import { weekStart, weekMessage, THEME_COLORS } from "../worker/line-bot";
import { clearSiteCache } from "../worker/siteSettings";
import { ACTION_LABELS } from "../worker/backup";
import { defaultSettings } from "../src/siteConfig";
import { requestLogs } from "./quiet-logs";
const root = process.env.VFS_ROOT ?? process.cwd();

// LINE Messaging API mock
const replies: Array<{ replyToken: string; messages: any[] }> = [];
let replyStatus = 200;
let endpoint = { endpoint: ORIGIN + "/api/line/webhook", active: true };
const inner = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if (url.startsWith("https://api.line.me/v2/bot/")) {
    if (new Headers(init.headers).get("Authorization") !== "Bearer line-token") return new Response("{}", { status: 401 });
    if (url.endsWith("/message/reply")) { replies.push(JSON.parse(init.body)); return new Response("{}", { status: replyStatus }); }
    if (url.endsWith("/info")) return new Response(JSON.stringify({ displayName: "新店廠志工小幫手", basicId: "@123abcde" }), { status: 200 });
    if (url.endsWith("/channel/webhook/endpoint")) return new Response(JSON.stringify(endpoint), { status: 200 });
    if (url.includes("/group/") && url.endsWith("/summary")) return new Response(JSON.stringify({ groupId: "x", groupName: "新店廠志工群" }), { status: 200 });
    return new Response("{}", { status: 404 });
  }
  return inner(input, init);
};

const hex = (c: string) => c.repeat(32);
const LSUPER = "U" + hex("0"), LADMIN = "U" + hex("3"), LVOL = "U" + hex("4"), LPENDING = "U" + hex("5"), LOUT = "U" + hex("6"), LVOL2 = "U" + hex("7");
const GROUP = "C" + hex("1"), OTHER = "C" + hex("2");
set("admins/" + LSUPER, { role: "super_admin", status: "active" });
set("admins/" + LADMIN, { role: "admin", status: "active" });
set("volunteers/" + LSUPER, { status: "active", realName: "洪管理" });
set("volunteers/" + LVOL, { status: "active", realName: "陳小明", volunteerCode: "V010" });
set("volunteers/" + LVOL2, { status: "active", realName: "林大華" });
set("volunteerApplications/" + LPENDING, { status: "pending", realName: "申請中" });
set("volunteers/" + LOUT, { status: "revoked", realName: "已註銷" });
set("system/siteSettings", { orgName: "新店廠志工隊", theme: "harbor" });
clearSiteCache();

const SECRET = "line-secret";
let seq = 0;
const sign = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest("base64");
async function hook(events: any[], opts: { secret?: string; signature?: string | null; waitUntil?: boolean } = {}) {
  const body = JSON.stringify({ destination: "Uxxx", events });
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const signature = opts.signature === undefined ? sign(body, opts.secret) : opts.signature;
  if (signature !== null) headers["X-Line-Signature"] = signature;
  const waits: Promise<unknown>[] = [];
  const response = await worker.fetch(new Request(ORIGIN + "/api/line/webhook", { method: "POST", headers, body }), env,
    opts.waitUntil ? { waitUntil: (p: Promise<unknown>) => waits.push(p) } as any : undefined);
  return { response, waits };
}
const msg = (source: any, text: string) => ({ type: "message", mode: "active", replyToken: "rt" + (++seq), source, message: { type: "text", id: "m" + seq, text } });
const user = (id: string) => ({ type: "user", userId: id });
const group = (gid: string, uid: string) => ({ type: "group", groupId: gid, userId: uid });
const last = () => replies[replies.length - 1];
const allText = (m: any) => JSON.stringify(m);
const noEmptyText = (m: any) => !/"text":""/.test(JSON.stringify(m));

// not configured yet
let r = await hook([msg(user(LVOL), "我的班表")]);
check("without the two Cloudflare secrets -> 503, no reply", r.response.status === 503 && replies.length === 0);
env.LINE_MESSAGING_CHANNEL_SECRET = SECRET; env.LINE_MESSAGING_ACCESS_TOKEN = "line-token";
check("missing or wrong X-Line-Signature -> 401, no reply", (await hook([msg(user(LVOL), "我的班表")], { signature: null })).response.status === 401 &&
  (await hook([msg(user(LVOL), "我的班表")], { secret: "other" })).response.status === 401 && replies.length === 0);
check("LINE console 'Verify' (no events) -> 200", (await hook([])).response.status === 200 && replies.length === 0);
check("GET on the webhook -> 405", (await call("GET", "/api/line/webhook")).status === 405);

// data: this week and next week (Taiwan time)
const HOUR = 3600e3, DAY = 86400e3;
const W0 = weekStart(Date.now()), W1 = weekStart(Date.now(), 1);
const T1 = "T".repeat(19) + "1", T2 = "T".repeat(19) + "2", TD = "T".repeat(19) + "3", TF = "T".repeat(19) + "4";
set("tasks/" + T1, { title: "淨灘", status: "published", kind: "fixed", location: "海邊" });
set("tasks/" + T2, { title: "環境教育", status: "published", kind: "fixed" });
set("tasks/" + TD, { title: "草稿任務", status: "draft", kind: "fixed" });
set("tasks/" + TF, { title: "堆肥作業", status: "published", kind: "flexible", totalCapacity: 3 });
const at = (ms: number) => new Date(ms);
// next week: Tue 09:00-12:00 (2 of 3 + 1 waitlisted), Tue 14:00 environment class (full), draft task, cancelled shift, flexible slot
const S1 = "S".repeat(19) + "1", S2 = "S".repeat(19) + "2", S3 = "S".repeat(19) + "3", S4 = "S".repeat(19) + "4", S5 = "S".repeat(19) + "5", S6 = "S".repeat(19) + "6";
set("shifts/" + S1, { taskId: T1, startAt: at(W1 + DAY + 9 * HOUR), endAt: at(W1 + DAY + 12 * HOUR), capacity: 3, registeredCount: 2, waitlistCount: 1, status: "open", durationHours: 3 });
set("shifts/" + S2, { taskId: T2, startAt: at(W1 + DAY + 14 * HOUR), endAt: at(W1 + DAY + 16 * HOUR), capacity: 1, registeredCount: 1, waitlistCount: 0, status: "open", durationHours: 2 });
set("shifts/" + S3, { taskId: TD, startAt: at(W1 + 2 * DAY), endAt: at(W1 + 2 * DAY + 2 * HOUR), capacity: 5, registeredCount: 0, waitlistCount: 0, status: "open", durationHours: 2 });
set("shifts/" + S4, { taskId: T1, startAt: at(W1 + 3 * DAY), endAt: at(W1 + 3 * DAY + 2 * HOUR), capacity: 5, registeredCount: 0, waitlistCount: 0, status: "cancelled", durationHours: 2 });
set("shifts/" + S5, { taskId: TF, startAt: at(W1 + 4 * DAY + 8.5 * HOUR), endAt: at(W1 + 4 * DAY + 12 * HOUR), capacity: null, registeredCount: 1, waitlistCount: 0, status: "open", flexible: true, durationHours: 1, durationMaxHours: 3 });
// this week: one shift far in the future of the week is not guaranteed; put it at the end of the week (Sunday 23:00)
set("shifts/" + S6, { taskId: T2, startAt: at(W0 + 6 * DAY + 15 * HOUR), endAt: at(W0 + 6 * DAY + 16 * HOUR), capacity: 2, registeredCount: 1, waitlistCount: 0, status: "open", durationHours: 1 });
let regSeq = 0;
const reg = (shift: string, who: string, status: string, extra: Record<string, any> = {}) =>
  set("registrations/" + shift + "__" + who, { shiftId: shift, volunteerSub: who, status, realName: "舊名" + who.slice(-1), registeredAt: new Date(Date.now() - DAY + (++regSeq) * 60e3), ...extra });
reg(S1, LVOL, "active"); reg(S1, LVOL2, "active"); reg(S1, LSUPER, "waitlisted", { waitlistedAt: new Date() });
reg(S2, LVOL2, "active"); reg(S5, LVOL, "active", { startAt: at(W1 + 4 * DAY + 9.5 * HOUR) }); reg(S6, LVOL, "active");
reg(S4, LVOL, "active");
set("registrations/" + S2 + "__" + LVOL, { shiftId: S2, volunteerSub: LVOL, status: "cancelled", realName: "x" });

// ---------- one-to-one
r = await hook([msg(user(LOUT), "我的班表")]);
check("outsider (revoked volunteer) -> 'members only' card naming the unit, no schedule", r.response.status === 200 && last().replyToken === "rt" + seq &&
  last().messages[0].type === "flex" && allText(last()).includes("歡迎來到「新店廠志工隊」！此帳號提供本隊成員查詢班表使用。") && !allText(last()).includes("淨灘"), last());
replies.length = 0;
await hook([msg(user(LPENDING), "我的班表"), msg(user("U" + hex("9")), "hello"), { type: "follow", mode: "active", replyToken: "rtf", source: user("U" + hex("8")) }]);
check("pending applicant, unknown user, new friend -> all get the members-only card", replies.length === 3 && replies.every(x => allText(x).includes("此帳號提供本隊成員查詢班表使用")));
replies.length = 0;
await hook([msg(user(LVOL), "我的班表")]);
const mine = last().messages[0];
const mineText = allText(mine);
check("volunteer 我的班表 -> Flex card with own upcoming shifts, quick reply", mine.type === "flex" && mine.quickReply.items[0].action.text === "我的班表" &&
  mineText.includes("淨灘") && mineText.includes("堆肥作業") && mineText.includes("環境教育") && mineText.includes("陳小明") && !mineText.includes("草稿任務"), mine);
check("我的班表 leaves out cancelled registrations and cancelled shifts; flexible shows own start time", (mineText.match(/環境教育/g) ?? []).length === 1 &&
  mineText.includes("已登記") && mineText.includes("上午 9:30–12:00") /* R55 time words */, mineText);
check("header uses the theme colour; button links to the site", mineText.includes(THEME_COLORS.harbor) && mineText.includes(ORIGIN + "/#mine"));
await hook([msg(user(LSUPER), "我的班表")]);
check("admin (waitlisted) 我的班表 shows 候補中", allText(last()).includes("候補中") && allText(last()).includes("淨灘"));
await hook([msg(user(LVOL), "你好")]);
check("other text from a member -> help card (功能選單) with the 我的班表 button", allText(last()).includes("功能選單") && last().messages[0].quickReply.items[0].action.text === "我的班表"); // R28: menu card
await hook([{ type: "follow", mode: "active", replyToken: "rtf2", source: user(LVOL2) }]);
check("member adds the bot as friend -> help card", allText(last()).includes("我的班表") && last().replyToken === "rtf2");

// ---------- group
replies.length = 0;
await hook([msg(group(GROUP, LADMIN), "/本週班表"), msg(group(GROUP, LADMIN), "/綁定群組"), msg(group(GROUP, LVOL), "/綁定群組")]);
check("before binding: commands, and binding by a non-super admin or a volunteer, get no reply", replies.length === 0 && !store.get("systemIntegrations/lineMessaging")?.fields.groupId);
await hook([msg(group(GROUP, LSUPER), "/綁定群組")]);
let line = store.get("systemIntegrations/lineMessaging")?.fields;
check("super admin /綁定群組 -> group bound, audit line_group_bind, confirmation card", line?.groupId?.stringValue === GROUP && line?.groupStatus?.stringValue === "bound" &&
  audits("line_group_bind") === 1 && allText(last()).includes("已綁定這個群組"), line);
replies.length = 0;
await hook([msg(group(GROUP, LVOL), "/本週班表"), msg(group(OTHER, LADMIN), "/本週班表"), msg(group(GROUP, LADMIN), "大家好"), msg({ type: "room", roomId: "R" + hex("3"), userId: LADMIN }, "/本週班表"),
  { ...msg(group(GROUP, LADMIN), "/本週班表"), mode: "standby" }, msg({ type: "group", groupId: GROUP }, "/本週班表")]);
check("silent: volunteer in the bound group, admin in another group, chat text, multi-person chat, standby, no sender ID", replies.length === 0, replies);
await hook([msg(group(GROUP, LADMIN), "/下週班表")]);
const week = last().messages[0];
const weekText = allText(week);
// R46 (D-087): the cards say 下週任務 (the old word /下週班表 still works)
check("/下週班表 by an admin -> carousel, one card per day, Monday–Sunday range", week.type === "flex" && week.contents.type === "carousel" && week.contents.contents.length === 2 && week.altText.startsWith("下週任務"), week.altText);
check("names (current roster names), 尚有 (R45; was 還缺), full, waitlist, location", weekText.includes("陳小明、林大華") && weekText.includes("還有 1 個名額") /* R55 */ && weekText.includes("已額滿") &&
  weekText.includes("候補：洪管理") && weekText.includes("地點：海邊") && !weekText.includes("舊名"), weekText.slice(0, 2000));
check("draft tasks and cancelled shifts left out; flexible slot shows the task total left", !weekText.includes("草稿任務") && (weekText.match(/上午 9:00–12:00/g) ?? []).length === 1 &&
  weekText.includes("堆肥作業") && weekText.includes("彈性時段") && weekText.includes("還有 2 個名額"), weekText);
check("/weekList alias and this week's shifts only", (await hook([msg(group(GROUP, LADMIN), "/weekList")]), allText(last()).includes("本週任務")) &&
  !allText(last()).includes("淨灘") && allText(last()).includes("環境教育"));
check("Flex messages never contain empty text; alt text present", replies.every(x => x.messages.every((m: any) => noEmptyText(m) && m.altText)));

// many shifts in one day are cut
const many = Array.from({ length: 20 }, (_, i) => ({ id: "x" + i, taskTitle: "任務" + i, location: "", startAt: new Date(W1 + 9 * HOUR + i * 60e3).toISOString(),
  endAt: new Date(W1 + 10 * HOUR).toISOString(), flexible: false, remaining: 1, registered: Array.from({ length: 30 }, (_, j) => ({ name: "志工" + j, startAt: null })), waitlisted: [] }));
const big = weekMessage(many as any, W1, "下週班表", defaultSettings(), ORIGIN);
check("a day with 20 shifts: 8 shown + '還有 12 個班次', card under 30 KB", allText(big).includes("還有 12 個班次") && Buffer.byteLength(JSON.stringify(big.contents)) < 30000, Buffer.byteLength(JSON.stringify(big.contents)));
const empty = weekMessage([], W1, "下週任務", defaultSettings(), ORIGIN);
check("no shifts -> '下週沒有安排任務.' card (R46)", allText(empty).includes("下週沒有安排任務") && noEmptyText(empty));
// Taiwan weeks run Monday–Sunday
const sundayLate = Date.parse("2026-12-13T15:30:00Z"); // Sun 23:30 Taipei
const mondayEarly = Date.parse("2026-12-13T16:30:00Z"); // Mon 00:30 Taipei
check("week start: Sunday night belongs to the week that began on Monday; Monday 00:30 starts a new week",
  weekStart(sundayLate) === Date.parse("2026-12-06T16:00:00Z") && weekStart(mondayEarly) === Date.parse("2026-12-13T16:00:00Z") && weekStart(sundayLate, 1) === weekStart(mondayEarly));

// second group, bot leaves the group
await hook([msg(group(OTHER, LSUPER), "/綁定群組")]);
check("binding another group while one is bound -> refused, binding unchanged", allText(last()).includes("已經綁定另一個群組") && store.get("systemIntegrations/lineMessaging")?.fields.groupId.stringValue === GROUP);
await hook([{ type: "leave", mode: "active", source: { type: "group", groupId: GROUP } }]);
check("bot removed from the bound group -> marked left", store.get("systemIntegrations/lineMessaging")?.fields.groupStatus.stringValue === "left");
replies.length = 0;
await hook([msg(group(GROUP, LADMIN), "/本週班表")]);
check("after leaving: no reply in that group", replies.length === 0);

// ---------- super admin panel
const st = await J(get(SUPER, "/api/admin/line-bot/status"));
check("status (super admin): configured, bot name, webhook matches, group left, last reply", st.status === 200 && st.body.configured === true && st.body.tokenOk === true &&
  st.body.bot.name === "新店廠志工小幫手" && st.body.webhook.matches === true && st.body.webhookUrl === ORIGIN + "/api/line/webhook" && st.body.group.status === "left" && st.body.lastReplyOk === true, st.body);
check("status: admin 403, volunteer 403, not signed in 401", (await get(ADM, "/api/admin/line-bot/status")).status === 403 && (await get(V2, "/api/admin/line-bot/status")).status === 403 &&
  (await call("GET", "/api/admin/line-bot/status")).status === 401);
await hook([msg(group(OTHER, LSUPER), "/綁定群組")]);
endpoint = { endpoint: "https://other.example/webhook", active: true };
const st2 = await J(get(SUPER, "/api/admin/line-bot/status"));
check("bound again to another group after leaving; webhook pointing elsewhere is reported; group name shown", st2.body.group.status === "bound" && st2.body.group.name === "新店廠志工群" &&
  st2.body.webhook.matches === false && store.get("systemIntegrations/lineMessaging")?.fields.groupId.stringValue === OTHER, st2.body);
check("unbind needs CSRF", (await call("POST", "/api/admin/line-bot/unbind", { Cookie: acct[SUPER].ck, Origin: ORIGIN })).status === 403 && (await post(ADM, "/api/admin/line-bot/unbind")).status === 403);
const un = await J(post(SUPER, "/api/admin/line-bot/unbind"));
const st3 = await J(get(SUPER, "/api/admin/line-bot/status"));
check("unbind -> group forgotten, audit line_group_unbind; commands silent", un.body.changed === true && st3.body.group === null && audits("line_group_unbind") === 1 &&
  (replies.length = 0, await hook([msg(group(OTHER, LADMIN), "/本週班表")]), replies.length === 0));

// ---------- reply failure, waitUntil, logs
replyStatus = 500;
await hook([msg(user(LVOL), "我的班表")]);
check("reply failure recorded (lastReplyOk false)", store.get("systemIntegrations/lineMessaging")?.fields.lastReplyOk.booleanValue === false);
replyStatus = 200;
replies.length = 0;
const w = await hook([msg(user(LVOL), "我的班表")], { waitUntil: true });
check("with ctx.waitUntil: 200 returned before the reply, reply sent afterwards", w.response.status === 200 && w.waits.length === 1 && replies.length === 0 &&
  (await Promise.all(w.waits), replies.length === 1));
const logText = requestLogs.filter(l => l.includes("/api/line/")).join("\n");
check("request log: path only, no user or group IDs, no text", logText.includes('"path":"/api/line/webhook"') && !logText.includes(LVOL) && !logText.includes(GROUP) && !logText.includes("我的班表"));
check("audit actions have Chinese names (system log)", ACTION_LABELS.line_group_bind === "綁定 LINE 群組" && ACTION_LABELS.line_group_unbind === "解除綁定 LINE 群組");
const app = readFile(joinPath(root, "src", "App.tsx"), "utf8");
check("system settings shows the LINE 機器人 panel", app.includes("<LineBotPanel csrfToken={account.csrfToken} />"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
