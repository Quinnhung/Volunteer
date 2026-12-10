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





// ================================================================ R20 setup: more volunteers for the concurrency test
const EXTRA: string[] = [];
for (let i = 0; i < 10; i++) {
  const id = "U" + String(i).padStart(2, "0") + "e".repeat(30);
  acct[id] = { ck: await login(id, "志工" + i), cs: "" };
  set("volunteers/" + id, { status: "active", realName: "志工" + i, displayName: "v" + i, approvedAt: new Date() });
  acct[id].cs = ((await (await call("GET", "/api/me", { Cookie: acct[id].ck })).json()) as any).csrfToken;
  EXTRA.push(id);
}
const HOUR = 3600_000, DAY = 86400_000;
const nowMs = Date.now();
const half = (ms: number) => Math.floor(ms / 1800e3) * 1800e3;
const at = (ms: number) => new Date(ms).toISOString();
const twDate = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const tw = (date: string, time: string) => `${date}T${time}:00+08:00`;
const D3 = twDate(nowMs + 3 * DAY), D4 = twDate(nowMs + 4 * DAY), D5 = twDate(nowMs + 5 * DAY);
const shiftDoc = (id: string) => store.get("shifts/" + id)?.fields;
const regDoc = (shiftId: string, who: string) => store.get("registrations/" + shiftId + "__" + who)?.fields;
const shiftsOfTask = (taskId: string) => [...store.entries()].filter(([p, d]) => p.startsWith("shifts/") && d.fields.taskId?.stringValue === taskId).map(([p]) => p.slice(7));
const errOf = async (p: Promise<Response>) => (await J(p)).body.error;

// ================================================================ R20: whole hours 1～8
const FT = (await J(post(ADM, "/api/admin/tasks", { title: "固定任務" }))).body.id;
check("fixed task created with kind fixed", store.get("tasks/" + FT)?.fields.kind.stringValue === "fixed");
check("shift length 9 / range up to 9 -> INVALID_DURATION; 8 ok",
  await errOf(post(ADM, `/api/admin/tasks/${FT}/shifts`, { startAt: tw(D3, "08:00"), durationHours: 9, capacity: 2 })) === "INVALID_DURATION" &&
  await errOf(post(ADM, `/api/admin/tasks/${FT}/shifts`, { startAt: tw(D3, "08:00"), durationHours: 2, durationMaxHours: 9, capacity: 2 })) === "INVALID_DURATION" &&
  (await post(ADM, `/api/admin/tasks/${FT}/shifts`, { startAt: tw(D3, "08:00"), durationHours: 8, capacity: 2 })).status === 201);
check("batch length 9 -> INVALID_DURATION", await errOf(post(ADM, `/api/admin/tasks/${FT}/shifts/batch`, { startAts: [tw(D4, "08:00")], durationHours: 9, capacity: 2 })) === "INVALID_DURATION");

// ================================================================ R20: flexible tasks
const mkTask = (body: Record<string, unknown>) => post(ADM, "/api/admin/tasks", { title: "彈性", ...body });
check("flexible task validation", await errOf(mkTask({ kind: "weekly" })) === "INVALID_KIND" &&
  await errOf(mkTask({ kind: "flexible", minHours: 1, maxHours: 3 })) === "INVALID_TOTAL_CAPACITY" &&
  await errOf(mkTask({ kind: "flexible", totalCapacity: 0, minHours: 1, maxHours: 3 })) === "INVALID_TOTAL_CAPACITY" &&
  await errOf(mkTask({ kind: "flexible", totalCapacity: 5, minHours: 3, maxHours: 2 })) === "INVALID_HOURS" &&
  await errOf(mkTask({ kind: "flexible", totalCapacity: 5, minHours: 1, maxHours: 9 })) === "INVALID_HOURS" &&
  await errOf(mkTask({ kind: "flexible", totalCapacity: 5, minHours: 1.5, maxHours: 3 })) === "INVALID_HOURS");
