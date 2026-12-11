// R47 (2026-12-11, D-089): 志工月／年執勤紀錄表 exported to Drive (資料報表 → 匯出到雲端硬碟).
// - the table: only duty (固定班次、彈性時段) present sign-ups; one row per day (per day and task with 任務名稱), two shifts the
//   same day "3/2" = 2 times; 服務人次, 交通誤餐費 100 per time; per volunteer 時數總計, 服務次數, 帳戶轉匯總額; columns by
//   志工編號 (V2 before V10), only those who served or every active volunteer; the year table by month
// - the periods: this year up to the current month, last year until archived (and only if it has shifts)
// - the steps (60 shifts per step), one spreadsheet per table in 報表 (the same file again), the layout requests
// - the page: 匯出到雲端硬碟 with 匯出資料報表 and the two new buttons; docs
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearDriveTokenMemory, encrypt } from "../worker/drive";
import { fromFields } from "../worker/firestore";
import { ACTION_LABELS } from "../worker/backup";
import { DUTY_JOB, FEE_PER_TIME, FONT, TAB_TITLE, VERTICAL_NAMES_FROM, buildDutyTable, dutySheetRequests, dutyTitle, dutyYears, fileKey } from "../worker/dutyRecord";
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
// R37: Workers KV (backup parts are kept there as bytes between steps)
// R37: Workers KV (backup parts are kept there as bytes between steps)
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
const batchLog: Array<{ book: string; requests: any[] }> = [];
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
    if (method === "DELETE") { if (!f) return res(404, {}); files.delete(id); return res(204, null); }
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
      // R47: all-or-nothing like Google; a missing sheet is a bad request
      const copy: Sheet[] = book.map(s => ({ ...s }));
      for (const r of body.requests) {
        if (r.addSheet) {
          if (copy.some(s => s.sheetId === r.addSheet.properties.sheetId || s.title === r.addSheet.properties.title)) return res(400, { error: "duplicate sheet" });
          copy.splice(r.addSheet.properties.index ?? copy.length, 0, { sheetId: r.addSheet.properties.sheetId, title: r.addSheet.properties.title, values: [], frozen: 0 });
        }
        if (r.deleteSheet) { const i = copy.findIndex(s => s.sheetId === r.deleteSheet.sheetId); if (i < 0 || copy.length === 1) return res(400, { error: "delete" }); copy.splice(i, 1); }
        if (r.updateSheetProperties) {
          const s = copy.find(x => x.sheetId === r.updateSheetProperties.properties.sheetId); if (!s) return res(400, { error: "no sheet" });
          if (r.updateSheetProperties.properties.title) { if (copy.some(x => x !== s && x.title === r.updateSheetProperties.properties.title)) return res(400, { error: "title" }); s.title = r.updateSheetProperties.properties.title; }
          if (r.updateSheetProperties.properties.gridProperties?.frozenRowCount !== undefined) s.frozen = r.updateSheetProperties.properties.gridProperties.frozenRowCount;
        }
        if (r.updateCells) { const s = copy.find(x => x.sheetId === r.updateCells.start.sheetId); if (!s) return res(400, { error: "no sheet" });
          s.values = r.updateCells.rows.map((row: any) => row.values.map((c: any) => c.userEnteredValue.numberValue ?? c.userEnteredValue.stringValue)); }
      }
      book.splice(0, book.length, ...copy);
      batchLog.push({ book: decodeURIComponent(rest.split(/[/:?]/)[0]), requests: body.requests });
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
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; }));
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
    runQueries++; docsRead += docs.length; queryLog.push({ coll, q });
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    // a job is read, then the answer takes a moment: two steps at once both get the same version
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); if (rest.startsWith("batchJobs/")) await new Promise(r => setTimeout(r, 5)); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 1500))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; runQueries = 0; docsRead = 0; queryLog.length = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const FV = (v: any): any => v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v };
const FT = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, FV(v)]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: FT(o), v: 1, ut: nextUT() });
const SUPER = "U" + "s".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [V1, "一號"], [V2, "小華"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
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
const statusDoc = () => fromFields(store.get("system/backupStatus")?.fields);
const backupsOf = (kind: string) => [...files.values()].filter(f => f.appProperties?.vfsBackup === kind && !f.trashed);

// ================================================================ R47
files.set("main", { name: "志工服務平台", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false, createdTime: nextCreated(), size: 0 });
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), connectedEmail: "owner@example.org", folderId: "main", folderName: "志工服務平台" });
void clearDriveTokenMemory; void integ; void statusDoc; void backupsOf; void valueInputs; void queryLog;

