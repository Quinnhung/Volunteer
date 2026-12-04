import worker from "../quinnhung/volunteer/worker/index";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "volunteer-flow-sync", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "vfs-worker@volunteer-flow-sync.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64) };

// ---------- Firestore mock with updateTime preconditions ----------
const store = new Map<string, { fields: any; ut: string }>();
let tick = 0; const nextUT = () => "2026-12-03T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/volunteer-flow-sync/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  await sleep(Math.random() * 5);
  if (url === "https://oauth2.googleapis.com/token") return res(200, { access_token: "fs-tok", expires_in: 3599 });
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") return res(200, body.documents.map((n: string) => { const d = store.get(n.slice(PREFIX.length)); return d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n }; }));
  if (url === BASE + ":commit") {
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length); const cd = w.currentDocument;
      if (cd && Object.keys(cd).length === 0) return err(400, "INVALID_ARGUMENT");
      if (cd?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (cd?.exists === true && !store.has(p)) return err(404, "NOT_FOUND");
      if (cd?.updateTime !== undefined && store.get(p)?.ut !== cd.updateTime) return err(400, "FAILED_PRECONDITION"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, ut: nextUT() }); }
    return res(200, {});
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]); const segs = rest.split("/");
    if (segs.length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); }
    const docs = [...store.entries()].filter(([p]) => p.startsWith(rest + "/") && p.split("/").length === segs.length + 1).map(([p, d]) => ({ name: PREFIX + p, fields: d.fields, updateTime: d.ut }));
    return res(200, docs.length ? { documents: docs } : {}); }
  return err(500, "UNMOCKED " + url);
};

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const leaksToUser: string[] = [];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env);
async function login(sub: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const me = async (ck: string) => (await (await call("GET", "/api/me", { Cookie: ck })).json()) as any;
const SUPER = "U" + "a".repeat(32), ADMIN = "U" + "b".repeat(32), V1 = "U" + "c".repeat(32), V2 = "U" + "d".repeat(32), OFF = "U" + "e".repeat(32);
const ckS = await login(SUPER, "超管"), ckA = await login(ADMIN, "管理員"), ck1 = await login(V1, "小明LINE"), ck2 = await login(V2, "阿華"), ckO = await login(OFF, "停用管理員");
const setAdmin = (sub: string, role: string, status = "active") => store.set("admins/" + sub, { fields: { role: { stringValue: role }, status: { stringValue: status } }, ut: nextUT() });
setAdmin(SUPER, "super_admin"); setAdmin(ADMIN, "admin"); setAdmin(OFF, "admin", "disabled");
const cs = async (ck: string) => (await me(ck)).csrfToken as string;
const csS = await cs(ckS), csA = await cs(ckA), cs1 = await cs(ck1), cs2 = await cs(ck2), csO = await cs(ckO);
const H = (ck: string, c: string | null, origin = ORIGIN) => ({ Cookie: ck, Origin: origin, "Content-Type": "application/json", ...(c ? { "X-CSRF-Token": c } : {}) });
const apply = (ck: string, c: string | null, body: unknown, origin = ORIGIN) => call("POST", "/api/applications", H(ck, c, origin), JSON.stringify(body));
const mine = async (ck: string) => { const r = await call("GET", "/api/applications/me", { Cookie: ck }); const t = await r.text(); leaksToUser.push(t); return JSON.parse(t); };
const list = async (ck: string, status?: string) => call("GET", "/api/admin/applications" + (status ? "?status=" + status : ""), { Cookie: ck });
const review = (ck: string, c: string | null, id: string, d: "approve" | "reject", body: unknown = {}) => call("POST", `/api/admin/applications/${id}/${d}`, H(ck, c), JSON.stringify(body));
const errOf = async (r: Response) => (await r.json() as any).error;
const app = (sub: string) => store.get("volunteerApplications/" + sub)?.fields;
const audits = (action: string) => [...store.entries()].filter(([k, d]) => k.startsWith("auditLogs/") && d.fields.action?.stringValue === action).length;

// ---------- admin accounts (R09) ----------
const list2 = (ck: string) => call("GET", "/api/admin/accounts", { Cookie: ck });
const change = (ck: string, c: string | null, id: string, act: "grant-admin" | "revoke-admin", origin = ORIGIN) => call("POST", `/api/admin/accounts/${id}/${act}`, H(ck, c, origin), "{}");
const adm = (sub: string) => store.get("admins/" + sub)?.fields;
// make V1 an approved volunteer with a real name
store.set("volunteers/" + V1, { fields: { status: { stringValue: "active" }, realName: { stringValue: "王小明" } }, ut: nextUT() });

check("accounts list: no login -> 401", (await call("GET", "/api/admin/accounts")).status === 401);
check("accounts list: general admin -> 403", (await list2(ckA)).status === 403);
check("accounts list: volunteer -> 403", (await list2(ck1)).status === 403);
let rl = await list2(ckS); let lb = await rl.json() as any;
const byId = (id: string) => lb.items.find((i: any) => i.id === id);
check("super admin lists all logged-in users", rl.status === 200 && lb.items.length === 5, lb);
check("list marks self, roles, volunteer real name", byId(SUPER)?.isSelf === true && byId(SUPER)?.adminRole === "super_admin" && byId(ADMIN)?.adminRole === "admin" && byId(ADMIN)?.adminStatus === "active" && byId(OFF)?.adminStatus === "disabled" && byId(V1)?.realName === "王小明" && byId(V1)?.volunteerStatus === "active" && byId(V2)?.realName === null, lb.items);
check("list sorted by last login (newest first)", lb.items[0].id === OFF && lb.items[4].id === SUPER, lb.items.map((i: any) => i.id));
check("list has no tokens/consent/review fields", !JSON.stringify(lb).includes("csrf") && !JSON.stringify(lb).includes("reviewedBy"));

check("grant without CSRF -> 403", (await change(ckS, null, V1, "grant-admin")).status === 403);
check("grant foreign origin -> 403", (await change(ckS, csS, V1, "grant-admin", "https://evil.test")).status === 403);
check("general admin cannot grant -> 403", (await change(ckA, csA, V1, "grant-admin")).status === 403);
check("disabled admin cannot grant -> 403", (await change(ckO, csO, V1, "grant-admin")).status === 403);
check("cannot change self", await errOf(await change(ckS, csS, SUPER, "revoke-admin")) === "CANNOT_CHANGE_SELF");
store.set("admins/Uother", { fields: { role: { stringValue: "super_admin" }, status: { stringValue: "active" } }, ut: nextUT() });
store.set("users/Uother", { fields: { displayName: { stringValue: "另一位超管" } }, ut: nextUT() });
check("cannot change another super admin", await errOf(await change(ckS, csS, "Uother", "revoke-admin")) === "CANNOT_CHANGE_SUPER_ADMIN" && await errOf(await change(ckS, csS, "Uother", "grant-admin")) === "CANNOT_CHANGE_SUPER_ADMIN");
check("unknown user -> 404", (await change(ckS, csS, "Unobody", "grant-admin")).status === 404);
check("bad id -> 404", (await change(ckS, csS, "bad.id", "grant-admin")).status === 404);
check("wrong method -> 405", (await call("GET", `/api/admin/accounts/${V1}/grant-admin`, { Cookie: ckS })).status === 405 && (await call("POST", "/api/admin/accounts", H(ckS, csS), "{}")).status === 405);
check("revoke non-admin -> NOT_ADMIN", await errOf(await change(ckS, csS, V1, "revoke-admin")) === "NOT_ADMIN");

let g = await change(ckS, csS, V1, "grant-admin");
check("grant volunteer -> 200 active admin", g.status === 200 && adm(V1)?.role?.stringValue === "admin" && adm(V1)?.status?.stringValue === "active" && adm(V1)?.grantedBy?.stringValue === SUPER);
check("audit admin_grant", audits("admin_grant") === 1);
check("granted user: /api/me admin", (await me(ck1)).roles.admin === "admin");
check("granted user can list applications", (await call("GET", "/api/admin/applications", { Cookie: ck1 })).status === 200);
check("granted user still cannot manage admins or Drive", (await list2(ck1)).status === 403 && (await call("GET", "/api/admin/drive/status", { Cookie: ck1 })).status === 403);
check("grant again -> ALREADY_ADMIN", await errOf(await change(ckS, csS, V1, "grant-admin")) === "ALREADY_ADMIN");

let rv = await change(ckS, csS, V1, "revoke-admin");
check("revoke -> disabled, revokedBy", rv.status === 200 && adm(V1)?.status?.stringValue === "disabled" && adm(V1)?.revokedBy?.stringValue === SUPER && adm(V1)?.role?.stringValue === "admin");
check("audit admin_revoke", audits("admin_revoke") === 1);
check("revoked user: /api/me admin null, applications 403 immediately", (await me(ck1)).roles.admin === null && (await call("GET", "/api/admin/applications", { Cookie: ck1 })).status === 403);
check("revoke again -> NOT_ADMIN", await errOf(await change(ckS, csS, V1, "revoke-admin")) === "NOT_ADMIN");
check("re-grant disabled admin -> active again", (await change(ckS, csS, V1, "grant-admin")).status === 200 && adm(V1)?.status?.stringValue === "active");
check("re-enable previously disabled admin OFF", (await change(ckS, csS, OFF, "grant-admin")).status === 200 && (await list2(ckO)).status === 403 && (await call("GET", "/api/admin/applications", { Cookie: ckO })).status === 200);

const [c1, c2] = await Promise.all([change(ckS, csS, V2, "grant-admin"), change(ckS, csS, V2, "grant-admin")]);
const st2 = [c1.status, c2.status].sort();
check("concurrent grant -> one 200, one 409", st2[0] === 200 && st2[1] === 409, st2);
check("grant audits counted once per successful grant (4)", audits("admin_grant") === 4, audits("admin_grant"));
const [d1, d2] = await Promise.all([change(ckS, csS, V2, "revoke-admin"), change(ckS, csS, V2, "revoke-admin")]);
check("concurrent revoke -> one 200, one 409", [d1.status, d2.status].sort().join() === "200,409");

// ---------- admin titles (R12) ----------
const post = (ck: string, c: string | null, id: string, act: string, body: string) => call("POST", `/api/admin/accounts/${id}/${act}`, H(ck, c), body);
check("grant with title stores title", (await post(ckS, csS, V2, "grant-admin", JSON.stringify({ title: "  活動組長 " }))).status === 200 && adm(V2)?.title?.stringValue === "活動組長");
check("/api/me shows adminTitle for titled admin", (await me(ck2)).adminTitle === "活動組長" && (await me(ck2)).roles.admin === "admin");
check("/api/me adminTitle null for untitled admin and super admin", (await me(ckA)).adminTitle === null && (await me(ckS)).adminTitle === null);
lb = await (await list2(ckS)).json() as any;
check("accounts list shows adminTitle", byId(V2)?.adminTitle === "活動組長" && byId(ADMIN)?.adminTitle === null && byId(SUPER)?.adminTitle === null, lb.items);
check("change title -> saved, audit admin_title", (await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "幹部" }))).status === 200 && adm(V2)?.title?.stringValue === "幹部" && audits("admin_title") === 1);
check("clear title with empty string -> header falls back", (await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "" }))).status === 200 && (await me(ck2)).adminTitle === null);
check("title over 20 chars -> INVALID_ADMIN_TITLE", await errOf(await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "長".repeat(21) }))) === "INVALID_ADMIN_TITLE");
check("title exactly 20 chars ok", (await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "長".repeat(20) }))).status === 200);
check("title with control char / non-string -> INVALID_ADMIN_TITLE", await errOf(await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "a\nb" }))) === "INVALID_ADMIN_TITLE" &&
  await errOf(await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: 5 }))) === "INVALID_ADMIN_TITLE");
