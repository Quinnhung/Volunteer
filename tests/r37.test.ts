// R37 (2026-12-09, D-078): work that read the whole database in one request is done in small steps.
// - backups (manual and the weekly automatic one): at most 2 pages of 500 documents per step, parts kept as bytes in
//   Workers KV for 2 hours, joined into one file at the end without parsing; one step per cron run (every 2 minutes,
//   Sunday 03:00～03:58 Taiwan), the run after the last part saves the file; time running out, a missing part,
//   an unfinished earlier week, two steps at the same moment
// - the 系統紀錄 spreadsheet: one page of one kind of data per step (columns found later added at the end), the audit
//   log newest first in pages that keep their place among equal times
// - the 資料報表 spreadsheet: 60 shifts (and their sign-ups) or 500 uploads per step, in time order
// - the page: start, then steps until done, a busy answer asked again
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearDriveTokenMemory, encrypt } from "../worker/drive";
import { BACKUP_COLLECTIONS, MAX_PIECES, PAGE_SIZE, PIECE_TTL_SECONDS, STEP_PAGES, growColumns, runAutoBackupStep } from "../worker/backup";
import { fromFields } from "../worker/firestore";
import { postWithRetry, runSteps } from "../src/steps";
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

// ================================================================ R37
void clearDriveTokenMemory;
files.set("main", { name: "志工服務平台", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false, createdTime: nextCreated(), size: 0 });
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), connectedEmail: "owner@example.org", folderId: "main", folderName: "志工服務平台" });
set("users/" + V1, { displayName: "一號", lastLoginAt: new Date("2026-12-01T00:00:00Z") });
set("users/" + V2, { displayName: "小華" });
const NON = "U" + "9".repeat(32);
set("users/" + NON, { displayName: "前志工" });
const pad = (n: number, w = 5) => String(n).padStart(w, "0");
const NOW = Date.now(), HOUR = 3600e3, DAY = 86400e3;
// 130 shifts whose IDs are not in time order, 2 sign-ups each (one by someone who is no longer a volunteer)
set("tasks/T1", { title: "淨灘", status: "published", kind: "fixed", location: "海邊" });
const SHIFTS = 130;
for (let i = 0; i < SHIFTS; i++) {
  const id = "S" + pad((i * 37) % SHIFTS, 4);
  set("shifts/" + id, { taskId: "T1", startAt: new Date(Date.UTC(2026, 10, 1, 1) + i * DAY / 2), durationHours: 2, capacity: 5, registeredCount: 2, waitlistCount: 0, status: "open" });
  set("registrations/" + id + "__" + V2, { shiftId: id, taskId: "T1", volunteerSub: V2, status: "active", attendance: "present", serviceHours: 2, realName: "王小華", registeredAt: new Date("2026-10-01T00:00:00Z") });
  set("registrations/" + id + "__" + NON, { shiftId: id, taskId: "T1", volunteerSub: NON, status: "active", attendance: null, realName: "前志工", registeredAt: new Date("2026-10-01T00:00:00Z") });
}
// 1,000 more sign-ups on one big flexible-style shift, the last ones with a field the others do not have
set("shifts/BIG", { taskId: "T1", startAt: new Date("2027-03-01T01:00:00Z"), durationHours: 1, registeredCount: 1000, waitlistCount: 0, status: "open", flexible: true });
for (let i = 0; i < 1000; i++) {
  const fields: Record<string, any> = { shiftId: "BIG", taskId: "T1", volunteerSub: "U" + pad(i, 32), status: "active", realName: "臨時" + i };
  if (i >= 990) fields.zzLateField = "late-" + i;
  set("registrations/BIG__U" + pad(i, 32), fields);
}
// 600 uploads whose IDs are not in time order
for (let i = 0; i < 600; i++) {
  set("photoUploads/P" + pad((i * 7) % 600, 4), { fileName: "IMG_" + i + ".jpg", kind: "photo", sizeBytes: 1048576, date: "2026-11-20", uploaderName: "王小華", uploaderCode: "V002", status: "completed", uploadedAt: new Date(Date.UTC(2026, 10, 20) + i * 60_000) });
}
// 1,050 audit entries in the last year, 520 of them at exactly the same moment
const SAME = new Date(NOW - 10 * DAY);
for (let i = 0; i < 1050; i++) set("auditLogs/A" + pad(i), { action: "shift_update", actorSub: SUPER, target: "shifts/S0001", createdAt: i < 520 ? SAME : new Date(NOW - 20 * DAY - i * HOUR) });
set("auditLogs/OLD", { action: "task_update", actorSub: SUPER, target: "tasks/T1", createdAt: new Date(NOW - 400 * DAY) });
const total = (prefix: string) => [...store.keys()].filter(k => k.startsWith(prefix + "/") && k.split("/").length === 2).length;
const backupDocs = () => BACKUP_COLLECTIONS.reduce((n, c) => n + total(c.id) - (c.id === "system" && store.has("system/backupStatus") ? 1 : 0), 0);

