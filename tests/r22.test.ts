// R22 (2026-12-05): 網站設定 — public display settings, super-admin editing, privacy notice versions, consent
// version on applications, LINE promotion header, menu names in messages, palettes (contrast), page wiring.
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearSiteCache } from "../worker/siteSettings";
import {
  DEFAULT_PRIVACY_HTML, DEFAULT_PRIVACY_VERSION, TEXT_FIELDS, TEXT_KEYS, THEMES, cleanField, defaultSettings, fieldOf, lineContact,
  mergeSettings, privacyVersion, telHref,
} from "../src/siteConfig";
import { applySite, siteTitle, tabName, withTabNames } from "../src/siteState";
import { buildPromo } from "../src/promoText";

const root = process.env.VFS_ROOT ?? process.cwd();
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const ORIGIN = "https://vfs.test";
const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, SESSION_HASH_SECRET: "s".repeat(64),
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
  GOOGLE_OAUTH_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "csecret", GOOGLE_OAUTH_CALLBACK_URL: ORIGIN + "/api/admin/drive/callback",
  DRIVE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"), DRIVE_OWNER_EMAIL: "owner@example.org" };

// ---------- Firestore mock: versions, transactions (optimistic), runQuery ----------
type D = { fields: any; v: number; ut: string };
const store = new Map<string, D>();
let tick = 0; const nextUT = () => "2026-12-04T00:00:00." + String(++tick).padStart(6, "0") + "Z";
const txs = new Map<string, Map<string, number>>(); let txSeq = 0;
const PREFIX = "projects/example-project/databases/(default)/documents/";
const BASE = "https://firestore.googleapis.com/v1/" + PREFIX.slice(0, -1);
const res = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const err = (s: number, st: string) => res(s, { error: { status: st, message: st } });
let lineClaims: any = {}; let sub = 0; let abortRate = 0;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const val = (v: any) => v?.stringValue ?? v?.timestampValue ?? (v?.integerValue !== undefined ? Number(v.integerValue) : v?.booleanValue ?? null);
function matches(fields: any, f: any): boolean {
  const left = fields?.[f.field.fieldPath]; if (!left) return false;
  const rv = f.value.timestampValue ?? f.value.stringValue;
  const lv = left.timestampValue ?? left.stringValue;
  if (f.op === "EQUAL") return lv === rv;
  if (f.value.timestampValue) { const a = Date.parse(lv), b = Date.parse(rv); return f.op === "GREATER_THAN_OR_EQUAL" ? a >= b : a < b; }
  return f.op === "GREATER_THAN_OR_EQUAL" ? lv >= rv : lv < rv;
}
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input); sub++;
  await sleep(Math.random() * 6);
  if (url === "https://oauth2.googleapis.com/token") {
    const isRefresh = typeof init.body === "string" ? init.body.includes("refresh_token") : String(init.body).includes("refresh_token");
    if (isRefresh) { driveRefreshes++; return res(200, { access_token: "drive-tok", expires_in: 3599 }); }
    return res(200, { access_token: "fs-tok", expires_in: 3599 });
  }
  if (url === "https://api.line.me/oauth2/v2.1/token") return res(200, { id_token: "idtoken" });
  if (url === "https://api.line.me/oauth2/v2.1/verify") return res(200, lineClaims);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === BASE + ":batchGet") {
    let tx = body.transaction;
    if (body.newTransaction) { tx = "tx" + (++txSeq); txs.set(tx, new Map()); }
    const reads = tx ? txs.get(tx) : null;
    if (tx && !reads) return err(409, "ABORTED");
    return res(200, body.documents.map((n: string, i: number) => {
      const p = n.slice(PREFIX.length); const d = store.get(p);
      reads?.set(p, d ? d.v : -1);
      const item: any = d ? { found: { name: n, fields: d.fields, updateTime: d.ut } } : { missing: n };
      if (i === 0 && body.newTransaction) item.transaction = tx;
      return item;
    }));
  }
  if (url === BASE + ":rollback") { txs.delete(body.transaction); return res(200, {}); }
  if (url === BASE + ":commit") {
    if (body.transaction) {
      const reads = txs.get(body.transaction);
      if (!reads) return err(409, "ABORTED");
      txs.delete(body.transaction);
      for (const [p, v] of reads) if ((store.get(p)?.v ?? -1) !== v) return err(409, "ABORTED");
      if (Math.random() < abortRate) return err(409, "ABORTED");
    }
    for (const w of body.writes) { const p = (w.update?.name ?? w.delete).slice(PREFIX.length); const cd = w.currentDocument;
      if (cd?.exists === false && store.has(p)) return err(409, "ALREADY_EXISTS");
      if (cd?.exists === true && !store.has(p)) return err(404, "NOT_FOUND");
      if (cd?.updateTime !== undefined && store.get(p)?.ut !== cd.updateTime) return err(400, "FAILED_PRECONDITION"); }
    for (const w of body.writes) { if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      const merged: any = w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields;
      if (w.updateMask) for (const k of w.updateMask.fieldPaths) if (!(k in w.update.fields)) delete merged[k];
      store.set(p, { fields: merged, v: (cur?.v ?? 0) + 1, ut: nextUT() }); }
    return res(200, {});
  }
  if (url === BASE + ":runQuery") {
    const q = body.structuredQuery; const coll = q.from[0].collectionId;
    const filters = q.where?.compositeFilter ? q.where.compositeFilter.filters.map((f: any) => f.fieldFilter) : q.where ? [q.where.fieldFilter] : [];
    let docs = [...store.entries()].filter(([p]) => p.startsWith(coll + "/") && p.split("/").length === 2).filter(([, d]) => filters.every((f: any) => matches(d.fields, f)));
    if (q.orderBy) { const k = q.orderBy[0].field.fieldPath; docs.sort((a, b) => String(val(a[1].fields[k])).localeCompare(String(val(b[1].fields[k])))); }
    docs = docs.slice(0, q.limit ?? 1e9);
    return res(200, docs.length ? docs.map(([p, d]) => ({ document: { name: PREFIX + p, fields: d.fields }, readTime: "t" })) : [{ readTime: "t" }]);
  }
  if (url.startsWith(BASE + "/")) { const rest = decodeURIComponent(url.slice(BASE.length + 1).split("?")[0]);
    if (rest.split("/").length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: d.ut }) : err(404, "NOT_FOUND"); } }
  return err(500, "UNMOCKED " + url);
};


