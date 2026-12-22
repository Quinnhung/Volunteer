// R50 (2026-12-17, D-092): 照片加浮水印 — the Worker calling the watermark Apps Script (settings, admins, list, run, scan,
// the script's answers), the page, the photo viewer fix, and the Apps Script itself (gas/) run in Node with a fake Drive.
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

// ================================================================ R50
import { FOLDERS_KEY, WEB_SECONDS, foldersFrom, forgetWatermarkFolders, gasConfig, resultFrom } from "../worker/watermark";
import { resetLimits, take } from "../worker/rateLimit";
import { ACTION_LABELS } from "../worker/backup";
import { addResult, MAX_ROUNDS } from "../src/WatermarkPanel";
import { errorText } from "../src/scheduleFormat";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (f: string) => readFileSync((process.env.VFS_ROOT ?? process.cwd()) + "/" + f, "utf8");
const GAS = "https://script.google.com/macros/s/AKfycbx" + "A".repeat(40) + "/exec";
const TOKEN = "t0k3n-" + "x".repeat(40);

// ---------- KV
const kv = new Map<string, string>(); const kvPuts: Array<{ key: string; ttl?: number }> = [];
env.VFS_CACHE = { async get(k: string) { return kv.get(k) ?? null; }, async put(k: string, v: string, o?: any) { kv.set(k, v); kvPuts.push({ key: k, ttl: o?.expirationTtl }); }, async delete(k: string) { kv.delete(k); } };

// ---------- the Apps Script Web App
type GasMode = "ok" | "busy" | "html" | "token" | "notfound" | "error500" | "timeout" | "network" | "fail";
let gasMode: GasMode = "ok";
const gasCalls: Array<{ url: string; body: any; method: string; redirect: string }> = [];
let gasFolders: any[] = [];
let gasRun: any = {};
const inner = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  if (url.startsWith("https://script.google.com/")) {
    gasCalls.push({ url, body: JSON.parse(init.body), method: init.method, redirect: init.redirect });
    if (gasMode === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
    if (gasMode === "network") throw new TypeError("fetch failed");
    if (gasMode === "error500") return new Response("x", { status: 500 });
    if (gasMode === "html") return new Response("<!DOCTYPE html><html>Script function not found</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    if (gasMode === "busy") return res(200, { status: "busy", code: "BUSY", message: "目前已有另一個水印任務正在執行中" });
    if (gasMode === "token") return res(200, { status: "error", code: "TOKEN_INVALID", message: "驗證失敗" });
    if (gasMode === "notfound") return res(200, { status: "error", code: "FAILED", message: "找不到指定的資料夾：x" });
    if (gasMode === "fail") return res(200, { status: "error", code: "FAILED", message: "Exception: 服務呼叫次數過多" });
    const b = JSON.parse(init.body);
    if (b.action === "listFolders") return res(200, { status: "ok", folders: gasFolders });
    return res(200, { status: "ok", data: gasRun });
  }
  return inner(input, init);
};
const V = "U" + "1".repeat(32);
const ckV = await login(V);
store.set("volunteers/" + V, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "志工" } } });
const J = async (r: Response | Promise<Response>) => { const x = await r; const t = await x.text(); let b: any = null; try { b = JSON.parse(t); } catch {} return { status: x.status, body: b, text: t }; };
const listFolders = () => J(call("GET", "/api/admin/watermark/folders", { Cookie: ckC }));
const post = (path: string, body: unknown, ck = ckC, cs: string | null = csC, origin = ORIGIN) => J(call("POST", "/api/admin/watermark/" + path, { ...H(ck, cs, origin), "Content-Type": "application/json" }, JSON.stringify(body)));
const audits = () => [...store.values()].filter(d => d.fields.action?.stringValue === "photo_watermark");

