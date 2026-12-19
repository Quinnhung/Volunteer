// R51 (2026-12-17, D-093): thumbnails for high-megapixel photos (shrink while decoding), Chinese messages for uploads
// that did not get through, the LINE browser hint, and Drive's small previews for files with no thumbnail anywhere.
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

// ================================================================ R51
import { DRIVE_THUMB_BATCH, DRIVE_THUMB_LIMIT, thumbKey, toBase64, userDayId } from "../worker/photos";
import { take, resetLimits } from "../worker/rateLimit";
import { FULL_DECODE_MAX, MAX_PIXELS, LARGE_EDGE, decodeWidth, loadDriveThumbs, needsTurn } from "../src/thumbs";
import { externalBrowserUrl, inLineApp } from "../src/PhotoUpload";
import { NETWORK_TEXT, OFFLINE_TEXT, errorText } from "../src/scheduleFormat";
import { readFileSync } from "node:fs";

const HOUR = 3600e3;
const NOW = Date.now();
const read = (f: string) => readFileSync((process.env.VFS_ROOT ?? process.cwd()) + "/" + f, "utf8");

// ---------- KV
const kv = new Map<string, string>(); const kvPuts: Array<{ key: string; ttl?: number }> = [];
env.VFS_CACHE = { async get(k: string) { return kv.get(k) ?? null; }, async put(k: string, v: string, o?: any) { kv.set(k, v); kvPuts.push({ key: k, ttl: o?.expirationTtl }); }, async delete(k: string) { kv.delete(k); } };

// ---------- Drive: folder listings, single files, the small pictures
const inFolder = new Map<string, Array<{ id: string; thumbnailLink?: string }>>();
const single = new Map<string, { thumbnailLink?: string; trashed?: boolean }>();
const listCalls: string[] = []; const getCalls: string[] = []; const pictureCalls: Array<{ url: string; auth: string | null }> = [];
let fetchCount = 0;
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
const inner = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  fetchCount += 1;
  const url = String(input); const headers = new Headers(init.headers);
  if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) {
    if (headers.get("Authorization") !== "Bearer ya29.drive") return res(401, {});
    const q = decodeURIComponent(url.split("?q=")[1].split("&")[0]);
    const folder = q.match(/'([^']+)' in parents/)![1];
    listCalls.push(folder);
    return res(200, { files: inFolder.get(folder) ?? [] });
  }
  if (url.startsWith("https://www.googleapis.com/drive/v3/files/") && url.includes("fields=thumbnailLink")) {
    const id = decodeURIComponent(url.split("/files/")[1].split("?")[0]); getCalls.push(id);
    const m = single.get(id); return m ? res(200, m) : res(404, {});
  }
  if (/^https:\/\/[^/]*googleusercontent\.com\//.test(url) || url.startsWith("https://evil.test/")) {
    pictureCalls.push({ url, auth: headers.get("Authorization") });
    if (url.includes("HTML")) return new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } });
    if (url.includes("BIG")) return new Response(new Uint8Array(250_000), { status: 200, headers: { "Content-Type": "image/jpeg" } });
    if (url.includes("PNG")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]), { status: 200, headers: { "Content-Type": "image/png" } });
    return new Response(JPG, { status: 200, headers: { "Content-Type": "image/jpeg" } });
  }
  return inner(input, init);
};

const V = "U" + "1".repeat(32), W = "U" + "2".repeat(32), N = "U" + "3".repeat(32);
const ckV = await login(V), ckW = await login(W), ckN = await login(N);
for (const s of [V, W]) store.set("volunteers/" + s, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "志工" } } });
const J = async (r: Response | Promise<Response>) => { const x = await r; const t = await x.text(); let b: any = null; try { b = JSON.parse(t); } catch {} return { status: x.status, body: b, text: t }; };
const pid = (s: string) => s.padEnd(20, "0");
const seed = (id: string, f: { by: string; date: string; hoursAgo: number; kind?: string; folder?: string | null; link?: string | null }) => {
  const fields: any = {
    uploadedBy: { stringValue: f.by }, fileName: { stringValue: id + ".jpg" }, kind: { stringValue: f.kind ?? "photo" }, sizeBytes: { integerValue: "1000" },
    date: { stringValue: f.date }, uploadedAt: { timestampValue: new Date(NOW - f.hoursAgo * HOUR).toISOString() }, driveFileId: { stringValue: "drv-" + id }, status: { stringValue: "completed" } };
  if (f.folder !== null) fields.folderId = { stringValue: f.folder ?? "folder2026121600" };
  store.set("photoUploads/" + id, { v: 1, fields });
  if (f.link !== null) {
    const link = f.link ?? "https://lh3.googleusercontent.com/drive-storage/T_" + id + "=s220";
    if (f.folder === null) single.set("drv-" + id, { thumbnailLink: link });
    else { const folder = f.folder ?? "folder2026121600"; inFolder.set(folder, [...(inFolder.get(folder) ?? []), { id: "drv-" + id, thumbnailLink: link }]); }
  }
};
const ask = (date: string, ids: string[], ck = ckV) => J(call("GET", "/api/photos/mine/drive-thumbs?date=" + date + "&ids=" + ids.join(","), { Cookie: ck }));

