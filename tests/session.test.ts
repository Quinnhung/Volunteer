import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const DEV = "d".repeat(40);
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, DEV_ENDPOINTS_ENABLED: "true", DEV_API_TOKEN: DEV,
  SESSION_HASH_SECRET: "s".repeat(64), LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64) };

const store = new Map<string, { fields: any; v: number }>();
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let fsDown = false; let sub = 0;
// R05 T2: simulate the session doc being deleted right after it is read (between read and write)
let vanishOnRead: string | null = null;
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
      if (w.currentDocument?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (w.currentDocument?.exists === true && !store.has(p)) return err(404, "NOT_FOUND"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1 }); }
    return res(200, {});
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]); const segs = rest.split("/");
    if (segs.length % 2 === 0) { const d = store.get(rest);
      if (d && vanishOnRead === rest) store.delete(rest);
      return d ? res(200, { name: PREFIX + rest, fields: d.fields }) : err(404, "NOT_FOUND"); }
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
const sessionCookieOf = (r: Response) => cookiesOf(r).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
const sessionKeyOf = (lineSub: string) => [...store.entries()].filter(([k, d]) => k.startsWith("sessions/") && d.fields.userSub?.stringValue === lineSub && !d.fields.revokedAt).map(([k]) => k).pop()!;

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

// R05 T1: bootstrap endpoint removed -> 404 even with every former gate satisfied (flag on, valid token, same origin, valid session)
const storeKeysBefore = JSON.stringify([...store.keys()].sort());
for (const method of ["POST", "GET"]) {
  const b = await req(method, "/api/dev/bootstrap-super-admin", { Cookie: cookie, Origin: ORIGIN, Authorization: "Bearer " + DEV });
  check(`R05 bootstrap ${method} (valid token+origin+session) -> 404`, b.status === 404, { status: b.status, body: await b.clone().text() });
}
check("R05 bootstrap attempts wrote nothing", JSON.stringify([...store.keys()].sort()) === storeKeysBefore && !store.has("system/bootstrap") && ![...store.keys()].some(k => k.startsWith("admins/") || k.startsWith("auditLogs/")));
// R33 (D-074): the other Phase 0 test endpoints were removed too: 404 even with the old switch and token
const hOk = await req("GET", "/api/dev/firestore/health", { Authorization: "Bearer " + DEV });
check("R33 former dev endpoint -> 404 even with token", hOk.status === 404);
check("R05 dev gate unchanged (wrong token -> 404)", (await req("GET", "/api/dev/firestore/health", { Authorization: "Bearer nope" })).status === 404);
check("R05 dev gate unchanged (flag off -> 404)", (await worker.fetch(new Request(ORIGIN + "/api/dev/firestore/health", { headers: { Authorization: "Bearer " + DEV } }), { ...env, DEV_ENDPOINTS_ENABLED: "false" })).status === 404);

// manual console init (what the owner actually did): admins/{sub} + system/bootstrap
const ts = () => ({ timestampValue: new Date().toISOString() });
store.set("admins/U" + "a".repeat(32), { v: 1, fields: { lineSub: { stringValue: "U" + "a".repeat(32) }, role: { stringValue: "super_admin" }, status: { stringValue: "active" }, grantedAt: ts(), grantedBy: { stringValue: "manual-console" } } });
store.set("system/bootstrap", { v: 1, fields: { completedAt: ts(), completedBySub: { stringValue: "U" + "a".repeat(32) } } });
m = await me(cookie);
check("/api/me super_admin after manual console init, no sub leaked", m.body.roles.admin === "super_admin" && !JSON.stringify(m.body).includes("aaaa"), m.body);
store.get("admins/U" + "a".repeat(32))!.fields.status = { stringValue: "disabled" };
check("admin doc not active -> admin null", (await me(cookie)).body.roles.admin === null);
store.get("admins/U" + "a".repeat(32))!.fields.status = { stringValue: "active" };
// another user
const cb2 = await login("U" + "b".repeat(32), "路人");
const cookie2 = sessionCookieOf(cb2);
check("other user is not admin", (await me(cookie2)).body.roles.admin === null);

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
const loAgain = await logout(cookie, m.body.csrfToken);
check("second logout with revoked cookie -> 200 + clear cookie", loAgain.status === 200 && cookiesOf(loAgain).some(c => c.includes("Max-Age=0")));
const cbRe = await login("U" + "a".repeat(32), "新名字");
const cookieRe = sessionCookieOf(cbRe);
const mRe = await me(cookieRe);
check("re-login after logout -> new session, super_admin again", cookieRe !== cookie && mRe.body.authenticated === true && mRe.body.roles.admin === "super_admin", mRe.body);

