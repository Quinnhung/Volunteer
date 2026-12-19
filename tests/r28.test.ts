// R28 (2026-12-08): LINE bot full command set (D-069) — group 今日/明日/缺額/群組指令 and English aliases, one-to-one
// 可登記班次/我的時數/最新公告/上傳照片/功能選單, admin-only /待辦 and /查志工 (never in a group), limits, logs.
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
import { dayStart, parseCommand, openShifts, signupShifts, findPeople, lookupMessage, openMessage, shiftsMessage, LIST_DAYS, LIST_MAX } from "../worker/line-bot";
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
// ================================================================ R28 data
env.LINE_MESSAGING_CHANNEL_SECRET = SECRET; env.LINE_MESSAGING_ACCESS_TOKEN = "line-token";
void ACTION_LABELS; void readFile; void joinPath; void root;
const HOUR = 3600e3, DAY = 86400e3;
const NOW = Date.now();
const D0 = dayStart(NOW), D1 = dayStart(NOW, 1);
const tid = (n: number) => "T".repeat(18) + String(n).padStart(2, "0");
const sid = (n: number) => "S".repeat(18) + String(n).padStart(2, "0");
const at = (ms: number) => new Date(ms);
const task = (n: number, title: string, status = "published", extra: Record<string, any> = {}) => set("tasks/" + tid(n), { title, status, kind: "fixed", ...extra });
task(1, "淨灘", "published", { location: "海邊" }); task(2, "環境教育"); task(3, "草稿任務", "draft"); task(4, "遠期任務"); task(5, "截止任務");
task(6, "交通指揮"); task(7, "導覽"); task(8, "巡守"); task(9, "近期任務"); // R30: own task, so it does not depend on the time of day the tests run
const shift = (n: number, t: number, startMs: number, hours: number, capacity: number, registeredCount: number, extra: Record<string, any> = {}) =>
  set("shifts/" + sid(n), { taskId: tid(t), startAt: at(startMs), endAt: at(startMs + hours * HOUR), capacity, registeredCount, waitlistCount: 0, status: "open", durationHours: hours, ...extra });
shift(1, 1, D0 + 10 * HOUR, 2, 2, 1);                       // today: 淨灘
shift(2, 8, D1 + 9 * HOUR, 2, 1, 1);                        // tomorrow: 巡守 (full)
shift(3, 1, NOW + 2 * DAY, 3, 3, 1);                        // 淨灘, 還缺 2
shift(4, 6, NOW + 3 * DAY, 2, 1, 1, { waitlistCount: 1 });  // 交通指揮: full, one waiting
shift(5, 4, NOW + 20 * DAY, 2, 5, 0);                       // beyond 14 days
shift(6, 3, NOW + 2 * DAY, 2, 5, 0);                        // draft task
shift(7, 5, NOW + 4 * DAY, 2, 5, 0, { status: "closed" });  // sign-up closed
shift(8, 9, NOW + 10 * HOUR, 2, 2, 1);                      // LVOL, within 24 h
shift(9, 2, NOW + 5 * DAY, 2, 4, 1);                        // 環境教育: LVOL, 還缺 3
shift(10, 7, NOW + 6 * DAY, 2, 2, 1, { waitlistCount: 1 }); // 導覽: one place left and one waiting
shift(11, 1, NOW - 10 * DAY, 3, 5, 1); shift(12, 1, NOW - 5 * DAY, 3, 5, 1); shift(13, 1, NOW - 3 * DAY, 2, 5, 1); shift(14, 1, NOW - 2 * DAY, 2, 5, 1);
let regSeq = 0;
const reg = (n: number, t: number, who: string, status: string, extra: Record<string, any> = {}) =>
  set("registrations/" + sid(n) + "__" + who, { shiftId: sid(n), taskId: tid(t), volunteerSub: who, status, realName: "舊名", registeredAt: new Date(NOW - DAY + (++regSeq) * 60e3), ...extra });
