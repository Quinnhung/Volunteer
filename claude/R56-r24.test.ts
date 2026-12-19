// R24 (2026-12-05): system log spreadsheet and JSON backups (super admin only), weekly automatic backup, and the
// three Drive subfolders (照片／報表／系統紀錄與備份). Checks permissions, what is and is not backed up, that field
// types survive for restoring, paging through large collections, signed pages for manual backups, keeping 4
// automatic and 4 manual files, the 12-month audit log in the spreadsheet, success and failure of the automatic
// backup, the reminder flag, and recreating a deleted subfolder.
// R37: manual and automatic backups, and the system log spreadsheet, are made in steps (more in r37.test.ts).
import "./quiet-logs";
import { requestLogs } from "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearDriveTokenMemory, encrypt } from "../worker/drive";
import { ACTION_LABELS, BACKUP_COLLECTIONS, KEEP_FILES, PAGE_SIZE, needsAttention, runAutoBackupStep } from "../worker/backup";
import { fromFields } from "../worker/firestore";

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
let driveRefreshFails = false;
let aboutCalls = 0;
let driveQuota: Record<string, string> = { limit: "16106127360", usage: "8053063680", usageInDrive: "7000000000", usageInDriveTrash: "1073741824" };
const val = (v: any) => v?.stringValue ?? v?.timestampValue ?? (v?.integerValue !== undefined ? Number(v.integerValue) : v?.booleanValue ?? null);
function matches(fields: any, f: any): boolean {
  const left = fields?.[f.field.fieldPath]; if (!left) return false;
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
  // R46 (D-088): the account's space, read after each saved backup
  if (url === "https://www.googleapis.com/drive/v3/about?fields=storageQuota") { aboutCalls++; return res(200, { storageQuota: driveQuota }); }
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
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 1500))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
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

/** R37: runs a whole manual backup the way the page does (start, steps until done, finish). */
async function manualBackup(s = SUPER) {
  const start = await J(post(s, "/api/admin/backup/manual/start"));
  const steps: any[] = []; let maxSub = 0;
  if (start.status !== 200) return { start, steps, maxSub, finish: null as any, finishSub: 0 };
  for (let i = 0; i < 200; i++) {
    const r = await J(post(s, "/api/admin/backup/manual/step", { job: start.body.job }));
    maxSub = Math.max(maxSub, sub); steps.push(r);
    if (r.status !== 200 || r.body.done) break;
  }
  const finish = await J(post(s, "/api/admin/backup/manual/finish", { job: start.body.job }));
  return { start, steps, maxSub, finishSub: sub, finish };
}
/** R37: one automatic backup = the scheduled runs of one Sunday (every 2 minutes from 19:00 UTC) until it is saved. */
let sundays = 0;
async function autoBackup(): Promise<Array<{ ok: boolean; stage: string; error?: string }>> {
  // Saturdays 19:00 UTC = Sundays 03:00 Taiwan, from 2026-10-04 on (in the past, so the reminder rules below behave
  // the same whatever day the tests run)
  const day = Date.UTC(2026, 9, 3 + 7 * sundays++, 19, 0);
  const results = [];
  for (let minute = 0; minute <= 58; minute += 2) {
    const r = await runAutoBackupStep(env, new Date(day + minute * 60_000));
    results.push(r);
    if (r.stage === "saved" || r.stage === "failed") break;
  }
  return results;
}
/** R37: the system log spreadsheet, start then steps until done. */
let logMaxSub = 0;
async function syncLog(s = SUPER): Promise<{ status: number; body: any }> {
  logMaxSub = 0;
  const start = await J(post(s, "/api/admin/backup/sheet/start"));
  logMaxSub = sub;
  if (start.status !== 200) return start;
  for (let i = 0; i < 200; i++) {
    const r = await J(post(s, "/api/admin/backup/sheet/step", { job: start.body.job }));
    logMaxSub = Math.max(logMaxSub, sub);
    if (r.status !== 200 || r.body.done) return r;
  }
  return { status: 0, body: "too many steps" };
}

// ================================================================ permissions, before Drive is connected
const ROUTES: Array<[string, string]> = [["GET", "/api/admin/backup/status"], ["POST", "/api/admin/backup/sheet/start"], ["POST", "/api/admin/backup/sheet/step"],
  ["POST", "/api/admin/backup/manual/start"], ["POST", "/api/admin/backup/manual/step"], ["POST", "/api/admin/backup/manual/finish"]];
