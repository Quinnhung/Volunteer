import worker from "../quinnhung/volunteer/worker/index";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "volunteer-flow-sync", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "vfs-worker@volunteer-flow-sync.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const DEV = "d".repeat(40);
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, DEV_ENDPOINTS_ENABLED: "true", DEV_API_TOKEN: DEV,
  SESSION_HASH_SECRET: "s".repeat(64), LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64) };

const store = new Map<string, { fields: any; v: number }>();
const PREFIX = "projects/volunteer-flow-sync/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let fsDown = false; let sub = 0;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input); sub++;
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  if (fsDown) return err(503, "UNAVAILABLE");
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields } } : { missing: n }; }));
  if (url === BASE + ":commit") {
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length);
      if (w.currentDocument?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1 }); }
    return res(200, {});
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]); const segs = rest.split("/");
    if (segs.length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields }) : err(404, "NOT_FOUND"); }
    const docs = [...store.entries()].filter(([p]) => p.startsWith(rest + "/") && p.split("/").length === segs.length + 1).map(([p, d]) => ({ name: PREFIX + p, fields: d.fields }));
    return res(200, docs.length ? { documents: docs } : {}); }
  return err(500, "UNMOCKED " + url);
};

let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const req = (method: string, path: string, headers: Record<string, string> = {}) => { sub = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers }), env); };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];

async function login(lineSub: string, name: string) {
  const start = await req("GET", "/api/auth/line/start");
  const loc = new URL(start.headers.get("Location")!);
  const stateCookie = cookiesOf(start)[0].split(";")[0];
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: lineSub, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name, picture: "https://profile.line-scdn.net/x" };
  const cb = await req("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: stateCookie });
  return cb;
}
const me = async (cookie: string) => { const r = await req("GET", "/api/me", { Cookie: cookie }); return { status: r.status, body: await r.json() as any, setCookie: cookiesOf(r) }; };

// login
const cb = await login("U" + "a".repeat(32), "  小Q 志工  ");
const sc = cookiesOf(cb);
check("callback 302 to / with session + cleared state cookie", cb.status === 302 && cb.headers.get("Location") === "/" && sc.some(c => c.startsWith("__Host-vfs_session=") && c.includes("HttpOnly") && c.includes("Secure") && c.includes("SameSite=Lax") && c.includes("Max-Age=2592000")) && sc.some(c => c.startsWith("__Host-vfs_line_oauth=;")), sc);
const cookie = sc.find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
const rawId = cookie.split("=")[1];
check("raw session id not stored in Firestore", ![...store.keys()].some(k => k.includes(rawId)) && !JSON.stringify([...store.values()]).includes(rawId));
const userDoc = store.get("users/U" + "a".repeat(32));
check("user created with trimmed name", userDoc?.fields.displayName.stringValue === "小Q 志工" && !!userDoc?.fields.createdAt, userDoc);
let m = await me(cookie);
check("/api/me authenticated, no admin yet, no sub leaked", m.body.authenticated && m.body.displayName === "小Q 志工" && m.body.roles.admin === null && !JSON.stringify(m.body).includes("aaaaaaaa") && typeof m.body.csrfToken === "string", m.body);
check("/api/me no cookie -> unauthenticated, no Set-Cookie", (await me("")).body.authenticated === false);
const bogus = await me("__Host-vfs_session=" + "Z".repeat(43));
check("unknown session -> unauthenticated + clear cookie", bogus.body.authenticated === false && bogus.setCookie.some(c => c.includes("Max-Age=0")));

// second login updates user but keeps createdAt
const created = userDoc!.fields.createdAt.timestampValue;
await login("U" + "a".repeat(32), "新名字");
check("re-login updates name, keeps createdAt", store.get("users/U" + "a".repeat(32))!.fields.displayName.stringValue === "新名字" && store.get("users/U" + "a".repeat(32))!.fields.createdAt.timestampValue === created);

// bootstrap
const boot = (c: string, origin = ORIGIN, auth = "Bearer " + DEV) => req("POST", "/api/dev/bootstrap-super-admin", { Cookie: c, Origin: origin, Authorization: auth });
check("bootstrap needs dev token (404)", (await boot(cookie, ORIGIN, "Bearer nope")).status === 404);
check("bootstrap rejects foreign origin", (await boot(cookie, "https://evil.test")).status === 403);
check("bootstrap requires login", (await boot("")).status === 401);
const b1 = await boot(cookie);
const b1b = await b1.json() as any;
check("bootstrap succeeds once", b1.status === 200 && b1b.role === "super_admin" && !JSON.stringify(b1b).includes("aaaa"), b1b);
check("admin + system/bootstrap + auditLog written", store.get("admins/U" + "a".repeat(32))?.fields.role.stringValue === "super_admin" && store.has("system/bootstrap") && [...store.keys()].some(k => k.startsWith("auditLogs/")));
m = await me(cookie);
check("/api/me now super_admin", m.body.roles.admin === "super_admin", m.body);
// another user tries
const cb2 = await login("U" + "b".repeat(32), "路人");
const cookie2 = cookiesOf(cb2).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
const b2 = await boot(cookie2);
check("second bootstrap -> 409 and no new admin", b2.status === 409 && !store.has("admins/U" + "b".repeat(32)));
store.delete("admins/U" + "a".repeat(32)); // simulate admins list empty but sentinel present
const b3 = await boot(cookie2);
check("sentinel blocks bootstrap even if admins empty", b3.status === 409 && !store.has("admins/U" + "b".repeat(32)), await b3.clone().json().catch(() => null));