const TW = 8 * 3600_000;
const nowTw = new Date(Date.now() + TW);
const Y = nowTw.getUTCFullYear(), M = nowTw.getUTCMonth() + 1;
const MM = String(M).padStart(2, "0");
/** a Taiwan time as a Date */
const tw = (y: number, m: number, d: number, h: number, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min) - TW);
const A = "U" + "a1".repeat(16), B = "U" + "b2".repeat(16), C = "U" + "c3".repeat(16), D = "U" + "d4".repeat(16), E = "U" + "e5".repeat(16), F = "U" + "f6".repeat(16), G = "U" + "07".repeat(16);
set("volunteers/" + A, { status: "active", realName: "王小明", volunteerCode: "V2" });
set("volunteers/" + B, { status: "active", realName: "陳大華", volunteerCode: "V10" });
set("volunteers/" + C, { status: "active", realName: "李美玲", volunteerCode: "V1" });
set("volunteers/" + D, { status: "active", realName: "林志工" });
set("volunteers/" + E, { status: "suspended", realName: "張停權", volunteerCode: "V3" });
set("volunteers/" + F, { status: "suspended", realName: "沒來過", volunteerCode: "V4" });
// the volunteers made at login above (super admin 洪管理 S001, =SUM(1,2) V001, 王小華) are active and never serve here
set("tasks/T1", { title: "生態巡禮", kind: "fixed", status: "published" });
set("tasks/T2", { title: "參訪助理", status: "published" });
set("tasks/T3", { title: "咖啡渣堆肥", kind: "flexible", status: "published" });
set("tasks/T4", { title: "環境課程", kind: "training", status: "published" });
set("tasks/T5", { title: "淨灘活動", kind: "event", status: "published" });
const shift = (id: string, task: string, at: Date, status = "open") => set("shifts/" + id, { taskId: task, startAt: at, status });
const reg = (shiftId: string, who: string, o: Record<string, any>) => set("registrations/" + shiftId + "__" + who, { shiftId, volunteerSub: who, status: "active", ...o });
shift("S1", "T1", tw(Y, M, 1, 9)); shift("S2", "T1", tw(Y, M, 1, 13, 30)); shift("S3", "T2", tw(Y, M, 1, 10));
shift("S4", "T3", tw(Y, M, 2, 9)); shift("S5", "T4", tw(Y, M, 2, 14)); shift("S6", "T5", tw(Y, M, 3, 9));
shift("S7", "T1", tw(Y, M, 3, 7), "cancelled"); shift("S8", "T1", tw(Y, M, 3, 8));
reg("S1", A, { attendance: "present", serviceHours: 3 }); reg("S1", B, { attendance: "present", serviceHours: 3 });
reg("S2", A, { attendance: "present", serviceHours: 2 }); reg("S2", B, { attendance: "absent" });
reg("S3", D, { attendance: "present", serviceHours: 2 }); reg("S3", A, { status: "waitlisted" });
reg("S4", E, { attendance: "present", serviceHours: 4 });
reg("S5", A, { attendance: "present", serviceHours: 2 });
reg("S6", B, { attendance: "present" });
reg("S7", A, { attendance: "present", serviceHours: 3 });
reg("S8", G, { attendance: "present", serviceHours: 3, realName: "老志工" }); reg("S8", B, {});
// last month (this year) when there is one
if (M > 1) { shift("S9", "T2", tw(Y, M - 1, 20, 9)); reg("S9", B, { attendance: "present", serviceHours: 3 }); }
// next month and last year are never read for this year's tables
if (M < 12) { shift("SN", "T1", tw(Y, M + 1, 1, 9)); reg("SN", A, { attendance: "present", serviceHours: 8 }); }
shift("SL", "T1", tw(Y - 1, 12, 30, 9)); reg("SL", C, { attendance: "present", serviceHours: 5 });
// 65 more shifts of this month without sign-ups, so the reading takes more than one step
for (let i = 0; i < 65; i++) shift("F" + String(i).padStart(2, "0"), "T1", tw(Y, M, 4, 6, i));