let ok = true;
for (const [m, p] of ROUTES) {
  const anon = await call(m, p, m === "POST" ? { Origin: ORIGIN, "Content-Type": "application/json" } : {}, m === "POST" ? "{}" : undefined);
  const vol = m === "GET" ? await get(V1, p) : await post(V1, p);
  const adm = m === "GET" ? await get(ADM, p) : await post(ADM, p);
  if (anon.status !== 401 || vol.status !== 403 || adm.status !== 403) { ok = false; console.log(p, anon.status, vol.status, adm.status); }
}
check("every backup route: not signed in 401, volunteer 403, admin (not super) 403", ok);
check("POST needs CSRF and same origin", (await call("POST", "/api/admin/backup/manual/start", { Cookie: acct[SUPER].ck, Origin: ORIGIN })).status === 403 &&
  (await post(SUPER, "/api/admin/backup/manual/start", {}, "https://evil.test")).status === 403);
check("wrong method / unknown path (R37: the old one-request routes are gone)", (await call("GET", "/api/admin/backup/sheet/start", { Cookie: acct[SUPER].ck })).status === 405 &&
  (await get(SUPER, "/api/admin/backup/other")).status === 404 && (await post(SUPER, "/api/admin/backup/sheet")).status === 404 && (await post(SUPER, "/api/admin/backup/manual/part")).status === 404);
let st = await J(get(SUPER, "/api/admin/backup/status"));
check("status before anything: Drive not connected, nothing run, no reminder", st.status === 200 && st.body.driveConnected === false && st.body.auto.at === null &&
  st.body.manual.at === null && st.body.attention === false && st.body.keep === 4 && st.body.folderUrl === null, st.body);
check("manual backup without Drive -> 409 DRIVE_NOT_CONNECTED", (await J(post(SUPER, "/api/admin/backup/manual/start"))).body.error === "DRIVE_NOT_CONNECTED");

// ================================================================ data
files.set("main", { name: "志工服務平台", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false, createdTime: nextCreated(), size: 0 });
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-SECRET-1"), connectedEmail: "owner@example.org", folderId: "main", folderName: "志工服務平台" });
set("systemIntegrations/googleSheetsExport", { spreadsheetId: "old-report", url: "x" });
set("users/" + V1, { displayName: "一號", createdAt: new Date("2026-11-01T00:00:00Z") });
set("volunteerApplications/" + V2, { status: "approved", realName: "王小華", consentVersion: "2026-12-05-v2", appliedAt: new Date("2026-11-02T00:00:00Z") });
set("tasks/T1", { title: "淨灘", status: "published", createdAt: new Date("2026-11-03T00:00:00Z") });
set("shifts/S1", { taskId: "T1", startAt: new Date("2026-12-20T01:00:00Z"), durationHours: 3, capacity: 10, registeredCount: 1, waitlistCount: 0, status: "open", note: null });
const regFields = { volunteerSub: V2, shiftId: "S1", taskId: "T1", status: "active", attendance: "present", serviceHours: 2, oldHours: 2.5, flexible: false, registeredAt: new Date("2026-12-01T03:04:05.678Z"), cancelledAt: null };
set("registrations/S1__" + V2, regFields);
store.get("registrations/S1__" + V2)!.fields.tags = { arrayValue: { values: [{ stringValue: "a" }, { integerValue: "7" }] } };
store.get("registrations/S1__" + V2)!.fields.meta = { mapValue: { fields: { k: { booleanValue: true } } } };
set("announcements/A1", { title: "歲末公告", status: "published", body: "<p>hi</p>" });
set("photoUploads/P1", { fileName: "x.jpg", status: "completed", uploadedBy: V1, uploadedAt: new Date("2026-12-02T00:00:00Z"), sizeBytes: 100 });
set("driveFolders/2026-12-01", { folderId: "d1", parentFolderId: "main" });
set("issueReports/R1", { category: "ui", message: "按鈕太小", status: "new", reporterSub: V1, createdAt: new Date("2026-12-03T00:00:00Z") });
set("system/siteSettings", { siteName: "新店廠志工隊", theme: "harbor", tabMine: "我的執勤", privacyVersion: "2026-12-05-v3", privacySeq: 3, privacyHtml: "<p>告知</p>" });
set("system/bootstrap", { completedAt: new Date("2026-12-03T00:00:00Z"), completedBySub: SUPER });
set("system/backupStatus", { note: "status doc is not backed up" });
set("privacyNotices/2026-12-05-v3", { version: "2026-12-05-v3", seq: 3, html: "<p>告知</p>" });
// excluded collections
set("issueReportLimits/day-2026-12-05", { count: 3 });
set("driveUploadSessions/U1", { driveSessionUriEncrypted: "v1.SECRET-SESSION-URI", status: "active" });
set("_poc_ping/ping", { at: new Date() });
// audit log: recent entries (in the spreadsheet) and many old ones (only in the JSON backup; > 2 pages)
const now = Date.now();
set("auditLogs/a-recent-1", { action: "task_create", actorSub: SUPER, target: "tasks/T1", createdAt: new Date(now - 2 * 86400e3) });
set("auditLogs/a-recent-2", { action: "registration_assign", actorSub: ADM, target: "registrations/S1__" + V2, createdAt: new Date(now - 1 * 86400e3) });
set("auditLogs/a-recent-3", { action: "volunteer_rename", actorSub: SUPER, targetSub: V1, target: "volunteers/" + V1, createdAt: new Date(now - 3 * 86400e3) });
set("auditLogs/a-recent-4", { action: "mystery_code", actorSub: V2, target: "announcements/A1", createdAt: new Date(now - 11 * 30 * 86400e3) });
set("auditLogs/a-old-13m", { action: "task_update", actorSub: SUPER, target: "tasks/T1", createdAt: new Date(now - 13 * 30 * 86400e3) });
const OLD = 2 * PAGE_SIZE + 37;
for (let i = 0; i < OLD; i++) set("auditLogs/old-" + String(i).padStart(5, "0"), { action: "shift_update", actorSub: SUPER, target: "shifts/S1", createdAt: new Date(now - 800 * 86400e3) });
const auditTotal = OLD + 5;

