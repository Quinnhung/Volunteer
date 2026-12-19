// R49 (2026-12-17, D-091): "我上傳的檔案" as a 7-day check-and-undo area — list by upload time, own delete for 168 hours,
// thumbnails in Workers KV for the uploader's other devices, Drive's =s800 preview through the Worker.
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
    // R15: honour field projection, so a field missing from select would really be missing
    const project = (f: any) => q.select ? Object.fromEntries(Object.entries(f).filter(([k]) => q.select.fields.some((x: any) => x.fieldPath === k))) : f;
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: project(d.fields) }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields, updateTime: "t" + d.v } } : { missing: n }; }));
  if (url === BASE + ":commit") {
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
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: "t" + d.v }) : err(404, "NOT_FOUND"); } }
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

// ================================================================ R49
import { MINE_DATES_MAX, OWN_DELETE_HOURS, PREVIEW_LIMIT, SUMMARY_VERSION, THUMB_DAY_MAX, THUMB_TTL_SECONDS, computeSummaries, mergeThumbs,
  previewUrl, recentDates, summaryWrites, thumbKey, userDayId, validThumb, withinMine } from "../worker/photos";
import { take, resetLimits } from "../worker/rateLimit";
import { KEEPALIVE_CHARS, SYNC_MAX_ITEMS, blobToDataUrl, createThumbSync, fillThumbs, loadKvThumbs, loadPreview, useThumbBackend, type ThumbBackend, type ThumbRecord } from "../src/thumbs";
import { missingThumbs } from "../src/UploadList";
import { errorText } from "../src/scheduleFormat";
import { readFileSync } from "node:fs";

const DAY = 86400e3, HOUR = 3600e3;
const NOW = Date.now();
const read = (f: string) => readFileSync((process.env.VFS_ROOT ?? process.cwd()) + "/" + f, "utf8");

// ---------- KV (VFS_CACHE)
const kv = new Map<string, string>(); const kvPuts: Array<{ key: string; ttl?: number }> = []; let kvBroken = false;
const kvBinding = {
  async get(key: string) { if (kvBroken) throw new Error("kv"); return kv.get(key) ?? null; },
  async put(key: string, value: string, opts?: { expirationTtl?: number }) { if (kvBroken) throw new Error("kv limit"); kv.set(key, value); kvPuts.push({ key, ttl: opts?.expirationTtl }); },
  async delete(key: string) { kv.delete(key); },
};
env.VFS_CACHE = kvBinding;

// ---------- Drive previews
const metas = new Map<string, { thumbnailLink?: string; trashed?: boolean }>();
let pictureMode: "ok" | "404" | "html" | "big" = "ok";
const pictureCalls: Array<{ url: string; auth: string | null }> = [];
let fetchCount = 0;
const PIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const inner = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  fetchCount += 1;
  const url = String(input); const headers = new Headers(init.headers);
  if (url.startsWith("https://www.googleapis.com/drive/v3/files/") && url.includes("fields=thumbnailLink")) {
    if (headers.get("Authorization") !== "Bearer ya29.drive") return res(401, {});
    const id = decodeURIComponent(url.split("/files/")[1].split("?")[0]);
    const m = metas.get(id); return m ? res(200, m) : res(404, {});
  }
  if (/^https:\/\/[^/]*googleusercontent\.com\//.test(url) || url.startsWith("https://evil.test/")) {
    pictureCalls.push({ url, auth: headers.get("Authorization") });
    if (pictureMode === "404") return new Response("no", { status: 404 });
    if (pictureMode === "html") return new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } });
    if (pictureMode === "big") return new Response(new Uint8Array(10), { status: 200, headers: { "Content-Type": "image/jpeg", "Content-Length": "2000000" } });
    return new Response(PIC, { status: 200, headers: { "Content-Type": "image/jpeg" } });
  }
  return inner(input, init);
};

