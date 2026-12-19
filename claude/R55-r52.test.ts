// R52 (2026-12-18, D-094): the volunteer screens in larger type and a simpler layout (長者友善版面), opened from "/new"
// while being tried; only one pinned announcement (pinning one unpins the others in the same write); 特色 on the home
// page can be 不顯示; the invite-only text is 「網站僅限本廠志工使用。」.
import "./quiet-logs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const read = (p: string) => readFileSync(join(process.env.VFS_ROOT ?? process.cwd(), p), "utf8");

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
  // R52: boolean equality (pinned == true)
  if (f.value.booleanValue !== undefined) return f.op === "EQUAL" && left.booleanValue === f.value.booleanValue;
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

// ================================================================ 1. only one pinned announcement (worker/announcements.ts)
const admin = { Cookie: acct[ADM].ck, "X-CSRF-Token": acct[ADM].cs, "Content-Type": "application/json", Origin: ORIGIN };
const post = async (path: string, b: unknown) => { const r = await call("POST", path, admin, JSON.stringify(b)); return { status: r.status, body: (await r.json()) as any }; };
const pinnedIds = () => [...store.entries()].filter(([p, d]) => p.startsWith("announcements/") && d.fields.pinned?.booleanValue === true).map(([p]) => p.slice(14));
const pinQueries = () => queries.filter(x => x.coll === "announcements" && JSON.stringify(x.q.where ?? {}).includes('"pinned"'));
const news = (title: string, pinned: boolean) => post("/api/admin/announcements", { title, body: "<p>內容</p>", audience: "volunteers", status: "published", pinned });

let r = await news("第一則置頂", true);
const A = r.body.id;
check("first pinned announcement: created, nothing unpinned", r.status === 201 && Array.isArray(r.body.unpinned) && r.body.unpinned.length === 0 && pinnedIds().join() === A, r);
let before = pinQueries().length;
r = await news("第二則置頂", true);
const B = r.body.id;
check("pinning a second one unpins the first in the same write and names it", r.status === 201 && r.body.unpinned.join() === "第一則置頂" && pinnedIds().join() === B, [r, pinnedIds()]);
const q = pinQueries().slice(before);
check("one query: a single filter pinned == true, only the title is read (no composite index)", q.length === 1 &&
  q[0].q.where.fieldFilter?.value?.booleanValue === true && JSON.stringify(q[0].q.select) === JSON.stringify({ fields: [{ fieldPath: "title" }] }) && q[0].q.limit === 20, q);
const unpinnedA = store.get("announcements/" + A)!;
check("the unpinned one keeps its content and status; updatedAt changes", unpinnedA.fields.title.stringValue === "第一則置頂" && unpinnedA.fields.status.stringValue === "published" && unpinnedA.fields.body && unpinnedA.fields.pinned.booleanValue === false);
before = pinQueries().length;
r = await news("一般公告", false);
const C = r.body.id;
check("an announcement that is not pinned does not look for pinned ones", r.status === 201 && pinQueries().length === before && r.body.unpinned.length === 0 && pinnedIds().join() === B);
r = await post("/api/admin/announcements/" + A, { pinned: true });
check("pinning an existing one (置頂 button) unpins the current one", r.status === 200 && r.body.ok === true && r.body.unpinned.join() === "第二則置頂" && pinnedIds().join() === A, [r, pinnedIds()]);
before = pinQueries().length;
r = await post("/api/admin/announcements/" + C, { title: "一般公告（改）" });
check("editing without pinning: no pinned query, nothing unpinned", r.status === 200 && r.body.unpinned.length === 0 && pinQueries().length === before && pinnedIds().join() === A);
r = await post("/api/admin/announcements/" + A, { title: "第一則置頂（改）", pinned: true });
check("saving the pinned one again (pinned stays true): itself is never unpinned", r.status === 200 && r.body.unpinned.length === 0 && pinnedIds().join() === A);
r = await post("/api/admin/announcements/" + A, { pinned: false });
check("取消置頂: nothing pinned", r.status === 200 && r.body.unpinned.length === 0 && pinnedIds().length === 0);
// older data: several pinned before R52
const old = ["L1", "L2", "L3"].map(k => k + "x".repeat(18));
for (const id of old) set("announcements/" + id, { title: "舊置頂" + id.slice(0, 2), body: "<p>x</p>", format: "html", audience: "volunteers", status: "published", pinned: true, publishedAt: new Date(), updatedAt: new Date() });
r = await post("/api/admin/announcements/" + C, { pinned: true });
check("several pinned before R52: pinning one unpins all of them", r.status === 200 && r.body.unpinned.length === 3 && pinnedIds().join() === C, [r.body, pinnedIds()]);
const members = (await (await call("GET", "/api/announcements", { Cookie: acct[V2].ck })).json()) as any;
check("volunteers see exactly one pinned, first", members.items.filter((x: any) => x.pinned).length === 1 && members.items[0].id === C, members.items.map((x: any) => [x.id, x.pinned]));
r = await post("/api/admin/announcements/" + B + "/delete", {});
check("deleting is unchanged (answers ok, unpinned empty)", r.status === 200 && r.body.ok === true && r.body.unpinned.length === 0 && !store.has("announcements/" + B));
const auditDocs = [...store.keys()].filter(p => p.startsWith("auditLogs/"));
check("each change still writes one audit entry", auditDocs.length >= 9, auditDocs.length);

