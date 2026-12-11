// R23 (2026-12-05): performance — Workers KV for access tokens and public data (with fallback when KV fails),
// parallel reads, the changed shift returned after volunteer actions, shift previews in the task list, permissions
// still checked on every request, and the page's in-memory data cache (cleared for the next person).
import "./quiet-logs";
import { requestLogs } from "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearSiteCache } from "../worker/siteSettings";
import { clearNewsMemory } from "../worker/announcements";
import { clearAccessTokenMemory } from "../worker/google-auth";
import { clearDriveTokenMemory, encrypt, getDriveAccessToken } from "../worker/drive";
import { getFirestoreContext } from "../worker/gcp";
import { defaultSettings } from "../src/siteConfig";
import { clearData, fetchData, peekData, prefetchData, putData, updateData } from "../src/dataCache";
import { withUpdatedShift } from "../src/VolunteerShifts";

const root = process.env.VFS_ROOT ?? process.cwd();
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




// ---------- Workers KV mock, request counters ----------
const kv = new Map<string, { value: string; ttl?: number }>();
const kvFail = { get: false, put: false };
let kvReads = 0, kvWrites = 0;
env.VFS_CACHE = {
  get: async (key: string) => { kvReads++; if (kvFail.get) throw new Error("KV read limit"); return kv.get(key)?.value ?? null; },
  put: async (key: string, value: string, options?: { expirationTtl?: number }) => { kvWrites++; if (kvFail.put) throw new Error("KV write limit"); kv.set(key, { value, ttl: options?.expirationTtl }); },
};
let fsExchanges = 0, driveRefreshCalls = 0, settingsReads = 0, newsQueries = 0, active = 0, maxActive = 0;
const bodies: string[] = [];
const baseFetch = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if (url.startsWith("/api/")) return pageFetch(url);
  if (url === "https://oauth2.googleapis.com/token") { if (String(init.body).includes("refresh_token")) driveRefreshCalls++; else fsExchanges++; }
  if (url.endsWith("/system/siteSettings")) settingsReads++;
  if (url.endsWith(":runQuery") && String(init.body).includes('"announcements"')) newsQueries++;
  active++; maxActive = Math.max(maxActive, active);
  try { return await baseFetch(input, init); } finally { active--; }
};
let pageFetch: (url: string) => Promise<Response> = async () => new Response("{}", { status: 404 });
const callJ = async (p: Promise<Response>) => { const r = await p; const text = await r.text(); bodies.push(text); return { status: r.status, body: JSON.parse(text) as any }; };
const ttlOf = (key: string) => kv.get(key)?.ttl;
const kvJson = (key: string) => (kv.has(key) ? JSON.parse(kv.get(key)!.value) : null);

// ================================================================ access token: memory -> KV -> Google
clearAccessTokenMemory(); kv.clear(); fsExchanges = 0;
await callJ(get(V2, "/api/me"));
const tokenKey = [...kv.keys()].find(k => k.startsWith("gtoken:v1:"));
check("token: fetched from Google once and kept in KV with an early expiry", fsExchanges === 1 && !!tokenKey && (ttlOf(tokenKey!) ?? 0) >= 60 && (ttlOf(tokenKey!) ?? 9999) <= 3599 - 600 + 1, { fsExchanges, keys: [...kv.keys()], ttl: tokenKey && ttlOf(tokenKey) });
check("token: KV key does not contain the token, value holds it with its expiry", !tokenKey!.includes("fs-tok") && kvJson(tokenKey!).token === "fs-tok" && typeof kvJson(tokenKey!).expiresAt === "number");
clearAccessTokenMemory();
await callJ(get(V2, "/api/me"));
check("token: another Worker instance (empty memory) uses KV, no new Google request", fsExchanges === 1, fsExchanges);
kv.set(tokenKey!, { value: JSON.stringify({ token: "old-tok", expiresAt: Math.floor(Date.now() / 1000) + 200 }) });
clearAccessTokenMemory();
await callJ(get(V2, "/api/me"));
check("token: a KV token with less than 5 minutes left is not used", fsExchanges === 2 && kvJson(tokenKey!).token === "fs-tok");
clearAccessTokenMemory(); kvFail.get = true; kvFail.put = true;
const meDown = await callJ(get(V2, "/api/me"));
check("token: KV failing -> Google directly, the request still works", meDown.status === 200 && meDown.body.authenticated === true && fsExchanges === 3);
kvFail.get = false; kvFail.put = false;
const noKvEnv = { ...env, VFS_CACHE: undefined };
clearAccessTokenMemory();
const ctxNoKv = await getFirestoreContext(noKvEnv);
check("token: works without the KV binding", ctxNoKv.token === "fs-tok" && fsExchanges === 4);