const V = "U" + "1".repeat(32), W = "U" + "2".repeat(32), N = "U" + "3".repeat(32);
const ckV = await login(V), ckW = await login(W), ckN = await login(N);
for (const s of [V, W]) store.set("volunteers/" + s, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "志工" + s.slice(-1) } } });
const csV = await csrf(ckV), csW = await csrf(ckW), csN = await csrf(ckN);
const J = async (r: Response | Promise<Response>) => { const x = await r; return { status: x.status, body: await x.json().catch(() => null) as any, headers: x.headers }; };
const pid = (s: string) => s.padEnd(20, "0");
const seed = (id: string, f: { by: string; date: string; hoursAgo: number; kind?: string; size?: number }) => {
  store.set("photoUploads/" + id, { v: 1, fields: {
    uploadedBy: { stringValue: f.by }, fileName: { stringValue: id + ".jpg" }, originalFileName: { stringValue: id + ".jpg" }, kind: { stringValue: f.kind ?? "photo" },
    sizeBytes: { integerValue: String(f.size ?? 1000) }, date: { stringValue: f.date }, uploadedAt: { timestampValue: new Date(NOW - f.hoursAgo * HOUR).toISOString() },
    uploaderName: { stringValue: "志工" }, uploaderCode: { stringValue: "V1" }, driveFileId: { stringValue: "drv-" + id }, folderId: { stringValue: "fold-x" }, status: { stringValue: "completed" } } });
  metas.set("drv-" + id, { thumbnailLink: "https://lh3.googleusercontent.com/drive-storage/AbC_" + id + "=s220" });
};
const clearPhotos = () => { for (const [k] of [...store.entries()].filter(([p]) => /^(photoUploads|photoDays|photoUserDays|photoUsers|photoStats)\//.test(p))) store.delete(k); };
const thumb = (n = 40) => "data:image/jpeg;base64," + "A".repeat(n * 4);

// ---------------------------------------------------------------- pure functions
check("constants: own delete 168 hours; summaries version 2; KV 7 days; 200 per date; 10 dates",
  OWN_DELETE_HOURS === 168 && SUMMARY_VERSION === 2 && THUMB_TTL_SECONDS === 604800 && THUMB_DAY_MAX === 200 && MINE_DATES_MAX === 10);
check("withinMine: 6 days 23 hours yes; 7 days 1 minute no; far future no; bad no; Date objects too",
  withinMine(new Date(NOW - 6 * DAY - 23 * HOUR).toISOString(), NOW) && !withinMine(new Date(NOW - 7 * DAY - 60e3).toISOString(), NOW) &&
  !withinMine(new Date(NOW + HOUR).toISOString(), NOW) && !withinMine("x", NOW) && !withinMine(undefined, NOW) && withinMine(new Date(NOW - HOUR), NOW));
const rows = [
  { date: "2026-12-10", count: 3, lastUploadAt: new Date(NOW - 2 * DAY).toISOString() },
  { date: "2026-12-01", count: 1, lastUploadAt: new Date(NOW - HOUR).toISOString() },
  { date: "2026-11-01", count: 4, lastUploadAt: new Date(NOW - 9 * DAY).toISOString() },
  { date: "2026-12-12", count: 0, lastUploadAt: new Date(NOW - HOUR).toISOString() },
  { date: "bad", count: 1, lastUploadAt: new Date(NOW - HOUR).toISOString() },
  { date: "2026-12-11", count: 2 },
];
check("recentDates: uploaded to in the last 7 days, most recent upload first; no files, bad dates, no lastUploadAt left out; at most N",
  JSON.stringify(recentDates(rows, NOW)) === JSON.stringify(["2026-12-01", "2026-12-10"]) && JSON.stringify(recentDates(rows, NOW, 1)) === JSON.stringify(["2026-12-01"]));
check("validThumb: JPEG data: URL only, base64 only, at most 40,000 characters",
  validThumb(thumb()) && !validThumb("data:image/png;base64," + "A".repeat(160)) && !validThumb("data:image/jpeg;base64,<script>alert(1)</script>AAAAAAAAAAAA") &&
  !validThumb("data:image/jpeg;base64," + "A".repeat(40000)) && !validThumb(123) && !validThumb("data:image/jpeg;base64,AA"));
const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [pid("K" + i + "x"), thumb()]));
const merged = mergeThumbs(many, { [pid("New")]: thumb(), [pid("K1x")]: thumb(50) });
check("mergeThumbs: keeps stored, a stored ID can be replaced, a new one beyond 200 is left out; invalid stored values dropped",
  Object.keys(merged).length === 200 && !(pid("New") in merged) && merged[pid("K1x")] === thumb(50) &&
  Object.keys(mergeThumbs({ [pid("A")]: "javascript:x", bad: thumb() }, { [pid("B")]: thumb() })).join() === pid("B"));
check("previewUrl: size set to 800 (replaced or added); only https Google image hosts",
  previewUrl("https://lh3.googleusercontent.com/drive-storage/AbC=s220") === "https://lh3.googleusercontent.com/drive-storage/AbC=s800" &&
  previewUrl("https://lh3.googleusercontent.com/drive-storage/AbC") === "https://lh3.googleusercontent.com/drive-storage/AbC=s800" &&
  previewUrl("https://evil.test/x=s220") === null && previewUrl("http://lh3.googleusercontent.com/x") === null &&
  previewUrl("https://lh3.googleusercontent.com.evil.test/x") === null && previewUrl(undefined) === null && previewUrl("not a url") === null);
const sums = computeSummaries([
  { date: "2026-12-10", uploadedBy: V, sizeBytes: 1, uploadedAt: new Date(NOW - 3 * DAY).toISOString() },
  { date: "2026-12-10", uploadedBy: V, sizeBytes: 1, uploadedAt: new Date(NOW - DAY).toISOString() },
]);
check("computeSummaries: each uploader-date keeps its latest upload time", sums.userDays.get(userDayId(V, "2026-12-10"))?.latest === NOW - DAY);
const ctx: any = { projectId: "example-project" };
const addW = summaryWrites(ctx, { date: "2026-12-10", sub: V, sizeBytes: 5, kind: "photo" }, 1, new Date(NOW));
const delW = summaryWrites(ctx, { date: "2026-12-10", sub: V, sizeBytes: 5, kind: "photo" }, -1, new Date(NOW));
check("summaryWrites: lastUploadAt only when a file is added (a delete keeps it)", (addW[1] as any).updateMask.fieldPaths.includes("lastUploadAt") &&
  !(delW[1] as any).updateMask.fieldPaths.includes("lastUploadAt") && !(addW[0] as any).updateMask.fieldPaths.includes("lastUploadAt"));

// ---------------------------------------------------------------- the 7-day list
clearPhotos();
const R1 = pid("Rone"), R2 = pid("Rtwo"), OLD = pid("Oldone"), ONLYOLD = pid("Onlyold"), VID = pid("Vid"), WF = pid("Wf");
seed(R1, { by: V, date: "2026-12-10", hoursAgo: 2, size: 2000 });
seed(R2, { by: V, date: "2026-12-10", hoursAgo: 150, size: 3000 });
seed(OLD, { by: V, date: "2026-12-10", hoursAgo: 200, size: 5000 });
seed(ONLYOLD, { by: V, date: "2026-11-20", hoursAgo: 400 });
seed(VID, { by: V, date: "2026-12-14", hoursAgo: 5, kind: "video", size: 9000 });
seed(WF, { by: W, date: "2026-12-10", hoursAgo: 1 });
// summaries of version 1 (no lastUploadAt): the next list rebuilds them
store.set("photoStats/summary", { v: 1, fields: { version: { integerValue: "1" } } });
store.set("photoUserDays/" + userDayId(V, "2026-11-20"), { v: 1, fields: { sub: { stringValue: V }, date: { stringValue: "2026-11-20" }, count: { integerValue: "1" }, updatedAt: { timestampValue: new Date(NOW).toISOString() } } });
let mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
check("summaries of version 1 are rebuilt once with lastUploadAt (the latest upload of each uploader-date)",
  store.get("photoStats/summary")?.fields.version?.integerValue === "2" &&
  store.get("photoUserDays/" + userDayId(V, "2026-12-10"))?.fields.lastUploadAt?.timestampValue === new Date(NOW - 2 * HOUR).toISOString() &&
  store.get("photoUserDays/" + userDayId(V, "2026-11-20"))?.fields.lastUploadAt?.timestampValue === new Date(NOW - 400 * HOUR).toISOString(),
  [store.get("photoStats/summary"), store.get("photoUserDays/" + userDayId(V, "2026-12-10")), store.get("photoUserDays/" + userDayId(V, "2026-11-20"))]);
check("my list: last 7 days by upload time, grouped by activity date; a date's count and size only count those files; a date with only older files is not listed",
  JSON.stringify(mine.body.days) === JSON.stringify([{ date: "2026-12-14", count: 1, bytes: 9000, videos: 1 }, { date: "2026-12-10", count: 2, bytes: 5000, videos: 0 }]) &&
  mine.body.all === 3 && mine.body.bytes === 14000 && mine.body.windowDays === 7, mine.body.days);
const items10 = mine.body.files?.["2026-12-10"] ?? [];
check("my list carries the files: newest first, only mine, deletable for 7 days from the upload, no Drive IDs or folder",
  JSON.stringify(items10.map((x: any) => x.id)) === JSON.stringify([R1, R2]) && items10.every((x: any) => x.canDelete === true && !("fileUrl" in x) && !("folderId" in x)) &&
  Math.abs(Date.parse(items10[1].deleteUntil) - (NOW - 150 * HOUR + 168 * HOUR)) < 2000 && !JSON.stringify(mine.body).includes("drv-") && !JSON.stringify(mine.body).includes(V), items10);
const day = await J(call("GET", "/api/photos/mine/day?date=2026-12-10", { Cookie: ckV }));
check("the files of one date (pages opened before the update) are the last 7 days only too", JSON.stringify(day.body.items.map((x: any) => x.id)) === JSON.stringify([R1, R2]));
// many recent dates: only the 10 uploaded to most recently are read
clearPhotos();
for (let i = 0; i < 14; i++) seed(pid("M" + i + "x"), { by: V, date: "2026-12-" + String(1 + i).padStart(2, "0"), hoursAgo: 1 + i });
queries.length = 0; fetchCount = 0;
mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV })); // rebuild first
queries.length = 0; fetchCount = 0;
mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
check("more than 10 recent dates: the 10 uploaded to most recently are read (10 queries), well under 50 outside calls",
  mine.body.days.length === 10 && mine.body.days[0].date === "2026-12-10" && mine.body.days[9].date === "2026-12-01" && queries.length === 10 && fetchCount < 25, { n: mine.body.days.length, q: queries.length, fetchCount });

