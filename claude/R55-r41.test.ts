// R41 (2026-12-10, D-082): two more task types and the views by type; 志工名冊's status column; folds.
// - 任務類型: 增能課程 (training) and 活動 (event) made like 固定班次; an unknown type refused; the type never changes
//   (KIND_LOCKED), a copy keeps it; older tasks without a type are 固定班次
// - attendance: a course records training hours (default: the shift's length), an event records none
// - totals by type: 我的班表 服務紀錄, LINE 我的時數 and /查志工, 志工名冊 (KV roster-totals:v2), 有缺額 and LINE labels,
//   the LINE promotion text, the report spreadsheet, the annual archive (counts, files, serviceHistory), 歷年服務紀錄
// - /api/admin/backup/status says whether Drive must be connected again and whether an annual archive is waiting
// - the page: 4 types on the new-task form, 志工名冊 columns and status line, folds on 系統設定 and 資料報表
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearDriveTokenMemory, encrypt } from "../worker/drive";
import { ACTION_LABELS, BACKUP_COLLECTIONS } from "../worker/backup";
import { fromFields } from "../worker/firestore";
import { grandTotal, yearRows } from "../src/serviceYears";
import { addPresent, emptyTotals, kindOf, sumTotals, totalsLine, KIND_LABEL } from "../src/taskKinds";
import { buildPromo, type PromoItem } from "../src/promoText";
import { hoursMessage, lookupMessage, myMessage, openMessage, findPeople } from "../worker/line-bot";
import { defaultSettings } from "../src/siteConfig";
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
  // R41: attendance is marked in a transaction (a new transaction's ID comes with the first document)
  if (url === BASE + ":batchGet") { reads += body.documents.length; return res(200, body.documents.map((n: string, i: number) => { const d = store.get(n.slice(PREFIX.length));
    const item: any = d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; if (i === 0 && body.newTransaction) item.transaction = "tx" + (++tick); return item; })); }
  if (url === BASE + ":rollback") return res(200, {});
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

// ================================================================ R41
files.set("main", { name: "志工服務平台", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false, createdTime: nextCreated(), size: 0 });
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), connectedEmail: "owner@example.org", folderId: "main", folderName: "志工服務平台" });
void clearDriveTokenMemory; void ACTION_LABELS; void BACKUP_COLLECTIONS;
const TW = 8 * 3600e3, HOUR = 3600e3, DAY = 86400e3;
const NOW = Date.now();
const CUR = new Date(NOW + TW).getUTCFullYear(), LAST = CUR - 1;
/** a Taiwan date and time */
const at = (y: number, m: number, d: number, hh = 9, mm = 0) => new Date(Date.UTC(y, m - 1, d, hh, mm) - TW);
// document IDs are 20 letters and digits
const I = (k: string) => (k + "x".repeat(20)).slice(0, 20);
const day = (y: number, m: number, d: number) => y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
const shift = (id: string, taskId: string, start: Date, hours: number, extra: Record<string, any> = {}) =>
  set("shifts/" + id, { taskId, startAt: start, endAt: new Date(start.getTime() + hours * HOUR), durationHours: hours, capacity: 5, registeredCount: 1, waitlistCount: 0, status: "open", ...extra });
const reg = (shiftId: string, who: string, extra: Record<string, any> = {}) =>
  set("registrations/" + shiftId + "__" + who, { shiftId, taskId: fromFields(store.get("shifts/" + shiftId)!.fields).taskId, volunteerSub: who, status: "active", realName: "x", registeredAt: new Date(NOW - 30 * DAY), ...extra });
const doc = (p: string) => fromFields(store.get(p)?.fields);
const flat = (x: unknown) => JSON.stringify(x);
set("volunteers/" + V1, { status: "active", realName: "王小明", volunteerCode: "V001", approvedAt: new Date(NOW - 30 * DAY) });
set("volunteers/" + V2, { status: "active", realName: "王小華", volunteerCode: "V002", approvedAt: new Date(NOW - 20 * DAY) });
const SUSPENDED_AT = new Date(NOW - 2 * DAY);
set("volunteers/" + V3, { status: "suspended", realName: "停權者", volunteerCode: "V003", approvedAt: new Date(NOW - 90 * DAY), suspendedAt: SUSPENDED_AT });

// ---------------------------------------------------------------- 1. task types
let r = await J(post(ADM, "/api/admin/tasks", { title: "急救訓練", kind: "training", location: "教室" }));
const TT = r.body.id as string;
check("增能課程: an admin makes one like 固定班次 (no total places or hour range)", r.status === 201 && doc("tasks/" + TT).kind === "training" &&
  doc("tasks/" + TT).totalCapacity === undefined && doc("tasks/" + TT).status === "draft", r);