// ---------------------------------------------------------------- settings
check("gasConfig: both settings and an Apps Script /exec address; otherwise off",
  gasConfig({ GAS_WATERMARK_URL: GAS, GAS_WATERMARK_WEBHOOK_TOKEN: TOKEN } as any)?.url === GAS && gasConfig({ GAS_WATERMARK_URL: GAS } as any) === null &&
  gasConfig({ GAS_WATERMARK_URL: GAS.replace("https", "http"), GAS_WATERMARK_WEBHOOK_TOKEN: TOKEN } as any) === null &&
  gasConfig({ GAS_WATERMARK_URL: "https://evil.test/macros/s/" + "A".repeat(40) + "/exec", GAS_WATERMARK_WEBHOOK_TOKEN: TOKEN } as any) === null &&
  gasConfig({ GAS_WATERMARK_URL: GAS.replace("/exec", "/dev"), GAS_WATERMARK_WEBHOOK_TOKEN: TOKEN } as any) === null);
let r = await listFolders();
check("not set up: the list says configured false (no call to the script); run refused 409 WATERMARK_NOT_CONFIGURED",
  r.status === 200 && r.body.configured === false && gasCalls.length === 0 && (await post("scan", {})).body.error === "WATERMARK_NOT_CONFIGURED");
env.GAS_WATERMARK_URL = GAS; env.GAS_WATERMARK_WEBHOOK_TOKEN = TOKEN;
check("only admins: no login 401, volunteer 403 (all admins may use it)",
  (await J(call("GET", "/api/admin/watermark/folders"))).status === 401 && (await J(call("GET", "/api/admin/watermark/folders", { Cookie: ckV }))).status === 403);

// ---------------------------------------------------------------- folder list
gasFolders = [
  { id: "fold2026111aaaaaaaaaa", name: "2026-11-20", displayPath: "2026-11 / 2026-11-20" },
  { id: "fold2026121bbbbbbbbbb", name: "2026-12-16", displayPath: "2026-12-16" },
  { id: "bad id with spaces", name: "x" }, { id: "fold2026120cccccccccc", name: "2026-12-01", displayPath: "2026-12 / 2026-12-01" },
];
gasCalls.length = 0;
r = await listFolders();
check("list: one POST to the script with action listFolders and the secret in the body (not the address), redirect followed",
  r.status === 200 && r.body.configured === true && gasCalls.length === 1 && gasCalls[0].method === "POST" && gasCalls[0].url === GAS &&
  gasCalls[0].body.action === "listFolders" && gasCalls[0].body.token === TOKEN && !gasCalls[0].url.includes(TOKEN) && gasCalls[0].redirect === "follow", gasCalls);
check("list: bad IDs dropped, newest date first, shown with the month folder", JSON.stringify(r.body.folders.map((f: any) => f.path)) === JSON.stringify(["2026-12-16", "2026-12 / 2026-12-01", "2026-11 / 2026-11-20"]) &&
  r.body.seconds === WEB_SECONDS && kv.has(FOLDERS_KEY) && kvPuts.find(p => p.key === FOLDERS_KEY)?.ttl === 600);
check("answers never carry the secret or the script address", !r.text.includes(TOKEN) && !r.text.includes("script.google.com"));

// ---------------------------------------------------------------- run one folder
gasRun = { processed: 3, skippedAlreadyDone: 2, skippedHeic: 1, removedOrphans: 0, errors: [], archiveConflicts: [], done: true, remaining: 0, moreFolders: false, elapsedSeconds: 12.4, details: [{ file: "a.jpg" }] };
check("run: no CSRF 403, other origin 403, volunteer 403, GET 405",
  (await post("run", { folderId: "fold2026111aaaaaaaaaa" }, ckC, null)).status === 403 &&
  (await post("run", { folderId: "fold2026111aaaaaaaaaa" }, ckC, csC, "https://evil.test")).status === 403 &&
  (await J(call("POST", "/api/admin/watermark/run", { ...H(ckV, await csrf(ckV)), "Content-Type": "application/json" }, "{}"))).status === 403 &&
  (await J(call("GET", "/api/admin/watermark/run", { Cookie: ckC }))).status === 405);
