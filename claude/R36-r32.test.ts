// R32 (2026-12-08): member gate and one-time invitation links (D-073).
// Gate open by default; closing it lets only members (active admins, volunteers, pending applicants) and invited people
// log in, nothing is stored about anyone else. Invitations: random token shown once, only its SHA-256 stored, checking
// never uses it, 24/48/72 hours, once, withdrawable; volunteer → bound at login, approved when the form is sent;
// admin (super admin only) → admin at login. Concurrent logins with one invitation: exactly one wins.
import "./quiet-logs";
import { requestLogs } from "./quiet-logs";
import worker from "../worker/index";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64) };

// ---------- Firestore mock: versions, updateTime preconditions, runQuery ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-08T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** LINE claims per authorization code, so several logins can run at the same time */
const claimsByCode = new Map<string, any>();
let lastIdToken = "";
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  await sleep(Math.random() * 6);
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") { const code = new URLSearchParams(String(init.body)).get("code")!; return res(200, { id_token: "id:" + code }); }
  if (url === "https://api.line.me/oauth2/v2.1/verify") { const id = new URLSearchParams(String(init.body)).get("id_token")!; lastIdToken = id; return res(200, claimsByCode.get(id.slice(3))); }
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") {
    return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; }));
  }
  if (url === BASE + ":commit") {
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length); const cd = w.currentDocument;
      if (cd?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (cd?.exists === true && !store.has(p)) return err(404, "NOT_FOUND");
      if (cd?.updateTime !== undefined && store.get(p)?.ut !== cd.updateTime) return err(400, "FAILED_PRECONDITION"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1, ut: nextUT() }); }
    return res(200, {});
  }
  if (url === BASE + ":runQuery") {
    const q = body.structuredQuery; const coll = q.from[0].collectionId;
    const docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).slice(0, q.limit ?? 1e9);
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env);
let codeSeq = 0;
/** Full LINE login; returns where it ended up and the session cookie (if any). */
async function login(s: string, name: string, invite?: string) {
  const start = await call("GET", "/api/auth/line/start" + (invite !== undefined ? "?invite=" + encodeURIComponent(invite) : ""));
  const loc = new URL(start.headers.get("Location")!);
  const code = "c" + (++codeSeq);
  claimsByCode.set(code, { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name });
  const stateCookie = cookiesOf(start)[0].split(";")[0];
  const cb = await call("GET", `/api/auth/line/callback?code=${code}&state=${loc.searchParams.get("state")}`, { Cookie: stateCookie });
  const session = cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="));
  return { status: cb.status, location: cb.headers.get("Location") ?? "", ck: session ? session.split(";")[0] : "", cookies: cookiesOf(cb), stateCookie };
}
const F = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k,
  v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? { integerValue: String(v) } : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v }]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: F(o), v: 1, ut: nextUT() });
const val = (p: string, k: string) => { const f = store.get(p)?.fields?.[k]; return f?.stringValue ?? f?.timestampValue ?? f?.booleanValue ?? (f?.integerValue !== undefined ? Number(f.integerValue) : undefined); };
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

const SUPER = "U" + "5".repeat(32), ADM = "U" + "a".repeat(32), VOL = "U" + "b".repeat(32), PEND = "U" + "c".repeat(32),
  REJ = "U" + "d".repeat(32), OUT = "U" + "e".repeat(32), NEWV = "U" + "f".repeat(32), NEWX = "U" + "0".repeat(32),
  NEWA = "U" + "1".repeat(32), LATE = "U" + "2".repeat(32), R1 = "U" + "3".repeat(32), R2 = "U" + "4".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
async function signIn(s: string, name: string, invite?: string) {
  const r = await login(s, name, invite);
  if (r.ck) acct[s] = { ck: r.ck, cs: ((await (await call("GET", "/api/me", { Cookie: r.ck })).json()) as any).csrfToken };
  return r;
}
const H = (s: string, origin = ORIGIN) => ({ Cookie: acct[s].ck, Origin: origin, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}, origin = ORIGIN) => call("POST", path, H(s, origin), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const audits = (action: string) => [...store.values()].filter(d => d.fields.action?.stringValue === action);
const site = async () => (await J(call("GET", "/api/public/site?fresh=1"))).body.settings;
const check0 = (token: string) => J(call("POST", "/api/invites/check", { Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ token })));
const apply = (s: string) => J(post(s, "/api/applications", { realName: "新朋友 " + s.slice(-3), consent: true }));