const X = (await J(mkTask({ title: "堆肥及咖啡渣作業", kind: "flexible", totalCapacity: 3, minHours: 1, maxHours: 3 }))).body.id;
const xt = store.get("tasks/" + X)!.fields;
check("flexible task stored: kind, total 3, hours 1～3", xt.kind.stringValue === "flexible" && xt.totalCapacity.integerValue === "3" && xt.minHours.integerValue === "1" && xt.maxHours.integerValue === "3");
check("kind cannot change -> KIND_LOCKED", await errOf(post(ADM, `/api/admin/tasks/${X}`, { kind: "fixed" })) === "KIND_LOCKED" && await errOf(post(ADM, `/api/admin/tasks/${FT}`, { kind: "flexible" })) === "KIND_LOCKED");

// slots
const slot = (body: Record<string, unknown>) => post(ADM, `/api/admin/tasks/${X}/shifts`, body);
check("slot validation: shorter than min hours, end not on half hour, limit 0",
  await errOf(slot({ startAt: tw(D3, "11:30"), endAt: tw(D3, "12:00") })) === "INVALID_SLOT" &&
  await errOf(slot({ startAt: tw(D3, "08:30"), endAt: tw(D3, "12:10") })) === "INVALID_ENDAT" &&
  await errOf(slot({ startAt: tw(D3, "08:30"), endAt: tw(D3, "12:00"), capacity: 0 })) === "INVALID_CAPACITY" &&
  await errOf(slot({ startAt: tw(D3, "06:00"), endAt: tw(D3, "18:30") })) === "INVALID_SLOT");
const A1 = (await J(slot({ startAt: tw(D3, "08:30"), endAt: tw(D3, "12:00"), capacity: null, note: "可自行安排到廠時間" }))).body.id;
const a1 = shiftDoc(A1)!;
check("slot stored: flexible, hours from task, no limit", a1.flexible.booleanValue === true && a1.durationHours.integerValue === "1" && a1.durationMaxHours.integerValue === "3" &&
  a1.capacity.nullValue === null && a1.endAt.timestampValue === new Date(tw(D3, "12:00")).toISOString(), a1);
const bb = await J(post(ADM, `/api/admin/tasks/${X}/shifts/batch`, { slots: [D4, D5].flatMap(d => [{ startAt: tw(d, "08:30"), endAt: tw(d, "12:00") }, { startAt: tw(d, "15:00"), endAt: tw(d, "17:00") }]), capacity: 1 }));
check("batch slots: 4 created with limit 1", bb.status === 201 && bb.body.created === 4 && shiftsOfTask(X).length === 5 &&
  shiftsOfTask(X).filter(id => shiftDoc(id)!.capacity.integerValue === "1").length === 4);
check("batch slots validation", await errOf(post(ADM, `/api/admin/tasks/${X}/shifts/batch`, { slots: [] })) === "INVALID_SLOTS" &&
  await errOf(post(ADM, `/api/admin/tasks/${X}/shifts/batch`, { slots: [{ startAt: tw(D3, "15:00"), endAt: tw(D3, "17:00") }, { startAt: tw(D3, "15:00"), endAt: tw(D3, "18:00") }] })) === "DUPLICATE_STARTAT" &&
  await errOf(post(ADM, `/api/admin/tasks/${X}/shifts/batch`, { startAts: [tw(D3, "15:00")], durationHours: 2, capacity: 2 })) === "INVALID_SLOTS" && shiftsOfTask(X).length === 5);
const byStart = (date: string, time: string) => shiftsOfTask(X).find(id => shiftDoc(id)!.startAt.timestampValue === new Date(tw(date, time)).toISOString())!;
const B1 = byStart(D4, "08:30"), B2 = byStart(D4, "15:00"), C1 = byStart(D5, "08:30");
await post(ADM, `/api/admin/tasks/${X}`, { status: "published" });

// sign up with own start time
const reg = (who: string, shiftId: string, body: Record<string, unknown> = {}) => J(post(who, `/api/shifts/${shiftId}/register`, body));
check("start time must be on the half hour and leave the minimum hours", (await reg(V1, A1, { startAt: tw(D3, "09:15") })).body.error === "INVALID_START_TIME" &&
  (await reg(V1, A1, { startAt: tw(D3, "11:30") })).body.error === "START_OUTSIDE_SLOT" && (await reg(V1, A1, { startAt: tw(D3, "08:00") })).body.error === "START_OUTSIDE_SLOT");
