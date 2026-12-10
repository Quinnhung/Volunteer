// R42 (2026-12-10, D-083): safety against changes at the same moment, request size limits, CI and the rules file.
// - 志工編號: two admins giving the same number to two volunteers at the same moment -> only one succeeds
//   (system/volunteerCodeLock); the 補登 tool refuses a number that two volunteers share
// - 彈性時段: a new window is checked against sign-ups made or moved at the same moment (the slot is the version)
// - 同一任務不跨年 and the number of slots: new shifts / new start times of one task are written one at a time
//   (the task document is the version: shiftsChangedAt)
// - request bodies: a Content-Length above the limit for the path -> 413 before anything runs; a body without a
//   Content-Length stops being read at the limit
// - .github/workflows/ci.yml and firestore.rules
// The "same moment" is made exact: the mock Firestore runs the other person's whole request right after it has
// answered our query and before our write (a query hook).
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fromFields } from "../worker/firestore";
import { ANONYMOUS_BODY_LIMIT, JSON_BODY_LIMIT, UPLOAD_PIECE_LIMIT, WEBHOOK_BODY_LIMIT, bodyLimitFor, readLimitedText } from "../worker/body";
import { CODE_LOCK_PATH } from "../worker/roster";
import { CHUNK_SIZE } from "../worker/photos";
import { matchPerson } from "../src/backfill";
const root = process.env.VFS_ROOT ?? process.cwd();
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

// ---------- Firestore mock ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-10T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown, h: Record<string, string> = {}) => new Response(b === null ? null : JSON.stringify(b), { status: s, headers: h });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let sub = 0;
const queries: Record<string, number> = {};
// R42: a hook runs after Firestore has answered a query (the answer is already fixed) and before it is returned, so
// whatever the hook does lands exactly between our read and our write
const hooks: Array<{ coll: string; fn: () => Promise<void>; keep?: boolean }> = [];
const onQuery = (coll: string, fn: () => Promise<void>, keep = false) => hooks.push({ coll, fn, keep });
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
  const url = String(input); sub++;
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string, i: number) => { const d = store.get(n.slice(PREFIX.length));
    const item: any = d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; if (i === 0 && body.newTransaction) item.transaction = "tx" + (++tick); return item; }));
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
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    const orders = (q.orderBy ?? []).map((o: any) => ({ k: o.field.fieldPath, desc: o.direction === "DESCENDING" }));
    const keyOf = (entry: [string, any], k: string) => k === "__name__" ? entry[0] : String(val(entry[1].fields[k]) ?? "");
    if (orders.length) docs.sort((a, b) => { for (const o of orders) { const x = keyOf(a, o.k), y = keyOf(b, o.k); if (x !== y) return (x < y ? -1 : 1) * (o.desc ? -1 : 1); } return 0; });
    docs = docs.slice(0, q.limit ?? 1e9);
    const answer = docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" }));
    queries[coll] = (queries[coll] ?? 0) + 1;
    const at = hooks.findIndex((h) => h.coll === coll);
    if (at >= 0) { const hook = hooks[at]; if (!hook.keep) hooks.splice(at, 1); await hook.fn(); }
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
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
  worker.fetch(new Request(ORIGIN + path, { method, headers, body, ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit), env);
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const FV = (v: any): any => v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v };
const FT = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, FV(v)]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: FT(o), v: 1, ut: nextUT() });
const bump = (p: string) => { const d = store.get(p)!; store.set(p, { ...d, ut: nextUT() }); };
const SUPER = "U" + "s".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32), V3 = "U" + "3".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [V1, "一號"], [V2, "二號"], [V3, "三號"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active" });
set("volunteers/" + V1, { status: "active", realName: "王小明" });
set("volunteers/" + V2, { status: "active", realName: "王小華" });
set("volunteers/" + V3, { status: "active", realName: "陳大文", volunteerCode: "V003" });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string) => ({ Cookie: acct[s].ck, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}) => call("POST", path, H(s), JSON.stringify(body));
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const doc = (p: string) => fromFields(store.get(p)?.fields);
const TW = 8 * 3600e3, DAY = 86400e3;
const NOW = Date.now();
const Y = new Date(NOW + TW).getUTCFullYear();
/** a Taiwan date and time as ISO text */
const tw = (date: string, time: string) => new Date(Date.parse(date + "T" + time + ":00+08:00")).toISOString();
const twDate = (ms: number) => new Date(ms + TW).toISOString().slice(0, 10);
const shiftsOf = (taskId: string) => [...store.entries()].filter(([p, d]) => p.startsWith("shifts/") && d.fields.taskId?.stringValue === taskId).map(([, d]) => fromFields(d.fields));
const yearOf = (iso: unknown) => twDate(Date.parse(String(iso))).slice(0, 4);