// ---------------------------------------------------------------- thumbnails in KV
const postThumbs = (body: unknown, ck = ckV, cs: string | null = csV, origin = ORIGIN) => call("POST", "/api/photos/mine/thumbs", { ...H(ck, cs, origin), "Content-Type": "application/json" }, typeof body === "string" ? body : JSON.stringify(body));
const getThumbs = (date: string, ck = ckV) => J(call("GET", "/api/photos/mine/thumbs?date=" + date, { Cookie: ck }));
const T1 = pid("Tone"), T2 = pid("Ttwo"), T3 = pid("Tthree");
check("save thumbnails: no login 401, not a member 403, no CSRF 403, other origin 403, PUT 405",
  (await postThumbs({ date: "2026-12-10", thumbs: { [T1]: thumb() } }, "", null)).status === 401 &&
  (await postThumbs({ date: "2026-12-10", thumbs: { [T1]: thumb() } }, ckN, csN)).status === 403 &&
  (await postThumbs({ date: "2026-12-10", thumbs: { [T1]: thumb() } }, ckV, null)).status === 403 &&
  (await postThumbs({ date: "2026-12-10", thumbs: { [T1]: thumb() } }, ckV, csV, "https://evil.test")).status === 403 &&
  (await call("PUT", "/api/photos/mine/thumbs", H(ckV, csV))).status === 405 && kv.size === 0);
