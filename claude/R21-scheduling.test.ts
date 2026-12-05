import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64) };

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
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "fs-tok", expires_in: 3599 });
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

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
async function login(s: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name: s.slice(0, 6) };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const put = (p: string, fields: Record<string, any>) => store.set(p, { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { stringValue: v }])), v: 1, ut: nextUT() });
const ADMIN = "U" + "a".repeat(32);
const VOLS = Array.from({ length: 10 }, (_, i) => "V" + String(i).padStart(2, "0") + "x".repeat(30));
const NONVOL = "N" + "n".repeat(32);
type Acct = { ck: string; cs: string };
const acct: Record<string, Acct> = {};
for (const s of [ADMIN, ...VOLS, NONVOL]) {
  const ck = await login(s);
  acct[s] = { ck, cs: "" };
}
put("admins/" + ADMIN, { role: "super_admin", status: "active" });
VOLS.forEach((s, i) => put("volunteers/" + s, { status: "active", realName: "志工" + i, displayName: "line" + i }));
put("volunteers/" + VOLS[9], { status: "suspended", realName: "停權者" });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string, origin = ORIGIN) => ({ Cookie: acct[s].ck, Origin: origin, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}, origin = ORIGIN) => call("POST", path, H(s, origin), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const HOUR = 3600e3;
const iso = (hoursFromNow: number) => new Date(Date.now() + hoursFromNow * HOUR).toISOString();
/** next half-hour boundary at least `hoursFromNow` ahead */
const slot = (hoursFromNow: number) => new Date(Math.ceil((Date.now() + hoursFromNow * HOUR) / 1800e3) * 1800e3).toISOString();
/** next whole hour at least `hoursFromNow` ahead */
const hourAt = (hoursFromNow: number) => new Date(Math.ceil((Date.now() + hoursFromNow * HOUR) / HOUR) * HOUR).toISOString();
const taipeiDate = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const shiftDoc = (id: string) => store.get("shifts/" + id)?.fields;
const regDoc = (shiftId: string, s: string) => store.get("registrations/" + shiftId + "__" + s)?.fields;
const regs = (shiftId: string) => [...store.entries()].filter(([k]) => k.startsWith("registrations/" + shiftId + "__")).map(([, d]) => d.fields.status.stringValue);
const count = (arr: string[], s: string) => arr.filter(x => x === s).length;

// ---------- access ----------
check("no login -> 401", (await call("GET", "/api/shifts")).status === 401);
check("non-volunteer cannot list shifts -> 403", (await get(NONVOL, "/api/shifts")).status === 403);
check("suspended volunteer cannot list -> 403", (await get(VOLS[9], "/api/shifts")).status === 403);
check("volunteer cannot use admin API -> 403", (await get(VOLS[0], "/api/admin/tasks")).status === 403 && (await post(VOLS[0], "/api/admin/tasks", { title: "x" })).status === 403);
check("admin POST without CSRF -> 403", (await call("POST", "/api/admin/tasks", { Cookie: acct[ADMIN].ck, Origin: ORIGIN }, "{}")).status === 403);
check("admin POST foreign origin -> 403", (await post(ADMIN, "/api/admin/tasks", { title: "x" }, "https://evil.test")).status === 403);
check("unknown path -> 404, wrong method -> 405", (await get(ADMIN, "/api/admin/tasks/abc/xyz")).status === 404 && (await call("DELETE", "/api/admin/tasks", { Cookie: acct[ADMIN].ck })).status === 405);

// ---------- tasks ----------
let r = await J(await post(ADMIN, "/api/admin/tasks", { title: "  " }));
check("empty title -> INVALID_TITLE", r.body.error === "INVALID_TITLE");
check("bad status -> INVALID_STATUS", (await J(await post(ADMIN, "/api/admin/tasks", { title: "t", status: "live" }))).body.error === "INVALID_STATUS");
r = await J(await post(ADMIN, "/api/admin/tasks", { title: "12/20 淨灘", description: "帶手套", location: "白沙灣" }));
const T1 = r.body.id;
check("create task -> 201 draft", r.status === 201 && store.get("tasks/" + T1)?.fields.status.stringValue === "draft" && !!store.get("tasks/" + T1)?.fields.createdAt.timestampValue);

// ---------- shifts validation ----------
const mk = (task: string, b: any) => post(ADMIN, `/api/admin/tasks/${task}/shifts`, b);
const errOf = async (p: Promise<Response>) => ((await (await p).json()) as any).error;
check("no timezone -> INVALID_STARTAT", await errOf(mk(T1, { startAt: "2026-12-20T09:00", durationHours: 3, capacity: 2 })) === "INVALID_STARTAT");
check("start 09:15 -> INVALID_STARTAT (only :00 / :30)", await errOf(mk(T1, { startAt: "2027-01-20T09:15:00+08:00", durationHours: 3, capacity: 2 })) === "INVALID_STARTAT");
check("start with seconds -> INVALID_STARTAT", await errOf(mk(T1, { startAt: "2027-01-20T09:30:10+08:00", durationHours: 3, capacity: 2 })) === "INVALID_STARTAT");
check("start 09:30 ok", (await mk(T1, { startAt: "2027-01-20T09:30:00+08:00", durationHours: 3, capacity: 2 })).status === 201);
check("missing duration -> INVALID_DURATION", await errOf(mk(T1, { startAt: slot(50), capacity: 2 })) === "INVALID_DURATION");
check("duration 1.5 / 0 / 25 -> INVALID_DURATION", await errOf(mk(T1, { startAt: slot(50), durationHours: 1.5, capacity: 2 })) === "INVALID_DURATION" &&
  await errOf(mk(T1, { startAt: slot(50), durationHours: 0, capacity: 2 })) === "INVALID_DURATION" &&
  await errOf(mk(T1, { startAt: slot(50), durationHours: 25, capacity: 2 })) === "INVALID_DURATION");
check("duration range max <= min -> INVALID_DURATION", await errOf(mk(T1, { startAt: slot(50), durationHours: 3, durationMaxHours: 3, capacity: 2 })) === "INVALID_DURATION");
check("old endAt field ignored, duration still required", await errOf(mk(T1, { startAt: slot(50), endAt: iso(53), capacity: 2 })) === "INVALID_DURATION");
check("capacity 0 -> INVALID_CAPACITY", await errOf(mk(T1, { startAt: slot(50), durationHours: 3, capacity: 0 })) === "INVALID_CAPACITY");
check("capacity 1.5 -> INVALID_CAPACITY", await errOf(mk(T1, { startAt: slot(50), durationHours: 3, capacity: 1.5 })) === "INVALID_CAPACITY");
check("signup opens 20:30 -> INVALID_SIGNUPOPENSAT (whole hours only)", await errOf(mk(T1, { startAt: "2027-01-20T09:00:00+08:00", durationHours: 3, capacity: 2, signupOpensAt: "2027-01-10T20:30:00+08:00" })) === "INVALID_SIGNUPOPENSAT");
check("signup closes 23:59 -> INVALID_SIGNUPCLOSESAT", await errOf(mk(T1, { startAt: "2027-01-20T09:00:00+08:00", durationHours: 3, capacity: 2, signupClosesAt: "2027-01-19T23:59:00+08:00" })) === "INVALID_SIGNUPCLOSESAT");
check("signup closes after start -> INVALID_SIGNUP_WINDOW", await errOf(mk(T1, { startAt: slot(50), durationHours: 3, capacity: 2, signupClosesAt: hourAt(51) })) === "INVALID_SIGNUP_WINDOW");
check("unknown task -> 404", (await mk("A".repeat(20), { startAt: slot(50), durationHours: 3, capacity: 2 })).status === 404);
// clean up the 09:30 shift created above so later counts stay simple
for (const [k, d] of [...store.entries()]) if (k.startsWith("shifts/") && d.fields.startAt.timestampValue === "2027-01-20T01:30:00.000Z") store.delete(k);
r = await J(await mk(T1, { startAt: slot(50), durationHours: 2, durationMaxHours: 3, capacity: 2, location: "北海岸", note: "8:45 集合" }));
const S1 = r.body.id;
check("create shift -> 201 open, counts 0, timestamps typed", r.status === 201 && shiftDoc(S1)?.status.stringValue === "open" && shiftDoc(S1)?.registeredCount.integerValue === "0" && !!shiftDoc(S1)?.startAt.timestampValue);
check("range 2~3h stored; endAt = start + 3h", shiftDoc(S1)?.durationHours.integerValue === "2" && shiftDoc(S1)?.durationMaxHours.integerValue === "3" &&
  Date.parse(shiftDoc(S1)?.endAt.timestampValue) - Date.parse(shiftDoc(S1)?.startAt.timestampValue) === 3 * HOUR, shiftDoc(S1));

// ---------- visibility ----------
let list = await J(await get(VOLS[0], "/api/shifts"));
check("draft task shifts hidden from volunteers", list.status === 200 && list.body.items.length === 0 && list.body.cancelHours === 24, list.body);
check("register on draft task -> TASK_NOT_PUBLISHED", await errOf(post(VOLS[0], `/api/shifts/${S1}/register`)) === "TASK_NOT_PUBLISHED");
check("publish task", (await post(ADMIN, `/api/admin/tasks/${T1}`, { status: "published" })).status === 200 && !!store.get("tasks/" + T1)?.fields.publishedAt.timestampValue);
list = await J(await get(VOLS[0], "/api/shifts"));
const item = list.body.items[0];
check("published shift visible with remaining/signupState/location/note/duration", item?.id === S1 && item.durationHours === 2 && item.durationMaxHours === 3 && item.remaining === 2 && item.signupState === "open" && item.myStatus === null && item.location === "北海岸" && item.note === "8:45 集合" && item.taskTitle === "12/20 淨灘", item);
check("admin (non-volunteer) can view list", (await get(ADMIN, "/api/shifts")).status === 200);

// ---------- first come first served under concurrency ----------
const regAll = (shiftId: string, who: string[], allowWaitlist: boolean) => Promise.all(who.map(s => J(post(s, `/api/shifts/${shiftId}/register`, { allowWaitlist }) as any)));
const nonvolReg = await J(await post(NONVOL, `/api/shifts/${S1}/register`));
check("non-volunteer register -> NOT_ACTIVE_VOLUNTEER", nonvolReg.body.error === "NOT_ACTIVE_VOLUNTEER");
check("suspended volunteer register -> NOT_ACTIVE_VOLUNTEER", (await J(await post(VOLS[9], `/api/shifts/${S1}/register`))).body.error === "NOT_ACTIVE_VOLUNTEER");
let out = await regAll(S1, VOLS.slice(0, 5), false);
let st = regs(S1);
check("5 race for 2 seats -> exactly 2 active, 3 SHIFT_FULL", out.filter(o => o.status === 201).length === 2 && out.filter(o => o.body.error === "SHIFT_FULL" && o.body.canWaitlist).length === 3 && count(st, "active") === 2 && shiftDoc(S1)?.registeredCount.integerValue === "2", { out, st });
const winners = VOLS.slice(0, 5).filter(s => regDoc(S1, s)?.status.stringValue === "active");
const losers = VOLS.slice(0, 5).filter(s => !winners.includes(s));
check("duplicate register -> ALREADY_REGISTERED", (await J(await post(winners[0], `/api/shifts/${S1}/register`))).body.error === "ALREADY_REGISTERED");
out = await regAll(S1, losers, true);
st = regs(S1);
check("losers join waitlist -> 3 waitlisted, counts consistent", out.every(o => o.body.status === "waitlisted") && count(st, "waitlisted") === 3 && shiftDoc(S1)?.waitlistCount.integerValue === "3" && shiftDoc(S1)?.registeredCount.integerValue === "2", { out, st });
list = await J(await get(winners[0], "/api/shifts"));
check("list shows myStatus active / remaining 0 / waitlistCount 3", list.body.items[0].myStatus === "active" && list.body.items[0].remaining === 0 && list.body.items[0].waitlistCount === 3);
check("waitlisted volunteer sees myStatus waitlisted", (await J(await get(losers[0], "/api/shifts"))).body.items[0].myStatus === "waitlisted");

// ---------- cancel rules ----------
r = await J(await post(winners[0], `/api/shifts/${S1}/cancel`));
check("cancel active >24h before -> ok, seat released", r.body.status === "cancelled" && shiftDoc(S1)?.registeredCount.integerValue === "1");
const cancelled = regDoc(S1, winners[0]);
check("cancelled registration keeps typed timestamps (no string dates)", !!cancelled?.registeredAt?.timestampValue && !!cancelled?.cancelledAt?.timestampValue && !!cancelled?.updatedAt?.timestampValue && cancelled?.status.stringValue === "cancelled", cancelled);
check("seat freed -> waitlist NOT auto-promoted", count(regs(S1), "waitlisted") === 3 && count(regs(S1), "active") === 1);
check("cancel again -> NOT_REGISTERED", (await J(await post(winners[0], `/api/shifts/${S1}/cancel`))).body.error === "NOT_REGISTERED");
r = await J(await post(losers[2], `/api/shifts/${S1}/cancel`));
check("cancel waitlist -> waitlistCount 2", r.body.status === "cancelled" && shiftDoc(S1)?.waitlistCount.integerValue === "2");

// ---------- admin promote / cancel / assign ----------
const act = (shiftId: string, s: string, a: string) => J(post(ADMIN, `/api/admin/shifts/${shiftId}/registrations/${s}/${a}`) as any);
r = await act(S1, losers[0], "promote");
check("promote waitlisted into free seat -> active, counts 2/1", r.body.status === "active" && shiftDoc(S1)?.registeredCount.integerValue === "2" && shiftDoc(S1)?.waitlistCount.integerValue === "1" && regDoc(S1, losers[0])?.managedBy.stringValue === ADMIN);
check("promote when full -> SHIFT_FULL", (await act(S1, losers[1], "promote")).body.error === "SHIFT_FULL");
check("promote non-waitlisted -> NOT_WAITLISTED", (await act(S1, winners[0], "promote")).status === 409);
check("capacity below registered -> CAPACITY_BELOW_REGISTERED", (await J(await post(ADMIN, `/api/admin/shifts/${S1}`, { capacity: 1 }))).body.error === "CAPACITY_BELOW_REGISTERED");
check("raise capacity to 3", (await post(ADMIN, `/api/admin/shifts/${S1}`, { capacity: 3 })).status === 200 && shiftDoc(S1)?.capacity.integerValue === "3");
check("promote after capacity raise -> active", (await act(S1, losers[1], "promote")).body.status === "active" && shiftDoc(S1)?.waitlistCount.integerValue === "0");
const assign = (shiftId: string, v: string) => J(post(ADMIN, `/api/admin/shifts/${shiftId}/assign`, { volunteerId: v }) as any);
check("assign when full -> SHIFT_FULL", (await assign(S1, VOLS[6])).body.error === "SHIFT_FULL");
check("admin cancel active (any time) -> seat freed", (await act(S1, losers[1], "cancel")).body.status === "cancelled" && shiftDoc(S1)?.registeredCount.integerValue === "2");
check("assign suspended -> NOT_ACTIVE_VOLUNTEER", (await assign(S1, VOLS[9])).body.error === "NOT_ACTIVE_VOLUNTEER");
check("assign already active -> ALREADY_REGISTERED", (await assign(S1, winners[1])).body.error === "ALREADY_REGISTERED");
r = await assign(S1, VOLS[6]);
check("assign volunteer -> active, source admin, counts 3", r.status === 201 && regDoc(S1, VOLS[6])?.source.stringValue === "admin" && shiftDoc(S1)?.registeredCount.integerValue === "3");
check("assign bad volunteerId -> 400", (await J(await post(ADMIN, `/api/admin/shifts/${S1}/assign`, { volunteerId: "../x" }))).status === 400);
check("re-register after cancel works (if seat)", (await post(ADMIN, `/api/admin/shifts/${S1}`, { capacity: 4 })).status === 200 && (await J(await post(winners[0], `/api/shifts/${S1}/register`))).body.status === "active");
const rl = await J(await get(ADMIN, `/api/admin/shifts/${S1}/registrations`));
const ordered = rl.body.items.map((i: any) => i.status);
check("admin registration list ordered active > waitlisted > cancelled, with names", ordered.indexOf("cancelled") > ordered.lastIndexOf("active") && rl.body.items.every((i: any) => i.realName.startsWith("志工")) && rl.body.shift.capacity === 4, rl.body);
const vl = await J(await get(ADMIN, "/api/admin/volunteers"));
check("admin volunteer picker lists only active (9)", vl.body.items.length === 9 && !vl.body.items.some((v: any) => v.realName === "停權者"));
check("invariant: registeredCount == active regs, waitlistCount == waitlisted regs", Number(shiftDoc(S1)?.registeredCount.integerValue) === count(regs(S1), "active") && Number(shiftDoc(S1)?.waitlistCount.integerValue) === count(regs(S1), "waitlisted"));

// ---------- time windows ----------
r = await J(await mk(T1, { startAt: slot(10), durationHours: 2, capacity: 5 }));
const S2 = r.body.id;
check("register for shift starting in 10h ok", (await J(await post(VOLS[0], `/api/shifts/${S2}/register`))).body.status === "active");
check("cancel within 24h -> CANCEL_DEADLINE_PASSED", (await J(await post(VOLS[0], `/api/shifts/${S2}/cancel`))).body.error === "CANCEL_DEADLINE_PASSED");
const l2 = (await J(await get(VOLS[0], "/api/shifts"))).body.items.find((i: any) => i.id === S2);
check("list cancelDeadline = start - 24h", Date.parse(l2.cancelDeadline) === Date.parse(l2.startAt) - 24 * 3600e3);
check("admin can still cancel within 24h", (await act(S2, VOLS[0], "cancel")).body.status === "cancelled");
r = await J(await mk(T1, { startAt: slot(100), durationHours: 2, capacity: 5, signupOpensAt: hourAt(48) }));
check("signup not yet open -> SIGNUP_NOT_OPEN + state not_yet", (await J(await post(VOLS[0], `/api/shifts/${r.body.id}/register`))).body.error === "SIGNUP_NOT_OPEN" && (await J(await get(VOLS[0], "/api/shifts"))).body.items.find((i: any) => i.id === r.body.id).signupState === "not_yet");
r = await J(await mk(T1, { startAt: slot(100), durationHours: 2, capacity: 5, signupClosesAt: hourAt(1) }));
const S4 = r.body.id;
check("set signup close to the current whole hour", (await post(ADMIN, `/api/admin/shifts/${S4}`, { signupClosesAt: new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString() })).status === 200);
check("signup closed -> SIGNUP_CLOSED", (await J(await post(VOLS[0], `/api/shifts/${S4}/register`))).body.error === "SIGNUP_CLOSED");
check("clear signup window with null -> open again", (await post(ADMIN, `/api/admin/shifts/${S4}`, { signupClosesAt: null })).status === 200 && (await J(await post(VOLS[0], `/api/shifts/${S4}/register`))).body.status === "active");
check("shift closed -> SHIFT_NOT_OPEN", (await post(ADMIN, `/api/admin/shifts/${S4}`, { status: "closed" })).status === 200 && (await J(await post(VOLS[1], `/api/shifts/${S4}/register`))).body.error === "SHIFT_NOT_OPEN");
const past = await J(await mk(T1, { startAt: slot(-1.5), durationHours: 3, capacity: 5 }));
check("shift already started -> SHIFT_STARTED", (await J(await post(VOLS[0], `/api/shifts/${past.body.id}/register`))).body.error === "SHIFT_STARTED");
check("cancelled shift hidden from others but shown to registered", await (async () => {
  await post(ADMIN, `/api/admin/shifts/${S4}`, { status: "cancelled" });
  const mine = (await J(await get(VOLS[0], "/api/shifts"))).body.items.find((i: any) => i.id === S4);
  const other = (await J(await get(VOLS[1], "/api/shifts"))).body.items.find((i: any) => i.id === S4);
  return mine?.status === "cancelled" && mine?.myStatus === "active" && !other;
})());
check("assign on cancelled shift -> SHIFT_CANCELLED", (await assign(S4, VOLS[2])).body.error === "SHIFT_CANCELLED");
check("task closed -> TASK_NOT_PUBLISHED and hidden", (await post(ADMIN, `/api/admin/tasks/${T1}`, { status: "closed" })).status === 200 && (await J(await post(VOLS[5], `/api/shifts/${S1}/register`))).body.error === "TASK_NOT_PUBLISHED");
await post(ADMIN, `/api/admin/tasks/${T1}`, { status: "published" });

// ---------- admin lists ----------
const tl = await J(await get(ADMIN, "/api/admin/tasks"));
check("task list with upcoming shift count", tl.body.items[0].id === T1 && tl.body.items[0].upcomingShifts >= 4, tl.body);
{
  const nowMs = Date.now();
  const up = [...store.entries()].filter(([k]) => k.startsWith("shifts/")).map(([, d]) => d.fields).filter(f => f.taskId?.stringValue === T1 && f.status.stringValue !== "cancelled" && Date.parse(f.endAt.timestampValue) >= nowMs);
  const t = tl.body.items.find((i: any) => i.id === T1);
  const sum = (k: string) => up.reduce((a, f) => a + Number(f[k].integerValue), 0);
  const next = Math.min(...up.map(f => Date.parse(f.startAt.timestampValue)));
  check("task list summary: next shift, registered/capacity/waitlist totals (R12)", t.upcomingShifts === up.length && Date.parse(t.nextShiftAt) === next &&
    t.registeredTotal === sum("registeredCount") && t.capacityTotal === sum("capacity") && t.waitlistTotal === sum("waitlistCount"), { t, n: up.length });
  const empty = await J(await post(ADMIN, "/api/admin/tasks", { title: "沒有班次" }));
  const e = (await J(await get(ADMIN, "/api/admin/tasks"))).body.items.find((i: any) => i.id === empty.body.id);
  check("task without shifts: nextShiftAt null, totals 0", e.nextShiftAt === null && e.upcomingShifts === 0 && e.registeredTotal === 0 && e.capacityTotal === 0);
}
const sl = await J(await get(ADMIN, `/api/admin/tasks/${T1}/shifts`));
check("task shift list sorted by start", sl.body.items.length === 5 && sl.body.items.every((x: any, i: number, a: any[]) => i === 0 || Date.parse(a[i - 1].startAt) <= Date.parse(x.startAt)));

// ---------- duration updates ----------
check("update to single duration (max null) -> endAt = start + 2h", (await post(ADMIN, `/api/admin/shifts/${S1}`, { durationMaxHours: null })).status === 200 &&
  shiftDoc(S1)?.durationMaxHours.nullValue === null && Date.parse(shiftDoc(S1)?.endAt.timestampValue) - Date.parse(shiftDoc(S1)?.startAt.timestampValue) === 2 * HOUR);
const newStart = slot(60);
check("update start time -> endAt follows", (await post(ADMIN, `/api/admin/shifts/${S1}`, { startAt: newStart, durationHours: 4 })).status === 200 &&
  Date.parse(shiftDoc(S1)?.endAt.timestampValue) === Date.parse(newStart) + 4 * HOUR);
check("update range with max below min -> INVALID_DURATION", await errOf(post(ADMIN, `/api/admin/shifts/${S1}`, { durationMaxHours: 3 })) === "INVALID_DURATION");
check("update start to 10:10 -> INVALID_STARTAT", await errOf(post(ADMIN, `/api/admin/shifts/${S1}`, { startAt: "2027-01-20T10:10:00+08:00" })) === "INVALID_STARTAT");
check("update capacity only keeps stored duration", (await post(ADMIN, `/api/admin/shifts/${S1}`, { capacity: 6 })).status === 200 && shiftDoc(S1)?.durationHours.integerValue === "4");
// legacy shift created before R11: no duration fields, odd minutes
const LEG = "L".repeat(20);
const legStart = new Date(Math.floor(Date.now() / HOUR) * HOUR + 70 * HOUR + 25 * 60e3);
store.set("shifts/" + LEG, { v: 1, ut: "legacy", fields: {
  taskId: { stringValue: T1 }, startAt: { timestampValue: legStart.toISOString() }, endAt: { timestampValue: new Date(legStart.getTime() + 3 * HOUR).toISOString() },
  capacity: { integerValue: "5" }, registeredCount: { integerValue: "0" }, waitlistCount: { integerValue: "0" }, status: { stringValue: "open" },
  location: { stringValue: "" }, note: { stringValue: "" }, signupOpensAt: { nullValue: null }, signupClosesAt: { nullValue: null } } });
const legView = (await J(await get(VOLS[3], "/api/shifts"))).body.items.find((i: any) => i.id === LEG);
check("legacy shift shows derived 3h duration", legView?.durationHours === 3 && legView?.durationMaxHours === null, legView);
check("legacy shift capacity edit works", (await post(ADMIN, `/api/admin/shifts/${LEG}`, { capacity: 7 })).status === 200 && shiftDoc(LEG)?.capacity.integerValue === "7");
check("legacy shift duration edit writes duration + endAt", (await post(ADMIN, `/api/admin/shifts/${LEG}`, { durationHours: 2 })).status === 200 &&
  shiftDoc(LEG)?.durationHours.integerValue === "2" && Date.parse(shiftDoc(LEG)?.endAt.timestampValue) === legStart.getTime() + 2 * HOUR);
check("volunteer registers on legacy shift", (await J(await post(VOLS[3], `/api/shifts/${LEG}/register`))).body.status === "active");

// ---------- copy task ----------
r = await J(await post(ADMIN, "/api/admin/tasks", { title: "1月淨灘", description: "帶手套", location: "白沙灣", status: "published" }));
const TC = r.body.id;
const c1 = "2027-03-06T09:00:00+08:00", c2 = "2027-03-07T13:30:00+08:00", c3 = "2027-03-08T09:00:00+08:00";
const sc1 = (await J(await mk(TC, { startAt: c1, durationHours: 3, capacity: 10, signupOpensAt: "2027-02-20T20:00:00+08:00", signupClosesAt: "2027-03-05T22:00:00+08:00", note: "8:45 集合" }))).body.id;
await mk(TC, { startAt: c2, durationHours: 2, durationMaxHours: 4, capacity: 5 });
const sc3 = (await J(await mk(TC, { startAt: c3, durationHours: 1, capacity: 5 }))).body.id;
await post(ADMIN, `/api/admin/shifts/${sc3}`, { status: "cancelled" });
await post(ADMIN, `/api/admin/shifts/${sc1}/assign`, { volunteerId: VOLS[4] });
check("volunteer cannot copy -> 403", (await post(VOLS[0], `/api/admin/tasks/${TC}/copy`, { startDate: "2027-04-03" })).status === 403);
check("copy without date -> INVALID_START_DATE", await errOf(post(ADMIN, `/api/admin/tasks/${TC}/copy`, {})) === "INVALID_START_DATE");
check("copy to 2027-02-30 -> INVALID_START_DATE", await errOf(post(ADMIN, `/api/admin/tasks/${TC}/copy`, { startDate: "2027-02-30" })) === "INVALID_START_DATE");
check("copy to yesterday -> START_DATE_IN_PAST", await errOf(post(ADMIN, `/api/admin/tasks/${TC}/copy`, { startDate: taipeiDate(Date.now() - 24 * HOUR) })) === "START_DATE_IN_PAST");
check("copy with empty title -> INVALID_TITLE", await errOf(post(ADMIN, `/api/admin/tasks/${TC}/copy`, { startDate: "2027-04-03", title: " " })) === "INVALID_TITLE");
r = await J(await post(ADMIN, `/api/admin/tasks/${TC}/copy`, { startDate: "2027-04-03", title: "4月淨灘" }));
const TN = r.body.id;
const newTask = store.get("tasks/" + TN)?.fields;
check("copy -> 201 new draft task with title/description/copiedFrom", r.status === 201 && r.body.shifts === 2 && newTask?.status.stringValue === "draft" &&
  newTask?.title.stringValue === "4月淨灘" && newTask?.description.stringValue === "帶手套" && newTask?.copiedFrom.stringValue === TC, { body: r.body, newTask });
const copied = [...store.entries()].filter(([k, d]) => k.startsWith("shifts/") && d.fields.taskId.stringValue === TN).map(([, d]) => d.fields)
  .sort((a, b) => Date.parse(a.startAt.timestampValue) - Date.parse(b.startAt.timestampValue));
check("copied shifts: cancelled skipped, moved 28 days, same time of day", copied.length === 2 &&
  copied[0].startAt.timestampValue === new Date("2027-04-03T09:00:00+08:00").toISOString() &&
  copied[1].startAt.timestampValue === new Date("2027-04-04T13:30:00+08:00").toISOString(), copied.map(c => c.startAt));
check("copied shifts: counts reset, open, durations & note kept", copied.every(c => c.registeredCount.integerValue === "0" && c.waitlistCount.integerValue === "0" && c.status.stringValue === "open") &&
  copied[0].note.stringValue === "8:45 集合" && copied[1].durationHours.integerValue === "2" && copied[1].durationMaxHours.integerValue === "4" &&
  Date.parse(copied[1].endAt.timestampValue) - Date.parse(copied[1].startAt.timestampValue) === 4 * HOUR);
check("copied signup window moved by same offset", copied[0].signupOpensAt.timestampValue === new Date("2027-03-20T20:00:00+08:00").toISOString() &&
  copied[0].signupClosesAt.timestampValue === new Date("2027-04-02T22:00:00+08:00").toISOString());
check("copy has no registrations; source untouched", ![...store.keys()].some(k => k.startsWith("registrations/") && copied.length && k.includes(TN)) &&
  store.get("tasks/" + TC)?.fields.title.stringValue === "1月淨灘" && shiftDoc(sc1)?.registeredCount.integerValue === "1");
check("copied draft hidden from volunteers", !(await J(await get(VOLS[0], "/api/shifts"))).body.items.some((i: any) => i.taskId === TN));
check("audit task_copy written", [...store.entries()].some(([k, d]) => k.startsWith("auditLogs/") && d.fields.action.stringValue === "task_copy" && d.fields.target.stringValue === "tasks/" + TN));
r = await J(await post(ADMIN, "/api/admin/tasks", { title: "空任務" }));
check("copy task with no shifts needs no date", (await J(await post(ADMIN, `/api/admin/tasks/${r.body.id}/copy`, {}))).status === 201);
check("task edit title/description", (await post(ADMIN, `/api/admin/tasks/${TN}`, { title: "4月淨灘（改）", description: "" })).status === 200 &&
  store.get("tasks/" + TN)?.fields.title.stringValue === "4月淨灘（改）");

// ---------- R13: attendance, service records, delete ----------
r = await J(await post(ADMIN, "/api/admin/tasks", { title: "出勤測試", status: "published" }));
const TA = r.body.id;
const SAT = (await J(await mk(TA, { startAt: slot(30), durationHours: 3, durationMaxHours: 4, capacity: 5 }))).body.id;
for (const v of VOLS.slice(0, 3)) await post(v, `/api/shifts/${SAT}/register`);
const att = (v: string, body: unknown, who = ADMIN) => J(post(who, `/api/admin/shifts/${SAT}/registrations/${v}/attendance`, body) as any);
check("attendance before shift start -> ATTENDANCE_TOO_EARLY", (await att(VOLS[0], { attendance: "present" })).body.error === "ATTENDANCE_TOO_EARLY");
store.get("shifts/" + SAT)!.fields.startAt = { timestampValue: new Date(Math.floor(Date.now() / 1800e3) * 1800e3 - 2 * HOUR).toISOString() };
check("volunteer cannot mark attendance -> 403", (await att(VOLS[0], { attendance: "present" }, VOLS[0])).status === 403);
r = await att(VOLS[0], { attendance: "present" });
check("present with default hours = upper bound of 3~4h (R19)", r.body.attendance === "present" && r.body.serviceHours === 4 && regDoc(SAT, VOLS[0])?.serviceHours.integerValue === "4" &&
  !!regDoc(SAT, VOLS[0])?.attendanceAt.timestampValue && regDoc(SAT, VOLS[0])?.attendanceBy.stringValue === ADMIN, r.body);
r = await att(VOLS[1], { attendance: "present", hours: 2 });
check("present with 2 hours (R20: whole hours 1～8)", r.body.serviceHours === 2 && regDoc(SAT, VOLS[1])?.serviceHours.integerValue === "2", regDoc(SAT, VOLS[1]));
check("invalid hours 0.3 / 1.5 / 9 / 25 / 0 / '2' -> INVALID_HOURS", (await att(VOLS[1], { attendance: "present", hours: 0.3 })).body.error === "INVALID_HOURS" &&
  (await att(VOLS[1], { attendance: "present", hours: 1.5 })).body.error === "INVALID_HOURS" && (await att(VOLS[1], { attendance: "present", hours: 9 })).body.error === "INVALID_HOURS" &&
  (await att(VOLS[1], { attendance: "present", hours: 25 })).body.error === "INVALID_HOURS" && (await att(VOLS[1], { attendance: "present", hours: 0 })).body.error === "INVALID_HOURS" &&
  (await att(VOLS[1], { attendance: "present", hours: "2" })).body.error === "INVALID_HOURS");
check("invalid attendance value -> INVALID_ATTENDANCE", (await att(VOLS[1], { attendance: "late" })).body.error === "INVALID_ATTENDANCE");
r = await att(VOLS[2], { attendance: "absent", hours: 3 });
check("absent -> no hours", r.body.attendance === "absent" && r.body.serviceHours === null && regDoc(SAT, VOLS[2])?.serviceHours.nullValue === null);
check("not registered -> NOT_REGISTERED", (await att(VOLS[5], { attendance: "present" })).body.error === "NOT_REGISTERED");
let rr = await J(await get(ADMIN, `/api/admin/shifts/${SAT}/registrations`));
const byVol = (id: string) => rr.body.items.find((i: any) => i.volunteerId === id);
check("roster shows attendance/hours and shift.started/defaultHours", byVol(VOLS[0]).attendance === "present" && byVol(VOLS[0]).serviceHours === 4 &&
  byVol(VOLS[1]).serviceHours === 2 && byVol(VOLS[2]).attendance === "absent" && rr.body.shift.started === true && rr.body.shift.defaultHours === 4, rr.body);
let rec = await J(await get(VOLS[1], "/api/shifts/records"));
check("my records: started shifts only, totals", rec.status === 200 && rec.body.presentCount === 1 && rec.body.totalHours === 2 &&
  rec.body.items.length === 1 && rec.body.items[0].taskTitle === "出勤測試" && rec.body.items[0].attendance === "present" && rec.body.items[0].durationMaxHours === 4, rec.body);
check("records need login", (await call("GET", "/api/shifts/records")).status === 401);
check("records for volunteer with future shifts only -> empty", (await J(await get(VOLS[3], "/api/shifts/records"))).body.items.every((i: any) => Date.parse(i.startAt) <= Date.now()));
check("admin cancel clears attendance", (await act(SAT, VOLS[1], "cancel")).body.status === "cancelled" && regDoc(SAT, VOLS[1])?.attendance.nullValue === null &&
  regDoc(SAT, VOLS[1])?.serviceHours.nullValue === null && (await J(await get(VOLS[1], "/api/shifts/records"))).body.presentCount === 0);
check("attendance on cancelled registration -> NOT_REGISTERED", (await att(VOLS[1], { attendance: "present" })).body.error === "NOT_REGISTERED");
check("clear attendance with null", (await att(VOLS[0], { attendance: null })).body.attendance === null && regDoc(SAT, VOLS[0])?.attendance.nullValue === null);
await att(VOLS[0], { attendance: "present" });
check("audit attendance_mark written", [...store.entries()].filter(([k, d]) => k.startsWith("auditLogs/") && d.fields.action.stringValue === "attendance_mark").length >= 5);

// delete
check("volunteer cannot delete -> 403", (await post(VOLS[0], `/api/admin/shifts/${SAT}/delete`)).status === 403);
check("delete shift with registrations -> HAS_REGISTRATIONS", (await J(await post(ADMIN, `/api/admin/shifts/${SAT}/delete`))).body.error === "HAS_REGISTRATIONS");
check("delete task with registrations -> HAS_REGISTRATIONS", (await J(await post(ADMIN, `/api/admin/tasks/${TA}/delete`))).body.error === "HAS_REGISTRATIONS");
const SD = (await J(await mk(TA, { startAt: slot(40), durationHours: 2, capacity: 5 }))).body.id;
await post(VOLS[6], `/api/shifts/${SD}/register`);
await post(VOLS[6], `/api/shifts/${SD}/cancel`);
r = await J(await post(ADMIN, `/api/admin/shifts/${SD}/delete`));
check("delete shift with only cancelled registrations -> removed with its registrations", r.body.deleted === true && !store.has("shifts/" + SD) && !regDoc(SD, VOLS[6]) &&
  [...store.values()].some(d => d.fields.action?.stringValue === "shift_delete"), r.body);
check("delete missing shift -> 404", (await post(ADMIN, `/api/admin/shifts/${SD}/delete`)).status === 404);
r = await J(await post(ADMIN, "/api/admin/tasks", { title: "測試資料", status: "published" }));
const TD = r.body.id;
const SD1 = (await J(await mk(TD, { startAt: slot(50), durationHours: 2, capacity: 5 }))).body.id;
const SD2 = (await J(await mk(TD, { startAt: slot(60), durationHours: 2, capacity: 5 }))).body.id;
check("delete published task -> UNPUBLISH_BEFORE_DELETE", (await J(await post(ADMIN, `/api/admin/tasks/${TD}/delete`))).body.error === "UNPUBLISH_BEFORE_DELETE");
await post(ADMIN, `/api/admin/tasks/${TD}`, { status: "draft" });
r = await J(await post(ADMIN, `/api/admin/tasks/${TD}/delete`));
check("delete draft task -> task and shifts removed", r.body.deleted === true && r.body.shifts === 2 && !store.has("tasks/" + TD) && !store.has("shifts/" + SD1) && !store.has("shifts/" + SD2), r.body);

// ---------- heavier contention with injected aborts ----------
r = await J(await mk(T1, { startAt: slot(80), durationHours: 2, capacity: 3 }));
const S5 = r.body.id; abortRate = 0.3;
out = await regAll(S5, VOLS.slice(0, 9), true);
abortRate = 0;
st = regs(S5);
const busy = out.filter(o => o.status === 503).length;
check("9 concurrent (30% injected aborts): active <= 3, counts match docs", count(st, "active") <= 3 && Number(shiftDoc(S5)?.registeredCount.integerValue) === count(st, "active") && Number(shiftDoc(S5)?.waitlistCount.integerValue) === count(st, "waitlisted") && count(st, "active") + count(st, "waitlisted") + busy === 9, { st, busy, out: out.map(o => o.status) });
console.log(`contention: active ${count(st, "active")}, waitlisted ${count(st, "waitlisted")}, busy(503) ${busy}`);
await J(await post(VOLS[0], `/api/shifts/${S5}/cancel`).catch(() => new Response("{}")));
let maxSub = 0;
for (let i = 0; i < 3; i++) { const vr = await post(VOLS[7], `/api/shifts/${S1}/register`, { allowWaitlist: true }); maxSub = Math.max(maxSub, sub); await post(VOLS[7], `/api/shifts/${S1}/cancel`); maxSub = Math.max(maxSub, sub); void vr; }
check("subrequests per register/cancel <= 15", maxSub <= 15, { maxSub });
console.log("max subrequests:", maxSub);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
