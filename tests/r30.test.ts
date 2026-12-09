// R30 (2026-12-08): 任務管理 待處理 (D-071) — 待確認出勤 per shift (started, someone unmarked; archived and cancelled left
// out; oldest first), 今天的班次 (Taiwan date), 近期缺人 (7 days, sign-up open, flexible: slot and task total), per-shift
// pending counts in the task list and the shift list, marking attendance moves a shift out, admins only.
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





// ================================================================ R30
import { taipeiDayStart, ATTENTION_PENDING_MAX } from "../worker/scheduling";
import { isHandledPast, scrollTarget } from "../src/AdminTasks";
const NOW = Date.now(), HOUR = 3600e3, DAY = 86400e3;
const TODAY = taipeiDayStart(NOW);
const tid = (n: number) => "T".repeat(18) + String(n).padStart(2, "0");
const sid = (k: string) => k.padEnd(20, "x");
const task = (n: number, title: string, status: string, extra: Record<string, any> = {}) => set("tasks/" + tid(n), { title, status, kind: "fixed", createdAt: new Date(NOW - n * HOUR), ...extra });
task(1, "淨灘", "published"); task(2, "堆肥", "published", { kind: "flexible", totalCapacity: 5, minHours: 1, maxHours: 3 }); task(3, "草稿任務", "draft");
task(4, "封存任務", "closed", { periodStoredAt: new Date(NOW - DAY), firstShiftAt: new Date(NOW - 5 * DAY), lastShiftEndAt: new Date(NOW - 5 * DAY + 2 * HOUR), shiftCount: 1 });
task(5, "截止任務", "published");
const shift = (key: string, t: number, startMs: number, capacity: number | null, registeredCount: number, extra: Record<string, any> = {}) =>
  set("shifts/" + sid(key), { taskId: tid(t), startAt: new Date(startMs), endAt: new Date(startMs + 3 * HOUR), ...(capacity === null ? {} : { capacity }), registeredCount, waitlistCount: 0, status: "open", durationHours: 3, ...extra });
const reg = (key: string, t: number, who: string, status: string, extra: Record<string, any> = {}) =>
  set("registrations/" + sid(key) + "__" + who, { shiftId: sid(key), taskId: tid(t), volunteerSub: who, status, realName: "x", registeredAt: new Date(NOW - 20 * DAY), ...extra });
const FLEX = { flexible: true, durationHours: 1, durationMaxHours: 3 };
shift("P1", 1, NOW - 10 * DAY, 3, 2); reg("P1", 1, V1, "active"); reg("P1", 1, V2, "active", { attendance: "present", serviceHours: 3 });
shift("P2", 1, NOW - 3 * DAY, 2, 1); reg("P2", 1, V1, "active", { attendance: "absent" });
shift("P3", 2, NOW - DAY, null, 1, FLEX); reg("P3", 2, V2, "active", { startAt: new Date(NOW - DAY) }); reg("P3", 2, V1, "waitlisted");
shift("P4", 4, NOW - 5 * DAY, 3, 1); reg("P4", 4, V1, "active");
shift("P5", 1, NOW - 2 * DAY, 3, 1, { status: "cancelled" }); reg("P5", 1, V1, "active");
shift("TD1", 1, TODAY + 60e3, 3, 1); reg("TD1", 1, V2, "active", { attendance: "present", serviceHours: 3 });
shift("TD2", 3, TODAY + 2 * HOUR, 3, 0);
shift("TD3", 3, TODAY + 3 * HOUR, 3, 1); reg("TD3", 3, V1, "active", { attendance: "present", serviceHours: 3 });
shift("TOM", 1, TODAY + DAY + HOUR, 3, 0);
shift("S1", 1, NOW + 2 * DAY, 4, 1); reg("S1", 1, V1, "active");
shift("S2", 1, NOW + 3 * DAY, 1, 1); reg("S2", 1, V2, "active");
shift("S3", 5, NOW + 2 * DAY, 3, 0, { signupClosesAt: new Date(NOW - HOUR) });
shift("S4", 1, NOW + 4 * DAY, 3, 0, { status: "closed" });
shift("S5", 1, NOW + 5 * DAY, 3, 0, { signupOpensAt: new Date(NOW + DAY) });
shift("S6", 1, NOW + 8 * DAY, 3, 0);
shift("S7", 2, NOW + 2 * DAY, 10, 1, FLEX);
shift("S8", 2, NOW + 3 * DAY, 2, 2, FLEX);
shift("S9", 3, NOW + 2 * DAY, 3, 0);
const ids = (list: any[]) => list.map((x: any) => x.id);

