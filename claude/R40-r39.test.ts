// R39 (2026-12-10, D-080): 補登服務紀錄 and one year per task.
// - src/backfill.ts: dates (also 民國年), times, hours, pasted rows (tab or comma), matching volunteers by number or name,
//   grouping into shifts (one task per activity and year), splitting into requests, the template
// - the switch in 系統設定 (super admin only, off by default, audit), the tool only while it is on
// - adding rows: tasks (published and over, like any finished task: R39-1), shifts, sign-ups marked present with hours, same rows again add nothing, a person added to
//   an existing shift later, skipped rows (not a volunteer, cancelled shift), checks, two requests at once, subrequests
// - imported service counts in 服務紀錄 and 志工名冊 at once; the tasks stay out of 任務清單 and 待處理
// - shifts of one task start in one year: new shift, batch, flexible slot, slot batch, moving a shift, copying a task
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

// ================================================================ R39
import { BACKFILL_COLUMNS, REQUEST_PEOPLE, REQUEST_SHIFTS, checkRows, groupShifts, matchPerson, parseDate, parseHours, parseTime, requestsOf, splitRows, templateCsv, totalsOf } from "../src/backfill";
import { stableId, taskIdFor, shiftIdFor } from "../worker/backfill";
import { ACTION_LABELS } from "../worker/backup";
const NOW = Date.now(), HOUR = 3600e3, DAY = 86400e3;
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");
const fields = (p: string) => { const d = store.get(p); return d ? Object.fromEntries(Object.entries(d.fields).map(([k, v]: [string, any]) => [k, v.stringValue ?? v.timestampValue ?? (v.integerValue !== undefined ? Number(v.integerValue) : v.booleanValue ?? (v.nullValue === null ? null : v))])) : null; };
const count = (prefix: string) => [...store.keys()].filter(k => k.startsWith(prefix)).length;
let r: any;
const V3 = "U" + "3".repeat(32), V4 = "U" + "4".repeat(32), V5 = "U" + "5".repeat(32), GONE = "U" + "9".repeat(32);
set("volunteers/" + V2, { status: "active", realName: "王小華", displayName: "小華", volunteerCode: "V002" });
set("volunteers/" + V3, { status: "active", realName: "陳大明", volunteerCode: "V003" });
set("volunteers/" + V4, { status: "active", realName: "林美", volunteerCode: "" });
set("volunteers/" + V5, { status: "revoked", realName: "林美", volunteerCode: "V005" });
const people = [
  { sub: V2, name: "王小華", code: "V002", status: "active" }, { sub: V3, name: "陳大明", code: "V003", status: "active" },
  { sub: V4, name: "林美", code: "", status: "active" }, { sub: V5, name: "林美", code: "V005", status: "revoked" },
];

// ---------------------------------------------------------------- 1. reading the pasted rows (src/backfill.ts)
check("dates: 2026-03-15, 2026/3/15, 2026.3.5, 民國 115/3/15; impossible dates refused", parseDate("2026-03-15") === "2026-03-15" && parseDate("2026/3/15") === "2026-03-15" &&
  parseDate("2026.3.5") === "2026-03-05" && parseDate("115/3/15") === "2026-03-15" && parseDate("2026年3月15日") === "2026-03-15" && parseDate("2026-02-30") === null && parseDate("3/15") === null);
check("times: 9:00, 下午 2:00, 2:30 PM, 9:00:00; empty is allowed; 25:00 refused", parseTime("9:00") === "09:00" && parseTime("下午 2:00") === "14:00" && parseTime("2:30 PM") === "14:30" &&
  parseTime("9:00:00") === "09:00" && parseTime("") === "" && parseTime("25:00") === null && parseTime("九點") === null);
check("hours: whole 1～8 (3, 3.0, 3 小時); 0, 9 and 2.5 refused", parseHours("3") === 3 && parseHours("3.0") === 3 && parseHours("3 小時") === 3 && parseHours("0") === null && parseHours("9") === null && parseHours("2.5") === null);
check("pasted from a spreadsheet (tabs) or a CSV file (commas, quotes)", JSON.stringify(splitRows("a\tb\r\nc\td")) === JSON.stringify([["a", "b"], ["c", "d"]]) &&
  JSON.stringify(splitRows('a,"b, c","d ""e"""')) === JSON.stringify([["a", "b, c", 'd "e"']]));
