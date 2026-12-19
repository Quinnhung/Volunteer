// R40 (2026-12-10, D-081): 年度封存 and the views by year.
// - 我的班表 「YYYY年服務紀錄」 (this year, Taiwan time), earlier years still online as 「YYYY年（整理中）」, archived years from
//   serviceHistory (歷年服務紀錄, also in 志工名冊 → 排班); 志工名冊 counts this year
// - who may archive (super admin) and see the summaries (admins); which years can be archived
// - the first half in steps: what to fix first (task not closed, shifts in another year, attendance not marked), then the
//   JSON file and the spreadsheet in Drive 「年度封存」, nothing changed online
// - the second half after confirming: archiveYears, every volunteer's history, then deleting in steps; the quota running
//   out half-way and another super admin continuing; what is kept (photo files, other years)
// - after: views, the admins' summary (one read), the year not offered again
// - expiry, cancelling, a part not visible yet, Drive or KV missing; backup scope and audit names; the page
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearDriveTokenMemory, encrypt } from "../worker/drive";
import { ACTION_LABELS, BACKUP_COLLECTIONS } from "../worker/backup";
import { fromFields } from "../worker/firestore";
import { mergeHistory, taskSummaries } from "../worker/archive";
import { grandTotal, yearRows } from "../src/serviceYears";
import { runSteps } from "../src/steps";
const root = process.env.VFS_ROOT ?? process.cwd();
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
// Workers KV (the archive's JSON parts are kept there as bytes between steps, like the backup's)
const kv = new Map<string, { value: any; ttl?: number }>();
env.VFS_CACHE = {
  get: async (key: string, type?: string) => { const e = kv.get(key); if (!e) return null; return type === "arrayBuffer" ? (e.value instanceof Uint8Array ? e.value.slice().buffer : new TextEncoder().encode(e.value).buffer) : (typeof e.value === "string" ? e.value : new TextDecoder().decode(e.value)); },
  put: async (key: string, value: any, options?: { expirationTtl?: number }) => { kv.set(key, { value: value instanceof Uint8Array ? value.slice() : value, ttl: options?.expirationTtl }); },
  delete: async (key: string) => { kv.delete(key); },
};

// ---------- Firestore mock (with document-name paging) ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-04T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown, h: Record<string, string> = {}) => new Response(b === null ? null : JSON.stringify(b), { status: s, headers: h });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let sub = 0;
let runQueries = 0, docsRead = 0; const queryLog: Array<{ coll: string; q: any }> = [];
let driveRefreshFails = false;
// R40: a used-up daily quota, Drive deletions (photo files must never be deleted), Firestore reads as the free plan counts them
let quota = false; let driveDeletes = 0; let reads = 0; let maxCommit = 0;
const val = (v: any) => v?.stringValue ?? v?.timestampValue ?? (v?.integerValue !== undefined ? Number(v.integerValue) : v?.booleanValue ?? null);
function matches(fields: any, f: any): boolean {
  const left = fields?.[f.field.fieldPath]; if (!left) return false;
  if (f.op === "IN") return f.value.arrayValue.values.some((x: any) => x.stringValue === left.stringValue);
  const rv = f.value.timestampValue ?? f.value.stringValue; const lv = left.timestampValue ?? left.stringValue;
  if (f.op === "EQUAL") return lv === rv;
  if (f.value.timestampValue) { const a = Date.parse(lv), b = Date.parse(rv); return f.op === "GREATER_THAN_OR_EQUAL" ? a >= b : a < b; }
  return f.op === "GREATER_THAN_OR_EQUAL" ? lv >= rv : lv < rv;
}