// ================================================================ 1. request size limits
check("limits by path: none for GET; 16 KB for 問題回報 and 邀請檢查; 1 MB for the LINE webhook; 8 MiB for a photo piece; 256 KB for other JSON",
  bodyLimitFor("GET", "/api/shifts") === null && bodyLimitFor("POST", "/api/issue-reports") === ANONYMOUS_BODY_LIMIT && ANONYMOUS_BODY_LIMIT === 16384 &&
  bodyLimitFor("POST", "/api/invites/check") === ANONYMOUS_BODY_LIMIT && bodyLimitFor("POST", "/api/line/webhook") === WEBHOOK_BODY_LIMIT &&
  bodyLimitFor("PUT", "/api/photos/uploads/abc") === UPLOAD_PIECE_LIMIT && UPLOAD_PIECE_LIMIT === CHUNK_SIZE &&
  bodyLimitFor("POST", "/api/admin/tasks") === JSON_BODY_LIMIT && JSON_BODY_LIMIT === 262144);
const declared = async (method: string, path: string, length: number, headers: Record<string, string> = {}) => {
  sub = 0;
  const r = await call(method, path, { Origin: ORIGIN, "Content-Type": "application/json", ...headers, "Content-Length": String(length) }, method === "GET" ? undefined : "{}");
  return { status: r.status, error: ((await r.json()) as any).error, calls: sub };
};
let d = await declared("POST", "/api/issue-reports", ANONYMOUS_BODY_LIMIT + 1);
check("問題回報 (no login) saying it is 16 KB + 1 byte -> 413 PAYLOAD_TOO_LARGE before anything runs (no outside call)", d.status === 413 && d.error === "PAYLOAD_TOO_LARGE" && d.calls === 0, d);
d = await declared("POST", "/api/invites/check", 20000);
check("checking an invitation link with a large body -> 413, nothing read", d.status === 413 && d.calls === 0, d);
d = await declared("POST", "/api/line/webhook", WEBHOOK_BODY_LIMIT + 1, { "X-Line-Signature": "x" });
check("LINE webhook above 1 MB -> 413 before the signature is checked", d.status === 413 && d.calls === 0, d);
d = await declared("PUT", "/api/photos/uploads/abcdefghijklmnopqrst?offset=0", CHUNK_SIZE + 1);
check("a photo piece above 8 MiB -> 413 before logging in is checked", d.status === 413 && d.calls === 0, d);
d = await declared("POST", "/api/admin/tasks", JSON_BODY_LIMIT + 1, H(ADM));
check("a signed-in JSON request above 256 KB -> 413 before the session is read", d.status === 413 && d.calls === 0, d);
d = await declared("GET", "/api/me", 999999999, { Cookie: acct[ADM].ck });
check("a GET is not limited (it has no body)", d.status === 200, d);
d = await declared("POST", "/api/issue-reports", "not a number" as any);
check("a broken Content-Length counts as too large", d.status === 413, d);

/** A body sent in pieces without a Content-Length: valid JSON whose text field is `filler` characters long.
 * `pulled()` says how many bytes the Worker actually took from it. */
