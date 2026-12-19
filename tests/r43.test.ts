// R43 (2026-12-10, D-084): fewer reads as the records grow.
// - 志工名冊's 出席／時數: a present sign-up carries its shift's year (presentYear, Taiwan time) and the task's type
//   (presentKind), written when attendance is marked, by 補登 and when a shift moves to another year, so the roster reads
//   only this year's present sign-ups (one query) instead of every present sign-up of all years, the year's shifts and
//   their tasks. Sign-ups marked before R43 get the two fields once (at most STAMP_MAX per load), with the old way of
//   counting until that is done; the totals are the same either way.
// - 任務管理: marking attendance changes the kept task list, 待處理 and the task's shifts in place
//   (src/attendanceUpdate.ts) instead of reading the whole task list again after every click.
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromFields } from "../worker/firestore";
import { PRESENT_INDEX_PATH, STAMP_MAX } from "../worker/roster";
import { unconfirmed, withPendingChange, withShiftPending } from "../src/attendanceUpdate";
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
  DRIVE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  LINE_MESSAGING_CHANNEL_SECRET: "line-secret", LINE_MESSAGING_ACCESS_TOKEN: "line-token" };
const kv = new Map<string, { value: any; ttl?: number }>();
env.VFS_CACHE = {
  get: async (key: string) => { const e = kv.get(key); return e ? e.value : null; },
  put: async (key: string, value: any, options?: { expirationTtl?: number }) => { kv.set(key, { value, ttl: options?.expirationTtl }); },
  delete: async (key: string) => { kv.delete(key); },
};

