// R57 (2026-12-19, D-098): when an admin changes the date／time or place of a shift people have signed up for (or wait
// for), the admin is asked first (確認／取消) and reminded to tell them; each of those sign-ups is marked (changeNote) and
// the volunteer sees 「注意：本班次日期／時間已更新」 once on the site or in LINE's 我的班表, after which the mark is removed.
// Also: the health-check Apps Script (tools/gas/health-check/HealthCheck.gs) in a simulated Apps Script.
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromFields } from "../worker/firestore";
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");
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
const kv = new Map<string, { value: any; ttl?: number }>();
env.VFS_CACHE = {
  get: async (key: string) => { const e = kv.get(key); return e ? e.value : null; },
  put: async (key: string, value: any, options?: { expirationTtl?: number }) => { kv.set(key, { value, ttl: options?.expirationTtl }); },
  delete: async (key: string) => { kv.delete(key); },
};

// ---------- Firestore mock ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-10T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(b === null ? null : JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let calls = 0;
/** every query (collection and filters) and every document read by batchGet, for counting reads */
const queryLog: Array<{ coll: string; filters: string[] }> = [];
const batchLog: string[] = [];
// a hook runs after Firestore has answered a query and before the answer is returned, so whatever it does lands
// exactly between our read and our write
const hooks: Array<{ coll: string; when: (filters: string[]) => boolean; fn: () => Promise<void> }> = [];
const onQuery = (coll: string, when: (filters: string[]) => boolean, fn: () => Promise<void>) => hooks.push({ coll, when, fn });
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
  const url = String(input); calls++;
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") {
    for (const n of body.documents) batchLog.push(n.slice(PREFIX.length));
    return res(200, body.documents.map((n: string, i: number) => { const d = store.get(n.slice(PREFIX.length));
      const item: any = d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; if (i === 0 && body.newTransaction) item.transaction = "tx" + (++tick); return item; }));
  }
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
    const said = filters.map((f: any) => f.field.fieldPath + " " + f.op + " " + (f.value.stringValue ?? f.value.timestampValue ?? "[list]"));
    queryLog.push({ coll, filters: said });
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    const orders = (q.orderBy ?? []).map((o: any) => ({ k: o.field.fieldPath, desc: o.direction === "DESCENDING" }));
    const keyOf = (entry: [string, any], k: string) => k === "__name__" ? entry[0] : String(val(entry[1].fields[k]) ?? "");
    if (orders.length) docs.sort((a, b) => { for (const o of orders) { const x = keyOf(a, o.k), y = keyOf(b, o.k); if (x !== y) return (x < y ? -1 : 1) * (o.desc ? -1 : 1); } return 0; });
    docs = docs.slice(0, q.limit ?? 1e9);
    const answer = docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" }));
    const at = hooks.findIndex((h) => h.coll === coll && h.when(said));
    if (at >= 0) { const hook = hooks[at]; hooks.splice(at, 1); await hook.fn(); }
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
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) => worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env);
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const FV = (v: any): any => v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v };
const FT = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, FV(v)]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: FT(o), v: 1, ut: nextUT() });
const SUPER = "U" + "s".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32), V3 = "U" + "3".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [V1, "一號"], [V2, "二號"], [V3, "三號"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active" });
set("volunteers/" + V1, { status: "active", realName: "王小明" });
set("volunteers/" + V2, { status: "active", realName: "王小華" });
set("volunteers/" + V3, { status: "active", realName: "陳大文" });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string) => ({ Cookie: acct[s].ck, Origin: ORIGIN, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}) => call("POST", path, H(s), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const doc = (p: string) => fromFields(store.get(p)?.fields);
const TW = 8 * 3600e3, HOUR = 3600e3, DAY = 86400e3;
const NOW = Date.now();
const Y = new Date(NOW + TW).getUTCFullYear();
/** a Taiwan date and time as a Date */
const tw = (date: string, time = "09:00") => new Date(Date.parse(date + "T" + time + ":00+08:00"));
const id20 = (s: string) => (s + "x".repeat(20)).slice(0, 20);
const task = (key: string, kind: string, extra: Record<string, any> = {}) => set("tasks/" + id20(key), { title: key, status: "published", kind, createdAt: new Date(NOW - 30 * DAY), ...extra });
const shift = (key: string, taskKey: string, start: Date, extra: Record<string, any> = {}) =>
  set("shifts/" + id20(key), { taskId: id20(taskKey), startAt: start, endAt: new Date(start.getTime() + 2 * HOUR), durationHours: 2, durationMaxHours: null,
    capacity: 10, registeredCount: 1, waitlistCount: 0, status: "open", location: "", note: "", signupOpensAt: null, signupClosesAt: null, ...extra });
const regPath = (shiftKey: string, sub: string) => "registrations/" + id20(shiftKey) + "__" + sub;
const reg = (shiftKey: string, sub: string, extra: Record<string, any> = {}) =>
  set(regPath(shiftKey, sub), { shiftId: id20(shiftKey), volunteerSub: sub, realName: "x", status: "active", source: "self", registeredAt: new Date(NOW - 40 * DAY),
    waitlistedAt: null, cancelledAt: null, updatedAt: new Date(NOW - 40 * DAY), attendance: null, serviceHours: null, ...extra });
import { runInNewContext } from "node:vm";
import { getFirestoreContext } from "../worker/gcp";
import { clearChangeNotes, myShiftsForLine, CHANGE_SEEN_MAX } from "../worker/scheduling";
const regQ = () => queryLog.filter(q => q.coll === "registrations").length;
const note = (k: string, s: string) => doc(regPath(k, s)).changeNote ?? "-";

// ================================================================ 1. admin changes (fixed shift)
const D1 = new Date(NOW + 5 * DAY); D1.setUTCMinutes(0, 0, 0);
task("TFIX", "fixed"); task("TFLEX", "flexible", { minHours: 1, maxHours: 4, totalCapacity: 10 });
shift("S1", "TFIX", D1, { registeredCount: 1, waitlistCount: 1, location: "新店廠大門" });
reg("S1", V1); reg("S1", V2, { status: "waitlisted", registeredAt: null, waitlistedAt: new Date(NOW - DAY) }); reg("S1", V3, { status: "cancelled" });
shift("S0", "TFIX", new Date(D1.getTime() + 2 * HOUR), { registeredCount: 0 }); // nobody signed up
const upd = (key: string, body: Record<string, unknown>) => J(post(ADM, "/api/admin/shifts/" + id20(key), body));

let q0 = regQ();
let r = await upd("S1", { note: "帶水壺" });
check("note only: saved, nobody marked, notified 0, sign-ups not read", r.status === 200 && r.body.notified === 0 && note("S1", V1) === "-" && regQ() === q0, r);
r = await upd("S1", { status: "closed" });
check("停止登記 (status only): notified 0", r.status === 200 && r.body.notified === 0 && note("S1", V1) === "-", r);
await upd("S1", { status: "open" });
r = await upd("S1", { location: "新店廠大門" });
check("same place sent again: not a change", r.status === 200 && r.body.notified === 0 && note("S1", V1) === "-", r);

r = await upd("S1", { startAt: new Date(D1.getTime() + HOUR).toISOString() });
check("time moved: the active and the waitlisted sign-ups are marked \"time\" (notified 2), the cancelled one not",
  r.status === 200 && r.body.notified === 2 && note("S1", V1) === "time" && note("S1", V2) === "time" && note("S1", V3) === "-", { r, n: [note("S1", V1), note("S1", V2), note("S1", V3)] });
check("…with changedAt as a timestamp, the other fields unchanged", store.get(regPath("S1", V1))!.fields.changedAt?.timestampValue !== undefined &&
  doc(regPath("S1", V1)).status === "active" && doc(regPath("S1", V2)).status === "waitlisted");
r = await upd("S1", { location: "資源回收場" });
check("then the place: \"time,place\" (both kept until seen)", r.body.notified === 2 && note("S1", V1) === "time,place" && note("S1", V2) === "time,place", note("S1", V1));
r = await upd("S1", { durationHours: 3 });
check("length (時數) changed: also a time change; the note stays \"time,place\"", r.body.notified === 2 && note("S1", V1) === "time,place");
q0 = regQ();
r = await upd("S0", { startAt: new Date(D1.getTime() + 4 * HOUR).toISOString() });
check("a shift nobody signed up for: no sign-ups read, notified 0", r.status === 200 && r.body.notified === 0 && regQ() === q0, r);

// ================================================================ 2. the volunteer's list, then seen
let list = await J(get(V1, "/api/shifts")); 
const s1 = (l: any) => l.body.items.find((x: any) => x.id === id20("S1"));
check("志工 list: myChange \"time,place\" on V1's shift", list.status === 200 && s1(list)?.myChange === "time,place", s1(list));
q0 = queryLog.length;
list = await J(get(V3, "/api/shifts"));
check("…a volunteer whose sign-up was cancelled sees no note", s1(list)?.myChange === "", s1(list)?.myChange);
let seen = await J(post(V1, "/api/shifts/changes/seen", { shiftIds: [id20("S1")] }));
check("seen: cleared 1; V1's note is removed (changeSeenAt written), V2's stays", seen.status === 200 && seen.body.cleared === 1 && note("S1", V1) === "-" &&
  typeof doc(regPath("S1", V1)).changeSeenAt === "string" && note("S1", V2) === "time,place", { seen, v2: note("S1", V2) });
list = await J(get(V1, "/api/shifts"));
check("next load: no note any more (shown once)", s1(list)?.myChange === "");
seen = await J(post(V3, "/api/shifts/changes/seen", { shiftIds: [id20("S1")] }));
check("someone can only clear their own: V3 (cancelled) changes nothing for V2", note("S1", V2) === "time,place" && seen.status === 200);
seen = await J(post(V1, "/api/shifts/changes/seen", { shiftIds: [id20("S1"), id20("NOPE")] }));
check("an id without a sign-up does not stop the others (cleared 1 of 2)", seen.status === 200 && seen.body.cleared === 1, seen);
for (const [name, body] of [["no list", {}], ["empty", { shiftIds: [] }], ["too many", { shiftIds: Array.from({ length: CHANGE_SEEN_MAX + 1 }, (_, i) => id20("Z" + i)) }]] as const) {
  const bad = await J(post(V1, "/api/shifts/changes/seen", body));
  check("seen with " + name + ": 400", bad.status === 400, bad);
}
const noCsrf = await call("POST", "/api/shifts/changes/seen", { Cookie: acct[V1].ck, Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ shiftIds: [id20("S1")] }));
check("seen without the CSRF token: 403; GET: 405; not logged in: 401", noCsrf.status === 403 &&
  (await call("GET", "/api/shifts/changes/seen", { Cookie: acct[V1].ck })).status === 405 &&
  (await call("POST", "/api/shifts/changes/seen", { Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ shiftIds: [] }))).status === 401);