// logout
const logout = (c: string, csrf: string | null, origin = ORIGIN) => req("POST", "/api/auth/logout", { Cookie: c, Origin: origin, ...(csrf ? { "X-CSRF-Token": csrf } : {}) });
m = await me(cookie);
check("logout rejects missing CSRF", (await logout(cookie, null)).status === 403);
check("logout rejects wrong CSRF", (await logout(cookie, "x".repeat(43))).status === 403);
check("logout rejects foreign origin", (await logout(cookie, m.body.csrfToken, "https://evil.test")).status === 403);
check("CSRF of other session rejected", (await logout(cookie, (await me(cookie2)).body.csrfToken)).status === 403);
const lo = await logout(cookie, m.body.csrfToken);
check("logout ok + clears cookie", lo.status === 200 && cookiesOf(lo).some(c => c.includes("Max-Age=0")));
check("after logout session invalid", (await me(cookie)).body.authenticated === false);

// expiry / idle / touch
const hashOf = async (c: string) => { const all = [...store.entries()].filter(([k]) => k.startsWith("sessions/")); return all; };
const sess2 = [...store.entries()].filter(([k, d]) => k.startsWith("sessions/") && d.fields.userSub.stringValue === "U" + "b".repeat(32) && !d.fields.revokedAt);
const [k2] = sess2[sess2.length - 1];
const setTs = (field: string, msAgo: number) => { store.get(k2)!.fields[field] = { timestampValue: new Date(Date.now() - msAgo).toISOString() }; };
setTs("lastSeenAt", 2 * 3600e3);
const before = store.get(k2)!.fields.lastSeenAt.timestampValue;
check("valid after 2h idle", (await me(cookie2)).body.authenticated === true);
check("lastSeenAt touched after >1h", store.get(k2)!.fields.lastSeenAt.timestampValue !== before);
const t2 = store.get(k2)!.fields.lastSeenAt.timestampValue; await me(cookie2);
check("lastSeenAt not touched within 1h", store.get(k2)!.fields.lastSeenAt.timestampValue === t2);
setTs("lastSeenAt", 15 * 86400e3);
check("idle 15 days -> invalid", (await me(cookie2)).body.authenticated === false);
setTs("lastSeenAt", 0); store.get(k2)!.fields.expiresAt = { timestampValue: new Date(Date.now() - 1000).toISOString() };
check("past absolute expiry -> invalid", (await me(cookie2)).body.authenticated === false);

// config / failure paths
check("no SESSION secret -> /api/me 503", (await worker.fetch(new Request(ORIGIN + "/api/me"), { ...env, SESSION_HASH_SECRET: "short" })).status === 503);
const st = await req("GET", "/api/auth/line/start"); const l = new URL(st.headers.get("Location")!);
lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: "U" + "c".repeat(32), exp: Math.floor(Date.now() / 1000) + 600, nonce: l.searchParams.get("nonce") };
const noCfg = await worker.fetch(new Request(ORIGIN + `/api/auth/line/callback?code=c&state=${l.searchParams.get("state")}`, { headers: { Cookie: cookiesOf(st)[0].split(";")[0] } }), { ...env, SESSION_HASH_SECRET: undefined });
check("callback without session secret -> 503 page, no session cookie", noCfg.status === 503 && !cookiesOf(noCfg).some(c => c.startsWith("__Host-vfs_session=") && !c.includes("Max-Age=0")));
fsDown = true;
const down = await login("U" + "d".repeat(32), "x");
check("Firestore down at login -> 502 page, no session cookie", down.status === 502 && !cookiesOf(down).some(c => c.startsWith("__Host-vfs_session=")));
check("Firestore down at /api/me -> 502", (await me(cookie2)).status === 502);
fsDown = false;
const badState = await req("GET", "/api/auth/line/callback?code=c&state=wrong", { Cookie: "" });
check("callback without state cookie rejected (400)", badState.status === 400);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