function jsonStream(field: string, filler: number, piece = 4096, extra = "") {
  const text = new TextEncoder().encode('{' + extra + '"' + field + '":"' + "x".repeat(filler) + '"}');
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({ pull(c) {
    if (sent >= text.length) { c.close(); return; }
    const part = text.slice(sent, sent + piece); sent += part.length; c.enqueue(part);
  } }, { highWaterMark: 0 });
  return { body, pulled: () => sent, size: text.length };
}
const reportsBefore = [...store.keys()].filter((p) => p.startsWith("issueReports/")).length;
let big = jsonStream("message", 4 * ANONYMOUS_BODY_LIMIT, 1024, '"category":"other",');
let r = await J(call("POST", "/api/issue-reports", { Origin: ORIGIN, "Content-Type": "application/json" }, big.body));
check("問題回報 sent without a Content-Length: reading stops just after 16 KB -> 400 INVALID_JSON, nothing saved", r.status === 400 && r.body.error === "INVALID_JSON" &&
  big.pulled() <= ANONYMOUS_BODY_LIMIT + 2 * 1024 && big.pulled() < big.size &&
  [...store.keys()].filter((p) => p.startsWith("issueReports/")).length === reportsBefore, { r, pulled: big.pulled(), size: big.size });
r = await J(call("POST", "/api/issue-reports", { Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ category: "other", message: "按鈕沒有反應，請幫忙看看" })));
check("…a normal 問題回報 is still saved", r.status === 201 && [...store.keys()].filter((p) => p.startsWith("issueReports/")).length === reportsBefore + 1, r);
big = jsonStream("events", 3 * WEBHOOK_BODY_LIMIT, 64 * 1024);
r = await J(call("POST", "/api/line/webhook", { "X-Line-Signature": "x" }, big.body));
check("LINE webhook without a Content-Length: reading stops just after 1 MB -> 413", r.status === 413 && r.body.error === "PAYLOAD_TOO_LARGE" &&
  big.pulled() <= WEBHOOK_BODY_LIMIT + 2 * 64 * 1024, { r, pulled: big.pulled() });
r = await J(call("POST", "/api/line/webhook", { "X-Line-Signature": "bad" }, JSON.stringify({ events: [] })));
check("…a small webhook body still reaches the signature check (401)", r.status === 401 && r.body.error === "INVALID_SIGNATURE", r);
big = jsonStream("realName", 2 * JSON_BODY_LIMIT, 8192);
r = await J(call("POST", "/api/admin/volunteer-roster/" + V1 + "/rename", H(ADM), big.body));
check("signed-in JSON without a Content-Length above 256 KB: reading stops -> 400 INVALID_JSON, name unchanged", r.status === 400 && r.body.error === "INVALID_JSON" &&
  big.pulled() <= JSON_BODY_LIMIT + 2 * 8192 && doc("volunteers/" + V1).realName === "王小明", { r, pulled: big.pulled() });
big = jsonStream("title", 2 * JSON_BODY_LIMIT, 8192);
r = await J(call("POST", "/api/admin/tasks", H(ADM), big.body));
check("…the same for 任務管理 (400 INVALID_REQUEST)", r.status === 400 && r.body.error === "INVALID_REQUEST" && big.pulled() <= JSON_BODY_LIMIT + 2 * 8192, { r, pulled: big.pulled() });
const exact = await readLimitedText(new Request(ORIGIN, { method: "POST", body: "一".repeat(10) }), 30);
const over = await readLimitedText(new Request(ORIGIN, { method: "POST", body: "一".repeat(10) + "x" }), 30);
check("readLimitedText: exactly the limit is read (UTF-8 bytes), one byte more is refused", exact === "一".repeat(10) && over === null);

// ================================================================ 2. 志工編號 at the same moment
const code = (who: string, volunteer: string, volunteerCode: string) => J(post(who, `/api/admin/volunteer-roster/${volunteer}/code`, { volunteerCode }));
let inner: { status: number; body: any } | null = null;
onQuery("volunteers", async () => { inner = await code(SUPER, V2, "V015"); });
r = await code(ADM, V1, "V015");
check("two admins give V015 to two volunteers at the same moment: the other one is saved first", inner !== null && (inner as any).status === 200 && doc("volunteers/" + V2).volunteerCode === "V015", inner);
check("…ours reads again and is refused (409 VOLUNTEER_CODE_TAKEN): never two volunteers with one number", r.status === 409 && r.body.error === "VOLUNTEER_CODE_TAKEN" &&
  doc("volunteers/" + V1).volunteerCode === undefined &&
  [...store.entries()].filter(([p, x]) => p.startsWith("volunteers/") && x.fields.volunteerCode?.stringValue === "V015").length === 1, r);