// ================================================================ 3. flexible slots
const F0 = new Date(NOW + 6 * DAY); F0.setUTCMinutes(0, 0, 0);
shift("F1", "TFLEX", F0, { flexible: true, endAt: new Date(F0.getTime() + 6 * HOUR), durationHours: 1, capacity: null, registeredCount: 1, location: "" });
reg("F1", V1, { startAt: new Date(F0.getTime() + HOUR) });
r = await upd("F1", { endAt: new Date(F0.getTime() + 7 * HOUR).toISOString() });
check("flexible slot: a later end is a time change (notified 1)", r.status === 200 && r.body.notified === 1 && note("F1", V1) === "time", r);
r = await upd("F1", { location: "教室" });
check("…its place too", r.body.notified === 1 && note("F1", V1) === "time,place", r);

// ================================================================ 4. after cancelling and signing up again
await post(V2, "/api/shifts/" + id20("S1") + "/cancel");
check("cancelled: the note is no longer shown", s1(await J(get(V2, "/api/shifts")))?.myChange === "");

// ================================================================ 5. LINE 我的班表
const ctx = await getFirestoreContext(env);
const mineLine = await myShiftsForLine(ctx, V1);
const f1 = mineLine.find(x => x.shiftId === id20("F1"));
check("LINE: each shift carries its id and note", f1?.change === "time,place" && mineLine.find(x => x.shiftId === id20("S1"))?.change === "", mineLine.map(x => [x.shiftId, x.change]));
const bot = await import("../worker/line-bot");
const { defaultSettings } = await import("../src/siteConfig");
const msg = JSON.stringify(bot.myMessage(mineLine, "王小明", defaultSettings(), ORIGIN, []));
check("LINE card: 「注意：本班次日期／時間與地點已更新」 in orange, under the time", msg.includes("注意：本班次日期／時間與地點已更新") && msg.includes("#c2410c") &&
  msg.indexOf("注意：本班次") < msg.indexOf("TFLEX"), msg.slice(0, 600));