// ================================================================ Drive token: memory -> KV -> Google
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), connectedEmail: "owner@example.org", folderId: "f1", folderName: "x" });
clearDriveTokenMemory(); kv.delete("drive-token:v1"); driveRefreshCalls = 0;
const fsCtx = await getFirestoreContext(env);
const d1 = await getDriveAccessToken(env, fsCtx);
check("drive token: refreshed once, kept in KV with an early expiry", d1 === "drive-tok" && driveRefreshCalls === 1 && kvJson("drive-token:v1")?.token === "drive-tok" && (ttlOf("drive-token:v1") ?? 0) >= 60 && (ttlOf("drive-token:v1") ?? 9999) <= 3000);
clearDriveTokenMemory();
check("drive token: another instance uses KV", (await getDriveAccessToken(env, fsCtx)) === "drive-tok" && driveRefreshCalls === 1);
clearDriveTokenMemory(); kv.set("drive-token:v1", { value: JSON.stringify({ token: "drive-old", expiresAtMs: Date.now() + 60_000 }) });
check("drive token: almost expired in KV -> refreshed", (await getDriveAccessToken(env, fsCtx)) === "drive-tok" && driveRefreshCalls === 2);
clearDriveTokenMemory(); kvFail.get = true; kvFail.put = true;
check("drive token: KV failing -> Google directly", (await getDriveAccessToken(env, fsCtx)) === "drive-tok" && driveRefreshCalls === 3);
kvFail.get = false; kvFail.put = false;

// ================================================================ public site settings: memory -> KV -> Firestore
clearSiteCache(); kv.delete("public:site:v1"); settingsReads = 0;
let site = await callJ(call("GET", "/api/public/site"));
check("site: KV miss -> Firestore, then KV filled for an hour", site.status === 200 && settingsReads === 1 && ttlOf("public:site:v1") === 3600 && kvJson("public:site:v1")?.siteName === "志工服務平台");
clearSiteCache();
site = await callJ(call("GET", "/api/public/site"));
check("site: another instance reads KV, not Firestore", settingsReads === 1 && site.body.settings.siteName === "志工服務平台");
const saved = await callJ(post(SUPER, "/api/admin/site-settings", { values: { siteName: "新店志工隊" }, theme: "harbor" }));
check("site: saving writes the new settings to KV with no expiry", saved.status === 200 && kvJson("public:site:v1")?.siteName === "新店志工隊" && kvJson("public:site:v1")?.theme === "harbor" && ttlOf("public:site:v1") === undefined);
clearSiteCache(); settingsReads = 0;
check("site: other instances get the saved settings from KV", (await callJ(call("GET", "/api/public/site"))).body.settings.siteName === "新店志工隊" && settingsReads === 0);
kv.set("public:site:v1", { value: JSON.stringify({ ...defaultSettings(), siteName: "<script>" + "長".repeat(40), theme: "neon", extra: "x" }) });
clearSiteCache();
const odd = (await callJ(call("GET", "/api/public/site"))).body.settings;
check("site: a bad value in KV falls back to the default, unknown keys dropped", odd.siteName === "志工服務平台" && odd.theme === "forest" && !("extra" in odd));
clearSiteCache(); kvFail.get = true; kvFail.put = true; settingsReads = 0;
site = await callJ(call("GET", "/api/public/site"));
check("site: KV failing -> Firestore, still 200", site.status === 200 && site.body.settings.siteName === "新店志工隊" && settingsReads === 1);
const savedDown = await callJ(post(SUPER, "/api/admin/site-settings", { values: { siteName: "KV 壞掉也能存" } }));
check("site: saving still works when KV fails", savedDown.status === 200 && store.get("system/siteSettings")?.fields.siteName?.stringValue === "KV 壞掉也能存");
kvFail.get = false; kvFail.put = false;
clearSiteCache(); settingsReads = 0;
check("site: fresh=1 skips memory and KV", (await callJ(call("GET", "/api/public/site?fresh=1"))).body.settings.siteName === "KV 壞掉也能存" && settingsReads === 1);
await callJ(post(SUPER, "/api/admin/site-settings", { values: {} }));