r = await J(post(ADM, "/api/admin/tasks", { title: "年終聚會", kind: "event", location: "餐廳" }));
const TV = r.body.id as string;
check("活動: made the same way", r.status === 201 && doc("tasks/" + TV).kind === "event", r);
r = await J(post(ADM, "/api/admin/tasks", { title: "淨灘", location: "海灘" }));
const TF = r.body.id as string;
check("no type given: 固定班次, as before", r.status === 201 && doc("tasks/" + TF).kind === "fixed");
const badKinds = await Promise.all(["course", "flexible-training", "", 3].map(async (kind) => (await J(post(ADM, "/api/admin/tasks", { title: "x", kind }))).body.error));
check("an unknown type is refused (there is no 彈性 course or event)", badKinds.every((e) => e === "INVALID_KIND"), badKinds);
const locked = await Promise.all([[TT, "fixed"], [TT, "event"], [TV, "training"], [TF, "training"]].map(async ([id, kind]) => {
  const x = await J(post(ADM, "/api/admin/tasks/" + id, { kind })); return x.status + ":" + x.body.error;
}));
check("the type never changes afterwards (KIND_LOCKED)", locked.every((x) => x === "409:KIND_LOCKED") && doc("tasks/" + TT).kind === "training" && doc("tasks/" + TF).kind === "fixed", locked);
r = await J(post(ADM, "/api/admin/tasks/" + TT, { kind: "training", title: "急救訓練（初階）" }));
check("…sending the same type with other changes is fine", r.status === 200 && doc("tasks/" + TT).title === "急救訓練（初階）" && doc("tasks/" + TT).kind === "training", r);
r = await J(post(ADM, "/api/admin/tasks", { title: "志工說明會", kind: "event" }));
const TV2 = r.body.id as string;
r = await J(post(ADM, "/api/admin/tasks/" + TV2 + "/copy", {}));
check("a copy keeps the type", r.status === 201 && doc("tasks/" + r.body.id).kind === "event" && doc("tasks/" + r.body.id).title === "志工說明會", r);
const OLDT = I("OLDTASK");
set("tasks/" + OLDT, { title: "舊任務", status: "published", location: "" }); // made before R20: no type
r = await J(get(ADM, "/api/admin/tasks"));
const kindIn = (id: string) => r.body.items.find((t: any) => t.id === id)?.kind;
check("task list: every task's type; a task without one is 固定班次", kindIn(TT) === "training" && kindIn(TV) === "event" && kindIn(TF) === "fixed" && kindIn(OLDT) === "fixed",
  r.body.items?.map((t: any) => [t.title, t.kind]));
check("volunteers cannot make tasks", (await post(V1, "/api/admin/tasks", { title: "x", kind: "training" })).status === 403);

// ---------------------------------------------------------------- 2. attendance
const SF = I("SF1"), ST = I("ST1"), SV = I("SV1"), SO = I("SO1");
shift(SF, TF, new Date(NOW - 6 * HOUR), 3);
shift(ST, TT, new Date(NOW - 5 * HOUR), 3);
shift(SV, TV, new Date(NOW - 2 * HOUR), 1);
shift(SO, OLDT, new Date(NOW - 4 * HOUR), 2);
reg(SF, V1); reg(ST, V1); reg(SV, V1); reg(ST, V2); reg(SV, V2); reg(SO, V2);
let roster = await J(get(ADM, "/api/admin/volunteer-roster"));
check("志工名冊 totals are cached (KV roster-totals:v2; the old key is not used)", roster.status === 200 && kv.has("roster-totals:v2") && !kv.has("roster-totals:v1"), [...kv.keys()]);
const mark = (s: string, who: string, body: Record<string, unknown>) => J(post(ADM, "/api/admin/shifts/" + s + "/registrations/" + who + "/attendance", body));
const hoursOf = (s: string, who: string) => doc("registrations/" + s + "__" + who).serviceHours;
r = await mark(SF, V1, { attendance: "present" });
check("固定班次: present records service hours, by default the shift's length (unchanged)", r.status === 200 && r.body.serviceHours === 3 && hoursOf(SF, V1) === 3, r);
check("…and clears the cached 志工名冊 totals", !kv.has("roster-totals:v2"));
r = await mark(ST, V1, { attendance: "present" });
const r2 = await mark(ST, V2, { attendance: "present", hours: 2 });
check("增能課程: present records training hours, by default the course's length, or the hours chosen (1～8 whole hours)", r.status === 200 && r.body.serviceHours === 3 &&
  hoursOf(ST, V1) === 3 && r2.body.serviceHours === 2 && hoursOf(ST, V2) === 2 && (await mark(ST, V2, { attendance: "present", hours: 1.5 })).body.error === "INVALID_HOURS", [r, r2]);
r = await mark(SV, V1, { attendance: "present", hours: 2 });
const r3 = await mark(SV, V2, { attendance: "present" });
check("活動: present is recorded without hours, even when hours are sent", r.status === 200 && r.body.attendance === "present" && r.body.serviceHours === null &&
  hoursOf(SV, V1) === null && doc("registrations/" + SV + "__" + V1).attendance === "present" && r3.body.serviceHours === null && hoursOf(SV, V2) === null, [r, r3]);
r = await mark(SO, V2, { attendance: "present" });
check("a task made before task types (no type): service hours, as before", r.status === 200 && r.body.serviceHours === 2, r);
r = await mark(SO, V2, { attendance: "absent" });
check("absent: no hours (any type)", r.status === 200 && hoursOf(SO, V2) === null);