async function exportDuty(s: string, body: Record<string, unknown>) {
  const start = await J(post(s, "/api/admin/reports/duty/start", body));
  const steps: any[] = []; let maxSub = sub;
  if (start.status !== 200) return { start, steps, last: start, maxSub };
  for (let i = 0; i < 100; i++) {
    const r = await J(post(s, "/api/admin/reports/duty/step", { job: start.body.job }));
    maxSub = Math.max(maxSub, sub); steps.push(r);
    if (r.status !== 200 || r.body.done) break;
  }
  return { start, steps, last: steps[steps.length - 1], maxSub };
}
const sheetOf = (id: string) => books.get(id)!.find(s => s.title === TAB_TITLE)!;
const lastRequests = () => batchLog[batchLog.length - 1].requests;
const fileId = (url: string) => url.split("/d/")[1].split("/")[0];

// ---------- periods and titles (pure) ----------
check("titles: 2026年9月份 / 2026年度; file keys m2026_09, y2026",
  dutyTitle("month", 2026, 9) === "2026年9月份志工執勤紀錄表" && dutyTitle("year", 2026, null) === "2026年度志工執勤紀錄表" &&
  fileKey("month", 2026, 9) === "m2026_09" && fileKey("year", 2026, null) === "y2026");
const sep = Date.UTC(2026, 8, 15, 4);
check("months: this year up to the current month only (no future month)", JSON.stringify(dutyYears(sep, false)) === JSON.stringify([{ year: 2026, months: [1, 2, 3, 4, 5, 6, 7, 8, 9] }]));
// 2027-01-03 09:00 Taiwan: January only this year, and all of last year (so December can still be exported)
const jan = Date.UTC(2027, 0, 3, 1);
check("January: last year's 12 months too while it is not archived", JSON.stringify(dutyYears(jan, true)) === JSON.stringify([{ year: 2027, months: [1] }, { year: 2026, months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }]));
// 2026-12-31 16:30 UTC is already 2027-01-01 in Taiwan
check("the year and month are Taiwan time", dutyYears(Date.UTC(2026, 11, 31, 16, 30), false)[0].year === 2027 && dutyYears(Date.UTC(2026, 11, 31, 15, 30), false)[0].months.length === 12);

// ---------- the table (pure) ----------
const people = [
  { sub: "a", name: "王小明", code: "V2", active: true }, { sub: "b", name: "陳大華", code: "V10", active: true },
  { sub: "c", name: "李美玲", code: "V1", active: true }, { sub: "x", name: "停權者", code: "V5", active: false },
];
const entries = [
  { date: "2026-09-01", minute: 810, taskId: "t1", taskTitle: "生態巡禮", sub: "a", name: "", hours: 2 },
  { date: "2026-09-01", minute: 540, taskId: "t1", taskTitle: "生態巡禮", sub: "a", name: "", hours: 3 },
  { date: "2026-09-01", minute: 540, taskId: "t1", taskTitle: "生態巡禮", sub: "b", name: "", hours: 3 },
  { date: "2026-09-01", minute: 600, taskId: "t2", taskTitle: "參訪助理", sub: "z", name: "老志工", hours: 2 },
  { date: "2026-09-12", minute: 540, taskId: "t1", taskTitle: "生態巡禮", sub: "b", name: "", hours: 3 },
];
const t1 = buildDutyTable({ kind: "month", year: 2026, month: 9, withTask: true, onlyServed: true, lastMonth: 9, volunteers: people, entries });
check("columns: only those who served, by 志工編號 (V2 before V10), then people without a number; a name kept from the sign-up",
  JSON.stringify(t1.people.map(p => p.name)) === JSON.stringify(["王小明", "陳大華", "老志工"]), t1.people);
