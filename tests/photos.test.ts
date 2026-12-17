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
// R35: every query (any collection), to see which collections a list reads
const allQueries: Array<{ coll: string; q: any }> = [];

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
const ftyp = (n: number, brand: string, box = "ftyp") => { const b = randomBytes(n); b.write(box, 4, "latin1"); b.write(brand, 8, "latin1"); return b; };
const sess = (id: string) => store.get("driveUploadSessions/" + id)?.fields;

// ---------- access control & validation ----------
check("no login -> 401", (await call("POST", "/api/photos/uploads", { Origin: ORIGIN }, "{}")).status === 401);
check("general admin (not volunteer) may upload (R14) -> 201, name tagged with LINE-ID tail", await (async () => {
  const r = await create("a.jpg", 100, today, ckC, csC); const b = await r.json() as any;
  return r.status === 201 && b.fileName === "a_CCCC.jpg" && sess(b.uploadId)?.uploaderCode?.stringValue === "CCCC";
})());
check("missing CSRF -> 403", (await create("a.jpg", 100, today, ckA, null)).status === 403);
check("foreign origin -> 403", (await create("a.jpg", 100, today, ckA, csA, "https://evil.test")).status === 403);
const errOf = async (r: Response) => (await r.json() as any).error;
check("unsupported type -> UNSUPPORTED_TYPE", await errOf(await create("a.gif", 100)) === "UNSUPPORTED_TYPE");
check("slash in name -> INVALID_FILE_NAME", await errOf(await create("x/a.jpg", 100)) === "INVALID_FILE_NAME");
check("photo over 30 MiB -> PHOTO_TOO_LARGE", await errOf(await create("big.HEIC", 31457281)) === "PHOTO_TOO_LARGE");
check("photo exactly 30 MiB allowed", (await create("ok.jpg", 31457280)).status === 201);
check("5 GB video allowed (no app limit)", (await create("long.MOV", 5 * 1024 ** 3)).status === 201);
check("size 0 -> INVALID_SIZE", await errOf(await create("a.jpg", 0)) === "INVALID_SIZE");
check("fractional size -> INVALID_SIZE", await errOf(await create("a.jpg", 1.5)) === "INVALID_SIZE");
check("2026-02-30 -> INVALID_DATE", await errOf(await create("a.jpg", 10, "2026-02-30")) === "INVALID_DATE");
check("2019 date -> INVALID_DATE", await errOf(await create("a.jpg", 10, "2019-12-31")) === "INVALID_DATE");
const far = new Date(realNow() + 3 * 86400e3).toISOString().slice(0, 10);
check("date 3 days ahead -> INVALID_DATE", await errOf(await create("a.jpg", 10, far)) === "INVALID_DATE");
check("wrong method -> 405", (await call("GET", "/api/photos/uploads", { Cookie: ckA })).status === 405);

// ---------- date folders ----------
const dateFolder = store.get("driveFolders/" + today)?.fields?.folderId?.stringValue;
const photosFolder = store.get("systemIntegrations/googleDrive")?.fields?.photosFolderId?.stringValue;
check("[R24] 照片 subfolder created in the main folder and recorded", !!photosFolder && folders.get(photosFolder)?.name === "照片" && folders.get(photosFolder)?.parent === "main", photosFolder);
check("date folder created under 照片, one per date", !!dateFolder && folders.get(dateFolder)?.name === today && folders.get(dateFolder)?.parent === photosFolder && [...folders.values()].filter(f => f.name === today).length === 1 &&
  store.get("driveFolders/" + today)?.fields?.parentFolderId?.stringValue === photosFolder);