// ---------------------------------------------------------------- 3. 我的班表 and LINE 我的時數
const T1 = { dutyCount: 1, dutyHours: 3, trainingCount: 1, trainingHours: 3, eventCount: 1 };
const T2 = { dutyCount: 0, dutyHours: 0, trainingCount: 1, trainingHours: 2, eventCount: 1 };
r = await J(get(V1, "/api/shifts/records"));
const rec1 = r.body;
check("我的班表 服務紀錄: this year's totals by type; 出席次數／時數 stay 執勤 only", r.status === 200 && rec1.year === String(CUR) && flat(rec1.totals) === flat(T1) &&
  rec1.presentCount === 1 && rec1.totalHours === 3, rec1);
const itemOf = (x: any, title: string) => x.items.find((i: any) => i.taskTitle.startsWith(title));
check("…every record carries its task's type; an event has no hours", itemOf(rec1, "急救訓練")?.kind === "training" && itemOf(rec1, "急救訓練").serviceHours === 3 &&
  itemOf(rec1, "年終聚會")?.kind === "event" && itemOf(rec1, "年終聚會").serviceHours === null && itemOf(rec1, "淨灘")?.kind === "fixed", rec1.items);
const rec2 = (await J(get(V2, "/api/shifts/records"))).body;
check("…someone with only a course and an event: 執勤 0, the rest by type (an absence counts nowhere)", flat(rec2.totals) === flat(T2) && rec2.presentCount === 0 && rec2.totalHours === 0, rec2);
const settings = defaultSettings();
const h1 = hoursMessage(rec1, "王小明", settings, ORIGIN, []);
const h1s = flat(h1);
check("LINE 我的時數: three lines (執勤 times and service hours, 增能課程 times and hours, 活動 times)", h1s.includes("執勤 1 次・服務時數 3 小時") &&
  h1s.includes("增能課程 1 次・3 小時") && h1s.includes("活動 1 次") && h1s.includes(CUR + "年"), h1s.slice(0, 900));
check("…recent records: 「出席活動」 for an event, the type after the task's name", h1s.includes("出席活動") && h1s.includes("年終聚會（活動）") && h1s.includes("急救訓練（初階）（增能課程）") &&
  h1s.includes("出席 3 小時"), h1s.slice(0, 1500));
check("…the notification text: 執勤 first, the others only when there are some", (h1 as any).altText === "服務紀錄：" + CUR + "年執勤 1 次，3 小時；增能課程 1 次，3 小時；活動 1 次" &&
  (hoursMessage(rec2, "王小華", settings, ORIGIN, []) as any).altText === "服務紀錄：" + CUR + "年執勤 0 次，0 小時；增能課程 1 次，2 小時；活動 1 次" &&
  (hoursMessage({ ...rec1, totals: { ...emptyTotals(), dutyCount: 2, dutyHours: 5 } }, "x", settings, ORIGIN, []) as any).altText === "服務紀錄：" + CUR + "年執勤 2 次，5 小時",
  [(h1 as any).altText]);

// ---------------------------------------------------------------- 4. 志工名冊
roster = await J(get(ADM, "/api/admin/volunteer-roster"));
const rowOf = (x: any, who: string) => x.body.items.find((i: any) => i.id === who);
const v1 = rowOf(roster, V1), v2 = rowOf(roster, V2), v3 = rowOf(roster, V3);
check("志工名冊: this year's 執勤時數, 訓練時數 and 活動次數 (出席次數／時數 stay 執勤)", roster.body.year === String(CUR) &&
  v1.presentCount === 1 && v1.serviceHours === 3 && v1.trainingCount === 1 && v1.trainingHours === 3 && v1.eventCount === 1 &&
  v2.presentCount === 0 && v2.serviceHours === 0 && v2.trainingCount === 1 && v2.trainingHours === 2 && v2.eventCount === 1, { v1, v2 });
check("…the date for the status: approval for 啟用, suspension for 停權", typeof v1.approvedAt === "string" && v1.suspendedAt === null &&
  v3.status === "suspended" && v3.suspendedAt === SUSPENDED_AT.toISOString(), { v1, v3 });
const cachedTotals = kv.get("roster-totals:v2")?.value;
check("…the cache keeps five numbers per volunteer (no LINE ID in it)", typeof cachedTotals === "string" && cachedTotals.includes("[1,3,1,3,1]") && cachedTotals.includes("[0,0,1,2,1]") &&
  !cachedTotals.includes(V1), cachedTotals);
roster = await J(get(ADM, "/api/admin/volunteer-roster"));
check("…read again from the cache: the same", flat(rowOf(roster, V1)) === flat(v1) && flat(rowOf(roster, V2)) === flat(v2));

