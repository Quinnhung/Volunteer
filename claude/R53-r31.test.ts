// R31 (2026-12-08): 超額代排 (D-072) — only the super admin may assign beyond the places (after confirming on the page);
// over-capacity is computed (registered − places) and goes away when places are raised or someone cancels; no promotion
// while over; capacity edits keep working while over; audit and report column; volunteers never see negative places.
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





// ================================================================ R31
import { overOf } from "../worker/scheduling";
import { ACTION_LABELS } from "../worker/backup";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const NOW = Date.now(), HOUR = 3600e3, DAY = 86400e3;
const V3 = "U" + "3".repeat(32), V4 = "U" + "4".repeat(32);
set("volunteers/" + V3, { status: "active", realName: "陳三", displayName: "c" }); set("volunteers/" + V4, { status: "active", realName: "李四", displayName: "d" });
const tid = (n: number) => "T".repeat(18) + String(n).padStart(2, "0");
const sid = (k: string) => k.padEnd(20, "x");
set("tasks/" + tid(1), { title: "淨灘", status: "published", kind: "fixed", createdAt: new Date(NOW - HOUR) });
set("tasks/" + tid(2), { title: "堆肥", status: "published", kind: "flexible", totalCapacity: 2, minHours: 1, maxHours: 3, createdAt: new Date(NOW - 2 * HOUR) });
set("tasks/" + tid(3), { title: "導覽", status: "published", kind: "flexible", totalCapacity: 10, minHours: 1, maxHours: 3, createdAt: new Date(NOW - 3 * HOUR) });
const shift = (key: string, t: number, startMs: number, capacity: number | null, registeredCount: number, waitlistCount = 0, extra: Record<string, any> = {}) =>
  set("shifts/" + sid(key), { taskId: tid(t), startAt: new Date(startMs), endAt: new Date(startMs + 3 * HOUR), ...(capacity === null ? {} : { capacity }), registeredCount, waitlistCount, status: "open", durationHours: 3, ...extra });
const reg = (key: string, t: number, who: string, status: string, extra: Record<string, any> = {}) =>
  set("registrations/" + sid(key) + "__" + who, { shiftId: sid(key), taskId: tid(t), volunteerSub: who, status, realName: "x", registeredAt: new Date(NOW - DAY), ...extra });
const FLEX = { flexible: true, durationHours: 1, durationMaxHours: 3 };
const field = (p: string, k: string) => { const v = store.get(p)?.fields?.[k]; return v?.integerValue !== undefined ? Number(v.integerValue) : v?.booleanValue ?? v?.stringValue ?? null; };
const assign = (who: string, key: string, volunteerId: string, over = false) => J(post(who, "/api/admin/shifts/" + sid(key) + "/assign", over ? { volunteerId, allowOverCapacity: true } : { volunteerId }));
const promote = (who: string, key: string, sub: string) => J(post(who, "/api/admin/shifts/" + sid(key) + "/registrations/" + sub + "/promote"));
const auditsOf = (action: string) => [...store.values()].filter(d => d.fields.action?.stringValue === action);

// ---------- fixed shift F1: 2 places, 2 signed up, 1 waiting
shift("F1", 1, NOW + 2 * DAY, 2, 2, 1); reg("F1", 1, V1, "active"); reg("F1", 1, V2, "active"); reg("F1", 1, V4, "waitlisted", { waitlistedAt: new Date() });
let r = await assign(ADM, "F1", V3);
check("full shift: an admin gets SHIFT_FULL (old rule)", r.status === 409 && r.body.error === "SHIFT_FULL");
r = await assign(ADM, "F1", V3, true);
check("…and may not ask to go over (super admin only), nothing changes", r.status === 403 && r.body.error === "OVER_CAPACITY_SUPER_ONLY" && field("shifts/" + sid("F1"), "registeredCount") === 2 && !store.has("registrations/" + sid("F1") + "__" + V3));
r = await assign(SUPER, "F1", V3);
check("super admin without confirming: SHIFT_FULL too (the page then asks)", r.status === 409 && r.body.error === "SHIFT_FULL");
const before = auditsOf("registration_assign").length;
r = await assign(SUPER, "F1", V3, true);
const regF1 = "registrations/" + sid("F1") + "__" + V3;
check("super admin confirmed: signed up beyond the places, marked, counts +1", r.status === 201 && r.body.overCapacity === true && r.body.over === 1 && r.body.overShift === 1 &&
  field("shifts/" + sid("F1"), "registeredCount") === 3 && field(regF1, "status") === "active" && field(regF1, "overCapacity") === true && field(regF1, "source") === "admin", r.body);