reg(1, 1, LVOL2, "active", { attendance: "present" }); reg(2, 8, LVOL2, "active"); reg(3, 1, LVOL2, "active"); reg(4, 6, LVOL2, "active");
reg(4, 6, LSUPER, "waitlisted", { waitlistedAt: new Date() }); reg(10, 7, LVOL2, "active"); reg(10, 7, LSUPER, "waitlisted", { waitlistedAt: new Date() });
reg(8, 9, LVOL, "active"); reg(9, 2, LVOL, "active");
reg(11, 1, LVOL, "active", { attendance: "present", serviceHours: 3 }); reg(12, 1, LVOL, "active", { attendance: "present", serviceHours: 2.5 });
reg(13, 1, LVOL, "active"); reg(14, 1, LVOL, "active", { attendance: "absent" });
set("volunteers/" + "Utestc" + "7", { status: "active", realName: "陳小美", volunteerCode: "V011" });
for (let i = 1; i <= 7; i++) set("volunteers/Utest" + i, { status: "active", realName: "測試志工" + i });
set("volunteerApplications/U" + hex("8"), { status: "pending", realName: "申請二" });
set("volunteerApplications/U" + hex("9"), { status: "approved", realName: "已核准" });
set("issueReports/" + "I".repeat(20), { status: "new", message: "x" }); set("issueReports/" + "J".repeat(20), { status: "new", message: "y" }); set("issueReports/" + "K".repeat(20), { status: "done", message: "z" });
set("system/backupStatus", { autoAt: new Date(NOW - DAY), autoOk: true, autoSuccessAt: new Date(NOW - DAY) });
set("announcements/" + "A".repeat(20), { title: "颱風停班通知", body: "<p>明天 <b>停止</b>服務</p>", format: "html", status: "published", pinned: true, audience: "volunteers", publishedAt: new Date(NOW - DAY) });
set("announcements/" + "B".repeat(20), { title: "12 月活動", body: "<p>內容</p>", format: "html", status: "published", pinned: false, audience: "public", publishedAt: new Date(NOW - 2 * DAY) });
set("announcements/" + "C".repeat(20), { title: "草稿公告", body: "<p>x</p>", format: "html", status: "draft", pinned: true, audience: "volunteers" });

const say = async (source: any, words: string) => { replies.length = 0; await hook([msg(source, words)]); return replies.length ? replies[0].messages[0] : null; };
const T = (m: any) => JSON.stringify(m ?? null);
const labelsOk = (m: any) => (m?.quickReply?.items ?? []).every((i: any) => i.action.label.length <= 20) && (m?.quickReply?.items?.length ?? 0) <= 13;
const sent: any[] = [];
const keep = (m: any) => { if (m) sent.push(m); return m; };

// ---------- command words
check("parse: Chinese words, English aliases in any case, spaces, /查志工 with full-width space", parseCommand("/WEEKLIST")?.cmd === "thisWeek" && parseCommand("  我的班表 ")?.cmd === "mine" &&
  parseCommand("/Today")?.cmd === "today" && parseCommand("說明")?.cmd === "help" && parseCommand("/查志工　王小明")?.arg === "王小明" && parseCommand("/查 V010")?.arg === "V010" &&
  parseCommand("/查志工")?.arg === "" && parseCommand("/查志工王") === null && parseCommand("你好") === null && parseCommand("/管理")?.cmd === "todo");
check("day start: Taiwan midnight", dayStart(Date.parse("2026-12-13T15:30:00Z")) === Date.parse("2026-12-12T16:00:00Z") && dayStart(Date.parse("2026-12-13T16:30:00Z")) === Date.parse("2026-12-13T16:00:00Z") &&
  dayStart(Date.parse("2026-12-13T16:30:00Z"), 1) === Date.parse("2026-12-14T16:00:00Z"));