// ---------------------------------------------------------------- 5. 志工名冊 → 排班 and LINE /查志工
r = await J(get(ADM, "/api/admin/volunteers/" + V1 + "/shifts"));
const detail1 = r.body;
check("排班 of a volunteer: this year by type; 出席次數／時數 stay 執勤", r.status === 200 && flat(detail1.yearTotals) === flat(T1) && detail1.yearPresentCount === 1 &&
  detail1.yearServiceHours === 3 && flat(detail1.totals) === flat(T1) && detail1.presentCount === 1 && detail1.totalHours === 3, detail1);
check("…every past shift carries its type", detail1.history.some((x: any) => x.taskKind === "event" && x.serviceHours === null) &&
  detail1.history.some((x: any) => x.taskKind === "training" && x.serviceHours === 3), detail1.history);
const people = [{ sub: V1, realName: "王小明", code: "V001", status: "active" }, { sub: V2, realName: "王小華", code: "V002", status: "active" }];
const lk1 = flat(lookupMessage("王小明", findPeople(people, "王小明"), detail1, settings, ORIGIN, []));
const detail2 = (await J(get(ADM, "/api/admin/volunteers/" + V2 + "/shifts"))).body;
const lk2 = flat(lookupMessage("V002", findPeople(people, "V002"), detail2, settings, ORIGIN, []));
check("LINE /查志工: this year in one line by type (types with nothing left out)", lk1.includes(CUR + "年 執勤 1 次・3 小時｜增能課程 1 次・3 小時｜活動 1 次") &&
  lk2.includes(CUR + "年 增能課程 1 次・2 小時｜活動 1 次") && lk1.includes("查志工：王小明，" + CUR + "年執勤 1 次，"), [lk1.slice(0, 600), lk2.slice(0, 600)]);
const empty = { ...detail1, yearTotals: emptyTotals(), yearPresentCount: 0 };
check("…nothing yet: 「還沒有出席紀錄」", flat(lookupMessage("王小明", findPeople(people, "王小明"), empty, settings, ORIGIN, [])).includes(CUR + "年 還沒有出席紀錄"));

// ---------------------------------------------------------------- 6. 有缺額 and the LINE labels
const ahead = new Date(NOW + 3 * DAY + TW);
const soon = at(ahead.getUTCFullYear(), ahead.getUTCMonth() + 1, ahead.getUTCDate(), 10);
r = await J(post(ADM, "/api/admin/tasks/" + TT + "/shifts", { startAt: soon.toISOString(), durationHours: 3, capacity: 20 }));
const STF = r.body.id ?? r.body.shift?.id;
const r4 = await J(post(ADM, "/api/admin/tasks/" + TV + "/shifts", { startAt: new Date(soon.getTime() + 8 * HOUR).toISOString(), durationHours: 2, capacity: 30 }));
check("a course or event gets shifts like 固定班次 (start, length, places)", r.status === 201 && r4.status === 201 && doc("shifts/" + STF).durationHours === 3 &&
  doc("shifts/" + STF).flexible !== true, [r, r4]);
await J(post(ADM, "/api/admin/tasks/" + TT, { status: "published" }));
await J(post(ADM, "/api/admin/tasks/" + TV, { status: "published" }));
r = await J(get(V1, "/api/shifts"));
const listed = r.body.items.filter((x: any) => Date.parse(x.startAt) > NOW);
check("有缺額: courses and events are listed with their type (and are not 彈性時段)", listed.some((x: any) => x.taskKind === "training" && x.kind === "fixed" && x.taskTitle === "急救訓練（初階）") &&
  listed.some((x: any) => x.taskKind === "event" && x.kind === "fixed"), r.body.items?.map((x: any) => [x.taskTitle, x.kind, x.taskKind]));
r = await J(post(V1, "/api/shifts/" + STF + "/register", {}));
check("a volunteer signs up for a course like any shift (the answer carries the type)", r.status === 201 && r.body.shift?.taskKind === "training" && doc("registrations/" + STF + "__" + V1).status === "active", r);
check("…someone not (yet) a volunteer cannot", (await post(V3, "/api/shifts/" + STF + "/register", {})).status === 403);
const open = flat(openMessage(listed, settings, ORIGIN));
check("LINE 有缺額: 「（增能課程）」／「（活動）」 after the time", open.includes("（增能課程）") && open.includes("（活動）"), open.slice(0, 800));
const mine = flat(myMessage([{ taskTitle: "急救訓練", location: "", startAt: soon.toISOString(), endAt: new Date(soon.getTime() + 3 * HOUR).toISOString(), myStartAt: null, status: "active", flexible: false, taskKind: "training" },
  { taskTitle: "淨灘", location: "", startAt: soon.toISOString(), endAt: soon.toISOString(), myStartAt: null, status: "active", flexible: false, taskKind: "fixed" }], "王小明", settings, ORIGIN));
check("LINE 我的班表: a course is labelled, a duty shift is not", mine.includes("急救訓練（增能課程）") && mine.includes("\"淨灘\""), mine.slice(0, 600));

// ---------------------------------------------------------------- 7. LINE promotion text
const pshift = (days: number, hours = 3) => ({ startAt: at(new Date(NOW + days * DAY + TW).getUTCFullYear(), new Date(NOW + days * DAY + TW).getUTCMonth() + 1, new Date(NOW + days * DAY + TW).getUTCDate(), 14).toISOString(),
  durationHours: hours, durationMaxHours: null, capacity: 20, registeredCount: 0, status: "open", location: "", note: "", signupClosesAt: null });