// ---------------------------------------------------------------- 1. high-megapixel thumbnails
check("limits: 250 MP when the browser shrinks while decoding, 50 MP otherwise (R48)", MAX_PIXELS === 250_000_000 && FULL_DECODE_MAX === 50_000_000);
check("decodeWidth: the upright long edge becomes 800 (only the width is asked, so the shape is kept); never enlarged",
  decodeWidth({ width: 4000, height: 3000, orientation: 1 }) === 800 && decodeWidth({ width: 4000, height: 3000, orientation: 6 }) === 600 &&
  decodeWidth({ width: 16320, height: 12240, orientation: 1 }) === LARGE_EDGE && decodeWidth({ width: 600, height: 400, orientation: 1 }) === 600 &&
  decodeWidth({ width: 12240, height: 16320, orientation: 8 }) === 800);
check("needsTurn compares shapes (the decoded picture may already be small): turned by the browser -> no; not turned -> yes; R48 cases unchanged",
  needsTurn({ width: 4000, height: 3000, orientation: 6 }, { width: 600, height: 800 }) === false && needsTurn({ width: 4000, height: 3000, orientation: 6 }, { width: 800, height: 600 }) === true &&
  needsTurn({ width: 4000, height: 3000, orientation: 6 }, { width: 3000, height: 4000 }) === false && needsTurn({ width: 4000, height: 3000, orientation: 1 }, { width: 800, height: 600 }) === false);
const thumbsSrc = read("src/thumbs.ts");
check("makeThumbs: asks for resizeWidth when the browser can shrink (probed once with a 2x2 picture); without it the whole photo only up to 50 MP",
  thumbsSrc.includes("resizeWidth: decodeWidth(info)") && thumbsSrc.includes("createImageBitmap(new ImageData(2, 2), { resizeWidth: 1, resizeHeight: 1 })") &&
  thumbsSrc.includes("if (info && info.width * info.height > FULL_DECODE_MAX) return null;") && thumbsSrc.includes("bitmap.width * bitmap.height > FULL_DECODE_MAX"));
check("the uploaded file is still the original (the upload sends file.slice of the picked file)", read("src/PhotoUpload.tsx").includes("const part = task.file.slice(sent, Math.min(sent + 8388608, task.file.size));"));

// ---------------------------------------------------------------- 2. messages in Chinese
const upload = read("src/PhotoUpload.tsx");
check("an upload the browser could not send (TypeError such as Failed to fetch) is NETWORK_ERROR with the Chinese explanation",
  upload.includes("if (err instanceof TypeError) return \"NETWORK_ERROR\";") && errorText("NETWORK_ERROR") === NETWORK_TEXT && NETWORK_TEXT.includes("重新選擇檔案") && NETWORK_TEXT.includes("Chrome"));