// ---------- group
await hook([msg(group(GROUP, LSUPER), "/bind")]);
check("/bind alias binds the group (super admin)", store.get("systemIntegrations/lineMessaging")?.fields.groupId?.stringValue === GROUP && allText(last()).includes("/群組指令"));
let m = keep(await say(group(GROUP, LADMIN), "/today"));
// R46 (D-087): the cards say 今日任務／明日任務／本週任務／下週任務／有名額任務; every older word still works
check("/today -> 今日任務 card with today's shift and current names", m?.type === "flex" && m.altText.startsWith("今日任務") && T(m).includes("淨灘") && T(m).includes("林大華") && !T(m).includes("舊名") && !T(m).includes("巡守"), m?.altText);
m = keep(await say(group(GROUP, LADMIN), "/TOMORROW"));
check("/TOMORROW (any case) -> 明日任務 with tomorrow's full shift", m?.altText.startsWith("明日任務") && T(m).includes("巡守") && T(m).includes("已額滿") && !T(m).includes("淨灘"), m?.altText);
m = keep(await say(group(GROUP, LADMIN), "/明日班表"));
check("/明日班表 (old word) same card", m?.altText.startsWith("明日任務"));
m = keep(await say(group(GROUP, LADMIN), "/缺額班次"));
const openText = T(m);
// R45 (D-086): the card is titled 有名額班次 and says 尚有 N 位; the old command /缺額班次 still answers
check("/缺額班次 (old word) -> shifts with places in the next 14 days, with how many", m?.altText.startsWith("有名額任務") && openText.includes("還有 2 個名額") /* R55 */ && openText.includes("環境教育") && openText.includes("還有 3 個名額") &&
  openText.includes("導覽") && openText.includes(ORIGIN + "/#gaps"), openText.slice(0, 1500));
check("/缺額班次 leaves out full, draft, closed, beyond-14-day and started shifts", !openText.includes("交通指揮") && !openText.includes("草稿任務") && !openText.includes("截止任務") && !openText.includes("遠期任務"));
m = keep(await say(group(GROUP, LADMIN), "/open"));
check("/open alias", m?.altText.startsWith("有名額任務"));
check("/有名額班次 (R45) answers the same card", T(keep(await say(group(GROUP, LADMIN), "/有名額班次"))) === openText);
m = keep(await say(group(GROUP, LADMIN), "/群組指令"));
check("/群組指令 -> list of group commands (R46 names)", T(m).includes("/今日任務") && T(m).includes("/有名額任務") && T(m).includes("/nextWeek") && T(m).includes("/未來5天任務"));
check("/adminHelp alias", T(keep(await say(group(GROUP, LADMIN), "/adminhelp"))).includes("群組指令"));
check("/本週班表 and /下週班表 still answered", (await say(group(GROUP, LADMIN), "/本週班表"))?.altText.startsWith("本週任務") && (await say(group(GROUP, LADMIN), "/nextweek"))?.altText.startsWith("下週任務"));
replies.length = 0;
await hook([msg(group(GROUP, LADMIN), "/待辦"), msg(group(GROUP, LSUPER), "/status"), msg(group(GROUP, LADMIN), "/查志工 陳"), msg(group(GROUP, LADMIN), "我的時數"),
  msg(group(GROUP, LVOL), "/today"), msg(group(OTHER, LADMIN), "/today"), msg(group(GROUP, LADMIN), "說明")]);
check("never in a group: /待辦, /查志工, personal commands, volunteers, other groups, chat text", replies.length === 0, replies.map(x => x.messages[0].altText));

// ---------- one-to-one: volunteer
m = keep(await say(user(LVOL), "可登記班次"));
const shiftText = T(m);
// R38: the card is now titled 任務清單 (the old word still works) and uses the site's chip words
check("可登記班次 -> open shifts in 14 days the person has not signed up for, waitlist option, button to #gaps (R34)", m?.altText.startsWith("任務清單") &&
  shiftText.includes("淨灘") && shiftText.includes("還有 2 個名額") && shiftText.includes("交通指揮") && shiftText.includes("已額滿，可加入候補") /* R55 */ && shiftText.includes(ORIGIN + "/#gaps"), shiftText.slice(0, 1500));