const overAudit = auditsOf("registration_assign_over");
check("audit: registration_assign_over with how far over (no name in the log entry), not a plain assign", overAudit.length === 1 && overAudit[0].fields.target.stringValue === regF1 &&
  overAudit[0].fields.targetName.stringValue === "班次超額 1 人" && overAudit[0].fields.actorSub.stringValue === SUPER && auditsOf("registration_assign").length === before);
check("audit action has a Chinese name", ACTION_LABELS.registration_assign_over === "超額代排");
const roster = await J(get(ADM, "/api/admin/shifts/" + sid("F1") + "/registrations"));
check("roster marks who was added over the places", roster.body.items.find((x: any) => x.volunteerId === V3)?.overCapacity === true &&
  roster.body.items.find((x: any) => x.volunteerId === V1)?.overCapacity === false);

let shifts = await J(get(ADM, "/api/admin/tasks/" + tid(1) + "/shifts"));
const f1 = () => shifts.body.items.find((x: any) => x.id === sid("F1"));
check("admin shift list: 超 1 computed, places left 0 (never negative)", f1().overCount === 1 && f1().remaining === 0 && f1().registeredCount === 3);
let tasks = await J(get(ADM, "/api/admin/tasks"));
check("task list: 1 shift over; the shift is not in 近期缺人", tasks.body.items.find((x: any) => x.id === tid(1)).overShifts === 1 &&
  !tasks.body.attention.short.some((x: any) => x.id === sid("F1")));
const mine = await J(get(V1, "/api/shifts"));
const vf1 = mine.body.items.find((x: any) => x.id === sid("F1"));
check("volunteers see 0 places left (額滿), no over count", vf1 && vf1.remaining === 0 && !("overCount" in vf1), vf1);

// ---------- no promotion while over
r = await promote(ADM, "F1", V4);
check("promote while over: OVER_CAPACITY with how many over (admin)", r.status === 409 && r.body.error === "OVER_CAPACITY" && r.body.over === 1 && r.body.scope === "shift", r.body);
r = await promote(SUPER, "F1", V4);
check("…the super admin too; waitlist unchanged", r.status === 409 && r.body.error === "OVER_CAPACITY" && field("registrations/" + sid("F1") + "__" + V4, "status") === "waitlisted" && field("shifts/" + sid("F1"), "waitlistCount") === 1);

// ---------- editing a shift that is over
const edit = (key: string, body: Record<string, any>) => J(post(ADM, "/api/admin/shifts/" + sid(key), body));
r = await edit("F1", { capacity: 2, note: "帶手套" });
check("edit with the places unchanged still works while over", r.status === 200 && field("shifts/" + sid("F1"), "note") === "帶手套", r.body);
r = await edit("F1", { capacity: 1 });
check("lowering the places below the people signed up is refused", r.status === 409 && r.body.error === "CAPACITY_BELOW_REGISTERED");
r = await edit("F1", { capacity: 3 });
shifts = await J(get(ADM, "/api/admin/tasks/" + tid(1) + "/shifts"));
check("raising the places ends the over mark (computed, nothing stored)", r.status === 200 && f1().overCount === 0 && field(regF1, "overCapacity") === true);
r = await promote(ADM, "F1", V4);
check("full but not over: promote says SHIFT_FULL (as before)", r.status === 409 && r.body.error === "SHIFT_FULL");
await edit("F1", { capacity: 4 });
r = await promote(ADM, "F1", V4);
check("room again: promote works", r.status === 200 && field("shifts/" + sid("F1"), "registeredCount") === 4 && field("shifts/" + sid("F1"), "waitlistCount") === 0);

// ---------- a cancellation ends it
shift("F2", 1, NOW + 3 * DAY, 1, 1); reg("F2", 1, V1, "active");
await assign(SUPER, "F2", V2, true);
shifts = await J(get(ADM, "/api/admin/tasks/" + tid(1) + "/shifts"));
const over2 = shifts.body.items.find((x: any) => x.id === sid("F2")).overCount;
r = await J(post(ADM, "/api/admin/shifts/" + sid("F2") + "/registrations/" + V1 + "/cancel"));
shifts = await J(get(ADM, "/api/admin/tasks/" + tid(1) + "/shifts"));
check("someone cancels → back to not over", over2 === 1 && r.status === 200 && shifts.body.items.find((x: any) => x.id === sid("F2")).overCount === 0);

