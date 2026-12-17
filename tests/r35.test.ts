// R35 (2026-12, D-076): photo list summaries — each finished upload adds to the date, uploader-date and uploader
// summaries in the same commit, a delete takes it off, the lists read only the summaries and one date's files when it
// is opened; summaries are rebuilt from the upload records when photoStats/summary is missing (uploads made before R35,
// or after clearing the beta data), stale ones are removed.
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const KEY = randomBytes(32).toString("base64");
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
  GOOGLE_OAUTH_CLIENT_ID: "cid", GOOGLE_OAUTH_CLIENT_SECRET: "csecret", GOOGLE_OAUTH_CALLBACK_URL: ORIGIN + "/api/admin/drive/callback",
  DRIVE_TOKEN_ENCRYPTION_KEY: KEY, DRIVE_OWNER_EMAIL: "owner@example.org" };
let clockOffset = 0; const realNow = Date.now.bind(Date); Date.now = () => realNow() + clockOffset;

// ---------- mocks ----------
const store = new Map<string, { fields: any; v: number }>();
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown, h: Record<string, string> = {}) => new Response(b === null ? null : JSON.stringify(b), { status: s, headers: h });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {};
const folders = new Map<string, { name: string; parent: string }>(); let folderSeq = 0; const deletedFolders: string[] = [];
type Sess = { total: number; got: number; mime: string; name: string; parent: string; dead: boolean; data: Buffer[]; description?: string };
const sessions = new Map<string, Sess>(); let sessSeq = 0;
let driveMode: "ok" | "500" | "404" | "short" | "quota" | "lostFinal" = "ok";
let initQuota = false;
let folderCreateDelay = 0;
const leaks: string[] = [];
let commitHook: (() => Promise<void>) | null = null;
const queries: any[] = [];
const allQueries: Array<{ coll: string; q: any }> = [];
const commits: any[][] = [];
let failComposite = false;

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input); const method = init.method ?? "GET"; const headers = new Headers(init.headers);
  if (url === "https://oauth2.googleapis.com/token" && String(init.body).includes("jwt-bearer")) return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "ya29.drive", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  if (url.startsWith("https://www.googleapis.com/drive/v3/files")) {
    if (headers.get("Authorization") !== "Bearer ya29.drive") return res(401, {});
    if (method === "POST") {
      const b = JSON.parse(init.body); if (folderCreateDelay) await new Promise(r => setTimeout(r, folderCreateDelay));
      const id = "fold-" + (++folderSeq); folders.set(id, { name: b.name, parent: b.parents?.[0] }); return res(200, { id });
    }
    if (method === "DELETE") { const id = decodeURIComponent(url.split("/files/")[1]); deletedFolders.push(id); folders.delete(id); return res(204, null); }
    // R24: the 照片 subfolder is checked by ID before a new date folder is made in it
    if (method === "GET") { const id = decodeURIComponent(url.split("/files/")[1].split("?")[0]); return folders.has(id) ? res(200, { id, trashed: false }) : res(404, {}); }
  }
  if (url === "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,mimeType") {
    if (headers.get("Authorization") !== "Bearer ya29.drive") return res(401, {});
    if (initQuota) return res(403, { error: { errors: [{ reason: "storageQuotaExceeded" }], message: "quota" } });
    const meta = JSON.parse(init.body);
    if (!folders.has(meta.parents[0])) return res(404, {});
    const id = "sess-" + (++sessSeq);
    sessions.set(id, { total: Number(headers.get("X-Upload-Content-Length")), got: 0, mime: headers.get("X-Upload-Content-Type")!, name: meta.name, parent: meta.parents[0], dead: false, data: [], description: meta.description });
    return res(200, {}, { Location: "https://upload.drive.test/upload?upload_id=" + id });
  }
  if (url.startsWith("https://upload.drive.test/upload?upload_id=")) {
    const id = url.split("=")[1]; const s = sessions.get(id)!;
    if (method === "DELETE") { s.dead = true; return res(499, {}); }
    if (s.dead || driveMode === "404") return res(404, {});
    const cr = headers.get("Content-Range")!;
    const rangeHdr = (n: number) => (n > 0 ? { Range: "bytes=0-" + (n - 1) } : {});
    const done = () => res(200, { id: "file-" + id, name: s.name, size: String(s.total), mimeType: s.mime });
    let m = cr.match(/^bytes \*\/(\d+)$/);
    if (m) { if (s.got === s.total) return done(); return res(308, null, rangeHdr(s.got)); }
    if (driveMode === "500") return res(503, {});
    if (driveMode === "quota") return res(403, { error: { errors: [{ reason: "storageQuotaExceeded" }] } });
    m = cr.match(/^bytes (\d+)-(\d+)\/(\d+)$/)!;
    const start = Number(m[1]), end = Number(m[2]), total = Number(m[3]);
    const body = Buffer.from(init.body as ArrayBuffer);
    if (start !== s.got || total !== s.total || body.length !== end - start + 1 || Number(headers.get("Content-Length")) !== body.length) return res(400, { error: "bad range " + cr });
    if (driveMode === "short" && end + 1 < s.total) { const keep = 262144; s.data.push(body.subarray(0, keep)); s.got += keep; return res(308, null, rangeHdr(s.got)); }
    s.data.push(body); s.got = end + 1;
    if (s.got === s.total) { if (driveMode === "lostFinal") return res(502, {}); return done(); }
    return res(308, null, rangeHdr(s.got));
  }
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":runQuery") {
    const q = body.structuredQuery; const coll = q.from[0].collectionId;
    const filters = q.where?.compositeFilter ? q.where.compositeFilter.filters.map((f: any) => f.fieldFilter) : q.where ? [q.where.fieldFilter] : [];
    const docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2)
      .filter(([, d]) => filters.every((f: any) => (d.fields[f.field.fieldPath]?.stringValue ?? d.fields[f.field.fieldPath]?.timestampValue) === (f.value.stringValue ?? f.value.timestampValue)))
      .slice(0, q.limit ?? 1e9);
    if (coll === "photoUploads") queries.push(q);
    allQueries.push({ coll, q });
    // R35: a database that wants a composite index for two equality filters
    if (failComposite && coll === "photoUploads" && q.where?.compositeFilter) return err(400, "FAILED_PRECONDITION");
    // R15: honour field projection, so a field missing from select would really be missing
    const project = (f: any) => q.select ? Object.fromEntries(Object.entries(f).filter(([k]) => q.select.fields.some((x: any) => x.fieldPath === k))) : f;
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: project(d.fields) }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields } } : { missing: n }; }));
  if (url === BASE + ":commit") {
    commits.push(body.writes);
    if (commitHook) { const h = commitHook; commitHook = null; await h(); }
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length);
      if (w.currentDocument?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (w.currentDocument?.exists === true && !store.has(p)) return err(404, "NOT_FOUND"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1 });
      // R35: increments (photo summaries)
      for (const t of w.updateTransforms ?? []) { const f = store.get(p)!.fields; f[t.fieldPath] = { integerValue: String(Number(f[t.fieldPath]?.integerValue ?? 0) + Number(t.increment.integerValue)) }; } }
    return res(200, {});
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + method + " " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
async function call(method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) {
  const r = await worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env);
  leaks.push(await r.clone().text() + JSON.stringify([...r.headers])); return r;
}
async function login(sub: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name: "n" };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const A = "U" + "a".repeat(32), B = "U" + "b".repeat(32), C = "U" + "c".repeat(32);
const ckA = await login(A), ckB = await login(B), ckC = await login(C);
for (const [s, role] of [[A, "super_admin"], [B, "super_admin"], [C, "admin"]]) store.set("admins/" + s, { v: 1, fields: { role: { stringValue: role }, status: { stringValue: "active" } } });
folders.set("main", { name: "Volunteer Flow Sync 照片", parent: "root" });
store.set("systemIntegrations/googleDrive", { v: 1, fields: { status: { stringValue: "connected" }, folderId: { stringValue: "main" }, refreshTokenEncrypted: { stringValue: "x" } } });
// make getDriveAccessToken succeed: store a real encrypted refresh token via the module
const { encrypt } = await import("../worker/drive");
store.get("systemIntegrations/googleDrive")!.fields.refreshTokenEncrypted = { stringValue: await encrypt(env, "1//rt") };
const csrf = async (ck: string) => ((await (await call("GET", "/api/me", { Cookie: ck })).json()) as any).csrfToken as string;
const csA = await csrf(ckA), csB = await csrf(ckB), csC = await csrf(ckC);
const H = (ck: string, cs: string | null, origin = ORIGIN) => ({ Cookie: ck, Origin: origin, ...(cs ? { "X-CSRF-Token": cs } : {}) });
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
const create = async (fileName: string, size: number, date = today, ck = ckA, cs: string | null = csA, origin = ORIGIN) =>
  call("POST", "/api/photos/uploads", { ...H(ck, cs, origin), "Content-Type": "application/json" }, JSON.stringify({ fileName, size, date }));