const course: PromoItem = { task: { title: "急救訓練", description: "CPR 與 AED", location: "教室", kind: "training" }, shifts: [pshift(3)] };
const course2: PromoItem = { task: { title: "環境講座", description: "", location: "教室", kind: "training" }, shifts: [pshift(4), pshift(5)] };
const party: PromoItem = { task: { title: "年終聚會", description: "", location: "餐廳", kind: "event" }, shifts: [pshift(4)] };
const duty: PromoItem = { task: { title: "淨灘", description: "撿垃圾", location: "海灘", kind: "fixed" }, shifts: [pshift(5)] };
const head = (text: string) => text.split("\n")[0];
const pCourse = buildPromo([course, course2], "https://x.test/#open", NOW), pParty = buildPromo([party], "https://x.test/#open", NOW), pMixed = buildPromo([duty, course, party], "https://x.test/#open", NOW);
check("宣傳文: only courses → 【N月份增能課程】; only events → 【N月份活動】 (no 【】 before each name)", /^📢【\d+(～\d+)?月份增能課程】$/.test(head(pCourse)) && /^📢【\d+(～\d+)?月份活動】$/.test(head(pParty)) &&
  pCourse.includes("📌 1. 急救訓練") && pCourse.includes("📌 2. 環境講座") && !pCourse.includes("【增能課程】"), [head(pCourse), head(pParty)]);
check("…types mixed → 【N月份執勤任務】 with the course and event labelled", /^📢【\d+(～\d+)?月份執勤任務】$/.test(head(pMixed)) && pMixed.includes("📌 1. 淨灘") &&
  pMixed.includes("📌 2. 【增能課程】急救訓練") && pMixed.includes("📌 3. 【活動】年終聚會"), pMixed);
check("…a course's wording leaves out 執勤 (時段, 內容); duty keeps 執勤時段 and 服務內容", pCourse.includes("🕣 時段：") && pCourse.includes("內容：CPR 與 AED") && !pCourse.includes("執勤") &&
  pMixed.includes("服務內容：撿垃圾"), pCourse);
check("…duty only: unchanged (執勤任務)", /^📢【\d+(～\d+)?月份執勤任務】$/.test(head(buildPromo([duty], "https://x.test/#open", NOW))));

// ---------------------------------------------------------------- 8. the report spreadsheet
let syncMaxSub = 0;
async function syncReport(s = ADM): Promise<{ status: number; body: any }> {
  syncMaxSub = 0;
  const start = await J(post(s, "/api/admin/reports/sheets/start"));
  if (start.status !== 200) return start;
  for (let i = 0; i < 100; i++) {
    const step = await J(post(s, "/api/admin/reports/sheets/step", { job: start.body.job }));
    syncMaxSub = Math.max(syncMaxSub, sub);
    if (step.status !== 200 || step.body.done) return step;
  }
  return { status: 0, body: "too many steps" };
}
r = await syncReport();
const reportBook = [...files.entries()].find(([, f]) => f.mimeType === "application/vnd.google-apps.spreadsheet" && f.name !== LAST + "年度服務紀錄");
const rtab = (t: string) => (reportBook ? books.get(reportBook[0])! : []).find((s) => s.title === t)?.values ?? [];
check("資料報表: the sync finishes", r.status === 200 && r.body.done === true && !!reportBook && syncMaxSub <= 25, r);
const roll = rtab("志工名冊");
check("志工名冊 tab: 執勤出席次數, 執勤服務時數, then 增能課程次數, 訓練時數, 活動次數 at the end", flat(roll[0]) === flat(["姓名", "識別碼", "LINE 名稱", "狀態", "核准日期", "最近登入", "執勤出席次數", "執勤服務時數", "增能課程次數", "訓練時數", "活動次數"]) &&
  flat(roll.find((x) => x[0] === "王小明")?.slice(6)) === flat([1, 3, 1, 3, 1]) && flat(roll.find((x) => x[0] === "王小華")?.slice(6)) === flat([0, 0, 1, 2, 1]), roll);
const hours = rtab("服務時數");
const sumCol = (name: string, col: number) => hours.slice(1).filter((x) => x[1] === name).reduce((a, x) => a + Number(x[col] || 0), 0);
check("服務時數 tab: by month, 執勤出席次數 and 服務時數 first, then the course and event columns", flat(hours[0]) === flat(["月份", "志工姓名", "LINE 名稱", "執勤出席次數", "服務時數", "增能課程次數", "訓練時數", "活動次數"]) &&
  [3, 4, 5, 6, 7].map((c) => sumCol("王小明", c)).join() === "1,3,1,3,1" && [3, 4, 5, 6, 7].map((c) => sumCol("王小華", c)).join() === "0,0,1,2,1", hours);
