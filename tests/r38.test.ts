// R38 (2026-12-10, D-079): the LINE bot uses the site's tab names. 可登記班次 is now 任務清單 (the old word still works);
// cards, buttons and quick replies follow 網站設定 → 功能表名稱, and a renamed 我的班表／任務清單／上傳照片 is a command
// too, while the default names always work (rich menu). Places named in LINE messages match the site (系統紀錄與備份 is in
// 資料報表), and the words on the cards match the site's (可登記・還缺 N 人, 額滿・可候補, 可取消至, 缺席).
// R45 (D-086): both now say 可登記・尚有 N 位 and 未出席; the button is 找有名額的班次; outsiders get a welcome card.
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
import { dayStart, parseCommand, namesOf, quickItems, COMMANDS } from "../worker/line-bot";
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


// ================================================================ R38
import { defaultTabName, mergeSettings } from "../src/siteConfig";
/** say() keeps one reply at a time, so several words are sent one after another */
const sayAll = async (source: any, words: string[]) => { const out: any[] = []; for (const w of words) out.push(await say(source, w)); return out; };
const quickWords = (m: any) => (m?.quickReply?.items ?? []).map((i: any) => i.action.text);
const footer = (m: any) => (m?.contents?.footer?.contents ?? []).map((b: any) => [b.action.label, b.action.uri]);
const head = (m: any) => m?.contents?.header?.contents?.[0]?.text;

// ---------- default names
let r = keep(await say(user(LVOL), "任務清單"));
check("任務清單 -> the list card titled 任務清單 (未來 14 天可登記或候補), button to #gaps", head(r) === "任務清單" && r.altText.startsWith("任務清單：未來 14 天") &&
  T(r).includes("未來 14 天可登記或候補") && T(r).includes("淨灘") && T(r).includes(ORIGIN + "/#gaps"), T(r).slice(0, 800));
check("the old word 可登記班次 (an existing rich menu), /任務清單 and /shifts give the same card", (await sayAll(user(LVOL), ["可登記班次", "/可登記班次", "/任務清單", "/SHIFTS"]))
  .every(x => head(x) === "任務清單"));
// R55 (D-096): the site's words 還有 N 個名額, 已額滿，可加入候補
check("list card uses the site's words: 還有 N 個名額, 已額滿，可加入候補 (not 剩 N 位)", T(r).includes("還有 2 個名額") && T(r).includes("已額滿，可加入候補") && !T(r).includes("剩 "));
check("quick replies: 我的班表, 任務清單, 服務紀錄 (R55), 最新公告, 上傳照片, 功能選單", JSON.stringify(quickWords(r)) === JSON.stringify(["我的班表", "任務清單", "服務紀錄", "最新公告", "上傳照片", "功能選單"]), quickWords(r));
r = keep(await say(user(LVOL), "說明"));
check("功能選單 lists 任務清單, not 可登記班次", T(r).includes("任務清單") && !T(r).includes("可登記班次") && r.altText === "功能選單：我的班表、任務清單、服務紀錄、最新公告、上傳照片");
r = keep(await say(user(LVOL), "我的班表"));
check("我的班表: …後，不可自行取消 (as on the site, R55), buttons 到網站「我的班表」 and 找有名額的班次", T(r).includes("後，不可自行取消") && !T(r).includes("可取消到") &&
  JSON.stringify(footer(r)) === JSON.stringify([["到網站「我的班表」", ORIGIN + "/#mine"], ["找有名額的班次", ORIGIN + "/#gaps"]]), footer(r));
r = keep(await say(user(LVOL), "我的時數"));
// R40: 我的時數 lists this year's shifts only; the absent one is 2 days ago, so on 1 January it belongs to last year
const absentThisYear = new Date(NOW - 2 * DAY + 8 * 3600e3).getUTCFullYear() === new Date(NOW + 8 * 3600e3).getUTCFullYear();
check("我的時數: 未出席 (the site's word, R45), button 到網站「我的班表」看服務紀錄", (!absentThisYear || T(r).includes("未出席")) && !T(r).includes("缺席") &&
  JSON.stringify(footer(r)) === JSON.stringify([["到網站「我的班表」看服務紀錄", ORIGIN + "/#mine"]]), footer(r));