// race: two creates for a new date at the same time
const d2 = "2026-01-15"; folderCreateDelay = 30;
const [r1, r2] = await Promise.all([create("r1.jpg", 10, d2), create("r2.jpg", 10, d2)]);
folderCreateDelay = 0;
const winner = store.get("driveFolders/" + d2)?.fields?.folderId?.stringValue;
const s1 = sess((await r1.json() as any).uploadId), s2 = sess((await r2.json() as any).uploadId);
check("concurrent same-date creates -> one folder kept, loser deleted, both sessions use winner",
  r1.status === 201 && r2.status === 201 && s1?.folderId?.stringValue === winner && s2?.folderId?.stringValue === winner && deletedFolders.length === 1 && [...folders.values()].filter(f => f.name === d2).length === 1, { winner, deletedFolders });

// ---------- happy path: 3 chunks ----------
const file = jpeg(2 * CH + 90 * KiB);
let r = await create("活動照.JPG", file.length); let body = await r.json() as any;
const id: string = body.uploadId;
check("create -> 201 with uploadId/chunkSize, no session URI", r.status === 201 && /^[A-Za-z0-9]{20}$/.test(id) && body.chunkSize === 8388608 && !JSON.stringify(body).includes("upload_id"), body);
check("session stored encrypted, owner, active, expires ~6 days", /^v1\./.test(sess(id)?.driveSessionUriEncrypted?.stringValue) && !JSON.stringify(sess(id)).includes("upload_id") && sess(id)?.ownerSub?.stringValue === A && sess(id)?.status?.stringValue === "active");
check("other super admin cannot see/put/cancel -> 404", (await get(id, ckB)).status === 404 && (await put(id, 0, file.subarray(0, CH), ckB, csB)).status === 404 && (await del(id, ckB, csB)).status === 404);
check("bad upload id format -> 404", (await get("short")).status === 404);
check("wrong offset -> 409 OFFSET_MISMATCH", (await put(id, CH, file.subarray(CH, 2 * CH))).status === 409);
check("non-aligned middle chunk -> 400 INVALID_CHUNK", await errOf(await put(id, 0, file.subarray(0, CH + 5))) === "INVALID_CHUNK");
check("chunk beyond total -> 400 INVALID_CHUNK", await errOf(await put(id, 0, jpeg(file.length + CH))) === "INVALID_CHUNK");
r = await put(id, 0, file.subarray(0, CH)); body = await r.json() as any;
check("chunk 1 -> active, uploadedBytes 256 KiB", r.status === 200 && body.status === "active" && body.uploadedBytes === CH, body);
driveMode = "500";
r = await put(id, CH, file.subarray(CH, 2 * CH)); body = await r.json() as any;
check("Drive 5xx -> 502 retryable, stays active", r.status === 502 && body.retryable === true && sess(id)?.status?.stringValue === "active", body);
driveMode = "ok";
body = await (await get(id)).json() as any;
check("GET status -> uploadedBytes from Drive", body.status === "active" && body.uploadedBytes === CH, body);
r = await put(id, CH, file.subarray(CH, 2 * CH)); body = await r.json() as any;
check("chunk 2 -> 512 KiB", body.uploadedBytes === 2 * CH, body);
r = await put(id, 2 * CH, file.subarray(2 * CH)); body = await r.json() as any;
const sObj = sessions.get("sess-" + sessSeq)!;
check("final chunk -> completed with fileId", r.status === 200 && body.status === "completed" && typeof body.fileId === "string", body);
check("bytes received by Drive identical to file (name tagged 活動照_AAAA.JPG)", Buffer.concat([...sessions.values()].find(s => s.got === file.length && s.name === "活動照_AAAA.JPG")!.data).equals(file));
const pu = store.get("photoUploads/" + id)?.fields;
check("photoUploads written (kind, date, folder, uploader, size)", pu?.kind?.stringValue === "photo" && pu?.date?.stringValue === today && pu?.folderId?.stringValue === dateFolder && pu?.uploadedBy?.stringValue === A && Number(pu?.sizeBytes?.integerValue) === file.length && pu?.status?.stringValue === "completed", pu);
check("put after completed -> 409 ALREADY_COMPLETED", (await put(id, file.length, file.subarray(0, 10))).status === 409);
check("cancel after completed -> 409", (await del(id)).status === 409);
check("GET completed -> status completed + fileId", (await (await get(id)).json() as any).fileId === body.fileId);