const regsTab = rtab("登記紀錄");
const regRow = (title: string, name: string) => regsTab.find((x) => x[3] === title && x[8] === name);
check("登記紀錄 tab: 任務類型 per row; an event's 服務時數 left empty", regRow("年終聚會", "王小明")?.[13] === "出席" && regRow("年終聚會", "王小明")?.[14] === "" &&
  regRow("年終聚會", "王小明")?.[15] === "活動" && regRow("急救訓練（初階）", "王小明")?.[14] === 3 && regRow("急救訓練（初階）", "王小明")?.[15] === "增能課程", regsTab);
const shiftsTab = rtab("任務班次");
check("任務班次 tab: 任務類型 增能課程／活動", shiftsTab.some((x) => x[2] === "急救訓練（初階）" && x[11] === "增能課程") && shiftsTab.some((x) => x[2] === "年終聚會" && x[11] === "活動"), shiftsTab);
check("說明 tab: says what the new columns hold", flat(rtab("說明")).includes("訓練時數") && flat(rtab("說明")).includes("活動"), rtab("說明"));

// ---------------------------------------------------------------- 9. the year before: 整理中, then the annual archive
const LF = I("LF"), LT = I("LT"), LV = I("LV"), LS1 = I("LS1"), LS2 = I("LS2"), LS3 = I("LS3");
set("tasks/" + LF, { title: "巡守", status: "closed", kind: "fixed", location: "公園" });
set("tasks/" + LT, { title: "環境講座", status: "closed", kind: "training", location: "教室" });
set("tasks/" + LV, { title: "感恩餐會", status: "closed", kind: "event", location: "餐廳" });
shift(LS1, LF, at(LAST, 3, 1), 2);
shift(LS2, LT, at(LAST, 5, 1), 3);
shift(LS3, LV, at(LAST, 12, 20, 18), 2);
reg(LS1, V1, { attendance: "present", serviceHours: 2 });
reg(LS2, V1, { attendance: "present", serviceHours: 3 });
reg(LS3, V1, { attendance: "present", serviceHours: null });
reg(LS3, V2, { attendance: "present", serviceHours: null });
reg(LS2, V2, { attendance: "absent" });
const L1 = { dutyCount: 1, dutyHours: 2, trainingCount: 1, trainingHours: 3, eventCount: 1 };
r = await J(get(V1, "/api/shifts/records"));
check("我的班表: the year before, still online, by type too (「整理中」)", r.body.pending.length === 1 && r.body.pending[0].year === String(LAST) &&
  flat(r.body.pending[0].totals) === flat(L1) && r.body.pending[0].presentCount === 1 && r.body.pending[0].totalHours === 2 &&
  r.body.pending[0].items.some((x: any) => x.kind === "event" && x.serviceHours === null), r.body.pending);
let rows = yearRows(r.body.pending, []);
check("歷年服務紀錄 (page): the year before as 「整理中」 with its totals by type", rows.length === 1 && rows[0].label === LAST + "年（整理中）" && flat(rows[0].totals) === flat(L1) &&
  rows[0].items.some((x) => x.kind === "event") && rows[0].items.some((x) => x.kind === "training" && x.hours === 3), rows);
check("…歷年合計 adds every type (this year + the year before)", flat(grandTotal(rows, { year: String(CUR), totals: rec1.totals })) === flat(sumTotals(T1, L1)));

r = await J(get(SUPER, "/api/admin/backup/status"));
check("backup status (super admin): Drive connected, no annual archive waiting", r.status === 200 && r.body.driveStatus === "connected" && r.body.archive === null, r.body);
check("…admins and volunteers cannot read it", (await get(ADM, "/api/admin/backup/status")).status === 403 && (await get(V1, "/api/admin/backup/status")).status === 403);

async function build(year: number, who = SUPER) {
  const start = await J(post(who, "/api/admin/archive/start", { year: String(year) }));
  if (start.status !== 200) return { start, last: start };
  let last: any = start;
  for (let i = 0; i < 100; i++) {
    last = await J(post(who, "/api/admin/archive/step", { job: start.body.job }));
    if (last.status !== 200 || last.body.done) break;
  }
  return { start, last };
}
const b = await build(LAST);
const ready = b.last.body;
check("年度封存 ready: times present (all types), service hours (執勤), training hours and event attendances apart", b.last.status === 200 && ready.phase === "ready" &&
  ready.counts.present === 4 && ready.counts.hours === 2 && ready.counts.trainingHours === 3 && ready.counts.events === 2 && ready.counts.people === 2, ready);
r = await J(get(SUPER, "/api/admin/backup/status"));
check("backup status: the archive files are ready (資料報表 says 「" + LAST + " 年封存檔待確認」)", flat(r.body.archive) === flat({ year: String(LAST), state: "ready" }), r.body.archive);
const abook = [...files.entries()].find(([, f]) => f.name === LAST + "年度服務紀錄");
const atab = (t: string) => (abook ? books.get(abook[0])! : []).find((s) => s.title === t)?.values ?? [];
const taskTab = atab("任務");
check("annual spreadsheet 任務: 任務類型 (2nd column); hours are service or training hours, an event has none", taskTab[0]?.[1] === "任務類型" &&
  flat(taskTab.find((x) => x[0] === "環境講座")) === flat(["環境講座", "增能課程", "教室", day(LAST, 5, 1), day(LAST, 5, 1), 1, 1, 1, 3]) &&
  taskTab.find((x) => x[0] === "感恩餐會")?.[1] === "活動" && taskTab.find((x) => x[0] === "感恩餐會")?.[7] === 2 && taskTab.find((x) => x[0] === "巡守")?.[1] === "固定班次", taskTab);