let driveRefreshes = 0;

// ---------- helpers ----------
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const cookiesOf = (r: Response) => (r.headers as any).getSetCookie() as string[];
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => { sub = 0; return worker.fetch(new Request(ORIGIN + path, { method, headers, body }), env); };
async function login(s: string, name: string) {
  const start = await call("GET", "/api/auth/line/start"); const loc = new URL(start.headers.get("Location")!);
  lineClaims = { iss: "https://access.line.me", aud: "1234567890", sub: s, exp: Math.floor(Date.now() / 1000) + 600, nonce: loc.searchParams.get("nonce"), name };
  const cb = await call("GET", `/api/auth/line/callback?code=c&state=${loc.searchParams.get("state")}`, { Cookie: cookiesOf(start)[0].split(";")[0] });
  return cookiesOf(cb).find(c => c.startsWith("__Host-vfs_session="))!.split(";")[0];
}
const F = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k,
  v === null ? { nullValue: null } : v instanceof Date ? { timestampValue: v.toISOString() } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: v }]));
const set = (p: string, o: Record<string, any>) => store.set(p, { fields: F(o), v: 1, ut: nextUT() });
const SUPER = "U" + "s".repeat(32), ADM = "U" + "a".repeat(32), V1 = "U" + "1".repeat(32), V2 = "U" + "2".repeat(32), NON = "U" + "n".repeat(32);
const acct: Record<string, { ck: string; cs: string }> = {};
for (const [s, n] of [[SUPER, "Quinn"], [ADM, "阿美"], [V1, "=HYPERLINK(\"x\")"], [V2, "小華"], [NON, "路人"]] as const) acct[s] = { ck: await login(s, n), cs: "" };
set("admins/" + SUPER, { role: "super_admin", status: "active" });
set("admins/" + ADM, { role: "admin", status: "active" });
set("volunteers/" + SUPER, { status: "active", realName: "洪管理", displayName: "Quinn", approvedAt: new Date("2026-12-01T02:00:00Z") });
set("volunteers/" + V1, { status: "active", realName: "=SUM(1,2)", displayName: "x", approvedAt: new Date("2026-12-02T02:00:00Z") });
set("volunteers/" + V2, { status: "active", realName: "王小華", displayName: "小華", approvedAt: new Date("2026-12-03T02:00:00Z") });
for (const s of Object.keys(acct)) acct[s].cs = ((await (await call("GET", "/api/me", { Cookie: acct[s].ck })).json()) as any).csrfToken;
const H = (s: string, origin = ORIGIN) => ({ Cookie: acct[s].ck, Origin: origin, "Content-Type": "application/json", "X-CSRF-Token": acct[s].cs });
const post = (s: string, path: string, body: unknown = {}, origin = ORIGIN) => call("POST", path, H(s, origin), JSON.stringify(body));
const get = (s: string, path: string) => call("GET", path, { Cookie: acct[s].ck });
const J = async (p: Response | Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json() as any }; };
const audits = (action: string) => [...store.values()].filter(d => d.fields.action?.stringValue === action).length;