check("rows by date, then start time (tasks of the same day in start order); dates as 09月01日",
  JSON.stringify(t1.rows.map(r => r.when + r.task)) === JSON.stringify(["09月01日生態巡禮", "09月01日參訪助理", "09月12日生態巡禮"]), t1.rows);
check("two shifts the same day: hours in start order joined with / (3/2), counted as 2 times; one shift a number",
  t1.rows[0].cells[0] === "3/2" && t1.rows[0].cells[1] === 3 && t1.rows[0].times === 3 && t1.rows[0].fee === 300, t1.rows[0]);
check("per volunteer: hours, times and 100 per time; 合計次數 and 合計金額",
  JSON.stringify(t1.totals.hours) === "[5,6,2]" && JSON.stringify(t1.totals.times) === "[2,2,1]" && JSON.stringify(t1.totals.fees) === "[200,200,100]" &&
  t1.totals.allTimes === 5 && t1.totals.allFee === 500 && FEE_PER_TIME === 100, t1.totals);
const t2 = buildDutyTable({ kind: "month", year: 2026, month: 9, withTask: false, onlyServed: false, lastMonth: 9, volunteers: people, entries });
check("without 任務名稱: one row per day (tasks of the day together), the day's two shifts still 3/2",
  t2.rows.length === 2 && t2.rows[0].task === "" && t2.rows[0].times === 4 && t2.rows[0].cells[t2.people.findIndex(p => p.sub === "a")] === "3/2", t2.rows);
check("not only those who served: every active volunteer (李美玲 V1 first), never a suspended one who did not serve",
  JSON.stringify(t2.people.map(p => p.name)) === JSON.stringify(["李美玲", "王小明", "陳大華", "老志工"]), t2.people);
const t3 = buildDutyTable({ kind: "year", year: 2026, month: null, withTask: false, onlyServed: true, lastMonth: 9, volunteers: people, entries });
check("year: one row per month 01月…09月 (also months without duty), the cell the month's hours",
  t3.rows.length === 9 && t3.rows[0].when === "01月" && t3.rows[8].when === "09月" && t3.rows[8].cells[0] === 5 && t3.rows[8].cells[1] === 6 && t3.rows[8].times === 5 && t3.rows[0].times === 0, t3.rows[8]);
const t4 = buildDutyTable({ kind: "year", year: 2026, month: null, withTask: true, onlyServed: true, lastMonth: 9, volunteers: people, entries });
check("year with 任務名稱: one row per month and task (only those with duty), tasks in order of their first shift",
  JSON.stringify(t4.rows.map(r => r.when + r.task + r.times)) === JSON.stringify(["09月生態巡禮4", "09月參訪助理1"]), t4.rows);
const empty = buildDutyTable({ kind: "month", year: 2026, month: 9, withTask: true, onlyServed: true, lastMonth: 9, volunteers: people, entries: [] });
check("a month without duty: no rows, no columns", empty.rows.length === 0 && empty.people.length === 0 && empty.totals.allTimes === 0);

// ---------- the layout (pure) ----------
const laid = dutySheetRequests(t1, 7001, "2026-12-11 10:00");
const cellsReq = laid.requests.find(r => r.updateCells).updateCells;
const grid = cellsReq.rows.map((row: any) => row.values.map((c: any) => c.userEnteredValue.numberValue ?? c.userEnteredValue.stringValue));
check("sheet: title, a line about the export, then the header (任務名稱, 日期, names, 服務人次, 交通誤餐費)",
  grid[0][0] === "2026年9月份志工執勤紀錄表" && String(grid[1][0]).includes("2026-12-11 10:00") && String(grid[1][0]).includes("3/3") &&
  JSON.stringify(grid[2]) === JSON.stringify(["任務名稱", "日期", "王小明", "陳大華", "老志工", "服務人次", "交通誤餐費"]), grid.slice(0, 3));