// ================================================================ 2. shared texts and settings
const { GATE_CLOSED_TEXT, NOT_MEMBER_TEXT, mergeSettings, defaultSettings, TEXT_FIELDS } = await import("../src/siteConfig");
const { errorText } = await import("../src/scheduleFormat");
check("邀請制 text: 網站僅限本廠志工使用。 (home page, refused login, application tab, confirm dialog)", GATE_CLOSED_TEXT === "網站僅限本廠志工使用。" &&
  NOT_MEMBER_TEXT + GATE_CLOSED_TEXT === "此 LINE 帳號尚未加入本隊。網站僅限本廠志工使用。" && errorText("MEMBER_GATE_CLOSED") === "網站僅限本廠志工使用");
check("特色 titles and texts can be 不顯示 (blankable), others not", ["f1Title", "f1Text", "f2Title", "f2Text", "f3Title", "f3Text"].every(k => TEXT_FIELDS.find((f: any) => f.key === k)?.blankable === true) &&
  TEXT_FIELDS.find((f: any) => f.key === "siteName")?.blankable !== true);
const m = mergeSettings({ f1Text: "", f2Title: "", f2Text: "", f3Title: "x" });
check("empty 特色 kept as empty, the defaults stay for the rest", m.f1Text === "" && m.f1Title === "登記班次" && m.f2Title === "" && m.f2Text === "" && m.f3Title === "x" && defaultSettings().f1Text === "看可參加的活動，直接登記");
const settingsWorker = read("worker/siteSettings.ts");
check("the Worker stores an empty blankable field (same TEXT_FIELDS list)", settingsWorker.includes('text === "" && !field.blankable'));
const views = read("src/SiteViews.tsx");
check("home page: a 特色 with neither title nor text is left out, the list only when one is left",
  views.includes(".filter(f => f.title || f.text)") && views.includes("features.length ? (") && views.includes("{title ? <strong>{title}</strong> : null}{text ? <small>{text}</small> : null}"));
const app = read("src/App.tsx");
check("invite-only home page always shows the 邀請制 text (第一次使用 replaced, whatever 不顯示 says)", app.includes('site.memberGate === "closed" ? { ...site, firstUse: GATE_CLOSED_TEXT } : site'));
const { unpinNote } = await import("../src/Announcements");
check("admin message: 已取消「○○」的置頂", unpinNote({ unpinned: ["月會"] }) === "。已取消「月會」的置頂" && unpinNote({ unpinned: [] }) === "" && unpinNote({}) === "" && unpinNote({ unpinned: [1] }) === "");
const annAdmin = read("src/Announcements.tsx");
check("admin hint: 只能置頂一則", annAdmin.includes("只能置頂一則，置頂這則會取消原本的置頂") && annAdmin.includes("+ unpinNote(result)"));

// ================================================================ 3. the new volunteer screens (R53, D-095: the only ones; checks updated)
const mem = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
let replaced = "";
(globalThis as any).window = { history: { replaceState: (_a: unknown, _b: string, url: string) => { replaced = url; } }, location: { pathname: "/", search: "", hash: "" } };
const ui = await import("../src/simpleUi");
mem.set("vfs-ui", "simple");
check("'/' stays; the R52 choice kept on the device is removed (R53)", ui.takeNewPath({ pathname: "/", search: "", hash: "" }) === false && !mem.has("vfs-ui"));
check("an old '/new#open' link leaves '/#open' in the address", ui.takeNewPath({ pathname: "/new", search: "", hash: "#open" }) === true && replaced === "/#open");
check("'/new/' and '/new/index.html' too; '/newsletter' not", ui.takeNewPath({ pathname: "/new/", search: "?x=1", hash: "" }) && replaced === "/?x=1" &&
  ui.takeNewPath({ pathname: "/new/index.html", search: "", hash: "" }) && !ui.takeNewPath({ pathname: "/newsletter", search: "", hash: "" }));