check("the browsers' own English words are never shown (Chrome, Safari, Firefox)", ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource.", "Network request failed"].every(m => errorText(m) === OFFLINE_TEXT));
const css = read("src/styles.css");
check("long upload messages wrap inside the row", css.includes(".photo-upload-row .feedback { overflow-wrap: anywhere;") && css.includes(".photo-upload-main { flex: 1; min-width: 0; }"));

// ---------------------------------------------------------------- 3. LINE's browser
check("inLineApp: LINE's browser on Android and iPhone yes; Chrome, Safari, Lineage no",
  inLineApp("Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 Line/14.21.1/IAB") &&
  inLineApp("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.21.0") &&
  !inLineApp("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36") &&
  !inLineApp("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1") && !inLineApp("LineageOS/21 Chrome/131"));
check("externalBrowserUrl: the same page with openExternalBrowser=1 (the page part after # kept)",
  externalBrowserUrl("https://example.org/?a=1#photos") === "https://example.org/?a=1&openExternalBrowser=1#photos" && externalBrowserUrl("https://example.org/") === "https://example.org/?openExternalBrowser=1");
check("upload page: the hint shows only in LINE's browser, above the file button, with a link to open in the browser",
  // R53: the R52 one-line hint
  upload.includes("{inLineApp() ? (") && upload.indexOf("simple-line-hint") < upload.indexOf(">選照片上傳</button>") && upload.includes("<a href={externalBrowserUrl()}>改用瀏覽器開啟</a>"));

// ---------------------------------------------------------------- 4. Drive's small previews (Worker)
const D = "2026-12-16";
const P1 = pid("Pone"), P2 = pid("Ptwo"), VID = pid("Vid"), OLD = pid("Old"), WF = pid("Wf"), NOTREADY = pid("Nr"), EVIL = pid("Evil"), PNG = pid("Png"), BIG = pid("Big"), HTML = pid("Html"), SOLO = pid("Solo");
seed(P1, { by: V, date: D, hoursAgo: 2 }); seed(P2, { by: V, date: D, hoursAgo: 3 }); seed(VID, { by: V, date: D, hoursAgo: 4, kind: "video" });
seed(OLD, { by: V, date: D, hoursAgo: 200 }); seed(WF, { by: W, date: D, hoursAgo: 1 }); seed(NOTREADY, { by: V, date: D, hoursAgo: 1, link: null });
seed(EVIL, { by: V, date: D, hoursAgo: 1, link: "https://evil.test/steal=s220" }); seed(PNG, { by: V, date: D, hoursAgo: 1, link: "https://lh3.googleusercontent.com/PNG=s220" });
seed(BIG, { by: V, date: D, hoursAgo: 1, link: "https://lh5.googleusercontent.com/BIG=s220" }); seed(HTML, { by: V, date: D, hoursAgo: 1, link: "https://lh3.googleusercontent.com/HTML=s220" });
seed(SOLO, { by: V, date: D, hoursAgo: 1, folder: null });
check("drive-thumbs: no login 401, not a member 403, POST 405", (await J(call("GET", "/api/photos/mine/drive-thumbs?date=" + D + "&ids=" + P1))).status === 401 &&
  (await ask(D, [P1], ckN)).status === 403 && (await J(call("POST", "/api/photos/mine/drive-thumbs?date=" + D + "&ids=" + P1, H(ckV, await csrf(ckV))))).status === 405);
check("drive-thumbs: bad date, no IDs, a bad ID, more than 16 -> 400 (nothing asked from Drive)",
  (await ask("2026/12/16", [P1])).status === 400 && (await ask(D, [])).status === 400 && (await ask(D, ["../x"])).status === 400 &&
  (await ask(D, Array.from({ length: 17 }, (_, i) => pid("Z" + i + "x")))).body.error === "THUMBS_INVALID" && listCalls.length === 0 && DRIVE_THUMB_BATCH === 16);
listCalls.length = 0; pictureCalls.length = 0; kvPuts.length = 0; fetchCount = 0;
let r = await ask(D, [P1, P2, VID, OLD, WF, NOTREADY]);
check("drive-thumbs: my recent photos and the video cover come back as data: pictures; someone else's, older than 7 days, not ready yet are left out",
  r.status === 200 && Object.keys(r.body.thumbs).sort().join() === [P1, P2, VID].sort().join() && r.body.thumbs[P1] === "data:image/jpeg;base64," + toBase64(JPG), r.body);
check("drive-thumbs: one Drive listing for the date folder, pictures asked at =s240 with the Drive token, only on googleusercontent",
  listCalls.length === 1 && listCalls[0] === "folder2026121600" && pictureCalls.length === 3 && pictureCalls.every(c => c.url.endsWith("=s240") && c.auth === "Bearer ya29.drive"), { listCalls, pictureCalls });
const key = await thumbKey(V, D);
check("drive-thumbs: the pictures are also merged into KV for the next device (7 days)", kv.has(key) && Object.keys(JSON.parse(kv.get(key)!)).sort().join() === [P1, P2, VID].sort().join() && kvPuts.at(-1)?.ttl === 604800);
check("drive-thumbs: answers never carry Drive addresses or tokens", !r.text.includes("googleusercontent") && !r.text.includes("ya29"));
pictureCalls.length = 0;
r = await ask(D, [EVIL, PNG, BIG, HTML]);
check("drive-thumbs: a link to another site is never fetched; a PNG preview is returned (not kept in KV); too large or not a picture left out",
  !pictureCalls.some(c => c.url.startsWith("https://evil.test")) && Object.keys(r.body.thumbs).join() === PNG && r.body.thumbs[PNG].startsWith("data:image/png;base64,") &&
  !(PNG in JSON.parse(kv.get(key)!)), { r: r.body, pictureCalls });
getCalls.length = 0;
r = await ask(D, [SOLO]);
check("drive-thumbs: a file without a recorded folder is asked by itself", getCalls.join() === "drv-" + SOLO && SOLO in r.body.thumbs);
const sixteen = Array.from({ length: 16 }, (_, i) => pid("S" + i + "x"));
for (const id of sixteen) seed(id, { by: V, date: "2026-12-15", hoursAgo: 1, folder: "folder2026121500" });
fetchCount = 0;
r = await ask("2026-12-15", sixteen);
check("16 at once: all 16 back, well under the Worker's 50 outside calls", Object.keys(r.body.thumbs).length === 16 && fetchCount < 40, { fetchCount });
resetLimits();
for (let i = 0; i < DRIVE_THUMB_LIMIT.limit; i++) take("drivethumbs:" + V, DRIVE_THUMB_LIMIT);
const limited = await ask(D, [P1]);
resetLimits();
check("more than 60 requests in 10 minutes -> 429", limited.status === 429);

// ---------------------------------------------------------------- 4b. the page
const realFetch = (globalThis as any).fetch;
const pageCalls: string[] = [];
(globalThis as any).fetch = async (input: any) => {
  const url = String(input); pageCalls.push(url);
  const ids = decodeURIComponent(url.split("ids=")[1] ?? "").split(",");
  if (ids.includes("STOP0000000000000000")) return new Response("x", { status: 500 });
  const thumbs = Object.fromEntries(ids.map(id => [id, id === "BAD00000000000000000" ? "javascript:x" : "data:image/jpeg;base64,AAAA"]));
  return new Response(JSON.stringify({ thumbs }), { status: 200 });
};
const many = Array.from({ length: 40 }, (_, i) => pid("M" + i + "x"));
const got = await loadDriveThumbs(D, [...many, "BAD00000000000000000"]);
const pagesAsked = pageCalls.length;
pageCalls.length = 0;
const stopped = await loadDriveThumbs(D, ["STOP0000000000000000", ...many]);
(globalThis as any).fetch = realFetch;
check("page: asks 16 at a time (41 IDs -> 3 requests), keeps only data: pictures, stops at an error", pagesAsked === 3 && Object.keys(got).length === 40 && !("BAD00000000000000000" in got) &&
  pageCalls.length === 1 && Object.keys(stopped).length === 0);
const list = read("src/UploadList.tsx");
check("own list: what is missing here is asked from KV first, then Drive for the rest (photos and videos), once per page",
  list.includes("const found = await loadKvThumbs(date);") && list.includes("if (rest.length) Object.assign(found, await loadDriveThumbs(date, rest));") && list.includes("for (const id of missing) asked.current.add(id);"));

// ---------------------------------------------------------------- docs
const decisions = read("docs/DECISIONS.md"), arch = read("docs/ARCHITECTURE.md"), sec = read("docs/SECURITY.md"), tr = read("docs/TEST_RECORD.md"), ops = read("docs/OPERATIONS.md");
check("docs: D-093; ARCHITECTURE 6 has the Drive small previews; SECURITY lists drive-thumbs; OPERATIONS LINE browser; TEST_RECORD r51",
  decisions.includes("| D-093 |") && decisions.includes("## D-093") && arch.includes("/api/photos/mine/drive-thumbs") && sec.includes("/api/photos/mine/drive-thumbs") &&
  ops.includes("LINE 內建瀏覽器") && tr.includes("| r51 |"));
const leaked = leaks.join("\n");
check("no answer carried Drive tokens or picture addresses", !leaked.includes("ya29.drive") && !leaked.includes("lh3.googleusercontent.com"));
check("userDayId still exported (unchanged)", typeof userDayId === "function");

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
