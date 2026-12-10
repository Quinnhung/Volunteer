import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { buildPromo, dateRangesText, promotable, taskLines } from "../src/promoText";
import { batchDates } from "../src/BatchShiftForm";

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



// ================================================================ R18: batch shifts
const T = "T".repeat(20);
set("tasks/" + T, { title: "堆肥及咖啡渣作業", description: "", location: "", status: "published", createdAt: new Date() });
const shiftsOf = () => [...store.entries()].filter(([p, d]) => p.startsWith("shifts/") && d.fields.taskId?.stringValue === T);
// R40: the dates follow the calendar (20 days from now, all in one Taiwan year; the shifts are created in the future, so
// volunteers see them whenever the tests run). Before R40 they were fixed December 2026 dates.
const TWMS = 8 * 3600e3;
const dayStr = (ms: number) => new Date(ms + TWMS).toISOString().slice(0, 10);
let baseMs = Date.now() + 20 * 86400e3;
if (dayStr(baseMs).slice(0, 4) !== dayStr(baseMs + 11 * 86400e3).slice(0, 4)) baseMs = Date.parse(dayStr(baseMs + 11 * 86400e3).slice(0, 4) + "-01-05T00:00:00+08:00");
const D = (n: number) => dayStr(baseMs + n * 86400e3);
const at = (n: number, hm: string) => D(n) + "T" + hm + ":00+08:00";
const utc = (n: number, hm: string) => new Date(at(n, hm)).toISOString();
const days = [D(0), D(1), D(2), D(3), D(4)];
const startAts = days.flatMap(d => [d + "T08:30:00+08:00", d + "T15:00:00+08:00"]);
const base = { durationHours: 1, durationMaxHours: 3, capacity: 3, location: "新店廠", note: "可自行安排到廠時間" };
let b = await J(post(ADM, `/api/admin/tasks/${T}/shifts/batch`, { ...base, startAts }));
const made = shiftsOf().map(([, d]) => d.fields);
check("batch: 10 shifts created in one go, same settings, sign-up open immediately", b.status === 201 && b.body.created === 10 && made.length === 10 &&
  made.every(f => f.capacity.integerValue === "3" && f.durationHours.integerValue === "1" && f.durationMaxHours.integerValue === "3" && f.status.stringValue === "open" &&
    f.location.stringValue === "新店廠" && f.note.stringValue === "可自行安排到廠時間" && f.signupOpensAt.nullValue === null && f.signupClosesAt.nullValue === null &&
    f.registeredCount.integerValue === "0") && made.some(f => f.startAt.timestampValue === utc(0, "08:30") && f.endAt.timestampValue === utc(0, "11:30")) &&
  made.some(f => f.startAt.timestampValue === utc(4, "15:00")), { b, n: made.length });
check("batch: one audit entry", audits("shift_batch_create") === 1);
const before = shiftsOf().length;
const bad = async (body: unknown) => (await J(post(ADM, `/api/admin/tasks/${T}/shifts/batch`, body))).body.error;
check("batch validation: empty / not a list / >60 / duplicate / not on half hour / bad length / bad capacity",
  await bad({ ...base, startAts: [] }) === "INVALID_STARTAT" && await bad({ ...base, startAts: at(6, "08:30") }) === "INVALID_STARTAT" &&
  await bad({ ...base, startAts: Array.from({ length: 61 }, (_, i) => new Date(Date.UTC(2027, 0, 1) + i * 3600000).toISOString()) }) === "TOO_MANY_SHIFTS" &&
  await bad({ ...base, startAts: [at(7, "08:30"), at(7, "08:30")] }) === "DUPLICATE_STARTAT" &&
  await bad({ ...base, startAts: [at(7, "08:30"), at(8, "08:15")] }) === "INVALID_STARTAT" &&
  await bad({ ...base, durationMaxHours: 1, startAts: [at(7, "08:30")] }) === "INVALID_DURATION" &&
  await bad({ ...base, capacity: 0, startAts: [at(7, "08:30")] }) === "INVALID_CAPACITY");
