// R36 (2026-12-09, D-077): 讀取優化與安全（上線前）.
// 1. The login cookie and invitation codes are signed: a made-up or pre-R36 value is turned away before any read.
// 2. The entry points that work without logging in (問題回報, checking an invitation) are limited in memory first.
// 3. 我的班表 (and LINE 我的班表) read the volunteer's sign-ups on shifts that have not ended only.
// 4. 服務紀錄 is read again after 10 minutes, not each time the page comes back.
// 5. 任務管理 loads archived tasks only for the 已關閉封存 / 全部 filters (?archived=1).
// 6. 志工名冊's 出席／時數 totals are kept in KV for 10 minutes and cleared on attendance changes.
// 7. Firestore's daily free limit used up -> 503 DB_QUOTA_EXCEEDED (page text, LINE one-to-one notice, login page).
import "./quiet-logs";
import worker from "../worker/index";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
// Workers KV stand-in (R36: delete is used too)
const kv = new Map<string, { value: string; ttl?: number }>();
let kvPuts = 0, kvDeletes = 0;
const kvStore = {
  get: async (key: string) => kv.get(key)?.value ?? null,
  put: async (key: string, value: string, options?: { expirationTtl?: number }) => { kvPuts++; kv.set(key, { value, ttl: options?.expirationTtl }); },
  delete: async (key: string) => { kvDeletes++; kv.delete(key); },
};
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
  GOOGLE_OAUTH_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "csecret", GOOGLE_OAUTH_CALLBACK_URL: ORIGIN + "/api/admin/drive/callback",
  DRIVE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"), DRIVE_OWNER_EMAIL: "owner@example.org",
  LINE_MESSAGING_ACCESS_TOKEN: "line-token", VFS_CACHE: kvStore };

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
// R36: Firestore reads as the free plan counts them (a query = its documents, at least 1; batchGet = every path asked)
let reads = 0; const readPaths: string[] = []; const queryLog: Array<{ coll: string; filters: string[]; n: number }> = [];
let quota = false; let failComposite = false; let fsDown = false; const lineReplies: any[] = [];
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
  if (url === "https://api.line.me/v2/bot/message/reply") { lineReplies.push(JSON.parse(init.body)); return res(200, {}); }
  const body = init.body ? JSON.parse(init.body) : {};
  if (url.startsWith(BASE) && quota) return err(429, "RESOURCE_EXHAUSTED");
  if (url.startsWith(BASE) && fsDown) return err(500, "INTERNAL");
  if (url === BASE + ":batchGet") {
    let tx = body.transaction;
    if (body.newTransaction) { tx = "tx" + (++txSeq); txs.set(tx, new Map()); }
    const reads = tx ? txs.get(tx) : null;
    if (tx && !reads) return err(409, "ABORTED");
    return res(200, body.documents.map((n: string, i: number) => {
      const p = n.slice(PREFIX.length); const d = store.get(p);
      countRead(1, p);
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
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1, ut: nextUT() }); }
    return res(200, {});
  }
  if (url === BASE + ":runQuery") {
    const q = body.structuredQuery; const coll = q.from[0].collectionId;
    const filters = q.where?.compositeFilter ? q.where.compositeFilter.filters.map((f: any) => f.fieldFilter) : q.where ? [q.where.fieldFilter] : [];
    if (failComposite && coll === "registrations" && q.where?.compositeFilter && filters.some((f: any) => f.op === "IN")) return err(400, "FAILED_PRECONDITION");
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    if (q.orderBy) { const k = q.orderBy[0].field.fieldPath; docs.sort((a, b) => String(val(a[1].fields[k])).localeCompare(String(val(b[1].fields[k])))); }
    docs = docs.slice(0, q.limit ?? 1e9);
    countRead(Math.max(1, docs.length));
    queryLog.push({ coll, filters: filters.map((f: any) => f.field.fieldPath + " " + f.op), n: docs.length });
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); countRead(1, rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};


let driveRefreshes = 0;
function countRead(n: number, path?: string) { reads += n; if (path) readPaths.push(path); }

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; reads = 0; readPaths.length = 0; queryLog.length = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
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