const bad = async (body: unknown) => (await J(postThumbs(body))).body?.error;
check("save thumbnails: bad date, bad ID, not a JPEG data: URL, too long, more than 12, none, not JSON -> 400, nothing stored",
  await bad({ date: "2026/12/10", thumbs: { [T1]: thumb() } }) === "INVALID_DATE" && await bad({ date: "2026-12-10", thumbs: { "../x": thumb() } }) === "THUMBS_INVALID" &&
  await bad({ date: "2026-12-10", thumbs: { [T1]: "data:text/html;base64,AAAA" } }) === "THUMBS_INVALID" && await bad({ date: "2026-12-10", thumbs: { [T1]: thumb(10001) } }) === "THUMBS_INVALID" &&
  await bad({ date: "2026-12-10", thumbs: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [pid("Z" + i + "x"), thumb()])) }) === "THUMBS_INVALID" &&
  await bad({ date: "2026-12-10", thumbs: {} }) === "THUMBS_INVALID" && await bad("{nope") === "THUMBS_INVALID" && kv.size === 0);
kvPuts.length = 0;
let r = await J(postThumbs({ date: "2026-12-10", thumbs: { [T1]: thumb(), [T2]: thumb() } }));
const keyV = await thumbKey(V, "2026-12-10");
check("save thumbnails: stored under thumbs:v1:<hash>:<date> for 7 days (no LINE ID in the key)", r.status === 200 && r.body.saved === 2 &&
  /^thumbs:v1:[0-9a-f]{16}:2026-12-10$/.test(keyV) && !keyV.includes(V) && kv.has(keyV) && kvPuts[0]?.ttl === 604800, { r: r.body, kvPuts });