const put = (id: string, offset: number, bytes: Uint8Array, ck = ckA, cs = csA) => call("PUT", `/api/photos/uploads/${id}?offset=${offset}`, H(ck, cs), bytes);
const get = (id: string, ck = ckA) => call("GET", "/api/photos/uploads/" + id, { Cookie: ck });
const del = (id: string, ck = ckA, cs = csA) => call("DELETE", "/api/photos/uploads/" + id, H(ck, cs));
const KiB = 1024, CH = 256 * KiB;
const jpeg = (n: number) => { const b = randomBytes(n); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };


// ================================================================ R35
import { computeSummaries, summaryWrites, uploaderKey, userDayId, STATE_PATH, SUMMARY_VERSION } from "../worker/photos";
import { datesToOpen } from "../src/UploadList";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const trashed: string[] = []; let trashMode: "ok" | "404" | "500" = "ok";
const inner = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if ((init.method ?? "GET") === "PATCH" && url.startsWith("https://www.googleapis.com/drive/v3/files/")) {
    const id = decodeURIComponent(url.split("/files/")[1].split("?")[0]);
    if (trashMode === "404") return res(404, {});
    if (trashMode === "500") return res(500, {});
    trashed.push(id);
    return res(200, { id, trashed: true });
  }
  return inner(input, init);
};
const J = async (p: Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const V = "U" + "1".repeat(32), W = "U" + "2".repeat(32);
const ckV = await login(V), ckW = await login(W);
store.set("volunteers/" + V, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "王小明" }, volunteerCode: { stringValue: "V012" } } });
store.set("volunteers/" + W, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "林阿美" }, volunteerCode: { stringValue: "W7" } } });
const csV = await csrf(ckV), csW = await csrf(ckW);
const yday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date(Date.now() - 86400e3));
const n = (path: string, field: string) => Number(store.get(path)?.fields[field]?.integerValue ?? NaN);
const mov = (size: number) => { const b = randomBytes(size); b.write("ftyp", 4, "latin1"); b.write("qt  ", 8, "latin1"); return b; };
async function upload(name: string, bytes: Uint8Array, date: string, ck: string, cs: string) {
  const r = await J(create(name, bytes.length, date, ck, cs));
  if (r.status !== 201) throw new Error("create " + r.status + JSON.stringify(r.body));
  for (let off = 0; off < bytes.length; off += CH) await put(r.body.uploadId, off, bytes.subarray(off, Math.min(off + CH, bytes.length)), ck, cs);
  return r.body.uploadId as string;
}

