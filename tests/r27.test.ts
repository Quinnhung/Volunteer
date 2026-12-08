// R27 (2026-12-08): 志工名冊 — one volunteer's upcoming shifts and 12 months of attendance, cancel from there;
// 系統設定 — compact account list (admins by default, search all).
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




// ================================================================ R27: a volunteer's shifts in the roster, compact accounts
import { readFileSync as readFile } from "node:fs";
import { join as joinPath } from "node:path";
const root = process.env.VFS_ROOT ?? process.cwd();
const HOUR = 3600e3, DAY = 86400e3, now = Date.now();
const id = (c: string) => c.repeat(20);
const T1 = id("a"), T2 = id("b"), T3 = id("c");
set("tasks/" + T1, { title: "淨灘", status: "published", kind: "fixed", location: "海邊" });
set("tasks/" + T2, { title: "去年活動", status: "closed", kind: "fixed" });
set("tasks/" + T3, { title: "堆肥", status: "published", kind: "flexible", totalCapacity: 5 });
const shift = (sid: string, task: string, startMs: number, hours: number, extra: Record<string, any> = {}) =>
  set("shifts/" + sid, { taskId: task, startAt: new Date(startMs), endAt: new Date(startMs + hours * HOUR), capacity: 5, registeredCount: 1, waitlistCount: 0, status: "open", durationHours: hours, ...extra });
const S = (n: number) => String(n).repeat(20).slice(0, 20);
shift(S(1), T1, now + 2 * DAY, 3);                       // upcoming, active
shift(S(2), T1, now + 3 * DAY, 3, { waitlistCount: 1 }); // upcoming, waitlisted
shift(S(3), T1, now - HOUR, 3);                          // in progress
shift(S(4), T2, now - 30 * DAY, 2);                      // history, present, archived task
shift(S(5), T1, now - 60 * DAY, 2);                      // history, absent
shift(S(6), T1, now - 400 * DAY, 2);                     // older than 12 months
shift(S(7), T1, now + 4 * DAY, 2, { status: "cancelled" }); // cancelled shift
shift(S(8), T1, now + 5 * DAY, 2);                       // cancelled registration
shift(S(9), T3, now + 6 * DAY, 4, { flexible: true, capacity: null, durationMaxHours: 3 }); // flexible, own start
const reg = (sid: string, status: string, extra: Record<string, any> = {}) =>
  set("registrations/" + sid + "__" + V2, { shiftId: sid, volunteerSub: V2, status, realName: "王小華", registeredAt: new Date(now - 10 * DAY), ...extra });
reg(S(1), "active"); reg(S(2), "waitlisted"); reg(S(3), "active");
reg(S(4), "active", { attendance: "present", serviceHours: 2 }); reg(S(5), "active", { attendance: "absent" });
reg(S(6), "active", { attendance: "present", serviceHours: 2 }); reg(S(7), "active"); reg(S(8), "cancelled");
reg(S(9), "active", { startAt: new Date(now + 6 * DAY + HOUR) });
set("registrations/" + S(1) + "__" + V1, { shiftId: S(1), volunteerSub: V1, status: "active", realName: "x" });

const URL2 = "/api/admin/volunteers/" + V2 + "/shifts";
check("volunteer's shifts: not signed in 401, volunteer 403", (await call("GET", URL2)).status === 401 && (await get(V1, URL2)).status === 403);
let r = await J(get(ADM, URL2));
const up = r.body.upcoming ?? [];
check("admin: upcoming = not-ended shifts, signed up or waitlisted, soonest first", r.status === 200 &&
  JSON.stringify(up.map((i: any) => i.shiftId)) === JSON.stringify([S(3), S(1), S(2), S(9)]), up.map((i: any) => [i.shiftId, i.status]));
check("upcoming: status, in progress, task title and location, flexible own start", up[0].started === true && up[1].status === "active" && up[1].started === false &&
  up[2].status === "waitlisted" && up[1].taskTitle === "淨灘" && up[1].location === "海邊" && up[3].flexible === true && up[3].myStartAt === new Date(now + 6 * DAY + HOUR).toISOString(), up);
check("upcoming leaves out cancelled shifts, cancelled sign-ups and other volunteers", !up.some((i: any) => [S(7), S(8)].includes(i.shiftId)) && up.length === 4);
const hist = r.body.history ?? [];
check("history: ended shifts of the last 12 months, newest first, archived task included", JSON.stringify(hist.map((i: any) => i.shiftId)) === JSON.stringify([S(4), S(5)]) &&
  hist[0].taskStatus === "closed" && hist[0].attendance === "present" && hist[0].serviceHours === 2 && hist[1].attendance === "absent" && hist[1].serviceHours === null, hist);
check("history totals (12 months only)", r.body.presentCount === 1 && r.body.totalHours === 2 && r.body.historyCount === 2 && r.body.historyDays === 365, r.body);
check("unknown volunteer -> empty lists", (await J(get(ADM, "/api/admin/volunteers/" + "U" + "z".repeat(32) + "/shifts"))).body.upcoming.length === 0);

// cancel from the roster uses the existing admin cancel (audit, counts)
const c = await J(post(ADM, `/api/admin/shifts/${S(1)}/registrations/${V2}/cancel`));
r = await J(get(ADM, URL2));
check("cancel a sign-up -> gone from upcoming, shift count down, audit registration_admin_cancel", c.status === 200 && !r.body.upcoming.some((i: any) => i.shiftId === S(1)) &&
  store.get("shifts/" + S(1))!.fields.registeredCount.integerValue === "0" && audits("registration_admin_cancel") === 1);
const cw = await J(post(ADM, `/api/admin/shifts/${S(2)}/registrations/${V2}/cancel`));
check("cancel a waitlist place -> waitlist count down", cw.status === 200 && store.get("shifts/" + S(2))!.fields.waitlistCount.integerValue === "0");

// page wiring
const roster = readFile(joinPath(root, "src", "VolunteerRoster.tsx"), "utf8");
const sched = readFile(joinPath(root, "src", "VolunteerSchedule.tsx"), "utf8");
check("roster: 排班 button opens the volunteer's shifts under the row", roster.includes('{openKey === row.key ? "收合排班" : "排班"}') && roster.includes("<VolunteerSchedule sub={m.id}") &&
  sched.includes("/api/admin/volunteers/${encodeURIComponent(sub)}/shifts") && sched.includes("/registrations/${encodeURIComponent(sub)}/cancel") && sched.includes("window.confirm("));
const accounts = readFile(joinPath(root, "src", "AdminAccounts.tsx"), "utf8");
check("accounts: compact rows, admins by default, search covers all accounts", accounts.includes('useState<"admins" | "all">("admins")') &&
  accounts.includes("keyword || view === \"all\" ? items : items.filter(isAdmin)") && accounts.includes('className="account-rows"') && !accounts.includes('<article className="card"'));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