const recTab = atab("服務紀錄");
check("annual spreadsheet 服務紀錄: 日期、任務、任務類型、志工姓名、時數 (an event's hours empty)", flat(recTab[0]) === flat(["日期", "任務", "任務類型", "志工姓名", "時數"]) &&
  recTab.some((x) => x[1] === "感恩餐會" && x[2] === "活動" && x[3] === "王小明" && x[4] === "") && recTab.some((x) => x[1] === "環境講座" && x[2] === "增能課程" && x[4] === 3), recTab);
const pplTab = atab("志工時數");
check("annual spreadsheet 志工時數: 執勤出席次數、服務時數、增能課程次數、訓練時數、活動次數", flat(pplTab[0]) === flat(["志工姓名", "執勤出席次數", "服務時數", "增能課程次數", "訓練時數", "活動次數"]) &&
  flat(pplTab.find((x) => x[0] === "王小明")) === flat(["王小明", 1, 2, 1, 3, 1]) && flat(pplTab.find((x) => x[0] === "王小華")) === flat(["王小華", 0, 0, 0, 0, 1]), pplTab);
r = await J(post(SUPER, "/api/admin/archive/confirm", { job: b.start.body.job }));
check("confirmed", r.status === 200, r);
r = await J(post(SUPER, "/api/admin/archive/step", { job: b.start.body.job }));
const midStatus = (await J(get(SUPER, "/api/admin/backup/status"))).body.archive;
check("backup status: the second half not finished (資料報表 opens 年度封存 by itself)", flat(midStatus) === flat({ year: String(LAST), state: "unfinished" }), midStatus);
let fin: any = r;
for (let i = 0; i < 60 && !(fin.status !== 200 || fin.body.finished); i++) fin = await J(post(SUPER, "/api/admin/archive/step", { job: b.start.body.job }));
check("the archive finishes", fin.status === 200 && fin.body.finished === true && !store.has("shifts/" + LS1), fin);
const hist = (who: string) => JSON.parse(doc("serviceHistory/" + who).years as string);
const y1 = hist(V1)[0], y2 = hist(V2)[0];
check("歷年服務紀錄 (serviceHistory): 執勤 count and hours as before, plus the course and event totals; items carry their type",
  y1.year === String(LAST) && y1.count === 1 && y1.hours === 2 && y1.trainingCount === 1 && y1.trainingHours === 3 && y1.eventCount === 1 &&
  flat(y1.items) === flat([[day(LAST, 12, 20), "感恩餐會", 0, "event"], [day(LAST, 5, 1), "環境講座", 3, "training"], [day(LAST, 3, 1), "巡守", 2]]) &&
  y2.count === 0 && y2.eventCount === 1 && !y2.trainingCount && flat(y2.items) === flat([[day(LAST, 12, 20), "感恩餐會", 0, "event"]]), [y1, y2]);
const yearDoc = doc(YEARS_PATH(LAST));
check("archiveYears: training hours and event attendances kept beside the service hours", yearDoc.present === 4 && yearDoc.hours === 2 && yearDoc.trainingHours === 3 && yearDoc.events === 2, yearDoc);
r = await J(get(ADM, "/api/admin/archive/years/" + LAST));
const sumTasks = r.body.summary?.tasks ?? [];
check("年度摘要 (admins): every task's type", sumTasks.find((t: any) => t.title === "環境講座")?.kind === "增能課程" && sumTasks.find((t: any) => t.title === "感恩餐會")?.kind === "活動" &&
  sumTasks.find((t: any) => t.title === "巡守")?.kind === "固定班次" && sumTasks.find((t: any) => t.title === "感恩餐會")?.times === 2, sumTasks);
r = await J(get(ADM, "/api/admin/archive"));
check("資料報表 year list: training hours and event attendances", r.body.years?.[0]?.trainingHours === 3 && r.body.years?.[0]?.events === 2, r.body.years);
const archived = (await J(get(V1, "/api/shifts/history"))).body.years;
const pend = (await J(get(V1, "/api/shifts/records"))).body.pending;
rows = yearRows(pend, archived);
check("歷年服務紀錄 (page): the archived year by type, items with their type", rows.length === 1 && rows[0].label === LAST + "年" && flat(rows[0].totals) === flat(L1) &&
  rows[0].items.find((x) => x.title === "感恩餐會")?.kind === "event" && rows[0].items.find((x) => x.title === "環境講座")?.kind === "training" &&
  rows[0].items.find((x) => x.title === "巡守")?.kind === "fixed" && flat(grandTotal(rows, { year: String(CUR), totals: rec1.totals })) === flat(sumTotals(T1, L1)), rows);