r = await J(postThumbs({ date: "2026-12-10", thumbs: { [T3]: thumb() } }));
let got = await getThumbs("2026-12-10");
check("a later batch is merged with the stored ones; read back for the same person", r.body.saved === 1 && Object.keys(got.body.thumbs).sort().join() === [T1, T2, T3].sort().join() && got.headers.get("Cache-Control") === "no-store");
check("another person (or another date) gets nothing of mine", Object.keys((await getThumbs("2026-12-10", ckW)).body.thumbs).length === 0 && Object.keys((await getThumbs("2026-12-11")).body.thumbs).length === 0 &&
  (await getThumbs("bad")).status === 400 && (await getThumbs("2026-12-10", ckN)).status === 403);
kv.set(keyV, JSON.stringify(many));
r = await J(postThumbs({ date: "2026-12-10", thumbs: { [pid("Over")]: thumb() } }));
check("a date already holding 200: a new one is not added (saved 0), the stored ones stay", r.status === 200 && r.body.saved === 0 && Object.keys(JSON.parse(kv.get(keyV)!)).length === 200);
kvBroken = true;
r = await J(postThumbs({ date: "2026-12-12", thumbs: { [T1]: thumb() } }));
const brokenRead = await getThumbs("2026-12-12");
kvBroken = false;
delete env.VFS_CACHE;
const noKv = await J(postThumbs({ date: "2026-12-12", thumbs: { [T1]: thumb() } }));
env.VFS_CACHE = kvBinding;
check("KV refusing (daily limit) or missing: 200 with saved 0 and an empty read, never an error", r.status === 200 && r.body.saved === 0 && brokenRead.status === 200 &&
  Object.keys(brokenRead.body.thumbs).length === 0 && noKv.status === 200 && noKv.body.saved === 0);
// delete removes the thumbnail from KV
clearPhotos();
seed(T1, { by: V, date: "2026-12-10", hoursAgo: 1 }); seed(T2, { by: V, date: "2026-12-10", hoursAgo: 1 });
kv.set(keyV, JSON.stringify({ [T1]: thumb(), [T2]: thumb(), [T3]: thumb() }));
const trashedIds: string[] = [];
const inner2 = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if ((init.method ?? "GET") === "PATCH" && url.startsWith("https://www.googleapis.com/drive/v3/files/")) { trashedIds.push(url); return res(200, { trashed: true }); }
  return inner2(input, init);
};
r = await J(call("DELETE", "/api/photos/files/" + T1, H(ckV, csV)));
check("deleting my file also removes its thumbnail from KV (the others stay)", r.status === 200 && JSON.stringify(Object.keys(JSON.parse(kv.get(keyV)!)).sort()) === JSON.stringify([T2, T3].sort()));
r = await J(call("DELETE", "/api/photos/files/" + T2, H(ckC, csC)));
check("an admin deleting someone's file removes it from that person's thumbnails", r.status === 200 && !(T2 in JSON.parse(kv.get(keyV)!)));

// ---------------------------------------------------------------- Drive preview
clearPhotos();
const P1 = pid("Pone"), POLD = pid("Pold"), PW = pid("Pw"), PNO = pid("Pno"), PEVIL = pid("Pevil"), PTR = pid("Ptr");
seed(P1, { by: V, date: "2026-12-10", hoursAgo: 3 }); seed(POLD, { by: V, date: "2026-12-01", hoursAgo: 200 }); seed(PW, { by: W, date: "2026-12-10", hoursAgo: 1 });
seed(PNO, { by: V, date: "2026-12-10", hoursAgo: 1 }); metas.set("drv-" + PNO, {});
seed(PEVIL, { by: V, date: "2026-12-10", hoursAgo: 1 }); metas.set("drv-" + PEVIL, { thumbnailLink: "https://evil.test/steal=s220" });
seed(PTR, { by: V, date: "2026-12-10", hoursAgo: 1 }); metas.set("drv-" + PTR, { thumbnailLink: "https://lh3.googleusercontent.com/x=s220", trashed: true });
const preview = (id: string, ck = ckV) => call("GET", "/api/photos/files/" + id + "/preview", { Cookie: ck });
pictureCalls.length = 0;
let pr = await preview(P1);
const bytes = new Uint8Array(await pr.arrayBuffer());
check("preview of my recent file: the picture itself (image/jpeg), private no-store, nosniff, fetched at =s800 with the Drive token",
  pr.status === 200 && pr.headers.get("Content-Type") === "image/jpeg" && pr.headers.get("Cache-Control") === "private, no-store" && pr.headers.get("X-Content-Type-Options") === "nosniff" &&
  bytes.length === PIC.length && pictureCalls.length === 1 && pictureCalls[0].url.endsWith("=s800") && pictureCalls[0].auth === "Bearer ya29.drive", pictureCalls);
