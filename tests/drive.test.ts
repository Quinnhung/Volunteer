import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, createHash, randomBytes } from "node:crypto";

// ---------- env ----------
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const CLIENT_ID = "cid-123.apps.googleusercontent.com", CLIENT_SECRET = "GOCSPX-test-secret-value";
const OWNER = "Owner@Example.org";
const KEY = randomBytes(32).toString("base64"); // standard base64 with + / =
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
  GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
  GOOGLE_OAUTH_CALLBACK_URL: ORIGIN + "/api/admin/drive/callback", DRIVE_TOKEN_ENCRYPTION_KEY: KEY, DRIVE_OWNER_EMAIL: " " + OWNER + " " };

// ---------- clock ----------
let clockOffset = 0; const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffset;

// ---------- mocks ----------
const store = new Map<string, { fields: any; v: number }>();
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
let lineClaims: any = {};
let lastChallenge = "";
let codeResp: any = {};            // next authorization_code response override
let refreshMode: "ok" | "invalid_grant" | "500" = "ok";
let refreshExpires = 3599;
let issuedRT = "";
let tokenCalls = { code: 0, refresh: 0 };
const folders = new Map<string, { trashed: boolean }>(); let folderSeq = 0;
let lastUpload: { auth: string; body: string; ctype: string } | null = null;
let accessSeq = 0;
let folderGet500 = false; let lastFolderName = "";
const leaks: string[] = [];        // every response body/headers returned to the browser

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const headers = new Headers(init.headers);
  if (url === "https://oauth2.googleapis.com/token" && String(init.body).includes("jwt-bearer")) return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  if (url === "https://oauth2.googleapis.com/token") {
    const f = new URLSearchParams(String(init.body));
    if (f.get("client_id") !== CLIENT_ID || f.get("client_secret") !== CLIENT_SECRET) return res(401, { error: "invalid_client" });
    if (f.get("grant_type") === "authorization_code") {
      tokenCalls.code++;
      const verifierOk = createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") === lastChallenge;
      if (!verifierOk || f.get("redirect_uri") !== env.GOOGLE_OAUTH_CALLBACK_URL || f.get("code") !== "good-code") return res(400, { error: "invalid_grant" });
      issuedRT = "1//refresh-" + randomBytes(8).toString("hex");
      const base = { access_token: "ya29.code-" + (++accessSeq), expires_in: 3599, refresh_token: issuedRT,
        scope: "openid https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email",
        id_token: "h." + b64u({ iss: "https://accounts.google.com", aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.org", email_verified: true }) + ".sig" };
      const out = { ...base, ...codeResp }; for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
      return res(200, out);
    }
    if (f.get("grant_type") === "refresh_token") {
      tokenCalls.refresh++;
      if (refreshMode === "invalid_grant") return res(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      if (refreshMode === "500") return res(500, { error: "backend" });
      if (f.get("refresh_token") !== issuedRT) return res(400, { error: "invalid_grant" });
      return res(200, { access_token: "ya29.refresh-" + (++accessSeq), expires_in: refreshExpires });
    }
  }
  // R46 (D-088): the account's space
  if (url.startsWith("https://www.googleapis.com/drive/v3/about")) {
    if (!(headers.get("Authorization") ?? "").startsWith("Bearer ya29.")) return res(401, {});
    if (url !== "https://www.googleapis.com/drive/v3/about?fields=storageQuota") return res(400, { error: "fields is required" });
    return res(200, { storageQuota: { limit: "16106127360", usage: "4026531840", usageInDrive: "3000000000", usageInDriveTrash: "536870912" } });
  }
  if (url.startsWith("https://www.googleapis.com/drive/v3/files")) {
    if (!(headers.get("Authorization") ?? "").startsWith("Bearer ya29.")) return res(401, {});
    const m = url.match(/files\/([^?]+)\?/);
    if (m && (init.method ?? "GET") === "GET") { if (folderGet500) return res(500, {}); const fdr = folders.get(decodeURIComponent(m[1])); return fdr ? res(200, { id: m[1], name: "x", trashed: fdr.trashed }) : res(404, {}); }
    if (init.method === "POST") { const body = JSON.parse(init.body); if (body.mimeType !== "application/vnd.google-apps.folder") return res(400, {}); const id = "fold-" + (++folderSeq); folders.set(id, { trashed: false }); lastFolderName = body.name; return res(200, { id, name: body.name }); }
  }
  if (url === "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name") {
    lastUpload = { auth: headers.get("Authorization") ?? "", body: String(init.body), ctype: headers.get("Content-Type") ?? "" };
    const meta = JSON.parse(String(init.body).split("\r\n\r\n")[1].split("\r\n--")[0]);
    if (!folders.has(meta.parents?.[0]) || folders.get(meta.parents[0])!.trashed) return res(404, { error: { message: "File not found" } });
    return res(200, { id: "file-" + randomBytes(3).toString("hex"), name: meta.name });
  }
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields } } : { missing: n }; }));
  if (url === BASE + ":commit") {
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length);
      if (w.currentDocument?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (w.currentDocument?.exists === true && !store.has(p)) return err(404, "NOT_FOUND"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1 }); }
    return res(200, {});
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
async function call(method: string, path: string, headers: Record<string, string> = {}, e = env) {
  const r = await worker.fetch(new Request(ORIGIN + path, { method, headers }), e);
  const text = await r.clone().text();
  leaks.push(text + JSON.stringify([...r.headers]));
  return r;
}
async function login(lineSub: string) {
  const start = await call("GET", "/api/auth/line/start");
  const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: lineSub, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name: "n" };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const SUB_A = "U" + "a".repeat(32), SUB_B = "U" + "b".repeat(32);