// ---------- Google Drive and Sheets mock ----------
type DFile = { name: string; mimeType: string; parents: string[]; trashed: boolean; appProperties?: Record<string, string>; createdTime: string; size: number; content?: string };
const files = new Map<string, DFile>(); let fileSeq = 0;
const nextCreated = () => new Date(Date.UTC(2026, 11, 5, 0, 0, 0) + (++fileSeq) * 1000).toISOString();
const uploads = new Map<string, { meta: any }>();
type Sheet = { sheetId: number; title: string; values: any[][]; frozen: number };
const books = new Map<string, Sheet[]>();
const valueInputs: string[] = [];
const liveFolder = (id: string) => files.get(id)?.mimeType === "application/vnd.google-apps.folder" && !files.get(id)!.trashed;

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input); sub++;
  const method = init.method ?? "GET";
  if (url === "https://oauth2.googleapis.com/token") {
    const isRefresh = String(init.body).includes("refresh_token");
    if (isRefresh) return driveRefreshFails ? res(500, { error: "backend" }) : res(200, { access_token: "drive-tok", expires_in: 3599 });
    return res(200, { access_token: "fs-tok", expires_in: 3599 });
  }
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  if (url.startsWith("https://www.googleapis.com/") || url.startsWith("https://upload.drive.test/") || url.startsWith("https://sheets.googleapis.com/")) {
    if (!url.startsWith("https://upload.drive.test/") && new Headers(init.headers).get("Authorization") !== "Bearer drive-tok") return res(401, {});
  }
  if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable")) {
    const meta = JSON.parse(init.body);
    if (!meta.parents.every(liveFolder)) return res(404, {});
    const id = "up" + uploads.size;
    uploads.set(id, { meta });
    return res(200, {}, { Location: "https://upload.drive.test/" + id });
  }
  if (url.startsWith("https://upload.drive.test/") && method === "PUT") {
    const up = uploads.get(url.split("/").pop()!)!;
    const content = init.body instanceof Blob ? await init.body.text() : new TextDecoder().decode(init.body);
    const id = "file" + (++fileSeq);
    files.set(id, { name: up.meta.name, mimeType: up.meta.mimeType, parents: up.meta.parents, trashed: false, appProperties: up.meta.appProperties, createdTime: nextCreated(), size: Buffer.byteLength(content), content });
    return res(200, { id, name: up.meta.name, createdTime: files.get(id)!.createdTime, size: String(files.get(id)!.size) });
  }
  if (url.startsWith("https://www.googleapis.com/drive/v3/files")) {
    const u = new URL(url); const id = decodeURIComponent(u.pathname.split("/files")[1].replace(/^\//, ""));
    if (!id && method === "GET") {
      const q = u.searchParams.get("q") ?? "";
      const m = q.match(/^'([^']+)' in parents and trashed = false and appProperties has \{ key='vfsBackup' and value='(auto|manual)' \}$/);
      if (!m) return res(400, { error: "q" });
      const list = [...files.entries()].filter(([, f]) => f.parents.includes(m[1]) && !f.trashed && f.appProperties?.vfsBackup === m[2])
        .sort((a, b) => (a[1].createdTime < b[1].createdTime ? 1 : -1))
        .map(([fid, f]) => ({ id: fid, name: f.name, createdTime: f.createdTime, size: String(f.size) }));
      return res(200, { files: list });
    }
    if (!id && method === "POST") {
      const meta = JSON.parse(init.body);
      if (!meta.parents.every(liveFolder)) return res(404, {});
      const fid = (meta.mimeType === "application/vnd.google-apps.folder" ? "dir" : "sheet") + (++fileSeq);
      files.set(fid, { name: meta.name, mimeType: meta.mimeType, parents: meta.parents, trashed: false, createdTime: nextCreated(), size: 0 });
      if (meta.mimeType === "application/vnd.google-apps.spreadsheet") books.set(fid, [{ sheetId: 0, title: "工作表1", values: [], frozen: 0 }]);
      return res(200, { id: fid, webViewLink: "https://docs.google.com/spreadsheets/d/" + fid + "/edit" });
    }
    const f = files.get(id);
    if (method === "DELETE") { driveDeletes++; if (!f) return res(404, {}); files.delete(id); return res(204, null); }
    if (method === "PATCH" && f) { const remove = (u.searchParams.get("removeParents") ?? "").split(","); f.parents = [...f.parents.filter(p => !remove.includes(p)), u.searchParams.get("addParents")!]; return res(200, { id }); }
    return f ? res(200, { id, trashed: f.trashed, parents: f.parents, webViewLink: "https://docs.google.com/spreadsheets/d/" + id + "/edit" }) : res(404, {});
  }
  if (url.startsWith("https://sheets.googleapis.com/v4/spreadsheets/")) {
    const rest = url.slice("https://sheets.googleapis.com/v4/spreadsheets/".length);
    const book = books.get(decodeURIComponent(rest.split(/[/:?]/)[0]));
    if (!book) return res(404, {});
    const body = init.body ? JSON.parse(init.body) : {};
    const byTitle = (range: string) => book.find(s => s.title === range.split("!")[0].replace(/^'|'$/g, ""));
    if (rest.includes(":batchUpdate") && !rest.includes("values")) {
      for (const r of body.requests) {
        if (r.addSheet) book.push({ sheetId: r.addSheet.properties.sheetId, title: r.addSheet.properties.title, values: [], frozen: 0 });
        if (r.deleteSheet) book.splice(book.findIndex(s => s.sheetId === r.deleteSheet.sheetId), 1);
        if (r.updateSheetProperties) book.find(s => s.sheetId === r.updateSheetProperties.properties.sheetId)!.frozen = r.updateSheetProperties.properties.gridProperties.frozenRowCount;
      }
      return res(200, {});
    }
    if (rest.includes("/values:batchClear")) { for (const r of body.ranges) byTitle(r)!.values = []; return res(200, {}); }
    if (rest.includes("/values:batchUpdate")) { valueInputs.push(body.valueInputOption); for (const d of body.data) d.values.forEach((row: any, i: number) => { byTitle(d.range)!.values[i] = row; }); return res(200, {}); }
    if (rest.includes(":append")) {
      const u = new URL(url); valueInputs.push(u.searchParams.get("valueInputOption")!);
      byTitle(decodeURIComponent(rest.split("/values/")[1].split(":append")[0]))!.values.push(...body.values);
      return res(200, {});
    }
    return res(200, { sheets: book.map(s => ({ properties: { sheetId: s.sheetId, title: s.title } })) });
  }
  // Firestore
  const body = init.body ? JSON.parse(init.body) : {};
  if (url.startsWith(BASE) && quota) return err(429, "RESOURCE_EXHAUSTED");
  if (url === BASE + ":batchGet") { reads += body.documents.length; return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; })); }
  if (url === BASE + ":commit") {
    maxCommit = Math.max(maxCommit, body.writes.length);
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
    runQueries++; docsRead += docs.length; reads += Math.max(1, docs.length); queryLog.push({ coll, q });
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    // a job is read, then the answer takes a moment: two steps at once both get the same version
    if (rest.split("/").length % 2 === 0) { reads++; const d = store.get(rest); if (rest.startsWith("batchJobs/")) await new Promise(r => setTimeout(r, 5)); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 1500))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; runQueries = 0; docsRead = 0; reads = 0; queryLog.length = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const FV = (v: any): any => v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v };
const FT = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, FV(v)]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: FT(o), v: 1, ut: nextUT() });
const SUPER = "U" + "s".repeat(32), SUPER2 = "U" + "t".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32), V3 = "U" + "3".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [SUPER2, "Tina"], [ADM, "阿美"], [V1, "一號"], [V2, "小華"], [V3, "前志工"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + SUPER2, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active" });
set("volunteers/" + SUPER, { status: "active", realName: "洪管理", volunteerCode: "S001" });
set("volunteers/" + V1, { status: "active", realName: "=SUM(1,2)", volunteerCode: "V001" });
set("volunteers/" + V2, { status: "active", realName: "王小華" });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string, origin = ORIGIN) => ({ Cookie: acct[s].ck, Origin: origin, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}, origin = ORIGIN) => call("POST", path, H(s, origin), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const audits = (action: string) => [...store.values()].filter(d => d.fields.action?.stringValue === action).length;
const integ = () => fromFields(store.get("systemIntegrations/googleDrive")?.fields);


const YEARS_PATH = (y: number) => "archiveYears/" + y;

// ================================================================ R40
files.set("main", { name: "志工服務平台", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false, createdTime: nextCreated(), size: 0 });
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), connectedEmail: "owner@example.org", folderId: "main", folderName: "志工服務平台" });
void clearDriveTokenMemory;
const TW = 8 * 3600e3, HOUR = 3600e3;
const NOW = Date.now();
const CUR = new Date(NOW + TW).getUTCFullYear(), LAST = CUR - 1, OLD = CUR - 2, EARLY = CUR - 5;
/** a Taiwan date and time */
const at = (y: number, m: number, d: number, hh = 9, mm = 0) => new Date(Date.UTC(y, m - 1, d, hh, mm) - TW);
// document IDs are 20 letters and digits
const I = (k: string) => (k + "x".repeat(20)).slice(0, 20);
const SA1 = I("SA1"), SA2 = I("SA2"), SA3 = I("SA3"), SB1 = I("SB1"), SC1 = I("SC1"), SC2 = I("SC2"), SE1 = I("SE1");
const TA = I("TA"), TB = I("TB"), TC = I("TC"), TC2 = I("TC2"), TD = I("TD"), TE = I("TE");
const day = (y: number, m: number, d: number) => y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
const shift = (id: string, taskId: string, start: Date, hours: number, extra: Record<string, any> = {}) =>
  set("shifts/" + id, { taskId, startAt: start, endAt: new Date(start.getTime() + hours * HOUR), durationHours: hours, capacity: 5, registeredCount: 1, waitlistCount: 0, status: "open", ...extra });