// ================================================================ R36
import { allowAnonymous, take, resetLimits, LIMITS } from "../worker/rateLimit";
import { myShiftsForLine } from "../worker/scheduling";
import { handleEvent } from "../worker/line-bot";
import { getFirestoreContext } from "../worker/gcp";
import { nextQuotaReset } from "../worker/firestore";
import { RECORDS_MAX_AGE_MS } from "../src/VolunteerShifts";
import { needsArchived } from "../src/AdminTasks";
import { errorText } from "../src/scheduleFormat";
const NOW = Date.now(), HOUR = 3600e3, DAY = 86400e3;
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const b64u = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const signed = (purpose: string, value: string, secret = env.SESSION_HASH_SECRET) =>
  value + "." + b64u(createHmac("sha256", secret).update(purpose + ":" + value).digest().subarray(0, 16));
const me = async (cookie: string) => { const r = await call("GET", "/api/me", cookie ? { Cookie: cookie } : {}); return { status: r.status, body: await r.json() as any, setCookie: cookiesOf(r), reads }; };

// ---------------------------------------------------------------- 1. signed login cookie
const value = acct[V1].ck.split("=")[1];
const [rawId] = value.split(".");
check("login cookie = 43-character ID + '.' + 22-character signature (HMAC of the ID with SESSION_HASH_SECRET)",
  /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/.test(value) && signed("session-cookie", rawId) === value, value.length);
let m = await me(acct[V1].ck);
check("signed cookie -> logged in", m.body.authenticated === true);
m = await me("__Host-vfs_session=" + rawId);
check("pre-R36 cookie (ID without signature, even a real one) -> logged out, cookie cleared, 0 reads",
  m.body.authenticated === false && m.setCookie.some(c => c.includes("Max-Age=0")) && m.reads === 0, m);
const flipped = value.slice(0, -1) + (value.endsWith("A") ? "B" : "A");
m = await me("__Host-vfs_session=" + flipped);
check("altered signature -> logged out, 0 reads", m.body.authenticated === false && m.reads === 0, m.reads);
m = await me("__Host-vfs_session=" + signed("session-cookie", rawId, "o".repeat(64)));
check("signed with another secret -> logged out, 0 reads", m.body.authenticated === false && m.reads === 0, m.reads);
m = await me("__Host-vfs_session=" + signed("invite", rawId));
check("a signature made for another purpose (invite) is not a login cookie, 0 reads", m.body.authenticated === false && m.reads === 0, m.reads);
const strangerId = b64u(randomBytes(32));
m = await me("__Host-vfs_session=" + signed("session-cookie", strangerId));
check("correctly signed but unknown session -> logged out after exactly 1 read (the session document)", m.body.authenticated === false && m.reads === 1, m.reads);
let r = await call("GET", "/api/admin/tasks", { Cookie: "__Host-vfs_session=" + "Z".repeat(43) + "." + "Z".repeat(22) });
check("made-up cookie on an admin page -> 401, 0 reads", r.status === 401 && reads === 0, { status: r.status, reads });
r = await call("GET", "/api/shifts", { Cookie: "__Host-vfs_session=" + "Z".repeat(43) });
check("made-up pre-R36 style cookie on 我的班表 -> 401, 0 reads", r.status === 401 && reads === 0, { status: r.status, reads });
check("the raw session ID is still not stored anywhere", ![...store.keys()].some(k => k.includes(rawId)) && !JSON.stringify([...store.values()]).includes(rawId));
check("CSRF token still bound to the session", (await call("POST", "/api/auth/logout", { Cookie: acct[NON].ck, Origin: ORIGIN, "X-CSRF-Token": acct[V2].cs })).status === 403);