// ---------------------------------------------------------------- manual backup in steps
const startBody = await J(post(SUPER, "/api/admin/backup/manual/start"));
const job = startBody.body.job;
const steps: Array<{ status: number; queries: number; docs: number; sub: number; body: any }> = [];
for (let i = 0; i < 100; i++) {
  const r = await J(post(SUPER, "/api/admin/backup/manual/step", { job }));
  steps.push({ status: r.status, queries: runQueries, docs: docsRead, sub, body: r.body });
  if (r.status !== 200 || r.body.done) break;
}
const jobState = () => JSON.parse(String(fromFields(store.get("batchJobs/backupManual")?.fields).state));
const pieces: string[] = jobState().pieces;
check("[backup] every step reads at most 2 pages of 500 documents (1,000) and stays small", steps.every(s => s.status === 200 && s.queries <= STEP_PAGES && s.docs <= STEP_PAGES * PAGE_SIZE && s.sub <= 6) &&
  STEP_PAGES === 2 && PAGE_SIZE === 500, steps.map(s => [s.status, s.queries, s.docs, s.sub]));
check("[backup] one KV part per step, kept 2 hours, at most 30 parts", pieces.length === steps.length && pieces.every(k => kv.get(k)?.ttl === PIECE_TTL_SECONDS && /^backup:v1:/.test(k)) &&
  PIECE_TTL_SECONDS === 7200 && pieces.length <= MAX_PIECES && MAX_PIECES === 30, { n: pieces.length, ttl: pieces.map(k => kv.get(k)?.ttl) });
const docsBefore = backupDocs();
const fin = await J(post(SUPER, "/api/admin/backup/manual/finish", { job }));
const saved = [...files.values()].filter(f => f.appProperties?.vfsBackup === "manual").pop()!;
const file = JSON.parse(saved.content!);
const pieceText = pieces.map(k => new TextDecoder().decode(kv.get(k)!.value)).join("");
check("[backup] the file is exactly header + the parts in order + counts (nothing parsed or rewritten)", fin.status === 200 &&
  saved.content!.includes(',"collections":{' + pieceText + '},"counts":') && saved.content!.startsWith('{"format":"volunteer-flow-sync-backup","version":1,"kind":"manual"'), fin.body);
const ids = BACKUP_COLLECTIONS.flatMap(c => file.collections[c.id].map((d: any) => c.id + "/" + d.id));
check("[backup] every document once, counts right (3,000+ documents)", ids.length === new Set(ids).size && ids.length === docsBefore && docsBefore > 3000 &&
  BACKUP_COLLECTIONS.every(c => file.counts[c.id] === file.collections[c.id].length), { ids: ids.length, docsBefore });
check("[backup] the job is finished: no more steps for it", (await J(post(SUPER, "/api/admin/backup/manual/step", { job }))).body.error === "BACKUP_JOB_INVALID" && jobState().result === "ok");
check("[backup] saving the file stays within the free plan's 50 subrequests", fin.status === 200 && sub <= 20, sub);