// ---------- empty start: the first list makes the state (nothing to count)
let mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
check("no uploads yet: no dates, state recorded with 0 files", mine.status === 200 && mine.body.days.length === 0 && mine.body.all === 0 &&
  n(STATE_PATH, "version") === SUMMARY_VERSION && n(STATE_PATH, "files") === 0, mine.body);

// ---------- uploads add to the summaries in the same commit as the upload record
commits.length = 0;
const p1 = await upload("a.jpg", jpeg(2 * CH), today, ckV, csV);
const finishing = commits.find(ws => ws.some((w: any) => w.update?.name?.endsWith("photoUploads/" + p1)))!;
const summaryParts = finishing.filter((w: any) => w.updateTransforms);
check("the finishing commit: session, upload record and the three summaries (5 writes)", finishing.length === 5 && summaryParts.length === 3 &&
  JSON.stringify(summaryParts.map((w: any) => w.update.name.split("/documents/")[1])) === JSON.stringify(["photoDays/" + today, "photoUserDays/" + userDayId(V, today), "photoUsers/" + V]), finishing.map((w: any) => w.update?.name));
check("summaries are increments (no read), counts and bytes not in the update mask", summaryParts.every((w: any) => !w.currentDocument && !w.updateMask.fieldPaths.includes("count") &&
  JSON.stringify(w.updateTransforms.map((t: any) => [t.fieldPath, t.increment.integerValue])) === JSON.stringify([["count", "1"], ["bytes", String(2 * CH)], ["videos", "0"]])), summaryParts);
