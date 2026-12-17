// R29 (2026-12-08): photos (D-070) — date folder first, delete a wrong upload (own within 24 hours, admins any time;
// Drive trash, record removed, audit), lists grouped by date with size and folder, which file uploads next.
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
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields } } : { missing: n }; }));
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

// ================================================================ R29
import { nextTask, PARALLEL } from "../src/PhotoUpload";
import { ACTION_LABELS } from "../worker/backup";
// Drive: moving a file to the trash
const trashed: string[] = []; let trashMode: "ok" | "404" | "500" = "ok";
const inner = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if ((init.method ?? "GET") === "PATCH" && url.startsWith("https://www.googleapis.com/drive/v3/files/")) {
    if (new Headers(init.headers).get("Authorization") !== "Bearer ya29.drive") return res(401, {});
    const id = decodeURIComponent(url.split("/files/")[1].split("?")[0]);
    if (trashMode === "404") return res(404, {});
    if (trashMode === "500") return res(500, {});
    if (JSON.parse(init.body).trashed === true) trashed.push(id);
    return res(200, { id, trashed: true });
  }
  return inner(input, init);
};
const V = "U" + "1".repeat(32), W = "U" + "2".repeat(32), N = "U" + "3".repeat(32);
const ckV = await login(V), ckW = await login(W), ckN = await login(N);
for (const s of [V, W]) store.set("volunteers/" + s, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "志工" + s.slice(-1) } } });
const csV = await csrf(ckV), csW = await csrf(ckW), csN = await csrf(ckN);
const J = async (r: Response | Promise<Response>) => { const x = await r; return { status: x.status, body: await x.json() as any }; };
const folderCall = (date: string, ck = ckV, cs: string | null = csV) => call("POST", "/api/photos/folders", { ...H(ck, cs), "Content-Type": "application/json" }, JSON.stringify({ date }));

// ---------- date folder first
const before = folders.size;
let r = await J(folderCall(today));
const dateFolder = store.get("driveFolders/" + today)?.fields.folderId?.stringValue;
check("POST /api/photos/folders (volunteer) makes the date folder in 照片", r.status === 200 && r.body.ok === true && Boolean(dateFolder) && folders.size === before + 2 &&
  folders.get(dateFolder!)?.name === today, { r, size: folders.size, before });
r = await J(folderCall(today));
check("second call reuses it (no new folder)", r.status === 200 && folders.size === before + 2 && store.get("driveFolders/" + today)?.fields.folderId?.stringValue === dateFolder);
check("folder call: bad date 400, CSRF 403, other origin 403, not a member 403, GET 405",
  (await folderCall("2026-13-01")).status === 400 && (await folderCall(today, ckV, null)).status === 403 &&
  (await call("POST", "/api/photos/folders", { ...H(ckV, csV, "https://evil.test"), "Content-Type": "application/json" }, JSON.stringify({ date: today }))).status === 403 &&
  (await folderCall(today, ckN, csN)).status === 403 && (await call("GET", "/api/photos/folders", { Cookie: ckV })).status === 405);
const uploadFile = await create("IMG_9.jpg", 1000, today, ckV, csV);
check("an upload after it goes into the same date folder", uploadFile.status === 201 && [...sessions.values()].pop()?.parent === dateFolder);