check("可登記班次 leaves out own sign-ups, draft, closed and beyond 14 days", !shiftText.includes("環境教育") && !shiftText.includes("草稿任務") && !shiftText.includes("截止任務") && !shiftText.includes("遠期任務"));
check("/SHIFTS alias", (await say(user(LVOL), "/SHIFTS"))?.altText.startsWith("任務清單"));
m = keep(await say(user(LVOL), "我的班表"));
check("我的班表: cancel deadline shown, or 'ask the staff' within 24 h (R55); buttons to #mine and #gaps (R34)", T(m).includes("不可取消，如需請假，請聯繫廠內人員") && T(m).includes("後，不可自行取消") &&
  T(m).includes(ORIGIN + "/#mine") && T(m).includes(ORIGIN + "/#gaps") && m.quickReply.items[0].action.text === "我的班表", T(m).slice(0, 1500));
check("/my alias; volunteer quick replies have no admin items", (await say(user(LVOL), "/my"))?.altText.startsWith("我的班表") && !T(last().messages[0].quickReply).includes("待辦") &&
  T(last().messages[0].quickReply).includes("任務清單") && T(last().messages[0].quickReply).includes("上傳照片"));
m = keep(await say(user(LVOL), "我的時數"));
// R40 (D-081): this year only (Taiwan time). The two present shifts are 10 and 5 days ago, so early in January one or both
// may belong to last year; the expectation follows the calendar instead of assuming it.
const YEAR_OF = (ms: number) => String(new Date(ms + 8 * 3600e3).getUTCFullYear());
const THIS_YEAR = YEAR_OF(NOW);
const MINE = [[NOW - 10 * DAY, 3], [NOW - 5 * DAY, 2.5]].filter(([at]) => YEAR_OF(at) === THIS_YEAR);
const MINE_COUNT = MINE.length, MINE_HOURS = MINE.reduce((t, [, h]) => t + h, 0);
const hoursWord = (h: number) => h + " 小時";
check("我的時數: this year's totals as in 服務紀錄 (2 times, 5.5 hours), recent list with 待確認 and 未出席 (R45: the site's word); R40: note about earlier years",
  // R41 (D-082): three lines (執勤, 增能課程, 活動)
  m?.altText === "服務紀錄：" + THIS_YEAR /* R55: shown as 服務紀錄 */ + "年執勤 " + MINE_COUNT + " 次，" + hoursWord(MINE_HOURS) && T(m).includes(THIS_YEAR + "年") &&
  T(m).includes("執勤 " + MINE_COUNT + " 次・服務時數 " + hoursWord(MINE_HOURS)) && T(m).includes("增能課程 0 次") && T(m).includes("活動 0 次") && (YEAR_OF(NOW - 3 * DAY) !== THIS_YEAR || T(m).includes("待確認")) &&
  (YEAR_OF(NOW - 2 * DAY) !== THIS_YEAR || T(m).includes("未出席")) && (YEAR_OF(NOW - 10 * DAY) !== THIS_YEAR || T(m).includes("出席 3 小時")) && T(m).includes(ORIGIN + "/#mine") &&
  T(m).includes("歷年紀錄請到網站查看"), m?.altText);
check("/hours alias; no records yet", (await say(user(LVOL), "/Hours"))?.altText.startsWith("服務紀錄") && T(await say(user(LSUPER), "/hours")).includes(THIS_YEAR + "年還沒有服務紀錄"));
m = keep(await say(user(LVOL), "最新公告"));
check("最新公告: pinned first with a short plain-text summary, then newest titles; drafts left out", m?.altText === "最新公告：颱風停班通知" && T(m).includes("📌 颱風停班通知") &&
  T(m).includes("停止 服務") && !T(m).includes("<b>") && T(m).includes("12 月活動") && !T(m).includes("草稿公告"), T(m).slice(0, 1200));
m = keep(await say(user(LVOL), "上傳照片"));
check("上傳照片: own file-name code (volunteer number) and button to #photos", T(m).includes("V010") && T(m).includes(ORIGIN + "/#photos"));
check("/photo without a number -> last 4 characters of the LINE ID", T(keep(await say(user(LVOL2), "/photo"))).includes("7777"));
m = keep(await say(user(LVOL), "說明"));
check("說明 / /help / 功能選單 / other text -> menu card; volunteer sees no admin commands", T(m).includes("任務清單") && !T(m).includes("/待辦") &&
  T(await say(user(LVOL), "/HELP")).includes("功能選單") && T(await say(user(LVOL), "功能選單")).includes("功能選單") && T(await say(user(LVOL), "早安")).includes("功能選單"));