check("volunteer by number (name only a warning when different), by unique name; unknown and same-name refused",
  matchPerson(people, "v002", "")?.person?.sub === V2 && matchPerson(people, "V002", "王大華").warning.includes("以志工編號為準") && matchPerson(people, "", "陳 大明").person?.sub === V3 &&
  matchPerson(people, "V999", "王小華").error.includes("V999") && matchPerson(people, "", "林美").error.includes("2 位") && matchPerson(people, "V005", "林美").person?.sub === V5 &&
  matchPerson(people, "", "").error !== "");
const pasted = [BACKFILL_COLUMNS.join("\t"),
  "2026/3/15\t9:00\t3\t淨灘\t福隆海灘\tV002\t王小華",
  "2026/3/15\t9:00\t4\t淨灘\t\t\t陳大明",
  "2026/4/12\t\t2\t淨灘\t福隆海灘\tV002\t",
  "2025/12/20\t14:00\t2\t淨灘\t\tV003\t",
  "2026/5/1\t9:15\t2\t巡守\t\tV002\t",
  "2026/5/2\t9:00\t9\t巡守\t\tV002\t",
  "2026/5/3\t9:00\t2\t巡守\t\t\t林美",
  "2026/3/15\t9:00\t3\t淨灘\t\tV002\t",
  new Date(NOW + 2 * DAY).toISOString().slice(0, 10) + "\t9:00\t2\t巡守\t\tV002\t",
  "\t\t\t\t\t\t",
  "2026/6/1\t08:30\t2\t巡守\t公園\tV005\t林美"].join("\n");
const checked = checkRows(pasted, people, NOW);
const rowAt = (line: number) => checked.rows.find(x => x.line === line)!;
check("checking rows: header and empty rows skipped; each problem named on its row", checked.rows.length === 10 && rowAt(2).errors.length === 0 &&
  rowAt(4).warnings.some(w => w.includes("09:00")) && rowAt(6).errors.some(e => e.includes("整點或半點")) && rowAt(7).errors.some(e => e.includes("1～8")) &&
  rowAt(8).errors.some(e => e.includes("2 位")) && rowAt(9).errors.some(e => e.includes("第 2 列")) && rowAt(10).errors.some(e => e.includes("還沒開始")) &&
  rowAt(12).warnings.some(w => w.includes("不是啟用中")), checked.rows.map(x => [x.line, x.errors, x.warnings]));
const okRows = checked.rows.filter(x => !x.errors.length);
const shifts = groupShifts(okRows);
const totals = totalsOf(checked.rows);
check("grouping: one shift per activity, date and time; 淨灘 2025 and 2026 are two tasks; in time order", shifts.length === 4 && shifts[0].date === "2025-12-20" &&
  shifts.find(s => s.date === "2026-03-15")!.people.length === 2 && totals.tasks === 3 && totals.ok === 5 && totals.hours === 3 + 4 + 2 + 2 + 2 &&
  JSON.stringify(totals.years) === JSON.stringify(["2025", "2026"]) && totals.errors === 5, { shifts, totals });
const big = Array.from({ length: 200 }, (_, i) => ({ sub: "U" + String(i).padStart(32, "0"), hours: 2 }));
const reqs = requestsOf([{ title: "大型活動", location: "", date: "2026-01-01", time: "09:00", people: big }, ...Array.from({ length: 50 }, (_, i) => ({ title: "x", location: "", date: "2026-02-" + String(i % 28 + 1).padStart(2, "0"), time: "09:00", people: [big[i]] }))]);
check("requests: at most " + REQUEST_SHIFTS + " shifts and " + REQUEST_PEOPLE + " people each; a big shift is split, nobody lost", reqs.every(q => q.length <= REQUEST_SHIFTS && q.reduce((n, s) => n + s.people.length, 0) <= REQUEST_PEOPLE) &&
  reqs.flat().reduce((n, s) => n + s.people.length, 0) === 250 && reqs[0][0].people.length === REQUEST_PEOPLE && reqs[1][0].title === "大型活動", reqs.map(q => [q.length, q.reduce((n, s) => n + s.people.length, 0)]));