const today = privacyVersion(0, new Date()).slice(0, 10);
const NEWV = "U" + "9".repeat(32);
acct[NEWV] = { ck: await login(NEWV, "新人"), cs: "" };
acct[NEWV].cs = ((await (await call("GET", "/api/me", { Cookie: acct[NEWV].ck })).json()) as any).csrfToken;
const site = async (fresh = true) => (await J(call("GET", "/api/public/site" + (fresh ? "?fresh=1" : "")))).body;
const settingsDoc = () => store.get("system/siteSettings")?.fields ?? {};
const saveSite = (s: string, values: Record<string, unknown>, theme?: unknown, origin = ORIGIN) => J(post(s, "/api/admin/site-settings", { values, ...(theme !== undefined ? { theme } : {}) }, origin));
const savePrivacy = (s: string, html: unknown) => J(post(s, "/api/admin/site-settings/privacy", { html }));

// ================================================================ public settings
clearSiteCache();
let pub = await J(call("GET", "/api/public/site"));
check("public: no login, 200, defaults", pub.status === 200 && JSON.stringify(pub.body.settings) === JSON.stringify(defaultSettings()), pub.body);
// R32: plus the member gate ("open" / "closed"), which the home page shows
check("public: only display texts, the colour set and the member gate", JSON.stringify(Object.keys(pub.body.settings).sort()) === JSON.stringify([...TEXT_KEYS, "theme", "memberGate"].sort()) && Object.keys(pub.body).length === 1);
check("public: POST -> 405", (await call("POST", "/api/public/site", { Origin: ORIGIN }, "{}")).status === 405);

// ================================================================ admin access
check("admin view: no login -> 401", (await call("GET", "/api/admin/site-settings")).status === 401);
check("admin view: volunteer / admin -> 403", (await get(V2, "/api/admin/site-settings")).status === 403 && (await get(ADM, "/api/admin/site-settings")).status === 403);
let view = await J(get(SUPER, "/api/admin/site-settings"));
check("admin view: super admin, nothing stored yet, built-in notice", view.status === 200 && JSON.stringify(view.body.overrides) === "{}" &&
  view.body.privacy.version === DEFAULT_PRIVACY_VERSION && view.body.privacy.isDefault === true && view.body.history.length === 0, view.body);
check("save: admin (not super) -> 403", (await saveSite(ADM, { siteName: "X" })).status === 403);
check("save: foreign origin / missing CSRF -> 403", (await saveSite(SUPER, { siteName: "X" }, undefined, "https://evil.test")).status === 403 &&
  (await call("POST", "/api/admin/site-settings", { Cookie: acct[SUPER].ck, Origin: ORIGIN, "Content-Type": "application/json" }, JSON.stringify({ values: {} }))).status === 403);
check("nothing written by refused requests", !store.has("system/siteSettings"));