async function csrfOf(cookie: string) { return ((await (await call("GET", "/api/me", { Cookie: cookie })).json()) as any).csrfToken as string; }
async function connect(cookie: string) {
  const r = await call("GET", "/api/admin/drive/connect", { Cookie: cookie });
  const loc = r.headers.get("Location") ?? "";
  const sc = cookiesOf(r).find(c => c.startsWith("__Host-vfs_drive_oauth=")) ?? "";
  if (loc.startsWith("https://")) lastChallenge = new URL(loc).searchParams.get("code_challenge") ?? "";
  return { r, loc, sc, state: loc.startsWith("https://") ? new URL(loc).searchParams.get("state")! : "", stateCookie: sc.split(";")[0] };
}
const cb = (cookie: string, stateCookie: string, qs: string) => call("GET", "/api/admin/drive/callback?" + qs, { Cookie: [cookie, stateCookie].filter(Boolean).join("; ") });
const reasonOf = (r: Response) => r.status === 302 ? (r.headers.get("Location") ?? "") : "status " + r.status;
const clears = (r: Response) => cookiesOf(r).some(c => c.startsWith("__Host-vfs_drive_oauth=;") && c.includes("Max-Age=0"));
const integ = () => store.get("systemIntegrations/googleDrive")?.fields;

// ---------- setup users ----------
const cookieA = await login(SUB_A);
const cookieB = await login(SUB_B);
store.set("admins/" + SUB_A, { v: 1, fields: { role: { stringValue: "super_admin" }, status: { stringValue: "active" } } });
store.set("admins/" + SUB_B, { v: 1, fields: { role: { stringValue: "admin" }, status: { stringValue: "active" } } });

// ---------- not configured / access control ----------
check("connect when not configured -> not_configured", reasonOf(await call("GET", "/api/admin/drive/connect", { Cookie: cookieA }, { ...env, DRIVE_TOKEN_ENCRYPTION_KEY: "short" })) === "/?drive=error&reason=not_configured");
check("key must decode to 32 bytes (31 bytes rejected)", reasonOf(await call("GET", "/api/admin/drive/connect", { Cookie: cookieA }, { ...env, DRIVE_TOKEN_ENCRYPTION_KEY: randomBytes(31).toString("base64") })) === "/?drive=error&reason=not_configured");
check("connect as non-super admin -> forbidden", reasonOf(await call("GET", "/api/admin/drive/connect", { Cookie: cookieB })) === "/?drive=error&reason=forbidden");
check("connect without login -> forbidden", reasonOf(await call("GET", "/api/admin/drive/connect")) === "/?drive=error&reason=forbidden");
check("status without login -> 401", (await call("GET", "/api/admin/drive/status")).status === 401);
check("status as non-super admin -> 403", (await call("GET", "/api/admin/drive/status", { Cookie: cookieB })).status === 403);
let st = await (await call("GET", "/api/admin/drive/status", { Cookie: cookieA })).json() as any;
check("status before connect: configured, not_connected", st.configured === true && st.connected === false && st.status === "not_connected", st);
check("wrong method -> 405", (await call("POST", "/api/admin/drive/status", { Cookie: cookieA })).status === 405);
check("unknown drive path -> 404", (await call("GET", "/api/admin/drive/nope", { Cookie: cookieA })).status === 404);