const template = templateCsv();
check("template: BOM, the column names, two example rows that check cleanly", template.startsWith("﻿" + BACKFILL_COLUMNS.join(",")) &&
  checkRows(template, [{ sub: V2, name: "王小明", code: "V001", status: "active" }, { sub: V3, name: "陳小華", code: "", status: "active" }], NOW).rows.every(x => x.errors.length === 0));

// ---------------------------------------------------------------- 2. the switch in 系統設定
r = await J(get(ADM, "/api/admin/backfill"));
check("off by default; admins may ask; volunteers may not", r.status === 200 && r.body.enabled === false && (await get(V2, "/api/admin/backfill")).status === 403);
const entry = (title: string, date: string, time: string, list: Array<[string, number]>, location = "") => ({ title, location, date, time, people: list.map(([sub, hours]) => ({ sub, hours })) });
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("淨灘", "2026-03-15", "09:00", [[V2, 3]])] }));
check("while off: adding rows -> 403 BACKFILL_DISABLED, nothing written", r.status === 403 && r.body.error === "BACKFILL_DISABLED" && count("registrations/") === 0);
check("while off: the volunteer list for matching -> 403", (await J(get(ADM, "/api/admin/backfill/people"))).body.error === "BACKFILL_DISABLED");
check("only a super admin may turn it on", (await post(ADM, "/api/admin/backfill/switch", { enabled: true })).status === 403 && (await post(SUPER, "/api/admin/backfill/switch", { enabled: "yes" })).status === 400);
r = await J(post(SUPER, "/api/admin/backfill/switch", { enabled: true }));
check("super admin turns it on (recorded in the audit log)", r.status === 200 && r.body.enabled === true && (await J(get(ADM, "/api/admin/backfill"))).body.enabled === true && audits("backfill_open") === 1);
r = await J(get(ADM, "/api/admin/backfill/people"));
check("volunteer list for matching: LINE ID, name, number, status (also revoked)", r.status === 200 && r.body.items.some((p: any) => p.sub === V2 && p.code === "V002") &&
  r.body.items.some((p: any) => p.sub === V5 && p.status === "revoked"));

// ---------------------------------------------------------------- 3. adding rows
const first = [entry("淨灘", "2026-03-15", "09:00", [[V2, 3], [V3, 4]], "福隆海灘"), entry("淨灘", "2026-04-12", "09:00", [[V2, 2]]), entry("巡守", "2026-05-03", "09:00", [[V4, 2]])];
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: first }));
const t1 = await taskIdFor("淨灘", "2026-03-15"), s1 = await shiftIdFor(t1, "2026-03-15", "09:00"), s2 = await shiftIdFor(t1, "2026-04-12", "09:00");
const t2 = await taskIdFor("巡守", "2026-05-03");
check("added: 4 people, 11 hours, 2 tasks, 3 shifts", r.status === 200 && r.body.added === 4 && r.body.hours === 11 && r.body.tasksCreated === 2 && r.body.shiftsCreated === 3 && r.body.skipped.length === 0, r.body);
const task1 = fields("tasks/" + t1)!;
check("a task per activity and year: published like any finished task (R39-1, not 已封存), fixed shifts, marked imported, its period and number of shifts", task1.title === "淨灘" && task1.status === "published" && !!task1.publishedAt && task1.kind === "fixed" &&
  task1.imported === true && task1.year === "2026" && task1.location === "福隆海灘" && task1.shiftCount === 2 && task1.firstShiftAt === "2026-03-15T01:00:00.000Z" &&
  task1.lastShiftEndAt === "2026-04-12T03:00:00.000Z", task1);