// ================================================================ manual backup
let m = await manualBackup();
check("manual backup: start, steps, finish -> 200", m.start.status === 200 && m.steps.every(r => r.status === 200) && m.finish?.status === 200, { s: m.start.status, steps: m.steps.filter(r => r.status !== 200), f: m.finish });
// R40: 16 kinds (歷年服務紀錄 and 年度封存摘要 added before 操作紀錄)
check("start returns the 16 kinds of data in order", JSON.stringify(m.start.body.collections.map((c: any) => c.id)) === JSON.stringify(BACKUP_COLLECTIONS.map(c => c.id)) && BACKUP_COLLECTIONS.length === 16);
const lastStep = m.steps[m.steps.length - 1];
check("[R37] read in steps; the last one says done and how many documents were read", m.steps.length >= 2 && lastStep.body.done === true &&
  m.steps.slice(0, -1).every(r => r.body.done === false) && lastStep.body.docs === Object.values(m.finish.body.counts as Record<string, number>).reduce((a, b) => a + b, 0),
  m.steps.map(r => r.body));
check("[R37] each step and the saving stay small (subrequests <= 6 and <= 20)", m.maxSub <= 6 && m.finishSub <= 20, [m.maxSub, m.finishSub]);
const backupFolder = String(integ().backupFolderId ?? "");
check("系統紀錄與備份 folder created in the main folder and recorded", files.get(backupFolder)?.name === "系統紀錄與備份" && files.get(backupFolder)?.parents[0] === "main" && liveFolder(backupFolder), backupFolder);
let mf = backupsOf("manual");
check("one manual file in the backup folder, named with its date", mf.length === 1 && /^備份-手動-\d{4}-\d{2}-\d{2}-\d{4}\.json$/.test(mf[0].name) && mf[0].parents[0] === backupFolder && mf[0].mimeType === "application/json", mf.map(f => f.name));
const backup = JSON.parse(mf[0].content!);
check("file header: format, version, kind, createdAt, counts", backup.format === "volunteer-flow-sync-backup" && backup.version === 1 && backup.kind === "manual" &&
  !Number.isNaN(Date.parse(backup.createdAt)) && backup.counts.auditLogs === auditTotal && backup.counts.users === [...store.keys()].filter(k => k.startsWith("users/")).length, backup.counts);