// ---------------------------------------------------------------- 2. signed invitation codes
const inv = await J(post(ADM, "/api/admin/invites", { role: "volunteer", note: "R36" }));
const TOKEN = inv.body.token as string;
const [tokenRandom] = TOKEN.split(".");
check("new invitation code = 32 random characters + '.' + signature", inv.status === 201 && /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22}$/.test(TOKEN) && signed("invite", tokenRandom) === TOKEN, TOKEN);
const checkInvite = async (token: string, ip = "203.0.113.10") => {
  const res2 = await call("POST", "/api/invites/check", { Origin: ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": ip }, JSON.stringify({ token }));
  return { status: res2.status, body: await res2.json() as any, reads };
};
let c = await checkInvite(TOKEN);
check("check: a real code -> valid after 1 read", c.body.status === "valid" && c.reads === 1, c);
c = await checkInvite(b64u(randomBytes(32)));
check("check: a pre-R36 style code (43 characters) -> invalid, 0 reads", c.body.status === "invalid" && c.reads === 0, c);
c = await checkInvite(tokenRandom + "." + "A".repeat(22));
check("check: right form, wrong signature -> invalid, 0 reads", c.body.status === "invalid" && c.reads === 0, c);
c = await checkInvite(signed("invite", b64u(randomBytes(24))));
check("check: correctly signed code that was never issued -> invalid after 1 read", c.body.status === "invalid" && c.reads === 1, c);
c = await checkInvite(signed("session-cookie", b64u(randomBytes(24))));
check("check: a code signed for another purpose -> invalid, 0 reads", c.body.status === "invalid" && c.reads === 0, c);
// logging in through a forged invitation link: the code is in the right form, so it is carried through LINE login,
// but its document is never read and the page is told the link was invalid
async function loginWith(s: string, name: string, invite: string) {
  const start = await call("GET", "/api/auth/line/start?invite=" + encodeURIComponent(invite)); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return { location: cb.headers.get("Location"), paths: [...readPaths] };
}
const NEW1 = "U" + "e".repeat(32);
const forged = await loginWith(NEW1, "新人", tokenRandom + "." + b64u(randomBytes(16)));
check("login with a forged code: told 'invalid', the invites collection is not read", forged.location === "/?joined=invalid" && !forged.paths.some(p => p.startsWith("invites/")), forged);
const NEW2 = "U" + "f".repeat(32);
const real = await loginWith(NEW2, "受邀者", TOKEN);
check("login with the real code still works (bound to the new volunteer)", real.location === "/?joined=volunteer" && real.paths.some(p => p.startsWith("invites/")), real.location);
// memory limit for checks: 30 per address per 10 minutes (per copy of the Worker), then 429 without reading
const codes: number[] = [];
for (let k = 0; k < LIMITS.inviteSource.limit + 1; k++) codes.push((await checkInvite("x", "198.51.100.20")).status);
c = await checkInvite(TOKEN, "198.51.100.20");
check("check: the 31st from one address -> 429 TOO_MANY_REQUESTS without reading", codes.slice(0, 30).every(s => s === 200) && codes[30] === 429 && c.status === 429 && c.body.error === "TOO_MANY_REQUESTS" && c.reads === 0, { codes, c });
check("check: another address is not affected (the code is bound now: used above)", (await checkInvite(TOKEN, "198.51.100.21")).body.status === "bound");

// ---------------------------------------------------------------- 3. 問題回報: memory limit before the counters are read
const report = (ip: string, k: number) => call("POST", "/api/issue-reports", { Origin: ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": ip },
  JSON.stringify({ category: "other", message: "第 " + k + " 次測試回報" }));
const issueCodes: number[] = []; const issueReads: number[] = [];
for (let k = 0; k < 12; k++) { issueCodes.push((await report("192.0.2.77", k)).status); issueReads.push(reads); }
check("問題回報: 5 stored, 6th-10th refused by the Firestore counters, 11th on refused in memory with 0 reads",
  JSON.stringify(issueCodes) === JSON.stringify([201, 201, 201, 201, 201, 429, 429, 429, 429, 429, 429, 429]) &&
  issueReads.slice(5, 10).every(n => n >= 2) && issueReads.slice(10).every(n => n === 0), { issueCodes, issueReads });
check("問題回報: another address is not affected", (await report("192.0.2.78", 0)).status === 201);
check("rate limits keep no address anywhere (Firestore, KV)", ![...store.keys(), ...kv.keys()].some(k => k.includes("192.0.2.77") || k.includes("198.51.100.20")) &&
  ![...store.values()].some(d => JSON.stringify(d.fields).includes("192.0.2.77")) && ![...kv.values()].some(v => v.value.includes("192.0.2.77")));
// the rule itself
resetLimits();
const t0 = 1_000_000;
let allowed = 0;
for (let k = 0; k < 12; k++) if (take("unit", { limit: 10, windowMs: 1000 }, t0 + k)) allowed++;
check("take(): 10 per window, then refused; a new window starts over", allowed === 10 && take("unit", { limit: 10, windowMs: 1000 }, t0 + 1000), allowed);
const fake = (ip: string) => new Request(ORIGIN + "/api/issue-reports", { headers: { "CF-Connecting-IP": ip } });
let ok = 0;
for (let k = 0; k < LIMITS.issueAll.limit + 5; k++) if (allowAnonymous(fake("10.0.0." + k), "issue", t0)) ok++;
check("all addresses together: at most 60 reports per 10 minutes per copy of the Worker", ok === LIMITS.issueAll.limit, ok);
check("the invitation and report counts are separate", allowAnonymous(fake("10.0.0.1"), "invite", t0));
resetLimits();
check("wrangler.jsonc: no Rate Limiting binding (free-plan support not documented)", !/"ratelimits"|unsafe/.test(read("wrangler.jsonc")));

// ---------------------------------------------------------------- 3. 我的班表: only the sign-ups on shifts that have not ended
const tid = (k: string) => (k + "t".repeat(20)).slice(0, 20);
const sid = (k: string) => (k + "s".repeat(20)).slice(0, 20);
set("tasks/" + tid("PAST"), { title: "舊任務", status: "closed", kind: "fixed", createdAt: new Date(NOW - 400 * DAY) });
set("tasks/" + tid("NEXT"), { title: "淨灘", status: "published", kind: "fixed", location: "海邊", createdAt: new Date(NOW - DAY) });
for (let k = 0; k < 50; k++) {
  const s = sid("P" + String(k).padStart(2, "0"));
  set("shifts/" + s, { taskId: tid("PAST"), status: "open", startAt: new Date(NOW - (k + 2) * DAY), endAt: new Date(NOW - (k + 2) * DAY + 2 * HOUR), capacity: 5, registeredCount: 1, waitlistCount: 0, durationHours: 2 });
  set("registrations/" + s + "__" + V1, { taskId: tid("PAST"), shiftId: s, volunteerSub: V1, status: "active", attendance: "present", serviceHours: 2, realName: "x" });
}
for (let k = 0; k < 40; k++) {
  const s = sid("F" + String(k).padStart(2, "0"));
  set("shifts/" + s, { taskId: tid("NEXT"), status: "open", startAt: new Date(NOW + (k + 1) * DAY), endAt: new Date(NOW + (k + 1) * DAY + 3 * HOUR), capacity: 5, registeredCount: k < 2 ? 1 : 0, waitlistCount: 0, durationHours: 3 });
}
set("registrations/" + sid("F00") + "__" + V1, { taskId: tid("NEXT"), shiftId: sid("F00"), volunteerSub: V1, status: "active", realName: "x" });
set("registrations/" + sid("F35") + "__" + V1, { taskId: tid("NEXT"), shiftId: sid("F35"), volunteerSub: V1, status: "waitlisted", realName: "x" });
set("registrations/" + sid("F01") + "__" + V2, { taskId: tid("NEXT"), shiftId: sid("F01"), volunteerSub: V2, status: "active", realName: "y" });
let sh = await J(get(V1, "/api/shifts"));
const regQueries = queryLog.filter(q => q.coll === "registrations");
const mineOf = (items: any[]) => items.filter((i: any) => i.myStatus).map((i: any) => i.id + ":" + i.myStatus).sort();
check("我的班表: my two sign-ups (active and waiting) are shown, nobody else's", sh.status === 200 &&
  JSON.stringify(mineOf(sh.body.items)) === JSON.stringify([sid("F00") + ":active", sid("F35") + ":waitlisted"].sort()), mineOf(sh.body.items));
check("我的班表: sign-ups read with volunteerSub == me AND shiftId IN (40 shifts -> 2 queries of at most 30)",
  regQueries.length === 2 && regQueries.every(q => JSON.stringify(q.filters) === JSON.stringify(["volunteerSub EQUAL", "shiftId IN"])), regQueries);
check("我的班表: the 50 past sign-ups are not read (2 registrations read instead of 52)", regQueries.reduce((n, q) => n + q.n, 0) === 2, regQueries);
failComposite = true;
sh = await J(get(V1, "/api/shifts"));
await sleep(50); // the second IN query may still be on its way when the first one's refusal switched to the old query
failComposite = false;
check("我的班表: if Firestore asks for an index, the old query is used and the result is the same", sh.status === 200 &&
  JSON.stringify(mineOf(sh.body.items)) === JSON.stringify([sid("F00") + ":active", sid("F35") + ":waitlisted"].sort()), mineOf(sh.body.items));
const ctx = await getFirestoreContext(env);
reads = 0; readPaths.length = 0; queryLog.length = 0;
const lineMine = await myShiftsForLine(ctx, V1);
check("LINE 我的班表: the same two shifts, earliest first", lineMine.length === 2 && lineMine[0].taskTitle === "淨灘" && lineMine[0].status === "active" && lineMine[1].status === "waitlisted" && lineMine[0].location === "海邊", lineMine);
check("LINE 我的班表: past shifts and past sign-ups are not read", !readPaths.some(p => p.startsWith("shifts/" + sid("P"))) &&
  queryLog.filter(q => q.coll === "registrations").reduce((n, q) => n + q.n, 0) === 2 && reads < 52, { reads, q: queryLog });
check("LINE 我的班表: nobody signed up -> empty", (await myShiftsForLine(ctx, NON)).length === 0);

// ---------------------------------------------------------------- 4. 服務紀錄: 10 minutes
check("服務紀錄 is kept 10 minutes in the page (also when the page comes back into view)", RECORDS_MAX_AGE_MS === 600_000 &&
  read("src/VolunteerShifts.tsx").includes('useData<Records>(view === "mine" ? "/api/shifts/records" : null, RECORDS_MAX_AGE_MS)'));

// ---------------------------------------------------------------- 5. 任務管理: archived tasks only on request
let tl = await J(get(ADM, "/api/admin/tasks"));
const taskQueries = queryLog.filter(q => q.coll === "tasks");
check("task list: archived tasks are not read by default", tl.status === 200 && !tl.body.items.some((t: any) => t.status === "closed") &&
  taskQueries.length === 1 && taskQueries[0].filters[0] === "status IN" && Array.isArray(tl.body.attention?.pending), taskQueries);
let al = await J(get(ADM, "/api/admin/tasks?archived=1"));
check("task list ?archived=1: archived tasks only, with their stored or computed period, no 待處理", al.status === 200 && al.body.items.length > 0 &&
  al.body.items.every((t: any) => t.status === "closed") && al.body.items.some((t: any) => t.id === tid("PAST") && t.shiftCount === 50) && al.body.attention === undefined, al.body.items.length);
check("?archived=1 is for admins only", (await get(V1, "/api/admin/tasks?archived=1")).status === 403);
const at = read("src/AdminTasks.tsx");
check("page: archived list only for 已關閉封存 / 全部 (kept 10 minutes), refreshed with the main list once loaded", needsArchived("closed") && needsArchived("all") &&
  !needsArchived("open") && !needsArchived("running") && !needsArchived("ended") && at.includes('useData<TasksResponse>(wantArchived ? CLOSED_URL : null, ARCHIVED_MAX_AGE_MS)') && at.includes("const ARCHIVED_MAX_AGE_MS = 10 * 60_000") &&
  at.includes("peekData(CLOSED_URL) ? fetchData(CLOSED_URL)"));

// ---------------------------------------------------------------- 6. 志工名冊: totals cached 10 minutes
kv.delete("roster-totals:v2");
const roster = async () => { const res2 = await J(get(ADM, "/api/admin/volunteer-roster")); return { ...res2, reads, regs: queryLog.filter(q => q.coll === "registrations").length }; };
let ro = await roster();
const v1Row = (x: any) => x.body.items.find((i: any) => i.id === V1);
const cached = kv.get("roster-totals:v2");
// R40 (D-081): the roster counts this year only (Taiwan time). The 50 past shifts go back 51 days, so in January and
// February some of them belong to last year; the expectation follows the calendar.
const yearOf = (ms: number) => new Date(ms + 8 * 3600e3).getUTCFullYear();
const P = Array.from({ length: 50 }, (_, k) => NOW - (k + 2) * DAY).filter((at) => yearOf(at) === yearOf(NOW)).length;
const D = yearOf(NOW - 3 * HOUR) === yearOf(NOW) ? 1 : 0;
// R43 (D-084): these sign-ups were written without presentYear (as before R43), so this first load also gives them their
// year: 3 registration queries (this year's, every present one, this year's again); later loads need one
check("roster: this year's totals from present registrations (50 × 2 h), then kept in KV for 10 minutes", ro.status === 200 && v1Row(ro).presentCount === P &&
  v1Row(ro).serviceHours === 2 * P && ro.regs === 3 && cached?.ttl === 600 && ro.body.year === String(yearOf(NOW)), { row: v1Row(ro), ttl: cached?.ttl, P });
check("roster cache holds hashes, not LINE IDs", !!cached && !cached.value.includes(V1) && !cached.value.includes("U1111") && Object.keys(JSON.parse(cached.value)).every(k => /^[0-9a-f]{16}$/.test(k)), cached?.value.slice(0, 80));
const firstReads = ro.reads;
ro = await roster();
check("roster again: totals from KV (registrations not read), same numbers, fewer reads", ro.regs === 0 && v1Row(ro).presentCount === P && v1Row(ro).serviceHours === 2 * P && ro.reads < firstReads - 40, { first: firstReads, now: ro.reads });
// an admin marks attendance -> the cache is cleared and the next roster shows it
const done = sid("D00");
set("shifts/" + done, { taskId: tid("NEXT"), status: "open", startAt: new Date(NOW - 3 * HOUR), endAt: new Date(NOW - HOUR), capacity: 5, registeredCount: 1, waitlistCount: 0, durationHours: 2 });
set("registrations/" + done + "__" + V1, { taskId: tid("NEXT"), shiftId: done, volunteerSub: V1, status: "active", realName: "x" });
const deletesBefore = kvDeletes;
r = await post(ADM, `/api/admin/shifts/${done}/registrations/${V1}/attendance`, { attendance: "present", hours: 2 });
check("marking attendance clears the cached totals", r.status === 200 && kvDeletes === deletesBefore + 1 && !kv.has("roster-totals:v2"), { status: r.status });
ro = await roster();
check("roster after marking: 51 shifts, 102 hours (read again)", v1Row(ro).presentCount === P + D && v1Row(ro).serviceHours === 2 * (P + D) && ro.regs === 1, v1Row(ro));
r = await post(ADM, `/api/admin/shifts/${done}/registrations/${V1}/cancel`);
check("an admin cancelling a sign-up clears the cached totals too", r.status === 200 && !kv.has("roster-totals:v2"), r.status);
check("roster after the cancel: back to 50 shifts, 100 hours", v1Row(await roster()).presentCount === P);
const putsBefore = kvPuts;
r = await post(ADM, `/api/admin/shifts/${done}/registrations/${V1}/attendance`, { attendance: "present" });
check("a refused attendance change (no longer signed up) leaves the cache alone", r.status === 409 && kv.has("roster-totals:v2") && kvPuts === putsBefore, r.status);
env.VFS_CACHE = undefined;
ro = await roster();
check("without KV: totals are read every time, as before", ro.status === 200 && v1Row(ro).presentCount === P && ro.regs === 1);
env.VFS_CACHE = kvStore;

// ---------------------------------------------------------------- 7. Firestore daily limit used up
check("next reset: winter -> 08:00 UTC next day (Taiwan 16:00)", nextQuotaReset(new Date("2026-12-09T10:00:00Z")).toISOString() === "2026-12-10T08:00:00.000Z");
check("next reset: summer -> 07:00 UTC next day (Taiwan 15:00)", nextQuotaReset(new Date("2026-07-01T10:00:00Z")).toISOString() === "2026-07-02T07:00:00.000Z");
check("next reset: 23:30 in Los Angeles -> half an hour later", nextQuotaReset(new Date("2026-12-09T07:30:00Z")).toISOString() === "2026-12-09T08:00:00.000Z");
check("next reset: around the March and November clock changes", nextQuotaReset(new Date("2027-03-13T12:00:00Z")).toISOString() === "2027-03-14T08:00:00.000Z" &&
  nextQuotaReset(new Date("2027-03-14T12:00:00Z")).toISOString() === "2027-03-15T07:00:00.000Z" &&
  nextQuotaReset(new Date("2026-10-31T12:00:00Z")).toISOString() === "2026-11-01T07:00:00.000Z" &&
  nextQuotaReset(new Date("2026-11-01T12:00:00Z")).toISOString() === "2026-11-02T08:00:00.000Z");
quota = true;
let q = await call("GET", "/api/shifts", { Cookie: acct[V1].ck });
let qb = await q.json() as any;
const retry = Number(q.headers.get("Retry-After"));
check("quota used up: 我的班表 -> 503 DB_QUOTA_EXCEEDED with the reset time and Retry-After", q.status === 503 && qb.error === "DB_QUOTA_EXCEEDED" &&
  qb.retryAt === nextQuotaReset(new Date()).toISOString() && retry >= 60 && retry <= 25 * 3600, { status: q.status, qb, retry });
q = await call("GET", "/api/me", { Cookie: acct[V1].ck });
check("quota used up: /api/me -> 503 DB_QUOTA_EXCEEDED (the home page says so)", q.status === 503 && (await q.json() as any).error === "DB_QUOTA_EXCEEDED");
q = await call("POST", "/api/issue-reports", { Origin: ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.90" }, JSON.stringify({ category: "other", message: "額度用完時回報" }));
check("quota used up: other pages too (問題回報 -> 503 instead of ISSUE_INTERNAL_ERROR)", q.status === 503 && (await q.json() as any).error === "DB_QUOTA_EXCEEDED");
{
  quota = false;
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: V2, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name: "小華" };
  quota = true;
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  const page = await cb.text();
  check("quota used up at login: 503 page says why and until when, no session cookie", cb.status === 503 && page.includes("免費方案上限") && page.includes("下午 3～4 點") &&
    !!cb.headers.get("Retry-After") && !cookiesOf(cb).some(x => x.startsWith("__Host-vfs_session=") && !x.includes("Max-Age=0")), cb.status);
}
lineReplies.length = 0;
const lineEvent = (type: "user" | "group") => ({ type: "message", mode: "active", replyToken: "rt-" + type, source: type === "user" ? { type, userId: V1 } : { type, groupId: "C" + "0".repeat(32), userId: ADM },
  message: { type: "text", text: type === "user" ? "我的班表" : "/今日班表" } });
let lineResult = await handleEvent(env, ctx, lineEvent("user") as any, ORIGIN);
check("quota used up: LINE one-to-one chat gets a short notice", lineResult === "quota_notice" && lineReplies.length === 1 && JSON.stringify(lineReplies[0]).includes("免費方案上限"), { lineResult, n: lineReplies.length });
lineResult = await handleEvent(env, ctx, lineEvent("group") as any, ORIGIN);
check("quota used up: no notice in groups (an admin's group command fails quietly, as before)", lineResult === "error" && lineReplies.length === 1, lineResult);
quota = false;
fsDown = true;
q = await call("GET", "/api/shifts", { Cookie: acct[V1].ck });
check("another Firestore error stays a plain 500 (not called a quota problem)", q.status === 500 && (await q.json() as any).error !== "DB_QUOTA_EXCEEDED", q.status);
fsDown = false;
check("after the reset everything works again", (await get(V1, "/api/shifts")).status === 200);
check("page texts: DB_QUOTA_EXCEEDED and TOO_MANY_REQUESTS", errorText("DB_QUOTA_EXCEEDED").includes("下午 3～4 點") && errorText("TOO_MANY_REQUESTS").includes("幾分鐘"));
const app = read("src/App.tsx");
check("home page: a quota 503 from /api/me shows the reason; a broken or pre-R36 invitation link says 'invalid' without asking the server",
  app.includes('problem?.error === "DB_QUOTA_EXCEEDED"') && app.includes('meState === "quota"') && app.includes('setInviteInfo({ status: "invalid" })') &&
  app.includes("/^[A-Za-z0-9_-]{32}\\.[A-Za-z0-9_-]{22}$/"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