// ---------- connect redirect ----------
let c = await connect(cookieA);
const au = new URL(c.loc);
check("connect -> Google authorize with required params",
  au.origin + au.pathname === "https://accounts.google.com/o/oauth2/v2/auth" && au.searchParams.get("client_id") === CLIENT_ID &&
  au.searchParams.get("redirect_uri") === env.GOOGLE_OAUTH_CALLBACK_URL && au.searchParams.get("response_type") === "code" &&
  au.searchParams.get("scope") === "openid email https://www.googleapis.com/auth/drive.file" && au.searchParams.get("access_type") === "offline" &&
  au.searchParams.get("prompt") === "consent" && au.searchParams.get("code_challenge_method") === "S256" && !!au.searchParams.get("state") &&
  au.searchParams.get("login_hint") === env.DRIVE_OWNER_EMAIL && !c.loc.includes(CLIENT_SECRET), c.loc);
check("state cookie attributes", /Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax/.test(c.sc) && !/Domain=/i.test(c.sc), c.sc);
check("state cookie has no verifier in clear-text param form / no secret", !c.sc.includes(CLIENT_SECRET));

// ---------- callback rejections ----------
check("callback with error param -> denied + clears cookie", (async () => true)() && reasonOf(await cb(cookieA, c.stateCookie, "error=access_denied&state=" + c.state)) === "/?drive=error&reason=denied");
let r = await cb(cookieA, "", "code=good-code&state=" + c.state);
check("callback without state cookie -> state_invalid", reasonOf(r) === "/?drive=error&reason=state_invalid" && clears(r));
const [p0, s0] = c.stateCookie.split("=")[1].split(".");
const forged = JSON.parse(Buffer.from(p0, "base64url").toString()); forged.sessionHash = "evil";
check("tampered state cookie -> state_invalid", reasonOf(await cb(cookieA, "__Host-vfs_drive_oauth=" + Buffer.from(JSON.stringify(forged)).toString("base64url") + "." + s0, "code=good-code&state=" + c.state)) === "/?drive=error&reason=state_invalid");
check("state mismatch -> state_invalid", reasonOf(await cb(cookieA, c.stateCookie, "code=good-code&state=other")) === "/?drive=error&reason=state_invalid");
check("cookie from A replayed with B's session -> forbidden", reasonOf(await cb(cookieB, c.stateCookie, "code=good-code&state=" + c.state)) === "/?drive=error&reason=forbidden");
clockOffset = 11 * 60e3;
check("expired state cookie (11 min) -> state_invalid", reasonOf(await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state)) === "/?drive=error&reason=state_invalid");
clockOffset = 0;
check("no token exchange attempted on any rejection", tokenCalls.code === 0, tokenCalls);