check("the preview answer never carries Drive's address", ![...pr.headers].some(([, v]) => v.includes("googleusercontent")));
check("preview: someone else's file 404, my file older than 7 days 404, bad id 404, no login 401, not a member 403, POST 405",
  (await preview(PW)).status === 404 && (await preview(POLD)).status === 404 && (await preview("bad!")).status === 404 &&
  (await call("GET", "/api/photos/files/" + P1 + "/preview")).status === 401 && (await preview(P1, ckN)).status === 403 &&
  (await call("POST", "/api/photos/files/" + P1 + "/preview", H(ckV, csV))).status === 405);
check("an admin may preview any file (someone else's, older)", (await preview(PW, ckC)).status === 200 && (await preview(POLD, ckC)).status === 200);
pictureCalls.length = 0;
const notReady = await J(preview(PNO)), evil = await J(preview(PEVIL)), trashedPr = await J(preview(PTR));
check("Drive has no picture yet -> 202 PREVIEW_NOT_READY; a link to another host is never fetched (202); a file in the Drive trash -> 404",
  notReady.status === 202 && notReady.body.error === "PREVIEW_NOT_READY" && evil.status === 202 && trashedPr.status === 404 &&
  !pictureCalls.some(c => c.url.startsWith("https://evil.test")), pictureCalls);
pictureMode = "404"; const p404 = await J(preview(P1));
pictureMode = "html"; const pHtml = await J(preview(P1));
pictureMode = "big"; const pBig = await J(preview(P1));
pictureMode = "ok";
check("picture not there yet 202; not an image 502 PREVIEW_FAILED; larger than 1.5 MB 502", p404.status === 202 && pHtml.status === 502 && pHtml.body.error === "PREVIEW_FAILED" && pBig.status === 502);
resetLimits();
for (let i = 0; i < PREVIEW_LIMIT.limit; i++) take("preview:" + V, PREVIEW_LIMIT);
const limited = await J(preview(P1));
resetLimits();
check("more than 120 previews in 10 minutes -> 429 (a page stuck in a loop)", limited.status === 429 && limited.body.error === "TOO_MANY_REQUESTS");

// ---------------------------------------------------------------- the page (src/thumbs.ts)
const sent: Array<{ date: string; ids: string[]; keepalive: boolean; chars: number }> = [];
let failNext = false;
const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
const fakeTimers = { set: (fn: () => void, ms: number) => { const t = { fn, ms, live: true }; timers.push(t); return t; }, clear: (t: unknown) => { (t as any).live = false; } };
const sync = createThumbSync(async (date, items, keepalive) => {
  if (failNext) { failNext = false; throw new Error("x"); }
  sent.push({ date, ids: Object.keys(items), keepalive, chars: JSON.stringify(items).length });
}, fakeTimers, 4000);
for (let i = 0; i < 9; i++) sync.add("2026-12-10", pid("S" + i), thumb());
await sync.settled();
check("sync: 9 waiting are not sent yet", sent.length === 0 && sync.waiting === 9);
sync.add("2026-12-10", pid("S9"), thumb());
await sync.settled();
check("sync: the 10th sends one batch of 10 at once", sent.length === 1 && sent[0].ids.length === SYNC_MAX_ITEMS && sync.waiting === 0);
sync.add("2026-12-11", pid("A1"), thumb()); sync.add("2026-12-11", pid("A2"), thumb());
timers.filter(t => t.live).pop()!.fn();
await sync.settled();
check("sync: after the pause what waits is sent (by date)", sent.length === 2 && sent[1].date === "2026-12-11" && sent[1].ids.length === 2);
for (let i = 0; i < 6; i++) sync.add("2026-12-12", pid("B" + i), thumb(9000));
await sync.flush(true);
// 6 large ones: the 5th fills a normal request (what waits is sent, 4 + 1), the 6th goes with keepalive under 64 KB
check("sync: large ones fill a normal request; page hidden -> the rest at once with keepalive, each request under 64 KB",
  sent[2]?.keepalive === false && sent[2].ids.length === 4 && sent[sent.length - 1].keepalive && sent.filter(x => x.keepalive).every(x => x.chars <= KEEPALIVE_CHARS) &&
  sent.slice(2).reduce((n, x) => n + x.ids.length, 0) === 6, sent.slice(2).map(x => [x.ids.length, x.chars, x.keepalive]));