// ================================================================ validation
const bad = async (values: Record<string, unknown>, field: string) => { const r = await saveSite(SUPER, values); return r.status === 400 && r.body.error === "INVALID_SITE_FIELD" && r.body.field === field; };
check("site name: 16 characters max (counted as characters)", await bad({ siteName: "志".repeat(17) }, "siteName") && (await saveSite(SUPER, { siteName: "志".repeat(16) })).status === 200);
check("mark: 1–2 characters, no spaces", await bad({ mark: "志工隊" }, "mark") && await bad({ mark: "A B" }, "mark") && (await saveSite(SUPER, { mark: "志工" })).status === 200);
check("one-line fields refuse line breaks; lead keeps them", await bad({ footer: "a\nb" }, "footer") && (await saveSite(SUPER, { lead: "第一行\r\n第二行" })).status === 200 && settingsDoc().lead?.stringValue === "第一行\n第二行");
check("phone format", await bad({ phone: "call me" }, "phone") && (await saveSite(SUPER, { phone: "02-2345-6789 轉 12" })).status === 200);
check("LINE: @ID or lin.ee / line.me address only", await bad({ lineId: "javascript:alert(1)" }, "lineId") && await bad({ lineId: "https://evil.test/x" }, "lineId") &&
  (await saveSite(SUPER, { lineId: "@abc1234" })).status === 200 && (await saveSite(SUPER, { lineId: "https://lin.ee/AbCd12" })).status === 200);
check("email format", await bad({ email: "a@b" }, "email") && await bad({ email: "<a@b.tw>" }, "email") && (await saveSite(SUPER, { email: "volunteer@example.org" })).status === 200);
check("menu names: 8 characters max", await bad({ tabOpen: "可".repeat(9) }, "tabOpen") && await bad({ groupAdmin: "管".repeat(9) }, "groupAdmin"));
check("control characters refused", await bad({ orgName: "a\u0007b" }, "orgName"));
check("unknown field / bad theme / bad body", await bad({ notAField: "x" }, "notAField") &&
  (await saveSite(SUPER, {}, "neon")).body.error === "INVALID_THEME" && (await J(post(SUPER, "/api/admin/site-settings", { values: "x" }))).body.error === "INVALID_SITE_SETTINGS" &&
  (await J(call("POST", "/api/admin/site-settings", H(SUPER), "not json"))).body.error === "INVALID_JSON");

// ================================================================ save, defaults, hiding, restore
const auditsBefore = audits("site_settings_update");
let saved = await saveSite(SUPER, {
  siteName: "新店志工隊", subtitle: "Xindian Volunteers", orgName: "達和環保新店廠", mark: "新", lead: "一起守護家園。", footer: "",
  f1Title: "登記班次", tabOpen: "找班次", groupAdmin: "幹部", phone: "02-2345-6789", siteNameExtra: undefined,
}, "harbor");
check("save: 200 with the merged settings", saved.status === 200 && saved.body.settings.siteName === "新店志工隊" && saved.body.settings.theme === "harbor" &&
  saved.body.settings.tabMine === "我的班表" && saved.body.settings.footer === "", saved.body);
let d = settingsDoc();
check("save: only differences stored (a value equal to the default is not), hidden footer stored as empty",
  d.siteName?.stringValue === "新店志工隊" && d.footer?.stringValue === "" && d.f1Title === undefined && d.tabMine === undefined && d.theme?.stringValue === "harbor", d);
check("save: earlier fields not sent are removed (all fields are replaced)", d.lead?.stringValue === "一起守護家園。" && d.email === undefined && d.lineId === undefined);
check("save: modifier, time and audit", d.updatedBy?.stringValue === SUPER && !!d.updatedAt?.timestampValue && audits("site_settings_update") === auditsBefore + 1);
pub = await site(false);
check("public: new values right away in the Worker that saved", pub.settings.siteName === "新店志工隊" && pub.settings.groupAdmin === "幹部" && pub.settings.theme === "harbor" && pub.settings.footer === "");
check("public: still nothing but display texts", JSON.stringify(Object.keys(pub.settings).sort()) === JSON.stringify([...TEXT_KEYS, "theme", "memberGate"].sort()) &&
  !JSON.stringify(pub).includes(SUPER) && !("updatedBy" in pub.settings) && !("privacyHtml" in pub.settings));
check("site name empty -> default (it cannot be hidden)", (await saveSite(SUPER, { siteName: "", subtitle: "" })).body.settings.siteName === "志工服務平台" &&
  settingsDoc().siteName === undefined && settingsDoc().subtitle?.stringValue === "");