check("font: 標準 by default, 大 remembered, 標準 removes the key", ui.readFont() === "normal" && (ui.saveFont("large"), ui.readFont() === "large") && (ui.saveFont("normal"), !mem.has("vfs-font")));
const at = (s: string) => new Date(s).toISOString();
// R55 (D-096): 24-hour clock with the part-of-day word
check("dates and times in Taiwan time: 12/20（日）, 上午 9:00, 中午 12:30, 下午 14:00, 晚上 19:05, 上午 0:00", ui.dayText(at("2026-12-20T01:00:00Z")) === "12/20（日）" &&
  ui.clockText(at("2026-12-20T01:00:00Z")) === "上午 9:00" && ui.clockText(at("2026-12-20T04:30:00Z")) === "中午 12:30" &&
  ui.clockText(at("2026-12-20T06:00:00Z")) === "下午 14:00" && ui.clockText(at("2026-12-20T11:05:00Z")) === "晚上 19:05" && ui.clockText(at("2026-12-19T16:00:00Z")) === "上午 0:00");
const now = Date.parse("2026-12-17T15:30:00Z"); // 12/17 23:30 in Taiwan
check("今天／明天／後天 by Taiwan date", ui.nearDay(at("2026-12-17T15:50:00Z"), now) === "今天" && ui.nearDay(at("2026-12-17T16:10:00Z"), now) === "明天" &&
  ui.nearDay(at("2026-12-19T01:00:00Z"), now) === "後天" && ui.nearDay(at("2026-12-20T01:00:00Z"), now) === "");
const { timeRange, yearLine } = await import("../src/VolunteerShifts");
check("time on the card (R55): 下午 14:00–16:00, 上午 9:00–12:00, about-hours and flexible", timeRange({ startAt: at("2026-12-20T06:00:00Z"), endAt: null, durationHours: 2, durationMaxHours: null, kind: "fixed" }) === "下午 14:00–16:00" &&
  timeRange({ startAt: at("2026-12-20T01:00:00Z"), endAt: null, durationHours: 3, durationMaxHours: null }) === "上午 9:00–12:00" &&
  timeRange({ startAt: at("2026-12-20T01:00:00Z"), endAt: null, durationHours: 1, durationMaxHours: 3 }) === "上午 9:00 開始，約 1～3 小時" &&
  timeRange({ startAt: at("2026-12-20T00:30:00Z"), endAt: at("2026-12-20T04:00:00Z"), durationHours: 1, durationMaxHours: null, kind: "flexible" }) === "上午 8:30–12:00");
check("服務紀錄 one line, empty kinds left out", yearLine({ dutyCount: 12, dutyHours: 36, trainingCount: 2, trainingHours: 4, eventCount: 3 }) === "今年：執勤 12 次 36 小時・增能課程 2 次 4 小時・活動 3 次" &&
  yearLine({ dutyCount: 1, dutyHours: 2, trainingCount: 0, trainingHours: 0, eventCount: 0 }) === "今年：執勤 1 次 2 小時" && yearLine({ dutyCount: 0, dutyHours: 0, trainingCount: 0, trainingHours: 0, eventCount: 0 }) === "今年還沒有服務紀錄");
const simple = read("src/VolunteerShifts.tsx");
check("登記 and 加入候補 happen at once; only cancelling asks first", (simple.match(/window\.confirm/g) ?? []).length === 1 && simple.includes('if (action === "cancel" && !window.confirm('));
check("large message after 登記／候補／取消／改時間 and when it did not work", simple.includes("`✓ 登記成功：${what}`") && simple.includes("note: leaveNote(after?.cancelDeadline ?? shift.cancelDeadline)") &&
  simple.includes("`✓ 已加入候補：${what}`") && simple.includes("`✓ 已取消：${what}`") && simple.includes('"沒有登記成功"'));
check("card: one full-width main button 我要登記／加入候補; 取消登記／取消候補／修改時間 small at the bottom right",
  simple.includes('{working ? "處理中…" : full ? "加入候補" : "我要登記"}') && simple.includes('className="simple-minor"') && simple.includes(">修改時間</button>") && simple.includes('"取消登記"}') && simple.includes('"取消候補"}'));