check("…cleared by clearChangeNotes (as after the reply)", await clearChangeNotes(ctx, V1, [id20("F1")]) === 1 && note("F1", V1) === "-");
const lineSrc = read("worker/line-bot.ts");
check("LINE: the notes shown are cleared only after the reply was sent", /const result = await send\(env, token, myMessage\(mine[^]*?if \(shown\.length && result === "mine_sent"\) await clearChangeNotes\(ctx, userId, shown\);/.test(lineSrc));

// ================================================================ 6. the words (site and LINE)
const cn = await import("../src/changeNote");
check("changeText", cn.changeText("time") === "注意：本班次日期／時間已更新" && cn.changeText("place") === "注意：本班次地點已更新" &&
  cn.changeText("time,place") === "注意：本班次日期／時間與地點已更新" && cn.changeText("") === "" && cn.changeText(undefined) === "" && cn.changeText("x") === "");

// ================================================================ 7. the volunteer's page
const vs = await import("../src/VolunteerShifts");
const item = (id: string, myStatus: any, myChange = "") => ({ id, myStatus, myChange }) as any;
vs.resetChanges();
const first = [item("a", "active", "time"), item("b", "waitlisted", "place"), item("c", null, "time"), item("d", "active", "")];
let shown = vs.changeNotes(first);
check("shown: the volunteer's own shifts with a note (not one they are not signed up for)", shown.get("a") === "time" && shown.get("b") === "place" && !shown.has("c") && !shown.has("d"));
check("reported once: the ids, then none", JSON.stringify(vs.unsentChanges(first)) === JSON.stringify(["a", "b"]) && vs.unsentChanges(first).length === 0);
shown = vs.changeNotes([item("a", "active", ""), item("b", "waitlisted", "")]);
check("after the list is read again (notes gone on the server): still shown in this page", shown.get("a") === "time" && shown.get("b") === "place");
const page = read("src/VolunteerShifts.tsx");
check("card: orange frame (simple-card-changed) and the line under the date and time", page.includes('(changed ? " simple-card-changed" : "")') &&
  /<p className="simple-when">[^\n]*\n\s*\{changed \? <p className="simple-changed" role="status">⚠ \{changed\}<\/p> : null\}/.test(page));
check("…the seen call (CSRF) once; on failure it is tried again next time", page.includes("postJson(CHANGES_SEEN_URL, csrfToken, { shiftIds: ids })") && page.includes("for (const id of ids) sentChanges.delete(id)"));
const css = read("src/styles.css");
check("styles: a 3px orange frame and an orange line", css.includes(".simple-card.simple-card-changed { border: 3px solid #ea580c;") && css.includes(".simple-changed {"));

// ================================================================ 8. the admin's dialog
const ac = await import("../src/AdminShiftCard");
const base: any = { startAt: D1.toISOString(), durationHours: 2, durationMaxHours: null, location: "大門", registeredCount: 3, waitlistCount: 1 };
const pay = (x: Record<string, unknown>) => ({ startAt: D1.toISOString(), durationHours: 2, durationMaxHours: null, capacity: 10, location: "大門", note: "", signupOpensAt: null, signupClosesAt: null, ...x }) as any;
check("change: nothing / time / place / both (same instant in another format is not a change)",
  JSON.stringify(ac.shiftChange(base, pay({}))) === '{"time":false,"place":false}' &&
  JSON.stringify(ac.shiftChange(base, pay({ startAt: D1.toISOString().replace(".000Z", "Z") }))) === '{"time":false,"place":false}' &&
  ac.shiftChange(base, pay({ durationHours: 3 })).time && ac.shiftChange(base, pay({ location: " 教室 " })).place &&
  !ac.shiftChange(base, pay({ location: " 大門 " })).place && ac.shiftChange(base, pay({ note: "x", capacity: 2 })).time === false);
check("question: 本班次已有 3 位志工登記（另有 1 位候補），確認調整日期／時間嗎？",
  ac.changeQuestion(base, { time: true, place: false }) === "本班次已有 3 位志工登記（另有 1 位候補），確認調整日期／時間嗎？" &&
  ac.changeQuestion({ registeredCount: 2, waitlistCount: 0 }, { time: false, place: true }) === "本班次已有 2 位志工登記，確認調整地點嗎？" &&
  ac.changeQuestion({ registeredCount: 0, waitlistCount: 2 }, { time: true, place: true }) === "本班次已有 2 位志工候補，確認調整日期／時間與地點嗎？",
  ac.changeQuestion(base, { time: true, place: false }));
const card = read("src/AdminShiftCard.tsx");
check("asked only when people are signed up or waiting and the time or place changes; saved only after 確認",
  card.includes("if ((change.time || change.place) && shift.registeredCount + shift.waitlistCount > 0) { setAsking({ payload, change }); return; }") &&
  card.includes("onConfirm={() => send(asking.payload, asking.change)} onCancel={() => setAsking(null)}"));
check("after saving: a large message 「已調整…。請記得提醒已登記的志工。」", card.includes("title: `已調整${changeWords(change)}。${CHANGE_REMINDER}。`") && ac.CHANGE_REMINDER === "請記得提醒已登記的志工");
const dlg = read("src/BigNotice.tsx");
check("dialog: 取消 and 確認, 取消 focused, Esc cancels", dlg.includes(">取消</button>") && dlg.includes(">確認</button>") && dlg.includes("ref={cancelRef}") && dlg.includes('if (event.key === "Escape") onCancel();'));

// ================================================================ 9. health-check Apps Script
const gs = read("tools/gas/health-check/HealthCheck.gs");
check("HealthCheck.gs: no Email address, no site address, no secret", !/[\w.]+@[\w-]+\.[\w.]+/.test(gs) && !/tamee|workers\.dev|pages\.dev/.test(gs) && !/token|secret/i.test(gs.replace(/不需要任何密鑰/g, "")));
function appsScript(answers: Record<string, () => { code: number; text: string } | Error>) {
  const props = new Map<string, string>([["HEALTH_SITE_URL", "https://vfs.test/"], ["HEALTH_MAIL_TO", "someone"]]);
  const mails: Array<{ subject: string; body: string }> = []; const fetched: string[] = []; let clock = Date.parse("2026-12-19T00:00:00Z");
  const sandbox: any = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => { props.set(k, v); }, deleteProperty: (k: string) => { props.delete(k); } }) },
    UrlFetchApp: { fetch: (url: string) => { fetched.push(url); const a = answers[url](); if (a instanceof Error) throw a; return { getResponseCode: () => a.code, getContentText: () => a.text }; } },
    MailApp: { sendEmail: (m: any) => { mails.push(m); } },
    Utilities: { formatDate: (d: Date) => d.toISOString() },
    ScriptApp: {}, console: { log: () => undefined },
    Date: class extends Date { constructor(...a: any[]) { super(...(a.length ? a : [clock]) as []); } } as any,
  };
  sandbox.Date.now = () => clock;
  runInNewContext(gs, sandbox);
  return { sandbox, props, mails, fetched, later: (h: number) => { clock += h * HOUR; } };
}
let up = true;
const site = { "https://vfs.test/api/health": () => up ? { code: 200, text: '{"status":"ok","service":"x"}' } : { code: 503, text: "x" },
  "https://vfs.test/": () => ({ code: 200, text: '<div id="root"></div>' }) };