m = await say(user(LVOL), "/待辦");
const m2 = await say(user(LVOL), "/查志工 陳");
const m3 = await say(user(LVOL), "/today");
check("volunteer typing admin commands gets the menu, nothing else", [m, m2, m3].every(x => T(x).includes("功能選單")) && !T(m2).includes("陳小美") && !T(m).includes("待審核"));
check("outsider still gets only the welcome card, for every command", (await Promise.all(["可登記班次", "我的時數", "/待辦", "/查志工 陳"].map(w => say(user(LOUT), w))))
  .every(x => T(x).includes("此帳號提供本隊成員查詢班表使用") && !T(x).includes("陳小明")));

// ---------- one-to-one: admin
let fetches = 0;
const counting = (globalThis as any).fetch;
(globalThis as any).fetch = (input: any, init: any) => { fetches++; return counting(input, init); };
fetches = 0;
m = keep(await say(user(LADMIN), "/待辦"));
const adminFetches = fetches;
check("/待辦 (admin): pending applications, attendance to confirm, shifts with a waitlist and how many have room", T(m).includes("待審核加入申請") && T(m).includes("2 筆") &&
  T(m).includes("1 人次") && T(m).includes("有候補的班次") && T(m).includes("2 個") && T(m).includes("其中 1 個已有空位"), T(m).slice(0, 1500));
check("/待辦 (admin): no problem reports or backup, buttons to #tasks and #roster only; quick reply has 待辦", !T(m).includes("問題回報") && !T(m).includes("備份") &&
  T(m).includes(ORIGIN + "/#tasks") && T(m).includes(ORIGIN + "/#roster") && !T(m).includes("/#system") && T(m.quickReply).includes("/待辦"));
fetches = 0;
m = keep(await say(user(LSUPER), "/status"));
check("/status (super admin) adds new problem reports and the last automatic backup, button to #system", T(m).includes("未處理問題回報") && /"text":"2 筆"/.test(T(m)) &&
  T(m).includes("上次自動備份") && T(m).includes("成功") && T(m).includes(ORIGIN + "/#system") && !T(m).includes("備份需要處理"), T(m).slice(0, 2000));
check("/待辦 stays well inside the Workers subrequest limit (50)", adminFetches <= 15 && fetches <= 15, { adminFetches, fetches });
set("system/backupStatus", { autoAt: new Date(NOW - DAY), autoOk: false, autoError: "X", autoSuccessAt: new Date(NOW - 9 * DAY) });
check("/管理 alias; failed backup is flagged", T(await say(user(LSUPER), "/管理")).includes("備份需要處理"));
m = keep(await say(user(LADMIN), "/查志工 陳"));
const picks = (m?.quickReply?.items ?? []).map((i: any) => i.action.text);
check("/查志工 with two matches -> short list and a button for each (by number)", m?.altText.includes("2 位符合") && T(m).includes("陳小明") && T(m).includes("陳小美") &&
  picks.includes("/查志工 V010") && picks.includes("/查志工 V011") && labelsOk(m), picks);
fetches = 0;
m = keep(await say(user(LADMIN), "/查 V010"));
check("/查 <number> -> one volunteer: this year's totals as in the roster (R40), upcoming shifts, button to #roster", T(m).includes("陳小明") && (MINE_COUNT ? T(m).includes(THIS_YEAR + "年 執勤 " + MINE_COUNT + " 次・" + MINE_HOURS + " 小時") : T(m).includes(THIS_YEAR + "年 還沒有出席紀錄")) &&
  T(m).includes("環境教育") && T(m).includes("已登記") && T(m).includes(ORIGIN + "/#roster") && fetches <= 15, { text: T(m).slice(0, 1500), fetches });