let r = await reg(V1, A1, { startAt: tw(D3, "09:30") });
check("register with own start 09:30", r.status === 201 && r.body.status === "active" && regDoc(A1, V1)!.startAt.timestampValue === new Date(tw(D3, "09:30")).toISOString(), r);
r = await reg(V2, A1);
check("no start time -> earliest arrival", r.status === 201 && regDoc(A1, V2)!.startAt.timestampValue === new Date(tw(D3, "08:30")).toISOString());
let vl = (await J(get(V1, "/api/shifts"))).body.items;
const va1 = vl.find((i: any) => i.id === A1);
check("volunteer view: kind, task total 3 remaining 1, my start, latest start 11:00, cancel deadline from own start", va1.kind === "flexible" && va1.taskCapacity === 3 && va1.taskRemaining === 1 &&
  va1.remaining === 1 && va1.capacity === null && Date.parse(va1.myStartAt) === Date.parse(tw(D3, "09:30")) && Date.parse(va1.latestStartAt) === Date.parse(tw(D3, "11:00")) &&
  Date.parse(va1.cancelDeadline) === Date.parse(tw(D3, "09:30")) - 24 * HOUR, va1);
check("slot limit 1: second person -> SHIFT_FULL", (await reg(V1, B1)).status === 201 && (await reg(V2, B1)).body.error === "SHIFT_FULL");
// total 3 reached (A1: V1, V2; B1: V1)
r = await reg(EXTRA[0], C1);
check("task total reached -> SHIFT_FULL with taskFull, then waitlist", r.body.error === "SHIFT_FULL" && r.body.taskFull === true && r.body.canWaitlist === true &&
  (await reg(EXTRA[0], C1, { allowWaitlist: true, startAt: tw(D5, "10:00") })).body.status === "waitlisted" && regDoc(C1, EXTRA[0])!.startAt.timestampValue === new Date(tw(D5, "10:00")).toISOString());
vl = (await J(get(EXTRA[1], "/api/shifts"))).body.items;
check("full task: every slot shows remaining 0", vl.filter((i: any) => i.taskId === X).every((i: any) => i.remaining === 0 && i.taskRemaining === 0));
// promote / assign check both levels
const act = (shiftId: string, who: string, a: string) => J(post(ADM, `/api/admin/shifts/${shiftId}/registrations/${who}/${a}`));
check("promote while task full -> TASK_FULL; assign -> TASK_FULL", (await act(C1, EXTRA[0], "promote")).body.error === "TASK_FULL" &&
  (await J(post(ADM, `/api/admin/shifts/${B2}/assign`, { volunteerId: EXTRA[1] }))).body.error === "TASK_FULL");
check("volunteer cancels -> place freed; promote works", (await J(post(V2, `/api/shifts/${A1}/cancel`))).body.status === "cancelled" &&
  (await act(C1, EXTRA[0], "promote")).body.status === "active" && shiftDoc(C1)!.registeredCount.integerValue === "1");
check("admin cancel frees a place; assign gets the earliest start", (await act(B1, V1, "cancel")).body.status === "cancelled" &&
  (await J(post(ADM, `/api/admin/shifts/${B2}/assign`, { volunteerId: EXTRA[1] }))).body.status === "active" &&
  regDoc(B2, EXTRA[1])!.startAt.timestampValue === new Date(tw(D4, "15:00")).toISOString());
check("promote on a full slot -> SHIFT_FULL", (await reg(EXTRA[2], B2, { allowWaitlist: true })).body.status === "waitlisted" &&
  (await J(post(ADM, `/api/admin/tasks/${X}`, { totalCapacity: 10 }))).status === 200 && (await act(B2, EXTRA[2], "promote")).body.error === "SHIFT_FULL");
