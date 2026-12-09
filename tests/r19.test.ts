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
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1, ut: nextUT() }); }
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




// ================================================================ R19: task periods, ended, unconfirmed attendance
const HOUR = 3600_000, DAY = 86400_000;
const nowMs = Date.now();
const iso = (ms: number) => new Date(ms);
const halfHour = (ms: number) => Math.floor(ms / 1800e3) * 1800e3;
let seq = 0;
const tid = (p: string) => (p + "x".repeat(20)).slice(0, 20);
const sid = () => ("S" + String(++seq).padStart(19, "0"));
function task(id: string, status: string, extra: Record<string, any> = {}) { set("tasks/" + id, { title: "任務 " + id.slice(0, 4), description: "", location: "", status, createdAt: new Date(nowMs - seq * 1000), ...extra }); }
function shift(taskId: string, startMs: number, hours: number, extra: Record<string, any> = {}) {
  const id = sid();
  set("shifts/" + id, { taskId, startAt: iso(startMs), endAt: iso(startMs + hours * HOUR), durationHours: hours, durationMaxHours: null, capacity: 3,
    registeredCount: 0, waitlistCount: 0, status: "open", location: "", note: "", signupOpensAt: null, signupClosesAt: null, ...extra });
  return id;
}
function reg(taskId: string, shiftId: string, who: string, status = "active", attendance: string | null = null) {
  set("registrations/" + shiftId + "__" + who, { taskId, shiftId, volunteerSub: who, realName: "x", status, source: "volunteer", attendance });
}
// R36: archived tasks come from ?archived=1; the two lists together are what the page shows under 全部
const list = async () => [...(await J(get(ADM, "/api/admin/tasks"))).body.items, ...(await J(get(ADM, "/api/admin/tasks?archived=1"))).body.items] as any[];
const find = (items: any[], id: string) => items.find(i => i.id === id);

// A: ended 3 days ago, two shifts, one attendance unconfirmed, one present, one absent, one cancelled registration
const A = tid("AAAA"); task(A, "published");
const a1 = shift(A, halfHour(nowMs - 5 * DAY), 3), a2 = shift(A, halfHour(nowMs - 3 * DAY), 2);
const aCancelled = shift(A, halfHour(nowMs - 2 * DAY), 2, { status: "cancelled" });
reg(A, a1, V1, "active", "present"); reg(A, a1, V2, "active", null); reg(A, a2, V1, "active", "absent"); reg(A, a2, V2, "cancelled", null);
reg(A, aCancelled, V1, "active", null);
// B: ended, everything confirmed
const B = tid("BBBB"); task(B, "published");
const b1 = shift(B, halfHour(nowMs - 4 * DAY), 2); reg(B, b1, V1, "active", "present"); reg(B, b1, V2, "waitlisted", null);
// C: in progress (one past shift with an unconfirmed attendance, one future shift with a sign-up)
const C = tid("CCCC"); task(C, "published");
const c1 = shift(C, halfHour(nowMs - 1 * DAY), 2), c2 = shift(C, halfHour(nowMs + 2 * DAY), 2, { registeredCount: 1 });
reg(C, c1, V1, "active", null); reg(C, c2, V2, "active", null);
// D: draft without shifts; E: only a cancelled shift; F: archived before R19 (no stored period)
const D = tid("DDDD"); task(D, "draft");
const E = tid("EEEE"); task(E, "published"); shift(E, halfHour(nowMs - 2 * DAY), 1, { status: "cancelled" });
const Fid = tid("FFFF"); task(Fid, "closed"); const f1 = shift(Fid, halfHour(nowMs - 30 * DAY), 2), f2 = shift(Fid, halfHour(nowMs - 20 * DAY), 4);