const p2 = await upload("b.jpg", jpeg(CH), today, ckV, csV);
const p3 = await upload("c.mov", mov(CH), yday, ckV, csV);
await upload("w.jpg", jpeg(CH), today, ckW, csW);
check("date summary: count, bytes, videos and the date folder", n("photoDays/" + today, "count") === 3 && n("photoDays/" + today, "bytes") === 4 * CH && n("photoDays/" + today, "videos") === 0 &&
  typeof store.get("photoDays/" + today)?.fields.folderId?.stringValue === "string" && n("photoDays/" + yday, "count") === 1 && n("photoDays/" + yday, "videos") === 1);
check("uploader-date and uploader summaries with the latest name and code", n("photoUserDays/" + userDayId(V, today), "count") === 2 && n("photoUserDays/" + userDayId(W, today), "count") === 1 &&
  n("photoUsers/" + V, "count") === 3 && n("photoUsers/" + V, "bytes") === 4 * CH && store.get("photoUsers/" + V)?.fields.code?.stringValue === "V012" && store.get("photoUsers/" + V)?.fields.name?.stringValue === "王小明");
allQueries.length = 0;
mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
// R49: the dates come from the summaries (no rebuild); then only the files of the dates uploaded to in the last 7 days
check("my list from the summaries (no rebuild) plus my files of the 2 recent dates", JSON.stringify(mine.body.days) === JSON.stringify([
  { date: today, count: 2, bytes: 3 * CH, videos: 0 }, { date: yday, count: 1, bytes: CH, videos: 1 }].sort((a, b) => (a.date < b.date ? 1 : -1))) && mine.body.all === 3 &&
  allQueries.map(x => x.coll).join() === "photoUserDays,photoUploads,photoUploads" && Boolean(store.get("photoUserDays/" + userDayId(V, today))?.fields.lastUploadAt?.timestampValue),
  { days: mine.body.days, q: allQueries.map(x => x.coll) });

// ---------- a failed finishing commit leaves the summaries alone
const before = n("photoDays/" + today, "count");
const r4 = await J(create("d.jpg", CH, today, ckV, csV));
commitHook = async () => { store.set("photoUploads/" + r4.body.uploadId, { v: 1, fields: { status: { stringValue: "completed" } } }); };
await put(r4.body.uploadId, 0, jpeg(CH), ckV, csV);
check("upload record already there (finished twice): the commit fails as a whole, nothing counted twice", n("photoDays/" + today, "count") === before && n("photoUsers/" + V, "count") === 3);
store.delete("photoUploads/" + r4.body.uploadId);