check("all 14 collections in the file, nothing else", JSON.stringify(Object.keys(backup.collections)) === JSON.stringify(BACKUP_COLLECTIONS.map(c => c.id)));
check("excluded: sessions, systemIntegrations, issueReportLimits, driveUploadSessions, POC, backup status", !("sessions" in backup.collections) && !("systemIntegrations" in backup.collections) &&
  !mf[0].content!.includes("issueReportLimits") && !mf[0].content!.includes("SECRET-SESSION-URI") && !mf[0].content!.includes("_poc_") &&
  !backup.collections.system.some((d: any) => d.id === "backupStatus") && backup.collections.system.length === 2);
check("no tokens or encrypted Drive authorization in the file", !/drive-tok|fs-tok|refresh-SECRET|refreshTokenEncrypted|v1\.[A-Za-z0-9_-]{16}\./.test(mf[0].content!));
const reg = backup.collections.registrations.find((d: any) => d.id === "S1__" + V2);
check("field types kept exactly as stored (integer, double, boolean, timestamp, null, array, map)", JSON.stringify(reg.fields) === JSON.stringify(store.get("registrations/S1__" + V2)!.fields) &&
  reg.fields.serviceHours.integerValue === "2" && reg.fields.oldHours.doubleValue === 2.5 && reg.fields.registeredAt.timestampValue === "2026-12-01T03:04:05.678Z" &&
  reg.fields.cancelledAt.nullValue === null && reg.fields.flexible.booleanValue === false, reg);
check("every document of every collection present once (restorable)", BACKUP_COLLECTIONS.every(c => {
  // the backup_manual audit entry is written after the file is saved
  const inStore = [...store.keys()].filter(p => p.startsWith(c.id + "/") && p.split("/").length === 2 && p !== "system/backupStatus" && store.get(p)!.fields.action?.stringValue !== "backup_manual").map(p => p.slice(c.id.length + 1)).sort();
  const inFile = backup.collections[c.id].map((d: any) => d.id).sort();
  return JSON.stringify(inStore) === JSON.stringify(inFile);
}));
let sd = statusDoc();
// R46 (D-088): the weekly look at the Drive space comes with each saved backup (one more outside call, still small)
check("[R46] space recorded after the backup: used, total, trash, time; status shows it, half full -> no warning",
  aboutCalls >= 1 && sd.driveUsage === 8053063680 && sd.driveLimit === 16106127360 && sd.driveTrash === 1073741824 && typeof sd.driveCheckedAt === "string" &&
  (await J(get(SUPER, "/api/admin/backup/status"))).body.driveSpace?.warn === false && (await J(get(SUPER, "/api/admin/backup/status"))).body.driveSpace?.share === 0.5, sd);
check("status doc: manual time, ok, file, file list; audit backup_manual", sd.manualOk === true && sd.manualFile === mf[0].name && !!sd.manualAt && !!sd.manualSuccessAt &&
  JSON.parse(String(sd.manualFiles)).length === 1 && audits("backup_manual") === 1, sd);

// R37: job checks (the server keeps the job; the page only names it)
const j1 = await J(post(SUPER, "/api/admin/backup/manual/start"));
check("[R37] step or finish with a wrong job -> 409 BACKUP_JOB_INVALID", (await J(post(SUPER, "/api/admin/backup/manual/step", { job: "x".repeat(16) }))).body.error === "BACKUP_JOB_INVALID" &&
  (await J(post(SUPER, "/api/admin/backup/manual/finish", { job: j1.body.job + "x" }))).body.error === "BACKUP_JOB_INVALID");
check("[R37] finish before every part is read -> 409 BACKUP_NOT_READY", (await J(post(SUPER, "/api/admin/backup/manual/finish", { job: j1.body.job }))).body.error === "BACKUP_NOT_READY");
const realNow = Date.now;
Date.now = () => realNow() + 2 * 3600e3;
check("job older than 1 hour -> BACKUP_JOB_INVALID", (await J(post(SUPER, "/api/admin/backup/manual/step", { job: j1.body.job }))).body.error === "BACKUP_JOB_INVALID");
Date.now = realNow;
const filesBefore = backupsOf("manual").length;
const j2 = await J(post(SUPER, "/api/admin/backup/manual/start"));
check("[R37] starting again replaces the unfinished job (the old one can no longer continue)", (await J(post(SUPER, "/api/admin/backup/manual/step", { job: j1.body.job }))).body.error === "BACKUP_JOB_INVALID" &&
  (await J(post(SUPER, "/api/admin/backup/manual/step", { job: j2.body.job }))).status === 200 && backupsOf("manual").length === filesBefore);