gasCalls.length = 0;
r = await post("run", { folderId: "fold2026111aaaaaaaaaa" });
check("run: the script gets action run, the folder ID and maxSeconds 60; answer has the counts (no file details)",
  r.status === 200 && gasCalls.length === 1 && gasCalls[0].body.action === "run" && gasCalls[0].body.targetFolderId === "fold2026111aaaaaaaaaa" && gasCalls[0].body.maxSeconds === 60 &&
  r.body.done === true && r.body.processed === 3 && r.body.skippedAlreadyDone === 2 && r.body.skippedHeic === 1 && r.body.seconds === 12 && !("details" in r.body), { r: r.body, gasCalls });
check("run: written to the audit log (photo_watermark, folder and count)", audits().length === 1 &&
  audits()[0].fields.targetName.stringValue === "2026-11 / 2026-11-20（加水印 3 張）" && audits()[0].fields.actorSub.stringValue === C && ACTION_LABELS.photo_watermark === "照片加浮水印");
gasCalls.length = 0;
check("run: a folder not in the list -> the list is read again once, then 404; a malformed ID 400 (nothing sent)",
  (await post("run", { folderId: "notInTheListxxxxxxxx" })).body.error === "WATERMARK_FOLDER_NOT_FOUND" && gasCalls.length === 1 && gasCalls[0].body.action === "listFolders" &&
  (await post("run", { folderId: "../../x" })).status === 400 && (await post("run", {})).status === 400 && gasCalls.length === 1);
forgetWatermarkFolders(); kv.delete(FOLDERS_KEY); gasCalls.length = 0;
r = await post("run", { folderId: "fold2026121bbbbbbbbbb" });
check("run after a restart (no remembered list): the list is read first, then the folder runs", r.status === 200 && gasCalls.map(c => c.body.action).join() === "listFolders,run");
gasRun = { processed: 0, skippedAlreadyDone: 5, skippedHeic: 0, errors: [], archiveConflicts: [], done: true };
const before = audits().length;
r = await post("run", { folderId: "fold2026121bbbbbbbbbb" });
check("nothing new done: no audit log entry", r.status === 200 && audits().length === before);

// ---------------------------------------------------------------- scan
gasRun = { processed: 4, skippedAlreadyDone: 0, skippedHeic: 0, removedOrphans: 2, errors: [{ file: "2026-12-16/broken.jpg", error: "x" }], archiveConflicts: ["2026-12-16"],
  timeLimitReached: true, done: false, remaining: 7, moreFolders: true, elapsedSeconds: 61 };
gasCalls.length = 0;
r = await post("scan", {});
check("scan: action scan without a folder; not done yet, 7 remaining, more folders; failures and archive conflicts listed",
  gasCalls[0].body.action === "scan" && !("targetFolderId" in gasCalls[0].body) && r.body.done === false && r.body.remaining === 7 && r.body.moreFolders === true &&
  r.body.errorCount === 1 && r.body.errors[0] === "2026-12-16/broken.jpg" && r.body.removedOrphans === 2 && r.body.archiveConflicts[0] === "2026-12-16", r.body);
check("scan audit: 巡檢新照片 with removed and failed counts", audits().at(-1)?.fields.targetName.stringValue === "巡檢新照片（加水印 4 張、移除 2 個原檔已刪除的水印檔、失敗 1 張）");

// ---------------------------------------------------------------- script answers
const mode = async (m: GasMode) => { gasMode = m; const x = await post("scan", {}); gasMode = "ok"; return x; };
const busy = await mode("busy"), html = await mode("html"), tok = await mode("token"), nf = await mode("notfound"), e500 = await mode("error500"), slow = await mode("timeout"), net = await mode("network"), other = await mode("fail");
check("busy (the nightly run or another admin) -> 409 WATERMARK_BUSY", busy.status === 409 && busy.body.error === "WATERMARK_BUSY");
check("an HTML page instead of JSON (script error, quota, deployment) -> 502 WATERMARK_BAD_RESPONSE, the page is not passed on",
  html.status === 502 && html.body.error === "WATERMARK_BAD_RESPONSE" && !html.text.includes("Script function"));