r = await reg(EXTRA[3], B2);
check("slot full while the task total has room -> SHIFT_FULL with taskFull false", r.body.error === "SHIFT_FULL" && r.body.taskFull === false, r);

// change own start time
const start = (who: string, shiftId: string, startAt: unknown) => J(post(who, `/api/shifts/${shiftId}/start`, { startAt }));
r = await start(V1, A1, tw(D3, "10:30"));
check("volunteer changes start (more than 24h away)", r.status === 200 && regDoc(A1, V1)!.startAt.timestampValue === new Date(tw(D3, "10:30")).toISOString() && audits("registration_start_change") === 1, r);
check("change validation: outside slot / missing / fixed shift / not registered",
  (await start(V1, A1, tw(D3, "11:30"))).body.error === "START_OUTSIDE_SLOT" && (await start(V1, A1, null)).body.error === "INVALID_START_TIME" &&
  (await start(EXTRA[3], A1, tw(D3, "09:00"))).body.error === "NOT_REGISTERED" &&
  (await start(V1, shiftsOfTask(FT)[0], tw(D3, "09:00"))).body.error === "NOT_FLEXIBLE");
// a slot starting soon: within 24 hours
const soonStart = half(nowMs + 10 * HOUR);
const S = (await J(slot({ startAt: at(soonStart), endAt: at(soonStart + 4 * HOUR) }))).body.id;
await reg(EXTRA[4], S);
check("within 24 hours: volunteer cannot change; admin can", (await start(EXTRA[4], S, at(soonStart + HOUR))).body.error === "CHANGE_DEADLINE_PASSED" &&
  (await J(post(ADM, `/api/admin/shifts/${S}/registrations/${EXTRA[4]}/start`, { startAt: at(soonStart + 2 * HOUR) }))).status === 200 &&
  regDoc(S, EXTRA[4])!.startAt.timestampValue === at(soonStart + 2 * HOUR) && regDoc(S, EXTRA[4])!.managedBy.stringValue === ADM);
// slot starts in 23 hours, own start 26 hours away: cancel allowed (deadline from own start); change to a time within 24h refused
const nearStart = half(nowMs + 23 * HOUR);
const N = (await J(slot({ startAt: at(nearStart), endAt: at(nearStart + 5 * HOUR) }))).body.id;
await reg(EXTRA[5], N, { startAt: at(nearStart + 3 * HOUR) });
check("new start within 24 hours -> CHANGE_DEADLINE_PASSED", (await start(EXTRA[5], N, at(nearStart))).body.error === "CHANGE_DEADLINE_PASSED");
check("cancel deadline uses own start time", (await J(post(EXTRA[5], `/api/shifts/${N}/cancel`))).body.status === "cancelled");
check("other volunteers' start cannot be changed by a volunteer (admin path 403)", (await post(V1, `/api/admin/shifts/${S}/registrations/${EXTRA[4]}/start`, { startAt: at(soonStart) })).status === 403);

// default service hours per person (past slot 08:30～12:00, hours 1～3)
const P0 = half(nowMs - 30 * HOUR);
const P = shiftsOfTask(X).length && (await J(slot({ startAt: at(P0 + 2 * DAY), endAt: at(P0 + 2 * DAY + 3.5 * HOUR) }))).body.id;
await reg(EXTRA[6], P); await reg(EXTRA[7], P, { startAt: at(P0 + 2 * DAY + 2.5 * HOUR) });
store.get("shifts/" + P)!.fields.startAt = { timestampValue: at(P0) }; store.get("shifts/" + P)!.fields.endAt = { timestampValue: at(P0 + 3.5 * HOUR) };
store.get("registrations/" + P + "__" + EXTRA[6])!.fields.startAt = { timestampValue: at(P0) };
store.get("registrations/" + P + "__" + EXTRA[7])!.fields.startAt = { timestampValue: at(P0 + 2.5 * HOUR) };
const roster = (await J(get(ADM, `/api/admin/shifts/${P}/registrations`))).body;
const rowOf = (who: string) => roster.items.find((i: any) => i.volunteerId === who);
check("roster: own start and default hours per person (3 vs 1), slot info", rowOf(EXTRA[6]).defaultHours === 3 && rowOf(EXTRA[7]).defaultHours === 1 &&
  Date.parse(rowOf(EXTRA[7]).startAt) === P0 + 2.5 * HOUR && roster.shift.flexible === true && Date.parse(roster.shift.latestStartAt) === P0 + 2.5 * HOUR, roster);