// another Worker changes the document: this Worker keeps its copy for up to 60 s, ?fresh=1 skips it
store.set("system/siteSettings", { fields: { ...settingsDoc(), siteName: { stringValue: "別的 Worker 改的" } }, v: 99, ut: nextUT() });
check("cache: the 60-second copy is used, fresh=1 reads the document",
  (await site(false)).settings.siteName === "志工服務平台" && (await site(true)).settings.siteName === "別的 Worker 改的");
clearSiteCache();
check("cache: after it expires the new value is served", (await site(false)).settings.siteName === "別的 Worker 改的");
saved = await saveSite(SUPER, {});
d = settingsDoc();
check("restore all defaults: display fields removed, public = defaults", saved.status === 200 &&
  TEXT_KEYS.every(k => d[k] === undefined) && d.theme === undefined && JSON.stringify((await site(false)).settings) === JSON.stringify(defaultSettings()), d);
store.set("system/siteSettings", { fields: { ...settingsDoc(), siteName: { stringValue: "<b>x</b>" + "長".repeat(30) }, theme: { stringValue: "neon" }, mark: { stringValue: "ABC" } }, v: 100, ut: nextUT() });
const odd = (await site(true)).settings;
check("public: invalid stored values fall back to the defaults", odd.siteName === "志工服務平台" && odd.theme === "forest" && odd.mark === "V", odd);
await saveSite(SUPER, {});

// ================================================================ privacy notice
let me = await J(get(NEWV, "/api/applications/me"));
check("application form gets the built-in notice and its version", me.body.status === "none" && me.body.consent?.version === DEFAULT_PRIVACY_VERSION && me.body.consent?.html === DEFAULT_PRIVACY_HTML, me.body);
check("privacy: admin (not super) -> 403", (await savePrivacy(ADM, "<p>x</p>")).status === 403);
check("privacy: empty / too long / not text -> INVALID_PRIVACY_NOTICE", (await savePrivacy(SUPER, "<p><br></p><script>x</script>")).body.error === "INVALID_PRIVACY_NOTICE" &&
  (await savePrivacy(SUPER, "字".repeat(3001))).body.error === "INVALID_PRIVACY_NOTICE" && (await savePrivacy(SUPER, 5)).body.error === "INVALID_PRIVACY_NOTICE");
check("privacy: same text as now -> no new version", (await savePrivacy(SUPER, DEFAULT_PRIVACY_HTML)).body.changed === false && !store.has("privacyNotices/" + DEFAULT_PRIVACY_VERSION));
let pv = await savePrivacy(SUPER, '<p>新的告知<script>alert(1)</script><a href="javascript:x">壞</a></p>');
const v3 = today + "-v3";
d = settingsDoc();
check("privacy: first change -> version v3 (Taiwan date), cleaned HTML stored", pv.status === 200 && pv.body.changed === true && pv.body.version === v3 &&
  d.privacyVersion?.stringValue === v3 && Number(d.privacySeq?.integerValue) === 3 && d.privacyHtml?.stringValue === "<p>新的告知壞</p>", { pv: pv.body, d });
const h2 = store.get("privacyNotices/" + DEFAULT_PRIVACY_VERSION)?.fields, h3 = store.get("privacyNotices/" + v3)?.fields;
check("privacy: full text of the new and the built-in version kept", h3?.html?.stringValue === "<p>新的告知壞</p>" && h3?.createdBy?.stringValue === SUPER &&
  h2?.html?.stringValue === DEFAULT_PRIVACY_HTML && h2?.builtIn?.booleanValue === true);
check("privacy: audit privacy_notice_update", audits("privacy_notice_update") === 1);
check("privacy: display settings untouched by a notice change", JSON.stringify((await site(true)).settings) === JSON.stringify(defaultSettings()));
pv = await savePrivacy(SUPER, "<p>第三版</p>");
const v4 = today + "-v4";
view = await J(get(SUPER, "/api/admin/site-settings"));
check("privacy: next change -> v4; history newest first with names", pv.body.version === v4 && view.body.privacy.version === v4 && view.body.privacy.updatedByName === "Quinn" &&
  JSON.stringify(view.body.history.map((h: any) => h.version)) === JSON.stringify([v4, v3, DEFAULT_PRIVACY_VERSION]) && view.body.history[2].builtIn === true && view.body.history[0].createdByName === "Quinn", view.body);