// ================================================================ gate open (default): everyone may log in
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [VOL, "小華"], [PEND, "申請中"], [REJ, "未通過"], [OUT, "路人"]] as const) await signIn(s, n);
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active", title: "" });
set("volunteers/" + VOL, { status: "active", realName: "王小華", displayName: "小華" });
set("volunteerApplications/" + PEND, { status: "pending", realName: "陳申請", appliedAt: new Date() });
set("volunteerApplications/" + REJ, { status: "rejected", realName: "林未過", reviewedAt: new Date() });
check("gate open by default: everyone got a session, plain redirect to /", Object.keys(acct).length === 6 && store.has("users/" + OUT));
check("public site settings: memberGate open", (await site()).memberGate === "open");

// ================================================================ the gate switch (super admin only)
check("admin cannot switch the gate", (await J(post(ADM, "/api/admin/site-settings/member-gate", { closed: true }))).status === 403);
check("gate switch needs CSRF", (await call("POST", "/api/admin/site-settings/member-gate", { Cookie: acct[SUPER].ck, Origin: ORIGIN }, JSON.stringify({ closed: true }))).status === 403);
check("gate switch: closed must be true/false", (await J(post(SUPER, "/api/admin/site-settings/member-gate", { closed: "yes" }))).status === 400);
check("gate switch: GET -> 405", (await call("GET", "/api/admin/site-settings/member-gate", { Cookie: acct[SUPER].ck })).status === 405);
let g = await J(post(SUPER, "/api/admin/site-settings/member-gate", { closed: true }));
check("super admin closes the gate", g.status === 200 && g.body.changed === true && g.body.settings.memberGate === "closed" && val("system/siteSettings", "memberGate") === "closed" &&
  val("system/siteSettings", "memberGateUpdatedBy") === SUPER && audits("member_gate_close").length === 1, g.body);
check("closing again changes nothing (no second audit)", (await J(post(SUPER, "/api/admin/site-settings/member-gate", { closed: true }))).body.changed === false && audits("member_gate_close").length === 1);
check("public site settings: memberGate closed, nothing else added", (await site()).memberGate === "closed" && !JSON.stringify(await site()).includes(SUPER));
// saving the site settings form keeps the gate as it is
const saved = await J(post(SUPER, "/api/admin/site-settings", { values: { siteName: "新店志工隊" }, theme: "forest" }));
check("saving 網站設定 keeps the gate closed", saved.status === 200 && saved.body.settings.memberGate === "closed" && (await site()).memberGate === "closed" && val("system/siteSettings", "memberGate") === "closed");

// ================================================================ gate closed: who may log in
const usersBefore = [...store.keys()].filter(k => k.startsWith("users/")).length;
let r = await login(NEWX, "陌生人");
check("closed: a new person is sent back to /?login=closed, no session, state cookie cleared", r.status === 302 && r.location === "/?login=closed" && r.ck === "" &&
  r.cookies.some(c => c.startsWith("__Host-vfs_line_oauth=;")), r);
check("closed: nothing stored about them (no users doc, no session doc)", !store.has("users/" + NEWX) && [...store.keys()].filter(k => k.startsWith("users/")).length === usersBefore &&
  ![...store.values()].some(d => d.fields.userSub?.stringValue === NEWX));
check("closed: an account that logged in before but never applied is refused", (await login(OUT, "路人")).location === "/?login=closed");
check("closed: a rejected applicant is refused", (await login(REJ, "未通過")).location === "/?login=closed");
for (const [s, label] of [[SUPER, "super admin"], [ADM, "admin"], [VOL, "volunteer"], [PEND, "pending applicant"]] as const) {
  const x = await login(s, "x");
  check("closed: " + label + " still logs in", x.status === 302 && x.location === "/" && x.ck !== "", x);
}
set("admins/" + LATE, { role: "admin", status: "disabled" });
check("closed: a disabled admin with no other role is refused", (await login(LATE, "停用")).location === "/?login=closed");
store.delete("admins/" + LATE);
// an old session from before the gate closed cannot apply
let me = await J(get(OUT, "/api/applications/me"));
check("applications/me tells the page the gate is closed and there is no invitation", me.status === 200 && me.body.gateClosed === true && me.body.invited === false, me.body);
check("closed: applying without an invitation -> 403 MEMBER_GATE_CLOSED", (await apply(OUT)).body.error === "MEMBER_GATE_CLOSED" && !store.has("volunteerApplications/" + OUT));
check("closed: a rejected applicant's old session cannot apply again either", (await apply(REJ)).body.error === "MEMBER_GATE_CLOSED");