const fw = keep(await say(user(LADMIN), "/查志工　小明"));
check("/查志工 with a full-width space and part of the name", T(fw).includes("陳小明") && T(fw).includes(THIS_YEAR + "年 "));
m = keep(await say(user(LADMIN), "/查志工 測試志工"));
check("/查志工 with 7 matches -> 5 shown + '還有 2 位', at most 13 quick replies", T(m).includes("還有 2 位符合") && (T(m).match(/測試志工\d/g) ?? []).length >= 5 && labelsOk(m));
check("/查志工 no match / no name", T(await say(user(LADMIN), "/查志工 張三")).includes("找不到符合「張三」") && T(await say(user(LADMIN), "/查志工")).includes("請在指令後面加上姓名"));
m = keep(await say(user(LADMIN), "/today"));
check("admin in one-to-one chat may use the schedule commands (with quick replies)", m?.altText.startsWith("今日任務") && m.quickReply?.items?.length > 0);
check("admin menu lists the admin commands", T(keep(await say(user(LADMIN), "說明"))).includes("/查志工 姓名或編號"));

// ---------- limits and logs
const many = Array.from({ length: 25 }, (_, i) => ({ taskTitle: "任務" + i, location: "地點".repeat(20), startAt: new Date(NOW + DAY + i * HOUR).toISOString(), endAt: new Date(NOW + DAY + (i + 1) * HOUR).toISOString(),
  remaining: 2, kind: "fixed", signupState: "open", myStatus: null, latestStartAt: null })) as any[];
check("list helpers: 14-day window", openShifts([...many, { ...many[0], startAt: new Date(NOW + (LIST_DAYS + 1) * DAY).toISOString() }], NOW).length === 25 &&
  // R55 (D-096): a shift not open yet is listed too (as on the site); a cancelled one is not
  signupShifts([{ ...many[0], myStatus: "waitlisted" }, many[1], { ...many[2], signupState: "not_yet" }, { ...many[3], status: "cancelled" }], NOW).length === 2);
const bigOpen = openMessage(openShifts(many, NOW), defaultSettings(), ORIGIN);
const bigList = shiftsMessage(signupShifts(many, NOW), defaultSettings(), ORIGIN, []);
check("25 shifts: " + LIST_MAX + " shown + '還有 15 個', each card under 30 KB", T(bigOpen).includes("還有 15 個") && T(bigList).includes("還有 15 個") &&
  Buffer.byteLength(JSON.stringify(bigOpen.contents)) < 30000 && Buffer.byteLength(JSON.stringify(bigList.contents)) < 30000);
const people = Array.from({ length: 9 }, (_, i) => ({ sub: "s" + i, realName: "王大明" + i, code: "W" + i, status: "active" }));
check("find people: exact number first, part of name", findPeople([...people, { sub: "x", realName: "李四", code: "W1X", status: "active" }], "w1")[0].code === "W1" && findPeople(people, "王大明").length === 9 && findPeople(people, " ").length === 0);
const lk = lookupMessage("王大明", findPeople(people, "王大明"), null, defaultSettings(), ORIGIN, [["我的班表", "我的班表"]]);
check("lookup list: 5 shown, rest counted", T(lk).includes("還有 4 位符合") && lk.quickReply.items.length === 6);
for (const x of sent) {
  const size = Buffer.byteLength(JSON.stringify(x.contents));
  if (!(noEmptyText(x) && x.altText && x.altText.length <= 400 && size < 30000 && labelsOk(x))) check("card limits " + x.altText, false, size);
}
check("every card: no empty text, alt text ≤ 400, under 30 KB, quick-reply labels ≤ 20", sent.length >= 20, sent.length);
const logText = requestLogs.filter(l => l.includes("/api/line/")).join("\n");
check("request log: path only (no IDs, command text or names searched for)", logText.includes('"path":"/api/line/webhook"') && !logText.includes(LVOL) && !logText.includes(GROUP) &&
  !logText.includes("陳") && !logText.includes("查志工"));
check("LINE bot answers recorded as successful", store.get("systemIntegrations/lineMessaging")?.fields.lastReplyOk.booleanValue === true);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