check("sheet: rows, then 時數總計 / 服務次數 / 帳戶轉匯總額 and 合計次數 / 合計金額",
  JSON.stringify(grid[3]) === JSON.stringify(["生態巡禮", "09月01日", "3/2", 3, "", 3, 300]) &&
  grid[6][0] === "時數總計" && grid[6][5] === "合計次數" && grid[6][6] === "合計金額" && grid[7][0] === "服務次數" && grid[7][5] === 5 && grid[7][6] === 500 &&
  grid[8][0] === "帳戶轉匯總額" && JSON.stringify(grid[8].slice(2, 5)) === "[200,200,100]" && laid.rowCount === 9 && laid.columnCount === 7, grid);
check("sheet: values are written as values — text never as a formula, 3/2 as text (not a date), numbers as numbers",
  cellsReq.rows[3].values[2].userEnteredValue.stringValue === "3/2" && cellsReq.rows[3].values[3].userEnteredValue.numberValue === 3 &&
  !JSON.stringify(laid.requests).includes("formulaValue"));
const reqText = JSON.stringify(laid.requests);
const props = laid.requests.find(r => r.updateSheetProperties).updateSheetProperties;
check("sheet: font 「" + FONT + "」 (a free 黑體), no gridlines, the first 3 rows frozen, columns not frozen (the title is merged)",
  reqText.includes('"fontFamily":"Noto Sans TC"') && props.properties.gridProperties.hideGridlines === true && props.properties.gridProperties.frozenRowCount === 3 &&
  props.properties.gridProperties.frozenColumnCount === undefined);
const merges = laid.requests.filter(r => r.mergeCells).map(r => r.mergeCells.range);
check("sheet: title and line merged across, the footer labels over 2 columns, 合計 values over 2 rows",
  merges.some((m: any) => m.startRowIndex === 0 && m.endColumnIndex === 7) && merges.some((m: any) => m.startRowIndex === 6 && m.endRowIndex === 7 && m.endColumnIndex === 2) &&
  merges.some((m: any) => m.startRowIndex === 7 && m.endRowIndex === 9 && m.startColumnIndex === 5));
check("sheet: frame and lines, money as #,##0, column widths and row heights",
  laid.requests.some(r => r.updateBorders?.innerVertical) && reqText.includes('"pattern":"#,##0"') &&
  laid.requests.filter(r => r.updateDimensionProperties?.range.dimension === "COLUMNS").length === 7);
const many = buildDutyTable({ kind: "month", year: 2026, month: 9, withTask: false, onlyServed: false, lastMonth: 9, entries: [],
  volunteers: Array.from({ length: VERTICAL_NAMES_FROM }, (_, i) => ({ sub: "p" + i, name: "志工" + i, code: "V" + i, active: true })) });
const manyReq = dutySheetRequests(many, 1, "x").requests;
check("sheet: " + VERTICAL_NAMES_FROM + " or more volunteers: names top to bottom, narrower columns; an empty period says so",
  manyReq.some(r => r.repeatCell?.cell.userEnteredFormat.textRotation?.vertical === true) &&
  manyReq.filter(r => r.updateDimensionProperties?.properties.pixelSize === 40).length === VERTICAL_NAMES_FROM &&
  JSON.stringify(dutySheetRequests(empty, 1, "x").requests).includes("這段期間沒有值勤出席紀錄") &&
  !JSON.stringify(dutySheetRequests(t1, 1, "x").requests).includes("textRotation"));

// ---------- the API ----------
let st = await J(get(ADM, "/api/admin/reports/duty"));
check("status: this year's months up to now; last year offered (it has shifts, not archived); fee 100",
  st.status === 200 && st.body.driveConnected === true && st.body.years[0].year === Y && st.body.years[0].months.length === M &&
  st.body.years[1]?.year === Y - 1 && st.body.years[1].months.length === 12 && st.body.feePerTime === 100, st.body);