const reg = (shiftId: string, who: string, extra: Record<string, any> = {}) =>
  set("registrations/" + shiftId + "__" + who, { shiftId, taskId: fromFields(store.get("shifts/" + shiftId)!.fields).taskId, volunteerSub: who, status: "active", realName: "x", registeredAt: new Date(NOW - 400 * 86400e3), ...extra });

set("volunteers/" + SUPER2, { status: "active", realName: "陳管理" });
set("tasks/" + TA, { title: "淨灘", status: "closed", kind: "fixed", location: "福隆海灘" });
set("tasks/" + TB, { title: "巡守", status: "published", kind: "fixed", location: "" });
set("tasks/" + TC, { title: "環境教育", status: "closed", kind: "fixed", location: "教室" });
set("tasks/" + TD, { title: "大量班次", status: "closed", kind: "fixed", location: "倉庫" });
set("tasks/" + TE, { title: "新年任務", status: "published", kind: "fixed", location: "" });
shift(SA1, TA, at(LAST, 3, 15), 3);
shift(SA2, TA, at(LAST, 12, 31, 23), 2, { location: "沙灘入口" }); // the last hour of the year (Taiwan time)
shift(SA3, TA, at(LAST, 4, 1), 2, { status: "cancelled" });
shift(SB1, TB, at(LAST, 5, 3), 2);
shift(SC1, TC, at(LAST, 6, 1), 1);
shift(SC2, TC, at(OLD, 11, 20), 2); // the same task in the year before: not allowed to archive in part
shift(SE1, TE, at(CUR, 1, 1, 0), 4); // the first moment of this year
const SD = 320;
const sd = (i: number) => I("SD" + String(i).padStart(3, "0"));
for (let i = 0; i < SD; i++) shift(sd(i), TD, new Date(at(LAST, 7, 1).getTime() + i * 6 * HOUR), 1);
reg(SA1, V1, { attendance: "present", serviceHours: 3 });
reg(SA1, V2, { attendance: "absent" });
reg(SA1, V3, { attendance: "present", serviceHours: 1.5, realName: "前志工本名" }); // no longer a volunteer: the name saved at sign-up
reg(SA1, SUPER, { status: "waitlisted" });
reg(SA2, V1, { attendance: "present", serviceHours: 2 });
reg(SA2, V2); // attendance not marked
reg(SA3, V1); // a cancelled shift: never needs attendance
reg(SB1, V2, { attendance: "present", serviceHours: 2 });
reg(SC1, V1, { attendance: "present", serviceHours: 1 });
reg(SC2, V1, { attendance: "present", serviceHours: 2 });
reg(SE1, V1, { attendance: "present", serviceHours: 4 });
for (let i = 0; i < SD; i++) reg(sd(i), V2, { attendance: "present", serviceHours: 1 });
// photos: 600 upload records of last year (598 finished), and some of this year and the year before
const photoDate = (i: number) => i < 300 ? day(LAST, 8, 1) : i < 595 || i >= 598 ? day(LAST, 8, 2) : day(LAST, 12, 31);
for (let i = 0; i < 600; i++) {
  set("photoUploads/P" + String(i).padStart(4, "0"), { status: i >= 598 ? "uploading" : "completed", date: photoDate(i), fileName: "f" + i + ".jpg", uploadedBy: V2, folderId: "pf",
    uploaderName: "王小華", uploadedAt: new Date(Date.UTC(LAST, 7, 3) + i * 60e3), sizeBytes: 1000, kind: "photo" });
}
set("photoUploads/PLATE", { status: "completed", date: day(LAST, 12, 31), fileName: "late.jpg", uploadedBy: V1, folderId: "pf3", uploadedAt: at(CUR, 1, 1, 0, 5), sizeBytes: 1, kind: "photo" });
for (let i = 0; i < 3; i++) set("photoUploads/PC" + i, { status: "completed", date: day(CUR, 1, 1), fileName: "c" + i + ".jpg", uploadedBy: V1, folderId: "pf4", uploadedAt: at(CUR, 1, 1, 0), sizeBytes: 1, kind: "photo" });
for (let i = 0; i < 2; i++) set("photoUploads/PO" + i, { status: "completed", date: day(OLD, 11, 20), fileName: "o" + i + ".jpg", uploadedBy: V1, folderId: "pf5", uploadedAt: at(OLD, 11, 20), sizeBytes: 1, kind: "photo" });
set("photoDays/" + day(LAST, 8, 1), { date: day(LAST, 8, 1), count: 300, bytes: 300000, videos: 0, folderId: "pf1" });
set("photoDays/" + day(LAST, 8, 2), { date: day(LAST, 8, 2), count: 295, bytes: 295000, videos: 0, folderId: "pf2" });
set("photoDays/" + day(LAST, 12, 31), { date: day(LAST, 12, 31), count: 4, bytes: 4, videos: 0, folderId: "pf3" });
set("photoDays/" + day(CUR, 1, 1), { date: day(CUR, 1, 1), count: 3, bytes: 3, videos: 0, folderId: "pf4" });
set("photoDays/" + day(OLD, 11, 20), { date: day(OLD, 11, 20), count: 2, bytes: 2, videos: 0, folderId: "pf5" });
set("photoUserDays/" + V2 + "_" + day(LAST, 8, 1), { sub: V2, date: day(LAST, 8, 1), count: 300 });
set("photoUserDays/" + V2 + "_" + day(LAST, 8, 2), { sub: V2, date: day(LAST, 8, 2), count: 295 });
set("photoUserDays/" + V1 + "_" + day(LAST, 12, 31), { sub: V1, date: day(LAST, 12, 31), count: 1 });
set("photoUserDays/" + V1 + "_" + day(CUR, 1, 1), { sub: V1, date: day(CUR, 1, 1), count: 3 });
set("photoUsers/" + V2, { sub: V2, count: 598 });
set("photoStats/summary", { version: 1, rebuiltAt: new Date(NOW - 86400e3) });
// audit entries: 1100 of last year, the last minute of last year, the first of this year, two of the year before
for (let i = 0; i < 1100; i++) set("auditLogs/AL" + String(i).padStart(4, "0"), { action: "task_update", actorSub: ADM, target: "tasks/" + TA, createdAt: new Date(at(LAST, 4, 1).getTime() + i * 60e3) });
set("auditLogs/ALEND", { action: "task_update", actorSub: ADM, target: "tasks/" + TA, createdAt: at(LAST, 12, 31, 23, 59) });
set("auditLogs/ALNEW", { action: "task_update", actorSub: ADM, target: "tasks/" + TE, createdAt: at(CUR, 1, 1, 0) });
set("auditLogs/ALOLD1", { action: "task_update", actorSub: ADM, target: "tasks/" + TC, createdAt: at(OLD, 11, 20) });
set("auditLogs/ALOLD2", { action: "task_update", actorSub: ADM, target: "tasks/" + TC, createdAt: at(OLD, 11, 21) });
// an earlier year already in V1's history (archived long ago)
set("serviceHistory/" + V1, { years: JSON.stringify([{ year: String(EARLY), count: 2, hours: 3, items: [[day(EARLY, 5, 2), "舊活動", 1.5], [day(EARLY, 5, 1), "舊活動", 1.5]] }]) });