// ---------- signatures ----------
const sigCase = async (name: string, bytes: Buffer) => { const x = await (await create(name, bytes.length)).json() as any; const rr = await put(x.uploadId, 0, bytes); return { status: rr.status, st: sess(x.uploadId)?.status?.stringValue }; };
let sc = await sigCase("fake.jpg", ftyp(1000, "isom"));
check("MP4 bytes named .jpg -> 400 FILE_SIGNATURE_MISMATCH, session failed", sc.status === 400 && sc.st === "failed", sc);
check("HEIC (heic brand) ok", (await sigCase("a.heic", ftyp(1000, "heic"))).status === 200);
check("HEIF (mif1 brand) ok", (await sigCase("a.heif", ftyp(1000, "mif1"))).status === 200);
check("HEIC bytes named .mov -> rejected", (await sigCase("a.mov", ftyp(1000, "heic"))).status === 400);
check("MOV qt brand ok", (await sigCase("b.mov", ftyp(1000, "qt  "))).status === 200);
check("old MOV starting with wide atom ok", (await sigCase("c.mov", ftyp(1000, "xxxx", "wide"))).status === 200);
const png = randomBytes(500); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
check("PNG ok", (await sigCase("p.png", png)).status === 200);
check("PNG named .png but JPEG bytes -> rejected", (await sigCase("q.png", jpeg(500))).status === 400);

// ---------- partial acceptance, lost final response ----------
const f2 = jpeg(3 * CH);
let x = await (await create("short.jpg", f2.length)).json() as any;
driveMode = "short";
body = await (await put(x.uploadId, 0, f2.subarray(0, 2 * CH))).json() as any;
driveMode = "ok";
check("Drive accepts only part of chunk -> uploadedBytes follows Range", body.uploadedBytes === CH, body);
body = await (await put(x.uploadId, CH, f2.subarray(CH, 3 * CH))).json() as any;
check("client resends from Range -> completes", body.status === "completed", body);
const f3 = jpeg(CH + 10);
x = await (await create("lost.jpg", f3.length)).json() as any;
await put(x.uploadId, 0, f3.subarray(0, CH));
driveMode = "lostFinal";
r = await put(x.uploadId, CH, f3.subarray(CH)); driveMode = "ok";
check("final response lost -> 502 retryable", r.status === 502);
body = await (await get(x.uploadId)).json() as any;
check("GET after lost final -> completed and photoUploads written", body.status === "completed" && !!store.get("photoUploads/" + x.uploadId), body);

// ---------- expiry / Drive 404 / cancel / quota ----------
x = await (await create("exp.jpg", 100)).json() as any;
clockOffset = 7 * 86400e3;
r = await put(x.uploadId, 0, jpeg(100));
check("expired by time -> 410, status expired", r.status === 410 && sess(x.uploadId)?.status?.stringValue === "expired");
clockOffset = 0;
x = await (await create("gone.jpg", 100)).json() as any;
driveMode = "404"; r = await put(x.uploadId, 0, jpeg(100)); driveMode = "ok";
check("Drive 404 on session -> 410 expired", r.status === 410 && sess(x.uploadId)?.status?.stringValue === "expired");
check("GET expired -> status expired", (await (await get(x.uploadId)).json() as any).status === "expired");
x = await (await create("cancel.mp4", 1000)).json() as any;
r = await del(x.uploadId);
check("cancel -> cancelled, Drive session deleted", r.status === 200 && sess(x.uploadId)?.status?.stringValue === "cancelled" && sessions.get("sess-" + sessSeq)!.dead);
check("put after cancel -> 410", (await put(x.uploadId, 0, ftyp(1000, "isom"))).status === 410);
initQuota = true; r = await create("q.jpg", 100); initQuota = false;
check("Drive full on create -> 507 DRIVE_STORAGE_FULL", r.status === 507 && await errOf(r) === "DRIVE_STORAGE_FULL");
x = await (await create("q2.jpg", 100)).json() as any;
driveMode = "quota"; r = await put(x.uploadId, 0, jpeg(100)); driveMode = "ok";
check("Drive full on chunk -> 507", r.status === 507);