check("invalid JSON -> INVALID_JSON", await errOf(await post(ckS, csS, V2, "admin-title", "{oops")) === "INVALID_JSON");
check("admin cannot change own title (not super admin) -> 403", (await post(ck2, cs2, V2, "admin-title", JSON.stringify({ title: "老大" }))).status === 403);
check("general admin cannot set others' title -> 403", (await post(ckA, csA, V2, "admin-title", JSON.stringify({ title: "x" }))).status === 403);
check("title on super admin -> CANNOT_CHANGE_SUPER_ADMIN; on self -> CANNOT_CHANGE_SELF", await errOf(await post(ckS, csS, "Uother", "admin-title", "{}")) === "CANNOT_CHANGE_SUPER_ADMIN" &&
  await errOf(await post(ckS, csS, SUPER, "admin-title", "{}")) === "CANNOT_CHANGE_SELF");
check("title without CSRF -> 403", (await post(ckS, null, V2, "admin-title", JSON.stringify({ title: "x" }))).status === 403);
check("revoke keeps permissions off; title on disabled admin -> NOT_ADMIN", (await change(ckS, csS, V2, "revoke-admin")).status === 200 &&
  (await me(ck2)).roles.admin === null && (await me(ck2)).adminTitle === null && await errOf(await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "x" }))) === "NOT_ADMIN");
check("re-grant without title clears old title", (await post(ckS, csS, V2, "grant-admin", "")).status === 200 && adm(V2)?.title?.stringValue === "" && (await me(ck2)).adminTitle === null);
check("titled admin has same permissions as admin (applications 200, accounts 403)", (await post(ckS, csS, V2, "admin-title", JSON.stringify({ title: "組長" }))).status === 200 &&
  (await call("GET", "/api/admin/applications", { Cookie: ck2 })).status === 200 && (await list2(ck2)).status === 403);
check("title on unknown user -> 404", (await post(ckS, csS, "Unobody", "admin-title", "{}")).status === 404);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