const shift1 = fields("shifts/" + s1)!;
check("a shift per date and time: places = people, length = the longest hours", shift1.taskId === t1 && shift1.startAt === "2026-03-15T01:00:00.000Z" && shift1.durationHours === 4 &&
  shift1.endAt === "2026-03-15T05:00:00.000Z" && shift1.capacity === 2 && shift1.registeredCount === 2 && shift1.waitlistCount === 0 && shift1.location === "福隆海灘" && shift1.imported === true, shift1);
const reg1 = fields("registrations/" + s1 + "__" + V2)!;
check("a sign-up per row: active, marked present with its own hours, name from the roster, source import", reg1.status === "active" && reg1.attendance === "present" &&
  reg1.serviceHours === 3 && reg1.realName === "王小華" && reg1.source === "import" && reg1.attendanceBy === ADM && fields("registrations/" + s1 + "__" + V3)!.serviceHours === 4, reg1);
check("audit: one entry for the request, saying how many", audits("service_import") === 1 && [...store.values()].some(d => d.fields.action?.stringValue === "service_import" && d.fields.targetName?.stringValue === "新增 4 人次、11 小時（3 個新班次）"));
check("IDs are 20 letters or digits and always the same for the same activity, year, date and time", /^[A-Za-z0-9]{20}$/.test(t1) && /^[A-Za-z0-9]{20}$/.test(s1) &&
  t1 === await taskIdFor(" 淨灘 ", "2026-12-01") && t1 !== await taskIdFor("淨灘", "2025-12-01") && (await stableId("a")) !== (await stableId("b")));
const docsBefore = store.size;
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: first }));
check("the same rows again: nothing added, every row skipped as already recorded", r.status === 200 && r.body.added === 0 && r.body.skipped.length === 4 &&
  r.body.skipped.every((s: any) => s.reason === "ALREADY_RECORDED") && store.size === docsBefore && audits("service_import") === 1, r.body);
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("淨灘", "2026-03-15", "09:00", [[V2, 3], [V4, 6]])] }));
const shift1b = fields("shifts/" + s1)!;
check("someone added to an existing shift later: one more sign-up, places and length follow, the task keeps 2 shifts", r.body.added === 1 && r.body.shiftsCreated === 0 &&
  r.body.skipped.length === 1 && shift1b.registeredCount === 3 && shift1b.capacity === 3 && shift1b.durationHours === 6 && fields("tasks/" + t1)!.shiftCount === 2, { body: r.body, shift1b });
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("淨灘", "2025-12-20", "14:00", [[V3, 2]])] }));
const t0 = await taskIdFor("淨灘", "2025-12-20");
check("the same activity in another year is another task", r.body.tasksCreated === 1 && t0 !== t1 && fields("tasks/" + t0)!.year === "2025");
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("巡守", "2026-05-04", "09:00", [[GONE, 2], [V4, 2]])] }));
check("someone not in the roster is skipped (NOT_VOLUNTEER), the others are added", r.body.added === 1 && r.body.skipped[0].reason === "NOT_VOLUNTEER" && !store.has("registrations/" + (await shiftIdFor(t2, "2026-05-04", "09:00")) + "__" + GONE));
const s6 = await shiftIdFor(t1, "2026-06-06", "09:00");
set("shifts/" + s6, { taskId: t1, status: "cancelled", startAt: new Date("2026-06-06T01:00:00Z"), endAt: new Date("2026-06-06T03:00:00Z"), capacity: 2, registeredCount: 0, waitlistCount: 0, durationHours: 2 });
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("淨灘", "2026-06-06", "09:00", [[V3, 2]])] }));
check("a shift an admin has cancelled is left alone (SHIFT_CANCELLED)", r.body.added === 0 && r.body.skipped[0].reason === "SHIFT_CANCELLED");