// ---------------------------------------------------------------- 1. this year only, earlier years 整理中
let r = await J(get(V1, "/api/shifts/records"));
check("服務紀錄: this year only (" + CUR + ": 1 time, 4 hours)", r.status === 200 && r.body.year === String(CUR) && r.body.presentCount === 1 && r.body.totalHours === 4 &&
  r.body.items.length === 1 && r.body.items[0].shiftId === SE1, r.body);
check("服務紀錄: earlier years still online come as pending, newest first, present shifts only", r.body.pending?.length === 2 &&
  r.body.pending[0].year === String(LAST) && r.body.pending[0].presentCount === 3 && r.body.pending[0].totalHours === 6 && r.body.pending[0].items.length === 3 &&
  r.body.pending[1].year === String(OLD) && r.body.pending[1].presentCount === 1 && r.body.pending[1].totalHours === 2, r.body.pending);
r = await J(get(V1, "/api/shifts/history"));
check("歷年服務紀錄 (archived): the earlier year already there, one document read", r.status === 200 && r.body.years.length === 1 && r.body.years[0].year === String(EARLY) && reads <= 6, { body: r.body, reads });
let roster = await J(get(ADM, "/api/admin/volunteer-roster"));
const rowOf = (x: any, who: string) => x.body.items.find((i: any) => i.id === who);
check("志工名冊: 出席／時數 of this year only, with the year", roster.body.year === String(CUR) && rowOf(roster, V1).presentCount === 1 && rowOf(roster, V1).serviceHours === 4 &&
  rowOf(roster, V2).presentCount === 0, { year: roster.body.year, v1: rowOf(roster, V1), v2: rowOf(roster, V2) });
r = await J(get(ADM, `/api/admin/volunteers/${V1}/history`));
check("志工名冊 → 排班 → 歷年服務紀錄: the volunteer's records (with pending years) and archived years", r.status === 200 && r.body.records.year === String(CUR) &&
  r.body.records.pending.length === 2 && r.body.years.length === 1, r.body);
check("歷年 of someone else: admins only; a wrong LINE ID is not found", (await get(V2, `/api/admin/volunteers/${V1}/history`)).status === 403 &&
  (await get(ADM, "/api/admin/volunteers/bad id/history")).status === 404);
let rows = yearRows(r.body.records.pending, r.body.years);
check("the fold: 整理中 years first by year, then archived years, newest first; 歷年合計 includes this year",
  JSON.stringify(rows.map((x) => x.label)) === JSON.stringify([LAST + "年（整理中）", OLD + "年（整理中）", EARLY + "年"]) &&
  rows[0].items[0].date === LAST + "/12/31" && rows[2].items[0].date === EARLY + "/05/02" &&
  JSON.stringify(grandTotal(rows, { year: String(CUR), totals: { dutyCount: 1, dutyHours: 4, trainingCount: 0, trainingHours: 0, eventCount: 0 } })) ===
    JSON.stringify({ dutyCount: 1 + 3 + 1 + 2, dutyHours: 4 + 6 + 2 + 3, trainingCount: 0, trainingHours: 0, eventCount: 0 }), rows);

// ---------------------------------------------------------------- 2. who may use it
r = await J(get(ADM, "/api/admin/archive"));
check("admins: archived years only (no tool)", r.status === 200 && Array.isArray(r.body.years) && r.body.years.length === 0 && !("candidates" in r.body) && !("job" in r.body), r.body);
r = await J(get(SUPER, "/api/admin/archive"));
check("super admin: the years before this one that still have shifts, oldest first; no job", r.status === 200 && r.body.currentYear === String(CUR) &&
  JSON.stringify(r.body.candidates) === JSON.stringify([String(OLD), String(LAST)]) && r.body.job === null, r.body);
check("volunteers and visitors cannot", (await get(V1, "/api/admin/archive")).status === 403 && (await call("GET", "/api/admin/archive")).status === 401 &&
  (await get(V1, "/api/admin/archive/years/" + LAST)).status === 403);
check("starting: super admin only, same site only", (await J(post(ADM, "/api/admin/archive/start", { year: String(LAST) }))).body.error === "FORBIDDEN" &&
  (await post(SUPER, "/api/admin/archive/start", { year: String(LAST) }, "https://evil.test")).status === 403);
check("starting: this year, a later year or not a year is refused", (await J(post(SUPER, "/api/admin/archive/start", { year: String(CUR) }))).body.error === "ARCHIVE_YEAR_INVALID" &&
  (await J(post(SUPER, "/api/admin/archive/start", { year: String(CUR + 1) }))).body.error === "ARCHIVE_YEAR_INVALID" &&
  (await J(post(SUPER, "/api/admin/archive/start", { year: "1999" }))).body.error === "ARCHIVE_YEAR_INVALID" &&
  (await J(post(SUPER, "/api/admin/archive/start", { year: 2025 }))).body.error === "ARCHIVE_YEAR_INVALID");