// ================================================================ creating invitations
check("a volunteer cannot create invitations", (await J(post(VOL, "/api/admin/invites", { role: "volunteer" }))).status === 403);
check("an admin cannot invite an admin", (await J(post(ADM, "/api/admin/invites", { role: "admin" }))).body.error === "INVITE_ADMIN_SUPER_ONLY");
check("hours must be 24, 48 or 72", (await J(post(ADM, "/api/admin/invites", { role: "volunteer", hours: 12 }))).body.error === "INVALID_INVITE");
check("note: at most 30 characters, no < >", (await J(post(ADM, "/api/admin/invites", { role: "volunteer", note: "長".repeat(31) }))).status === 400 &&
  (await J(post(ADM, "/api/admin/invites", { role: "volunteer", note: "<b>x" }))).status === 400);
check("role must be admin or volunteer", (await J(post(ADM, "/api/admin/invites", { role: "super_admin" }))).status === 400);
check("creating needs CSRF and the right Origin", (await call("POST", "/api/admin/invites", { Cookie: acct[ADM].ck, Origin: ORIGIN }, "{}")).status === 403 &&
  (await J(post(ADM, "/api/admin/invites", { role: "volunteer" }, "https://evil.test"))).status === 403);
const t0 = Date.now();
const iv = await J(post(ADM, "/api/admin/invites", { role: "volunteer", hours: 48, note: "  王小明  " }));
const TOKEN_V = iv.body.token as string;
check("admin creates a volunteer invitation: 201, token shown once (R36: 32 characters + signature)", iv.status === 201 && /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22}$/.test(TOKEN_V) && iv.body.note === "王小明", iv.body);
check("stored under the SHA-256 of the token; the token itself is nowhere in the database", iv.body.id === sha(TOKEN_V) && store.has("invites/" + sha(TOKEN_V)) &&
  !JSON.stringify([...store.entries()]).includes(TOKEN_V));
check("valid for 48 hours, status active, made by the admin", Math.abs(Date.parse(val("invites/" + sha(TOKEN_V), "expiresAt")) - (t0 + 48 * 3600e3)) < 60e3 &&
  val("invites/" + sha(TOKEN_V), "status") === "active" && val("invites/" + sha(TOKEN_V), "createdBy") === ADM);
check("audit invite_create with the role and the note", audits("invite_create").length === 1 && audits("invite_create")[0].fields.targetName.stringValue === "志工：王小明");
const TOKEN_V2 = (await J(post(ADM, "/api/admin/invites", { role: "volunteer" }))).body.token as string;
check("default validity is 72 hours", Math.abs(Date.parse(val("invites/" + sha(TOKEN_V2), "expiresAt")) - (Date.now() + 72 * 3600e3)) < 60e3);

// ================================================================ checking a link never uses it
const c1 = await check0(TOKEN_V);
check("check: valid, role volunteer, expiry; no note, no maker", c1.status === 200 && c1.body.status === "valid" && c1.body.role === "volunteer" && !!c1.body.expiresAt &&
  !JSON.stringify(c1.body).includes("王小明") && !JSON.stringify(c1.body).includes(ADM), c1.body);
check("check: unknown or malformed token -> invalid", (await check0("A".repeat(43))).body.status === "invalid" && (await check0("short")).body.status === "invalid");
check("check: does not change the invitation", val("invites/" + sha(TOKEN_V), "status") === "active");
check("check: other Origin -> 403, GET -> 405", (await call("POST", "/api/invites/check", { Origin: "https://evil.test" }, "{}")).status === 403 &&
  (await call("GET", "/api/invites/check")).status === 405);

// ================================================================ a volunteer invitation while the gate is closed
r = await signIn(NEWV, "新志工", TOKEN_V);
check("invited person logs in although the gate is closed: /?joined=volunteer with a session", r.location === "/?joined=volunteer" && r.ck !== "", r);
check("invitation bound to them (users doc points at it), not used yet", val("invites/" + sha(TOKEN_V), "status") === "bound" && val("invites/" + sha(TOKEN_V), "boundSub") === NEWV &&
  val("users/" + NEWV, "inviteHash") === sha(TOKEN_V));