check("volunteer: 403; no CSRF: 403", (await get(V1, "/api/admin/reports/duty")).status === 403 && (await post(V1, "/api/admin/reports/duty/start", { kind: "year", year: Y, withTask: true, onlyServed: true })).status === 403 &&
  (await call("POST", "/api/admin/reports/duty/start", { Cookie: acct[ADM].ck, Origin: ORIGIN, "Content-Type": "application/json" }, "{}")).status === 403);
const bad = async (b: Record<string, unknown>) => (await J(post(ADM, "/api/admin/reports/duty/start", b))).body.error;
check("periods checked on the server: a future month, month 0, two years ago, missing options -> DUTY_PERIOD_INVALID",
  (M < 12 ? await bad({ kind: "month", year: Y, month: M + 1, withTask: true, onlyServed: true }) === "DUTY_PERIOD_INVALID" : true) &&
  await bad({ kind: "month", year: Y, month: 0, withTask: true, onlyServed: true }) === "DUTY_PERIOD_INVALID" &&
  await bad({ kind: "year", year: Y - 2, withTask: true, onlyServed: true }) === "DUTY_PERIOD_INVALID" &&
  await bad({ kind: "month", year: Y, month: M, onlyServed: true }) === "DUTY_PERIOD_INVALID" &&
  await bad({ kind: "week", year: Y, withTask: true, onlyServed: true }) === "DUTY_PERIOD_INVALID");

const before = batchLog.length;
const m1 = await exportDuty(ADM, { kind: "month", year: Y, month: M, withTask: true, onlyServed: true });
check("month: started (title back), read in steps of 60 shifts (73 shifts -> 2 reading steps), then written",
  m1.start.status === 200 && m1.start.body.title === `${Y}年${M}月份志工執勤紀錄表` && m1.steps.length === 3 &&
  m1.steps[0].body.done === false && m1.steps[1].body.phase === "write" && m1.last.body.done === true, { start: m1.start.body, steps: m1.steps.map(s => s.body) });
check("month: within the free plan's 50 outside calls per request", m1.maxSub < 50, m1.maxSub);
const sheetFile = files.get(fileId(m1.last.body.url))!;
check("month: its own spreadsheet named like the title, in 報表", sheetFile?.name === `${Y}年${M}月份志工執勤紀錄表` &&
  files.get(sheetFile.parents[0])?.name === "報表" && m1.last.body.created === true, sheetFile);
const g1 = sheetOf(fileId(m1.last.body.url)).values;
check("month: only duty present sign-ups (no course, event, cancelled shift, absent, unconfirmed, waitlisted, next month, last year)",
  JSON.stringify(g1[2]) === JSON.stringify(["任務名稱", "日期", "王小明", "張停權", "陳大華", "老志工", "林志工", "服務人次", "交通誤餐費"]) &&
  JSON.stringify(g1.slice(3, 7).map((r: any[]) => r.slice(0, 2))) === JSON.stringify([["生態巡禮", MM + "月01日"], ["參訪助理", MM + "月01日"], ["咖啡渣堆肥", MM + "月02日"], ["生態巡禮", MM + "月03日"]]), g1);
check("month: 3/2 for two shifts the same day; 6 times, 600; the counts back to the page",
  g1[3][2] === "3/2" && g1[3][4] === 3 && g1[3][7] === 3 && g1[3][8] === 300 && g1[8][7] === 6 && g1[8][8] === 600 &&
  JSON.stringify(m1.last.body.counts) === JSON.stringify({ rows: 4, people: 5, times: 6 }), { g: g1, counts: m1.last.body.counts });