/** the page: start, then steps until the answer says done */
async function build(year: number, who = SUPER) {
  const start = await J(post(who, "/api/admin/archive/start", { year: String(year) }));
  const steps: any[] = []; let maxSub = 0;
  if (start.status !== 200) return { start, steps, last: start, maxSub };
  let last: any = start;
  for (let i = 0; i < 100; i++) {
    last = await J(post(who, "/api/admin/archive/step", { job: start.body.job }));
    maxSub = Math.max(maxSub, sub); steps.push(last);
    if (last.status !== 200 || last.body.done) break;
  }
  return { start, steps, last, maxSub };
}
const archiveFolder = () => [...files.entries()].find(([, f]) => f.name === "年度封存" && f.parents.includes("main"));
const kvParts = () => [...kv.keys()].filter((k) => k.startsWith("archive:v1:"));

// ---------------------------------------------------------------- 3. things to fix first
let b = await build(LAST);
const problems: string[] = b.last.body.problems ?? [];
check("stops with a list of what to fix: a task not closed, a task with shifts in another year, attendance not marked", b.last.status === 200 && b.last.body.done === true &&
  b.last.body.phase === "blocked" && b.last.body.problemCount === 3 &&
  problems.some((p) => p.includes("巡守") && p.includes("關閉封存")) &&
  problems.some((p) => p.includes("環境教育") && p.includes(String(OLD))) &&
  problems.some((p) => p.includes(LAST + "-12-31 23:00") && p.includes("1 位") && p.includes("出席")), problems);
check("…a cancelled shift's sign-up without attendance is not a problem; photos and audit entries are not read then", !problems.some((p) => p.includes("04-01")) &&
  b.last.body.counts.photos === 0 && b.last.body.counts.auditLogs === 0, b.last.body.counts);
check("…nothing written to Drive, nothing changed", !archiveFolder() && store.has("shifts/" + SA1) && store.has("registrations/" + SA1 + "__" + V1) && !store.has(YEARS_PATH(LAST)) && audits("annual_archive_build") === 0);
r = await J(get(SUPER, "/api/admin/archive"));
check("the status shows the list (the page can show it after a reload)", r.body.job?.phase === "blocked" && r.body.job.problems.length === 3 && r.body.job.second === false, r.body.job);

// fixing: close 巡守, move the other year's shift to its own task, mark the attendance
set("tasks/" + TB, { title: "巡守", status: "closed", kind: "fixed", location: "" });
set("tasks/" + TC2, { title: "環境教育（前年）", status: "closed", kind: "fixed", location: "教室" });
set("shifts/" + SC2, { ...fromFields(store.get("shifts/" + SC2)!.fields), taskId: TC2, startAt: at(OLD, 11, 20), endAt: new Date(at(OLD, 11, 20).getTime() + 2 * HOUR) });
set("registrations/" + SA2 + "__" + V2, { ...fromFields(store.get("registrations/" + SA2 + "__" + V2)!.fields), attendance: "present", serviceHours: 2, registeredAt: new Date(NOW - 400 * 86400e3) });

// ---------------------------------------------------------------- 4. the files
b = await build(LAST);
const ready = b.last.body;
const PRESENT = 6 + 320, HOURS = 3 + 1.5 + 2 + 2 + 2 + 1 + 320;
check("ready: the year's counts (tasks, shifts, sign-ups, times present, hours, people, photos, photo dates, audit entries)", b.last.status === 200 && ready.done === true && ready.phase === "ready" &&
  JSON.stringify(ready.counts) === JSON.stringify({ tasks: 4, shifts: 325, registrations: 329, present: PRESENT, hours: HOURS, trainingHours: 0, events: 0, people: 3, photos: 599, photoDays: 3, auditLogs: 1101 }), ready);
check("in steps: every step within the free plan's limits (≤ 25 outside calls), several steps", b.maxSub <= 25 && b.steps.length >= 8, { maxSub: b.maxSub, steps: b.steps.length });
const folder = archiveFolder();
check("the Drive folder 年度封存 is made in the main folder and remembered", !!folder && integ().archiveFolderId === folder![0], integ());
const jsonFile = [...files.values()].find((f) => f.appProperties?.vfsArchive === String(LAST));
const data = jsonFile ? JSON.parse(jsonFile.content!) : null;
check("JSON file in 年度封存: every document of the year in Firestore's own format", !!jsonFile && jsonFile.parents[0] === folder![0] && jsonFile.name.startsWith(LAST + "年度封存資料-") &&
  data.format === "volunteer-flow-sync-annual-archive" && data.year === String(LAST) &&
  JSON.stringify(Object.keys(data.collections)) === JSON.stringify(["shifts", "tasks", "registrations", "photoUploads", "photoDays", "auditLogs"]) &&
  data.collections.shifts.length === 325 && data.collections.tasks.length === 4 && data.collections.registrations.length === 329 &&
  data.collections.photoUploads.length === 601 && data.collections.photoDays.length === 3 && data.collections.auditLogs.length === 1101 &&
  data.collections.shifts.find((d: any) => d.id === SA2)?.fields.startAt.timestampValue === at(LAST, 12, 31, 23).toISOString() &&
  !data.collections.shifts.some((d: any) => d.id === SE1 || d.id === SC2) && !data.collections.auditLogs.some((d: any) => d.id === "ALNEW") &&
  data.collections.auditLogs.some((d: any) => d.id === "ALEND") && data.collections.photoUploads.some((d: any) => d.id === "PLATE") && data.counts.present === PRESENT,
  data ? { keys: Object.keys(data.collections), n: Object.fromEntries(Object.entries(data.collections).map(([k, v]: any) => [k, v.length])) } : jsonFile);
const book = [...files.entries()].find(([, f]) => f.name === LAST + "年度服務紀錄");
const tabs = book ? books.get(book[0])! : [];
const tab = (t: string) => tabs.find((s) => s.title === t)?.values ?? [];
check("spreadsheet 「" + LAST + "年度服務紀錄」 in 年度封存 with six tabs", !!book && book[1].parents[0] === folder![0] &&
  JSON.stringify(tabs.map((s) => s.title)) === JSON.stringify(["說明", "任務", "班次", "服務紀錄", "志工時數", "照片日期"]), tabs.map((s) => s.title));