// checks
const refused = async (body: unknown) => (await J(post(ADM, "/api/admin/backfill/rows", body))).body.error;
check("refused: not started yet, time not on the half hour, 9 hours, a person twice in a shift, too many shifts, no people",
  await refused({ shifts: [entry("x", new Date(NOW + DAY).toISOString().slice(0, 10), "09:00", [[V2, 2]])] }) === "BACKFILL_NOT_STARTED" &&
  await refused({ shifts: [entry("x", "2026-05-01", "09:15", [[V2, 2]])] }) === "BACKFILL_INVALID" &&
  await refused({ shifts: [entry("x", "2026-05-01", "09:00", [[V2, 9]])] }) === "BACKFILL_INVALID" &&
  await refused({ shifts: [entry("x", "2026-05-01", "09:00", [[V2, 2], [V2, 3]])] }) === "BACKFILL_DUPLICATE" &&
  await refused({ shifts: Array.from({ length: REQUEST_SHIFTS + 1 }, (_, i) => entry("x", "2026-05-01", String(i % 24).padStart(2, "0") + ":00", [[V2, 1]])) }) === "BACKFILL_INVALID" &&
  await refused({ shifts: [entry("x", "2026-02-30", "09:00", [[V2, 2]])] }) === "BACKFILL_INVALID" &&
  await refused({ shifts: [entry("", "2026-05-01", "09:00", [[V2, 2]])] }) === "BACKFILL_INVALID" &&
  await refused({ shifts: [{ ...entry("x", "2026-05-01", "09:00", []) }] }) === "BACKFILL_INVALID");
check("volunteers cannot add rows; a missing CSRF token is refused", (await post(V2, "/api/admin/backfill/rows", { shifts: first })).status === 403 &&
  (await call("POST", "/api/admin/backfill/rows", { Cookie: acct[ADM].ck, Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ shifts: first }))).status === 403);

// two requests with the same new rows at the same moment: no sign-up twice, nothing lost
const pair = [entry("颱風清理", "2026-08-01", "08:00", [[V2, 3], [V3, 3]])];
const both = await Promise.all([J(post(ADM, "/api/admin/backfill/rows", { shifts: pair })), J(post(ADM, "/api/admin/backfill/rows", { shifts: pair }))]);
const again = await J(post(ADM, "/api/admin/backfill/rows", { shifts: pair }));
const typhoon = await shiftIdFor(await taskIdFor("颱風清理", "2026-08-01"), "2026-08-01", "08:00");
check("two requests at once: one adds, the other adds nothing or is told to try again (409); trying again skips them", both.every(x => x.status === 200 || (x.status === 409 && x.body.error === "BUSY_TRY_AGAIN")) &&
  both.reduce((n, x) => n + (x.body.added ?? 0), 0) === 2 && again.body.added === 0 && fields("shifts/" + typhoon)!.registeredCount === 2, both.map(x => [x.status, x.body.added, x.body.error]));

// a full request: 150 people in one shift
const many = Array.from({ length: REQUEST_PEOPLE }, (_, i) => "U8" + String(i).padStart(31, "0"));
for (const s of many) set("volunteers/" + s, { status: "active", realName: "志工" + s.slice(-3) });
r = await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("園遊會", "2026-10-10", "08:00", many.map(s => [s, 5] as [string, number]))] }));
const subrequests = sub;
check("a full request (" + REQUEST_PEOPLE + " people) is added in one commit, well inside the Workers limits", r.status === 200 && r.body.added === REQUEST_PEOPLE && subrequests <= 12, { status: r.status, body: r.body, subrequests });