check("wrong secret -> 502 WATERMARK_TOKEN_INVALID; folder gone -> 404; status 500 -> 502; timeout or no connection -> 504",
  tok.body.error === "WATERMARK_TOKEN_INVALID" && nf.status === 404 && e500.body.error === "WATERMARK_FAILED" && slow.status === 504 && slow.body.error === "WATERMARK_TIMEOUT" && net.body.error === "WATERMARK_UNREACHABLE");
check("other script errors: 502 with the script's short message", other.status === 502 && other.body.detail === "Exception: 服務呼叫次數過多");
resetLimits();
for (let i = 0; i < 60; i++) take("watermark:" + C, { limit: 60, windowMs: 600000 });
const limited = await post("scan", {});
resetLimits();
check("more than 60 calls in 10 minutes -> 429", limited.status === 429);
check("result checks: control characters removed, at most 20 failures listed, done from timeLimitReached when missing",
  resultFrom({ data: { errors: Array.from({ length: 25 }, (_, i) => ({ file: "a\u0000b" + i })), timeLimitReached: false } }).errors.length === 20 &&
  resultFrom({ data: { errors: [{ file: "a\u0000b" }] } }).errors[0] === "a b" && resultFrom({ data: { timeLimitReached: false } }).done === true &&
  resultFrom({ data: {} }).done === false && foldersFrom({ folders: "x" }).length === 0);

// ---------------------------------------------------------------- the page
const t1 = addResult({ processed: 0, skipped: 0, heic: 0, removed: 0, errors: [], errorCount: 0, conflicts: [], done: false, rounds: 0 } as any,
  { done: false, processed: 4, skippedAlreadyDone: 1, skippedHeic: 2, removedOrphans: 1, remaining: 3, moreFolders: false, errorCount: 1, errors: ["x.jpg"], archiveConflicts: ["d"], seconds: 60 });
const t2 = addResult(t1, { done: true, processed: 3, skippedAlreadyDone: 5, skippedHeic: 2, removedOrphans: 0, remaining: 0, moreFolders: false, errorCount: 0, errors: [], archiveConflicts: ["d"], seconds: 20 });
check("page totals: processed and removed add up, skipped is the last call's, conflicts once, done from the last call",
  t2.processed === 7 && t2.removed === 1 && t2.skipped === 5 && t2.heic === 2 && t2.errorCount === 1 && t2.conflicts.length === 1 && t2.done === true && t2.rounds === 2 && MAX_ROUNDS === 30);