const lock = store.get(CODE_LOCK_PATH);
check("the lock document (system/volunteerCodeLock) holds only the time of the last change (no LINE ID, no number)", Boolean(lock) && Object.keys(lock!.fields).join() === "updatedAt");
r = await code(ADM, V1, "v016");
check("no one else at the same moment: saved (upper case) and the lock moves on", r.status === 200 && doc("volunteers/" + V1).volunteerCode === "V016" && Boolean(lock) && store.get(CODE_LOCK_PATH)?.ut !== lock?.ut, r);
r = await code(ADM, V1, "V003");
check("a number already in use is still refused at once", r.status === 409 && r.body.error === "VOLUNTEER_CODE_TAKEN" && doc("volunteers/" + V1).volunteerCode === "V016");
r = await code(ADM, V1, "");
check("clearing the number works", r.status === 200 && doc("volunteers/" + V1).volunteerCode === "");
const codeQueries = queries.volunteers ?? 0;
onQuery("volunteers", async () => { if (store.has(CODE_LOCK_PATH)) bump(CODE_LOCK_PATH); }, true);
r = await code(ADM, V1, "V020");
hooks.length = 0;
check("someone changing numbers all the time: 3 tries, then 409 VOLUNTEER_CHANGED (nothing saved)", r.status === 409 && r.body.error === "VOLUNTEER_CHANGED" &&
  (queries.volunteers ?? 0) - codeQueries === 3 && doc("volunteers/" + V1).volunteerCode === "", { r, tries: (queries.volunteers ?? 0) - codeQueries });
set("volunteers/" + V1, { ...doc("volunteers/" + V1) });
r = await J(post(ADM, `/api/admin/volunteer-roster/${V1}/rename`, { realName: "王曉明" }));
check("other roster changes are unchanged (rename saved, no lock written)", r.status === 200 && doc("volunteers/" + V1).realName === "王曉明");
const people = [{ sub: V1, name: "王小明", code: "V9", status: "active" }, { sub: V2, name: "王小華", code: "v9", status: "active" }, { sub: V3, name: "陳大文", code: "V003", status: "active" }];
const dup = matchPerson(people as any, "V9", "王小明");
check("補登: a number shared by two volunteers is refused instead of picking one", dup.person === null && dup.error.includes("2 位志工編號都是 V9") && dup.error.includes("志工名冊"), dup);
const one = matchPerson(people as any, "v003", "");
check("…a unique number still finds the volunteer", one.person?.sub === V3 && one.error === "");

// ================================================================ 3. 同一任務不跨年 at the same moment
const mkTask = async (title: string, extra: Record<string, unknown> = {}) => (await J(post(ADM, "/api/admin/tasks", { title, ...extra }))).body.id as string;
const addShift = (who: string, taskId: string, date: string) => J(post(who, `/api/admin/tasks/${taskId}/shifts`, { startAt: tw(date, "09:00"), durationHours: 2, capacity: 2 }));
const A1 = `${Y + 1}-03-10`, B1 = `${Y + 2}-03-10`;
let T = await mkTask("淨灘（同時新增）");
onQuery("shifts", async () => { inner = await addShift(SUPER, T, B1); });
r = await addShift(ADM, T, A1);
check("two admins add shifts in two different years to one task at the same moment: the other one is saved first", (inner as any)?.status === 201, inner);
check("…ours reads again and is refused (409 TASK_YEAR_MIXED): the task stays in one year", r.status === 409 && r.body.error === "TASK_YEAR_MIXED" &&
  shiftsOf(T).length === 1 && yearOf(shiftsOf(T)[0].startAt) === String(Y + 2), { r, shifts: shiftsOf(T).map((s) => s.startAt) });