// expiry / idle / touch
const k2 = sessionKeyOf("U" + "b".repeat(32));
const setTs = (field: string, msAgo: number) => { store.get(k2)!.fields[field] = { timestampValue: new Date(Date.now() - msAgo).toISOString() }; };
setTs("lastSeenAt", 2 * 3600e3);
const before = store.get(k2)!.fields.lastSeenAt.timestampValue;
check("valid after 2h idle", (await me(cookie2)).body.authenticated === true);
check("lastSeenAt touched after >1h (precondition exists:true satisfied)", store.get(k2)!.fields.lastSeenAt.timestampValue !== before);
const t2 = store.get(k2)!.fields.lastSeenAt.timestampValue; await me(cookie2);
check("lastSeenAt not touched within 1h", store.get(k2)!.fields.lastSeenAt.timestampValue === t2);
setTs("lastSeenAt", 15 * 86400e3);
check("idle 15 days -> invalid", (await me(cookie2)).body.authenticated === false);
setTs("lastSeenAt", 0); store.get(k2)!.fields.expiresAt = { timestampValue: new Date(Date.now() - 1000).toISOString() };
check("past absolute expiry -> invalid", (await me(cookie2)).body.authenticated === false);

// R05 T2: session doc deleted between read and write -> no partial document recreated
const cb3 = await login("U" + "e".repeat(32), "測試E");
const cookie3 = sessionCookieOf(cb3);
const k3 = sessionKeyOf("U" + "e".repeat(32));
store.get(k3)!.fields.lastSeenAt = { timestampValue: new Date(Date.now() - 2 * 3600e3).toISOString() };
vanishOnRead = k3;
const mv = await me(cookie3);
vanishOnRead = null;
check("R05 touch on vanished session: request answered, no partial doc", mv.status === 200 && !store.has(k3), { status: mv.status, doc: store.get(k3) });

const cb4 = await login("U" + "f".repeat(32), "測試F");
const cookie4 = sessionCookieOf(cb4);
const k4 = sessionKeyOf("U" + "f".repeat(32));
const csrf4 = (await me(cookie4)).body.csrfToken;
vanishOnRead = k4;
const lo4 = await logout(cookie4, csrf4);
vanishOnRead = null;
check("R05 revoke on vanished session: no partial doc (logout reports 502)", !store.has(k4) && lo4.status === 502, { status: lo4.status, doc: store.get(k4) });
check("no session doc anywhere lacks userSub", [...store.entries()].filter(([k]) => k.startsWith("sessions/")).every(([, d]) => !!d.fields.userSub));

// config / failure paths
check("no SESSION secret -> /api/me 503", (await worker.fetch(new Request(ORIGIN + "/api/me"), { ...env, SESSION_HASH_SECRET: "short" })).status === 503);
const st = await req("GET", "/api/auth/line/start"); const l = new URL(st.headers.get("Location")!);
lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: "U" + "c".repeat(32), exp: Math.floor(Date.now() / 1000) + 600, nonce: l.searchParams.get("nonce") };
const noCfg = await worker.fetch(new Request(ORIGIN + `/api/auth/line/callback?code=c&state=${l.searchParams.get("state")}`, { headers: { Cookie: cookiesOf(st)[0].split(";")[0] } }), { ...env, SESSION_HASH_SECRET: undefined });
check("callback without session secret -> 503 page, no session cookie", noCfg.status === 503 && !cookiesOf(noCfg).some(c => c.startsWith("__Host-vfs_session=") && !c.includes("Max-Age=0")));
fsDown = true;
const down = await login("U" + "d".repeat(32), "x");
check("Firestore down at login -> 502 page, no session cookie", down.status === 502 && !cookiesOf(down).some(c => c.startsWith("__Host-vfs_session=")));
check("Firestore down at /api/me -> 502", (await me(cookieRe)).status === 502);
fsDown = false;
const badState = await req("GET", "/api/auth/line/callback?code=c&state=wrong", { Cookie: "" });
check("callback without state cookie rejected (400)", badState.status === 400);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