r = keep(await say(user(LVOL), "上傳照片"));
check("上傳照片: title and button 到網站「上傳照片」", head(r) === "上傳照片" && JSON.stringify(footer(r)) === JSON.stringify([["到網站「上傳照片」", ORIGIN + "/#photos"]]));
set("system/backupStatus", { autoAt: new Date(NOW - DAY), autoOk: false, autoError: "X", autoSuccessAt: new Date(NOW - 9 * DAY) });
r = keep(await say(user(LSUPER), "/待辦"));
check("/待辦 (super admin, backup failed): points to 資料報表 → 系統紀錄與備份 (where it is), with a 資料報表 button", T(r).includes("請到「資料報表 → 系統紀錄與備份」查看") &&
  !T(r).includes("系統設定 → 系統紀錄與備份") && JSON.stringify(footer(r).map((b: any) => b[0])) === JSON.stringify(["任務管理", "志工名冊", "系統設定", "資料報表"]) &&
  T(r).includes(ORIGIN + "/#reports"), footer(r));
set("system/backupStatus", { autoAt: new Date(NOW - DAY), autoOk: true, autoSuccessAt: new Date(NOW - DAY) });
check("/待辦 (super admin, backup fine): no 資料報表 button", JSON.stringify(footer(await say(user(LSUPER), "/待辦")).map((b: any) => b[0])) === JSON.stringify(["任務管理", "志工名冊", "系統設定"]));
r = keep(await say(user(LADMIN), "/查 V010"));
check("/查志工: button 到網站「志工名冊」", JSON.stringify(footer(r)) === JSON.stringify([["到網站「志工名冊」", ORIGIN + "/#roster"]]), footer(r));
set("systemIntegrations/lineMessaging", { groupId: OTHER, groupStatus: "bound" });
r = await say(group(GROUP, LSUPER), "/綁定群組");
check("binding a second group: 系統設定 → LINE 機器人 (where the panel is)", T(r).includes("請先到網站「系統設定 → LINE 機器人」解除綁定"), T(r));

// ---------- renamed tabs (網站設定 → 功能表名稱)
set("system/siteSettings", { orgName: "新店廠志工隊", theme: "harbor", tabMine: "我的排班", tabOpen: "找班次", tabPhotos: "照片上傳", tabTasks: "活動管理",
  tabRoster: "隊員名冊", tabReports: "報表中心", tabSystem: "後台設定" });
clearSiteCache();
r = keep(await say(user(LVOL), "找班次"));
check("renamed 任務清單 -> 找班次: the new name is a command, and the card, alt text and quick replies use it", head(r) === "找班次" && r.altText.startsWith("找班次：") &&
  JSON.stringify(quickWords(r)) === JSON.stringify(["我的排班", "找班次", "服務紀錄", "最新公告", "照片上傳", "功能選單"]), { head: head(r), q: quickWords(r) });
check("after renaming, the default names and 可登記班次 still work (rich menu), and /找班次", (await sayAll(user(LVOL), ["任務清單", "可登記班次", "/找班次", "我的班表", "上傳照片"]))
  .map(head).join() === "找班次,找班次,找班次,我的排班,照片上傳");
const quickTaps = await sayAll(user(LVOL), quickWords(r));
check("every quick-reply button is understood (none falls back to the menu, except 功能選單 itself)", quickTaps.map(head).join() === "我的排班,找班次,服務紀錄,最新公告,照片上傳,新店廠志工隊",
  quickTaps.map(head));
r = keep(await say(user(LVOL), "我的排班"));
check("renamed 我的班表: title and button 到網站「我的排班」", head(r) === "我的排班" && footer(r)[0][0] === "到網站「我的排班」" && r.altText.startsWith("我的排班："));
r = keep(await say(user(LVOL), "/hours"));
check("服務紀錄 (R55; /hours still works) keeps its name; its button follows 我的排班", head(r) === "服務紀錄" && footer(r)[0][0] === "到網站「我的排班」看服務紀錄");
r = keep(await say(user(LVOL), "照片上傳"));
check("renamed 上傳照片: title and button 到網站「照片上傳」", head(r) === "照片上傳" && footer(r)[0][0] === "到網站「照片上傳」");
r = keep(await say(user(LVOL), "說明"));
check("功能選單 lists the renamed tabs", r.altText === "功能選單：我的排班、找班次、服務紀錄、最新公告、照片上傳" && T(r).includes("找班次") && !T(r).includes("任務清單"));
set("system/backupStatus", { autoAt: new Date(NOW - DAY), autoOk: false, autoError: "X", autoSuccessAt: new Date(NOW - 9 * DAY) });
r = keep(await say(user(LSUPER), "/待辦"));
check("/待辦 buttons and the backup note use the renamed tabs", JSON.stringify(footer(r).map((b: any) => b[0])) === JSON.stringify(["活動管理", "隊員名冊", "後台設定", "報表中心"]) &&
  T(r).includes("請到「報表中心 → 系統紀錄與備份」查看"), footer(r));
