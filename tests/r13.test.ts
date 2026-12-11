import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { encrypt } from "../worker/drive";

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
    // R37: orderBy [field, __name__] with a direction, and startAt [value, reference] (runQueryPage)
    const orders = (q.orderBy ?? []).map((o: any) => ({ k: o.field.fieldPath, desc: o.direction === "DESCENDING" }));
    const keyOf = (entry: [string, any], k: string) => k === "__name__" ? entry[0] : String(val(entry[1].fields[k]) ?? "");
    if (orders.length && orders[0].k !== "__name__") docs = docs.filter(([, d]) => d.fields[orders[0].k] !== undefined);
    const cmp = (a: [string, any], b: [string, any]) => {
      for (const o of orders) { const x = keyOf(a, o.k), y = keyOf(b, o.k); if (x !== y) return (x < y ? -1 : 1) * (o.desc ? -1 : 1); }
      return 0;
    };
    if (orders.length) docs.sort(cmp);
    if (q.startAt) {
      const vals = q.startAt.values;
      const cursor: [string, any] = vals.length === 1
        ? [vals[0].referenceValue.slice(PREFIX.length), { fields: {} }]
        : [vals[1].referenceValue.slice(PREFIX.length), { fields: { [orders[0].k]: vals[0] } }];
      docs = docs.filter((entry) => { const c = cmp(entry, cursor); return q.startAt.before ? c >= 0 : c > 0; });
    }
    docs = docs.slice(0, q.limit ?? 1e9);
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};