let items = await list();
const a = find(items, A), b = find(items, B), c = find(items, C), d = find(items, D), e = find(items, E), f = find(items, Fid);
check("period: first start ～ last end of non-cancelled shifts", Date.parse(a.firstShiftAt) === halfHour(nowMs - 5 * DAY) && Date.parse(a.lastShiftEndAt) === halfHour(nowMs - 3 * DAY) + 2 * HOUR && a.shiftCount === 2, a);
check("ended: A and B ended, C in progress, D (no shifts) and E (only cancelled) not ended", a.ended && b.ended && !c.ended && !d.ended && !e.ended && d.firstShiftAt === null && e.shiftCount === 0);
check("unconfirmed attendance: active + started + not cancelled shift only", a.pendingAttendance === 1 && b.pendingAttendance === 0 && c.pendingAttendance === 1 && d.pendingAttendance === 0, { a: a.pendingAttendance, b: b.pendingAttendance, c: c.pendingAttendance });
check("upcoming summary unchanged for open tasks", c.upcomingShifts === 1 && c.registeredTotal === 1 && Date.parse(c.nextShiftAt) === halfHour(nowMs + 2 * DAY) && a.upcomingShifts === 0);
check("archived before R19: period computed and stored once", f.ended && Date.parse(f.firstShiftAt) === halfHour(nowMs - 30 * DAY) && f.pendingAttendance === null &&
  store.get("tasks/" + Fid)!.fields.lastShiftEndAt.timestampValue === new Date(halfHour(nowMs - 20 * DAY) + 4 * HOUR).toISOString() &&
  store.get("tasks/" + Fid)!.fields.shiftCount.integerValue === "2" && !!store.get("tasks/" + Fid)!.fields.periodStoredAt.timestampValue, f);
// later calls use the stored period (even if a shift of the archived task changes afterwards)
store.delete("shifts/" + f1);
items = await list();
check("archived task: stored period used, no shift query needed", Date.parse(find(items, Fid).firstShiftAt) === halfHour(nowMs - 30 * DAY));

// ---------------- archive ("關閉封存") one task by status: period stored
const r1 = await post(ADM, `/api/admin/tasks/${C}`, { status: "closed" });
items = await list();
check("status closed stores period; archived tasks show no upcoming totals", r1.status === 200 && !!store.get("tasks/" + C)!.fields.periodStoredAt &&
  find(items, C).upcomingShifts === 0 && find(items, C).pendingAttendance === null && Date.parse(find(items, C).lastShiftEndAt) === halfHour(nowMs + 2 * DAY) + 2 * HOUR);
check("archived task hidden from volunteers without a sign-up (signed-up ones still see their shift)", !(await J(get(SUPER, "/api/shifts"))).body.items.some((i: any) => i.taskId === C) &&
  (await J(get(V2, "/api/shifts"))).body.items.some((i: any) => i.taskId === C && i.myStatus === "active"));
await post(ADM, `/api/admin/tasks/${C}`, { status: "published" });
shift(C, halfHour(nowMs + 5 * DAY), 3);
items = await list();
check("reopened task: computed live again (new shift counted)", find(items, C).shiftCount === 3 && find(items, C).pendingAttendance === 1);

// ---------------- one-click archive
const bad = async (body: unknown) => (await J(post(ADM, "/api/admin/tasks/archive", body))).body.error;
check("archive validation: empty / not a list / bad id / >50", await bad({ taskIds: [] }) === "INVALID_TASKS" && await bad({ taskIds: A }) === "INVALID_TASKS" &&
  await bad({ taskIds: ["bad"] }) === "INVALID_TASKS" && await bad({ taskIds: Array.from({ length: 51 }, (_, i) => tid("Z" + i)) }) === "INVALID_TASKS");
check("archive: volunteer 403, CSRF required, foreign origin 403", (await post(V1, "/api/admin/tasks/archive", { taskIds: [B] })).status === 403 &&
  (await call("POST", "/api/admin/tasks/archive", { Cookie: acct[ADM].ck, Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ taskIds: [B] }))).status === 403 &&
  (await post(ADM, "/api/admin/tasks/archive", { taskIds: [B] }, "https://evil.test")).status === 403 && store.get("tasks/" + B)!.fields.status.stringValue === "published");