check("check after binding: bound (no expiry shown)", (await check0(TOKEN_V)).body.status === "bound" && (await check0(TOKEN_V)).body.expiresAt === null);
me = await J(get(NEWV, "/api/applications/me"));
check("applications/me: invited, so the form can be sent", me.body.invited === true && me.body.gateClosed === true && me.body.status === "none", me.body);
check("someone else with the same (bound) link is refused while closed", (await login(NEWX, "陌生人", TOKEN_V)).location === "/?login=closed" && val("invites/" + sha(TOKEN_V), "boundSub") === NEWV);
r = await login(NEWV, "新志工", TOKEN_V);
check("the same person may come back with the link before applying", r.location === "/?joined=volunteer" && r.ck !== "");
let ap = await apply(NEWV);
check("sending the form approves at once: 201 approved", ap.status === 201 && ap.body.status === "approved", ap.body);
check("volunteer record active, approved by the admin who invited, marked viaInvite", val("volunteers/" + NEWV, "status") === "active" && val("volunteers/" + NEWV, "approvedBy") === ADM &&
  val("volunteers/" + NEWV, "viaInvite") === true && val("volunteerApplications/" + NEWV, "status") === "approved" && val("volunteerApplications/" + NEWV, "reviewedBy") === ADM);
check("invitation used up; audits application_submit and invite_use", val("invites/" + sha(TOKEN_V), "status") === "used" && val("invites/" + sha(TOKEN_V), "usedBy") === NEWV &&
  audits("invite_use").some(a => a.fields.actorSub.stringValue === NEWV && a.fields.targetName.stringValue === "志工") && audits("application_submit").some(a => a.fields.actorSub.stringValue === NEWV));
check("/api/me now shows an active volunteer", (await J(get(NEWV, "/api/me"))).body.roles.volunteer === "active");
check("as a volunteer they still log in while closed (no link needed)", (await login(NEWV, "新志工")).location === "/");
check("the used link: check says used; logging in with it while closed is refused", (await check0(TOKEN_V)).body.status === "used" && (await login(NEWX, "陌生人", TOKEN_V)).location === "/?login=closed");

// ================================================================ admin invitation (super admin only)
const ia = await J(post(SUPER, "/api/admin/invites", { role: "admin", hours: 24, title: "活動組長", note: "阿明" }));
const TOKEN_A = ia.body.token as string;
check("super admin creates an admin invitation with a title", ia.status === 201 && ia.body.role === "admin" && ia.body.title === "活動組長", ia.body);
check("check: role admin", (await check0(TOKEN_A)).body.role === "admin");
r = await signIn(NEWA, "阿明", TOKEN_A);
check("logging in with it: /?joined=admin, admin at once with the title", r.location === "/?joined=admin" && val("admins/" + NEWA, "role") === "admin" &&
  val("admins/" + NEWA, "status") === "active" && val("admins/" + NEWA, "title") === "活動組長" && val("admins/" + NEWA, "grantedBy") === SUPER && val("admins/" + NEWA, "viaInvite") === true, r);
check("/api/me shows the admin role and title", (await J(get(NEWA, "/api/me"))).body.roles.admin === "admin" && (await J(get(NEWA, "/api/me"))).body.adminTitle === "活動組長");
check("admin invitation used, audit invite_use names the role", val("invites/" + sha(TOKEN_A), "status") === "used" && audits("invite_use").some(a => a.fields.targetName.stringValue === "管理員（活動組長）"));
// a disabled admin invited again is re-enabled
set("admins/" + LATE, { role: "admin", status: "disabled", title: "舊職稱" });
const TOKEN_A2 = (await J(post(SUPER, "/api/admin/invites", { role: "admin" }))).body.token as string;
r = await login(LATE, "回來的人", TOKEN_A2);
check("a disabled admin invited again is active again (title from the invitation)", r.location === "/?joined=admin" && val("admins/" + LATE, "status") === "active" && val("admins/" + LATE, "title") === "");