const panel = read("src/WatermarkPanel.tsx"), reports = read("src/Reports.tsx");
check("page: fold 照片加浮水印 in 資料報表 for every admin; folder list, 處理這個資料夾, 巡檢所有新照片, calls again until done",
  reports.includes('<Fold title="照片加浮水印">') && !/superAdmin \? \(\s*<Fold title="照片加浮水印"/.test(reports) && panel.includes("處理這個資料夾") && panel.includes("巡檢所有新照片") &&
  panel.includes("if (result.done) break;") && panel.includes('"/api/admin/watermark/folders"'));
check("page: never sees the script address or secret (only the setting names in a hint)", !panel.includes("script.google") && [...panel.matchAll(/fetch\(|getJson|postJson\("([^"]+)/g)].length > 0 && !panel.includes("fetch("));
check("error messages in Chinese", errorText("WATERMARK_BUSY").startsWith("另一個加水印的工作") && errorText("WATERMARK_NOT_CONFIGURED").includes("GAS_WATERMARK_URL"));
const css = read("src/styles.css");
check("photo viewer: facts in two shrinkable columns, the file name on its own row (long names no longer widen it)",
  css.includes(".photo-viewer-facts { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }") && css.includes(".photo-viewer-facts > div:first-child { grid-column: 1 / -1; }") && css.includes(".photo-viewer > * { min-width: 0; }"));

// ================================================================ the Apps Script itself (gas/), run in Node with a fake Drive
type F = { id: string; name: string; mimeType: string; parents: string[]; trashed: boolean; description?: string; createdTime?: string };
const dfiles = new Map<string, F>(); let fseq = 0; const changes: Array<{ fileId: string; file: F | null; removed: boolean }> = [];
const FOLDER = "application/vnd.google-apps.folder";
const snap = (f: F) => JSON.parse(JSON.stringify(f));
const add = (name: string, parent: string, mimeType = "image/jpeg", extra: Partial<F> = {}) => {
  const f: F = { id: "f" + (++fseq), name, mimeType, parents: [parent], trashed: false, createdTime: "2026-12-10T00:00:00Z", ...extra };
  dfiles.set(f.id, f); changes.push({ fileId: f.id, file: snap(f), removed: false }); return f;
};
const Drive = {
  Files: {
    list(o: any) {
      const q = String(o.q);
      const parent = q.match(/'([^']+)' in parents/)![1];
      const name = q.match(/name = '([^']+)'/)?.[1];
      let list = [...dfiles.values()].filter(f => f.parents.includes(parent) && !f.trashed);
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) list = list.filter(f => f.mimeType === FOLDER);
      if (q.includes("mimeType contains 'image/'")) list = list.filter(f => f.mimeType.startsWith("image/"));
      if (name) list = list.filter(f => f.name === name);
      if (o.orderBy === "name desc") list.sort((a, b) => (a.name < b.name ? 1 : -1));
      return { files: list.map(snap), nextPageToken: null };
    },
    get(id: string) { const f = dfiles.get(id); if (!f) throw new Error("File not found: " + id); return snap(f); },
    update(res: any, id: string, _blob: any, o: any = {}) {
      const f = dfiles.get(id)!;
      if (res.trashed !== undefined) f.trashed = res.trashed;
      if (res.description !== undefined) f.description = res.description;
      if (o.addParents) f.parents = [...f.parents.filter(p => p !== o.removeParents), o.addParents];
      changes.push({ fileId: id, file: snap(f), removed: false }); return snap(f);
    },
    create(res: any) { return add(res.name, res.parents[0], res.mimeType ?? "image/jpeg", { description: res.description }); },
  },
  Changes: {
    getStartPageToken() { return { startPageToken: String(changes.length) }; },
    list(token: string) { return { changes: changes.slice(Number(token)), newStartPageToken: String(changes.length) }; },
  },
};
const props = new Map<string, string>(); let locked = false; let clock = Date.UTC(2026, 11, 17, 3);
class FakeDate extends Date { static now() { return clock; } }
const gasCtx: any = {
  Drive, Logger: { log() {} }, Session: { getScriptTimeZone: () => "Asia/Taipei" },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => { props.set(k, v); }, deleteProperty: (k: string) => { props.delete(k); } }) },
  LockService: { getScriptLock: () => ({ tryLock: () => (locked ? false : (locked = true)), releaseLock: () => { locked = false; } }) },
  ContentService: { createTextOutput: (t: string) => ({ text: t, setMimeType() { return this; } }), MimeType: { JSON: "json" } },
  Utilities: { formatDate: (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "/") },
  Date: FakeDate, JSON, Math, String, Number, Object, Array, isFinite, Uint8Array, Int32Array, Error, RegExp, Set,
};
vm.createContext(gasCtx);
const gasSource = read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs") + "\n" + read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs");
vm.runInContext(gasSource, gasCtx);
// the image work itself (decoding, cropping, the date) is replaced: each photo takes 15 seconds of the fake clock
let failName = "";
gasCtx.prefetchBatchThumbnails_ = (batch: any[]) => batch.map(() => null);
gasCtx.processSingleImageWithPrefetch_ = (item: any, _b: any, wmFolder: string, out: string, text: string) => {
  clock += 15000;
  if (item.name === failName) throw new Error("decode failed");
  Drive.Files.create({ name: out, parents: [wmFolder], description: "[WM_DONE] " + text + " | 來源ID:" + item.id });
  return { file: item.name };
};
const web = (body: any) => JSON.parse(gasCtx.doPost({ postData: { contents: JSON.stringify(body) } }).text);
const root = add("照片", "drive-root", FOLDER);
const outside = add("別的資料夾", "drive-root", FOLDER);
const m11 = add("2026-11", root.id, FOLDER);
const d1120 = add("2026-11-20", m11.id, FOLDER);
const p1 = add("IMG_1_V1.jpg", d1120.id), p2 = add("IMG_2_V1.jpg", d1120.id), p3 = add("IMG_3_V1.jpg", d1120.id);
add("IMG_4_V1.heic", d1120.id, "image/heic");
const wmOld = add("已加水印_WM", d1120.id, FOLDER);
add("IMG_3_V1_wm.jpg", wmOld.id, "image/jpeg", { description: "[WM_DONE] x | 來源ID:" + p3.id });
const d1216 = add("2026-12-16", root.id, FOLDER);
add("IMG_9_V1.jpg", d1216.id);