// a part missing (not yet visible in this Cloudflare location, or expired): 503, the job is kept, a retry works
const j2 = (await J(post(SUPER, "/api/admin/backup/manual/start"))).body.job;
for (let i = 0; i < 100; i++) { const r = await J(post(SUPER, "/api/admin/backup/manual/step", { job: j2 })); if (r.body.done) break; }
const p2 = jobState().pieces[1];
const kept = kv.get(p2)!; kv.delete(p2);
let f2 = await J(post(SUPER, "/api/admin/backup/manual/finish", { job: j2 }));
check("[backup] a missing part -> 503 BACKUP_TEMP_MISSING, the job is kept", f2.status === 503 && f2.body.error === "BACKUP_TEMP_MISSING" && !jobState().result, f2);
kv.set(p2, kept);
f2 = await J(post(SUPER, "/api/admin/backup/manual/finish", { job: j2 }));
check("[backup] trying again once the part is there -> saved", f2.status === 200 && jobState().result === "ok", f2.body);

// two steps at the same moment: one counts, the other is told to try again; nothing read twice
const j3 = (await J(post(SUPER, "/api/admin/backup/manual/start"))).body.job;
const pair = await Promise.all([J(post(SUPER, "/api/admin/backup/manual/step", { job: j3 })), J(post(SUPER, "/api/admin/backup/manual/step", { job: j3 }))]);
check("[backup] two steps at once: one 200, one 409 BUSY_TRY_AGAIN", pair.map(r => r.status).sort().join() === "200,409" && pair.some(r => r.body.error === "BUSY_TRY_AGAIN"), pair);
for (let i = 0; i < 100; i++) { const r = await J(post(SUPER, "/api/admin/backup/manual/step", { job: j3 })); if (r.body.done) break; }
const f3 = await J(post(SUPER, "/api/admin/backup/manual/finish", { job: j3 }));
const file3 = JSON.parse([...files.values()].filter(f => f.appProperties?.vfsBackup === "manual").pop()!.content!);
const ids3 = BACKUP_COLLECTIONS.flatMap(c => file3.collections[c.id].map((d: any) => c.id + "/" + d.id));
check("[backup] after the race the file still has every document once", f3.status === 200 && ids3.length === new Set(ids3).size && file3.counts.registrations === total("registrations"), ids3.length);

// no KV -> cannot start
const savedKv = env.VFS_CACHE; env.VFS_CACHE = undefined;
check("[backup] without Workers KV -> 503 BACKUP_STORAGE_UNAVAILABLE (nothing started)", (await J(post(SUPER, "/api/admin/backup/manual/start"))).body.error === "BACKUP_STORAGE_UNAVAILABLE");
env.VFS_CACHE = savedKv;

// ---------------------------------------------------------------- automatic backup: one step per scheduled run
const statusDoc2 = () => fromFields(store.get("system/backupStatus")?.fields);
const autoJob = () => JSON.parse(String(fromFields(store.get("batchJobs/backupAuto")?.fields).state));
const sunday = (y: number, m: number, d: number, minute: number) => new Date(Date.UTC(y, m, d, 19, minute)); // Saturday UTC
let runs: any[] = [];
for (let minute = 0; minute <= 58; minute += 2) { runs.push(await runAutoBackupStep(env, sunday(2026, 9, 3, minute))); if (runs[runs.length - 1].stage === "saved") break; }
const readRuns = runs.filter(r => r.stage === "read").length;
check("[auto] one part per run, the run after the last part saves the file, all before 03:58", runs[runs.length - 1].stage === "saved" && readRuns === autoJob().pieces.length &&
  runs.length === readRuns + 1 && runs.length <= 30 && statusDoc2().autoOk === true, runs.map(r => r.stage));
check("[auto] the file of that Sunday is named with its start time", [...files.values()].some(f => f.appProperties?.vfsBackup === "auto" && f.name === "備份-自動-2026-10-04-0300.json"));
// R55 (D-096): Monday's runs (cron "*/2 19 * * SUN") only read the job when Sunday's backup succeeded
const monday = (y: number, m: number, d: number, minute: number) => new Date(Date.UTC(y, m, d, 19, minute)); // Sunday UTC = Monday 03:00 Taiwan
const autoFiles = () => [...files.values()].filter(f => f.appProperties?.vfsBackup === "auto" && !f.trashed).length;
const beforeMonday = autoFiles();
const mondayRuns = [await runAutoBackupStep(env, monday(2026, 9, 4, 0)), await runAutoBackupStep(env, monday(2026, 9, 4, 2))];
check("[R55] Sunday succeeded -> Monday's runs do nothing (no new job, no file)", mondayRuns.every(r => r.stage === "not-needed" && r.ok) && autoFiles() === beforeMonday && autoJob().key === "2026-10-04", mondayRuns);