// ================================================================ public announcements: memory -> KV -> Firestore
clearNewsMemory(); kv.delete("public:news:v1"); newsQueries = 0;
let news = await callJ(call("GET", "/api/public/announcements"));
check("news: KV miss -> Firestore, KV filled for an hour", news.status === 200 && newsQueries === 1 && ttlOf("public:news:v1") === 3600 && Array.isArray(kvJson("public:news:v1")?.items));
clearNewsMemory();
await callJ(call("GET", "/api/public/announcements"));
check("news: another instance reads KV", newsQueries === 1);
const created = await callJ(post(ADM, "/api/admin/announcements", { title: "對外招募", body: "<p>歡迎</p>", status: "published", audience: "public" }));
check("news: an admin change writes the new public list to KV (no expiry)", created.status === 201 && kvJson("public:news:v1")?.items.some((i: any) => i.id === created.body.id) && ttlOf("public:news:v1") === undefined);
clearNewsMemory();
news = await callJ(call("GET", "/api/public/announcements"));
check("news: other instances see it", news.body.items.some((i: any) => i.id === created.body.id));
const inner = await callJ(post(ADM, "/api/admin/announcements", { title: "志工限定", body: "<p>內部</p>", status: "published" }));
check("news: volunteer-only announcements never go into the public list", !kvJson("public:news:v1").items.some((i: any) => i.id === inner.body.id) && !JSON.stringify(kv.get("public:news:v1")).includes("內部"));
await callJ(post(ADM, "/api/admin/announcements/" + created.body.id, { status: "draft" }));
clearNewsMemory();
check("news: unpublishing removes it from the public list", !(await callJ(call("GET", "/api/public/announcements"))).body.items.some((i: any) => i.id === created.body.id));
clearNewsMemory(); kvFail.get = true; kvFail.put = true;
news = await callJ(call("GET", "/api/public/announcements"));
check("news: KV failing -> Firestore, still 200", news.status === 200 && Array.isArray(news.body.items));
check("news: changes still saved when KV fails", (await callJ(post(ADM, "/api/admin/announcements", { title: "t", body: "<p>b</p>" }))).status === 201);
kvFail.get = false; kvFail.put = false;
const volunteerNews = await callJ(get(V2, "/api/announcements"));
check("news: the volunteer list is read from Firestore (includes volunteer-only)", volunteerNews.body.items.some((i: any) => i.id === inner.body.id));

// ================================================================ scheduling: previews, parallel reads, changed shift in the answer
const iso = (h: number) => new Date(Date.now() + h * 3600_000).toISOString().replace(/:\d\d\.\d{3}Z$/, ":00.000Z");
const hourAt = (h: number) => { const d = new Date(Date.now() + h * 3600_000); d.setUTCMinutes(0, 0, 0); return d.toISOString(); };
const T1 = (await callJ(post(ADM, "/api/admin/tasks", { title: "淨灘", status: "published" }))).body.id;
for (const h of [72, 96, 120]) await callJ(post(ADM, `/api/admin/tasks/${T1}/shifts`, { startAt: hourAt(h), durationHours: 2, capacity: 2 }));
const T2 = (await callJ(post(ADM, "/api/admin/tasks", { title: "堆肥", status: "published" }))).body.id;
for (let k = 0; k < 8; k++) await callJ(post(ADM, `/api/admin/tasks/${T2}/shifts`, { startAt: hourAt(48 + 24 * k), durationHours: 1, capacity: 1 }));
const firstT2 = (await callJ(get(ADM, `/api/admin/tasks/${T2}/shifts`))).body.items[0];
await callJ(post(ADM, `/api/admin/shifts/${firstT2.id}`, { status: "cancelled" }));
maxActive = 0;
const tl = await callJ(get(ADM, "/api/admin/tasks"));
const t1 = tl.body.items.find((t: any) => t.id === T1), t2 = tl.body.items.find((t: any) => t.id === T2);
const fullT1 = (await callJ(get(ADM, `/api/admin/tasks/${T1}/shifts`))).body.items;
check("task list: shifts and registrations read at the same time", maxActive >= 2, maxActive);
check("task list: a small task carries all its shifts (complete), same as the shift list", t1.shiftPreview?.complete === true &&
  JSON.stringify(t1.shiftPreview.items.map((s: any) => s.id)) === JSON.stringify(fullT1.map((s: any) => s.id)) &&
  JSON.stringify(t1.shiftPreview.items[0]) === JSON.stringify(fullT1[0]), t1.shiftPreview);