// ---------- the 待處理 summary
let r = await J(get(ADM, "/api/admin/tasks"));
const subTasks = sub;
let a = r.body.attention;
check("task list carries 待處理", r.status === 200 && a && Array.isArray(a.pending) && Array.isArray(a.today) && Array.isArray(a.short), r.body);
check("待確認出勤: started shifts with someone unmarked, oldest first (archived task, cancelled shift and fully marked left out)",
  JSON.stringify(ids(a.pending)) === JSON.stringify([sid("P1"), sid("P3")]) && a.pendingShifts === 2 && a.pendingPeople === 2, ids(a.pending));
const p1 = a.pending[0], p3 = a.pending[1];
check("each row: task name, unconfirmed count, days passed (Taiwan dates), waitlisted not counted", p1.taskTitle === "淨灘" && p1.pendingAttendance === 1 &&
  p1.daysAgo === Math.round((TODAY - taipeiDayStart(NOW - 10 * DAY)) / DAY) && p3.pendingAttendance === 1 && p3.daysAgo === 1, { p1: p1.daysAgo, p3: p3.daysAgo });
check("flexible row carries the task's hour range (for the roster)", p3.kind === "flexible" && p3.minHours === 1 && p3.maxHours === 3 && p3.taskId === tid(2));
check("今天的班次: today's shifts (Taiwan date) of published tasks, and of drafts only when someone is signed up",
  ids(a.today).includes(sid("TD1")) && ids(a.today).includes(sid("TD3")) && !ids(a.today).includes(sid("TD2")) && !ids(a.today).includes(sid("TOM")) && a.todayCount === a.today.length, ids(a.today));
check("近期缺人: next 7 days, sign-up open, not full (oldest first); flexible slot limited by the task total", JSON.stringify(ids(a.short)) === JSON.stringify([sid("TOM"), sid("S1"), sid("S7")]) &&
  a.short[1].remaining === 3 && a.short[2].remaining === 1 && a.shortCount === 3 && a.shortMissing === 7, a.short.map((x: any) => [x.id, x.remaining]));
check("近期缺人 leaves out full, sign-up closed / stopped / not yet open, beyond 7 days and draft shifts",
  ![sid("S2"), sid("S3"), sid("S4"), sid("S5"), sid("S6"), sid("S9"), sid("S8")].some(id => ids(a.short).includes(id)));
const t1 = r.body.items.find((x: any) => x.id === tid(1)), t2 = r.body.items.find((x: any) => x.id === tid(2));
check("task cards keep their 待確認出勤 N 人 (same rule)", t1.pendingAttendance === 1 && t2.pendingAttendance === 1 && (await J(get(ADM, "/api/admin/tasks?archived=1"))).body.items.find((x: any) => x.id === tid(4)).pendingAttendance === null);
check("shifts sent with the task list carry their own pending count", t2.shiftPreview.items.find((x: any) => x.id === sid("P3"))?.pendingAttendance === 1 &&
  t1.shiftPreview.items.every((x: any) => typeof x.pendingAttendance === "number"));
check("no extra reads for 待處理 (task list stays well under the 50-request limit)", subTasks <= 8, subTasks);

// ---------- a task's shift list
r = await J(get(ADM, "/api/admin/tasks/" + tid(1) + "/shifts"));
const byId = (key: string) => r.body.items.find((x: any) => x.id === sid(key));
check("task shift list: 待確認出勤 per shift", r.status === 200 && byId("P1").pendingAttendance === 1 && byId("P2").pendingAttendance === 0 &&
  byId("P5").pendingAttendance === 0 && byId("S1").pendingAttendance === 0 && sub <= 6, { sub });