// ---------- lists: delete permission, date groups
// R35: the summaries go too, so the next list rebuilds them from the records seeded below
for (const [k] of [...store.entries()].filter(([p]) => /^(photoUploads|photoDays|photoUserDays|photoUsers|photoStats)\//.test(p))) store.delete(k);
const NOW = Date.now(), HOUR = 3600e3;
const seed = (id: string, f: { by: string; date: string; hoursAgo: number; size?: number; folder?: string }) => store.set("photoUploads/" + id, { v: 1, fields: {
  uploadedBy: { stringValue: f.by }, fileName: { stringValue: id + ".jpg" }, originalFileName: { stringValue: id + ".jpg" }, kind: { stringValue: "photo" },
  sizeBytes: { integerValue: String(f.size ?? 1048576) }, date: { stringValue: f.date }, uploadedAt: { timestampValue: new Date(NOW - f.hoursAgo * HOUR).toISOString() },
  uploaderName: { stringValue: "志工" }, uploaderCode: { stringValue: "V1" }, driveFileId: { stringValue: "drv-" + id }, folderId: { stringValue: f.folder ?? "fold-x" }, status: { stringValue: "completed" } } });
const id = (s: string) => s.padEnd(20, "0");
const NEW1 = id("Newone"), NEW2 = id("Newtwo"), OLD1 = id("Oldone"), MID1 = id("Midone"), WFILE = id("Wfile"), GONE = id("Gone"), FAILS = id("Fails");
seed(NEW1, { by: V, date: "2026-12-05", hoursAgo: 1, size: 2 * 1048576, folder: "fold-a" });
seed(NEW2, { by: V, date: "2026-12-05", hoursAgo: 23, size: 3 * 1048576, folder: "fold-a" });
// R49: 7 days (168 hours) instead of 24 hours
seed(OLD1, { by: V, date: "2026-12-01", hoursAgo: 170, folder: "fold-b" });
seed(MID1, { by: V, date: "2026-12-01", hoursAgo: 100, folder: "fold-b" });
seed(WFILE, { by: W, date: "2026-12-01", hoursAgo: 2, folder: "fold-b" });
let mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
let mineDay = await J(call("GET", "/api/photos/mine/day?date=2026-12-05", { Cookie: ckV }));
const oldDay = await J(call("GET", "/api/photos/mine/day?date=2026-12-01", { Cookie: ckV }));
const byId = (list: any[], key: string) => list.find((x: any) => x.id === key);
check("R49 my list: own files within 7 days can be deleted (and until when); a file uploaded 170 hours ago is no longer listed", byId(mineDay.body.items, NEW1).canDelete === true && byId(mineDay.body.items, NEW2).canDelete === true &&
  byId(oldDay.body.items, MID1).canDelete === true && !byId(oldDay.body.items, OLD1) && !byId(mine.body.files["2026-12-01"], OLD1) &&
  Math.abs(Date.parse(byId(mineDay.body.items, NEW1).deleteUntil) - (NOW - HOUR + 168 * HOUR)) < 2000, mineDay.body.items);
check("my list by date: newest date first, count and size per date (only files of the last 7 days), no Drive folder or IDs", JSON.stringify(mine.body.days) === JSON.stringify([
  { date: "2026-12-05", count: 2, bytes: 5 * 1048576, videos: 0 }, { date: "2026-12-01", count: 1, bytes: 1048576, videos: 0 }]) &&
  mineDay.body.items.every((x: any) => !("folderId" in x) && !("fileUrl" in x)), mine.body.days);
let all = await J(call("GET", "/api/admin/photos", { Cookie: ckC }));
const allDay = await J(call("GET", "/api/admin/photos/day?date=2026-12-01", { Cookie: ckC }));
check("admin list: every file can be deleted (older than 7 days too); dates have the date folder link; items carry no folder ID", allDay.body.items.length === 3 && allDay.body.items.every((x: any) => x.canDelete === true && x.deleteUntil === null && !("folderId" in x)) &&
  all.body.days.find((g: any) => g.date === "2026-12-01").folderUrl === "https://drive.google.com/drive/folders/fold-b" && all.body.days.find((g: any) => g.date === "2026-12-01").count === 3, all.body.days);

// ---------- delete
const delFile = (key: string, ck = ckV, cs: string | null = csV) => call("DELETE", "/api/photos/files/" + key, H(ck, cs));
const audits = () => [...store.values()].filter(d => d.fields.action?.stringValue === "photo_delete");
check("delete: CSRF 403, other origin 403, bad id 404, GET 405", (await delFile(NEW1, ckV, null)).status === 403 &&
  (await call("DELETE", "/api/photos/files/" + NEW1, H(ckV, csV, "https://evil.test"))).status === 403 && (await delFile("bad!", ckV)).status === 404 &&
  (await call("GET", "/api/photos/files/" + NEW1, { Cookie: ckV })).status === 405 && store.has("photoUploads/" + NEW1));
r = await J(delFile(NEW1));
check("own file within 7 days: Drive file to the trash, record removed, audit photo_delete with the file name", r.status === 200 && r.body.deleted === true && r.body.driveTrashed === true &&
  trashed.includes("drv-" + NEW1) && !store.has("photoUploads/" + NEW1) && audits().length === 1 &&
  audits()[0].fields.targetName.stringValue.includes(NEW1 + ".jpg") && audits()[0].fields.target.stringValue === "photoUploads/" + NEW1 && audits()[0].fields.actorSub.stringValue === V, r);
r = await J(delFile(OLD1));
check("own file after 7 days: refused (DELETE_WINDOW_PASSED), nothing changed", r.status === 403 && r.body.error === "DELETE_WINDOW_PASSED" && store.has("photoUploads/" + OLD1) && !trashed.includes("drv-" + OLD1));
clockOffset = 146 * HOUR;
r = await J(delFile(NEW2));
check("the 7 days count from the upload time (23 h + 146 h later: refused)", r.status === 403 && r.body.hours === 168 && store.has("photoUploads/" + NEW2));
clockOffset = 0;
check("someone else's file: not found for a volunteer", (await delFile(WFILE)).status === 404 && store.has("photoUploads/" + WFILE));
r = await J(delFile(OLD1, ckC, csC));
check("admin deletes any file at any time", r.status === 200 && !store.has("photoUploads/" + OLD1) && trashed.includes("drv-" + OLD1) && audits().length === 2);
seed(GONE, { by: V, date: "2026-12-05", hoursAgo: 1 });
store.delete("photoStats/summary"); // R35: seeded straight into the records, so the summaries are rebuilt at the next list
trashMode = "404";
r = await J(delFile(GONE));
check("file already gone from Drive: record removed anyway", r.status === 200 && r.body.driveTrashed === false && !store.has("photoUploads/" + GONE));
seed(FAILS, { by: V, date: "2026-12-05", hoursAgo: 1 });
trashMode = "500";
r = await J(delFile(FAILS));
check("Drive error: 502 DRIVE_DELETE_FAILED, record kept (can try again)", r.status === 502 && r.body.error === "DRIVE_DELETE_FAILED" && store.has("photoUploads/" + FAILS));
trashMode = "ok";
check("deleted twice: second time not found", (await delFile(NEW1)).status === 404);
mine = await J(call("GET", "/api/photos/mine", { Cookie: ckV }));
mineDay = await J(call("GET", "/api/photos/mine/day?date=2026-12-05", { Cookie: ckV }));
check("list after deleting: counts and dates updated", mine.body.all === 3 && !byId(mineDay.body.items, NEW1) && mine.body.days[0].count === 2 && mine.body.days.length === 2, mine.body);
check("audit action has a Chinese name", ACTION_LABELS.photo_delete === "刪除上傳的照片或影片");

// ---------- which file uploads next (the page)
const t = (key: string, name: string, state = "待上傳") => ({ key, name, state });
const queue = [t("a", "a.jpg"), t("v1", "v1.mp4"), t("v2", "v2.mov"), t("b", "b.png"), t("c", "c.heic"), t("d", "d.jpg")];
check("3 at a time", PARALLEL === 3 && nextTask(queue, new Set(["a", "b", "c"])) === null);
check("in the order chosen: the first waiting file (a photo)", nextTask(queue, new Set())?.key === "a");
check("a video starts when no other video is uploading", nextTask(queue, new Set(["a"]))?.key === "v1");
check("while a video uploads, the next video waits and photos go past it", nextTask(queue, new Set(["a", "v1"]))?.key === "b");
check("paused, failed and finished files are not started again by themselves", nextTask([t("x", "x.jpg", "已暫停"), t("y", "y.jpg", "失敗"), t("z", "z.jpg", "完成")], new Set()) === null);
const leaked = leaks.join("\n");
check("responses never include Drive tokens or session URLs", !leaked.includes("ya29.drive") && !leaked.includes("upload.drive.test"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