// time runs out: started at 03:56, not all read by the 03:58 run -> failed, reminder
runs = [await runAutoBackupStep(env, sunday(2026, 9, 10, 56)), await runAutoBackupStep(env, sunday(2026, 9, 10, 58))];
check("[auto] not all read by the last run (03:58) -> recorded as failed (BACKUP_TOO_LARGE), no file", runs[0].stage === "read" && runs[1].stage === "failed" && runs[1].error === "BACKUP_TOO_LARGE" &&
  statusDoc2().autoOk === false && statusDoc2().autoError === "BACKUP_TOO_LARGE" && ![...files.values()].some(f => f.name.includes("2026-10-11")), runs);
check("[auto] after a failure the remaining runs of that day do nothing", (await runAutoBackupStep(env, sunday(2026, 9, 10, 58))).stage === "skipped");
// R55 (D-096): Sunday failed -> Monday 03:00～03:58 tries again and succeeds
runs = [];
for (let minute = 0; minute <= 58; minute += 2) { runs.push(await runAutoBackupStep(env, monday(2026, 9, 11, minute))); if (runs[runs.length - 1].stage === "saved") break; }
check("[R55] Sunday failed -> Monday's runs make the backup (file of Monday, status ok, no reminder)", runs[runs.length - 1].stage === "saved" && statusDoc2().autoOk === true &&
  [...files.values()].some(f => f.name === "備份-自動-2026-10-12-0300.json") && autoJob().key === "2026-10-12", runs.map(r => r.stage));
check("[R55] …and the rest of Monday's runs do nothing", (await runAutoBackupStep(env, monday(2026, 9, 11, 58))).stage === "skipped");

// runs missed: an earlier week left unfinished is recorded when the next week starts
await runAutoBackupStep(env, sunday(2026, 9, 17, 0));
const first2 = await runAutoBackupStep(env, sunday(2026, 9, 24, 0));
check("[auto] an unfinished earlier week -> recorded as BACKUP_INCOMPLETE when the next week starts", first2.stage === "read" && statusDoc2().autoError === "BACKUP_INCOMPLETE" &&
  statusDoc2().autoAt === sunday(2026, 9, 17, 0).toISOString() && autoJob().key === "2026-10-25", { first2, at: statusDoc2().autoAt, err: statusDoc2().autoError });
// a part not visible yet at the saving run -> waits for the next run
for (let minute = 2; minute <= 56; minute += 2) { const r = await runAutoBackupStep(env, sunday(2026, 9, 24, minute)); if (autoJob().done) break; void r; }
const missing = autoJob().pieces[0]; const keep = kv.get(missing)!; kv.delete(missing);
const waitRun = await runAutoBackupStep(env, sunday(2026, 9, 24, 56));
kv.set(missing, keep);
const saveRun = await runAutoBackupStep(env, sunday(2026, 9, 24, 58));
check("[auto] a part not there yet -> that run waits (BACKUP_TEMP_MISSING), the next one saves", waitRun.stage === "waiting" && waitRun.error === "BACKUP_TEMP_MISSING" &&
  saveRun.stage === "saved" && statusDoc2().autoOk === true, { waitRun, saveRun });