check("GAS: VFS_Jpgwm_Config.gs in the repo has no folder ID and no secret", /ROOT_FOLDER_ID: ''/.test(read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs")) && /GAS_WATERMARK_WEBHOOK_TOKEN: ''/.test(read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs")) &&
  !/['"](?!GAS_WATERMARK_WEBHOOK_TOKEN)[A-Za-z0-9_-]{25,}['"]/.test(read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs")));
props.set("ROOT_FOLDER_ID", root.id);
let g = web({ token: "anything", action: "listFolders" });
check("GAS: no secret set in the script properties -> every web call refused (TOKEN_NOT_SET)", g.status === "error" && g.code === "TOKEN_NOT_SET");
props.set("GAS_WATERMARK_WEBHOOK_TOKEN", TOKEN);
g = web({ token: TOKEN + "x", action: "listFolders" });
const viaQuery = JSON.parse(gasCtx.doPost({ parameter: { token: TOKEN, action: "listFolders" } }).text);
const getCall = JSON.parse(gasCtx.doGet({ parameter: { token: TOKEN, action: "listFolders" } }).text);
check("GAS: wrong secret refused; a secret in the address is not accepted; GET does nothing (POST_ONLY)", g.code === "TOKEN_INVALID" && viaQuery.code === "TOKEN_INVALID" && getCall.code === "POST_ONLY");
g = web({ token: TOKEN, action: "listFolders" });
check("GAS: listFolders lists the date folders (month / date) and moves nothing",
  JSON.stringify(g.folders.map((f: any) => f.displayPath).sort()) === JSON.stringify(["2026-11 / 2026-11-20", "2026-12-16"]) && dfiles.get(d1216.id)!.parents[0] === root.id);
g = web({ token: TOKEN, action: "run", targetFolderId: d1120.id });
check("GAS: run one folder -> 2 new (IMG_3 already done), HEIC skipped, done; nothing outside that folder", g.status === "ok" && g.data.processed === 2 &&
  g.data.skippedAlreadyDone === 1 && g.data.skippedHeic === 1 && g.data.done === true && g.data.remaining === 0 &&
  [...dfiles.values()].filter(f => f.name.endsWith("_wm.jpg") && !f.trashed).length === 3, g.data);
g = web({ token: TOKEN, action: "run", targetFolderId: outside.id });
check("GAS: a folder outside the photos folder is refused (and the error has no program details)", g.status === "error" && String(g.message).includes("找不到指定的資料夾") && !("stack" in g));
check("GAS: run without a folder refused; unknown action refused", web({ token: TOKEN, action: "run" }).code === "FOLDER_REQUIRED" && web({ token: TOKEN, action: "delete" }).code === "ACTION_INVALID");
// the run above put 2026-12-16 into a new month folder 2026-12; after clearing the site's data the site makes a new
// 2026-12-16 in the root (it keeps writing into that folder by its ID)
check("GAS: before processing, date folders in the root are put into month folders (2026-12 made)", dfiles.get(d1216.id)!.parents[0] !== root.id &&
  dfiles.get(dfiles.get(d1216.id)!.parents[0])!.name === "2026-12");
const new1216 = add("2026-12-16", root.id, FOLDER);
add("SITE_1.jpg", new1216.id);
g = web({ token: TOKEN, action: "scan" });
check("GAS: same-name date folder -> not merged, not trashed, left in place and reported; its photos still done",
  !dfiles.get(new1216.id)!.trashed && dfiles.get(new1216.id)!.parents[0] === root.id && g.data.archiveConflicts.includes("2026-12-16") &&
  [...dfiles.values()].some(f => f.name === "SITE_1_wm.jpg" && !f.trashed && f.parents.length === 1) && [...dfiles.values()].some(f => f.name === "IMG_9_V1_wm.jpg" && !f.trashed), g.data);