const m6 = await J(post(ADM, `/api/admin/shifts/${P}/registrations/${EXTRA[6]}/attendance`, { attendance: "present" }));
const m7 = await J(post(ADM, `/api/admin/shifts/${P}/registrations/${EXTRA[7]}/attendance`, { attendance: "present" }));
check("mark present without hours -> each person's own default (全部標出席)", m6.body.serviceHours === 3 && m7.body.serviceHours === 1, { m6, m7 });

// editing slots and the task
check("slot edit: chosen start outside new window -> REGISTRATIONS_OUT_OF_RANGE; limit below registered; ok edit",
  await errOf(post(ADM, `/api/admin/shifts/${A1}`, { endAt: tw(D3, "11:00") })) === "REGISTRATIONS_OUT_OF_RANGE" &&
  await errOf(post(ADM, `/api/admin/shifts/${A1}`, { startAt: tw(D3, "11:00") })) === "REGISTRATIONS_OUT_OF_RANGE" &&
  await errOf(post(ADM, `/api/admin/shifts/${B2}`, { capacity: 0 })) === "INVALID_CAPACITY" &&
  (await post(ADM, `/api/admin/shifts/${A1}`, { endAt: tw(D3, "12:30"), capacity: 4, note: "改" })).status === 200 &&
  shiftDoc(A1)!.endAt.timestampValue === new Date(tw(D3, "12:30")).toISOString() && shiftDoc(A1)!.capacity.integerValue === "4" && shiftDoc(A1)!.flexible.booleanValue === true);
check("slot status change still works (stop sign-up)", (await post(ADM, `/api/admin/shifts/${C1}`, { status: "closed" })).status === 200 && shiftDoc(C1)!.status.stringValue === "closed");
await post(ADM, `/api/admin/shifts/${C1}`, { status: "open" });
const activeNow = shiftsOfTask(X).reduce((sum, id) => shiftDoc(id)!.status.stringValue === "cancelled" ? sum : sum + Number(shiftDoc(id)!.registeredCount.integerValue), 0);
check("task total below people signed up -> TOTAL_BELOW_REGISTERED", (await J(post(ADM, `/api/admin/tasks/${X}`, { totalCapacity: activeNow - 1 }))).body.error === "TOTAL_BELOW_REGISTERED");
check("min hours longer than a slot -> SLOT_TOO_SHORT", await errOf(post(ADM, `/api/admin/tasks/${X}`, { minHours: 3, maxHours: 3 })) === "SLOT_TOO_SHORT");
{
  const Z = (await J(mkTask({ title: "時數測試", kind: "flexible", totalCapacity: 5, minHours: 1, maxHours: 2 }))).body.id;
  const zs = (await J(post(ADM, `/api/admin/tasks/${Z}/shifts`, { startAt: tw(D4, "08:30"), endAt: tw(D4, "12:30") }))).body.id;
  await post(ADM, `/api/admin/tasks/${Z}`, { status: "published" });
  await reg(EXTRA[8], zs, { startAt: tw(D4, "11:00") });
  check("min hours that a chosen start cannot meet -> REGISTRATIONS_OUT_OF_RANGE; 1～2 still fine",
    await errOf(post(ADM, `/api/admin/tasks/${Z}`, { minHours: 2, maxHours: 2 })) === "REGISTRATIONS_OUT_OF_RANGE" &&
    (await post(ADM, `/api/admin/tasks/${Z}`, { minHours: 1, maxHours: 2, totalCapacity: 6 })).status === 200);
  check("hour range change copied to the slots (1～3 -> durationHours 1, durationMaxHours 3; 2～2 -> 2, null)",
    (await post(ADM, `/api/admin/tasks/${Z}`, { minHours: 1, maxHours: 3 })).status === 200 && shiftDoc(zs)!.durationHours.integerValue === "1" && shiftDoc(zs)!.durationMaxHours.integerValue === "3" &&
    (await post(ADM, `/api/admin/tasks/${Z}`, { minHours: 1, maxHours: 1 })).status === 200 && shiftDoc(zs)!.durationMaxHours.nullValue === null);
}