check("batch: nothing created when any time is invalid (all or nothing)", shiftsOf().length === before);
check("batch: unknown task 404, volunteer 403, CSRF required", (await post(ADM, `/api/admin/tasks/${"Z".repeat(20)}/shifts/batch`, { ...base, startAts: [at(7, "08:30")] })).status === 404 &&
  (await post(V2, `/api/admin/tasks/${T}/shifts/batch`, { ...base, startAts: [at(7, "08:30")] })).status === 403 &&
  (await call("POST", `/api/admin/tasks/${T}/shifts/batch`, { Cookie: acct[ADM].ck, Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ ...base, startAts: [at(7, "08:30")] }))).status === 403);
b = await J(post(ADM, `/api/admin/tasks/${T}/shifts/batch`, { ...base, signupOpensAt: at(-4, "20:00"), startAts: [at(7, "08:30"), at(8, "08:30")] }));
check("batch: shared sign-up opening time saved on every shift", b.status === 201 && shiftsOf().filter(([, d]) => d.fields.signupOpensAt?.timestampValue === utc(-4, "20:00")).length === 2, b);
check("batch: opening time after a shift start / not on the hour -> rejected, nothing created", await bad({ ...base, signupOpensAt: at(9, "09:00"), startAts: [at(10, "08:30"), at(9, "08:30")] }) === "INVALID_SIGNUP_WINDOW" &&
  await bad({ ...base, signupOpensAt: at(-4, "20:30"), startAts: [at(10, "08:30")] }) === "INVALID_SIGNUPOPENSAT" && shiftsOf().length === before + 2);
// R39: every 30 minutes over two days, so the task stays in one year (D-080)
check("batch: exactly 60 allowed", (await post(ADM, `/api/admin/tasks/${T}/shifts/batch`, { ...base, startAts: Array.from({ length: 60 }, (_, i) => new Date(Date.parse(D(10) + "T00:00:00Z") + i * 1800000).toISOString()) })).status === 201 && shiftsOf().length === before + 62);
check("volunteers see the new shifts after publishing", (await J(get(V2, "/api/shifts"))).body.items.filter((i: any) => i.taskId === T || i.task?.id === T).length >= 10 ||
  (await J(get(V2, "/api/shifts"))).body.items.length >= 10);

// ================================================================ R18: 註銷志工資格 (revoke)
for (const s of [SUPER, V1, V2]) set("volunteerApplications/" + s, { lineSub: s, realName: "x", status: "approved", appliedAt: new Date(), rejectedCount: 0 });
let rl = await J(get(ADM, "/api/admin/volunteer-roster"));
check("roster marks the super admin", rl.body.items.find((i: any) => i.id === SUPER)?.isSuperAdmin === true && rl.body.items.find((i: any) => i.id === V2)?.isSuperAdmin === false);
check("admin cannot revoke the super admin -> 403", (await J(post(ADM, `/api/admin/volunteer-roster/${SUPER}/revoke`))).body.error === "CANNOT_CHANGE_SUPER_ADMIN" && store.has("volunteers/" + SUPER));
check("revoke needs CSRF; volunteer cannot revoke", (await call("POST", `/api/admin/volunteer-roster/${V2}/revoke`, { Cookie: acct[ADM].ck, Origin: ORIGIN }, "{}")).status === 403 &&
  (await post(V1, `/api/admin/volunteer-roster/${V2}/revoke`)).status === 403);
let rv = await J(post(ADM, `/api/admin/volunteer-roster/${V2}/revoke`));
check("revoke: volunteer record removed, application marked revoked, audit", rv.status === 200 && !store.has("volunteers/" + V2) &&
  store.get("volunteerApplications/" + V2)?.fields.status.stringValue === "revoked" && store.get("volunteerApplications/" + V2)?.fields.revokedBy.stringValue === ADM && audits("volunteer_revoke") === 1, rv);