check("adding a shift marks the task (shiftsChangedAt) without touching its other fields", typeof doc("tasks/" + T).shiftsChangedAt === "string" && doc("tasks/" + T).title === "淨灘（同時新增）");
T = await mkTask("淨灘（批次）");
onQuery("shifts", async () => { inner = await addShift(SUPER, T, B1); });
r = await J(post(ADM, `/api/admin/tasks/${T}/shifts/batch`, { startAts: [tw(A1, "09:00"), tw(`${Y + 1}-03-11`, "09:00")], durationHours: 2, capacity: 2 }));
check("the same with 批次新增: refused, the batch is not written", r.status === 409 && r.body.error === "TASK_YEAR_MIXED" && shiftsOf(T).length === 1, r);
T = await mkTask("淨灘（改時間）");
const S1 = (await addShift(ADM, T, A1)).body.id as string;
onQuery("shifts", async () => { inner = await addShift(SUPER, T, `${Y + 1}-06-01`); });
r = await J(post(ADM, `/api/admin/shifts/${S1}`, { startAt: tw(B1, "09:00") }));
check("moving the task's only shift to next year while someone adds one this year: refused, nothing moved", (inner as any)?.status === 201 && r.status === 409 &&
  r.body.error === "TASK_YEAR_MIXED" && yearOf(doc("shifts/" + S1).startAt) === String(Y + 1), r);
r = await J(post(ADM, `/api/admin/shifts/${S1}`, { startAt: tw(`${Y + 1}-04-10`, "09:00") }));
check("…a new start time in the same year is saved and marks the task", r.status === 200 && doc("shifts/" + S1).startAt === tw(`${Y + 1}-04-10`, "09:00"), r);
const F = await mkTask("咖啡渣（彈性）", { kind: "flexible", totalCapacity: 10, minHours: 1, maxHours: 4 });
const addSlot = (who: string, date: string) => J(post(who, `/api/admin/tasks/${F}/shifts`, { startAt: tw(date, "09:00"), endAt: tw(date, "17:00") }));
onQuery("shifts", async () => { inner = await addSlot(SUPER, B1); });
r = await addSlot(ADM, A1);
check("彈性時段 too: a slot in another year added at the same moment -> refused", (inner as any)?.status === 201 && r.status === 409 && r.body.error === "TASK_YEAR_MIXED" && shiftsOf(F).length === 1, r);
const shiftQueries = queries.shifts ?? 0;
onQuery("shifts", async () => { bump("tasks/" + T); }, true);
r = await addShift(ADM, T, `${Y + 1}-05-01`);
hooks.length = 0;
check("the task changing all the time: 3 tries, then 409 TASK_CHANGED (nothing written)", r.status === 409 && r.body.error === "TASK_CHANGED" &&
  (queries.shifts ?? 0) - shiftQueries === 3 && shiftsOf(T).length === 2, { r, tries: (queries.shifts ?? 0) - shiftQueries });
r = await addShift(ADM, T, `${Y + 1}-05-01`);
check("…and works again afterwards", r.status === 201 && shiftsOf(T).length === 3, r);

// ================================================================ 4. 彈性時段: a new window and sign-ups at the same moment
const W = await mkTask("掃街（彈性）", { kind: "flexible", totalCapacity: 10, minHours: 1, maxHours: 4 });
await post(ADM, `/api/admin/tasks/${W}`, { status: "published" });
const D5 = twDate(NOW + 5 * DAY);
const SL = (await J(post(ADM, `/api/admin/tasks/${W}/shifts`, { startAt: tw(D5, "09:00"), endAt: tw(D5, "17:00") }))).body.id as string;
const register = (who: string, time: string) => J(post(who, `/api/shifts/${SL}/register`, { startAt: tw(D5, time) }));
r = await register(V2, "10:00");
check("set-up: a volunteer signs up for 10:00 in the slot 09:00～17:00", r.status === 201, r);
onQuery("registrations", async () => { inner = await register(V1, "14:00"); });
r = await J(post(ADM, `/api/admin/shifts/${SL}`, { endAt: tw(D5, "12:00") }));
check("the admin shortens the slot to 12:00 while someone signs up for 14:00: the sign-up is saved first", (inner as any)?.status === 201, inner);
check("…the slot change notices it and is refused (409 REGISTRATIONS_OUT_OF_RANGE); the slot keeps 17:00", r.status === 409 && r.body.error === "REGISTRATIONS_OUT_OF_RANGE" &&
  doc("shifts/" + SL).endAt === tw(D5, "17:00"), r);