// ---------- Firestore mock ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-10T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(b === null ? null : JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let calls = 0;
/** every query (collection and filters) and every document read by batchGet, for counting reads */
const queryLog: Array<{ coll: string; filters: string[] }> = [];
const batchLog: string[] = [];
// a hook runs after Firestore has answered a query and before the answer is returned, so whatever it does lands
// exactly between our read and our write
const hooks: Array<{ coll: string; when: (filters: string[]) => boolean; fn: () => Promise<void> }> = [];
const onQuery = (coll: string, when: (filters: string[]) => boolean, fn: () => Promise<void>) => hooks.push({ coll, when, fn });
const val = (v: any) => v?.stringValue ?? v?.timestampValue ?? (v?.integerValue !== undefined ? Number(v.integerValue) : v?.booleanValue ?? null);
function matches(fields: any, f: any): boolean {
  const left = fields?.[f.field.fieldPath]; if (!left) return false;
  if (f.op === "IN") return f.value.arrayValue.values.some((x: any) => x.stringValue === left.stringValue);
  const rv = f.value.timestampValue ?? f.value.stringValue; const lv = left.timestampValue ?? left.stringValue;
  if (f.op === "EQUAL") return lv === rv;
  if (f.value.timestampValue) { const a = Date.parse(lv), b = Date.parse(rv); return f.op === "GREATER_THAN_OR_EQUAL" ? a >= b : a < b; }
  return f.op === "GREATER_THAN_OR_EQUAL" ? lv >= rv : lv < rv;
}
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input); calls++;
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") {
    for (const n of body.documents) batchLog.push(n.slice(PREFIX.length));
    return res(200, body.documents.map((n: string, i: number) => { const d = store.get(n.slice(PREFIX.length));
      const item: any = d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; if (i === 0 && body.newTransaction) item.transaction = "tx" + (++tick); return item; }));
  }
  if (url === BASE + ":rollback") return res(200, {});
  if (url === BASE + ":commit") {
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
    const said = filters.map((f: any) => f.field.fieldPath + " " + f.op + " " + (f.value.stringValue ?? f.value.timestampValue ?? "[list]"));
    queryLog.push({ coll, filters: said });
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    const orders = (q.orderBy ?? []).map((o: any) => ({ k: o.field.fieldPath, desc: o.direction === "DESCENDING" }));
    const keyOf = (entry: [string, any], k: string) => k === "__name__" ? entry[0] : String(val(entry[1].fields[k]) ?? "");
    if (orders.length) docs.sort((a, b) => { for (const o of orders) { const x = keyOf(a, o.k), y = keyOf(b, o.k); if (x !== y) return (x < y ? -1 : 1) * (o.desc ? -1 : 1); } return 0; });
    docs = docs.slice(0, q.limit ?? 1e9);
    const answer = docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" }));
    const at = hooks.findIndex((h) => h.coll === coll && h.when(said));
    if (at >= 0) { const hook = hooks[at]; hooks.splice(at, 1); await hook.fn(); }
    return res(200, answer.length ? answer : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 1500))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) => worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env);
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const FV = (v: any): any => v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v };
const FT = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, FV(v)]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: FT(o), v: 1, ut: nextUT() });
const SUPER = "U" + "s".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32), V3 = "U" + "3".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [V1, "一號"], [V2, "二號"], [V3, "三號"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active" });
set("volunteers/" + V1, { status: "active", realName: "王小明" });
set("volunteers/" + V2, { status: "active", realName: "王小華" });
set("volunteers/" + V3, { status: "active", realName: "陳大文" });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string) => ({ Cookie: acct[s].ck, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}) => call("POST", path, H(s), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const doc = (p: string) => fromFields(store.get(p)?.fields);
const TW = 8 * 3600e3, HOUR = 3600e3, DAY = 86400e3;
const NOW = Date.now();
const Y = new Date(NOW + TW).getUTCFullYear();
/** a Taiwan date and time as a Date */
const tw = (date: string, time = "09:00") => new Date(Date.parse(date + "T" + time + ":00+08:00"));
const id20 = (s: string) => (s + "x".repeat(20)).slice(0, 20);
const task = (key: string, kind: string, extra: Record<string, any> = {}) => set("tasks/" + id20(key), { title: key, status: "published", kind, createdAt: new Date(NOW - 30 * DAY), ...extra });
const shift = (key: string, taskKey: string, start: Date, extra: Record<string, any> = {}) =>
  set("shifts/" + id20(key), { taskId: id20(taskKey), startAt: start, endAt: new Date(start.getTime() + 2 * HOUR), durationHours: 2, durationMaxHours: null,
    capacity: 10, registeredCount: 1, waitlistCount: 0, status: "open", location: "", note: "", signupOpensAt: null, signupClosesAt: null, ...extra });
const regPath = (shiftKey: string, sub: string) => "registrations/" + id20(shiftKey) + "__" + sub;
const reg = (shiftKey: string, sub: string, extra: Record<string, any> = {}) =>
  set(regPath(shiftKey, sub), { shiftId: id20(shiftKey), volunteerSub: sub, realName: "x", status: "active", source: "self", registeredAt: new Date(NOW - 40 * DAY),
    waitlistedAt: null, cancelledAt: null, updatedAt: new Date(NOW - 40 * DAY), attendance: null, serviceHours: null, ...extra });
/** 志工名冊 read without the KV copy; the queries and documents it read */
async function roster() {
  kv.delete("roster-totals:v2");
  const q0 = queryLog.length, b0 = batchLog.length, c0 = calls;
  const r = await J(get(ADM, "/api/admin/volunteer-roster"));
  const row = (sub: string) => { const i = r.body.items?.find((x: any) => x.id === sub) ?? {};
    return [i.presentCount, i.serviceHours, i.trainingCount, i.trainingHours, i.eventCount].join(","); };
  return { status: r.status, year: r.body.year, row, queries: queryLog.slice(q0), docs: batchLog.slice(b0), calls: calls - c0 };
}
const regQueries = (x: { queries: Array<{ coll: string; filters: string[] }> }) => x.queries.filter(q => q.coll === "registrations").map(q => q.filters.join(" & "));

// ================================================================ 1. 志工名冊: sign-ups marked before R43
// Taiwan time decides the year: 1 January 00:30 in Taiwan is still 31 December in UTC
task("固定", "fixed"); task("課程", "training"); task("活動", "event"); task("彈性", "flexible", { minHours: 1, maxHours: 4, totalCapacity: 10 }); task("元旦", "fixed"); task("去年", "fixed");
shift("SF", "固定", tw(`${Y}-01-10`)); shift("ST", "課程", tw(`${Y}-02-01`)); shift("SE", "活動", tw(`${Y}-03-01`));
shift("SX", "彈性", tw(`${Y}-01-15`), { flexible: true, endAt: tw(`${Y}-01-15`, "17:00"), durationHours: 1 });
shift("SJ", "元旦", tw(`${Y}-01-01`, "00:30")); shift("SO", "去年", tw(`${Y - 1}-12-31`, "23:30"));
reg("SF", V1, { attendance: "present", serviceHours: 3 }); reg("ST", V1, { attendance: "present", serviceHours: 2 }); reg("SE", V1, { attendance: "present" });
reg("SX", V1, { attendance: "present", serviceHours: 4 }); reg("SJ", V1, { attendance: "present", serviceHours: 1 }); reg("SO", V1, { attendance: "present", serviceHours: 5 });
reg("SF", V2, { attendance: "present", serviceHours: 2 }); reg("ST", V2, { attendance: "absent" }); reg("SE", V2, { status: "cancelled", attendance: "present" });
reg("GONE", V3, { attendance: "present", serviceHours: 3 }); // its shift no longer exists
const V1_EXPECTED = "3,8,1,2,1", V2_EXPECTED = "1,2,0,0,0";

let ro = await roster();
check("first load after R43: totals as before (this year's present sign-ups, by type; the shift at 00:30 on 1 January Taiwan time counts, last year's does not)",
  ro.status === 200 && ro.year === String(Y) && ro.row(V1) === V1_EXPECTED && ro.row(V2) === V2_EXPECTED && ro.row(V3) === "0,0,0,0,0", { V1: ro.row(V1), V2: ro.row(V2), V3: ro.row(V3) });
const stamp = (k: string, s: string) => { const v = doc(regPath(k, s)); return v.presentYear === undefined ? "-" : v.presentYear + "/" + v.presentKind; };
check("…and every present sign-up got its shift's year (Taiwan time) and the task's type",
  stamp("SF", V1) === `${Y}/fixed` && stamp("ST", V1) === `${Y}/training` && stamp("SE", V1) === `${Y}/event` && stamp("SX", V1) === `${Y}/flexible` &&
  stamp("SJ", V1) === `${Y}/fixed` && stamp("SO", V1) === `${Y - 1}/fixed` && stamp("SF", V2) === `${Y}/fixed`,
  ["SF", "ST", "SE", "SX", "SJ", "SO"].map(k => stamp(k, V1)));
check("…a present sign-up that is not active (never counted) gets them too; one whose shift is gone gets an empty year (never counted); an absent one none",
  stamp("SE", V2) === `${Y}/event` && stamp("GONE", V3) === "/fixed" && stamp("ST", V2) === "-", [stamp("SE", V2), stamp("GONE", V3), stamp("ST", V2)]);
check("…the other fields are left as they were (only presentYear and presentKind written)",
  doc(regPath("SF", V1)).serviceHours === 3 && doc(regPath("SF", V1)).attendance === "present" && doc(regPath("SF", V1)).status === "active" && doc(regPath("SF", V1)).realName === "x");
const marker = doc(PRESENT_INDEX_PATH);
check("…then system/rosterIndex says it is done (version 1, with the time)", marker.version === 1 && typeof marker.doneAt === "string", marker);

ro = await roster();
check("later loads: ONE registrations query (presentYear == this year); no shifts query, no tasks read",
  ro.status === 200 && JSON.stringify(regQueries(ro)) === JSON.stringify([`presentYear EQUAL ${Y}`]) && !ro.queries.some(q => q.coll === "shifts") &&
  !ro.docs.some(p => p.startsWith("tasks/") || p.startsWith("shifts/")), { regs: regQueries(ro), colls: ro.queries.map(q => q.coll), docs: ro.docs.filter(p => !p.startsWith("users/") && !p.startsWith("admins/")) });
check("…with the same totals", ro.row(V1) === V1_EXPECTED && ro.row(V2) === V2_EXPECTED, { V1: ro.row(V1), V2: ro.row(V2) });

// a stale year on a sign-up that is no longer present or active is never counted (the year is only an index)
reg("SJ", V2, { attendance: "absent", presentYear: String(Y), presentKind: "fixed", serviceHours: 6 });
reg("SX", V2, { status: "cancelled", attendance: "present", presentYear: String(Y), presentKind: "flexible", serviceHours: 6 });
reg("SO", V2, { attendance: "present", presentYear: String(Y - 1), presentKind: "fixed", serviceHours: 6 });
ro = await roster();
check("a sign-up with this year's presentYear counts only when it is active and present; other years never", ro.row(V2) === V2_EXPECTED, ro.row(V2));

// ---------------------------------------------------------------- many older sign-ups: in steps
store.delete(PRESENT_INDEX_PATH);
task("大量", "fixed");
const MANY = STAMP_MAX + 30;
for (let k = 0; k < MANY; k++) { shift("B" + k, "大量", tw(`${Y}-04-01`)); reg("B" + k, V3, { attendance: "present", serviceHours: 1 }); }
const unstamped = () => [...store.entries()].filter(([p, d]) => p.startsWith("registrations/") && d.fields.attendance?.stringValue === "present" && !d.fields.presentYear).length;
ro = await roster();
check(`${MANY} older sign-ups: the first load gives ${STAMP_MAX} their year (one commit) and counts the old way meanwhile — same totals`,
  ro.status === 200 && unstamped() === MANY - STAMP_MAX && !store.has(PRESENT_INDEX_PATH) && ro.row(V3) === `${MANY},${MANY},0,0,0` && ro.row(V1) === V1_EXPECTED,
  { left: unstamped(), V3: ro.row(V3), V1: ro.row(V1) });
check("…within the free plan's 50 outside calls per request (the whole roster load)", ro.calls < 50, ro.calls);
ro = await roster();
check("the next load does the rest and marks it done; same totals", unstamped() === 0 && doc(PRESENT_INDEX_PATH).version === 1 && ro.row(V3) === `${MANY},${MANY},0,0,0` && ro.row(V1) === V1_EXPECTED,
  { left: unstamped(), V3: ro.row(V3) });
ro = await roster();
check("…and after that one query again", regQueries(ro).length === 1 && ro.row(V3) === `${MANY},${MANY},0,0,0`, regQueries(ro));

// ---------------------------------------------------------------- a sign-up deleted while the years are written
store.delete(PRESENT_INDEX_PATH);
reg("B0", V2, { attendance: "present", serviceHours: 2 });
onQuery("registrations", (f) => f.join() === "attendance EQUAL present", async () => { store.delete(regPath("B0", V2)); });
ro = await roster();
check("a sign-up deleted between reading and writing: the write is refused as a whole, the roster still answers (counted the old way), nothing marked done",
  ro.status === 200 && !store.has(PRESENT_INDEX_PATH) && ro.row(V2) === V2_EXPECTED && ro.row(V3) === `${MANY},${MANY},0,0,0`, { status: ro.status, V2: ro.row(V2) });
ro = await roster();
check("…the next load finishes", doc(PRESENT_INDEX_PATH).version === 1 && ro.row(V2) === V2_EXPECTED && regQueries(ro).length === 3, regQueries(ro));

// ================================================================ 2. marking attendance writes the year and the type
task("今天", "fixed"); task("今天活動", "event"); task("今天課程", "training");
const started = new Date(Math.floor((NOW - 3 * HOUR) / HOUR) * HOUR);
const startedYear = String(new Date(started.getTime() + TW).getUTCFullYear());
shift("T1", "今天", started, { registeredCount: 2 }); shift("T2", "今天活動", started); shift("T3", "今天課程", started);
reg("T1", V1); reg("T1", V2); reg("T2", V1); reg("T3", V1);
const mark = (s: string, who: string, body: Record<string, unknown>) => J(post(ADM, "/api/admin/shifts/" + id20(s) + "/registrations/" + who + "/attendance", body));
const shiftUT = () => store.get("shifts/" + id20("T1"))!.ut;
let ut = shiftUT();
let r = await mark("T1", V1, { attendance: "present", hours: 3 });
check("出席: the sign-up gets the shift's year and the task's type with the hours", r.status === 200 && stamp("T1", V1) === `${startedYear}/fixed` && doc(regPath("T1", V1)).serviceHours === 3, stamp("T1", V1));
check("…and the shift is written too (its update time changes), so moving the shift at the same moment notices it", shiftUT() !== ut && typeof doc("shifts/" + id20("T1")).updatedAt === "string");
r = await mark("T2", V1, { attendance: "present" });
check("活動: type event, no hours", r.status === 200 && stamp("T2", V1) === `${startedYear}/event` && doc(regPath("T2", V1)).serviceHours === null);
r = await mark("T3", V1, { attendance: "present" });
check("增能課程: type training", r.status === 200 && stamp("T3", V1) === `${startedYear}/training`);
r = await mark("T1", V2, { attendance: "present" });
ro = await roster();
const v1Now = startedYear === String(Y) ? "4,11,2,4,2" : V1_EXPECTED;
check("志工名冊 counts the new ones at once (the KV copy was cleared)", ro.row(V1) === v1Now, { V1: ro.row(V1), want: v1Now });
r = await mark("T1", V2, { attendance: "absent" });
check("缺席: the year and the type are cleared", r.status === 200 && doc(regPath("T1", V2)).presentYear === null && doc(regPath("T1", V2)).presentKind === null);
await mark("T1", V2, { attendance: "present" });
r = await mark("T1", V2, { attendance: null });
check("改回未確認: cleared too", r.status === 200 && doc(regPath("T1", V2)).presentYear === null && doc(regPath("T1", V2)).attendance === null);
await mark("T1", V2, { attendance: "present" });
r = await J(post(ADM, "/api/admin/shifts/" + id20("T1") + "/registrations/" + V2 + "/cancel"));
check("an admin cancelling a present sign-up clears attendance, the year and the type", r.status === 200 && doc(regPath("T1", V2)).status === "cancelled" &&
  doc(regPath("T1", V2)).attendance === null && doc(regPath("T1", V2)).presentYear === null && doc(regPath("T1", V2)).presentKind === null, doc(regPath("T1", V2)));

// ================================================================ 3. a shift moved to another year takes the year along
task("搬家", "fixed");
shift("M1", "搬家", started); reg("M1", V1); reg("M1", V2);
await mark("M1", V1, { attendance: "present", hours: 2 });
const move = (s: string, body: Record<string, unknown>) => J(post(ADM, "/api/admin/shifts/" + id20(s), body));
const regUT = (s: string, who: string) => store.get(regPath(s, who))!.ut;
let before1 = regUT("M1", V1);
const yearOfMs = (ms: number) => String(new Date(ms + TW).getUTCFullYear());
const sameYearStart = new Date(yearOfMs(started.getTime() - DAY) === startedYear ? started.getTime() - DAY : started.getTime() + HOUR);
r = await move("M1", { startAt: sameYearStart.toISOString() });
// R57 (D-098): a new time marks the sign-ups (changeNote "time") — only that; the year is not written
check("a new time in the same year: the year is not written (R57: only the change note)", r.status === 200 && regUT("M1", V1) !== before1 &&
  doc(regPath("M1", V1)).presentYear === startedYear && doc(regPath("M1", V1)).changeNote === "time", r);
const nextYear = tw(`${Number(startedYear) + 1}-01-05`);
r = await move("M1", { startAt: nextYear.toISOString() });
check("moved to the next year: the present sign-up's year moves with it (as the roster counted by the shift's start before R43)",
  r.status === 200 && doc(regPath("M1", V1)).presentYear === String(Number(startedYear) + 1) && doc(regPath("M1", V1)).presentKind === "fixed", { r, y: doc(regPath("M1", V1)).presentYear });
check("…the sign-up without attendance is not given a year", doc(regPath("M1", V2)).presentYear === undefined);
r = await move("M1", { startAt: sameYearStart.toISOString() });
check("moved back: the year comes back", r.status === 200 && doc(regPath("M1", V1)).presentYear === startedYear, r);

// attendance marked at the same moment as the move (between reading the sign-ups and writing): everything is read again
onQuery("registrations", (f) => f.join() === `shiftId EQUAL ${id20("M1")}`, async () => { await mark("M1", V2, { attendance: "present" }); });
r = await move("M1", { startAt: nextYear.toISOString() });
check("attendance marked while the shift is being moved: the move reads again and gives both sign-ups the new year",
  r.status === 200 && doc(regPath("M1", V2)).attendance === "present" && doc(regPath("M1", V1)).presentYear === String(Number(startedYear) + 1) &&
  doc(regPath("M1", V2)).presentYear === String(Number(startedYear) + 1), { r, v1: doc(regPath("M1", V1)).presentYear, v2: doc(regPath("M1", V2)).presentYear });

// a flexible slot moved to another year
task("彈性搬家", "flexible", { minHours: 1, maxHours: 4, totalCapacity: 10 });
shift("FX", "彈性搬家", started, { flexible: true, endAt: new Date(started.getTime() + 6 * HOUR), durationHours: 1 });
reg("FX", V3, { startAt: null });
await mark("FX", V3, { attendance: "present", hours: 2 });
r = await move("FX", { startAt: nextYear.toISOString(), endAt: new Date(nextYear.getTime() + 6 * HOUR).toISOString() });
check("a flexible slot moved to the next year: its present sign-up's year moves too", r.status === 200 && doc(regPath("FX", V3)).presentYear === String(Number(startedYear) + 1) &&
  doc(regPath("FX", V3)).presentKind === "flexible", { r, y: doc(regPath("FX", V3)).presentYear });

// ================================================================ 4. 補登 writes them too
await post(SUPER, "/api/admin/backfill/switch", { enabled: true });
const entry = (title: string, date: string, time: string, list: Array<[string, number]>) => ({ title, location: "", date, time, people: list.map(([s, hours]) => ({ sub: s, hours })) });
const pastDate = new Date(started.getTime() - 2 * DAY + TW).toISOString().slice(0, 10);
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("淨灘補登", pastDate, "09:00", [[V3, 3]])] }));
const imported = [...store.entries()].filter(([p, d]) => p.startsWith("registrations/") && d.fields.source?.stringValue === "import").map(([, d]) => fromFields(d.fields));
check("補登: the new sign-ups get the year of the date and the type 固定班次", r.status === 200 && imported.length === 1 &&
  imported[0].presentYear === pastDate.slice(0, 4) && imported[0].presentKind === "fixed" && imported[0].attendance === "present", { r: r.body, imported });