// ---------- someone on the waitlist assigned over the places by the super admin
shift("F3", 1, NOW + 4 * DAY, 1, 1, 1); reg("F3", 1, V1, "active"); reg("F3", 1, V2, "waitlisted", { waitlistedAt: new Date() });
r = await assign(SUPER, "F3", V2, true);
check("super admin over-assigns a waiting volunteer: off the waitlist, counts right", r.status === 201 && field("registrations/" + sid("F3") + "__" + V2, "status") === "active" &&
  field("shifts/" + sid("F3"), "registeredCount") === 2 && field("shifts/" + sid("F3"), "waitlistCount") === 0, r.body);
r = await assign(SUPER, "F3", V2, true);
check("…twice: ALREADY_REGISTERED, counts unchanged", r.status === 409 && r.body.error === "ALREADY_REGISTERED" && field("shifts/" + sid("F3"), "registeredCount") === 2);
shift("F4", 1, NOW + 4 * DAY, 3, 1, 1); reg("F4", 1, V1, "active"); reg("F4", 1, V2, "waitlisted");
r = await assign(SUPER, "F4", V2, true);
check("not full: a waiting volunteer must be promoted (USE_PROMOTE), the flag changes nothing", r.status === 409 && r.body.error === "USE_PROMOTE");
r = await assign(SUPER, "F4", V3, true);
check("not full + flag: a normal assignment (plain audit, not marked)", r.status === 201 && !r.body.overCapacity && field("registrations/" + sid("F4") + "__" + V3, "overCapacity") === null);

// ---------- flexible: the task total
shift("L1", 2, NOW + 2 * DAY, null, 2, 1, FLEX); reg("L1", 2, V1, "active", { startAt: new Date(NOW + 2 * DAY) }); reg("L1", 2, V2, "active", { startAt: new Date(NOW + 2 * DAY) });
reg("L1", 2, V4, "waitlisted", { startAt: new Date(NOW + 2 * DAY) });
r = await assign(ADM, "L1", V3);
check("flexible, task total full: admin gets TASK_FULL", r.status === 409 && r.body.error === "TASK_FULL");
r = await assign(SUPER, "L1", V3, true);
check("super admin over the task total: 1 人次 over, slot (no limit) not over", r.status === 201 && r.body.overTask === 1 && r.body.overShift === 0 &&
  auditsOf("registration_assign_over").some(d => d.fields.targetName.stringValue === "任務合計超額 1 人次"), r.body);
tasks = await J(get(ADM, "/api/admin/tasks"));
const t2 = () => tasks.body.items.find((x: any) => x.id === tid(2));
check("task card: 合計超 1; slot shows no 超", t2().totalOver === 1 && t2().shiftPreview.items[0].overCount === 0);
r = await promote(ADM, "L1", V4);
check("promote while the task total is over: OVER_CAPACITY (task)", r.status === 409 && r.body.error === "OVER_CAPACITY" && r.body.scope === "task");
const editTask = (body: Record<string, any>) => J(post(ADM, "/api/admin/tasks/" + tid(2), body));
r = await editTask({ title: "堆肥（改）", totalCapacity: 2 });
check("task edit with the total unchanged still works while over", r.status === 200, r.body);
r = await editTask({ totalCapacity: 1 });
check("lowering the total below the people signed up is refused", r.status === 409 && r.body.error === "TOTAL_BELOW_REGISTERED");
await editTask({ totalCapacity: 4 });
tasks = await J(get(ADM, "/api/admin/tasks"));
check("raising the total ends 合計超", t2().totalOver === 0);

// ---------- flexible: the slot limit
shift("L2", 3, NOW + 2 * DAY, 1, 1, 0, FLEX); reg("L2", 3, V1, "active", { startAt: new Date(NOW + 2 * DAY) });
r = await assign(SUPER, "L2", V2, true);
const l2 = (await J(get(ADM, "/api/admin/tasks/" + tid(3) + "/shifts"))).body.items[0];
check("flexible slot over its own limit: 超 1 on the slot, task total fine", r.status === 201 && r.body.overShift === 1 && r.body.overTask === 0 && l2.overCount === 1 && l2.remaining === 0 &&
  auditsOf("registration_assign_over").some(d => d.fields.targetName.stringValue === "時段超額 1 人"));
r = await J(post(ADM, "/api/admin/shifts/" + sid("L2"), { capacity: 1, note: "x" }));
check("slot edit with the limit unchanged still works while over", r.status === 200, r.body);

