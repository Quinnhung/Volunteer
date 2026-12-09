// R33 (2026-12-09): 上線前整理 (D-074) — the task list reads open tasks and archived tasks with separate queries, so a
// long archive can never push open tasks out of 任務管理 or the LINE /待辦 counts; photo upload storage never throws;
// the Phase 0 diagnostics and test endpoints are gone (also checked in poc.test.ts).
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






// ================================================================ R33
import { adminTodoForLine } from "../worker/scheduling";
import { getFirestoreContext } from "../worker/gcp";
import { resumeStore } from "../src/PhotoUpload";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const NOW = Date.now(), HOUR = 3600e3, DAY = 86400e3;

// 600 archived tasks whose IDs sort before the open ones: with the old single query (limit 500, document-ID order)
// the open tasks were the ones that fell off the end.
for (let i = 0; i < 600; i++) {
  const id = "a" + String(i).padStart(19, "0");
  set("tasks/" + id, { name: "舊任務 " + i, status: "closed", kind: "fixed", firstShiftAt: new Date(NOW - 400 * DAY), lastShiftEndAt: new Date(NOW - 399 * DAY), shiftCount: 1, periodStoredAt: new Date(NOW - 300 * DAY) });
}
const OPEN = ["zzzzzzzzzzzzzzzzzzz1", "zzzzzzzzzzzzzzzzzzz2", "zzzzzzzzzzzzzzzzzzz3"];
set("tasks/" + OPEN[0], { name: "進行中 A", status: "published", kind: "fixed" });
set("tasks/" + OPEN[1], { name: "草稿 B", status: "draft", kind: "fixed" });
set("tasks/" + OPEN[2], { name: "進行中 C", status: "published", kind: "fixed" });
// a started shift of task A with one unmarked sign-up (待確認出勤), and one with a waiting list and a free place
set("shifts/zzzzzzzzzzzzzzzzzzs1", { taskId: OPEN[0], status: "open", startAt: new Date(NOW - 2 * HOUR), endAt: new Date(NOW - HOUR), capacity: 3, registeredCount: 1, waitlistCount: 0, durationHours: 1 });
set("registrations/zzzzzzzzzzzzzzzzzzs1_" + V1, { shiftId: "zzzzzzzzzzzzzzzzzzs1", taskId: OPEN[0], volunteerSub: V1, status: "active", attendance: null, realName: "王一" });
set("shifts/zzzzzzzzzzzzzzzzzzs2", { taskId: OPEN[2], status: "open", startAt: new Date(NOW + 5 * DAY), endAt: new Date(NOW + 5 * DAY + HOUR), capacity: 2, registeredCount: 1, waitlistCount: 1, durationHours: 1 });
set("registrations/zzzzzzzzzzzzzzzzzzs2_" + V2, { shiftId: "zzzzzzzzzzzzzzzzzzs2", taskId: OPEN[2], volunteerSub: V2, status: "waitlisted", realName: "王二" });

const list = await J(get(ADM, "/api/admin/tasks"));
const ids = new Set((list.body.items ?? []).map((t: any) => t.id));
check("task list: all 3 open tasks are listed although 600 archived tasks come first", list.status === 200 && OPEN.every(id => ids.has(id)), { status: list.status, count: ids.size });
// R36 (D-077): archived tasks moved to ?archived=1 (asked for by the 已關閉封存 / 全部 filters only)
const archivedList = await J(get(ADM, "/api/admin/tasks?archived=1"));
check("task list: open tasks by default (3); archived ones with ?archived=1 (600), 603 in all", ids.size === 3 &&
  archivedList.status === 200 && archivedList.body.items.length === 600 && archivedList.body.attention === undefined, { open: ids.size, archived: archivedList.body.items?.length });
check("task list: the open task's started shift is counted as 待確認出勤", (list.body.items.find((t: any) => t.id === OPEN[0])?.pendingAttendance ?? 0) === 1 && list.body.attention?.pendingShifts === 1, list.body.attention);
const ctx = await getFirestoreContext(env);
const todo = await adminTodoForLine(ctx);
check("LINE /待辦: counts come from the open tasks (pending 1, waiting list 1 with room)", todo.pendingAttendance === 1 && todo.waitlistShifts === 1 && todo.waitlistWithRoom === 1, todo);
// the queries themselves: two single-field conditions, no unfiltered read of every task
const queries: any[] = [];
const realFetch = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  if (String(input).endsWith(":runQuery")) queries.push(JSON.parse(init.body).structuredQuery);
  return realFetch(input, init);
};
await get(ADM, "/api/admin/tasks");
await adminTodoForLine(ctx);
(globalThis as any).fetch = realFetch;
const taskQueries = queries.filter(q => q.from[0].collectionId === "tasks");
const describe = (q: any) => q.where?.fieldFilter ? q.where.fieldFilter.field.fieldPath + " " + q.where.fieldFilter.op : "NONE";
check("every task query has a status condition; the default list no longer reads archived tasks (R36)", taskQueries.length === 2 && taskQueries.every(q => describe(q) === "status IN"), taskQueries.map(describe));
check("open tasks: status IN [draft, published]", taskQueries.filter(q => q.where.fieldFilter.op === "IN").length === 2 &&
  taskQueries.filter(q => q.where.fieldFilter.op === "IN").every(q => JSON.stringify(q.where.fieldFilter.value.arrayValue.values.map((v: any) => v.stringValue)) === JSON.stringify(["draft", "published"])));
check("task list: a non-admin still gets 403", (await J(get(V1, "/api/admin/tasks"))).status === 403);

// photo upload storage: works normally, and never throws when the browser blocks site storage
const memory = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v); }, removeItem: (k: string) => { memory.delete(k); } };
resumeStore.set("vfs-upload:x", "up123");
check("resumeStore: set / get / remove", resumeStore.get("vfs-upload:x") === "up123" && (resumeStore.remove("vfs-upload:x"), resumeStore.get("vfs-upload:x") === undefined));
(globalThis as any).localStorage = { getItem: () => { throw new Error("SecurityError"); }, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => { throw new Error("SecurityError"); } };
let threw = false;
try { resumeStore.set("k", "v"); resumeStore.remove("k"); threw = resumeStore.get("k") !== undefined; } catch { threw = true; }
check("resumeStore: blocked storage -> no error, nothing remembered", !threw);
delete (globalThis as any).localStorage;
check("resumeStore: no localStorage at all -> no error", resumeStore.get("k") === undefined);
const photo = readFileSync(join(process.cwd(), "src", "PhotoUpload.tsx"), "utf8");
const outside = photo.split("\n").filter(line => line.includes("localStorage.") && !/^\s*try \{/.test(line));
check("PhotoUpload: localStorage is only used inside resumeStore's try/catch", outside.length === 0 && (photo.match(/localStorage\./g) ?? []).length === 3, outside);

// Phase 0 endpoints removed
check("diagnostics and /api/dev/* -> 404", (await call("GET", "/api/auth/line/diagnostics")).status === 404 &&
  (await call("GET", "/api/dev/firestore/health", { Authorization: "Bearer " + "d".repeat(40) })).status === 404);
check("worker/dev-poc.ts is gone", (() => { try { readFileSync(join(process.cwd(), "worker", "dev-poc.ts")); return false; } catch { return true; } })());

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