check("task list: a bigger task carries its first 6 shifts, cancelled left out, not complete", t2.shiftPreview?.complete === false && t2.shiftPreview.items.length === 6 &&
  !t2.shiftPreview.items.some((s: any) => s.id === firstT2.id) && t2.shiftPreview.items.every((s: any, i: number, a: any[]) => i === 0 || Date.parse(a[i - 1].startAt) <= Date.parse(s.startAt)));
await callJ(post(ADM, `/api/admin/tasks/${T1}`, { status: "closed" }));
check("task list: archived task has no preview (R36: listed with ?archived=1)", (await callJ(get(ADM, "/api/admin/tasks?archived=1"))).body.items.find((t: any) => t.id === T1).shiftPreview === null);
await callJ(post(ADM, `/api/admin/tasks/${T1}`, { status: "published" }));

const shiftsOf = async (s: string) => (await callJ(get(s, "/api/shifts"))).body.items;
const target = fullT1[0];
let reg = await callJ(post(V2, `/api/shifts/${target.id}/register`, {}));
let listed = (await shiftsOf(V2)).find((s: any) => s.id === target.id);
check("register: the answer carries the shift as the list now shows it", reg.status === 201 && reg.body.status === "active" && reg.body.shift?.myStatus === "active" &&
  reg.body.shift.registeredCount === 1 && JSON.stringify(reg.body.shift) === JSON.stringify(listed), { a: reg.body.shift, b: listed });
const can = await callJ(post(V2, `/api/shifts/${target.id}/cancel`, {}));
listed = (await shiftsOf(V2)).find((s: any) => s.id === target.id);
check("cancel: the answer carries the shift (no longer mine, count back)", can.status === 200 && can.body.shift?.myStatus === null && can.body.shift.registeredCount === 0 && JSON.stringify(can.body.shift) === JSON.stringify(listed));
const refused = await callJ(post(V2, `/api/shifts/${target.id}/cancel`, {}));
check("a refused action has no shift in the answer", refused.status === 409 && refused.body.shift === undefined);
// flexible task: the answer has the task total; the page updates the other slots too
const FT = (await callJ(post(ADM, "/api/admin/tasks", { title: "彈性", status: "published", kind: "flexible", totalCapacity: 3, minHours: 1, maxHours: 2 }))).body.id;
const slotA = (await callJ(post(ADM, `/api/admin/tasks/${FT}/shifts`, { startAt: hourAt(60), endAt: hourAt(64), capacity: null }))).body.id;
await callJ(post(ADM, `/api/admin/tasks/${FT}/shifts`, { startAt: hourAt(84), endAt: hourAt(88), capacity: 1 }));
reg = await callJ(post(V2, `/api/shifts/${slotA}/register`, { startAt: hourAt(61) }));
listed = (await shiftsOf(V2)).find((s: any) => s.id === slotA);
check("flexible register: answer has my start time and the task total", reg.status === 201 && reg.body.shift?.myStartAt === hourAt(61) && reg.body.shift.taskRemaining === 2 && JSON.stringify(reg.body.shift) === JSON.stringify(listed), reg.body);
const moved = await callJ(post(V2, `/api/shifts/${slotA}/start`, { startAt: hourAt(62) }));
check("change start: answer has the new start time", moved.status === 200 && moved.body.shift?.myStartAt === hourAt(62));
const before = { items: await shiftsOf(V1) };
const updatedList = withUpdatedShift(before, reg.body.shift);
const otherSlot = updatedList.items.find((s: any) => s.taskId === FT && s.id !== slotA);
check("page: the changed shift replaces its row; other slots of the task get the new total", updatedList.items.find((s: any) => s.id === slotA)?.myStatus === "active" &&
  otherSlot?.taskRemaining === 2 && otherSlot?.remaining === 1 && updatedList.items.length === before.items.length);