// two runs at the same moment (a slow run still going when the next one starts)
await runAutoBackupStep(env, sunday(2026, 9, 31, 0));
const twin = await Promise.all([runAutoBackupStep(env, sunday(2026, 9, 31, 2)), runAutoBackupStep(env, sunday(2026, 9, 31, 2))]);
check("[auto] two runs at once: one reads, the other leaves it (busy)", twin.map(r => r.stage).sort().join() === "busy,read", twin);
// the status page knows a backup is running today
set("batchJobs/backupAuto", { state: JSON.stringify({ ...autoJob(), key: new Date(Date.now() + 8 * HOUR).toISOString().slice(0, 10), result: undefined }) });
check("[auto] status: this week's backup still running (Sunday 03:00～04:00)", (await J(get(SUPER, "/api/admin/backup/status"))).body.auto.running === true);
store.delete("batchJobs/backupAuto");

// ---------------------------------------------------------------- 系統紀錄 spreadsheet in steps
const logStart = await J(post(SUPER, "/api/admin/backup/sheet/start"));
const logSteps: Array<{ status: number; queries: number; docs: number; sub: number; label: string }> = [];
let logEnd: any = null;
for (let i = 0; i < 200; i++) {
  const r = await J(post(SUPER, "/api/admin/backup/sheet/step", { job: logStart.body.job }));
  logSteps.push({ status: r.status, queries: runQueries, docs: docsRead, sub, label: r.body.label });
  if (r.status !== 200 || r.body.done) { logEnd = r; break; }
}
const logBook = books.get(logStart.body.url.split("/d/")[1].split("/")[0])!;
const logTab = (t: string) => logBook.find(s => s.title === t)!.values;
check("[log] every step reads one page (at most 500 documents) and stays small", logSteps.every(s => s.status === 200 && s.queries <= 1 && s.docs <= PAGE_SIZE && s.sub <= 8) && logEnd?.body.done === true,
  logSteps.map(s => [s.status, s.queries, s.docs, s.sub]));
const regs = logTab("登記");
const lateCol = regs[0].indexOf("zzLateField");
// pages in document-name order: BIG__… (page 1 without the late field, page 2 with it), then S…__… (more fields)
check("[log] fields first seen on later pages are added at the end, in the order met; earlier rows leave them empty",
  JSON.stringify(regs[0].slice(lateCol)) === JSON.stringify(["zzLateField", "出席（attendance）", "registeredAt", "服務時數（serviceHours）"]) && lateCol === 6 &&
  regs.slice(1).filter(r => r[lateCol]).length === 10 && regs.slice(1, 501).every(r => r.length === lateCol) && regs.length === total("registrations") + 1,
  { lateCol, header: regs[0].slice(-5), rows: regs.length, lens: [...new Set(regs.slice(1, 501).map(r => r.length))], late: regs.filter(r => r[lateCol]).length });
const audit = logTab("操作紀錄").slice(1);
const auditTargets = audit.map(r => String(r[0]));
// (counted before the sync's own entry is written at its end)
const inYear = [...store.entries()].filter(([k, d]) => k.startsWith("auditLogs/") && d.fields.action.stringValue !== "system_log_sync" && Date.parse(d.fields.createdAt.timestampValue) >= NOW - 365 * DAY).length;
const sameRows = audit.filter(r => r[0] === audit[audit.length - 1 - 529]?.[0]).length;
check("[log] 操作紀錄: the last 12 months only, newest first, in pages of 500 (520 at the same moment, none twice or lost)",
  audit.length === logEnd.body.auditCount && audit.length === inYear && inYear === 1050 + 3 && auditTargets.every((t, i) => i === 0 || auditTargets[i - 1] >= t) &&
  audit.filter(r => r[0] === audit.find(x => String(x[3]).includes("班次"))?.[0]).length >= 520, { n: audit.length, inYear, sameRows, first: audit.slice(0, 2) });
const auditQuery = queryLog.length ? null : null; void auditQuery;
check("[log] columns: on a single page the known fields come first, later fields are added at the end", JSON.stringify(growColumns([], [{ fields: { b: { stringValue: "" }, status: { stringValue: "" }, a: { stringValue: "" } } }])) === JSON.stringify(["status", "a", "b"]) &&
  JSON.stringify(growColumns(["status", "a", "b"], [{ fields: { c: { stringValue: "" }, a: { stringValue: "" } } }])) === JSON.stringify(["status", "a", "b", "c"]));