r = keep(await say(user(LADMIN), "/查 V010"));
check("/查志工 button follows the renamed roster", footer(r)[0][0] === "到網站「隊員名冊」");
r = await say(group(GROUP, LSUPER), "/綁定群組");
check("binding a second group names the renamed 系統設定", T(r).includes("請先到網站「後台設定 → LINE 機器人」解除綁定"));
check("an outsider sending a renamed tab name still gets only the welcome card", T(await say(user(LOUT), "找班次")).includes("此帳號提供本隊成員查詢班表使用"));
check("in a group, tab names are not commands (only the group commands are)", (await say(group(GROUP, LADMIN), "找班次")) === null && (await say(group(GROUP, LADMIN), "任務清單")) === null);

// ---------- the parser and the names
const custom = mergeSettings({ tabOpen: "最新公告", tabMine: "/HOURS", tabPhotos: "Photos" });
check("a renamed tab never takes over another command (最新公告 stays 最新公告, /hours stays 我的時數)", parseCommand("最新公告", custom)?.cmd === "news" &&
  parseCommand("/hours", custom)?.cmd === "hours" && parseCommand("可登記班次", custom)?.cmd === "shifts");
check("English renamed tabs ignore upper/lower case like the English commands", parseCommand("photos", custom)?.cmd === "photo" && parseCommand("/PHOTOS", custom)?.cmd === "photo" &&
  parseCommand("Photos") === null);
check("the default tab names are always in the command words (what the rich menu should send)", COMMANDS.mine.includes(defaultTabName("mine")) &&
  COMMANDS.shifts.includes(defaultTabName("open")) && COMMANDS.photo.includes(defaultTabName("photos")) && COMMANDS.shifts.includes("可登記班次"));
check("names: defaults, renamed, blank names fall back to the default", namesOf(mergeSettings({})).open === "任務清單" && namesOf(custom).open === "最新公告" &&
  namesOf({ ...mergeSettings({}), tabOpen: "  " } as any).open === "任務清單" && quickItems(true, mergeSettings({}))[5][1] === "/待辦");
const longNames = mergeSettings({ tabMine: "八個字的我的班表", tabOpen: "八個字的任務清單", tabPhotos: "八個字的上傳照片", tabRoster: "八個字的志工名冊" });
check("8-character names: quick replies and buttons stay within LINE's 20-character labels", quickItems(true, longNames).every(([label]) => label.length <= 20) &&
  ("到網站「" + namesOf(longNames).mine + "」看服務紀錄").length <= 20);

// ---------- nothing left that says 可登記班次 to people
const lineSource = readFile(joinPath(root, "worker", "line-bot.ts"), "utf8").split("\n");
const said = lineSource.filter(l => l.includes("可登記班次") && !l.trim().startsWith("//") && !l.trim().startsWith("/**") && !l.trim().startsWith("*") && !l.includes("shifts: ["));
check("line-bot.ts: 可登記班次 only as an old command word (and in comments)", said.length === 0, said);
const panel = readFile(joinPath(root, "src", "LineBotPanel.tsx"), "utf8");
check("系統設定 → LINE 機器人 panel: commands with the site's names, rich menu with the default names", panel.includes('tabName("open")') && panel.includes('defaultTabName("open")') &&
  !panel.includes("「可登記班次」「"));
for (const x of sent) {
  const size = Buffer.byteLength(JSON.stringify(x.contents));
  if (!(noEmptyText(x) && x.altText && x.altText.length <= 400 && size < 30000 && labelsOk(x))) check("card limits " + x.altText, false, size);
}
check("every card: no empty text, alt text ≤ 400, under 30 KB, labels ≤ 20", sent.length >= 12, sent.length);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
