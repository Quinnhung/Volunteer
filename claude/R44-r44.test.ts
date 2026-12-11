// R44 (2026-12-11, D-085): 從備份補回 — putting a JSON backup back into the database.
// - a real backup (made by the R37 manual backup) read as the page reads it (format, version, the counts at its end)
// - check: compares every document (same / different / missing), writes nothing
// - missing: writes only what the database does not have; an emptied database comes back exactly as it was (except
//   the documents that exist again, e.g. the owner's account), what was changed since the backup stays as it is,
//   a second run writes nothing; one audit entry per batch that wrote something
// - worked out again: photo summaries, the present sign-ups' year (system/rosterIndex is never restored), 志工名冊
//   totals and the public texts in KV
// - batches: 200 documents or 400 KB, a large document alone; each request within the free plan's outside calls
// - who and what: super admin only, Origin and CSRF, 16 kinds of data, document IDs and Firestore values checked,
//   a refused value writes nothing, two pages at once, the 2 MiB body limit
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encrypt } from "../worker/drive";
import { BACKUP_COLLECTIONS } from "../worker/backup";
import { fromFields } from "../worker/firestore";
import { RESTORE_DOCS_MAX, canonical } from "../worker/restore";
import { RESTORE_BODY_LIMIT, bodyLimitFor } from "../worker/body";
import { BATCH_BYTES, BATCH_DOCS, BackupFileError, DOC_BYTES_MAX, RESTORE_COLLECTIONS, batchesOf, labeller, parseBackup, runRestore, taipeiStamp } from "../src/restore";
import type { BackupFile } from "../src/restore";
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
let lineClaims: any = {}; let sub = 0; const commits: number[] = []; let slowReads = false;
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
  if (url === BASE + ":batchGet") {
    // R44: read now, answer a moment later — two requests at once both see the database before either writes
    const answer = body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; });
    if (slowReads) await new Promise(r => setTimeout(r, 20));
    return res(200, answer);
  }
  if (url === BASE + ":commit") {
    commits.push(body.writes.length);
    // R44: Firestore refusing a value (a backup file changed by hand)
    if (JSON.stringify(body.writes).includes('"__reject__"')) return err(400, "INVALID_ARGUMENT");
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

// ================================================================ R44 data: every kind a backup holds
const read = (path: string) => readFileSync(join(root, path), "utf8");
files.set("main", { name: "志工服務平台", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false, createdTime: nextCreated(), size: 0 });
set("systemIntegrations/googleDrive", { status: "connected", refreshTokenEncrypted: await encrypt(env, "refresh-1"), connectedEmail: "owner@example.org", folderId: "main", folderName: "志工服務平台" });
const pad = (n: number, w = 4) => String(n).padStart(w, "0");
const NOW = Date.now(), DAY = 86400e3;
const Y = String(new Date(NOW + 8 * 3600e3).getUTCFullYear());
set("admins/" + SUPER, { role: "super_admin", status: "active", title: "隊長" });
set("users/" + SUPER, { displayName: "Quinn", lastLoginAt: new Date(NOW - DAY) });
set("users/" + V1, { displayName: "一號" });
set("users/" + V2, { displayName: "小華" });
const APPLICANT = "U" + "7".repeat(32);
set("users/" + APPLICANT, { displayName: "申請人" });
set("volunteerApplications/" + APPLICANT, { realName: "林申請", status: "rejected", appliedAt: new Date(NOW - 9 * DAY), rejectCount: 1 });
set("tasks/T1", { title: "淨灘", status: "published", kind: "fixed", location: "海邊", createdAt: new Date(NOW - 30 * DAY) });
set("tasks/T2", { title: "增能課程", status: "published", kind: "training", createdAt: new Date(NOW - 20 * DAY) });
set("tasks/T3", { title: "年終活動", status: "draft", kind: "event", createdAt: new Date(NOW - 10 * DAY) });
// 3 shifts with 150 sign-ups each: 450 sign-ups, more than two batches
const PEOPLE = 150;
const shiftStart = (i: number) => new Date(NOW - (i + 2) * DAY);
for (let i = 0; i < 3; i++) {
  set("shifts/S" + i, { taskId: "T" + (i + 1), startAt: shiftStart(i), endAt: new Date(shiftStart(i).getTime() + 2 * 3600e3), durationHours: 2, capacity: PEOPLE, registeredCount: PEOPLE, waitlistCount: 0, status: "open" });
  for (let k = 0; k < PEOPLE; k++) {
    const who = k === 0 ? V2 : "U" + pad(k, 32);
    const present = k % 3 !== 2;
    set("registrations/S" + i + "__" + who, { shiftId: "S" + i, taskId: "T" + (i + 1), volunteerSub: who, realName: k === 0 ? "王小華" : "臨時" + k, status: "active", source: "volunteer",
      registeredAt: new Date(NOW - 40 * DAY), attendance: present ? "present" : null, serviceHours: present && i < 2 ? 2 : null,
      presentYear: present ? String(new Date(shiftStart(i).getTime() + 8 * 3600e3).getUTCFullYear()) : null, presentKind: present ? ["fixed", "training", "event"][i] : null });
  }
}
set("announcements/A1", { title: "歡迎", body: "<p>大家好</p>", status: "published", audience: "public", pinned: true, publishedAt: new Date(NOW - 5 * DAY) });
for (let i = 0; i < 5; i++) set("photoUploads/P" + i, { fileName: "IMG_" + i + ".jpg", originalFileName: "原始_" + i + ".jpg", kind: "photo", sizeBytes: 1048576 + i, date: "2026-11-20", uploadedBy: V2, status: "completed", uploadedAt: new Date(NOW - 3 * DAY + i) });
set("photoStats/summary", { days: 1 });
set("driveFolders/2026-11-20", { folderId: "folder-20" });
set("issueReports/I1", { category: "bug", message: "按鈕沒反應", status: "open", createdAt: new Date(NOW - 2 * DAY) });
set("system/siteSettings", { siteName: "志工服務平台", theme: "forest", privacyVersion: "2026-12-06-v1", privacySeq: 1 });
set("system/serviceImport", { enabled: false });
set("system/rosterIndex", { version: 1, doneAt: new Date(NOW - DAY) });
set("privacyNotices/2026-12-06-v1", { version: "2026-12-06-v1", seq: 1, html: "<p>個資告知</p>".repeat(200), createdAt: new Date(NOW - 5 * DAY) });
set("serviceHistory/" + V2, { years: JSON.stringify([{ year: "2025", presentCount: 3, totalHours: 6 }]) });
// an archived year's summary close to the largest a document can be (goes in a batch of its own)
set("archiveYears/2025", { year: "2025", status: "done", summary: JSON.stringify({ year: "2025", tasks: Array.from({ length: 11000 }, (_, i) => ({ id: "T" + i, title: "很長的任務名稱" + i, people: [["王小華", 2]] })) }) });
for (let i = 0; i < 3; i++) set("auditLogs/L" + i, { action: "task_create", actorSub: SUPER, target: "tasks/T" + (i + 1), createdAt: new Date(NOW - (10 - i) * DAY) });
// values of every kind Firestore has (documents made by hand in the console can have them)
store.set("system/bootstrap", { v: 1, ut: nextUT(), fields: {
  completedAt: { timestampValue: "2026-12-03T04:53:27.546282Z" }, completedBySub: { stringValue: SUPER }, ratio: { doubleValue: 0.5 },
  flags: { arrayValue: { values: [{ booleanValue: true }, { nullValue: null }, { integerValue: "7" }] } },
  note: { mapValue: { fields: { by: { stringValue: "console" }, nested: { mapValue: { fields: { deep: { integerValue: "1" } } } } } } },
  empty: { arrayValue: {} },
} });

const backedUp = (path: string) => BACKUP_COLLECTIONS.some(c => path.startsWith(c.id + "/") && path.split("/").length === 2) && path !== "system/backupStatus";
const snapshot = () => new Map([...store.entries()].filter(([p]) => backedUp(p)).map(([p, d]) => [p, canonical(d.fields)]));
const before = snapshot();
const rosterRow = async (sub: string) => { kv.delete("roster-totals:v2"); const r = await J(get(SUPER, "/api/admin/volunteer-roster")); const i = r.body.items?.find((x: any) => x.id === sub) ?? {}; return [i.presentCount, i.serviceHours, i.trainingCount, i.trainingHours, i.eventCount].join(","); };
const v2Before = await rosterRow(V2);

// ================================================================ 1. the backup file, read as the page reads it
const made = await manualBackup();
check("a manual backup is made (R37 steps) as the restore's source", made.finish?.status === 200, made.finish);
const afterBackup = snapshot();
const backupFile = [...files.values()].filter(f => f.appProperties?.vfsBackup === "manual").pop()!;
const text = backupFile.content!;
const file: BackupFile = parseBackup(text);
const kinds = file.groups.map(g => g.id);
check("the page reads it: 16 kinds in backup order, time and kind of backup", JSON.stringify(kinds) === JSON.stringify(BACKUP_COLLECTIONS.map(c => c.id)) && file.kind === "manual" &&
  !Number.isNaN(Date.parse(file.createdAt)) && file.unknown.length === 0, { kinds, kind: file.kind });
// (counted before the backup: making it adds its own audit entry, which is not in the file)
const inStore = (id: string) => [...before.keys()].filter(p => p.startsWith(id + "/")).length;
check("…every document is there (registrations 450, all the others) except system/rosterIndex, which is worked out again (R43)",
  file.groups.every(g => g.docs.length === inStore(g.id) - (g.id === "system" ? 1 : 0)) && file.groups.find(g => g.id === "registrations")!.docs.length === 3 * PEOPLE &&
  !file.groups.find(g => g.id === "system")!.docs.some(d => d.id === "rosterIndex"), file.groups.map(g => [g.id, g.docs.length, inStore(g.id)]));
check("the page's list of kinds is the backup's (ids and labels)", JSON.stringify(RESTORE_COLLECTIONS) === JSON.stringify(BACKUP_COLLECTIONS));

// the page's requests go to the Worker
let requests = 0, maxSub = 0, maxBody = 0;
const poster = async (body: Record<string, unknown>) => {
  requests++;
  const raw = JSON.stringify(body); maxBody = Math.max(maxBody, Buffer.byteLength(raw));
  const r = await J(call("POST", "/api/admin/restore/batch", H(SUPER), raw));
  maxSub = Math.max(maxSub, sub);
  if (r.status !== 200) throw new Error(r.body.error);
  return r.body;
};
const all = (f: BackupFile) => f.groups.map(group => ({ group, ids: null }));
const auditCount = () => [...store.values()].filter(d => d.fields.action?.stringValue === "restore_missing").length;

// ================================================================ 2. check on the unchanged database
commits.length = 0;
let progressSeen: Array<[number, number, string]> = [];
let result = await runRestore(file, all(file), "check", poster, (d, t, l) => progressSeen.push([d, t, l]));
const sum = (pick: (g: any) => number) => Object.values(result).reduce((n, g) => n + pick(g), 0);
check("check on the same data: everything the same, nothing missing or different", sum(g => g.same) === file.total && sum(g => g.missing.length) === 0 && sum(g => g.different.length) === 0,
  Object.entries(result).filter(([, g]) => g.missing.length || g.different.length));
check("…and nothing written (no commit, no audit entry)", commits.length === 0 && canonical([...snapshot()]) === canonical([...afterBackup]) && auditCount() === 0, commits);
const expectedBatches = file.groups.reduce((n, g) => n + batchesOf(g.docs).length, 0);
check("…one request per batch (registrations 450 -> 3; the large archived year alone); progress reported", requests === expectedBatches &&
  batchesOf(file.groups.find(g => g.id === "registrations")!.docs).length === 3 && progressSeen[progressSeen.length - 1][0] === expectedBatches, { requests, expectedBatches });
check("…each request well within the free plan's 50 outside calls; the largest body under 2 MiB", maxSub < 15 && maxBody < RESTORE_BODY_LIMIT && maxBody > 900_000, { maxSub, maxBody });

// ================================================================ 3. the database emptied, then rebuilt from the backup
for (const path of [...store.keys()]) if (backedUp(path) && path !== "admins/" + SUPER && path !== "users/" + SUPER) store.delete(path);
// the owner made super admin again in the Firebase console (without the title) and logged in again
store.set("admins/" + SUPER, { v: 1, ut: nextUT(), fields: { role: { stringValue: "super_admin" }, status: { stringValue: "active" } } });
kv.set("roster-totals:v2", { value: "{}", ttl: 600 });
kv.set("public:site:v1", { value: "{}" }); kv.set("public:news:v1", { value: "[]" });
result = await runRestore(file, all(file), "check", poster);
check("check on the emptied database: everything missing except the owner's account (same) and admin record (different)",
  sum(g => g.missing.length) === file.total - 2 && result.users.same === 1 && JSON.stringify(result.admins.different) === JSON.stringify([SUPER]), { missing: sum(g => g.missing.length), total: file.total, admins: result.admins });
commits.length = 0; requests = 0;
const picks = file.groups.map(group => ({ group, ids: new Set(result[group.id].missing) }));
const written = await runRestore(file, picks, "missing", poster);
check("補回: every missing document written, only those", sum.call(null, () => 0) === 0 && Object.values(written).reduce((n, g) => n + g.written.length, 0) === file.total - 2,
  Object.values(written).reduce((n, g) => n + g.written.length, 0));
// (without the audit entries the restore itself added)
const after = new Map([...snapshot()].filter(([p]) => store.get(p)?.fields.action?.stringValue !== "restore_missing"));
const changed = [...before.keys()].filter(p => after.get(p) !== before.get(p));
check("…the database is exactly as it was, field for field (also maps, arrays, doubles, nulls, 1 MB text), except the owner's admin record and system/rosterIndex",
  JSON.stringify(changed.sort()) === JSON.stringify(["admins/" + SUPER, "system/rosterIndex"].sort()) && [...after.keys()].every(p => before.has(p)), changed.slice(0, 10));
check("…the owner's admin record as it is now (existing data is never changed)", fromFields(store.get("admins/" + SUPER)?.fields).title === undefined && fromFields(store.get("admins/" + SUPER)?.fields).role === "super_admin");
check("…each write only adds (exists:false) and fits one commit", commits.every(n => n <= RESTORE_DOCS_MAX + 3));
check("…photo summaries are rebuilt (photoStats/summary deleted); 志工名冊 totals and public texts in KV cleared",
  !store.has("photoStats/summary") && !kv.has("roster-totals:v2") && !kv.has("public:site:v1") && !kv.has("public:news:v1"), [...kv.keys()]);
const restoreAudits = [...store.values()].filter(d => d.fields.action?.stringValue === "restore_missing").map(d => fromFields(d.fields));
check("…one audit entry per batch that wrote something, saying how many from which backup", restoreAudits.length === requests &&
  restoreAudits.every(a => a.actorSub === SUPER && String(a.targetName).startsWith("補回 ") && String(a.targetName).includes("手動備份") && String(a.target).startsWith("restore/")), restoreAudits.slice(0, 2));
check("志工名冊 after the rebuild: the same totals as before (system/rosterIndex made again by the roster)", (await rosterRow(V2)) === v2Before && fromFields(store.get("system/rosterIndex")?.fields).version === 1,
  { before: v2Before });
requests = 0; commits.length = 0;
result = await runRestore(file, all(file), "check", poster);
const again = await runRestore(file, file.groups.map(group => ({ group, ids: null })), "missing", poster);
check("running it again: nothing missing, nothing written, no new audit entries", sum(g => g.missing.length) === 0 &&
  Object.values(again).every(g => g.written.length === 0) && commits.length === 0 && auditCount() === restoreAudits.length);

// ================================================================ 4. some things deleted, some changed since the backup
for (const p of ["tasks/T3", "shifts/S2", "registrations/S2__" + V2, "registrations/S2__U" + pad(1, 32), "volunteers/" + V1]) store.delete(p);
store.set("tasks/T1", { ...store.get("tasks/T1")!, fields: { ...store.get("tasks/T1")!.fields, title: { stringValue: "淨灘（改過）" } } });
set("tasks/T9", { title: "備份之後才建立", status: "draft", kind: "fixed" });
result = await runRestore(file, all(file), "check", poster);
check("check: the deleted ones are missing, the changed one is different, the new one is not mentioned",
  JSON.stringify(result.tasks.missing) === JSON.stringify(["T3"]) && JSON.stringify(result.tasks.different) === JSON.stringify(["T1"]) &&
  JSON.stringify(result.shifts.missing) === JSON.stringify(["S2"]) && result.registrations.missing.length === 2 && JSON.stringify(result.volunteers.missing) === JSON.stringify([V1]), result.tasks);
const name = labeller(file);
const docOf = (g: string, id: string) => file.groups.find(x => x.id === g)!.docs.find(d => d.id === id)!;
check("the page names what is missing (task title, shift task and time, person and shift, volunteer and number)",
  name("tasks", docOf("tasks", "T3")) === "年終活動" && name("shifts", docOf("shifts", "S2")) === "年終活動 " + taipeiStamp(shiftStart(2).toISOString()) &&
  name("registrations", docOf("registrations", "S2__" + V2)) === "王小華／年終活動 " + taipeiStamp(shiftStart(2).toISOString()) &&
  name("volunteers", docOf("volunteers", V1)) === "=SUM(1,2)（V001）" && name("admins", docOf("admins", SUPER)) === "洪管理" && name("system", docOf("system", "siteSettings")) === "網站設定",
  [name("shifts", docOf("shifts", "S2")), name("registrations", docOf("registrations", "S2__" + V2))]);
const only = ["tasks", "shifts", "registrations"];
const partial = await runRestore(file, file.groups.filter(g => only.includes(g.id)).map(group => ({ group, ids: new Set(result[group.id].missing) })), "missing", poster);
check("補回 only the ticked kinds: the task, shift and sign-ups come back; the volunteer stays deleted",
  store.has("tasks/T3") && store.has("shifts/S2") && store.has("registrations/S2__" + V2) && !store.has("volunteers/" + V1) && partial.tasks.written.length === 1, partial);
check("…the changed task keeps its new title; the one made after the backup is still there",
  fromFields(store.get("tasks/T1")?.fields).title === "淨灘（改過）" && store.has("tasks/T9"));
const r2Audit = [...store.values()].filter(d => d.fields.action?.stringValue === "restore_missing").map(d => fromFields(d.fields)).filter(a => a.target === "restore/tasks").pop();
check("…its audit entry: 補回 1 筆（備份時間 手動備份）", String(r2Audit?.targetName) === "補回 1 筆（" + taipeiStamp(file.createdAt).replace(/\//g, "-") + " 手動備份）", r2Audit);

// a present sign-up written before R43 (no year): the roster has to give it one
store.delete("registrations/S0__U" + pad(3, 32));
const legacy = { id: "S0__U" + pad(3, 32), fields: { ...docOf("registrations", "S0__U" + pad(3, 32)).fields } as Record<string, unknown> };
delete legacy.fields.presentYear; delete legacy.fields.presentKind;
check("system/rosterIndex is there before", store.has("system/rosterIndex"));
let r = await J(post(SUPER, "/api/admin/restore/batch", { mode: "missing", collection: "registrations", docs: [legacy] }));
check("a present sign-up without its year (from a backup made before R43) -> written, and system/rosterIndex deleted so the roster gives it one",
  r.status === 200 && r.body.written.length === 1 && !store.has("system/rosterIndex"), r.body);

// ================================================================ 5. who may, and what is accepted
const T = file.groups.find(g => g.id === "tasks")!.docs[0];
const asAdmin = await J(post(ADM, "/api/admin/restore/batch", { mode: "check", collection: "tasks", docs: [T] }));
check("only a super admin: an admin -> 403, a volunteer -> 403, not logged in -> 401", asAdmin.status === 403 &&
  (await post(V1, "/api/admin/restore/batch", { mode: "check", collection: "tasks", docs: [T] })).status === 403 &&
  (await call("POST", "/api/admin/restore/batch", { Origin: ORIGIN, "Content-Type": "application/json" }, "{}")).status === 401);
check("Origin and CSRF are checked; GET -> 405", (await post(SUPER, "/api/admin/restore/batch", { mode: "check", collection: "tasks", docs: [T] }, "https://evil.example")).status === 403 &&
  (await call("POST", "/api/admin/restore/batch", { Cookie: acct[SUPER].ck, Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ mode: "check", collection: "tasks", docs: [T] }))).status === 403 &&
  (await get(SUPER, "/api/admin/restore/batch")).status === 405);
const bad = async (body: Record<string, unknown>) => (await J(post(SUPER, "/api/admin/restore/batch", body))).body.error;
const doc = (id: string, fields: Record<string, unknown> = { title: { stringValue: "x" } }) => ({ id, fields });
const writesBefore = commits.length;
check("only the 16 kinds of a backup (sessions, systemIntegrations -> refused)", (await bad({ mode: "missing", collection: "sessions", docs: [doc("s1")] })) === "RESTORE_COLLECTION" &&
  (await bad({ mode: "missing", collection: "systemIntegrations", docs: [doc("googleDrive")] })) === "RESTORE_COLLECTION");
check("never: system/backupStatus and system/rosterIndex", (await bad({ mode: "missing", collection: "system", docs: [doc("backupStatus")] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "system", docs: [doc("rosterIndex")] })) === "RESTORE_INVALID");
check("document IDs: no slash, no __x__, not twice in one batch; 1～300 documents", (await bad({ mode: "missing", collection: "tasks", docs: [doc("a/b")] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: [doc("__x__")] })) === "RESTORE_INVALID" && (await bad({ mode: "missing", collection: "tasks", docs: [doc("d1"), doc("d1")] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: [] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: Array.from({ length: RESTORE_DOCS_MAX + 1 }, (_, i) => doc("n" + i)) })) === "RESTORE_INVALID" &&
  (await bad({ mode: "overwrite", collection: "tasks", docs: [doc("d1")] })) === "RESTORE_INVALID");
check("values must be Firestore values: wrong type, two kinds, unknown kind, a reference to another project -> refused",
  (await bad({ mode: "missing", collection: "tasks", docs: [doc("v1", { title: { stringValue: 3 } })] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: [doc("v2", { title: { stringValue: "a", integerValue: "1" } })] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: [doc("v3", { title: { functionValue: "x" } })] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: [doc("v4", { ref: { referenceValue: "projects/other/databases/(default)/documents/x/y" } })] })) === "RESTORE_INVALID" &&
  (await bad({ mode: "missing", collection: "tasks", docs: [doc("v5", { n: { mapValue: { fields: { x: { integerValue: "1.5" } } } } })] })) === "RESTORE_INVALID");
check("…and nothing was written by any of those", commits.length === writesBefore && !store.has("tasks/v1") && !store.has("tasks/d1"));
r = await J(post(SUPER, "/api/admin/restore/batch", { mode: "missing", collection: "tasks", docs: [doc("ok1"), doc("ok2", { title: { stringValue: "__reject__" } })] }));
check("Firestore refusing a value -> 400 RESTORE_REJECTED, the whole batch unwritten", r.status === 400 && r.body.error === "RESTORE_REJECTED" && !store.has("tasks/ok1"), r);
// two pages putting back the same documents at the same moment: one writes, the other is told to ask again and then finds them
slowReads = true;
const pair = await Promise.all([1, 2].map(() => J(post(SUPER, "/api/admin/restore/batch", { mode: "missing", collection: "tasks", docs: [doc("p1"), doc("p2")] }))));
slowReads = false;
const winner = pair.find(x => x.status === 200), loser = pair.find(x => x.status !== 200);
const retried = await J(post(SUPER, "/api/admin/restore/batch", { mode: "missing", collection: "tasks", docs: [doc("p1"), doc("p2")] }));
check("two at once: one writes, the other gets 409 BUSY_TRY_AGAIN (the page asks again) and then finds them the same",
  winner?.body.written.length === 2 && loser?.status === 409 && loser.body.error === "BUSY_TRY_AGAIN" && retried.body.written.length === 0 && retried.body.same === 2, pair);
check("body limit for this path: 2 MiB (other JSON 256 KB)", bodyLimitFor("POST", "/api/admin/restore/batch") === RESTORE_BODY_LIMIT && RESTORE_BODY_LIMIT === 2 * 1024 * 1024 &&
  bodyLimitFor("POST", "/api/admin/restore/other") === 256 * 1024);
sub = 0;
const big = await worker.fetch(new Request(ORIGIN + "/api/admin/restore/batch", { method: "POST", headers: { ...H(SUPER), "Content-Length": String(RESTORE_BODY_LIMIT + 1) }, body: "{}" }), env);
check("…a body said to be larger -> 413 before anything is read", big.status === 413 && sub === 0);

// ================================================================ 6. the file: the page refuses what is not a complete backup
const fileError = (t: string) => { try { parseBackup(t); return "ok"; } catch (e) { return e instanceof BackupFileError ? e.message : "other"; } };
const data = JSON.parse(text);
check("not JSON, or another file -> RESTORE_FILE_INVALID", fileError("{oops") === "RESTORE_FILE_INVALID" && fileError(JSON.stringify({ hello: 1 })) === "RESTORE_FILE_INVALID" &&
  fileError(JSON.stringify({ ...data, collections: { tasks: [{ id: 1 }] } })) === "RESTORE_FILE_INVALID");
check("a file cut short -> refused (not JSON, or no counts at its end)", fileError(text.slice(0, Math.floor(text.length / 2))) === "RESTORE_FILE_INVALID" &&
  fileError(JSON.stringify({ ...data, counts: undefined })) === "RESTORE_FILE_INCOMPLETE");
check("counts that do not match -> RESTORE_FILE_INCOMPLETE; another version -> RESTORE_FILE_VERSION",
  fileError(JSON.stringify({ ...data, counts: { ...data.counts, tasks: data.counts.tasks + 1 } })) === "RESTORE_FILE_INCOMPLETE" &&
  fileError(JSON.stringify({ ...data, version: 2 })) === "RESTORE_FILE_VERSION");
const future = parseBackup(JSON.stringify({ ...data, collections: { ...data.collections, newKind: [] }, counts: { ...data.counts, newKind: 0 } }));
check("a kind this tool does not know is listed and left out", JSON.stringify(future.unknown) === JSON.stringify(["newKind"]) && future.groups.length === 16);
const small = Array.from({ length: 450 }, (_, i) => ({ id: "d" + i, fields: { t: { stringValue: "x" } } }));
check("batches: 200 documents at most", JSON.stringify(batchesOf(small).map(b => b.length)) === JSON.stringify([200, 200, 50]) && BATCH_DOCS === 200);
const sized = Array.from({ length: 5 }, (_, i) => ({ id: "s" + i, fields: { t: { stringValue: "x".repeat(150_000) } } }));
check("batches: 400 KB at most; a document larger than that goes alone; one too large to send is refused",
  JSON.stringify(batchesOf(sized).map(b => b.length)) === JSON.stringify([2, 2, 1]) && BATCH_BYTES === 400_000 &&
  JSON.stringify(batchesOf([{ id: "b", fields: { t: { stringValue: "x".repeat(500_000) } } }, ...sized.slice(0, 1)]).map(b => b.length)) === JSON.stringify([1, 1]) &&
  (() => { try { batchesOf([{ id: "h", fields: { t: { stringValue: "x".repeat(DOC_BYTES_MAX) } } }]); return false; } catch (e) { return (e as Error).message === "RESTORE_DOC_TOO_LARGE"; } })());

// ================================================================ 7. the page and the documents
const panel = read("src/RestorePanel.tsx"), backupPage = read("src/SystemBackup.tsx");
check("page: 從備份補回資料 inside 系統紀錄與備份, check first, tick kinds, ask before writing, roles warned",
  backupPage.includes("<RestorePanel csrfToken={csrfToken} disabled={busy} />") && panel.includes('runRestore(f, picks, mode, body => postWithRetry(PATH, csrfToken, body)') &&
  panel.includes("檢查（不會寫入）") && panel.includes("window.confirm(") && panel.includes("不會修改或刪除現有資料") && panel.includes("會恢復資格") && panel.includes('accept=".json,application/json"'));
const ops = read("docs/OPERATIONS.md"), decisions = read("docs/DECISIONS.md"), testRecord = read("docs/TEST_RECORD.md");
check("docs: D-085, OPERATIONS 第 26 節 (restore and the drill), TEST_RECORD 第 27 節", decisions.includes("D-085") && ops.includes("## 26.") && ops.includes("從備份補回資料") && testRecord.includes("## 27. R44"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