check("privacy: read one version", (await J(get(SUPER, "/api/admin/site-settings/privacy/" + v3))).body.html === "<p>新的告知壞</p>" &&
  (await get(SUPER, "/api/admin/site-settings/privacy/2020-01-01-v9")).status === 404 && (await get(SUPER, "/api/admin/site-settings/privacy/..%2Fadmins")).status === 404 &&
  (await get(V2, "/api/admin/site-settings/privacy/" + v3)).status === 403);
me = await J(get(NEWV, "/api/applications/me"));
check("application form gets the current notice", me.body.consent?.version === v4 && me.body.consent?.html === "<p>第三版</p>");

// ================================================================ consent version on applications
const apply = (body: unknown) => J(post(NEWV, "/api/applications", body));
let ap = await apply({ realName: "新朋友", consent: true });
check("page opened before the change (no version) -> CONSENT_VERSION_CHANGED, nothing stored", ap.status === 409 && ap.body.error === "CONSENT_VERSION_CHANGED" && ap.body.consentVersion === v4 && !store.has("volunteerApplications/" + NEWV), ap.body);
ap = await apply({ realName: "新朋友", consent: true, consentVersion: v3 });
check("older version -> CONSENT_VERSION_CHANGED", ap.status === 409 && ap.body.error === "CONSENT_VERSION_CHANGED");
check("version must be text", (await apply({ realName: "新朋友", consent: true, consentVersion: 4 })).status === 400);
ap = await apply({ realName: "新朋友", consent: true, consentVersion: v4 });
check("current version -> 201, version recorded on the application", ap.status === 201 && store.get("volunteerApplications/" + NEWV)?.fields.consentVersion?.stringValue === v4, ap.body);

// ================================================================ shared settings helpers (page and Worker)
check("mergeSettings: unknown keys ignored, invalid values -> default, blankable empty kept", (() => {
  const m = mergeSettings({ siteName: 5, footer: "", subtitle: "", theme: "berry", junk: "x", mark: "" });
  // R52: 特色 titles and texts are blankable now (不顯示), so a field that is not is used here
  return m.siteName === "志工服務平台" && m.footer === "" && m.subtitle === "" && m.theme === "berry" && !("junk" in m) && m.mark === "V";
})());
check("every field has a default within its own limit", TEXT_FIELDS.every(f => cleanField(f, f.def) === f.def));
check("telHref / lineContact", telHref("02-2345-6789 轉 12") === "tel:0223456789" && lineContact("@abc1234")?.href === "https://line.me/R/ti/p/%40abc1234" &&
  lineContact("https://lin.ee/AbCd12")?.href === "https://lin.ee/AbCd12" && lineContact("javascript:x") === null);
check("version uses the Taiwan date", privacyVersion(5, new Date("2026-12-05T17:00:00Z")) === "2026-12-06-v5" && privacyVersion(3, new Date("2026-12-05T15:59:00Z")) === "2026-12-05-v3");
applySite(mergeSettings({ tabOpen: "找班次", tabSystem: "設定", siteName: "新店志工隊", orgName: "達和環保" }));
check("menu names in messages follow the settings", tabName("open") === "找班次" && withTabNames("請到「{tab:system}」分頁") === "請到「設定」分頁" && withTabNames("{tab:nope}") === "{tab:nope}");
check("browser title: site name｜unit name (or subtitle)", siteTitle(mergeSettings({ siteName: "A", orgName: "B" })) === "A｜B" && siteTitle(defaultSettings()) === "志工服務平台｜Volunteer Flow Sync" &&
  siteTitle(mergeSettings({ subtitle: "" })) === "志工服務平台");
applySite(defaultSettings());

// ================================================================ LINE promotion header
const shiftAt = (iso: string) => ({ startAt: iso, durationHours: 2, durationMaxHours: null, capacity: 3, registeredCount: 0, status: "open", location: "", note: "", signupClosesAt: null });
const T = { title: "淨灘", description: "", location: "" };
check("promotion header: one month, no 新增", buildPromo([{ task: T, shifts: [shiftAt("2026-12-20T01:00:00Z")] }], "https://x.test/#open", Date.parse("2026-12-05T00:00:00Z")).startsWith("📢【12月份值勤任務】\n"));
check("promotion header: across the new year", buildPromo([{ task: T, shifts: [shiftAt("2026-12-28T01:00:00Z"), shiftAt("2027-01-04T01:00:00Z")] }], "https://x.test/#open", Date.parse("2026-12-05T00:00:00Z")).startsWith("📢【12～1月份值勤任務】\n"));