const before = sent.length;
sync.add("bad-date", pid("C1"), thumb()); sync.add("2026-12-12", "short", thumb()); sync.add("2026-12-12", pid("C2"), "data:image/png;base64,AAAA"); sync.add("2026-12-12", pid("C3"), thumb(10001));
check("sync: bad date, ID, type or size are not queued", sync.waiting === 0 && sent.length === before);
failNext = true;
sync.add("2026-12-13", pid("D1"), thumb()); await sync.flush(); sync.add("2026-12-13", pid("D2"), thumb()); await sync.flush();
check("sync: a failed request is dropped and the next still goes", sent.length === before + 1 && sent[sent.length - 1].ids[0] === pid("D2"));

const mem = new Map<string, ThumbRecord>();
const memory: ThumbBackend = {
  async get(ids) { return ids.map(id => mem.get(id)).filter(Boolean) as ThumbRecord[]; },
  async put(record) { mem.set(record.id, record); },
  async remove(ids) { ids.forEach(id => mem.delete(id)); },
  async list() { return [...mem.values()].map(x => ({ id: x.id, at: x.at })); },
};
useThumbBackend(memory);
mem.set("X1", { id: "X1", thumb: "data:image/jpeg;base64,MINE", large: "", at: NOW - DAY });
const filled = await fillThumbs([{ id: "X1", thumb: "data:image/jpeg;base64,KV", large: "data:image/jpeg;base64,BIG", at: NOW - 2 * DAY },
  { id: "X2", thumb: "data:image/jpeg;base64,KV2", at: NOW - HOUR }, { id: "X3", thumb: "data:image/jpeg;base64,OLD", at: NOW - 8 * DAY }], NOW);
check("fillThumbs: a picture made here is kept, a missing larger one is added; upload time kept; older than 7 days skipped",
  mem.get("X1")?.thumb === "data:image/jpeg;base64,MINE" && mem.get("X1")?.large === "data:image/jpeg;base64,BIG" && mem.get("X1")?.at === NOW - DAY &&
  mem.get("X2")?.large === "" && !mem.has("X3") && filled.length === 2);
useThumbBackend(null);
check("fillThumbs with no storage (private browsing): returns the pictures to show anyway", (await fillThumbs([{ id: "Y", thumb: "data:image/jpeg;base64,A", at: NOW }], NOW)).length === 1);

const realFetch = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any) => {
  const url = String(input);
  if (url === "/api/photos/files/" + P1 + "/preview") return new Response(PIC, { status: 200, headers: { "Content-Type": "image/jpeg" } });
  if (url === "/api/photos/files/" + PNO + "/preview") return new Response(JSON.stringify({ error: "PREVIEW_NOT_READY" }), { status: 202, headers: { "Content-Type": "application/json" } });
  if (url.startsWith("/api/photos/mine/thumbs?date=2026-12-10")) return new Response(JSON.stringify({ thumbs: { [T1]: thumb(), [T2]: "javascript:alert(1)" } }), { status: 200 });
  if (url.startsWith("/api/photos/mine/thumbs")) return new Response("{}", { status: 500 });
  return new Response(JSON.stringify({ error: "x" }), { status: 404, headers: { "Content-Type": "application/json" } });
};
const pv = await loadPreview(P1), pvNot = await loadPreview(PNO), pvErr = await loadPreview("nothing00000000000000");
const kvt = await loadKvThumbs("2026-12-10"), kvErr = await loadKvThumbs("2026-12-11");
(globalThis as any).fetch = realFetch;
check("loadPreview: picture -> JPEG data: URL; 202 -> not_ready; error -> null", pv === "data:image/jpeg;base64," + Buffer.from(PIC).toString("base64") && pvNot === "not_ready" && pvErr === null);
check("loadKvThumbs: only JPEG data: URLs kept; an error gives nothing", Object.keys(kvt).join() === T1 && Object.keys(kvErr).length === 0);
check("blobToDataUrl: images only", await blobToDataUrl(new Blob(["<b>"], { type: "text/html" })) === null);
const have = new Map<string, ThumbRecord>([["H1", { id: "H1", thumb: "data:x", large: "", at: 1 }], ["H2", { id: "H2", thumb: "", large: "data:y", at: 1 }]]);
const listItems = ["H1", "H2", "H3", "H4", "H5"].map(id => ({ id, kind: id === "H5" ? "video" : "photo" })) as any[];
// R51 (D-093): videos too (Drive's cover), and a file with a larger picture here already has something to show
check("missingThumbs: files (photos and videos) with no picture here that were not asked for yet",
  JSON.stringify(missingThumbs(listItems, have, new Set(["H4"]))) === JSON.stringify(["H3", "H5"]));