// ---------- Google Drive / Sheets mock ----------
let driveRefreshes = 0;
type Sheet = { sheetId: number; title: string; values: any[][]; frozen: number };
const driveFiles = new Map<string, { name: string; mimeType: string; parents: string[]; trashed: boolean }>();
const spreadsheets = new Map<string, Sheet[]>();
let sheetsDisabled = false; let fileSeq = 0;
const googleLog: string[] = [];
const fsFetch = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const auth = new Headers(init.headers).get("Authorization");
  if (url.startsWith("https://www.googleapis.com/drive/v3/files")) {
    googleLog.push((init.method ?? "GET") + " drive");
    if (auth !== "Bearer drive-tok") return res(401, { error: "bad token" });
    const u = new URL(url); const id = decodeURIComponent(u.pathname.split("/files")[1].replace(/^\//, ""));
    const liveFolder = (p: string) => driveFiles.get(p)?.mimeType === "application/vnd.google-apps.folder" && !driveFiles.get(p)!.trashed;
    if ((init.method ?? "GET") === "POST") {
      const meta = JSON.parse(init.body);
      if (!meta.parents.every(liveFolder)) return res(404, { error: "parent" });
      if (meta.mimeType === "application/vnd.google-apps.folder") {
        const folderId = "dir" + (++fileSeq);
        driveFiles.set(folderId, { name: meta.name, mimeType: meta.mimeType, parents: meta.parents, trashed: false });
        return res(200, { id: folderId });
      }
      const newId = "sheet" + (++fileSeq);
      driveFiles.set(newId, { name: meta.name, mimeType: meta.mimeType, parents: meta.parents, trashed: false });
      spreadsheets.set(newId, [{ sheetId: 0, title: "工作表1", values: [], frozen: 0 }]);
      return res(200, { id: newId, webViewLink: "https://docs.google.com/spreadsheets/d/" + newId + "/edit" });
    }
    const f = driveFiles.get(id);
    if (f && init.method === "PATCH") {
      // R24: moving a file between folders
      const remove = (u.searchParams.get("removeParents") ?? "").split(",").filter(Boolean);
      f.parents = [...f.parents.filter(p => !remove.includes(p)), u.searchParams.get("addParents")!];
      return res(200, { id });
    }
    return f ? res(200, { id, trashed: f.trashed, parents: f.parents, webViewLink: "https://docs.google.com/spreadsheets/d/" + id + "/edit" }) : res(404, { error: "nf" });
  }
  if (url.startsWith("https://sheets.googleapis.com/v4/spreadsheets/")) {
    const rest = url.slice("https://sheets.googleapis.com/v4/spreadsheets/".length);
    googleLog.push((init.method ?? "GET") + " sheets " + rest.split("?")[0].replace(/^[^/:]+/, ""));
    if (auth !== "Bearer drive-tok") return res(401, { error: "bad token" });
    if (sheetsDisabled) return res(403, { error: { status: "PERMISSION_DENIED", message: "Google Sheets API has not been used in project 1 before or it is disabled.", details: [{ reason: "SERVICE_DISABLED" }] } });
    const id = decodeURIComponent(rest.split(/[/:?]/)[0]);
    const book = spreadsheets.get(id);
    if (!book) return res(404, { error: "nf" });
    const body = init.body ? JSON.parse(init.body) : {};
    const byTitle = (range: string) => book.find(s => s.title === range.split("!")[0].replace(/^'|'$/g, ""));
    if (rest.includes(":batchUpdate") && !rest.includes("values")) {
      for (const r of body.requests) {
        if (r.addSheet) { if (book.some(s => s.sheetId === r.addSheet.properties.sheetId || s.title === r.addSheet.properties.title)) return res(400, { error: "dup" }); book.push({ sheetId: r.addSheet.properties.sheetId, title: r.addSheet.properties.title, values: [], frozen: 0 }); }
        if (r.deleteSheet) { const i = book.findIndex(s => s.sheetId === r.deleteSheet.sheetId); if (i < 0 || book.length === 1) return res(400, { error: "del" }); book.splice(i, 1); }
        if (r.updateSheetProperties) { const sh = book.find(s => s.sheetId === r.updateSheetProperties.properties.sheetId); if (!sh) return res(400, { error: "nosheet" }); sh.frozen = r.updateSheetProperties.properties.gridProperties.frozenRowCount; }
      }
      return res(200, {});
    }
    if (rest.includes("/values:batchClear")) { for (const r of body.ranges) { const sh = byTitle(r); if (!sh) return res(400, { error: "range" }); sh.values = []; } return res(200, {}); }
    if (rest.includes("/values:batchUpdate")) {
      if (body.valueInputOption !== "USER_ENTERED") return res(400, { error: "vio" });
      // R37: rows from A1 (a header, or a whole small tab); rows below are kept
      for (const d of body.data) { const sh = byTitle(d.range); if (!sh || !d.range.endsWith("!A1")) return res(400, { error: "range" }); d.values.forEach((row: any, i: number) => { sh.values[i] = row; }); }
      return res(200, {});
    }
    if (rest.includes(":append")) {
      // R37: rows added below the table (the tab grows as needed)
      const u = new URL(url); const range = decodeURIComponent(rest.split("/values/")[1].split(":append")[0]);
      const sh = byTitle(range);
      if (!sh || u.searchParams.get("valueInputOption") !== "USER_ENTERED" || u.searchParams.get("insertDataOption") !== "OVERWRITE") return res(400, { error: "append" });
      sh.values.push(...body.values);
      return res(200, {});
    }
    return res(200, { sheets: book.map(s => ({ properties: { sheetId: s.sheetId, title: s.title } })) });
  }
  return fsFetch(input, init);
};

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

// data: one task, two shifts (one past with attendance, one cancelled), registrations
const T = "T".repeat(20), S1 = "A".repeat(20), S2 = "B".repeat(20), S3 = "C".repeat(20);
set("tasks/" + T, { title: "+淨灘", description: "", location: "白沙灣", status: "published", createdAt: new Date() });
set("shifts/" + S1, { taskId: T, startAt: new Date("2026-11-20T01:00:00Z"), endAt: new Date("2026-11-20T04:00:00Z"), durationHours: 3, durationMaxHours: null, capacity: 5, registeredCount: 2, waitlistCount: 0, status: "open", location: "", note: "" });
set("shifts/" + S2, { taskId: T, startAt: new Date("2026-12-01T01:30:00Z"), endAt: new Date("2026-12-01T05:30:00Z"), durationHours: 2, durationMaxHours: 4, capacity: 5, registeredCount: 1, waitlistCount: 1, status: "open", location: "北海岸", note: "" });
set("shifts/" + S3, { taskId: T, startAt: new Date("2027-01-10T01:00:00Z"), endAt: new Date("2027-01-10T03:00:00Z"), durationHours: 2, durationMaxHours: null, capacity: 5, registeredCount: 0, waitlistCount: 0, status: "cancelled", location: "", note: "" });
set(`registrations/${S1}__${V1}`, { shiftId: S1, taskId: T, volunteerSub: V1, realName: "=SUM(1,2)", status: "active", source: "volunteer", registeredAt: new Date("2026-11-10T01:00:00Z"), attendance: "present", serviceHours: 3 });
set(`registrations/${S1}__${V2}`, { shiftId: S1, taskId: T, volunteerSub: V2, realName: "王小華", status: "active", source: "admin", registeredAt: new Date("2026-11-11T01:00:00Z"), attendance: "absent", serviceHours: null });
set(`registrations/${S2}__${V2}`, { shiftId: S2, taskId: T, volunteerSub: V2, realName: "王小華", status: "active", source: "volunteer", registeredAt: new Date("2026-11-25T01:00:00Z"), attendance: "present", serviceHours: 2.5 });
set(`registrations/${S2}__${V1}`, { shiftId: S2, taskId: T, volunteerSub: V1, realName: "=SUM(1,2)", status: "waitlisted", source: "volunteer", waitlistedAt: new Date("2026-11-26T01:00:00Z") });
set(`registrations/${S2}__${SUPER}`, { shiftId: S2, taskId: T, volunteerSub: SUPER, realName: "洪管理", status: "cancelled", source: "volunteer", cancelledAt: new Date("2026-11-27T01:00:00Z"), attendance: "present", serviceHours: 9 });

// ================================================================ roster
check("roster: volunteer -> 403, no login -> 401", (await get(V1, "/api/admin/volunteer-roster")).status === 403 && (await call("GET", "/api/admin/volunteer-roster")).status === 401);
let rl = await J(get(ADM, "/api/admin/volunteer-roster"));
const ro = (id: string) => rl.body.items.find((i: any) => i.id === id);
// R40 (D-081): the roster counts this year only; the two shifts are in 2026, so from 2027 on (until archived) they are not counted
const IN_2026 = new Date(Date.now() + 8 * 3600e3).getUTCFullYear() === 2026;
check("roster lists all volunteers with LINE name, status, totals (present & active only, this year)", rl.status === 200 && rl.body.items.length === 3 &&
  (IN_2026 ? ro(V2).presentCount === 1 && ro(V2).serviceHours === 2.5 && ro(V1).presentCount === 1 && ro(V1).serviceHours === 3
    : ro(V2).presentCount === 0 && ro(V1).presentCount === 0) && ro(SUPER).presentCount === 0 &&
  ro(V2).displayName === "小華" && !!ro(V2).lastLoginAt && ro(V2).status === "active", rl.body);
check("roster action needs CSRF and same origin", (await call("POST", `/api/admin/volunteer-roster/${V2}/suspend`, { Cookie: acct[ADM].ck, Origin: ORIGIN }, "{}")).status === 403 &&
  (await post(ADM, `/api/admin/volunteer-roster/${V2}/suspend`, {}, "https://evil.test")).status === 403);
check("roster: bad id -> 404, GET on action -> 405", (await post(ADM, "/api/admin/volunteer-roster/bad.id/suspend")).status === 404 && (await get(ADM, `/api/admin/volunteer-roster/${V2}/suspend`)).status === 405);
check("volunteer cannot suspend -> 403", (await post(V1, `/api/admin/volunteer-roster/${V2}/suspend`)).status === 403);
let r = await J(post(ADM, `/api/admin/volunteer-roster/${V2}/suspend`));
check("suspend -> suspended, suspendedBy, audit", r.body.status === "suspended" && store.get("volunteers/" + V2)?.fields.status.stringValue === "suspended" &&
  store.get("volunteers/" + V2)?.fields.suspendedBy.stringValue === ADM && audits("volunteer_suspend") === 1);
check("suspended volunteer loses volunteer access immediately", (await get(V2, "/api/shifts")).status === 403 && (await get(V2, "/api/announcements")).status === 403);
check("suspend again -> NOT_ACTIVE; restore active V1 -> NOT_SUSPENDED", (await J(post(ADM, `/api/admin/volunteer-roster/${V2}/suspend`))).body.error === "NOT_ACTIVE" &&
  (await J(post(ADM, `/api/admin/volunteer-roster/${V1}/restore`))).body.error === "NOT_SUSPENDED");
check("restore -> active again", (await J(post(ADM, `/api/admin/volunteer-roster/${V2}/restore`))).body.status === "active" && (await get(V2, "/api/shifts")).status === 200);
check("cannot suspend self", (await J(post(SUPER, `/api/admin/volunteer-roster/${SUPER}/suspend`))).body.error === "CANNOT_CHANGE_SELF");
check("rename -> realName updated, audit", (await post(ADM, `/api/admin/volunteer-roster/${V2}/rename`, { realName: " 王曉華 " })).status === 200 &&
  store.get("volunteers/" + V2)?.fields.realName.stringValue === "王曉華" && audits("volunteer_rename") === 1);
check("rename invalid (empty / 31 chars / newline) -> INVALID_REAL_NAME", (await J(post(ADM, `/api/admin/volunteer-roster/${V2}/rename`, { realName: " " }))).body.error === "INVALID_REAL_NAME" &&
  (await J(post(ADM, `/api/admin/volunteer-roster/${V2}/rename`, { realName: "長".repeat(31) }))).body.error === "INVALID_REAL_NAME" &&
  (await J(post(ADM, `/api/admin/volunteer-roster/${V2}/rename`, { realName: "a\nb" }))).body.error === "INVALID_REAL_NAME");
check("unknown volunteer -> 404", (await post(ADM, `/api/admin/volunteer-roster/${NON}/suspend`)).status === 404);
// R14: volunteer numbers used in photo file names
check("set volunteer number (stored upper-case), audit", (await J(post(ADM, `/api/admin/volunteer-roster/${V2}/code`, { volunteerCode: " v002 " }))).body.volunteerCode === "V002" &&
  store.get("volunteers/" + V2)?.fields.volunteerCode.stringValue === "V002" && audits("volunteer_code") === 1);
rl = await J(get(ADM, "/api/admin/volunteer-roster"));
check("roster shows volunteerCode and autoCode", ro(V2).volunteerCode === "V002" && ro(V2).autoCode === "2222" && ro(V1).volunteerCode === "" && ro(V1).autoCode === "1111", rl.body.items);
check("invalid numbers -> INVALID_VOLUNTEER_CODE", (await J(post(ADM, `/api/admin/volunteer-roster/${V1}/code`, { volunteerCode: "V 1" }))).body.error === "INVALID_VOLUNTEER_CODE" &&
  (await J(post(ADM, `/api/admin/volunteer-roster/${V1}/code`, { volunteerCode: "A".repeat(13) }))).body.error === "INVALID_VOLUNTEER_CODE" &&
  (await J(post(ADM, `/api/admin/volunteer-roster/${V1}/code`, { volunteerCode: 12 }))).body.error === "INVALID_VOLUNTEER_CODE" &&
  (await J(post(ADM, `/api/admin/volunteer-roster/${V1}/code`, { volunteerCode: "王01" }))).body.error === "INVALID_VOLUNTEER_CODE");
check("duplicate number -> VOLUNTEER_CODE_TAKEN; same person may re-save", (await J(post(ADM, `/api/admin/volunteer-roster/${V1}/code`, { volunteerCode: "v002" }))).body.error === "VOLUNTEER_CODE_TAKEN" &&
  (await post(ADM, `/api/admin/volunteer-roster/${V2}/code`, { volunteerCode: "V002" })).status === 200);
check("admin may set own number; clearing with empty string", (await post(SUPER, `/api/admin/volunteer-roster/${SUPER}/code`, { volunteerCode: "A-01" })).status === 200 &&
  (await post(SUPER, `/api/admin/volunteer-roster/${SUPER}/code`, { volunteerCode: "" })).status === 200 && store.get("volunteers/" + SUPER)?.fields.volunteerCode.stringValue === "");
check("volunteer cannot set numbers -> 403", (await post(V1, `/api/admin/volunteer-roster/${V1}/code`, { volunteerCode: "X1" })).status === 403);

// ================================================================ announcements
check("announcements: non-volunteer -> 403, volunteer -> 200 empty", (await get(NON, "/api/announcements")).status === 403 && (await J(get(V1, "/api/announcements"))).body.items.length === 0);
check("volunteer cannot create -> 403", (await post(V1, "/api/admin/announcements", { title: "x", body: "y" })).status === 403);
check("invalid title / body -> 400", (await J(post(ADM, "/api/admin/announcements", { title: " ", body: "y" }))).body.error === "INVALID_ANNOUNCEMENT_TITLE" &&
  (await J(post(ADM, "/api/admin/announcements", { title: "a\nb", body: "y" }))).body.error === "INVALID_ANNOUNCEMENT_TITLE" &&
  (await J(post(ADM, "/api/admin/announcements", { title: "t", body: "x".repeat(5001) }))).body.error === "INVALID_ANNOUNCEMENT_BODY" &&
  (await J(post(ADM, "/api/admin/announcements", { title: "t", body: "y", status: "live" }))).body.error === "INVALID_STATUS");
const A1 = (await J(post(ADM, "/api/admin/announcements", { title: "草稿公告", body: "第一行\n第二行" }))).body.id;
const A2 = (await J(post(ADM, "/api/admin/announcements", { title: "一般公告", body: "內容", status: "published" }))).body.id;
await new Promise(res2 => setTimeout(res2, 5));
const A3 = (await J(post(ADM, "/api/admin/announcements", { title: "置頂公告", body: "重要", status: "published", pinned: true }))).body.id;
let al = await J(get(V1, "/api/announcements"));
check("volunteer sees published only, pinned first, no admin fields", al.body.items.length === 2 && al.body.items[0].id === A3 && al.body.items[1].id === A2 &&
  al.body.items[0].status === undefined && al.body.items[0].createdAt === undefined, al.body);
check("multi-line body kept", store.get("announcements/" + A1)?.fields.body.stringValue === "第一行\n第二行");
check("admin list includes drafts with status", (await J(get(ADM, "/api/admin/announcements"))).body.items.some((i: any) => i.id === A1 && i.status === "draft"));
check("publish draft sets publishedAt", (await post(ADM, `/api/admin/announcements/${A1}`, { status: "published" })).status === 200 && !!store.get("announcements/" + A1)?.fields.publishedAt.timestampValue &&
  (await J(get(V1, "/api/announcements"))).body.items.length === 3);
check("unpublish hides it", (await post(ADM, `/api/admin/announcements/${A1}`, { status: "draft" })).status === 200 && (await J(get(V1, "/api/announcements"))).body.items.length === 2);
check("edit title only", (await post(ADM, `/api/admin/announcements/${A2}`, { title: "改過的公告" })).status === 200 && store.get("announcements/" + A2)?.fields.title.stringValue === "改過的公告" &&
  store.get("announcements/" + A2)?.fields.body.stringValue === "內容");
check("empty update -> NOTHING_TO_UPDATE", (await J(post(ADM, `/api/admin/announcements/${A2}`, {}))).body.error === "NOTHING_TO_UPDATE");
check("delete -> gone, audit", (await post(ADM, `/api/admin/announcements/${A2}/delete`)).status === 200 && !store.has("announcements/" + A2) && audits("announcement_delete") === 1);
check("delete missing -> 404, bad id -> 404", (await post(ADM, `/api/admin/announcements/${A2}/delete`)).status === 404 && (await post(ADM, "/api/admin/announcements/x/delete")).status === 404);
check("announcement CSRF required", (await call("POST", "/api/admin/announcements", { Cookie: acct[ADM].ck, Origin: ORIGIN }, JSON.stringify({ title: "t", body: "b" }))).status === 403);

// R37: the report is written in steps: start, then step until done (as the page does)
let syncMaxSub = 0, syncSteps = 0;
async function syncReport(s = ADM): Promise<{ status: number; body: any }> {
  syncMaxSub = 0; syncSteps = 0;
  const start = await J(post(s, "/api/admin/reports/sheets/start"));
  syncMaxSub = Math.max(syncMaxSub, sub);
  if (start.status !== 200) return start;
  for (let i = 0; i < 100; i++) {
    const step = await J(post(s, "/api/admin/reports/sheets/step", { job: start.body.job }));
    syncMaxSub = Math.max(syncMaxSub, sub); syncSteps++;
    if (step.status !== 200 || step.body.done) return step;
  }
  return { status: 0, body: "too many steps" };
}

// ================================================================ Google Sheets export
let st = await J(get(ADM, "/api/admin/reports/sheets"));
check("sheets status: drive not connected yet", st.body.driveConnected === false && st.body.url === null);
check("sync without Drive -> DRIVE_NOT_CONNECTED", (await syncReport()).body.error === "DRIVE_NOT_CONNECTED");
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), folderId: "folder1", folderName: "Volunteer Flow Sync 照片" });
driveFiles.set("folder1", { name: "Volunteer Flow Sync 照片", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false });
check("volunteer cannot sync -> 403", (await post(V1, "/api/admin/reports/sheets/start")).status === 403 && (await post(V1, "/api/admin/reports/sheets/step", { job: "x" })).status === 403);
check("sync needs CSRF", (await call("POST", "/api/admin/reports/sheets/start", { Cookie: acct[ADM].ck, Origin: ORIGIN })).status === 403);
set("photoUploads/P1", { fileName: "=IMG_1_V002.jpg", originalFileName: "=IMG_1.jpg", kind: "photo", sizeBytes: 2621440, date: "2026-11-20", uploaderName: "王曉華", uploaderCode: "V002", uploadedBy: V2, uploadedAt: new Date("2026-11-20T03:00:00Z"), status: "completed" });
set("photoUploads/P2", { fileName: "x.jpg", kind: "photo", sizeBytes: 1, date: "2026-11-21", status: "failed", uploadedAt: new Date() });
sheetsDisabled = true;
r = await syncReport();
check("Sheets API disabled -> SHEETS_API_DISABLED (409)", r.status === 409 && r.body.error === "SHEETS_API_DISABLED", r);
sheetsDisabled = false;
googleLog.length = 0;
r = await syncReport();
const sheetIdOf = (u: string) => u.split("/d/")[1].split("/")[0];
const first = r.body.url ? sheetIdOf(r.body.url) : "";
const book = () => spreadsheets.get(first)!;
const tab = (t: string) => book().find(s => s.title === t)!;
const reportsDir = store.get("systemIntegrations/googleDrive")?.fields.reportsFolderId?.stringValue ?? "";
check("[R24] 報表 subfolder made in the main folder and recorded", driveFiles.get(reportsDir)?.name === "報表" && driveFiles.get(reportsDir)?.parents[0] === "folder1", reportsDir);
check("sync -> 200, spreadsheet created in the 報表 folder", r.status === 200 && r.body.created === true && driveFiles.get(first)?.parents[0] === reportsDir &&
  driveFiles.get(first)?.mimeType === "application/vnd.google-apps.spreadsheet" && driveFiles.get(first)?.name === "Volunteer Flow Sync 資料", { r, googleLog });