// ---------- not connected ----------
store.get("systemIntegrations/googleDrive")!.fields.status = { stringValue: "reauth_required" };
check("Drive not connected -> 409 (new date)", (await create("n.jpg", 10, "2025-05-05")).status === 409);
store.get("systemIntegrations/googleDrive")!.fields.status = { stringValue: "connected" };

// ---------- leaks ----------
const all = leaks.join("\n");
check("no session URI / access token / refresh token in any response", !all.includes("upload_id") && !all.includes("ya29.") && !all.includes("1//rt") && !all.includes("v1."));

// ---------- R14: volunteers upload, file-name codes, lists ----------
driveMode = "ok"; initQuota = false; clockOffset = 0;
store.get("systemIntegrations/googleDrive")!.fields.status = { stringValue: "connected" };
const V = "U" + "1234567890abcdef".repeat(2), W = "U" + "f".repeat(28) + "9e8d", N = "U" + "n".repeat(32), Z = "U" + "z".repeat(32);
const ckV = await login(V), ckW = await login(W), ckN = await login(N), ckZ = await login(Z);
store.set("volunteers/" + V, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "王小明" }, volunteerCode: { stringValue: "V012" } } });
store.set("volunteers/" + W, { v: 1, fields: { status: { stringValue: "active" }, realName: { stringValue: "李小華" } } });
store.set("volunteers/" + Z, { v: 1, fields: { status: { stringValue: "suspended" }, realName: { stringValue: "停權者" } } });
const csV = await csrf(ckV), csW = await csrf(ckW), csN = await csrf(ckN), csZ = await csrf(ckZ);
check("non-volunteer, non-admin cannot upload -> 403", (await create("a.jpg", 100, today, ckN, csN)).status === 403);
check("suspended volunteer cannot upload -> 403", (await create("a.jpg", 100, today, ckZ, csZ)).status === 403);
let rv = await create("IMG_0001.JPG", 3 * CH, today, ckV, csV); let bv = await rv.json() as any;
const sV = [...sessions.values()].at(-1)!;
check("volunteer upload: name gets volunteer number, description has name + code + original", rv.status === 201 && bv.fileName === "IMG_0001_V012.JPG" &&
  sV.name === "IMG_0001_V012.JPG" && sV.description === "上傳者：王小明（V012）；原始檔名：IMG_0001.JPG", { bv, d: sV.description });
const fV = jpeg(3 * CH);
for (let off = 0; off < fV.length; off += CH) await put(bv.uploadId, off, fV.subarray(off, off + CH), ckV, csV);
const puV = store.get("photoUploads/" + bv.uploadId)?.fields;
check("photoUploads records uploader name/code and original name", puV?.uploaderCode?.stringValue === "V012" && puV?.uploaderName?.stringValue === "王小明" &&
  puV?.originalFileName?.stringValue === "IMG_0001.JPG" && puV?.fileName?.stringValue === "IMG_0001_V012.JPG" && puV?.uploadedBy?.stringValue === V, puV);