// ================================================================ 5. 任務管理: attendance changes the kept numbers in place
const row = (id: string, n: number, extra: Record<string, any> = {}) => ({ id, pendingAttendance: n, ...extra });
const list = (pending: any[], pendingShifts = pending.length) => ({
  items: [{ id: "T", pendingAttendance: 5, shiftPreview: { items: [row("s1", 3), row("s2", 2), row("s3", 0)], complete: true } }, { id: "OTHER", pendingAttendance: 4 }],
  attention: { pending, pendingShifts, pendingPeople: pending.reduce((n, s) => n + s.pendingAttendance, 0) + (pendingShifts - pending.length) * 9, today: [row("s1", 3)], short: [], todayCount: 1, shortCount: 0, shortMissing: 0 },
});
let data: any = list([row("s1", 3), row("s2", 2)]);
const frozen = JSON.stringify(data);
let next: any = withPendingChange(data, { taskId: "T", shiftId: "s1", before: 3, after: 2 });
check("one marked: the shift's number goes down in 待處理, 今天 and the task's first shifts; the task's and 待處理's totals by one",
  next && next.attention.pending[0].pendingAttendance === 2 && next.attention.today[0].pendingAttendance === 2 && next.items[0].shiftPreview.items[0].pendingAttendance === 2 &&
  next.items[0].pendingAttendance === 4 && next.attention.pendingPeople === 4 && next.attention.pendingShifts === 2 && next.items[1].pendingAttendance === 4, next);