check("six tabs, default sheet removed, headers frozen", book().map(s => s.title).join() === "說明,志工名冊,登記紀錄,服務時數,任務班次,照片上傳" &&
  tab("志工名冊").frozen === 1 && tab("說明").frozen === 0, book().map(s => s.title));
// R41 (D-082): 值勤 totals in the same columns, 增能課程 and 活動 added at the end
check("志工名冊 rows: header + 3, totals", tab("志工名冊").values.length === 4 && tab("志工名冊").values[0][0] === "姓名" && tab("志工名冊").values[0][6] === "值勤出席次數" &&
  tab("志工名冊").values[0][10] === "活動次數" &&
  JSON.stringify(tab("志工名冊").values.find(v => v[0] === "王曉華")) === JSON.stringify(["王曉華", "V002", "小華", "啟用中", "2026-12-03", tab("志工名冊").values.find(v => v[0] === "王曉華")![5], 1, 2.5, 0, 0, 0]) &&
  tab("志工名冊").values.find(v => v[0] === "'=SUM(1,2)")![1] === "1111", tab("志工名冊").values);
check("formula injection neutralised (names starting with = + - @)", tab("志工名冊").values.some(v => v[0] === "'=SUM(1,2)") && tab("志工名冊").values.some(v => v[2] === "'=HYPERLINK(\"x\")") &&
  !JSON.stringify(book().map(s => s.values)).match(/"[=+]/), tab("志工名冊").values);
const regRows = tab("登記紀錄").values;
check("登記紀錄: 5 registrations, Taipei date/time, month as text, attendance labels", regRows.length === 6 && regRows[1][0] === "2026-11-20" && regRows[1][1] === "09:00" &&
  regRows[1][2] === "'2026-11" && regRows[1][3] === "'+淨灘" && regRows.some(v => v[8] === "王曉華" && v[13] === "未出席" && v[14] === "") &&
  !regRows.some(v => v[8] === "王小華") /* R25: the renamed volunteer shows the current roster name */ &&
  regRows.some(v => v[10] === "候補" && v[13] === "") && regRows.some(v => v[10] === "已取消" && v[14] === "") && regRows.some(v => v[6] === 4 && v[14] === 2.5 && v[7] === "北海岸"), regRows);
check("服務時數: per month per volunteer, present & active only", JSON.stringify(tab("服務時數").values.slice(1)) === JSON.stringify([["'2026-11", "'=SUM(1,2)", "'=HYPERLINK(\"x\")", 1, 3, 0, 0, 0], ["'2026-12", "王曉華", "小華", 1, 2.5, 0, 0, 0]]), tab("服務時數").values);
check("照片上傳: completed uploads only, name/code/size MB, formula-safe", JSON.stringify(tab("照片上傳").values.slice(1).map(v => v.slice(0, 7))) ===
  JSON.stringify([["2026-11-20", "'=IMG_1_V002.jpg", "'=IMG_1.jpg", "照片", 2.5, "王曉華", "V002"]]), tab("照片上傳").values);
check("任務班次: 3 shifts incl. cancelled", tab("任務班次").values.length === 4 && tab("任務班次").values[3][10] === "已取消" && tab("任務班次").values[2][5] === 4);
check("export doc saved, audit sheets_sync", store.get("systemIntegrations/googleSheetsExport")?.fields.spreadsheetId.stringValue === first && audits("sheets_sync") === 1);
st = await J(get(ADM, "/api/admin/reports/sheets"));
check("status shows link and last sync", st.body.driveConnected === true && st.body.url === r.body.url && !!st.body.lastSyncedAt);
// R37: tabs prepared and headers written at the start; rows added by the steps; 說明／志工名冊／服務時數 at the end
const appendOf = (title: string) => "POST sheets /values/" + encodeURIComponent("'" + title + "'!A1") + ":append";
check("[R37] Google calls: 報表 folder, spreadsheet, tabs + clear + headers, rows per step (shifts, sign-ups, photos), summary tabs",
  googleLog.join("|") === ["GET drive", "POST drive", "GET sheets ", "POST sheets :batchUpdate", "POST sheets /values:batchClear", "POST sheets /values:batchUpdate",
    appendOf("任務班次"), appendOf("登記紀錄"), appendOf("照片上傳"), "POST sheets /values:batchUpdate", appendOf("志工名冊"), appendOf("服務時數")].join("|"), googleLog);
// user adds own report tab; data shrinks; second sync reuses the same spreadsheet
book().push({ sheetId: 999, title: "我的報表", values: [["=SUM('服務時數'!E:E)"]], frozen: 0 });
store.delete(`registrations/${S2}__${SUPER}`);
googleLog.length = 0;
let maxSub = 0;
r = await syncReport(); maxSub = syncMaxSub;
check("second sync reuses spreadsheet, keeps own tab, rewrites data", r.body.created === false && sheetIdOf(r.body.url) === first && tab("我的報表").values[0][0] === "=SUM('服務時數'!E:E)" &&
  tab("登記紀錄").values.length === 5 && googleLog[0] === "GET drive" && !googleLog.includes("POST drive"), { r, googleLog });
check("[R37] each request of a sync stays small (subrequests <= 20)", maxSub <= 20, maxSub);
driveFiles.get(first)!.trashed = true;
r = await syncReport();
check("trashed spreadsheet -> new one created", r.body.created === true && sheetIdOf(r.body.url) !== first && store.get("systemIntegrations/googleSheetsExport")?.fields.spreadsheetId.stringValue === sheetIdOf(r.body.url));
// R24: a spreadsheet made before R24 in the main folder is moved into 報表
const legacyId = "legacy1";
driveFiles.set(legacyId, { name: "Volunteer Flow Sync 資料", mimeType: "application/vnd.google-apps.spreadsheet", parents: ["folder1"], trashed: false });
spreadsheets.set(legacyId, [{ sheetId: 0, title: "說明", values: [], frozen: 0 }]);
set("systemIntegrations/googleSheetsExport", { spreadsheetId: legacyId, url: "https://docs.google.com/spreadsheets/d/legacy1/edit" });
googleLog.length = 0;
r = await syncReport();
check("[R24] old spreadsheet in the main folder is moved into 報表, not recreated", r.status === 200 && r.body.created === false && sheetIdOf(r.body.url) === legacyId &&
  JSON.stringify(driveFiles.get(legacyId)?.parents) === JSON.stringify([reportsDir]) && googleLog.includes("PATCH drive"), { r, googleLog, parents: driveFiles.get(legacyId)?.parents });
// R24: 報表 deleted in Drive -> made again, spreadsheet moved into the new one
driveFiles.get(reportsDir)!.trashed = true;
r = await syncReport();
const reportsDir2 = store.get("systemIntegrations/googleDrive")?.fields.reportsFolderId?.stringValue ?? "";
check("[R24] trashed 報表 folder -> new 報表 folder, spreadsheet moved there", r.status === 200 && reportsDir2 !== reportsDir && driveFiles.get(reportsDir2)?.name === "報表" &&
  driveFiles.get(legacyId)?.parents.includes(reportsDir2) === true, { reportsDir2, parents: driveFiles.get(legacyId)?.parents });
set("systemIntegrations/googleDrive", { status: "reauth_required", refreshTokenEncrypted: await encrypt(env, "refresh-1"), folderId: "folder1" });
check("Drive needs re-auth -> DRIVE_NOT_CONNECTED", (await syncReport()).body.error === "DRIVE_NOT_CONNECTED");
check("unknown report path -> 404", (await get(ADM, "/api/admin/reports/other")).status === 404);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