// ---------- marking attendance moves the shift out
r = await J(post(ADM, "/api/admin/shifts/" + sid("P1") + "/registrations/" + V1 + "/attendance", { attendance: "present" }));
a = (await J(get(ADM, "/api/admin/tasks"))).body.attention;
check("all marked → the shift leaves 待確認出勤, counts go down", r.status === 200 && JSON.stringify(ids(a.pending)) === JSON.stringify([sid("P3")]) && a.pendingShifts === 1 && a.pendingPeople === 1, r.body);
await J(post(ADM, "/api/admin/shifts/" + sid("P1") + "/registrations/" + V1 + "/attendance", { attendance: null }));
a = (await J(get(ADM, "/api/admin/tasks"))).body.attention;
check("改回未確認 → back in the list", ids(a.pending).includes(sid("P1")) && a.pendingShifts === 2);
await J(post(ADM, "/api/admin/shifts/" + sid("P3") + "/registrations/" + V2 + "/attendance", { attendance: "absent" }));
a = (await J(get(SUPER, "/api/admin/tasks"))).body.attention;
check("缺席 also counts as marked (super admin sees the same)", JSON.stringify(ids(a.pending)) === JSON.stringify([sid("P1")]));

// ---------- long lists
for (let i = 0; i < ATTENTION_PENDING_MAX + 5; i++) { shift("M" + i, 1, NOW - (30 + i) * HOUR, 2, 1); reg("M" + i, 1, V2, "active"); }
a = (await J(get(ADM, "/api/admin/tasks"))).body.attention;
check("more than " + ATTENTION_PENDING_MAX + " shifts: the oldest " + ATTENTION_PENDING_MAX + " are listed, all are counted", a.pending.length === ATTENTION_PENDING_MAX &&
  a.pendingShifts === ATTENTION_PENDING_MAX + 6 && a.pending[0].id === sid("P1"), { n: a.pending.length, total: a.pendingShifts });

// ---------- who may see it
check("volunteers and others cannot read it", (await get(V2, "/api/admin/tasks")).status === 403 && (await get(NON, "/api/admin/tasks")).status === 403);
check("Taiwan day boundary", taipeiDayStart(Date.parse("2026-12-08T15:59:00Z")) === Date.parse("2026-12-07T16:00:00Z") &&
  taipeiDayStart(Date.parse("2026-12-08T16:00:00Z")) === Date.parse("2026-12-08T16:00:00Z"));

// ---------- the page: which shifts fold away, where opening a task scrolls to
const s = (id: string, startMs: number, extra: Record<string, any> = {}) => ({ id, startAt: new Date(startMs).toISOString(), endAt: new Date(startMs + 2 * HOUR).toISOString(), durationHours: 2,
  durationMaxHours: null, capacity: 3, location: "", note: "", registeredCount: 1, waitlistCount: 0, status: "open", pendingAttendance: 0, ...extra }) as any;
const done1 = s("done", NOW - 9 * DAY), waiting = s("wait", NOW - 8 * DAY, { pendingAttendance: 2 }), cancelled = s("cx", NOW + DAY, { status: "cancelled" }), next = s("next", NOW + 2 * DAY), later = s("later", NOW + 5 * DAY);
check("fold away: ended and all marked, or cancelled; keep: ended with someone unmarked, and coming shifts",
  isHandledPast(done1, NOW) && isHandledPast(cancelled, NOW) && !isHandledPast(waiting, NOW) && !isHandledPast(next, NOW) && !isHandledPast(s("now", NOW - HOUR), NOW));
check("opening a task scrolls to the first shift with attendance to confirm", scrollTarget([done1, next, waiting, later], NOW)?.id === "wait");
check("…otherwise to the shift happening now or the next one", scrollTarget([done1, cancelled, next, later], NOW)?.id === "next" && scrollTarget([s("now", NOW - HOUR), next], NOW)?.id === "now");
check("…and nowhere when everything is past and done", scrollTarget([done1, cancelled], NOW) === null);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