// ---------- past shifts (補登) and attendance
shift("P1", 1, NOW - 5 * DAY, 1, 1); reg("P1", 1, V1, "active", { attendance: "present", serviceHours: 3 });
r = await assign(ADM, "P1", V2);
check("past full shift: admin still refused (no over)", r.status === 409 && r.body.error === "SHIFT_FULL");
r = await assign(SUPER, "P1", V2, true);
const att = await J(post(SUPER, "/api/admin/shifts/" + sid("P1") + "/registrations/" + V2 + "/attendance", { attendance: "present" }));
check("past shift: super admin over-assigns (補登), then marks present; hours from the shift length", r.status === 201 && att.status === 200 &&
  field("registrations/" + sid("P1") + "__" + V2, "attendance") === "present" && field("registrations/" + sid("P1") + "__" + V2, "serviceHours") === 3, att.body);
shift("P2", 1, NOW - 3 * DAY, 3, 0);
r = await assign(ADM, "P2", V3);
check("past shift with room: any admin can add someone afterwards (as before)", r.status === 201);

// ---------- at the same time
shift("C1", 1, NOW + 6 * DAY, 1, 1); reg("C1", 1, V1, "active");
abortRate = 0.3;
const both = await Promise.all([assign(SUPER, "C1", V2, true), assign(SUPER, "C1", V3, true), assign(SUPER, "C1", V4, true)]);
abortRate = 0;
const actives = [...store.entries()].filter(([p, d]) => p.startsWith("registrations/" + sid("C1")) && d.fields.status.stringValue === "active").length;
// R31-1: with 30% simulated conflicts a request may run out of retries and answer 503 BUSY_TRY_AGAIN (nothing saved,
// the page says to try again); what must hold is that every saved sign-up is counted once and nothing else is
const saved = both.filter(x => x.status === 201).length;
check("three over-capacity assignments at once: each one saved or a clean BUSY_TRY_AGAIN; count matches the sign-ups",
  both.every(x => x.status === 201 || (x.status === 503 && x.body.error === "BUSY_TRY_AGAIN")) &&
  field("shifts/" + sid("C1"), "registeredCount") === 1 + saved && actives === 1 + saved, both.map(x => x.status));
abortRate = 0;
const again = await Promise.all([assign(SUPER, "C1", V2, true), assign(SUPER, "C1", V3, true), assign(SUPER, "C1", V4, true)]);
const allActive = [...store.entries()].filter(([p, d]) => p.startsWith("registrations/" + sid("C1")) && d.fields.status.stringValue === "active").length;
check("…sending the ones that did not go through again: everyone in, no one twice", again.every(x => x.status === 201 || x.body.error === "ALREADY_REGISTERED") &&
  field("shifts/" + sid("C1"), "registeredCount") === 4 && allActive === 4, again.map(x => x.status));

// ---------- who may do it
check("volunteers cannot assign at all", (await assign(V1, "F4", V4, true)).status === 403);
check("over count helper: fixed, slot without limit, slot with limit", overOf({ capacity: 2, registeredCount: 5 }) === 3 && overOf({ capacity: 2, registeredCount: 1 }) === 0 &&
  overOf({ flexible: true, registeredCount: 9 }) === 0 && overOf({ flexible: true, capacity: 2, registeredCount: 3 }) === 1);

// ---------- report column and the page
const root = process.cwd();
const sheets = readFileSync(join(root, "worker", "sheets.ts"), "utf8");
check("report 任務班次: 超額人數 added as the last column (R37: header constant)", /const SHIFT_HEADER: Cell\[\] = \[[^\]]*"任務類型", "結束時間", "任務合計名額", "超額人數",\s*\];/.test(sheets) && sheets.includes("overOf(shift),"));
const card = readFileSync(join(root, "src", "AdminShiftCard.tsx"), "utf8");
check("page: only the super admin is asked 「已額滿，仍要超額代排？」 and sends allowOverCapacity", card.includes("if (!ctl.superAdmin) throw new Error") &&
  card.includes("仍要超額代排") && card.includes("allowOverCapacity: true") && card.includes("超 {shift.overCount}"));
const vol = readFileSync(join(root, "src", "VolunteerShifts.tsx"), "utf8");
// R53 (D-095): the R52 card: remaining 0 -> 已額滿, the numbers never show more registered than places
check("volunteer page: over shows as 已額滿, never 3／2", vol.includes(">已額滿，可加入候補</p>") && vol.includes("已登記 ${Math.min(item.registeredCount, item.capacity)} 位"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