const before = yearRows([], [{ year: "2020", count: 2, hours: 5, items: [["2020-03-01", "淨灘", 2], ["2020-04-01", "淨灘", 3]] }]);
check("…a year archived before R41 (no course or event fields): all 執勤", flat(before[0].totals) === flat({ ...emptyTotals(), dutyCount: 2, dutyHours: 5 }) && before[0].items.every((x) => x.kind === "fixed"), before);
r = await J(get(SUPER, "/api/admin/backup/status"));
check("backup status: nothing waiting after the archive", r.body.archive === null, r.body.archive);

// ---------------------------------------------------------------- 10. Drive needs connecting again
set("systemIntegrations/googleDrive", { ...doc("systemIntegrations/googleDrive"), status: "reauth_required" });
r = await J(get(SUPER, "/api/admin/backup/status"));
check("backup status: 雲端硬碟 needs connecting again (系統設定 opens it by itself)", r.body.driveStatus === "reauth_required" && r.body.driveConnected === false, r.body);
store.delete("systemIntegrations/googleDrive");
r = await J(get(SUPER, "/api/admin/backup/status"));
check("…never connected: not_connected", r.body.driveStatus === "not_connected", r.body);

// ---------------------------------------------------------------- 11. shared helpers
check("kindOf: the four types; anything else is 固定班次", kindOf("training") === "training" && kindOf("event") === "event" && kindOf("flexible") === "flexible" &&
  kindOf(undefined) === "fixed" && kindOf("other") === "fixed" && KIND_LABEL.training === "增能課程" && KIND_LABEL.event === "活動");
const added = addPresent(addPresent(addPresent(addPresent(emptyTotals(), "flexible", 1.5), "fixed", 2), "training", 3), "event", 4);
check("addPresent: 彈性時段 counts as 執勤; an event's hours are ignored", flat(added) === flat({ dutyCount: 2, dutyHours: 3.5, trainingCount: 1, trainingHours: 3, eventCount: 1 }), added);
check("totalsLine: kinds with nothing are left out", totalsLine(added) === "執勤 2 次・3.5 小時｜增能課程 1 次・3 小時｜活動 1 次" && totalsLine({ ...emptyTotals(), eventCount: 2 }) === "活動 2 次" &&
  totalsLine(emptyTotals()) === "沒有出席紀錄" && totalsLine(emptyTotals(), "—") === "—");

// ---------------------------------------------------------------- 12. the page
const src = (f: string) => readFileSync(join(root, "src", f), "utf8");
const tasksPage = src("AdminTasks.tsx"), rosterPage = src("VolunteerRoster.tsx"), app = src("App.tsx"), reports = src("Reports.tsx"), fold = src("Fold.tsx");
check("new task: four types to choose from, said to be fixed once made", (tasksPage.match(/name="new-task-kind"/g) ?? []).length === 4 && tasksPage.includes("任務類型（建立後不能變更）") &&
  tasksPage.includes("訓練時數") && tasksPage.includes("不記時數"));
check("志工名冊: columns 姓名、志工編號、LINE 名稱、狀態、最近登入、執勤時數、訓練時數、活動次數、操作; the status and its date on one line (待審／啟用／停權／退回; R45: was 退件)",
  ["姓名", "志工編號", "LINE 名稱", "狀態", "最近登入", "執勤時數", "訓練時數", "活動次數", "操作"].every((h) => rosterPage.includes("<th>" + h + "</th>") || rosterPage.includes(">" + h + "<")) &&
  ["待審", "啟用", "停權", "退回"].every((w) => rosterPage.includes('tone="' + (w === "待審" ? "amber" : w === "啟用" ? "green" : w === "停權" ? "red" : "gray") + '">' + w + "<")) && rosterPage.includes("status-date") && !rosterPage.includes("<th>出席次數</th>") && rosterPage.includes("roster-year"));
check("系統設定: every part is a fold (ids kept for links)", (app.match(/<Fold /g) ?? []).length >= 6 && app.includes('<Fold id="member-access"') && app.includes('<Fold id="backfill"') &&
  app.includes('<Fold id="issue-reports"') && app.includes("筆未處理") && app.includes("需要重新連線") && app.includes('openWhen={driveNote !== ""}'));
// R50 (D-092) added a fourth fold, 照片加浮水印
check("資料報表: four folds (R50); backup and the annual archive open by themselves when they need the super admin", (reports.match(/<Fold /g) ?? []).length === 4 &&
  reports.includes("openWhen={backupAlert}") && reports.includes('openWhen={archive?.state === "unfinished"}') && reports.includes("年封存未完成") && reports.includes("年封存檔待確認"));
check("a fold draws its part only when open (nothing read before), and remembers nothing", fold.includes('{open ? <div className="fold-body">{children}</div> : null}') &&
  !/localStorage|sessionStorage/.test(fold) && fold.includes("aria-expanded"));
check("補登服務紀錄 stays 執勤 (固定班次)", readFileSync(join(root, "worker", "backfill.ts"), "utf8").includes('kind: "fixed"'));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
