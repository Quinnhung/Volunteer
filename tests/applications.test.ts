import "./quiet-logs";
import worker from "../worker/index";
import { CONSENT_VERSION } from "../worker/applications";
import { generateKeyPairSync } from "node:crypto";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64) };

// ---------- Firestore mock with updateTime preconditions ----------
const store = new Map<string, { fields: any; ut: string }>();
let tick = 0; const nextUT = () => "2026-12-03T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const PREFIX = "projects/example-project/databases/(default)/documents/";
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

// ---------- submit ----------
check("no login -> 401", (await call("GET", "/api/applications/me")).status === 401);
check("me before applying -> none", (await mine(ck1)).status === "none");
check("missing CSRF -> 403", (await apply(ck1, null, { realName: "王小明", consent: true })).status === 403);
check("foreign origin -> 403", (await apply(ck1, cs1, { realName: "王小明", consent: true }, "https://evil.test")).status === 403);
check("consent false -> CONSENT_REQUIRED", await errOf(await apply(ck1, cs1, { realName: "王小明", consent: false })) === "CONSENT_REQUIRED");
check("consent missing -> CONSENT_REQUIRED", await errOf(await apply(ck1, cs1, { realName: "王小明" })) === "CONSENT_REQUIRED");
check("empty name -> INVALID_REAL_NAME", await errOf(await apply(ck1, cs1, { realName: "   ", consent: true })) === "INVALID_REAL_NAME");
check("31 chars -> INVALID_REAL_NAME", await errOf(await apply(ck1, cs1, { realName: "王".repeat(31), consent: true })) === "INVALID_REAL_NAME");
check("< > -> INVALID_REAL_NAME", await errOf(await apply(ck1, cs1, { realName: "<b>王</b>", consent: true })) === "INVALID_REAL_NAME");
check("non-object body -> 400", (await call("POST", "/api/applications", H(ck1, cs1), "[1]")).status === 400);
let r = await apply(ck1, cs1, { realName: "  王   小明 ", consent: true });
check("valid submit -> 201 pending", r.status === 201 && (await r.json() as any).status === "pending");
let a = app(V1);
check("stored: normalized name, LINE name, consent version, pending, no review fields",
  a?.realName?.stringValue === "王 小明" && a?.displayName?.stringValue === "小明LINE" && a?.consentVersion?.stringValue === CONSENT_VERSION &&
  a?.status?.stringValue === "pending" && !!a?.consentedAt && !a?.reviewedBy && Number(a?.rejectedCount?.integerValue) === 0, a);
check("audit application_submit", audits("application_submit") === 1);
check("30-char name accepted (counted by characters)", (await apply(ck2, cs2, { realName: "華".repeat(30), consent: true })).status === 201);
check("duplicate while pending -> ALREADY_PENDING", await errOf(await apply(ck1, cs1, { realName: "王小明", consent: true })) === "ALREADY_PENDING");
let m = await mine(ck1);
check("me: pending with realName, no sub/reviewer", m.status === "pending" && m.realName === "王 小明" && !("reviewedBy" in m) && !("reviewNote" in m));
check("/api/me shows application pending, not volunteer", (await me(ck1)).roles.application === "pending" && (await me(ck1)).roles.volunteer === null);

// ---------- reviewer access ----------
check("applicant cannot list -> 403", (await list(ck1)).status === 403);
check("disabled admin cannot list -> 403", (await list(ckO)).status === 403);
check("applicant cannot approve -> 403", (await review(ck1, cs1, V1, "approve")).status === 403);
check("disabled admin cannot review -> 403", (await review(ckO, csO, V1, "approve")).status === 403);
check("review without CSRF -> 403", (await review(ckA, null, V1, "approve")).status === 403);
check("bad status filter -> 400", (await list(ckA, "weird")).status === 400);
let items = (await (await list(ckA)).json() as any).items;
check("admin lists pending (2), newest first, no reviewedBy/consent", items.length === 2 && items[0].id === V2 && items[1].id === V1 && !("reviewedBy" in items[0]) && !("consentVersion" in items[0]), items);
check("bad id path -> 404", (await review(ckA, csA, "bad.id", "approve")).status === 404);
check("unknown id -> 404", (await review(ckA, csA, "Uzzz", "approve")).status === 404);
check("note > 200 -> INVALID_NOTE", await errOf(await review(ckA, csA, V1, "reject", { note: "字".repeat(201) })) === "INVALID_NOTE");