// keep 4 manual files
for (let i = 0; i < 5; i++) await manualBackup();
mf = backupsOf("manual");
check("manual backups: only the newest 4 kept, older deleted", mf.length === KEEP_FILES && KEEP_FILES === 4 && JSON.parse(String(statusDoc().manualFiles)).length === 4, mf.length);

// ================================================================ automatic backup (scheduled, R37: in steps)
// R55 (D-096): plus Monday's second try. R56 (D-097): weekday names — Cloudflare counts 1 = Sunday … 7 = Saturday, so
// "6" ran on Friday 19:00 UTC (Saturday 03:00 Taiwan) and "0" was refused at deploy time.
const crons = (readFileSync(join(root, "wrangler.jsonc"), "utf8").match(/"crons":\s*\[([^\]]*)\]/)?.[1] ?? "").match(/"[^"]+"/g)?.map(c => c.slice(1, -1)) ?? [];
check("[R37] wrangler.jsonc: every 2 minutes, Saturday 19:00～19:58 UTC = Sunday 03:00～03:58 Taiwan, and Sunday UTC = Monday Taiwan (R55)", JSON.stringify(crons) === JSON.stringify(["*/2 19 * * SAT", "*/2 19 * * SUN"]), crons);
// R56: Cloudflare's weekday field accepts 1-7 or SUN-SAT only; a number here is easy to get wrong
check("[R56] the weekday is written as a name, never a number (Cloudflare: 1 = Sunday)", crons.every(c => /^[^ ]+ [^ ]+ [^ ]+ [^ ]+ (MON|TUE|WED|THU|FRI|SAT|SUN|\*)$/.test(c)), crons);
const waits: Promise<unknown>[] = [];
sub = 0;
const firstRun = Date.UTC(2026, 11, 26, 19, 0);
await (worker as any).scheduled({ cron: "*/2 19 * * SAT", scheduledTime: firstRun }, env, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
await Promise.all(waits);
check("[R37] the scheduled handler runs one step (this week's job started, nothing saved yet)", backupsOf("auto").length === 0 && sub <= 8 &&
  JSON.parse(fromFields(store.get("batchJobs/backupAuto")?.fields).state as string).key === "2026-12-27", sub);
const autoSubs: number[] = [];
let lastRun: any = null;
for (let minute = 2; minute <= 58; minute += 2) {
  sub = 0;
  lastRun = await runAutoBackupStep(env, new Date(firstRun + minute * 60_000));
  autoSubs.push(sub);
  if (lastRun.stage === "saved") break;
}
let af = backupsOf("auto");
sd = statusDoc();
check("later runs read the rest and the run after the last part saves one automatic backup", lastRun?.stage === "saved" && af.length === 1 && /^備份-自動-2026-12-27-0300\.json$/.test(af[0].name) &&
  JSON.parse(af[0].content!).kind === "auto" && af[0].parents[0] === backupFolder, { lastRun, names: af.map(f => f.name) });
check("every automatic run within the free plan's 50 subrequests (each <= 20)", Math.max(...autoSubs) <= 20, autoSubs);
check("[R37] runs after the backup is saved do nothing that day", (await runAutoBackupStep(env, new Date(firstRun + 58 * 60_000))).stage === "skipped" && backupsOf("auto").length === 1);
check("status: auto ok, time, file; manual unchanged", sd.autoOk === true && sd.autoFile === af[0].name && !!sd.autoSuccessAt && sd.manualOk === true && JSON.parse(String(sd.manualFiles)).length === 4, sd);
const autoCounts = JSON.parse(af[0].content!).counts, manualCounts = JSON.parse(mf[0].content!).counts;
check("automatic file has the same collections as a manual one (counts differ only by new audit entries)", JSON.stringify(Object.keys(JSON.parse(af[0].content!).collections)) === JSON.stringify(BACKUP_COLLECTIONS.map(c => c.id)) &&
  BACKUP_COLLECTIONS.every(c => c.id === "auditLogs" ? autoCounts.auditLogs >= manualCounts.auditLogs : autoCounts[c.id] === manualCounts[c.id]), { autoCounts, manualCounts });
for (let i = 0; i < 5; i++) await autoBackup();
check("automatic backups: newest 4 kept; manual files untouched (4 + 4)", backupsOf("auto").length === 4 && backupsOf("manual").length === 4);
st = await J(get(SUPER, "/api/admin/backup/status"));
check("status shows both kinds, file lists, folder link, no reminder", st.body.auto.ok === true && st.body.manual.ok === true && st.body.auto.files.length === 4 &&
  st.body.manual.files.length === 4 && st.body.attention === false && st.body.folderUrl === "https://drive.google.com/drive/folders/" + backupFolder && st.body.driveConnected === true, st.body);

// failure: Drive authorization cannot be refreshed (found when saving the file; R37: the cached token is in KV too)
clearDriveTokenMemory(); kv.delete("drive-token:v1"); driveRefreshFails = true;
// the manual backups above count as made long before this failed Sunday
{ const doc = store.get("system/backupStatus")!; doc.fields.manualSuccessAt = { timestampValue: "2026-01-01T00:00:00.000Z" }; }
const failedRuns = await autoBackup();
const failed = failedRuns[failedRuns.length - 1];
sd = statusDoc();
check("automatic backup failure recorded (time, not ok, error code); files kept", failed.ok === false && failed.stage === "failed" && sd.autoOk === false && sd.autoError === "DRIVE_TOKEN_REFRESH_FAILED" && backupsOf("auto").length === 4, { failed, sd });
st = await J(get(SUPER, "/api/admin/backup/status"));
check("status: reminder on, error in Chinese", st.body.attention === true && st.body.auto.ok === false && st.body.auto.errorText === "無法取得雲端硬碟授權", st.body.auto);
check("admin (not super) cannot read the reminder", (await get(ADM, "/api/admin/backup/status")).status === 403);
driveRefreshFails = false; clearDriveTokenMemory();
await manualBackup();
st = await J(get(SUPER, "/api/admin/backup/status"));
check("a manual backup after the failure clears the reminder", st.body.attention === false && st.body.auto.ok === false, st.body);
// reminder rules
const day = 86400e3, T = Date.parse("2026-12-20T00:00:00Z"), iso = (ms: number) => new Date(ms).toISOString();
check("reminder rules: none before the first run; failed; manual afterwards; nothing good for 8 days",
  needsAttention({}, T) === false &&
  needsAttention({ autoAt: iso(T - day), autoOk: false, autoSuccessAt: iso(T - 8 * day) }, T) === true &&
  needsAttention({ autoAt: iso(T - day), autoOk: false, manualSuccessAt: iso(T - day / 2) }, T) === false &&
  needsAttention({ autoAt: iso(T - 9 * day), autoOk: true, autoSuccessAt: iso(T - 9 * day) }, T) === true &&
  needsAttention({ autoAt: iso(T - 9 * day), autoOk: true, autoSuccessAt: iso(T - 9 * day), manualSuccessAt: iso(T - 2 * day) }, T) === false &&
  needsAttention({ autoAt: iso(T - 2 * day), autoOk: true, autoSuccessAt: iso(T - 2 * day) }, T) === false);
// Drive not connected at all
const savedDrive = store.get("systemIntegrations/googleDrive")!;
store.delete("systemIntegrations/googleDrive"); clearDriveTokenMemory();
const notConnectedRuns = await autoBackup();
const notConnected = notConnectedRuns[0];
check("automatic backup without Drive -> recorded as failed at the first run (DRIVE_NOT_CONNECTED)", notConnectedRuns.length === 1 && notConnected.ok === false && statusDoc().autoError === "DRIVE_NOT_CONNECTED", notConnectedRuns);
store.set("systemIntegrations/googleDrive", savedDrive); clearDriveTokenMemory();
await autoBackup();
check("next successful automatic backup clears the failure", statusDoc().autoOk === true && statusDoc().autoError === "");

// subfolder deleted -> made again
files.get(backupFolder)!.trashed = true;
const r2runs = await autoBackup();
const r2 = r2runs[r2runs.length - 1];
const backupFolder2 = String(integ().backupFolderId ?? "");
check("系統紀錄與備份 folder in the trash -> new folder, backup saved there", r2.ok === true && backupFolder2 !== backupFolder && files.get(backupFolder2)?.name === "系統紀錄與備份" &&
  files.get(backupFolder2)?.parents[0] === "main" && backupsOf("auto").some(f => f.parents[0] === backupFolder2), { r2, backupFolder2 });
check("other subfolder IDs untouched by the rebuild", integ().photosFolderId === undefined && integ().folderId === "main");

// ================================================================ system log spreadsheet
valueInputs.length = 0;
let sh = await syncLog();
const sheetId = sh.body.url ? sh.body.url.split("/d/")[1].split("/")[0] : "";
const book = books.get(sheetId) ?? [];
const tab = (t: string) => book.find(s => s.title === t)!;
check("sheet sync -> 200, 系統紀錄 created in the backup folder", sh.status === 200 && sh.body.created === true && files.get(sheetId)?.name === "系統紀錄" && files.get(sheetId)?.parents[0] === backupFolder2, sh.body);
check("tabs: 摘要, 操作紀錄 and one per kind of data", book.map(s => s.title).join() === "摘要,操作紀錄,帳號,志工申請,志工,管理員,任務,班次,登記,公告,上傳紀錄,資料夾對照,問題回報,網站設定,個資告知版本", book.map(s => s.title));
check("written as RAW (no text read as a formula; R37: every write of every step)", valueInputs.length > 1 && valueInputs.every(v => v === "RAW"), valueInputs);
check("[R37] each request of the sync stays small (subrequests <= 20)", logMaxSub <= 20, logMaxSub);
const log = tab("操作紀錄").values;
check("操作紀錄: header, then the last 12 months only (4 seeded + this round's manual backups)", JSON.stringify(log[0]) === JSON.stringify(["時間", "操作人", "動作", "對象"]) &&
  log.length - 1 === 4 + audits("backup_manual"), { rows: log.length, manual: audits("backup_manual") });
const recentLog = log.filter(r => ["新增任務", "代排志工", "修改志工姓名", "mystery_code"].includes(r[2]));
check("12-month range: 4 recent kept, 13-month and 2-year-old left out", recentLog.length === 4 && !log.some(r => r[2] === "修改任務" || r[2] === "修改班次") && sh.body.auditCount === log.length - 1, recentLog);
check("操作紀錄 columns: Taiwan time, name (code), Chinese action, readable target", recentLog.some(r => r[1] === "洪管理（S001）" && r[2] === "新增任務" && r[3] === "任務：淨灘") &&
  recentLog.some(r => r[1] === "阿美（AAAA）" && r[2] === "代排志工" && /^登記：王小華（2222）／淨灘 2026-12-20 09:00$/.test(r[3])) &&
  recentLog.some(r => r[2] === "修改志工姓名" && r[3] === "=SUM(1,2)（V001）") && recentLog.some(r => r[2] === "mystery_code" && r[1] === "王小華（2222）" && r[3] === "公告：歲末公告") &&
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(recentLog[0][0])), recentLog);
const times = log.slice(1).map(r => String(r[0]));
check("操作紀錄 sorted newest first", times.every((t, i) => i === 0 || times[i - 1] >= t), times);
const summary = Object.fromEntries(tab("摘要").values.map(r => [r[0], r[1]]));
check("摘要: export time, counts, privacy version, Drive status, last backups", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(summary["匯出時間"]) && summary["帳號"] === [...store.keys()].filter(k => k.startsWith("users/")).length && summary["登記"] === 1 &&
  summary["網站設定"] === 2 && summary["操作紀錄（最近 12 個月）"] === log.length - 1 && summary["目前個資告知版本"] === "2026-12-05-v3" && summary["雲端硬碟連線狀態"] === "已連線" &&
  String(summary["上次自動備份"]).includes("成功：備份-自動-") && String(summary["上次手動備份"]).includes("成功：備份-手動-"), summary);