// ---------- deletes take the file off in the same commit
commits.length = 0;
let r = await J(call("DELETE", "/api/photos/files/" + p2, H(ckV, csV)));
const delCommit = commits.find(ws => ws.some((w: any) => w.delete?.endsWith("photoUploads/" + p2)))!;
check("delete: record, audit and the three summaries go in one commit; counts go down", r.status === 200 && delCommit.length === 5 &&
  delCommit.filter((w: any) => w.updateTransforms).every((w: any) => w.updateTransforms[0].increment.integerValue === "-1") &&
  n("photoDays/" + today, "count") === 2 && n("photoDays/" + today, "bytes") === 3 * CH && n("photoUserDays/" + userDayId(V, today), "count") === 1 && n("photoUsers/" + V, "count") === 2, r.body);
r = await J(call("DELETE", "/api/photos/files/" + p3, H(ckV, csV)));
mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
check("a date whose last file was deleted is not listed (count 0), videos go down too", n("photoDays/" + yday, "count") === 0 && n("photoDays/" + yday, "videos") === 0 &&
  mine.body.days.length === 1 && mine.body.days[0].date === today && mine.body.all === 1, mine.body.days);
trashMode = "500";
r = await J(call("DELETE", "/api/photos/files/" + p1, H(ckV, csV)));
check("Drive refuses the delete: 502 and the summaries unchanged", r.status === 502 && n("photoDays/" + today, "count") === 2 && n("photoUsers/" + V, "count") === 1, { s: r.status, d: n("photoDays/" + today, "count"), u: n("photoUsers/" + V, "count") });
trashMode = "ok";

// ---------- rebuild: wrong and stale summaries are corrected when the state is missing
store.set("photoDays/" + today, { v: 9, fields: { date: { stringValue: today }, count: { integerValue: "99" }, bytes: { integerValue: "1" }, videos: { integerValue: "0" } } });
store.set("photoDays/2020-01-01", { v: 1, fields: { date: { stringValue: "2020-01-01" }, count: { integerValue: "4" } } });
store.set("photoUserDays/" + userDayId(W, "2020-01-01"), { v: 1, fields: { sub: { stringValue: W }, date: { stringValue: "2020-01-01" }, count: { integerValue: "4" } } });
store.set("photoUsers/Ugone", { v: 1, fields: { sub: { stringValue: "Ugone" }, count: { integerValue: "4" } } });
store.delete(STATE_PATH);
const [x1, x2] = await Promise.all([J(call("GET", "/api/admin/photos", { Cookie: ckC })), J(call("GET", "/api/photos/mine", { Cookie: ckV }))]);
check("two lists at the same time without a state: both answer, summaries rebuilt correctly", x1.status === 200 && x2.status === 200 && n("photoDays/" + today, "count") === 2 &&
  n("photoDays/" + today, "bytes") === 3 * CH && n(STATE_PATH, "files") === 2, { a: x1.body.days, c: n("photoDays/" + today, "count") });
check("stale summaries (dates and uploaders without files) are removed", !store.has("photoDays/2020-01-01") && !store.has("photoUserDays/" + userDayId(W, "2020-01-01")) && !store.has("photoUsers/Ugone") && !store.has("photoDays/" + yday));
const a = await J(call("GET", "/api/admin/photos", { Cookie: ckC }));
check("admin after the rebuild: one date with 2 files, two uploaders", a.body.all === 2 && a.body.days.length === 1 && a.body.uploaders.length === 2, a.body);

// ---------- one date's files: a database that asks for a composite index still works
failComposite = true;
let d = await J(call("GET", "/api/photos/mine/day?date=" + today, { Cookie: ckV }));
check("composite index refused -> the date alone is queried and only own files kept", d.status === 200 && d.body.items.length === 1 && d.body.items[0].fileName.startsWith("a_") &&
  allQueries.filter(x => x.coll === "photoUploads").slice(-1)[0].q.where.fieldFilter?.field.fieldPath === "date", d.body);