// ---------------------------------------------------------------- 4. where the imported service shows
kv.set("roster-totals:v1", { value: "{}", ttl: 600 });
await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("巡守", "2026-05-05", "09:00", [[V2, 1]])] }));
check("志工名冊 totals (kept in KV, R36) are cleared, so the new hours show at once", !kv.has("roster-totals:v1"));
const roster = await J(get(ADM, "/api/admin/volunteer-roster"));
const v2Row = roster.body.items.find((i: any) => i.id === V2);
// R40 (D-081): the roster and 「YYYY年服務紀錄」 count this year only. The imported rows are in 2026; from 2027 on (until the
// year is archived) they show as 「2026年（整理中）」 instead.
const IN_2026 = new Date(Date.now() + 8 * 3600e3).getUTCFullYear() === 2026;
check("志工名冊: 王小華's imported service (3 + 2 + 1 + 3 hours)", IN_2026 ? v2Row?.presentCount === 4 && v2Row?.serviceHours === 9 : v2Row?.presentCount === 0, v2Row);
r = await J(get(V2, "/api/shifts/records"));
const yearOf2026 = IN_2026 ? r.body : r.body.pending?.find((p: any) => p.year === "2026");
check("服務紀錄 of the volunteer: the imported shifts with attendance and hours", r.status === 200 && yearOf2026?.presentCount === 4 && yearOf2026?.totalHours === 9 &&
  yearOf2026.items.some((i: any) => i.taskTitle === "淨灘" && i.serviceHours === 3), r.body);
r = await J(get(V2, "/api/shifts"));
check("任務清單 (volunteers): imported tasks are not offered", r.status === 200 && !JSON.stringify(r.body).includes("淨灘") && !JSON.stringify(r.body).includes("颱風清理"));
r = await J(get(ADM, "/api/admin/tasks"));
const listed = r.body.items.find((t: any) => t.id === t1);
check("任務管理: listed like a finished task (已結束, attendance all marked, its period), nothing to do in 待處理", !!listed && listed.status === "published" && listed.ended === true &&
  listed.pendingAttendance === 0 && listed.firstShiftAt === "2026-03-15T01:00:00.000Z" && !JSON.stringify(r.body.attention).includes(s1), listed);
check("任務管理 → 已關閉封存: not there (until an admin closes it)", !(await J(get(ADM, "/api/admin/tasks?archived=1"))).body.items.some((t: any) => t.id === t1));
const schedule = await J(get(ADM, `/api/admin/volunteers/${V2}/shifts`));
const histRow = schedule.body.history?.find((h: any) => h.taskTitle === "淨灘" && h.startAt === "2026-03-15T01:00:00.000Z");
check("志工名冊 → 排班: the imported service is in the history, not marked 已封存", schedule.status === 200 && !!histRow && schedule.body.history.every((h: any) => h.taskStatus !== "closed") &&
  histRow.attendance === "present" && histRow.serviceHours === 3, histRow);

// turning it off again
r = await J(post(SUPER, "/api/admin/backfill/switch", { enabled: false }));
check("turned off: recorded, and adding rows is refused again", r.body.enabled === false && audits("backfill_close") === 1 &&
  (await J(post(ADM, "/api/admin/backfill/rows", { shifts: [entry("x", "2026-05-01", "09:00", [[V2, 2]])] }))).body.error === "BACKFILL_DISABLED");
check("audit actions have Chinese names (系統紀錄)", ACTION_LABELS.backfill_open === "開啟補登服務紀錄" && ACTION_LABELS.backfill_close === "關閉補登服務紀錄" && ACTION_LABELS.service_import === "補登服務紀錄");