check("…the kept copy itself is not changed (a new object)", JSON.stringify(data) === frozen && next !== data);
next = withPendingChange(data, { taskId: "T", shiftId: "s2", before: 2, after: 0 });
check("the last one on a shift: it leaves 待確認出席 (the page shows 已完成), 1 shift less", next && next.attention.pending.length === 1 && next.attention.pending[0].id === "s1" &&
  next.attention.pendingShifts === 1 && next.attention.pendingPeople === 3 && next.items[0].pendingAttendance === 3 && next.items[0].shiftPreview.items[1].pendingAttendance === 0, next?.attention);
next = withPendingChange(data, { taskId: "T", shiftId: "s1", before: 99, after: 1 });
check("the list's own number is the starting point when it shows the shift (not the roster's)", next && next.items[0].pendingAttendance === 3 && next.attention.pendingPeople === 3, next?.items[0]);
next = withPendingChange(data, { taskId: "T", shiftId: "s3", before: 0, after: 1 });
check("a shift that newly has someone unconfirmed (改回未確認) -> read the list again (its row comes from the server)", next === null);
data = list([row("s1", 3)], 3);
check("the list is cut at its limit: the last one on a listed shift -> read again (the next one moves up)", withPendingChange(data, { taskId: "T", shiftId: "s1", before: 3, after: 0 }) === null);
next = withPendingChange(data, { taskId: "T", shiftId: "s2", before: 2, after: 0 });
check("…a shift beyond the limit (not listed): only the totals change", next && next.attention.pending.length === 1 && next.attention.pendingShifts === 2 &&
  next.attention.pendingPeople === data.attention.pendingPeople - 2, next?.attention);