// ================================================================ permissions still checked on every request
await callJ(post(SUPER, "/api/admin/accounts/" + ADM + "/revoke-admin", {}));
check("admin removed -> the next admin request is refused (no permission cache)", (await call("GET", "/api/admin/tasks", { Cookie: acct[ADM].ck })).status === 403);
await callJ(post(SUPER, "/api/admin/volunteer-roster/" + V2 + "/revoke", {}));
check("volunteer revoked -> shifts refused at once", (await call("GET", "/api/shifts", { Cookie: acct[V2].ck })).status === 403);
const out = await call("POST", "/api/auth/logout", H(V1), "{}");
check("logged out -> 401 at once", out.status === 200 && (await call("GET", "/api/shifts", { Cookie: acct[V1].ck })).status === 401);

// ================================================================ nothing secret in answers or log lines
const secretHits = [...bodies, ...requestLogs].filter(text => /fs-tok|drive-tok|refresh-1|old-tok/.test(text));
check("tokens never appear in answers or request logs", secretHits.length === 0, secretHits.slice(0, 2));
check("KV holds only tokens and public data (no names, no LINE sub)", [...kv.entries()].every(([key, item]) =>
  // R46 (D-088): also the announcements signed-in volunteers see (no LINE sub, no roster names)
  /^(gtoken:v1:[0-9a-f]{16}|drive-token:v1|public:site:v1|public:news:v1|members:news:v1)$/.test(key) && !/U[0-9a-z]{32}/.test(item.value) && !item.value.includes("王小華")), [...kv.keys()]);

// ================================================================ page data cache (src/dataCache.ts)
let pageCalls = 0; let release: (() => void) | null = null;
pageFetch = async (url: string) => {
  pageCalls++;
  if (url === "/api/slow") await new Promise<void>(resolve => { release = resolve; });
  return new Response(JSON.stringify({ items: [url, pageCalls] }), { status: 200 });
};
clearData();
await Promise.all([fetchData("/api/a"), fetchData("/api/a")]);
check("cache: two screens asking at once -> one request", pageCalls === 1 && (peekData<any>("/api/a")?.data.items[0] === "/api/a"));
prefetchData(["/api/a", "/api/b"]);
await fetchData("/api/b");
check("cache: prefetch skips kept data, shares the running request", pageCalls === 2);
updateData<any>("/api/a", old => ({ items: ["changed"] }));
check("cache: one entry can be changed in place", peekData<any>("/api/a")?.data.items[0] === "changed");
const slow = fetchData("/api/slow");
clearData();
release!(); await slow;
check("cache: cleared (log out / another account) -> nothing kept, a late answer is dropped", !peekData("/api/a") && !peekData("/api/b") && !peekData("/api/slow"));
putData("/api/x", { items: [] }); clearData();
check("cache: clear removes data put by hand", !peekData("/api/x"));
const app = readFileSync(join(root, "src/App.tsx"), "utf8");
check("page: cleared on log out and when the person or roles change; lists loaded ahead", app.includes("clearData(); // R23") && app.includes("lastIdentity.current !== identity) clearData()") &&
  app.includes('"/api/shifts"') && app.includes('"/api/admin/tasks"') && app.includes("visibilitychange"));
check("page: no localStorage in the data cache", !/localStorage|sessionStorage/.test(readFileSync(join(root, "src/dataCache.ts"), "utf8").replace(/\/\/.*$/gm, "")));
const wr = JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
check("wrangler: KV namespace bound as VFS_CACHE, other settings unchanged", wr.kv_namespaces?.[0]?.binding === "VFS_CACHE" && /^[0-9a-f]{32}$/.test(wr.kv_namespaces[0].id) &&
  wr.keep_vars === true && wr.observability?.logs?.invocation_logs === false);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