let rw = await create("clip.mov", 6 * 1024 ** 3, today, ckW, csW); let bw = await rw.json() as any;
check("volunteer without number: LINE-ID tail code (9E8D); large video allowed", rw.status === 201 && bw.fileName === "clip_9E8D.mov", bw);
check("volunteer photo over 30 MiB still rejected", await errOf(await create("big.jpg", 31457281, today, ckW, csW)) === "PHOTO_TOO_LARGE");
check("other volunteer cannot touch someone else's upload -> 404", (await get(bv.uploadId, ckW)).status === 404 && (await del(bw.uploadId, ckV, csV)).status === 404);
const longName = "長".repeat(196) + ".jpg";
const rl = await create(longName, 100, today, ckV, csV); const bl = await rl.json() as any;
check("long name trimmed to 200 chars keeping code and extension", rl.status === 201 && Array.from(bl.fileName as string).length === 200 && (bl.fileName as string).endsWith("_V012.jpg"), Array.from(bl.fileName ?? "").length);
// R35: the lists read date summaries; the files of a date are read when it is opened
const mineV = await (await call("GET", "/api/photos/mine", { Cookie: ckV })).json() as any;
const dayV = await (await call("GET", "/api/photos/mine/day?date=" + today, { Cookie: ckV })).json() as any;
check("my list: one date with my one completed upload, code, Drive ready", mineV.days.length === 1 && mineV.days[0].date === today && mineV.days[0].count === 1 && mineV.all === 1 &&
  mineV.uploaderCode === "V012" && mineV.driveConnected === true, mineV);
check("my files of that date: only own completed uploads, no Drive ids or LINE id", dayV.items.length === 1 && dayV.items[0].fileName === "IMG_0001_V012.JPG" && dayV.items[0].fileUrl === undefined &&
  !JSON.stringify(dayV).includes("file-sess") && !JSON.stringify(dayV).includes(V), dayV);
check("my list for volunteer with nothing done -> no dates, code 9E8D", await (async () => { const m = await (await call("GET", "/api/photos/mine", { Cookie: ckW })).json() as any; return m.days.length === 0 && m.all === 0 && m.uploaderCode === "9E8D"; })());
check("my list and my date: non-volunteer -> 403, no login -> 401", (await call("GET", "/api/photos/mine", { Cookie: ckN })).status === 403 && (await call("GET", "/api/photos/mine")).status === 401 &&
  (await call("GET", "/api/photos/mine/day?date=" + today, { Cookie: ckN })).status === 403);
check("admin list and admin date: volunteer -> 403", (await call("GET", "/api/admin/photos", { Cookie: ckV })).status === 403 && (await call("GET", "/api/admin/photos/day?date=" + today, { Cookie: ckV })).status === 403);
const allC = await (await call("GET", "/api/admin/photos", { Cookie: ckC })).json() as any;
const dayC = await (await call("GET", "/api/admin/photos/day?date=" + today, { Cookie: ckC })).json() as any;
const vRow = dayC.items.find((i: any) => i.fileName === "IMG_0001_V012.JPG");
check("admin list: everyone's dates and the uploaders (name and code)", allC.all >= 3 && allC.days.some((d: any) => d.date === today) &&
  allC.uploaders.some((u: any) => u.code === "V012" && u.name === "王小明") && allC.uploaders.some((u: any) => u.code === "AAAA"), allC);
check("admin files of a date: uploader name/code and Drive link", vRow?.uploaderName === "王小明" && vRow?.uploaderCode === "V012" &&
  vRow?.fileUrl?.startsWith("https://drive.google.com/file/d/") && dayC.items.some((i: any) => i.uploaderCode === "AAAA"), dayC.items.map((i: any) => [i.fileName, i.uploaderCode]));
check("date lists: bad or missing date -> 400 INVALID_DATE", (await call("GET", "/api/admin/photos/day?date=2026-1", { Cookie: ckC })).status === 400 &&
  (await call("GET", "/api/photos/mine/day", { Cookie: ckV })).status === 400);
check("photo lists: POST -> 405", (await call("POST", "/api/photos/mine", { Cookie: ckV })).status === 405 && (await call("POST", "/api/admin/photos/day?date=" + today, { Cookie: ckC })).status === 405);