data = list([row("s1", 3)]);
check("a shift neither listed nor beyond the limit that had people unconfirmed -> read again", withPendingChange(data, { taskId: "T", shiftId: "s9", before: 2, after: 1 }) === null);
next = withPendingChange(list([row("s1", 3)]), { taskId: "ARCHIVED", shiftId: "z", before: 1, after: 0 });
check("a task not in the list (archived): nothing to change, nothing read", next !== null && JSON.stringify(next) === JSON.stringify(list([row("s1", 3)])));
const noAttention = { items: [{ id: "T", pendingAttendance: 2, shiftPreview: null }] };
next = withPendingChange(noAttention, { taskId: "T", shiftId: "s1", before: 2, after: 0 });
check("a list without 待處理: the task's number only", next && next.items[0].pendingAttendance === 0);
check("the task's shift list: that shift's number only", JSON.stringify(withShiftPending([row("a", 1), row("b", 2)], "b", 0)) === JSON.stringify([row("a", 1), row("b", 0)]));
check("unconfirmed people = active without attendance, once started", unconfirmed([{ status: "active", attendance: null }, { status: "active", attendance: "present" },
  { status: "waitlisted", attendance: null }, { status: "active", attendance: null }]) === 2 && unconfirmed([{ status: "active", attendance: null }], false) === 0);