failComposite = false;
d = await J(call("GET", "/api/admin/photos/day?date=" + today + "&uploader=" + await uploaderKey(W), { Cookie: ckC }));
check("admin date for one uploader", d.status === 200 && d.body.items.length === 1 && d.body.items[0].uploaderCode === "W7", d.body);

// ---------- helpers
const ctx = { projectId: "example-project", token: "t" };
check("summaryWrites: bad date or LINE ID -> nothing written", summaryWrites(ctx, { date: "2026-1-1", sub: V, sizeBytes: 1, kind: "photo" }, 1, new Date()).length === 0 &&
  summaryWrites(ctx, { date: today, sub: "a/b", sizeBytes: 1, kind: "photo" }, 1, new Date()).length === 0);
check("summaryWrites on delete keeps the folder, name and code (only counts change)", summaryWrites(ctx, { date: today, sub: V, sizeBytes: 5, kind: "video" }, -1, new Date())
  .every((w: any) => !w.updateMask.fieldPaths.some((f: string) => ["folderId", "name", "code"].includes(f)) && w.updateTransforms[2].increment.integerValue === "-1"));
const c = computeSummaries([{ date: "2026-12-01", uploadedBy: V, sizeBytes: 10, kind: "photo", uploadedAt: "2026-12-01T00:00:00Z", uploaderName: "舊名", uploaderCode: "X1" },
  { date: "2026-12-02", uploadedBy: V, sizeBytes: 20, kind: "video", uploadedAt: "2026-12-02T00:00:00Z", uploaderName: "王小明", uploaderCode: "V012", folderId: "f2" },
  { date: "bad", uploadedBy: V, sizeBytes: 5 }]);
check("computeSummaries: per date, per uploader and date, per uploader (latest name and code); bad dates skipped", c.days.size === 2 && c.days.get("2026-12-02")?.folderId === "f2" &&
  c.userDays.size === 2 && c.users.get(V)?.count === 2 && c.users.get(V)?.bytes === 30 && c.users.get(V)?.videos === 1 && c.users.get(V)?.code === "V012");
check("uploader key: 16 hex characters, the same for the same person, not the LINE ID", /^[0-9a-f]{16}$/.test(await uploaderKey(V)) && await uploaderKey(V) === await uploaderKey(V) &&
  await uploaderKey(V) !== await uploaderKey(W) && !(await uploaderKey(V)).includes("1111"));
const D = (date: string, count: number) => ({ date, count, bytes: 0, videos: 0 });
check("page: the newest date opens on the first read", [...datesToOpen([D("2026-12-05", 2), D("2026-12-01", 1)], new Set(), null)].join() === "2026-12-05" &&
  datesToOpen([], new Set(), null).size === 0);
check("page: after an upload the dates that got files open; open dates stay; dates without files close",
  [...datesToOpen([D("2026-12-06", 1), D("2026-12-05", 2), D("2026-12-01", 3)], new Set(["2026-12-05", "2026-11-01"]), new Map([["2026-12-05", 2], ["2026-12-01", 2]]))].sort().join() === "2026-12-01,2026-12-05,2026-12-06");
const list = readFileSync(join(process.env.VFS_ROOT ?? process.cwd(), "src/UploadList.tsx"), "utf8");
check("page: reads one date's files when opened (no whole-list paging)", list.includes('"/api/admin/photos/day?"') && list.includes('"/api/photos/mine/day?"') && !list.includes('params.set("limit"'));
check("worker routes /api/admin/photos/day", readFileSync(join(process.env.VFS_ROOT ?? process.cwd(), "worker/index.ts"), "utf8").includes('url.pathname.startsWith("/api/admin/photos/")'));
check("no LINE IDs or Drive session addresses in any answer", !leaks.join("\n").includes(V) && !leaks.join("\n").includes("upload_id"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