// ================================================================ members using a link do not use it up
const TOKEN_V3 = (await J(post(ADM, "/api/admin/invites", { role: "volunteer" }))).body.token as string;
check("a volunteer opening a volunteer link: /?joined=already, link stays unused", (await login(VOL, "小華", TOKEN_V3)).location === "/?joined=already" && val("invites/" + sha(TOKEN_V3), "status") === "active");
check("a pending applicant: already, link unused", (await login(PEND, "申請中", TOKEN_V3)).location === "/?joined=already" && val("invites/" + sha(TOKEN_V3), "status") === "active");
const TOKEN_A3 = (await J(post(SUPER, "/api/admin/invites", { role: "admin" }))).body.token as string;
check("an admin opening an admin link: already, link unused", (await login(ADM, "阿美", TOKEN_A3)).location === "/?joined=already" && val("invites/" + sha(TOKEN_A3), "status") === "active");
check("an admin (not volunteer) may take a volunteer link", (await login(ADM, "阿美", TOKEN_V3)).location === "/?joined=volunteer" && val("invites/" + sha(TOKEN_V3), "boundSub") === ADM);

// ================================================================ expired links
const TOKEN_E = (await J(post(ADM, "/api/admin/invites", { role: "volunteer", hours: 24 }))).body.token as string;
const ePath = "invites/" + sha(TOKEN_E);
store.get(ePath)!.fields.expiresAt = { timestampValue: new Date(Date.now() - 1000).toISOString() };
check("expired: check says expired", (await check0(TOKEN_E)).body.status === "expired");
check("expired link while closed: refused", (await login(NEWX, "陌生人", TOKEN_E)).location === "/?login=closed");
check("a malformed link is ignored (plain login, refused while closed)", (await login(NEWX, "陌生人", "../../x")).location === "/?login=closed");

// ================================================================ withdrawing
const TOKEN_R = (await J(post(ADM, "/api/admin/invites", { role: "volunteer", note: "撤銷用" }))).body.token as string;
const rid = sha(TOKEN_R);
check("revoke: needs CSRF", (await call("POST", "/api/admin/invites/" + rid + "/revoke", { Cookie: acct[ADM].ck, Origin: ORIGIN })).status === 403);
check("revoke: a volunteer cannot", (await J(post(VOL, "/api/admin/invites/" + rid + "/revoke"))).status === 403);
let rv = await J(post(ADM, "/api/admin/invites/" + rid + "/revoke"));
check("admin withdraws an unused link", rv.status === 200 && val("invites/" + rid, "status") === "revoked" && val("invites/" + rid, "revokedBy") === ADM &&
  audits("invite_revoke").some(a => a.fields.targetName.stringValue === "志工：撤銷用"));
check("withdrawn: check says revoked; withdrawing again -> 409 INVITE_NOT_ACTIVE", (await check0(TOKEN_R)).body.status === "revoked" &&
  (await J(post(ADM, "/api/admin/invites/" + rid + "/revoke"))).body.error === "INVITE_NOT_ACTIVE");
check("withdrawn link while closed: refused", (await login(NEWX, "陌生人", TOKEN_R)).location === "/?login=closed");
check("an admin cannot withdraw an admin link", (await J(post(ADM, "/api/admin/invites/" + sha(TOKEN_A3) + "/revoke"))).body.error === "INVITE_ADMIN_SUPER_ONLY");
check("unknown or malformed id -> 404", (await J(post(ADM, "/api/admin/invites/" + "0".repeat(64) + "/revoke"))).status === 404 &&
  (await J(post(ADM, "/api/admin/invites/abc/revoke"))).status === 404 && (await J(post(ADM, "/api/admin/invites/" + rid + "/x"))).status === 404);
// a bound link withdrawn before the form is sent
const TOKEN_B = (await J(post(ADM, "/api/admin/invites", { role: "volunteer" }))).body.token as string;
const RB = "U" + "6".repeat(32);
await signIn(RB, "綁了又撤", TOKEN_B);
check("a bound link can be withdrawn", (await J(post(ADM, "/api/admin/invites/" + sha(TOKEN_B) + "/revoke"))).status === 200);
check("after withdrawal: not invited any more, applying while closed -> 403", (await J(get(RB, "/api/applications/me"))).body.invited === false && (await apply(RB)).body.error === "MEMBER_GATE_CLOSED");