const taskRow = tab("任務").find((x) => x[0] === "淨灘");
check("任務: dates, shifts (a cancelled shift left out), people, times, hours", tab("任務").length === 5 && JSON.stringify(taskRow) === JSON.stringify(["淨灘", "固定班次", "福隆海灘", day(LAST, 3, 15), day(LAST, 12, 31), 2, 3, 4, 8.5]), tab("任務"));
check("班次, 服務紀錄 and 照片日期: one row each (with the folder links)", tab("班次").length === 326 && tab("服務紀錄").length === PRESENT + 1 && tab("照片日期").length === 4 &&
  tab("照片日期")[1][2] === "https://drive.google.com/drive/folders/pf1" && tab("服務紀錄")[1][0] === day(LAST, 3, 15), { shifts: tab("班次").length, records: tab("服務紀錄").length, photos: tab("照片日期") });
const people = tab("志工時數");
check("志工時數: names never read as a formula; someone no longer a volunteer by the name saved at sign-up", people.length === 4 &&
  people.some((x) => x[0] === "'=SUM(1,2)" && x[1] === 3 && x[2] === 6) && people.some((x) => x[0] === "前志工本名" && x[1] === 1 && x[2] === 1.5) &&
  people.some((x) => x[0] === "王小華" && x[1] === 322 && x[2] === 324), people);
check("recorded once in the audit log; nothing deleted or written online yet", audits("annual_archive_build") === 1 && store.has("shifts/" + SA1) && store.has("registrations/" + sd(0) + "__" + V2) &&
  store.has("auditLogs/AL0000") && !store.has(YEARS_PATH(LAST)) && JSON.parse(fromFields(store.get("serviceHistory/" + V1)!.fields).years as string).length === 1);

// ---------------------------------------------------------------- 5. confirming
const job = b.start.body.job;
check("confirming: super admin only, the right job, the one who made the files", (await J(post(ADM, "/api/admin/archive/confirm", { job }))).body.error === "FORBIDDEN" &&
  (await J(post(SUPER, "/api/admin/archive/confirm", { job: "x" }))).body.error === "ARCHIVE_JOB_INVALID" &&
  (await J(post(SUPER2, "/api/admin/archive/confirm", { job }))).body.error === "ARCHIVE_JOB_INVALID");
r = await J(post(SUPER, "/api/admin/archive/confirm", { job }));
const yearDoc = () => fromFields(store.get(YEARS_PATH(LAST))?.fields);
check("confirmed: the year's summary is written first (admins can read it from now on)", r.status === 200 && r.body.phase === "history" && r.body.second === true &&
  yearDoc().status === "archiving" && typeof yearDoc().summary === "string" && yearDoc().present === PRESENT && yearDoc().sheetUrl === "https://docs.google.com/spreadsheets/d/" + book![0] + "/edit" &&
  audits("annual_archive_confirm") === 1, { body: r.body, doc: yearDoc() });
check("a second half cannot be cancelled, and no other year can start until it is done", (await J(post(SUPER, "/api/admin/archive/cancel", { job }))).body.error === "ARCHIVE_IN_PROGRESS" &&
  (await J(post(SUPER, "/api/admin/archive/start", { year: String(OLD) }))).body.error === "ARCHIVE_IN_PROGRESS" &&
  (await J(post(SUPER, "/api/admin/archive/confirm", { job }))).body.error === "ARCHIVE_NOT_READY");

// ---------------------------------------------------------------- 6. history, then deleting (the quota runs out half-way)
maxCommit = 0;
const second: any[] = []; let secondSub = 0;
for (let i = 0; i < 4; i++) { const s = await J(post(SUPER, "/api/admin/archive/step", { job })); second.push(s); secondSub = Math.max(secondSub, sub); }
check("history first: every volunteer's year written before anything is deleted", second.every((s) => s.status === 200) && second[0].body.phase === "delete" &&
  JSON.parse(fromFields(store.get("serviceHistory/" + V2)!.fields).years as string)[0].count === 322, second.map((s) => s.body.phase + "/" + s.body.deleteLabel));
quota = true;
r = await J(post(SUPER, "/api/admin/archive/step", { job }));
quota = false;
check("the daily quota runs out: the step says so (503 DB_QUOTA_EXCEEDED), the job is kept", r.status === 503 && r.body.error === "DB_QUOTA_EXCEEDED" && store.has("batchJobs/annualArchive"), r);
r = await J(get(SUPER2, "/api/admin/archive"));
check("the next day another super admin sees the unfinished second half", r.body.job?.second === true && r.body.job.phase === "delete" && r.body.job.year === String(LAST), r.body.job);
let fin: any = null;
for (let i = 0; i < 60; i++) {
  const s = await J(post(SUPER2, "/api/admin/archive/step", { job }));
  secondSub = Math.max(secondSub, sub); second.push(s);
  if (s.status !== 200 || s.body.finished) { fin = s; break; }
}
check("…and continues it to the end (≤ 450 deletions per commit, ≤ 25 outside calls per step)", fin?.status === 200 && fin.body.finished === true && maxCommit <= 450 && secondSub <= 25,
  { fin, maxCommit, secondSub });
const left = (coll: string) => [...store.keys()].filter((k) => k.startsWith(coll + "/"));
check("deleted: the year's sign-ups, shifts and tasks", !left("registrations").some((k) => /SA|SB|SC1|SD/.test(k)) && !left("shifts").some((k) => /SA|SB|SC1|SD/.test(k)) &&
  JSON.stringify(left("tasks").sort()) === JSON.stringify(["tasks/" + TC2, "tasks/" + TE].sort()) &&
  JSON.stringify(left("registrations").sort()) === JSON.stringify(["registrations/" + SC2 + "__" + V1, "registrations/" + SE1 + "__" + V1].sort()), { regs: left("registrations"), tasks: left("tasks") });
check("deleted: the year's photo upload records and date summaries (other years kept); photo files never touched", left("photoUploads").length === 5 &&
  JSON.stringify(left("photoDays").sort()) === JSON.stringify(["photoDays/" + day(CUR, 1, 1), "photoDays/" + day(OLD, 11, 20)].sort()) &&
  JSON.stringify(left("photoUserDays")) === JSON.stringify(["photoUserDays/" + V1 + "_" + day(CUR, 1, 1)]) && driveDeletes === 0 && !store.has("photoStats/summary"),
  { uploads: left("photoUploads").length, days: left("photoDays"), userDays: left("photoUserDays"), driveDeletes });
check("deleted: the year's audit entries only", !store.has("auditLogs/AL0000") && !store.has("auditLogs/AL1099") && !store.has("auditLogs/ALEND") &&
  store.has("auditLogs/ALNEW") && store.has("auditLogs/ALOLD1") && audits("annual_archive_done") === 1 && audits("annual_archive_confirm") === 1);
