// R46 (2026-12-11): LINE commands say 任務 (D-087) — new words with every old one kept, 周＝週 (never in /查志工's name),
// /本週任務 from today, /未來N天任務 (1～12, carousel under 50 KB) — and protection of the free limits over the years
// (D-088): group chat never touches Firestore, KV or Google; the signed-in announcement list is kept in KV and chosen by
// date; the Drive space is shown and checked weekly; invitations and sessions are read or kept only as far as needed.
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
// R46: Workers KV, counting every operation
const kv = new Map<string, string>(); const kvOps = { get: 0, put: 0, delete: 0 };
env.VFS_CACHE = {
  async get(key: string, type?: string) { kvOps.get++; const v = kv.get(key); return v === undefined ? null : type === "json" ? JSON.parse(v) : v; },
  async put(key: string, value: string) { kvOps.put++; kv.set(key, typeof value === "string" ? value : String(value)); },
  async delete(key: string) { kvOps.delete++; kv.delete(key); },
};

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
// R46: what was read
const queries: Array<{ coll: string; q: any }> = []; const batchGets: string[][] = []; let readDocs = 0;
let googleCalls = 0;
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
  if (url.startsWith("https://oauth2.googleapis.com/") || url.startsWith("https://firestore.googleapis.com/")) googleCalls++;
  if (url === "https://oauth2.googleapis.com/token") {
    const isRefresh = typeof init.body === "string" ? init.body.includes("refresh_token") : String(init.body).includes("refresh_token");
    if (isRefresh) { driveRefreshes++; return res(200, { access_token: "drive-tok", expires_in: 3599 }); }
    return res(200, { access_token: "fs-tok", expires_in: 3599 });
  }
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") {
    batchGets.push(body.documents.map((n: string) => n.slice(PREFIX.length))); readDocs += body.documents.length;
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
    queries.push({ coll, q });
    const filters = q.where?.compositeFilter ? q.where.compositeFilter.filters.map((f: any) => f.fieldFilter) : q.where ? [q.where.fieldFilter] : [];
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    // like Firestore: without orderBy, in document-name order; R46: select returns only the listed fields
    if (q.orderBy) { const k = q.orderBy[0].field.fieldPath; docs.sort((a, b) => String(val(a[1].fields[k])).localeCompare(String(val(b[1].fields[k])))); }
    else docs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    docs = docs.slice(0, q.limit ?? 1e9);
    const pick = (fields: any) => q.select ? Object.fromEntries(q.select.fields.map((f: any) => f.fieldPath).filter((k: string) => k in fields).map((k: string) => [k, fields[k]])) : fields;
    readDocs += docs.length;
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: pick(d.fields) }, readTime: "t" })) : [{ readTime: "t" }]);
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
import { dayStart, weekStart, parseCommand, nextDaysOf, scheduleRange, weekMessage, handleEvent, groupHelpMessage, helpMessage, NEXT_DAYS_MAX, GROUP_WORDS } from "../worker/line-bot";
import { removeEndedSessions, SESSION_CLEAN_MAX } from "../worker/session";
import { getFirestoreContext } from "../worker/gcp";
import { clearNewsMemory } from "../worker/announcements";
import { driveSpace } from "../worker/drive";
import { driveSpaceOf, DRIVE_WARN_SHARE } from "../worker/backup";
import { tabField } from "../src/siteConfig";
import { clearSiteCache } from "../worker/siteSettings";
import { defaultSettings } from "../src/siteConfig";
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
// ================================================================ R46 data
env.LINE_MESSAGING_CHANNEL_SECRET = SECRET; env.LINE_MESSAGING_ACCESS_TOKEN = "line-token";
const read = (file: string) => readFile(joinPath(root, file), "utf8");
const code = (file: string) => read(file).replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const HOUR = 3600e3, DAY = 86400e3;
const NOW = Date.now();
const D0 = dayStart(NOW), W0 = weekStart(NOW);
const tw = (text: string) => Date.parse(text + "+08:00");
const say = async (source: any, words: string) => { replies.length = 0; await hook([msg(source, words)]); return replies.length ? replies[0].messages[0] : null; };
const T = (m: any) => JSON.stringify(m ?? null);
const settings = { ...defaultSettings(), orgName: "新店廠志工隊" };
const label = (ms: number) => { const d = new Date(ms + 8 * HOUR); return (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + "（" + "日一二三四五六"[d.getUTCDay()] + "）"; };
const annBatches = () => batchGets.filter((b) => b.some((p) => p.startsWith("announcements/")));

// ================================================================ 1. command words (D-087)
const all = (words: string[], cmd: string) => words.every((w) => parseCommand(w)?.cmd === cmd);
check("group words: 任務 first, every older word and short form still understood",
  all(["/今日任務", "/今天任務", "/今日班表", "/today", "/TODAY"], "today") && all(["/明日任務", "/明天任務", "/明日班表", "/tomorrow"], "tomorrow") &&
  all(["/本週任務", "/本週班表", "/week", "/weekList", "/WEEK"], "thisWeek") && all(["/下週任務", "/下週班表", "/nextWeek", "/NEXTWEEK"], "nextWeek") &&
  all(["/有名額任務", "/有名額班次", "/缺額班次", "/缺額任務", "/open"], "open") && all(["/群組指令", "/指令", "/adminHelp"], "groupHelp"));
check("周 and 週 are the same in every command", all(["/本周任務", "/本周班表"], "thisWeek") && all(["/下周任務", "/下周班表"], "nextWeek"));
check("…but never in the name after /查志工 (a volunteer named 周 is found)", parseCommand("/查志工 周小明")?.arg === "周小明" && parseCommand("/查 周")?.arg === "周" &&
  parseCommand("/查志工　周大週")?.arg === "周大週");
const renamed = { ...settings, [tabField("mine")]: "我的周班表" };
check("a renamed tab with 周 is understood with either word", parseCommand("我的週班表", renamed)?.cmd === "mine" && parseCommand("/我的周班表", renamed)?.cmd === "mine");
const days = (w: string) => { const p = parseCommand(w); return p?.cmd === "nextDays" ? Number(p.arg) : null; };
check("/未來N天任務 and its short forms (digits, full-width digits, 一～十二)",
  days("/未來5天任務") === 5 && days("/未來5天") === 5 && days("/近3天任務") === 3 && days("/近3天") === 3 && days("/next5") === 5 && days("/NEXT12") === 12 &&
  days("/未來１２天") === 12 && days("/未來五天") === 5 && days("/未來十二天任務") === 12 && days("/未來兩天") === 2 && days("/未來 7 天") === 7,
  ["/未來5天任務", "/未來１２天", "/未來五天", "/未來十二天任務", "/未來 7 天"].map(days));
check("…numbers outside 1～12 are passed on (the reply explains); other text is not a command", days("/未來0天") === 0 && days("/未來30天") === 30 && days("/未來二十天") === 99 &&
  parseCommand("/未來天") === null && parseCommand("/next") === null && parseCommand("未來5天") === null && parseCommand("/未來5小時") === null &&
  parseCommand("/nextWeek")?.cmd === "nextWeek" && nextDaysOf("/未來3天") === 3 && NEXT_DAYS_MAX === 12);

// ================================================================ 2. the days each command covers
const fri = tw("2026-12-11T10:00:00"), sunLate = tw("2026-12-13T23:30:00"), mon = tw("2026-12-14T00:30:00");
const same = (r: { from: number; to: number }, from: string, to: string) => r.from === tw(from + "T00:00:00") && r.to === tw(to + "T00:00:00");
check("/本週任務 starts today: Friday -> Fri～Sun; Sunday night -> Sunday only; Monday -> the whole week",
  same(scheduleRange("thisWeek", fri), "2026-12-11", "2026-12-14") && same(scheduleRange("thisWeek", sunLate), "2026-12-13", "2026-12-14") &&
  same(scheduleRange("thisWeek", mon), "2026-12-14", "2026-12-21") && scheduleRange("thisWeek", fri).label === "本週任務");
check("/下週任務 Monday～Sunday; /未來N天 today and the next N-1 days; 今日／明日",
  same(scheduleRange("nextWeek", fri), "2026-12-14", "2026-12-21") && same(scheduleRange("nextDays", tw("2026-12-11T23:30:00"), 5), "2026-12-11", "2026-12-16") &&
  same(scheduleRange("nextDays", fri, 12), "2026-12-11", "2026-12-23") && scheduleRange("nextDays", fri, 5).label === "未來5天任務" &&
  same(scheduleRange("today", fri), "2026-12-11", "2026-12-12") && same(scheduleRange("tomorrow", fri), "2026-12-12", "2026-12-13") && scheduleRange("tomorrow", fri).label === "明日任務");
const r1 = scheduleRange("thisWeek", fri);
const emptyWeek = weekMessage([], r1.from, r1.label, settings, ORIGIN, r1.to, r1.empty) as any;
const rSun = scheduleRange("thisWeek", sunLate);
const emptySun = weekMessage([], rSun.from, rSun.label, settings, ORIGIN, rSun.to, rSun.empty) as any;
check("the card shows the real range (12/11（五）～12/13（日）; Sunday alone without ～) and, when empty, where to look next",
  emptyWeek.contents.header.contents[1].text === "12/11（五）～12/13（日）" && emptyWeek.altText === "本週任務 12/11（五）～12/13（日）：沒有安排任務" &&
  T(emptyWeek).includes("可以輸入 /下週任務 或 /未來5天任務") && emptySun.contents.header.contents[1].text === "12/13（日）" && !T(emptySun).includes("～"),
  [emptyWeek.contents.header, emptySun.contents.header]);
const busy = Array.from({ length: 12 * 20 }, (_, i) => ({ id: "x" + i, taskTitle: "很長的任務名稱示範" + i, location: "某某社區活動中心二樓大禮堂", taskKind: "duty", flexible: false,
  startAt: new Date(fri + Math.floor(i / 20) * DAY + (i % 20) * 600e3).toISOString(), endAt: new Date(fri + Math.floor(i / 20) * DAY + 3 * HOUR).toISOString(), remaining: 2,
  registered: Array.from({ length: 30 }, (_, j) => ({ name: "志工姓名" + j, startAt: null })), waitlisted: ["候補一", "候補二"] }));
const big = weekMessage(busy as any, dayStart(fri), "未來12天任務", settings, ORIGIN, dayStart(fri, 12)) as any;
const bytes = Buffer.byteLength(JSON.stringify(big.contents));
check("12 busy days: 12 cards (LINE's limit), fewer shifts per day so the whole message stays under 50 KB, the rest pointed to the site",
  big.contents.type === "carousel" && big.contents.contents.length === 12 && bytes <= 45000 && T(big).includes("請到網站查看"), bytes);
const small = weekMessage(busy.slice(0, 8) as any, dayStart(fri), "今日任務", settings, ORIGIN) as any;
check("…a normal day still shows its 8 shifts", !T(small).includes("請到網站查看") && (T(small).match(/志工姓名29/g) ?? []).length === 8);

// ================================================================ 3. in the group
const tid = (n: number) => "T".repeat(18) + String(n).padStart(2, "0");
const sid = (n: number) => "S".repeat(18) + String(n).padStart(2, "0");
const task = (n: number, title: string) => set("tasks/" + tid(n), { title, status: "published", kind: "fixed" });
const shift = (n: number, t: number, startMs: number) => set("shifts/" + sid(n), { taskId: tid(t), startAt: new Date(startMs), endAt: new Date(startMs + 2 * HOUR), capacity: 3, registeredCount: 0, waitlistCount: 0, status: "open", durationHours: 2 });
task(1, "社區淨灘"); task(2, "環境教育"); task(3, "交通指揮"); task(4, "週初任務");
shift(1, 1, D0 + 20 * HOUR); shift(2, 2, D0 + 2 * DAY + 10 * HOUR); shift(3, 3, D0 + 4 * DAY + 10 * HOUR);
const earlierThisWeek = W0 < D0;
if (earlierThisWeek) shift(4, 4, W0 + 10 * HOUR); // a day of this week that is already gone (not on Mondays)
await hook([msg(group(GROUP, LSUPER), "/bind")]);
let m = await say(group(GROUP, LADMIN), "/本周任務");
check("/本周任務 (周) -> 本週任務 from today: today's task shown" + (earlierThisWeek ? ", the day already gone left out" : ""),
  m?.altText.startsWith("本週任務 " + label(D0)) && T(m).includes("社區淨灘") && !T(m).includes("週初任務"), m?.altText);
m = await say(group(GROUP, LADMIN), "/未來3天任務");
check("/未來3天任務: today and the next two days only", m?.altText.startsWith("未來3天任務") && T(m).includes("社區淨灘") && T(m).includes("環境教育") && !T(m).includes("交通指揮"), m?.altText);
const next5 = T(await say(group(GROUP, LADMIN), "/next5"));
const five = await say(group(GROUP, LADMIN), "/未來五天");
check("/next5 and /未來五天 -> 未來5天任務 with the task 4 days on", next5.includes("未來5天任務") && next5.includes("交通指揮") && five?.altText.startsWith("未來5天任務"), five?.altText);
m = await say(group(GROUP, LADMIN), "/未來30天");
check("/未來30天 -> a short card: at most 12 days, try /未來5天任務 or /有名額任務", T(m).includes("一次最多查 12 天") && T(m).includes("/有名額任務") && !T(m).includes("社區淨灘"), T(m).slice(0, 300));
check("/今天任務 -> 今日任務, /下周任務 -> 下週任務, /有名額任務 -> 有名額任務, /指令 -> 群組指令",
  (await say(group(GROUP, LADMIN), "/今天任務"))?.altText.startsWith("今日任務") && (await say(group(GROUP, LADMIN), "/下周任務"))?.altText.startsWith("下週任務") &&
  (await say(group(GROUP, LADMIN), "/有名額任務"))?.altText.startsWith("有名額任務") && (await say(group(GROUP, LADMIN), "/指令"))?.altText === "群組指令：" + GROUP_WORDS);
check("volunteers in the group still get no answer", (await say(group(GROUP, LVOL), "/未來3天任務")) === null);
m = await say(user(LADMIN), "/未來3天");
check("an admin may preview it in one-to-one chat (with quick replies); a volunteer gets the menu", m?.altText.startsWith("未來3天任務") && m.quickReply?.items?.length > 0 &&
  T(await say(user(LVOL), "/未來3天")).includes("功能選單"));
const gh = T(groupHelpMessage(settings));
check("/群組指令 card and the admin menu list the new words, say 週／周 both work and the old words still do",
  ["/今日任務（/today）", "/本週任務（/week）", "/下週任務（/nextWeek）", "/未來5天任務（/next5）", "/有名額任務（/open）", "「週」「周」都可以", "/今日班表、/有名額班次"].every((w) => gh.includes(w)) &&
  T(helpMessage(settings, ORIGIN, true)).includes(GROUP_WORDS));

// ================================================================ 4. group chat costs nothing (D-088)
const chat = (extra: any) => ({ mode: "active", replyToken: "rt" + (++seq), source: group(GROUP, LADMIN), ...extra });
const chatter = [
  chat({ type: "message", message: { type: "text", id: "c1", text: "大家好，明天見" } }),
  chat({ type: "message", message: { type: "sticker", id: "c2", packageId: "1", stickerId: "2" } }),
  chat({ type: "message", message: { type: "image", id: "c3" } }),
  chat({ type: "message", message: { type: "text", id: "c4", text: "/待辦" } }),
  chat({ type: "message", message: { type: "text", id: "c5", text: "我的班表" } }),
  { type: "join", mode: "active", replyToken: "rt" + (++seq), source: { type: "group", groupId: GROUP } },
  { type: "memberJoined", mode: "active", replyToken: "rt" + (++seq), source: { type: "group", groupId: GROUP } },
];
let connected = 0;
const spy = () => { connected++; return getFirestoreContext(env); };
const results = [];
for (const event of chatter) results.push(await handleEvent(env, spy, event as any, ORIGIN));
check("chat, stickers, pictures, non-group commands, joins: ignored without connecting to Firestore", results.every((r) => r === "ignored") && connected === 0, [results, connected]);
await handleEvent(env, spy, chat({ type: "message", message: { type: "text", id: "c6", text: "/今日任務" } }) as any, ORIGIN);
check("…a group command connects (once)", connected === 1, connected);
const before = { google: googleCalls, queries: queries.length, kv: kvOps.get + kvOps.put + kvOps.delete };
replies.length = 0;
await hook(chatter.slice(0, 5));
check("a webhook with only chat: no Google or Firestore call, no KV use, no reply", googleCalls === before.google && queries.length === before.queries &&
  kvOps.get + kvOps.put + kvOps.delete === before.kv && replies.length === 0, [googleCalls - before.google, kvOps]);

// ================================================================ 5. announcements: kept in KV for signed-in pages too (D-088)
const ids: string[] = [];
const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
let rnd = 7;
const randomId = () => Array.from({ length: 20 }, () => letters[(rnd = (rnd * 1103515245 + 12345) % 2147483648) % letters.length]).join("");
const base = Date.UTC(2026, 0, 1);
for (let i = 0; i < 250; i++) {
  const id = randomId(); ids.push(id);
  set("announcements/" + id, { title: "公告" + i, body: "<p>內容 " + i + "</p>", format: "html", status: "published", pinned: i === 3, audience: i % 5 === 0 ? "public" : "volunteers",
    publishedAt: new Date(base + i * HOUR), updatedAt: new Date(base + i * HOUR) });
}
set("announcements/" + "D".repeat(20), { title: "草稿", body: "<p>x</p>", format: "html", status: "draft", pinned: true, audience: "volunteers", publishedAt: new Date(base + 300 * HOUR) });
const expected = [ids[3], ...ids.slice(0).reverse().filter((id) => id !== ids[3]).slice(0, 49)];
const firstTwoHundred = [...ids].sort().slice(0, 200);
const oldWouldMiss = expected.filter((id) => !firstTwoHundred.includes(id)).length;
clearNewsMemory(); kv.delete("members:news:v1"); kv.delete("public:news:v1");
queries.length = 0; batchGets.length = 0;
let list = await J(get(V2, "/api/announcements"));
const annQueries = queries.filter((q) => q.coll === "announcements");
check("signed-in list: pinned first, then the 49 newest of 250 (the old way, 200 in name order, would have missed " + oldWouldMiss + ")",
  list.status === 200 && JSON.stringify(list.body.items.map((i: any) => i.id)) === JSON.stringify(expected) && oldWouldMiss > 0 && !list.body.items.some((i: any) => i.id === "D".repeat(20)),
  list.body.items?.slice(0, 3).map((i: any) => i.id));
check("…read as one small query (a few fields of each) and the chosen ones in full (one batch of at most 60)",
  annQueries.length === 1 && JSON.stringify(annQueries[0].q.select.fields.map((f: any) => f.fieldPath).sort()) === JSON.stringify(["audience", "pinned", "publishedAt", "status", "updatedAt"]) &&
  annQueries[0].q.limit === 1000 && annBatches().length === 1 && annBatches()[0].length <= 60 && annBatches()[0].every((p) => p.startsWith("announcements/")), [annQueries.length, annBatches().map((b) => b.length)]);
check("…both lists kept in KV (members and the home page's public list)", kv.has("members:news:v1") && JSON.parse(kv.get("public:news:v1")!).items.every((i: any) => i.audience === "public"));
queries.length = 0;
await J(get(V2, "/api/announcements"));
clearNewsMemory();
const again = await J(get(V1, "/api/announcements"));
check("the next page loads read no announcement from Firestore (memory, then KV)", queries.filter((q) => q.coll === "announcements").length === 0 && annBatches().length === 1 &&
  JSON.stringify(again.body.items.map((i: any) => i.id)) === JSON.stringify(expected));
const created = await J(post(ADM, "/api/admin/announcements", { title: "新公告", body: "<p>剛發布</p>", status: "published", audience: "volunteers", pinned: false }));
list = await J(get(V2, "/api/announcements"));
check("a new announcement shows at once (after the pinned one), and the KV copy is replaced", created.status === 201 && list.body.items[1]?.id === created.body.id &&
  JSON.parse(kv.get("members:news:v1")!).items[1].id === created.body.id, list.body.items.slice(0, 2).map((i: any) => i.title));
queries.length = 0;
m = await say(user(LVOL), "最新公告");
check("LINE 最新公告 uses the same kept list (no Firestore query)", T(m).includes("新公告") && queries.filter((q) => q.coll === "announcements").length === 0);

// ================================================================ 6. Drive space (D-088)
const realFetch = (globalThis as any).fetch;
let aboutUrl = ""; let aboutAuth = "";
(globalThis as any).fetch = async (input: any, init: any = {}) => { aboutUrl = String(input); aboutAuth = new Headers(init.headers).get("Authorization") ?? "";
  return new Response(JSON.stringify({ storageQuota: { limit: "16106127360", usage: "15300820992", usageInDrive: "15000000000", usageInDriveTrash: "1073741824" } }), { status: 200 }); };
const space = await driveSpace("tok-1");
(globalThis as any).fetch = async () => new Response(JSON.stringify({ storageQuota: { usage: "123" } }), { status: 200 });
const noLimit = await driveSpace("tok-1");
(globalThis as any).fetch = async () => new Response("{}", { status: 403 });
const refused = await driveSpace("tok-1");
(globalThis as any).fetch = async () => { throw new Error("offline"); };
const offline = await driveSpace("tok-1");
(globalThis as any).fetch = realFetch;
check("about.get with fields=storageQuota and the Drive token: used, total, trash; no limit -> null; refused or offline -> null (never throws)",
  aboutUrl === "https://www.googleapis.com/drive/v3/about?fields=storageQuota" && aboutAuth === "Bearer tok-1" &&
  space?.usage === 15300820992 && space.limit === 16106127360 && space.trash === 1073741824 && noLimit?.limit === null && noLimit.usage === 123 && refused === null && offline === null);
const note = (o: Record<string, unknown>) => driveSpaceOf({ driveCheckedAt: "2026-12-13T03:10:00.000Z", ...o } as any);
check("warning from 90% of the total; none without a total", DRIVE_WARN_SHARE === 0.9 && note({ driveUsage: 90, driveLimit: 100, driveTrash: 0 })?.warn === true &&
  note({ driveUsage: 89, driveLimit: 100 })?.warn === false && note({ driveUsage: 10 ** 12, driveLimit: null })?.warn === false && driveSpaceOf({} as any) === null);
set("system/backupStatus", { autoAt: new Date(NOW - DAY), autoOk: true, autoSuccessAt: new Date(NOW - DAY), driveUsage: 95, driveLimit: 100, driveTrash: 0, driveCheckedAt: new Date(NOW - DAY) });
m = await say(user(LSUPER), "/待辦");
const admTodo = await say(user(LADMIN), "/待辦");
check("LINE /待辦: the super admin is told the Drive is 95% full; an admin is not", T(m).includes("雲端硬碟已用 95%") && !T(admTodo).includes("雲端硬碟"), T(m).slice(-400));
const app = read("src/App.tsx"), drivePanel = read("src/DrivePanel.tsx"), systemBackup = read("src/SystemBackup.tsx");
check("pages: 資料報表 badge and the 雲端硬碟 fold note when nearly full; the panel shows used／total and trash; the backup section shows the last check",
  app.includes('key === "reports" && (backupAlert || driveFull)') && app.includes("`空間已用 ${Math.floor(spaceShare * 100)}%`") &&
  drivePanel.includes("spaceText(driveStatus.space)") && drivePanel.includes("<meter") && drivePanel.includes("其中垃圾桶") && systemBackup.includes("備份時檢查") && systemBackup.includes("DRIVE_FULL_HINT"));

// ================================================================ 7. invitations: only the recent ones (and the bound ones) are read
const hexId = (c: string) => c.repeat(64);
set("invites/" + hexId("a"), { role: "volunteer", status: "active", note: "很久以前", createdAt: new Date(NOW - 60 * DAY), expiresAt: new Date(NOW - 57 * DAY), createdBy: SUPER });
set("invites/" + hexId("b"), { role: "volunteer", status: "active", note: "昨天", createdAt: new Date(NOW - DAY), expiresAt: new Date(NOW + 2 * DAY), createdBy: SUPER });
set("invites/" + hexId("c"), { role: "volunteer", status: "bound", note: "登入了還沒送出", createdAt: new Date(NOW - 50 * DAY), expiresAt: new Date(NOW - 47 * DAY), boundSub: V1, createdBy: SUPER });
queries.length = 0;
const inv = await J(get(SUPER, "/api/admin/invites"));
const invQueries = queries.filter((q) => q.coll === "invites");
check("invite list: yesterday's and the bound one, not the one from 60 days ago; read by creation date (and status bound), not all",
  inv.status === 200 && inv.body.items.some((i: any) => i.note === "昨天") && inv.body.items.some((i: any) => i.note === "登入了還沒送出") && !inv.body.items.some((i: any) => i.note === "很久以前") &&
  invQueries.length === 2 && invQueries.some((q) => q.q.where?.fieldFilter?.field.fieldPath === "createdAt" && q.q.where.fieldFilter.op === "GREATER_THAN_OR_EQUAL"),
  inv.body.items?.map((i: any) => i.note));

// ================================================================ 8. sessions that ended long ago are removed weekly
const sessionsNow = () => [...store.keys()].filter((p) => p.startsWith("sessions/"));
const liveBefore = sessionsNow().length;
set("sessions/ended-8-days", { expiresAt: new Date(NOW - 8 * DAY), lastSeenAt: new Date(NOW - 40 * DAY), createdAt: new Date(NOW - 38 * DAY) });
set("sessions/ended-6-days", { expiresAt: new Date(NOW - 6 * DAY), lastSeenAt: new Date(NOW - 30 * DAY), createdAt: new Date(NOW - 36 * DAY) });
const ctx = await getFirestoreContext(env);
const removed = await removeEndedSessions(ctx, NOW);
check("removes sessions that ended more than 7 days ago; keeps the recently ended and every live one", removed === 1 && !store.has("sessions/ended-8-days") && store.has("sessions/ended-6-days") &&
  sessionsNow().length === liveBefore + 1, [removed, sessionsNow().length, liveBefore]);
for (let i = 0; i < SESSION_CLEAN_MAX + 5; i++) set("sessions/old-" + String(i).padStart(4, "0"), { expiresAt: new Date(NOW - 20 * DAY) });
const firstRun = await removeEndedSessions(ctx, NOW), secondRun = await removeEndedSessions(ctx, NOW);
check("at most " + SESSION_CLEAN_MAX + " per run (one commit); the rest the next week", firstRun === SESSION_CLEAN_MAX && secondRun === 5);
set("sessions/ended-long-ago", { expiresAt: new Date(NOW - 30 * DAY) });
const waits: Promise<unknown>[] = [];
await worker.scheduled({ scheduledTime: Date.UTC(2026, 9, 3, 19, 2) }, env, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
await Promise.all(waits);
const keptAtTwo = store.has("sessions/ended-long-ago");
waits.length = 0;
await worker.scheduled({ scheduledTime: Date.UTC(2026, 9, 3, 19, 0) }, env, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
await Promise.all(waits);
check("the weekly run at 03:00 (Taiwan) removes them; the other runs of the window do not", keptAtTwo && !store.has("sessions/ended-long-ago"));

// ================================================================ 9. pages and docs
const tasksPage = read("src/AdminTasks.tsx"), panel = read("src/LineBotPanel.tsx");
check("任務管理: tasks ended more than 30 days ago and not archived are pointed out (nothing archived automatically)",
  tasksPage.includes("export const STALE_DAYS = 30;") && tasksPage.includes("個任務已結束超過 {STALE_DAYS} 天，還沒關閉封存") && tasksPage.includes("staleWaiting") &&
  !code("src/AdminTasks.tsx").includes("archiveFinished(stale"));
check("系統設定 → LINE 機器人: three parts (group, one-to-one, admins), new words, rich menu as one note",
  ["<h4>群組指令</h4>", "<h4>一對一聊天</h4>", "<h4>管理員一對一專屬</h4>", "<dt>/未來5天任務</dt>", "<dt>/本週任務</dt>", "<dt>/查志工 姓名或編號</dt>", "圖文選單"].every((w) => panel.includes(w)) &&
  !panel.includes("/今日班表、/明日班表") && (panel.match(/圖文選單/g) ?? []).length === 1);
const decisions = read("docs/DECISIONS.md"), ops = read("docs/OPERATIONS.md"), prd = read("docs/PRD.md"), record = read("docs/TEST_RECORD.md"), security = read("docs/SECURITY.md");
check("DECISIONS D-087 (LINE words) and D-088 (free limits), with the index", decisions.includes("## D-087：") && decisions.includes("## D-088：") && decisions.includes("| D-087 |") && decisions.includes("| D-088 |"));
check("OPERATIONS 第 28 節 and the LINE table; PRD LINE table; SECURITY KV note; TEST_RECORD 第 29 節 and r46",
  ops.includes("## 28. ") && ops.includes("`/未來5天任務`") && prd.includes("`/未來5天任務`") && prd.includes("`/本週任務`") && security.includes("members:news:v1") &&
  record.includes("## 29. R46 實測項目") && record.includes("| r46 |"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " FAILURE(S)");
if (failures) process.exitCode = 1;