check("[log] a wrong job -> 409 SYNC_JOB_INVALID", (await J(post(SUPER, "/api/admin/backup/sheet/step", { job: "nope" }))).body.error === "SYNC_JOB_INVALID");
// the audit pages ask Firestore in time order with the document name as tie-break (a single-field index is enough)
const s4 = await J(post(SUPER, "/api/admin/backup/sheet/start"));
let auditQ: any = null;
for (let i = 0; i < 200; i++) {
  const r = await J(post(SUPER, "/api/admin/backup/sheet/step", { job: s4.body.job }));
  const q = queryLog.find(x => x.coll === "auditLogs" && x.q.startAt);
  if (q) auditQ = q.q;
  if (r.body.done) break;
}
check("[log] audit query: createdAt then __name__, newest first, cursor [time, document]", !!auditQ && JSON.stringify(auditQ.orderBy.map((o: any) => [o.field.fieldPath, o.direction])) === JSON.stringify([["createdAt", "DESCENDING"], ["__name__", "DESCENDING"]]) &&
  auditQ.startAt.values.length === 2 && !!auditQ.startAt.values[0].timestampValue && auditQ.startAt.values[1].referenceValue.includes("/auditLogs/"), auditQ);

// ---------------------------------------------------------------- 資料報表 in steps
set("volunteers/" + V2, { status: "active", realName: "王小華", volunteerCode: "V002", approvedAt: new Date("2026-10-01T00:00:00Z") });
const rStart = await J(post(ADM, "/api/admin/reports/sheets/start"));
const rSteps: Array<{ status: number; regQueries: number; sub: number; body: any }> = [];
for (let i = 0; i < 50; i++) {
  const r = await J(post(ADM, "/api/admin/reports/sheets/step", { job: rStart.body.job }));
  rSteps.push({ status: r.status, regQueries: queryLog.filter(x => x.coll === "registrations").length, sub, body: r.body });
  if (r.status !== 200 || r.body.done) break;
}
const rBook = books.get(rStart.body.url.split("/d/")[1].split("/")[0])!;
const rTab = (t: string) => rBook.find(s => s.title === t)!.values;
const shiftCount = total("shifts");
check("[report] steps: shifts 60 at a time (3), uploads 500 at a time (2), then the summary", rStart.status === 200 && rSteps.length === Math.ceil((shiftCount + 1) / 60) + 2 + 1 &&
  rSteps.every(s => s.status === 200) && rSteps[rSteps.length - 1].body.done === true, rSteps.map(s => [s.status, s.body.phase, s.body.done]));
check("[report] each step stays small (sign-ups read with shiftId IN, at most 2 queries; subrequests <= 14, also with 1,000 people on one shift)", rSteps.every(s => s.regQueries <= 2 && s.sub <= 14), rSteps.map(s => [s.regQueries, s.sub]));
const shiftDates = rTab("任務班次").slice(1).map(r => String(r[0]) + " " + String(r[1]));
check("[report] 任務班次: every shift once, in start-time order", shiftDates.length === shiftCount && shiftDates.every((d, i) => i === 0 || shiftDates[i - 1] <= d), shiftDates.slice(0, 3));
const regDates = rTab("登記紀錄").slice(1).map(r => String(r[0]) + " " + String(r[1]));
check("[report] 登記紀錄: every sign-up once, in the order of the shifts' start times", regDates.length === total("registrations") && regDates.every((d, i) => i === 0 || regDates[i - 1] <= d), regDates.length);
check("[report] someone who is no longer a volunteer: the name saved at sign-up and the LINE name", rTab("登記紀錄").some(r => r[8] === "前志工" && r[9] === "前志工"));
const photoTimes = rTab("照片上傳").slice(1).map(r => String(r[7]));
check("[report] 照片上傳: 600 uploads in upload-time order", photoTimes.length === 600 && photoTimes.every((t, i) => i === 0 || photoTimes[i - 1] <= t));
const v2row = rTab("志工名冊").find(r => r[0] === "王小華")!;
check("[report] 志工名冊 and 服務時數 add up across the steps", v2row && v2row[6] === SHIFTS && v2row[7] === SHIFTS * 2 &&
  rTab("服務時數").slice(1).reduce((n, r) => n + Number(r[3]), 0) === SHIFTS, { v2row, hours: rTab("服務時數").slice(1) });