const regTab = tab("登記").values;
check("data tab: document ID, labelled columns, person fields as names, Taiwan time", regTab[0][0] === "文件 ID" && regTab[0].includes("志工（volunteerSub）") &&
  regTab[1].includes("王小華（2222）") && regTab[1].includes("2026-12-01 11:04") && regTab[1].includes(2) && regTab[1].includes(2.5) && regTab[1].includes("否") && regTab[1].includes('["a",7]'), regTab);
const settingsTab = tab("網站設定").values;
check("網站設定: one row per field with a description", JSON.stringify(settingsTab[0]) === JSON.stringify(["文件", "欄位", "說明", "內容"]) &&
  settingsTab.some(r => r[1] === "siteName" && r[2] === "網站名稱" && r[3] === "新店廠志工隊") && settingsTab.some(r => r[1] === "tabMine" && r[2] === "功能表名稱（預設「我的班表」）") &&
  !settingsTab.some(r => r[0] === "backupStatus"), settingsTab);
check("no excluded data or secrets in the spreadsheet", !JSON.stringify(book).match(/SECRET|drive-tok|fs-tok|refreshTokenEncrypted|issueReportLimits|_poc_/));
sd = statusDoc();
check("status doc keeps the spreadsheet; audit system_log_sync", sd.sheetId === sheetId && !!sd.sheetSyncedAt && audits("system_log_sync") === 1 && sd.autoOk === true);
book.push({ sheetId: 9999, title: "我的筆記", values: [["keep"]], frozen: 0 });
sh = await syncLog();
check("second sync reuses the spreadsheet, keeps the owner's own tab", sh.body.created === false && sh.body.url.includes(sheetId) && book.some(s => s.title === "我的筆記" && s.values[0][0] === "keep"));
st = await J(get(SUPER, "/api/admin/backup/status"));
check("status shows the spreadsheet link", st.body.sheet.url === sh.body.url && !!st.body.sheet.syncedAt);