check("month: the blank first sheet of the new file is gone; one tab 執勤紀錄表", JSON.stringify(books.get(fileId(m1.last.body.url))!.map(s => s.title)) === JSON.stringify([TAB_TITLE]));
check("month: the file is remembered; the job is gone; an audit entry with the title",
  fromFields(store.get("systemIntegrations/dutyRecordFiles")?.fields)[`m${Y}_${MM}_id`] === fileId(m1.last.body.url) && !store.has("batchJobs/" + DUTY_JOB) &&
  audits("duty_record_export") === 1 && ACTION_LABELS.duty_record_export === "匯出志工執勤紀錄表" && batchLog.length === before + 1);

// a tab added by hand stays; exporting again rewrites the same file (same link) with the other options
books.get(fileId(m1.last.body.url))!.push({ sheetId: 55, title: "我的筆記", values: [["自己的"]], frozen: 0 });
const m2 = await exportDuty(ADM, { kind: "month", year: Y, month: M, withTask: false, onlyServed: false });
const g2 = sheetOf(fileId(m2.last.body.url)).values;
check("again: the same file (same link), not created again, the hand-made tab kept",
  m2.last.body.url === m1.last.body.url && m2.last.body.created === false &&
  [...files.values()].filter(f => f.name === `${Y}年${M}月份志工執勤紀錄表`).length === 1 &&
  JSON.stringify(books.get(fileId(m2.last.body.url))!.map(s => s.title)) === JSON.stringify([TAB_TITLE, "我的筆記"]), books.get(fileId(m2.last.body.url)));
// numbers in order (S001, V001, V1, V2, V3, V10), then people without a number by name (Traditional Chinese order: by strokes)
check("again without 任務名稱 and with everyone: a row per day; every active volunteer (by number, no suspended one who did not serve)",
  JSON.stringify(g2[2]) === JSON.stringify(["日期", "洪管理", "=SUM(1,2)", "李美玲", "王小明", "張停權", "陳大華", "王小華", "老志工", "林志工", "服務人次", "交通誤餐費"]) &&
  g2[3][0] === MM + "月01日" && g2[3][g2[2].indexOf("王小明")] === "3/2" && g2[3][10] === 4 && g2.length === 3 + 3 + 3, g2);
check("names go in as text (a name like =SUM(1,2) is not a formula)", lastRequests().find((r: any) => r.updateCells).updateCells.rows[2].values[g2[2].indexOf("=SUM(1,2)")].userEnteredValue.stringValue === "=SUM(1,2)");

const y1 = await exportDuty(ADM, { kind: "year", year: Y, withTask: false, onlyServed: true });
const g3 = sheetOf(fileId(y1.last.body.url)).values;
check("year: its own file 「" + Y + "年度志工執勤紀錄表」, a row per month up to now, the cell the month's hours",
  files.get(fileId(y1.last.body.url))?.name === `${Y}年度志工執勤紀錄表` && y1.last.body.url !== m1.last.body.url &&
  g3[2][0] === "月份" && g3[3][0] === "01月" && g3[3 + M - 1][0] === MM + "月" && g3[3 + M - 1][1] === 5 && g3[3 + M - 1].at(-2) === 6 &&
  (M > 1 ? g3[3 + M - 2][g3[2].indexOf("陳大華")] === 3 : true) && g3.length === 3 + M + 3, g3);
const y2 = await exportDuty(ADM, { kind: "year", year: Y, withTask: true, onlyServed: true });
const g4 = sheetOf(fileId(y2.last.body.url)).values;
check("year with 任務名稱: a row per month and task with duty", y2.last.body.url === y1.last.body.url &&
  g4[3 + (M > 1 ? 1 : 0)][0] === "生態巡禮" && g4[3 + (M > 1 ? 1 : 0)][1] === MM + "月" && g4.length === 3 + (M > 1 ? 4 : 3) + 3, g4);

// last year (until archived): December of last year; then archived -> no more
const l1 = await exportDuty(ADM, { kind: "month", year: Y - 1, month: 12, withTask: true, onlyServed: true });
check("last year's December while it is not archived", l1.last.body.done === true && sheetOf(fileId(l1.last.body.url)).values[3][1] === "12月30日", l1.last.body);
set("archiveYears/" + (Y - 1), { status: "running" });
st = await J(get(ADM, "/api/admin/reports/duty"));
check("once last year's archive has started: not offered, and refused", st.body.years.length === 1 &&
  await bad({ kind: "month", year: Y - 1, month: 12, withTask: true, onlyServed: true }) === "DUTY_PERIOD_INVALID");