check("[report] the result says how many of each", rSteps[rSteps.length - 1].body.counts.registrations === total("registrations") && rSteps[rSteps.length - 1].body.counts.shifts === shiftCount &&
  rSteps[rSteps.length - 1].body.counts.photos === 600, rSteps[rSteps.length - 1].body);
// starting again half-way: the old job cannot continue, the tabs are emptied first (nothing twice)
const a1 = await J(post(ADM, "/api/admin/reports/sheets/start"));
await J(post(ADM, "/api/admin/reports/sheets/step", { job: a1.body.job }));
const a2 = await J(post(ADM, "/api/admin/reports/sheets/start"));
check("[report] a new start replaces the unfinished sync", (await J(post(ADM, "/api/admin/reports/sheets/step", { job: a1.body.job }))).body.error === "SYNC_JOB_INVALID");
for (let i = 0; i < 50; i++) { const r = await J(post(ADM, "/api/admin/reports/sheets/step", { job: a2.body.job })); if (r.body.done) break; }
check("[report] after starting again every row is there once", rTab("登記紀錄").length === total("registrations") + 1 && rTab("任務班次").length === shiftCount + 1);
check("[report] only the admin who started can continue; volunteers cannot", (await J(post(SUPER, "/api/admin/reports/sheets/step", { job: a2.body.job }))).body.error === "SYNC_JOB_INVALID" &&
  (await post(V1, "/api/admin/reports/sheets/step", { job: a2.body.job })).status === 403);
check("[report] the old one-request sync route is gone", (await post(ADM, "/api/admin/reports/sheets/sync")).status === 404);

// ---------------------------------------------------------------- the page: steps and "try again" answers
const realFetch = (globalThis as any).fetch;
let calls = 0;
(globalThis as any).fetch = async () => { calls++; return calls <= 2 ? new Response(JSON.stringify({ error: "BUSY_TRY_AGAIN" }), { status: 409 }) : new Response(JSON.stringify({ ok: true }), { status: 200 }); };
const retried = await postWithRetry("/x", "c", {}, 1);
check("[page] a busy answer is asked again (up to 3 times)", retried.ok === true && calls === 3, calls);
calls = 0;
(globalThis as any).fetch = async () => { calls++; return new Response(JSON.stringify({ error: "BUSY_TRY_AGAIN" }), { status: 409 }); };
let gaveUp = "";
try { await postWithRetry("/x", "c", {}, 1); } catch (e) { gaveUp = (e as Error).message; }
check("[page] still busy after 3 more tries -> the error is shown", gaveUp === "BUSY_TRY_AGAIN" && calls === 4, calls);
calls = 0;
(globalThis as any).fetch = async () => { calls++; return new Response(JSON.stringify(calls === 3 ? { done: true } : { done: false }), { status: 200 }); };
const seen: any[] = [];
const last = await runSteps("/step", "c", "job", a => seen.push(a));
check("[page] steps are asked until one says done", last.done === true && seen.length === 3 && calls === 3);
(globalThis as any).fetch = async () => new Response(JSON.stringify({ error: "SYNC_JOB_INVALID" }), { status: 409 });
let stopped = "";
try { await runSteps("/step", "c", "job", () => {}); } catch (e) { stopped = (e as Error).message; }
check("[page] other errors stop at once", stopped === "SYNC_JOB_INVALID");
(globalThis as any).fetch = realFetch;
const panel = readFileSync(join(root, "src", "SystemBackup.tsx"), "utf8"), reportsPage = readFileSync(join(root, "src", "Reports.tsx"), "utf8");
check("[page] backup, system log and report use the steps", panel.includes('runSteps("/api/admin/backup/manual/step"') && panel.includes('postWithRetry("/api/admin/backup/manual/finish"') &&
  panel.includes('runSteps("/api/admin/backup/sheet/step"') && reportsPage.includes('runSteps("/api/admin/reports/sheets/step"'));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