check("the year is marked done, the job ends, the files stay in Drive", yearDoc().status === "done" && !!yearDoc().doneAt && !store.has("batchJobs/annualArchive") &&
  files.has([...files.entries()].find(([, f]) => f.appProperties?.vfsArchive === String(LAST))![0]) && files.has(book![0]));
const hist = (who: string) => JSON.parse(fromFields(store.get("serviceHistory/" + who)?.fields).years as string);
const h1 = hist(V1);
check("歷年服務紀錄 of a volunteer: the year added (newest shift first), the earlier year kept, newest year first",
  JSON.stringify(h1.map((y: any) => y.year)) === JSON.stringify([String(LAST), String(EARLY)]) && h1[0].count === 3 && h1[0].hours === 6 &&
  JSON.stringify(h1[0].items) === JSON.stringify([[day(LAST, 12, 31), "淨灘", 2], [day(LAST, 6, 1), "環境教育", 1], [day(LAST, 3, 15), "淨灘", 3]]), h1);
check("…also for someone no longer a volunteer, and for 322 shifts", hist(V3)[0].count === 1 && hist(V3)[0].hours === 1.5 && hist(V2)[0].count === 322 && hist(V2)[0].hours === 324 &&
  hist(V2)[0].items.length === 322);
const entry = { year: String(LAST), count: 1, hours: 2, items: [[day(LAST, 1, 2), "x", 2]] as Array<[string, string, number]> };
const once = mergeHistory(JSON.stringify([{ year: String(EARLY), count: 1, hours: 1, items: [] }]), entry);
check("adding a year twice gives the same history (a step run again changes nothing)", mergeHistory(once, entry) === once && JSON.parse(once).length === 2 &&
  mergeHistory("not json", entry) === JSON.stringify([entry]) && mergeHistory(undefined, entry) === JSON.stringify([entry]));

// ---------------------------------------------------------------- 7. after the archive
r = await J(get(V1, "/api/shifts/records"));
check("我的班表: this year unchanged; the archived year no longer online (the year before still 整理中)", r.body.year === String(CUR) && r.body.presentCount === 1 &&
  r.body.pending.length === 1 && r.body.pending[0].year === String(OLD), r.body);
const archived = (await J(get(V1, "/api/shifts/history"))).body.years;
rows = yearRows(r.body.pending, archived);
check("歷年服務紀錄: " + LAST + " now from the archive, between the years", JSON.stringify(rows.map((x) => x.label)) === JSON.stringify([LAST + "年", OLD + "年（整理中）", EARLY + "年"]) &&
  rows[0].items.length === 3 && rows[0].items[0].date === LAST + "/12/31" && grandTotal(rows, { year: String(CUR), totals: { dutyCount: 1, dutyHours: 4, trainingCount: 0, trainingHours: 0, eventCount: 0 } }).dutyHours === 15, rows);
roster = await J(get(ADM, "/api/admin/volunteer-roster"));
check("志工名冊: still this year's totals", rowOf(roster, V1).presentCount === 1 && rowOf(roster, V1).serviceHours === 4);
r = await J(get(ADM, "/api/admin/archive"));
const listed = r.body.years?.[0];
check("資料報表 (admins): the archived year with its counts and file links", r.body.years.length === 1 && listed.year === String(LAST) && listed.status === "done" &&
  listed.present === PRESENT && listed.hours === HOURS && listed.people === 3 && listed.photos === 599 && listed.sheetUrl === "https://docs.google.com/spreadsheets/d/" + book![0] + "/edit" &&
  typeof listed.jsonUrl === "string" && listed.jsonUrl.length > 10, listed);
r = await J(get(ADM, "/api/admin/archive/years/" + LAST));
const sum = r.body.summary;
const beach = sum?.tasks.find((t: any) => t.title === "淨灘");
check("年度摘要: one document read (no query), tasks with dates, place, shifts, attendees and hours, photo folders", r.status === 200 && runQueries === 0 && sum.year === String(LAST) &&
  sum.tasks.length === 4 && beach.location === "福隆海灘" && beach.first === day(LAST, 3, 15) && beach.last === day(LAST, 12, 31) && beach.shifts === 2 && beach.people === 3 && beach.hours === 8.5 &&
  JSON.stringify(beach.attendees.map((a: any) => a[0]).sort()) === JSON.stringify(["=SUM(1,2)", "前志工本名", "王小華"].sort()) &&
  JSON.stringify(sum.photoDays[0]) === JSON.stringify([day(LAST, 8, 1), 300, "https://drive.google.com/drive/folders/pf1"]) && sum.counts.present === PRESENT, { status: r.status, runQueries, sum: JSON.stringify(sum).slice(0, 600) });
check("年度摘要: a year not archived is not found", (await get(ADM, "/api/admin/archive/years/1999")).status === 404 && (await get(ADM, "/api/admin/archive/years/abcd")).status === 404);
r = await J(get(SUPER, "/api/admin/archive"));
check("super admin: " + LAST + " no longer offered; starting it again is refused", JSON.stringify(r.body.candidates) === JSON.stringify([String(OLD)]) && r.body.job === null &&
  (await J(post(SUPER, "/api/admin/archive/start", { year: String(LAST) }))).body.error === "ARCHIVE_ALREADY_DONE", r.body);
const t = taskSummaries({ shifts: { S: ["T", at(LAST, 2, 1).toISOString(), "", "open", "", 1, 5, 1] }, tasks: {}, people: {} } as any);
check("a shift whose task was deleted is still listed", t.length === 1 && t[0].title === "（已刪除的任務）" && t[0].people === 0);

// ---------------------------------------------------------------- 8. a first half: running out of time, cancelling, a part not there yet
const jobState = () => JSON.parse(fromFields(store.get("batchJobs/annualArchive")!.fields).state as string);
const setJobState = (change: (s: any) => void) => { const s = jobState(); change(s); store.set("batchJobs/annualArchive", { ...store.get("batchJobs/annualArchive")!, fields: FT({ state: JSON.stringify(s), updatedAt: new Date() }), ut: nextUT() }); };
let s1 = await J(post(SUPER, "/api/admin/archive/start", { year: String(OLD) }));
await J(post(SUPER, "/api/admin/archive/step", { job: s1.body.job }));
check("a first half is the starter's own (another super admin cannot run its steps)", (await J(post(SUPER2, "/api/admin/archive/step", { job: s1.body.job }))).body.error === "ARCHIVE_JOB_INVALID");
setJobState((s) => { s.startedAt = new Date(NOW - 7 * HOUR).toISOString(); });
r = await J(post(SUPER, "/api/admin/archive/step", { job: s1.body.job }));
check("a first half not finished in 6 hours has to start again", r.status === 409 && r.body.error === "ARCHIVE_EXPIRED" && (await J(get(SUPER, "/api/admin/archive"))).body.job.expired === true, r);
b = await build(OLD);
check("starting again replaces it; " + OLD + " (one task, one shift) is ready", b.last.body.phase === "ready" && b.last.body.counts.shifts === 1 && b.last.body.counts.present === 1 &&
  b.last.body.counts.photos === 2 && b.last.body.counts.auditLogs === 2, b.last.body);