check("status: the files made so far (link and time)", Boolean(st.body.files[`m${Y}_${MM}`]?.url && st.body.files[`m${Y}_${MM}`]?.at && st.body.files[`y${Y}`]?.url && st.body.files[`m${Y - 1}_12`]?.url), st.body.files);

// jobs: wrong job, someone else's job, a step while the spreadsheet is being written, Drive not connected
const j1 = await J(post(ADM, "/api/admin/reports/duty/start", { kind: "month", year: Y, month: M, withTask: true, onlyServed: true }));
check("a wrong job -> SYNC_JOB_INVALID; only the admin who started can continue",
  (await J(post(ADM, "/api/admin/reports/duty/step", { job: "nope" }))).body.error === "SYNC_JOB_INVALID" &&
  (await J(post(SUPER, "/api/admin/reports/duty/step", { job: j1.body.job }))).body.error === "SYNC_JOB_INVALID");
const job = store.get("batchJobs/" + DUTY_JOB)!;
const state = JSON.parse(job.fields.state.stringValue); state.phase = "writing";
store.set("batchJobs/" + DUTY_JOB, { ...job, fields: { ...job.fields, state: { stringValue: JSON.stringify(state) } }, ut: nextUT() });
check("a resent step while the spreadsheet is being written -> BUSY_TRY_AGAIN (the page asks again)",
  (await J(post(ADM, "/api/admin/reports/duty/step", { job: j1.body.job }))).body.error === "BUSY_TRY_AGAIN");
set("systemIntegrations/googleDrive", { status: "reauth_required", folderId: "main" });
check("Drive needs reconnecting -> DRIVE_REAUTH_REQUIRED before anything is read",
  await bad({ kind: "month", year: Y, month: M, withTask: true, onlyServed: true }) === "DRIVE_REAUTH_REQUIRED");

// ---------- the page and the docs ----------
const rd = (p: string) => readFileSync(join(root, p), "utf8");
const reports = rd("src/Reports.tsx"), duty = rd("src/DutyExport.tsx");
check("page: the fold is 「匯出到雲端硬碟」 with 「匯出資料報表」 (was 立即同步) and the 志工執勤紀錄表 card",
  reports.includes('<Fold title="匯出到雲端硬碟">') && reports.includes("匯出資料報表") && !reports.includes("立即同步") && !reports.includes("同步到 Google 試算表") &&
  reports.includes("<DutyExport csrfToken={csrfToken} />"));
check("page: year and month from the server, 任務名稱 and 只列出有值勤的志工 options, two buttons, steps, the link",
  duty.includes('getJson<DutyStatus>("/api/admin/reports/duty")') && duty.includes('runSteps("/api/admin/reports/duty/step"') &&
  duty.includes("加入「任務名稱」欄") && duty.includes("只列出這段期間有值勤的志工") && duty.includes("匯出月執勤紀錄表") && duty.includes("匯出年執勤紀錄表") &&
  duty.includes("開啟「{done.title}」") && duty.includes("符合寬度"));
const docs = ["docs/DECISIONS.md", "docs/PRD.md", "docs/OPERATIONS.md", "docs/SECURITY.md", "docs/DATA_MODEL.md", "docs/TEST_RECORD.md", "docs/ROADMAP.md"].map(rd);
check("docs: D-089, the PRD, OPERATIONS, SECURITY (audit), DATA_MODEL (files doc), TEST_RECORD and ROADMAP",
  docs[0].includes("## D-089") && docs[1].includes("匯出志工月執勤紀錄表") && docs[2].includes("志工執勤紀錄表") && docs[3].includes("duty_record_export") &&
  docs[4].includes("dutyRecordFiles") && docs[5].includes("| r47 |") && docs[6].includes("R47"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