let ar = await J(post(ADM, "/api/admin/tasks/archive", { taskIds: [A, B, C, D, Fid, tid("NONE")] }));
const reason = (id: string) => ar.body.skipped.find((x: any) => x.id === id)?.reason;
check("archive: only ended tasks with all attendance confirmed", ar.status === 200 && JSON.stringify(ar.body.archived) === JSON.stringify([B]) &&
  reason(A) === "ATTENDANCE_PENDING" && reason(C) === "NOT_ENDED" && reason(D) === "NOT_ENDED" && reason(Fid) === "ALREADY_ARCHIVED" && reason(tid("NONE")) === "NOT_FOUND", ar.body);
check("archive: status closed, period stored, audit task_archive", store.get("tasks/" + B)!.fields.status.stringValue === "closed" &&
  store.get("tasks/" + B)!.fields.lastShiftEndAt.timestampValue === new Date(halfHour(nowMs - 4 * DAY) + 2 * HOUR).toISOString() && audits("task_archive") === 1);
// confirm A's attendance, then it can be archived
await J(post(ADM, `/api/admin/shifts/${a1}/registrations/${V2}/attendance`, { attendance: "absent" }));
check("after confirming attendance: pending 0 and archivable", find(await list(), A).pendingAttendance === 0 &&
  JSON.stringify((await J(post(ADM, "/api/admin/tasks/archive", { taskIds: [A] }))).body.archived) === JSON.stringify([A]));
check("archive route is not mistaken for a task id (GET -> 405)", (await get(ADM, "/api/admin/tasks/archive")).status === 405);

// ---------------- many open tasks: IN queries in chunks of 30, subrequests stay low
for (let i = 0; i < 35; i++) { const id = tid("M" + String(i).padStart(3, "0")); task(id, "published"); const s1 = shift(id, halfHour(nowMs - DAY - i * HOUR), 1); reg(id, s1, V1, "active", null); }
const before = Date.now();
const big = await call("GET", "/api/admin/tasks", { Cookie: acct[ADM].ck });
const subs = sub;
const bigItems = (await big.json() as any).items;
check("35+ open tasks: every task computed (two IN chunks), pending counted", bigItems.filter((i: any) => i.id.startsWith("M0") && i.ended && i.pendingAttendance === 1).length === 35, bigItems.length);
check("subrequests for the task list stay well under 50", subs <= 12, { subs, ms: Date.now() - before });

// ---------------- default service hours = longest length (D-033 change)
const G = tid("GGGG"); task(G, "published");
const g1 = shift(G, halfHour(nowMs - 3 * HOUR), 1, { durationMaxHours: 3, endAt: iso(halfHour(nowMs - 3 * HOUR) + 3 * HOUR) });
const g2 = shift(G, halfHour(nowMs - 5 * HOUR), 2);
reg(G, g1, V1); reg(G, g2, V1);
const m1 = await J(post(ADM, `/api/admin/shifts/${g1}/registrations/${V1}/attendance`, { attendance: "present" }));
const m2 = await J(post(ADM, `/api/admin/shifts/${g2}/registrations/${V1}/attendance`, { attendance: "present" }));
const rl = await J(get(ADM, `/api/admin/shifts/${g1}/registrations`));
check("default hours: range 1～3 -> 3, fixed 2 -> 2; roster defaultHours 3", m1.body.serviceHours === 3 && m2.body.serviceHours === 2 && rl.body.shift.defaultHours === 3, { m1, m2, d: rl.body.shift });
check("explicit hours still win", (await J(post(ADM, `/api/admin/shifts/${g1}/registrations/${V1}/attendance`, { attendance: "present", hours: 2 }))).body.serviceHours === 2);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