check("revoked person: not in roster, no volunteer role, cannot see shifts", !(await J(get(ADM, "/api/admin/volunteer-roster"))).body.items.some((i: any) => i.id === V2) &&
  ((await J(get(V2, "/api/me"))).body.roles.volunteer === null) && (await get(V2, "/api/shifts")).status === 403);
check("revoked person can apply again -> pending", (await J(call("POST", "/api/applications", { ...H(V2) }, JSON.stringify({ realName: "王小華", consent: true })))).status === 201 &&
  store.get("volunteerApplications/" + V2)?.fields.status.stringValue === "pending");
check("revoke again -> 404", (await post(ADM, `/api/admin/volunteer-roster/${V2}/revoke`)).status === 404);
rv = await J(post(SUPER, `/api/admin/volunteer-roster/${SUPER}/revoke`));
const me = (await J(get(SUPER, "/api/me"))).body;
check("super admin may revoke own volunteer qualification and stays super admin", rv.status === 200 && !store.has("volunteers/" + SUPER) && me.roles.volunteer === null && me.roles.admin === "super_admin", me);
set("volunteers/" + "U" + "7".repeat(32), { status: "active", realName: "無申請紀錄", approvedAt: new Date() });
check("revoke works without an application record", (await post(ADM, `/api/admin/volunteer-roster/${"U" + "7".repeat(32)}/revoke`)).status === 200 && !store.has("volunteers/U" + "7".repeat(32)));
check("unknown action -> 404", (await post(ADM, `/api/admin/volunteer-roster/${V1}/remove`)).status === 404);

// ================================================================ R18: delete problem reports
const rid = "R".repeat(20);
set("issueReports/" + rid, { category: "ui", message: "測試回報", status: "new", createdAt: new Date() });
check("delete report: admin 403, volunteer 403, needs CSRF", (await post(ADM, `/api/admin/issue-reports/${rid}/delete`)).status === 403 &&
  (await post(V1, `/api/admin/issue-reports/${rid}/delete`)).status === 403 &&
  (await call("POST", `/api/admin/issue-reports/${rid}/delete`, { Cookie: acct[SUPER].ck, Origin: ORIGIN }, "{}")).status === 403 && store.has("issueReports/" + rid));
check("super admin deletes report -> gone, audit", (await post(SUPER, `/api/admin/issue-reports/${rid}/delete`)).status === 200 && !store.has("issueReports/" + rid) && audits("issue_report_delete") === 1);
check("delete again / bad id -> 404, GET -> 405", (await post(SUPER, `/api/admin/issue-reports/${rid}/delete`)).status === 404 &&
  (await post(SUPER, "/api/admin/issue-reports/bad.id/delete")).status === 404 && (await get(SUPER, `/api/admin/issue-reports/${rid}/delete`)).status === 405);
check("status change still works on the old path", (set("issueReports/" + "S".repeat(20), { category: "ui", message: "m", status: "new", createdAt: new Date() }), (await post(SUPER, `/api/admin/issue-reports/${"S".repeat(20)}`, { status: "done" })).status === 200));

// ================================================================ R18: LINE promotion text (pure functions)
const NOW = Date.parse("2026-12-01T00:00:00Z");
const sh = (start: string, extra: Partial<Record<string, unknown>> = {}) => ({ startAt: start, durationHours: 1, durationMaxHours: 3, capacity: 1, registeredCount: 0,
  status: "open", location: "", note: "可自行安排到廠時間，值勤至少1小時", signupClosesAt: null, ...extra }) as any;