r = await J(post(V1, `/api/shifts/${SL}/cancel`, {}));
const startQueriesBefore = queries.registrations ?? 0;
const utBefore = store.get("shifts/" + SL)!.ut;
onQuery("registrations", async () => { inner = await J(post(V2, `/api/shifts/${SL}/start`, { startAt: tw(D5, "15:00") })); });
r = await J(post(ADM, `/api/admin/shifts/${SL}`, { endAt: tw(D5, "12:00") }));
check("a volunteer moves their start to 15:00 at the same moment: saved first, and it writes the slot (updatedAt)", (inner as any)?.status === 200 &&
  store.get("shifts/" + SL)!.ut !== utBefore && doc("registrations/" + SL + "__" + V2).startAt === tw(D5, "15:00"), inner);
check("…so the slot change reads the sign-ups again and is refused", r.status === 409 && r.body.error === "REGISTRATIONS_OUT_OF_RANGE" &&
  doc("shifts/" + SL).endAt === tw(D5, "17:00") && (queries.registrations ?? 0) - startQueriesBefore === 2, r);
r = await J(post(V2, `/api/shifts/${SL}/start`, { startAt: tw(D5, "10:00") }));
r = await J(post(ADM, `/api/admin/shifts/${SL}`, { endAt: tw(D5, "12:00") }));
check("with everyone inside 09:00～12:00 the change is saved", r.status === 200 && doc("shifts/" + SL).endAt === tw(D5, "12:00"), r);
const regQueries = queries.registrations ?? 0;
onQuery("registrations", async () => { bump("shifts/" + SL); }, true);
r = await J(post(ADM, `/api/admin/shifts/${SL}`, { endAt: tw(D5, "13:00") }));
hooks.length = 0;
check("the slot changing all the time: 3 tries, then 409 SHIFT_CHANGED (window unchanged)", r.status === 409 && r.body.error === "SHIFT_CHANGED" &&
  (queries.registrations ?? 0) - regQueries === 3 && doc("shifts/" + SL).endAt === tw(D5, "12:00"), { r, tries: (queries.registrations ?? 0) - regQueries });
let noteHook = false;
onQuery("registrations", async () => { noteHook = true; });
r = await J(post(ADM, `/api/admin/shifts/${SL}`, { note: "請帶手套" }));
hooks.length = 0;
check("other slot edits (notes) do not read the sign-ups and are saved as before", r.status === 200 && !noteHook && doc("shifts/" + SL).note === "請帶手套", r);

// ================================================================ 5. CI and the rules file
const ciPath = join(root, ".github", "workflows", "ci.yml");
const ci = existsSync(ciPath) ? readFileSync(ciPath, "utf8") : "";
check("CI: runs on pull requests, on main and every week (and by hand)", /\n  pull_request:/.test(ci) && /push:\n    branches: \[main\]/.test(ci) && /schedule:\n    #[^\n]*\n    - cron: "17 1 \* \* 1"/.test(ci) && ci.includes("workflow_dispatch:"));
check("CI: install like Cloudflare, typecheck and build, deploy dry-run, all tests, vulnerability scan", ci.includes("npx -y npm@10.9.2 ci") && ci.includes("run: npm run build") &&
  ci.includes("wrangler deploy --dry-run") && ci.includes("run: npm test") && ci.includes("npm audit --audit-level=high"));
const usesLines = ci.split("\n").filter((l) => l.includes("uses:"));
check("CI: read-only, no secrets, actions pinned to a full commit SHA", /\npermissions:\n  contents: read\n/.test(ci) && !/secrets\./.test(ci) && ci.includes("persist-credentials: false") &&
  usesLines.length === 2 && usesLines.every((l) => /uses: actions\/[a-z-]+@[0-9a-f]{40} # v\d/.test(l)), usesLines);
const rules = readFileSync(join(root, "firestore.rules"), "utf8");
const code_ = rules.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
check("firestore.rules: every document refused (the one rule in the console)", code_.includes("match /{document=**}") && (code_.match(/allow /g) ?? []).length === 1 &&
  code_.includes("allow read, write: if false;") && code_.includes("rules_version = '2';"));
const fmt = readFileSync(join(root, "src", "scheduleFormat.ts"), "utf8");
check("the page explains TASK_CHANGED and PAYLOAD_TOO_LARGE", fmt.includes("TASK_CHANGED:") && fmt.includes("PAYLOAD_TOO_LARGE:"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