// the site trashes a wrong upload (the original), then the next run removes its _wm copy
Drive.Files.update({ trashed: true }, p1.id, null, {});
g = web({ token: TOKEN, action: "scan" });
const wm1 = [...dfiles.values()].find(f => f.name === "IMG_1_V1_wm.jpg")!;
check("GAS: original trashed (deleted on the site) -> the next scan finds the folder and trashes its _wm file", wm1.trashed === true && g.data.removedOrphans === 1 &&
  ![...dfiles.values()].find(f => f.name === "IMG_2_V1_wm.jpg")!.trashed, g.data);
// time limit: 10 new photos, 15 s each, at most 60 s per web call
const d1217 = add("2026-12-17", root.id, FOLDER);
for (let i = 0; i < 10; i++) add("NEW_" + i + ".jpg", d1217.id);
g = web({ token: TOKEN, action: "run", targetFolderId: d1217.id, maxSeconds: 60 });
const first = g.data;
let rounds = 1;
while (!g.data.done && rounds < 10) { g = web({ token: TOKEN, action: "run", targetFolderId: d1217.id, maxSeconds: 60 }); rounds++; }
check("GAS: at most maxSeconds per call: the first call stops early (not done, remaining known), the next calls continue without redoing",
  first.done === false && first.processed >= 3 && first.processed <= 5 && first.remaining === 10 - first.processed && g.data.done === true && rounds === 2 &&
  [...dfiles.values()].filter(f => f.name.startsWith("NEW_") && f.name.endsWith("_wm.jpg")).length === 10, { first, rounds });
check("GAS: maxSeconds is kept between 20 and 60 for web calls", gasCtx.webSeconds_(5) === 20 && gasCtx.webSeconds_(600) === 60 && gasCtx.webSeconds_(undefined) === 60);
locked = true;
g = web({ token: TOKEN, action: "scan" });
locked = false;
check("GAS: another run holds the lock -> status busy", g.status === "busy");
failName = "IMG_9_V1.jpg";
add("IMG_10_V1.jpg", d1216.id);
const f9 = [...dfiles.values()].find(f => f.name === "IMG_9_V1_wm.jpg")!; Drive.Files.update({ trashed: true }, f9.id, null, {});
g = web({ token: TOKEN, action: "run", targetFolderId: d1216.id });
failName = "";
check("GAS: one photo failing is listed and the others still done", g.data.errors.length === 1 && g.data.errors[0].file === "2026-12-16/IMG_9_V1.jpg" && g.data.processed === 1, g.data);
check("GAS: nightly job unchanged (runWatermarkJob still there) and the old merge removed", typeof gasCtx.runWatermarkJob === "function" && typeof gasCtx.mergeFolderContents_ === "undefined");

// ---------------------------------------------------------------- docs
const decisions = read("docs/DECISIONS.md"), ops = read("docs/OPERATIONS.md"), sec = read("docs/SECURITY.md"), tr = read("docs/TEST_RECORD.md"), gasReadme = read("tools/gas/README.md");
check("docs: D-092, OPERATIONS 第 32 節 (setup), SECURITY (secrets, audit action), TEST_RECORD r50, gas/README",
  decisions.includes("| D-092 |") && decisions.includes("## D-092") && ops.includes("## 32. 照片加浮水印") && sec.includes("GAS_WATERMARK_WEBHOOK_TOKEN") && sec.includes("photo_watermark") &&
  tr.includes("| r50 |") && gasReadme.includes("指令碼屬性"));
check("docs: R49-1 三層快取 section kept", read("docs/ARCHITECTURE.md").includes("## 6. 照片縮圖的三層快取"));

const leaked = leaks.join("\n");
check("no answer ever carried the secret", !leaked.includes(TOKEN));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