// ================================================================ action names, logs, source wiring
const security = readFileSync(join(root, "docs", "SECURITY.md"), "utf8");
const auditSection = security.slice(security.indexOf("## 8."), security.indexOf("## 9."));
const listed = [...new Set([...auditSection.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map(x => x[1]))];
check("every audit action in SECURITY §8 has a Chinese name, and every name is listed there", listed.length === Object.keys(ACTION_LABELS).length &&
  listed.every(c => typeof ACTION_LABELS[c] === "string") && Object.keys(ACTION_LABELS).every(c => listed.includes(c)), { missing: listed.filter(c => !(c in ACTION_LABELS)), unlisted: Object.keys(ACTION_LABELS).filter(c => !listed.includes(c)) });
const logText = requestLogs.join("\n");
check("request and cron logs: no LINE sub, token or file content", !logText.includes(SUPER) && !logText.includes(V2) && !/drive-tok|fs-tok|SECRET/.test(logText) &&
  logText.includes('{"method":"CRON","path":"/cron/backup","status":200') && logText.includes('"path":"/cron/backup","status":500') && logText.includes('"error":"DRIVE_TOKEN_REFRESH_FAILED"') && logText.includes("/api/admin/backup/manual/step"), logText.slice(-400));
const reports = readFileSync(join(root, "src", "Reports.tsx"), "utf8"), app = readFileSync(join(root, "src", "App.tsx"), "utf8"), panel = readFileSync(join(root, "src", "SystemBackup.tsx"), "utf8");
// R41: the backup section is a fold (only for the super admin), opened by itself when the backup needs attention
check("page: backup section only for the super admin; reminder on the 報表 menu item", reports.includes("{superAdmin ? (") && reports.includes("<SystemBackup") &&
  reports.includes("openWhen={backupAlert}") && app.includes("superAdmin={isSuper}") &&
  app.includes('key === "reports" && (backupAlert || driveFull)') && app.includes("/api/admin/backup/status") && panel.includes("/api/admin/backup/manual/step") && panel.includes("/api/admin/backup/manual/finish") && panel.includes("/api/admin/backup/sheet/step"));

// R46 (D-088): nearly full -> warning; no limit (e.g. a large Workspace pool) -> no warning; unreadable -> nothing kept
driveQuota = { limit: "16106127360", usage: "15300820992", usageInDriveTrash: "0" };
await manualBackup();
const nearlyFull = (await J(get(SUPER, "/api/admin/backup/status"))).body.driveSpace;
driveQuota = { usage: "999999999999" };
await manualBackup();
const unlimited = (await J(get(SUPER, "/api/admin/backup/status"))).body.driveSpace;
check("[R46] 95% full -> warn; no limit -> limit null, no warning", nearlyFull?.warn === true && nearlyFull.share === 0.95 && unlimited?.limit === null && unlimited.warn === false && unlimited.usage === 999999999999,
  [nearlyFull, unlimited]);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