// ---------- R35 (replaces the R15 server-side search): summaries rebuilt from upload records, files of one date ----------
const ts = (iso: string) => ({ timestampValue: iso });
function seed(id: string, f: { by: string; name: string; orig?: string; kind?: string; size?: number; date: string; at: string; uname?: string; code?: string }) {
  store.set("photoUploads/" + id, { v: 1, fields: {
    uploadedBy: { stringValue: f.by }, fileName: { stringValue: f.name }, originalFileName: { stringValue: f.orig ?? f.name }, kind: { stringValue: f.kind ?? "photo" },
    sizeBytes: { integerValue: String(f.size ?? 1000) }, date: { stringValue: f.date }, uploadedAt: ts(f.at), uploaderName: { stringValue: f.uname ?? "" },
    uploaderCode: { stringValue: f.code ?? "" }, driveFileId: { stringValue: "drv-" + id }, status: { stringValue: "completed" }, mimeType: { stringValue: "image/jpeg" } } });
}
for (const [k] of [...store.entries()].filter(([p]) => /^(photoUploads|photoDays|photoUserDays|photoUsers|photoStats)\//.test(p))) store.delete(k);
// V: 70 uploads over Nov/Dec (photos and videos); W: 5 uploads; one upload by V under an old code / name
// R49: uploaded in the last 7 days (the old one long before, so it is not in V's own list)
const UPB = Date.now() - 2 * 86400e3;
for (let i = 0; i < 70; i++) {
  const day = i < 40 ? "2026-12-0" + (1 + (i % 3)) : "2026-11-2" + (i % 2);
  seed("v" + String(i).padStart(3, "0"), { by: V, name: (i % 10 === 0 ? "Clip_" : "IMG_") + i + "_V012." + (i % 10 === 0 ? "MOV" : "JPG"), orig: (i % 10 === 0 ? "Clip_" : "IMG_") + i + "." + (i % 10 === 0 ? "MOV" : "JPG"),
    kind: i % 10 === 0 ? "video" : "photo", date: day, at: new Date(UPB + i * 1000).toISOString(), uname: "王小明", code: "V012" });
}
for (let i = 0; i < 5; i++) seed("w" + i, { by: W, name: "beach_" + i + "_9E8D.jpg", date: "2026-12-02", at: new Date(UPB + 3600e3 + i * 1000).toISOString(), uname: "林阿美", code: "9E8D" });
seed("old", { by: V, name: "old_X1.jpg", date: "2026-10-05", at: "2026-10-05T00:00:00Z", uname: "王小明舊名", code: "X1" });
const mineQ = async (qs: string, ck = ckV) => (await (await call("GET", "/api/photos/mine" + qs, { Cookie: ck })).json()) as any;
const allQ = async (qs: string) => (await (await call("GET", "/api/admin/photos" + qs, { Cookie: ckC })).json()) as any;
const keys = (prefix: string) => [...store.keys()].filter(k => k.startsWith(prefix));
let m = await mineQ("");
const state = store.get("photoStats/summary")?.fields;
check("R35 no summaries yet (uploads made before R35) -> rebuilt from the upload records, state recorded", state?.version?.integerValue === "2" && state?.files?.integerValue === "76" &&
  keys("photoDays/").length === 6 && keys("photoUserDays/").length === 7 && keys("photoUsers/").length === 2, { state, d: keys("photoDays/") });
check("R35/R49 my dates (last 7 days): newest first, count, size and videos per date; total 70 (the October upload is older); only own", JSON.stringify(m.days.map((d: any) => [d.date, d.count, d.videos])) === JSON.stringify([
  ["2026-12-03", 13, 1], ["2026-12-02", 13, 1], ["2026-12-01", 14, 2], ["2026-11-21", 15, 0], ["2026-11-20", 15, 3]]) && m.all === 70 && m.bytes === 70000 &&
  m.days.every((d: any) => !("folderUrl" in d)) && m.files["2026-12-02"].length === 13 && m.windowDays === 7, m.days);
allQueries.length = 0;
m = await mineQ("");
check("R49 my list afterwards: my date summaries (one query by sub) and the files of the 5 recent dates only (date + uploadedBy)", allQueries.length === 6 && allQueries[0].coll === "photoUserDays" &&
  allQueries[0].q.where?.fieldFilter?.field?.fieldPath === "sub" && allQueries[0].q.where.fieldFilter.value.stringValue === V && m.all === 70 &&
  allQueries.slice(1).every(x => x.coll === "photoUploads" && x.q.where.compositeFilter.filters.length === 2) &&
  !allQueries.some(x => JSON.stringify(x.q).includes("2026-10-05")), allQueries.map(x => x.coll));
allQueries.length = 0;
let d = await (await call("GET", "/api/photos/mine/day?date=2026-12-02", { Cookie: ckV })).json() as any;
const dq = allQueries[0]?.q;
check("R35 my files of one date: 13, newest first, only own", d.date === "2026-12-02" && d.items.length === 13 && d.items[0].fileName === "IMG_37_V012.JPG" &&
  d.items.every((i: any) => i.date === "2026-12-02" && i.fileName.endsWith("V012.JPG") || i.fileName.endsWith("V012.MOV")), d.items.map((i: any) => i.fileName));
check("R35 my date query: date and uploadedBy (two equality filters, no composite index), no Drive ids in the projection", allQueries.length === 1 &&
  JSON.stringify(dq.where.compositeFilter.filters.map((f: any) => f.fieldFilter.field.fieldPath)) === JSON.stringify(["date", "uploadedBy"]) &&
  !dq.select.fields.some((x: any) => ["driveFileId", "folderId"].includes(x.fieldPath)), dq);
check("R35 other volunteer: own dates and files only", (await mineQ("", ckW)).all === 5 &&
  ((await (await call("GET", "/api/photos/mine/day?date=2026-12-02", { Cookie: ckW })).json()) as any).items.every((i: any) => i.fileName.startsWith("beach_")));
allQueries.length = 0;
let a = await allQ("");
const keyW = a.uploaders?.find((u: any) => u.code === "9E8D")?.key;
check("R35 admin: every date (12/2 has 18), total 76, uploaders by latest name and code (stroke order)", a.all === 76 && a.days.length === 6 && a.days.find((x: any) => x.date === "2026-12-02")?.count === 18 &&
  JSON.stringify(a.uploaders.map((u: any) => [u.name, u.code, u.count])) === JSON.stringify([["王小明", "V012", 71], ["林阿美", "9E8D", 5]]), { days: a.days, up: a.uploaders });
check("R35 admin list reads the date and uploader summaries, not the upload records", allQueries.map(x => x.coll).sort().join() === "photoDays,photoUsers", allQueries.map(x => x.coll));
check("R35 admin: uploaders are chosen by a key, never by LINE ID", a.uploaders.every((u: any) => /^[0-9a-f]{16}$/.test(u.key)) && !JSON.stringify(a).includes(V) && !JSON.stringify(a).includes(W));
a = await allQ("?uploader=" + keyW);
check("R35 admin: one uploader -> only that person's dates", JSON.stringify(a.days.map((x: any) => [x.date, x.count])) === JSON.stringify([["2026-12-02", 5]]) && a.all === 5, a.days);
check("R35 admin: unknown or malformed uploader key -> no dates", (await allQ("?uploader=0123456789abcdef")).days.length === 0 && (await allQ("?uploader=" + encodeURIComponent("X1\"><"))).days.length === 0);
d = await (await call("GET", "/api/admin/photos/day?date=2026-12-02", { Cookie: ckC })).json() as any;
check("R35 admin files of one date: 18, everyone's, Drive links, no folder IDs or LINE ids", d.items.length === 18 && d.items.every((i: any) => i.fileUrl?.startsWith("https://drive.google.com/file/d/drv-") && !("folderId" in i)) &&
  !JSON.stringify(d).includes(V) && !JSON.stringify(d).includes(W), d.items.length);
d = await (await call("GET", "/api/admin/photos/day?date=2026-12-02&uploader=" + keyW, { Cookie: ckC })).json() as any;
check("R35 admin files of one date for one uploader", d.items.length === 5 && d.items.every((i: any) => i.uploaderCode === "9E8D" && i.uploaderName === "林阿美"), d.items.length);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