// task list and copy
const tl = (await J(get(ADM, "/api/admin/tasks"))).body.items.find((i: any) => i.id === X);
check("task list: kind, total, hours, people signed up (all slots)", tl.kind === "flexible" && tl.totalCapacity === 10 && tl.activeTotal === activeNow && typeof tl.minHours === "number", tl);
// R39: to 2/1 of next year, so the copied slots stay in one year whatever day the tests run (D-080)
const cp = await J(post(ADM, `/api/admin/tasks/${X}/copy`, { startDate: (new Date(nowMs + 8 * 3600e3).getUTCFullYear() + 1) + "-02-01" }));
const copied = store.get("tasks/" + cp.body.id)!.fields;
const copiedShifts = shiftsOfTask(cp.body.id);
check("copy keeps kind, total, hours; slots flexible with the same limits and no sign-ups", cp.status === 201 && copied.kind.stringValue === "flexible" && copied.totalCapacity.integerValue === "10" &&
  copiedShifts.length > 0 && copiedShifts.every(id => shiftDoc(id)!.flexible.booleanValue === true && shiftDoc(id)!.registeredCount.integerValue === "0") &&
  copiedShifts.some(id => shiftDoc(id)!.capacity.nullValue === null) && copiedShifts.some(id => shiftDoc(id)!.capacity.integerValue === "1"), { cp, n: copiedShifts.length });

// ================================================================ R20: concurrency — many volunteers, different slots, last places of the total
const Y = (await J(mkTask({ title: "搶名額", kind: "flexible", totalCapacity: 4, minHours: 1, maxHours: 2 }))).body.id;
const ys = (await J(post(ADM, `/api/admin/tasks/${Y}/shifts/batch`, { slots: [D3, D4].flatMap(d => ["08:30", "10:30", "13:30", "15:30"].map(t => ({ startAt: tw(d, t), endAt: tw(d, t).replace(t, String(Number(t.slice(0, 2)) + 2).padStart(2, "0") + t.slice(2)) }))), capacity: null })));
await post(ADM, `/api/admin/tasks/${Y}`, { status: "published" });
const ySlots = shiftsOfTask(Y);
abortRate = 0.2;
const results = await Promise.all(EXTRA.map((who, i) => J(post(who, `/api/shifts/${ySlots[i % ySlots.length]}/register`, {}))));
abortRate = 0;
const activeY = [...store.values()].filter(d => d.fields.taskId?.stringValue === Y && d.fields.status?.stringValue === "active" && d.fields.volunteerSub).length;
const countY = ySlots.reduce((sum, id) => sum + Number(shiftDoc(id)!.registeredCount.integerValue), 0);
const busy = results.filter(x => x.status === 503).length;
console.log(`contention: created ${ys.body.created} slots, active ${activeY}, full ${results.filter(x => x.body.error === "SHIFT_FULL").length}, busy ${busy}`);
check("concurrent sign-ups across slots never exceed the task total; counters match", activeY <= 4 && countY === activeY && (activeY === 4 || busy > 0), { activeY, countY, busy });

// fixed tasks unchanged
const FS = shiftsOfTask(FT)[0];
await post(ADM, `/api/admin/tasks/${FT}`, { status: "published" });
check("fixed shift: register without start time, view kind fixed", (await reg(V2, FS)).status === 201 && regDoc(FS, V2)!.startAt === undefined &&
  (await J(get(V2, "/api/shifts"))).body.items.find((i: any) => i.id === FS).kind === "fixed");
{
  const before = await J(post(EXTRA[9], `/api/shifts/${A1}/register`, { startAt: tw(D3, "09:00") }));
  check("register on a flexible slot: subrequests stay low", before.status === 201 && sub <= 12, { sub, before });
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