// ---------------------------------------------------------------- 5. one year per task
const tz = (date: string, time: string) => new Date(Date.parse(date + "T" + time + ":00+08:00")).toISOString();
const newTask = async (extra: Record<string, unknown> = {}) => (await J(post(ADM, "/api/admin/tasks", { title: "年度測試", status: "draft", ...extra }))).body.id as string;
const ta = await newTask();
r = await J(post(ADM, `/api/admin/tasks/${ta}/shifts`, { startAt: tz("2027-12-31", "20:00"), durationHours: 6, capacity: 2 }));
check("a shift on 12/31 that runs past midnight belongs to the year it starts in", r.status === 201, r);
r = await J(post(ADM, `/api/admin/tasks/${ta}/shifts`, { startAt: tz("2028-01-01", "00:00"), durationHours: 2, capacity: 2 }));
check("a shift on 1/1 of the next year in the same task -> 409 TASK_YEAR_MIXED", r.status === 409 && r.body.error === "TASK_YEAR_MIXED" && r.body.year === "2027", r.body);
r = await J(post(ADM, `/api/admin/tasks/${ta}/shifts/batch`, { startAts: [tz("2027-12-30", "09:00"), tz("2028-01-02", "09:00")], durationHours: 2, capacity: 2 }));
check("batch with dates in two years -> 409", r.status === 409 && r.body.error === "TASK_YEAR_MIXED" && JSON.stringify(r.body.years) === JSON.stringify(["2027", "2028"]));
r = await J(post(ADM, `/api/admin/tasks/${ta}/shifts/batch`, { startAts: [tz("2027-12-29", "09:00"), tz("2027-12-30", "09:00")], durationHours: 2, capacity: 2 }));
check("batch within the year -> created", r.status === 201 && r.body.created === 2);
const one = (await J(get(ADM, `/api/admin/tasks/${ta}/shifts`))).body.items.find((s: any) => s.startAt === tz("2027-12-29", "09:00"));
r = await J(post(ADM, `/api/admin/shifts/${one.id}`, { startAt: tz("2028-01-05", "09:00") }));
check("moving a shift into the next year -> 409; within the year -> saved", r.body.error === "TASK_YEAR_MIXED" && (await post(ADM, `/api/admin/shifts/${one.id}`, { startAt: tz("2027-06-01", "09:00") })).status === 200);
const tb = await newTask();
const only = (await J(post(ADM, `/api/admin/tasks/${tb}/shifts`, { startAt: tz("2027-11-01", "09:00"), durationHours: 2, capacity: 2 }))).body.id;
check("the only shift of a task may move to another year", (await post(ADM, `/api/admin/shifts/${only}`, { startAt: tz("2028-02-01", "09:00") })).status === 200);
const tf = await newTask({ kind: "flexible", totalCapacity: 10, minHours: 1, maxHours: 3 });
check("flexible task: a slot in another year -> 409; a slot batch over two years -> 409",
  (await post(ADM, `/api/admin/tasks/${tf}/shifts`, { startAt: tz("2027-12-31", "09:00"), endAt: tz("2027-12-31", "17:00") })).status === 201 &&
  (await J(post(ADM, `/api/admin/tasks/${tf}/shifts`, { startAt: tz("2028-01-03", "09:00"), endAt: tz("2028-01-03", "17:00") }))).body.error === "TASK_YEAR_MIXED" &&
  (await J(post(ADM, `/api/admin/tasks/${tf}/shifts/batch`, { slots: [{ startAt: tz("2027-12-30", "09:00"), endAt: tz("2027-12-30", "12:00") }, { startAt: tz("2028-01-04", "09:00"), endAt: tz("2028-01-04", "12:00") }] }))).body.error === "TASK_YEAR_MIXED");
const tc = await newTask();
await post(ADM, `/api/admin/tasks/${tc}/shifts/batch`, { startAts: [tz("2027-12-20", "09:00"), tz("2027-12-28", "09:00")], durationHours: 2, capacity: 2 });
r = await J(post(ADM, `/api/admin/tasks/${tc}/copy`, { startDate: "2028-12-25" }));
check("copying a task so its shifts would fall in two years -> 409; into one year -> copied", r.status === 409 && r.body.error === "TASK_YEAR_MIXED" &&
  (await post(ADM, `/api/admin/tasks/${tc}/copy`, { startDate: "2028-03-01" })).status === 201, r.body);

// ---------------------------------------------------------------- 6. the page
const panel = read("src/BackfillPanel.tsx"), tasksPage = read("src/AdminTasks.tsx"), app = read("src/App.tsx"), format = read("src/scheduleFormat.ts");
check("任務管理 shows the tool (only while it is on); 系統設定 has the switch", tasksPage.includes("<BackfillTool") && app.includes("<BackfillSwitch") &&
  panel.includes("if (!status.data?.enabled) return null;") && panel.includes('postWithRetry(STATUS_URL + "/rows"'));
check("error texts for the new codes", ["TASK_YEAR_MIXED", "BACKFILL_DISABLED", "BACKFILL_INVALID", "BACKFILL_NOT_STARTED", "BACKFILL_DUPLICATE"].every(c => format.includes(c + ":")));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