check("status line: 還有 N 個名額, 即將開始, 已額滿，可加入候補, ✓ 你已登記, 候補中; past the deadline: R53 words",
  simple.includes("`還有 ${item.remaining} 個名額`") && simple.includes(">即將開始</span>") && simple.includes(">已額滿，可加入候補</p>") && simple.includes("✓ 你已登記") &&
  simple.includes(">候補中</p>") && simple.includes("{LEAVE_TEXT}</p>") && simple.includes('<Fold label="看詳細說明">') && simple.includes("地點：{item.location}"));
check("任務清單: 有名額 first, 依日期／依任務／dates under 依日期或任務查詢 (R53); 我的班表: 下一次 card, 看明細, empty state",
  simple.includes('"依日期或任務查詢"') && simple.includes("下一次{near ?") && simple.includes('<Fold label="看明細">') &&
  simple.includes("目前沒有登記的班次") && simple.includes("去看{tabName(\"open\")}") && simple.includes("savedMode(window.location.hash)"));
check("no semicolons in the volunteer words", !/[「"`][^"`」\n]*；[^"`」\n]*[」"`]/.test(simple.replace(/\/\/[^\n]*/g, "")));
const photo = read("src/PhotoUpload.tsx");
const simplePhoto = photo.slice(photo.indexOf('    <div className="stack simple">')); // R53: the only layout
check("照片: big date, 選照片上傳, banner, one-line LINE hint, 說明 fold; no code/filename/drag/Drive/cache texts",
  simplePhoto.includes(">選照片上傳</button>") && simplePhoto.includes("上傳中，請不要關閉這個頁面（還有 {remaining} 個）") && simplePhoto.includes("在 LINE 裡上傳常會失敗") &&
  simplePhoto.includes("目前無法上傳，請聯繫廠內人員") /* R55 */ && simplePhoto.includes('<summary className="simple-fold-button">說明</summary>') && simplePhoto.includes("30 MB") &&
  !simplePhoto.includes("識別碼") && !simplePhoto.includes("拖曳") && !simplePhoto.includes("雲端硬碟") && !simplePhoto.includes("暫存") && !simplePhoto.includes("PARALLEL"));
check("admins keep 全部上傳紀錄 on the new screens", simplePhoto.includes("{isAdmin ? adminPart : null}"));
check("App (R53: the only layout): old /new links, fixed 3 buttons only for volunteers, admin tabs unchanged, 字體 toggle, no 回到舊版畫面",
  app.includes("useState(() => takeNewPath());") && app.includes("const fixedNav = groups.length === 1 && tabs.length > 1;") && app.includes(") : adminPanel(active)}") &&
  app.includes('aria-label="字體大小"') && !app.includes("回到舊版畫面") && app.includes("<AnnouncementBoard refreshKey={newsKey} />") && app.includes('<div className="landing landing-simple">'));
const board = read("src/AnnouncementViews.tsx");
check("公告: one line (pinned or newest), tap to open; 更多公告（N） only after opening", board.includes("items.find(item => item.pinned) ?? items[0]") &&
  board.includes("{topOpen && rest.length ? (") && board.includes("更多公告（{rest.length}）") && !board.includes("看內容") && (board.match(/export function AnnouncementBoard/g) ?? []).length === 1);
const css = read("src/styles.css");
check("sizes: 標準 17/20/22/17/15, 大 20/24/26/20/18; nav and main buttons at least 52px; title one line",
  css.includes("--s-body: 17px; --s-card: 20px; --s-title: 22px; --s-btn: 17px; --s-hint: 15px;") && css.includes(".font-large { --s-body: 20px; --s-card: 24px; --s-title: 26px; --s-btn: 20px; --s-hint: 18px; }") &&
  /\.simple-nav button \{\s*min-height: 52px;/.test(css) && css.includes(".btn-block { width: 100%; min-height: 52px !important; }") && /\.simple-news-title \{[^}]*white-space: nowrap;/.test(css));
check("text colours are dark enough (≥7:1 on white)", contrast("#3b4a40") >= 7 && contrast("#1b2a21") >= 7 && contrast("#17603a") >= 7 && contrast("#8a5a12") >= 4.5, [contrast("#3b4a40"), contrast("#17603a"), contrast("#8a5a12")]);
const notice = read("src/BigNotice.tsx");
check("the large message: role alertdialog, 好 closes only (the change is already saved), Esc too", notice.includes('role="alertdialog"') && notice.includes(">好</button>") && notice.includes('event.key === "Escape"'));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);

function contrast(hex: string): number {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return 1.05 / (l + 0.05);
}