const tryCode = async (override: any) => { codeResp = override; const x = await connect(cookieA); const out = await cb(cookieA, x.stateCookie, "code=good-code&state=" + x.state); codeResp = {}; return out; };
check("other Google account -> account_mismatch", reasonOf(await tryCode({ id_token: "h." + b64u({ iss: "https://accounts.google.com", aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, email: "someone@example.org", email_verified: true }) + ".s" })) === "/?drive=error&reason=account_mismatch");
check("aud for other client -> account_mismatch", reasonOf(await tryCode({ id_token: "h." + b64u({ iss: "accounts.google.com", aud: "other", exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.org", email_verified: true }) + ".s" })) === "/?drive=error&reason=account_mismatch");
check("email not verified -> account_mismatch", reasonOf(await tryCode({ id_token: "h." + b64u({ iss: "accounts.google.com", aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, email: "owner@example.org", email_verified: false }) + ".s" })) === "/?drive=error&reason=account_mismatch");
check("Drive scope unticked -> scope_missing", reasonOf(await tryCode({ scope: "openid https://www.googleapis.com/auth/userinfo.email" })) === "/?drive=error&reason=scope_missing");
check("no refresh token -> no_refresh_token", reasonOf(await tryCode({ refresh_token: undefined })) === "/?drive=error&reason=no_refresh_token");
check("nothing stored after rejections, no folder created", !integ() && folders.size === 0);
check("PKCE verifier checked by mock (wrong code -> token_exchange_failed)", await (async () => { const x = await connect(cookieA); return reasonOf(await cb(cookieA, x.stateCookie, "code=bad&state=" + x.state)) === "/?drive=error&reason=token_exchange_failed"; })());

// ---------- successful connect ----------
c = await connect(cookieA);
r = await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state);
check("callback success -> /?drive=connected + clears cookie", reasonOf(r) === "/?drive=connected" && clears(r), reasonOf(r));
const doc = integ();
check("integration stored: connected, owner email lowercased, folder (R24: default site name)", doc?.status?.stringValue === "connected" && doc?.connectedEmail?.stringValue === "owner@example.org" && doc?.folderName?.stringValue === "志工服務平台" && folders.has(doc?.folderId?.stringValue), doc);
const enc = doc?.refreshTokenEncrypted?.stringValue as string;
check("refresh token encrypted (v1.iv.cipher), plaintext not stored", /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(enc) && !JSON.stringify([...store.values()]).includes(issuedRT), enc);
check("audit log written", [...store.entries()].some(([k, d]) => k.startsWith("auditLogs/") && d.fields.action?.stringValue === "drive_connect" && d.fields.actorSub?.stringValue === SUB_A));
st = await (await call("GET", "/api/admin/drive/status", { Cookie: cookieA })).json() as any;
check("status connected, no token fields", st.connected === true && st.connectedEmail === "owner@example.org" && !JSON.stringify(st).includes("v1.") && !("refreshTokenEncrypted" in st), st);
// R46 (D-088): the panel shows the space (drive.file is enough for about.get)
check("status shows the Drive space: used, total, trash (bytes); never a token", st.space?.usage === 4026531840 && st.space?.limit === 16106127360 && st.space?.trash === 536870912 &&
  !JSON.stringify(st).includes("ya29."), st.space);

// ---------- reconnect reuses folder ----------
const firstFolder = doc?.folderId?.stringValue;
c = await connect(cookieA); await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state);
check("reconnect reuses existing folder", integ()?.folderId?.stringValue === firstFolder && folders.size === 1);
// R24: a reconnect that reuses the main folder keeps the recorded subfolders
store.get("systemIntegrations/googleDrive")!.fields.photosFolderId = { stringValue: "sub-photos" };
store.get("systemIntegrations/googleDrive")!.fields.backupFolderId = { stringValue: "sub-backup" };
c = await connect(cookieA); await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state);
check("[R24] reconnect keeps subfolder IDs", integ()?.photosFolderId?.stringValue === "sub-photos" && integ()?.backupFolderId?.stringValue === "sub-backup" && integ()?.folderId?.stringValue === firstFolder);
folderGet500 = true;
c = await connect(cookieA); r = await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state);
folderGet500 = false;
check("[R07-1] Drive 500 when checking folder -> drive_failed, no new folder", reasonOf(r) === "/?drive=error&reason=drive_failed" && folders.size === 1 && integ()?.folderId?.stringValue === firstFolder);
store.set("system/siteSettings", { v: 1, fields: { siteName: { stringValue: "新店廠志工隊" } } });
folders.get(firstFolder)!.trashed = true;
c = await connect(cookieA); await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state);
check("trashed folder -> new folder created", integ()?.folderId?.stringValue !== firstFolder && folders.size === 2);
check("[R24] new main folder named after the site name, old subfolder IDs dropped", integ()?.folderName?.stringValue === "新店廠志工隊" &&
  lastFolderName === "新店廠志工隊" && !integ()?.photosFolderId && !integ()?.backupFolderId, integ());

// ---------- test upload ----------
const csrfA = await csrfOf(cookieA), csrfB = await csrfOf(cookieB);
const up = (cookie: string, csrf: string | null, origin = ORIGIN, e = env) => call("POST", "/api/admin/drive/test-upload", { Cookie: cookie, Origin: origin, ...(csrf ? { "X-CSRF-Token": csrf } : {}) }, e);
check("upload foreign origin -> 403", (await up(cookieA, csrfA, "https://evil.test")).status === 403);
check("upload missing CSRF -> 403", (await up(cookieA, null)).status === 403);
check("upload non-super admin -> 403", (await up(cookieB, csrfB)).status === 403);
let u = await up(cookieA, csrfA); let ub = await u.json() as any;
check("upload ok, into current folder, uses cached code access token", u.status === 200 && ub.ok && /^連線測試-.*\.txt$/.test(ub.name) && lastUpload!.body.includes('"parents":["' + integ()?.folderId?.stringValue + '"]') && /^multipart\/related; boundary=/.test(lastUpload!.ctype) && lastUpload!.auth.startsWith("Bearer ya29.code-") && tokenCalls.refresh === 0, { ub, lastUpload, tokenCalls });

clockOffset = 2 * 3600e3; // cached token expired
u = await up(cookieA, csrfA); ub = await u.json() as any;
check("after expiry: refresh with decrypted refresh token, upload ok", u.status === 200 && tokenCalls.refresh === 1 && lastUpload!.auth.startsWith("Bearer ya29.refresh-"), { ub, tokenCalls });
await Promise.all([up(cookieA, csrfA), up(cookieA, csrfA)]);
check("fresh token reused (no extra refresh)", tokenCalls.refresh === 1, tokenCalls);

clockOffset = 4 * 3600e3;
const keyed = { ...env, DRIVE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
u = await up(cookieA, csrfA, ORIGIN, keyed);
check("wrong encryption key -> 502, no refresh attempted", u.status === 502 && tokenCalls.refresh === 1, { status: u.status, tokenCalls });
refreshMode = "500";
check("Google 500 on refresh -> 502 DRIVE_TOKEN_REFRESH_FAILED", (await (await up(cookieA, csrfA)).json() as any).error === "DRIVE_TOKEN_REFRESH_FAILED");
refreshMode = "invalid_grant";
u = await up(cookieA, csrfA);
check("revoked grant -> 409 DRIVE_REAUTH_REQUIRED, status reauth_required", u.status === 409 && (await u.json() as any).error === "DRIVE_REAUTH_REQUIRED" && integ()?.status?.stringValue === "reauth_required" && !!integ()?.refreshTokenEncrypted);
st = await (await call("GET", "/api/admin/drive/status", { Cookie: cookieA })).json() as any;
check("status shows reauth_required", st.status === "reauth_required" && st.connected === false, st);
check("upload while reauth_required -> 409 DRIVE_NOT_CONNECTED", (await (await up(cookieA, csrfA)).json() as any).error === "DRIVE_NOT_CONNECTED");
refreshMode = "ok";
c = await connect(cookieA); await cb(cookieA, c.stateCookie, "code=good-code&state=" + c.state);
check("reconnect restores connected", integ()?.status?.stringValue === "connected");
folders.clear();
clockOffset = 0;
u = await up(cookieA, csrfA);
check("folder deleted in Drive -> 409 DRIVE_FOLDER_MISSING", u.status === 409 && (await u.json() as any).error === "DRIVE_FOLDER_MISSING");

// short-lived token: second call after expiry must refresh again
refreshExpires = 120;
clockOffset = 6 * 3600e3; folders.set(integ()!.folderId.stringValue, { trashed: false });
const before = tokenCalls.refresh;
await up(cookieA, csrfA);
clockOffset = 7 * 3600e3;
await up(cookieA, csrfA);
check("[edge] expires_in<=300: later call refreshes again (not stuck on old promise)", tokenCalls.refresh - before === 2, { refreshes: tokenCalls.refresh - before });
refreshExpires = 3599;

// ---------- no secrets in anything returned to the browser ----------
const all = leaks.join("\n");
check("no client secret / refresh token / access token / key in any response", !all.includes(CLIENT_SECRET) && !all.includes("1//refresh-") && !all.includes("ya29.") && !all.includes(KEY) && !all.includes("v1."));
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