// ================================================================ the list
let list = await J(get(ADM, "/api/admin/invites"));
check("admin list: only volunteer links, gate state, cannot invite admins", list.status === 200 && list.body.items.every((i: any) => i.role === "volunteer") && list.body.gateClosed === true && list.body.canInviteAdmin === false, list.body);
const byId = (id: string) => list.body.items.find((i: any) => i.id === id);
check("states: used (with the person's real name), active, bound, revoked, expired", byId(sha(TOKEN_V))?.state === "used" && byId(sha(TOKEN_V))?.personName === "新朋友 fff" &&
  byId(sha(TOKEN_V2))?.state === "active" && byId(sha(TOKEN_V3))?.state === "bound" && byId(sha(TOKEN_V3))?.personName === "阿美" && byId(rid)?.state === "revoked" && byId(sha(TOKEN_E))?.state === "expired", list.body.items);
check("list shows the maker's name and the note, never a token or a LINE ID", byId(sha(TOKEN_V))?.createdByName === "阿美" && byId(sha(TOKEN_V))?.note === "王小明" &&
  ![TOKEN_V, TOKEN_V2, TOKEN_V3, ADM, NEWV].some(x => JSON.stringify(list.body).includes(x)));
list = await J(get(SUPER, "/api/admin/invites"));
check("super admin list: admin links too, can invite admins", list.body.items.some((i: any) => i.role === "admin" && i.title === "活動組長") && list.body.canInviteAdmin === true);
set("invites/" + "9".repeat(64), { role: "volunteer", status: "used", usedBy: VOL, usedAt: new Date(Date.now() - 40 * 86400e3), createdAt: new Date(Date.now() - 41 * 86400e3), expiresAt: new Date(Date.now() - 38 * 86400e3) });
check("links finished more than 30 days ago are not listed", !(await J(get(SUPER, "/api/admin/invites"))).body.items.some((i: any) => i.id === "9".repeat(64)));
check("volunteers and logged-out people cannot list", (await J(get(VOL, "/api/admin/invites"))).status === 403 && (await call("GET", "/api/admin/invites")).status === 401);

// ================================================================ two people, one link, same moment
const TOKEN_C = (await J(post(ADM, "/api/admin/invites", { role: "volunteer" }))).body.token as string;
const [a, b] = await Promise.all([login(R1, "甲", TOKEN_C), login(R2, "乙", TOKEN_C)]);
const winners = [a, b].filter(x => x.location === "/?joined=volunteer" && x.ck !== "");
const losers = [a, b].filter(x => x.location === "/?login=closed" && x.ck === "");
const winner = winners.length === 1 ? (winners[0] === a ? R1 : R2) : "";
check("same link at the same moment: exactly one gets in, the other is refused (gate closed)", winners.length === 1 && losers.length === 1, [a.location, b.location]);
check("the link is bound to the one who got in", val("invites/" + sha(TOKEN_C), "boundSub") === winner && val("users/" + winner, "inviteHash") === sha(TOKEN_C));

// ================================================================ opening the gate again
check("super admin opens the gate again", (await J(post(SUPER, "/api/admin/site-settings/member-gate", { closed: false }))).body.settings.memberGate === "open" && audits("member_gate_open").length === 1);
r = await login(NEWX, "陌生人");
check("open: a new person logs in again (plain /)", r.location === "/" && r.ck !== "" && store.has("users/" + NEWX));
r = await login(LATE, "x", TOKEN_E);
check("open: an expired link still lets you in, the page is told it was invalid", r.location === "/?joined=invalid" && r.ck !== "");
check("open: applying without an invitation goes to review as before", (await signIn(OUT, "路人")) && (await apply(OUT)).body.status === "pending");

// ================================================================ logs, labels, source
const logs = requestLogs.join("\n");
check("request logs: no token, no LINE ID, no hash", ![TOKEN_V, TOKEN_A, TOKEN_C, sha(TOKEN_V), NEWV, SUPER].some(x => logs.includes(x)) && logs.includes("/api/admin/invites"));
const { ACTION_LABELS } = await import("../worker/backup");
check("the five new audit actions have Chinese names", ["invite_create", "invite_revoke", "invite_use", "member_gate_close", "member_gate_open"].every(k => typeof ACTION_LABELS[k] === "string"));
const app = readFileSync(join(process.cwd(), "src", "App.tsx"), "utf8");
check("home page: reads ?invite=, clears it from the address bar, logs in with it", app.includes("/api/invites/check") && app.includes("replaceState") && app.includes("/api/auth/line/start?invite="));
check("home page: closed gate replaces 「第一次使用」, refused login explained", app.includes("GATE_CLOSED_TEXT") && app.includes('get("login")') && app.includes('get("joined")'));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