const gas = appsScript(site);
gas.sandbox.checkSiteHealth();
check("GAS: reads /api/health and the home page (trailing slash removed); all fine → no mail", JSON.stringify(gas.fetched) === '["https://vfs.test/api/health","https://vfs.test/"]' && gas.mails.length === 0);
up = false; gas.sandbox.checkSiteHealth();
check("GAS: first failure → no mail yet (counted)", gas.mails.length === 0 && gas.props.get("HEALTH_FAILS") === "1");
gas.later(1); gas.sandbox.checkSiteHealth();
check("GAS: second failure in a row → one mail with what was seen", gas.mails.length === 1 && gas.mails[0].subject === "【志工網站】連不上或不正常，請檢查" && gas.mails[0].body.includes("/api/health 回應碼 503"), gas.mails);
gas.later(1); gas.sandbox.checkSiteHealth(); gas.later(5); gas.sandbox.checkSiteHealth();
check("GAS: still down within 12 hours → no more mail", gas.mails.length === 1);
gas.later(6); gas.sandbox.checkSiteHealth();
check("GAS: after 12 hours → a reminder", gas.mails.length === 2 && gas.mails[1].subject === "【志工網站】仍未恢復，請檢查");
up = true; gas.later(1); gas.sandbox.checkSiteHealth();
check("GAS: back → 「已恢復」 and the counts cleared", gas.mails.length === 3 && gas.mails[2].subject === "【志工網站】已恢復正常" && !gas.props.has("HEALTH_FAILS") && !gas.props.has("HEALTH_ALERTED"));
up = false; gas.sandbox.checkSiteHealth(); up = true; gas.sandbox.checkSiteHealth();
check("GAS: one failure then fine → no mail at all", gas.mails.length === 3);
const down = appsScript({ "https://vfs.test/api/health": () => new Error("Timeout"), "https://vfs.test/": () => ({ code: 200, text: "<html>其他網站</html>" }) });
down.sandbox.checkSiteHealth(); down.sandbox.checkSiteHealth();
check("GAS: no answer and a wrong home page are both reported", down.mails.length === 1 && down.mails[0].body.includes("/api/health 讀不到：Timeout") && down.mails[0].body.includes("首頁內容不對"), down.mails[0]?.body);
const unset = appsScript(site); unset.props.delete("HEALTH_SITE_URL");
let thrown = ""; try { unset.sandbox.checkSiteHealth(); } catch (e: any) { thrown = String(e.message); }
check("GAS: without HEALTH_SITE_URL it stops with a clear message", thrown.includes("HEALTH_SITE_URL"), thrown);
const t2 = appsScript(site); t2.sandbox.testHealthCheckMail();
check("GAS: testHealthCheckMail sends a test mail and leaves the counts alone", t2.mails.length === 1 && t2.mails[0].body.includes("這次檢查：正常") && !t2.props.has("HEALTH_FAILS"));
const gasReadme = read("tools/gas/README.md");
check("gas/README: two separate projects; the steps for the health check (指令碼屬性, testHealthCheckMail, 觸發條件)", gasReadme.includes("兩個**各自獨立**") &&
  gasReadme.includes("`HEALTH_SITE_URL`") && gasReadme.includes("`HEALTH_MAIL_TO`") && gasReadme.includes("testHealthCheckMail") && gasReadme.includes("setupHealthCheckTrigger"));

// ================================================================ 10. docs
const decisions = read("docs/DECISIONS.md");
check("docs: D-098 (index and section), DATA_MODEL changeNote, SECURITY seen, OPERATIONS 34.5 and 34.11, TEST_RECORD §39",
  decisions.includes("| D-098 |") && decisions.includes("## D-098：") && read("docs/DATA_MODEL.md").includes("| changeNote | string | R57") &&
  read("docs/SECURITY.md").includes("/api/shifts/changes/seen") && read("docs/OPERATIONS.md").includes("tools/gas/health-check/HealthCheck.gs") && read("docs/OPERATIONS.md").includes("### 34.11") &&
  read("docs/TEST_RECORD.md").includes("## 39. R57"));
console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED");
if (failures) process.exit(1);