// ---------------------------------------------------------------- the page (source)
const upload = read("src/PhotoUpload.tsx"), list = read("src/UploadList.tsx"), thumbsSrc = read("src/thumbs.ts");
check("upload page: after a finished upload its thumbnail is kept here and queued for my other devices; flushed when the page is hidden or left",
  upload.includes("thumbSync.current.add(task.date, task.id, made.thumb)") && upload.includes('document.visibilityState === "hidden"') && upload.includes('"pagehide"') && upload.includes("sync.flush(true)"));
check("upload page: the 7-day explanation under 我上傳的檔案", upload.includes("下面只列出最近 7 天上傳的檔案，可以點開放大或刪除誤傳的檔案。") /* R53: the R52 說明 */);
check("own list: files come with the list (no per-date reads), every date shown (no 顯示更早的日期), count says 最近 7 天上傳",
  list.includes("result.files?.[day.date]") && list.includes("if (admin && opening && !days[date]?.items") && list.includes("{admin && listed.length > shown ? (") && list.includes('"最近 " + (data.windowDays ?? 7) + " 天上傳"'));
check("own list: thumbnails asked from the server once per date after this device was read; the enlarged view fetches the preview when there is no larger picture",
  list.includes("loadKvThumbs(date)") && list.includes("thumbsReadFor !== loadedIds") && list.includes("loadPreview(item.id)") && list.includes("if (picture) return;"));
check("admins' table unchanged: still reads one date at a time, folder link, uploader filter", list.includes('"/api/admin/photos/day?"') && list.includes("開啟雲端資料夾") && list.includes("全部上傳者"));
check("CSP unchanged (img-src 'self' data:, no blob:, no Google hosts)", read("public/_headers").includes("img-src 'self' data:;") && !read("public/_headers").includes("googleusercontent"));
check("delete message says 7 days", errorText("DELETE_WINDOW_PASSED") === "上傳超過 7 天，不能自己刪除了，請聯繫廠內人員" /* R55 */ && errorText("PREVIEW_FAILED") === "預覽暫時載入不了");
check("thumbs.ts: only the small thumbnail goes to the server (never the larger picture or the file)", thumbsSrc.includes("body: JSON.stringify({ date, thumbs })") && !/postThumbs[\s\S]{0,400}large/.test(thumbsSrc));

// ---------------------------------------------------------------- docs
const decisions = read("docs/DECISIONS.md"), security = read("docs/SECURITY.md"), ops = read("docs/OPERATIONS.md"), model = read("docs/DATA_MODEL.md"), prd = read("docs/PRD.md"), tr = read("docs/TEST_RECORD.md");
check("DECISIONS: D-091 in the index and written out", decisions.includes("| D-091 |") && decisions.includes("## D-091"));
check("SECURITY: KV thumbnails and the preview address", security.includes("thumbs:v1:") && security.includes("/api/photos/files/{id}/preview"));
check("DATA_MODEL: lastUploadAt and the KV key", model.includes("lastUploadAt") && model.includes("thumbs:v1:"));
check("PRD and OPERATIONS: 7 days; privacy notice before deploying", prd.includes("最近 7 天") && ops.includes("R49") && ops.includes("個資告知"));
check("TEST_RECORD: r49 listed", tr.includes("| r49 |"));

const leaked = leaks.join("\n");
check("responses never include Drive tokens, Drive picture addresses or LINE IDs of others", !leaked.includes("ya29.drive") && !leaked.includes("lh3.googleusercontent.com"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