// ---------- reject & reapply ----------
r = await review(ckA, csA, V1, "reject", { note: "名冊查無此人" });
check("admin (not super) can reject -> 200", r.status === 200 && (await r.json() as any).status === "rejected");
a = app(V1);
check("rejected: count 1, note, reviewer recorded", a?.status?.stringValue === "rejected" && Number(a?.rejectedCount?.integerValue) === 1 && a?.reviewNote?.stringValue === "名冊查無此人" && a?.reviewedBy?.stringValue === ADMIN);
check("audit application_reject", audits("application_reject") === 1);
check("review non-pending -> NOT_PENDING", await errOf(await review(ckS, csS, V1, "approve")) === "NOT_PENDING");
m = await mine(ck1);
check("applicant sees rejected, count, no reviewer note", m.status === "rejected" && m.rejectedCount === 1 && !("reviewNote" in m));
const rejectedAt = a?.reviewedAt?.timestampValue;
r = await apply(ck1, cs1, { realName: "王曉明", consent: true });
a = app(V1);
check("reapply after reject -> pending, count kept, lastRejectedAt = previous reviewedAt, review fields cleared",
  r.status === 201 && a?.status?.stringValue === "pending" && Number(a?.rejectedCount?.integerValue) === 1 && a?.lastRejectedAt?.timestampValue === rejectedAt && !a?.reviewedBy && !a?.reviewNote && a?.realName?.stringValue === "王曉明", a);
items = (await (await list(ckS)).json() as any).items;
check("admin list shows rejectedCount on reapplied item", items.find((i: any) => i.id === V1)?.rejectedCount === 1);

// ---------- concurrent approve ----------
const [x1, x2] = await Promise.all([review(ckA, csA, V1, "approve"), review(ckS, csS, V1, "approve")]);
const statuses = [x1.status, x2.status].sort();
check("two reviewers approve at once -> exactly one 200, other 409", statuses[0] === 200 && statuses[1] === 409, statuses);
check("one volunteers doc, one approve audit", store.get("volunteers/" + V1)?.fields?.status?.stringValue === "active" && store.get("volunteers/" + V1)?.fields?.realName?.stringValue === "王曉明" && audits("application_approve") === 1);
const meV1 = await me(ck1);
check("/api/me after approval -> volunteer active", meV1.roles.volunteer === "active" && meV1.roles.application === "approved", meV1.roles);
check("approved volunteer cannot apply again -> ALREADY_VOLUNTEER", await errOf(await apply(ck1, cs1, { realName: "王小明", consent: true })) === "ALREADY_VOLUNTEER");
// approve when a volunteers doc already exists (e.g. suspended) -> 409
store.set("volunteers/" + V2, { fields: { status: { stringValue: "suspended" } }, ut: nextUT() });
check("approve when volunteer doc exists -> ALREADY_VOLUNTEER", await errOf(await review(ckS, csS, V2, "approve")) === "ALREADY_VOLUNTEER");
check("application stays pending after failed approve", app(V2)?.status?.stringValue === "pending");

// ---------- filters ----------
const cnt = async (s: string) => ((await (await list(ckS, s)).json()) as any).items.length;
check("filters: approved 1, pending 1, rejected 0, all 2", await cnt("approved") === 1 && await cnt("pending") === 1 && await cnt("rejected") === 0 && await cnt("all") === 2);
check("wrong methods -> 405", (await call("GET", "/api/applications", { Cookie: ck1 })).status === 405 && (await call("GET", `/api/admin/applications/${V2}/approve`, { Cookie: ckS })).status === 405);

// ---------- no LINE sub leaked to applicant ----------
check("applicant responses never contain LINE sub", !leaksToUser.join("").includes("U" + "c".repeat(32)) && !leaksToUser.join("").includes("U" + "b".repeat(32)));
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