const card = read("src/AdminShiftCard.tsx"), tasksPage = read("src/AdminTasks.tsx"), attentionPage = read("src/TaskAttention.tsx");
const markFn = card.slice(card.indexOf("function mark("), card.indexOf("function markAllPresent"));
check("page: 出席／缺席 reload only that roster (not the volunteer list) and pass the counts on",
  markFn.includes("await attendanceDone(before)") && !markFn.includes("refresh()") && card.includes("const regs = await loadRegistrations();") &&
  card.includes("await afterAttendance(shift.id, before, countUnconfirmed(regs.items, regs.shift.started));"));
check("page: 任務管理 changes the kept list in place and reads it again only when needed",
  tasksPage.includes("updateData<TasksResponse>(TASKS_URL, old => {") && tasksPage.includes("withPendingChange(old, { taskId, shiftId, before, after })") &&
  tasksPage.includes("if (reread) await loadTasks();") && (tasksPage.match(/afterAttendance=\{\(shiftId, before, after\) => afterAttendance\(task\.id, shiftId, before, after\)\}/g) ?? []).length === 2 &&
  tasksPage.includes("afterAttendance={afterAttendance} />") && attentionPage.includes("touched.current.add(shift.id); return afterAttendance(shift.taskId, shiftId, before, after);"));

// ================================================================ 6. texts and documents
const model = read("docs/DATA_MODEL.md"), decisions = read("docs/DECISIONS.md");
check("docs: DATA_MODEL (presentYear, presentKind, system/rosterIndex) and D-084", model.includes("presentYear") && model.includes("presentKind") && model.includes("system/rosterIndex") && decisions.includes("D-084"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