setJobState((s) => { s.builtAt = new Date(NOW - 25 * HOUR).toISOString(); });
r = await J(post(SUPER, "/api/admin/archive/confirm", { job: b.start.body.job }));
check("files not confirmed within a day: made again first (the data may have changed)", r.status === 409 && r.body.error === "ARCHIVE_EXPIRED", r);
r = await J(post(SUPER, "/api/admin/archive/cancel", { job: b.start.body.job }));
check("cancelling a first half: the job ends, recorded, nothing deleted", r.status === 200 && !store.has("batchJobs/annualArchive") && audits("annual_archive_cancel") === 1 &&
  store.has("shifts/" + SC2) && store.has("tasks/" + TC2), r);
s1 = await J(post(SUPER, "/api/admin/archive/start", { year: String(OLD) }));
let st: any;
for (let i = 0; i < 20; i++) { st = await J(post(SUPER, "/api/admin/archive/step", { job: s1.body.job })); if (st.body.phase === "json") break; }
const partKey = jobState().pieces[0];
const kept = kv.get(partKey)!;
kv.delete(partKey);
r = await J(post(SUPER, "/api/admin/archive/step", { job: s1.body.job }));
check("a part written moments ago and not visible yet: 503, asked again", r.status === 503 && r.body.error === "ARCHIVE_TEMP_MISSING" && jobState().phase === "json", r);
kv.set(partKey, kept);
r = await J(post(SUPER, "/api/admin/archive/step", { job: s1.body.job }));
check("…then the file is saved", r.status === 200 && r.body.phase === "sheet" && kvParts().length >= 1, r.body);
await J(post(SUPER, "/api/admin/archive/cancel", { job: s1.body.job }));
store.set("systemIntegrations/googleDrive", { ...store.get("systemIntegrations/googleDrive")!, fields: FT({ ...integ(), status: "disconnected" }) });
check("Drive not connected: cannot start", (await J(post(SUPER, "/api/admin/archive/start", { year: String(OLD) }))).body.error === "DRIVE_NOT_CONNECTED");
store.set("systemIntegrations/googleDrive", { ...store.get("systemIntegrations/googleDrive")!, fields: FT({ ...integ(), status: "connected" }) });
const kvKept = env.VFS_CACHE; env.VFS_CACHE = undefined;
check("no Workers KV: cannot start", (await J(post(SUPER, "/api/admin/archive/start", { year: String(OLD) }))).body.error === "ARCHIVE_STORAGE_UNAVAILABLE");
env.VFS_CACHE = kvKept;

// a year whose second half started but whose job was deleted by hand: not read again (its data is partly gone)
set("archiveYears/" + OLD, { year: String(OLD), status: "archiving", summary: "{}" });
check("a year interrupted in its second half without its job cannot be made again (the volunteers' year would be incomplete)",
  (await J(post(SUPER, "/api/admin/archive/start", { year: String(OLD) }))).body.error === "ARCHIVE_STATE_MISSING");
store.delete("archiveYears/" + OLD);

// ---------------------------------------------------------------- 9. backup and names
const ids = BACKUP_COLLECTIONS.map((c) => c.id);
check("backups include 歷年服務紀錄 and 年度封存摘要 (before 操作紀錄)", ids.includes("serviceHistory") && ids.includes("archiveYears") && ids[ids.length - 1] === "auditLogs" &&
  BACKUP_COLLECTIONS.length === 16);
check("audit actions have Chinese names", ACTION_LABELS.annual_archive_build === "產生年度封存檔" && ACTION_LABELS.annual_archive_confirm === "確認年度封存" &&
  ACTION_LABELS.annual_archive_done === "年度封存完成" && ACTION_LABELS.annual_archive_cancel === "取消年度封存");
let logStart = await J(post(SUPER, "/api/admin/backup/sheet/start"));
let logLast: any = logStart;
for (let i = 0; i < 100 && logStart.status === 200; i++) { logLast = await J(post(SUPER, "/api/admin/backup/sheet/step", { job: logStart.body.job })); if (logLast.status !== 200 || logLast.body.done) break; }
const logBook = [...files.entries()].find(([, f]) => f.name.includes("系統紀錄") && f.mimeType === "application/vnd.google-apps.spreadsheet");
const logTabs = logBook ? books.get(logBook[0])!.map((s) => s.title) : [];
check("the system log spreadsheet leaves them out (their long texts do not fit a cell); 操作紀錄 names the year", logLast.status === 200 && logTabs.length > 3 &&
  !logTabs.includes("歷年服務紀錄") && !logTabs.includes("年度封存摘要") &&
  JSON.stringify(books.get(logBook![0])!.find((s) => s.title === "操作紀錄")!.values).includes(LAST + " 年度封存"), { status: logLast.status, logTabs });

// ---------------------------------------------------------------- 10. the page
const read = (p: string) => readFileSync(join(root, p), "utf8");
const page = read("src/ArchivePanel.tsx"), shifts = read("src/VolunteerShifts.tsx"), schedule = read("src/VolunteerSchedule.tsx"), reports = read("src/Reports.tsx");
check("我的班表: 「YYYY年服務紀錄」 and the 歷年服務紀錄 fold; 排班 has the same fold", shifts.includes("<p className=\"simple-record-line\">{yearLine(totals)}</p>") /* R53: one line 今年：… (R52) */ && shifts.includes("<ServiceHistory") &&
  schedule.includes("<ServiceHistory") && read("src/ServiceHistory.tsx").includes("歷年服務紀錄"));
check("資料報表: 年度封存 (steps, confirm, the list of what to fix, files, continue) and the archived years for admins", reports.includes("<ArchivePanel") &&
  page.includes("/api/admin/archive/confirm") && page.includes("runSteps") && page.includes("problems") && page.includes("/api/admin/archive/years/"));
void runSteps;

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