// ================================================================ page wiring (source checks)
const read = (p: string) => readFileSync(join(root, p), "utf8");
const app = read("src/App.tsx");
check("App: no fixed brand texts or menu names left", !app.includes("V1 · 試營運") && !app.includes("Volunteer Flow Sync") && !app.includes(">志工服務平台<") && !app.includes("TAB_LABEL") &&
  !app.includes("「我的班表」") && !app.includes("「志工名冊」") && app.includes('tabs.push("system", "site")'));
check("App: the notice comes from the server and the version is sent back", app.includes("applicationInfo.consent.html") && app.includes("consentVersion: applicationInfo?.consent?.version"));
check("other screens use the menu names in use", [["src/DrivePanel.tsx", 'tabName("photos")'], ["src/VolunteerShifts.tsx", 'tabName("mine")'], ["src/VolunteerShifts.tsx", 'tabName("open")'],
  ["src/VolunteerRoster.tsx", 'tabName("reports")'], ["src/IssueReport.tsx", 'tabName("open")'], ["src/Reports.tsx", 'tabName("system")'], ["src/scheduleFormat.ts", "{tab:system}"]]
  .every(([file, text]) => read(file).includes(text)));
const fixedNames = ["我的班表", "可登記班次", "任務清單", "上傳照片", "志工名冊", "報表", "資料報表", "系統設定"].map(n => "「" + n + "」");
check("no quoted fixed menu name left in screens", ["src/DrivePanel.tsx", "src/VolunteerShifts.tsx", "src/VolunteerRoster.tsx", "src/IssueReport.tsx", "src/Reports.tsx", "src/scheduleFormat.ts"]
  .every(file => fixedNames.every(n => !read(file).includes(n))));

// ================================================================ palettes: every theme defines every colour, text contrast >= 4.5
const css = read("src/styles.css");
const VARS = ["brand", "brand-ink", "brand-mid", "brand-soft", "brand-hover", "brand-faint", "brand-line", "brand-hover-line", "brand-ring", "page-bg", "page-glow",
  ...["vol", "adm", "sup"].flatMap(g => [g, g + "-soft", g + "-tint", g + "-line"])];
const lum = (hex: string) => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const ratio = (a: string, b: string) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
for (const theme of THEMES) {
  const block = css.match(new RegExp('\\[data-theme="' + theme.id + '"\\][^{]*\\{([^}]*)\\}'))?.[1] ?? "";
  const v: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/g)) v[m[1]] = m[2];
  const pairs: Array<[string, string]> = [["#ffffff", v.brand], [v["brand-ink"], "#ffffff"], [v["brand-ink"], v["brand-soft"]], [v["brand-ink"], v["page-bg"]], [v["brand-ink"], v["brand-hover"]],
    ...["vol", "adm", "sup"].flatMap(g => [["#ffffff", v[g]], [v[g], v[g + "-soft"]], [v[g], v[g + "-tint"]], [v[g], v["page-bg"]]] as Array<[string, string]>)];
  const low = pairs.filter(([a, b]) => !a || !b || ratio(a, b) < 4.5);
  check(`palette ${theme.id}: all colours defined, text contrast at least 4.5:1`, VARS.every(k => v[k]) && low.length === 0, { missing: VARS.filter(k => !v[k]), low });
}
check("palettes: the page default is the first one (forest)", /:root,\s*\[data-theme="forest"\]/.test(css) && THEMES[0].id === "forest");
check("no fixed green left where the palette colour belongs", !/#1e6746|#2f704b/.test(css.slice(0, css.indexOf("R22: palettes"))));
check("site settings page has every part", ["品牌", "主題色", "首頁", "功能表名稱", "個資告知", "預覽首頁", "恢復預設", "儲存並產生新版本"].every(t => read("src/SiteSettings.tsx").includes(t)));
check("field lookup", fieldOf("siteName")?.max === 16 && fieldOf("mark")?.max === 2 && fieldOf("tabSite")?.def === "網站設定");

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