const workdays = ["2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
check("date ranges: working days across weekends -> one range + 上班日開放", dateRangesText(workdays) === "12/02～12/11，上班日開放", dateRangesText(workdays));
check("date ranges: gap on a working day splits (11月 example)", dateRangesText(["2026-11-19", "2026-11-20", "2026-11-23", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"]) === "11/19～11/23，11/25～11/30，上班日開放");
check("date ranges: weekends only -> listed with weekday", dateRangesText(["2026-12-19", "2026-12-26"]) === "12/19（六），12/26（六）", dateRangesText(["2026-12-19", "2026-12-26"]));
check("date ranges: daily incl. weekend -> plain range", dateRangesText(["2026-12-18", "2026-12-19", "2026-12-20"]) === "12/18～12/20");
const compost = { task: { title: "堆肥及咖啡渣作業", description: "協助堆肥翻堆與咖啡渣收集", location: "新店廠" },
  shifts: [...workdays.slice(0, 3).flatMap(d => [sh(d + "T08:30:00+08:00"), sh(d + "T15:00:00+08:00")]),
    sh("2026-11-30T08:30:00+08:00"), sh("2026-12-05T08:30:00+08:00", { status: "cancelled" }), sh("2026-12-08T08:30:00+08:00", { signupClosesAt: "2026-11-30T12:00:00Z" })] };
check("promotable: only open, future, sign-up not closed", promotable(compost.shifts, NOW).length === 6);
const one = taskLines(compost, null, NOW);
check("task lines (12月 example style)", one[0] === "📌 堆肥及咖啡渣作業" && one[1] === "📅 12/02～12/04，上班日開放" && one[2] === "🕣 值勤時段：上午8:30起 或 下午15:00起" &&
  one[3] === "👥 合計6個名額。" && one[4] === "⏰ 可自行安排到廠時間，值勤至少1小時，每次值勤約1～3小時。" && one[5] === "📍 地點：新店廠" && one[6] === "服務內容：協助堆肥翻堆與咖啡渣收集", one);
const bag = { task: { title: "堆肥成品裝袋", description: "", location: "" }, shifts: [sh("2026-11-24T14:00:00+08:00", { durationHours: 3, durationMaxHours: null, capacity: 4, note: "" })] };
const two = taskLines(bag, 1, Date.parse("2026-11-20T00:00:00Z"));
check("single shift: date + time range on one line (11月 example style)", two.join("|") === "📌 1. 堆肥成品裝袋|📅 11/24（二） 14:00～17:00|👥 名額：4位", two);
check("remaining places shown when some are taken", taskLines({ task: bag.task, shifts: [sh("2026-11-24T14:00:00+08:00", { durationHours: 3, durationMaxHours: null, capacity: 4, registeredCount: 3, note: "" })] }, null, Date.parse("2026-11-20T00:00:00Z"))[2] === "👥 名額：4位（尚餘1位）");
const msg = buildPromo([compost, bag], "https://example.test/#open", Date.parse("2026-11-20T00:00:00Z"));
check("full message: header months in order, numbered tasks, link at the end", msg.startsWith("📢【11～12月份值勤任務】\n\n📌 1. 堆肥及咖啡渣作業") && msg.includes("\n\n📌 2. 堆肥成品裝袋") &&
  msg.includes("👉 登記班次（請用 LINE 登入）：\nhttps://example.test/#open") && msg.endsWith("🌱 歡迎大家踴躍參與，謝謝！"), msg);
check("task without open shifts says so", taskLines({ task: bag.task, shifts: [] }, null, NOW)[1] === "📅 目前沒有開放登記的班次");
check("no HTML/escaping issues: text is plain", !/[<>]/.test(msg));

// ================================================================ R18: batch form date list
check("batchDates: Mon–Fri in two weeks", batchDates("2026-12-14", "2026-12-27", [false, true, true, true, true, true, false]).length === 10);
check("batchDates: reversed range -> none; weekends only", batchDates("2026-12-20", "2026-12-14", [true, true, true, true, true, true, true]).length === 0 &&
  batchDates("2026-12-14", "2026-12-27", [true, false, false, false, false, false, true]).join(",") === "2026-12-19,2026-12-20,2026-12-26,2026-12-27");

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
