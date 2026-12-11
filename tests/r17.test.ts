import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { decodeEntities, htmlText, safeHref, sanitizeHtml, textToHtml } from "../worker/html";
// R23: the public list is kept for 60 seconds; checks that edit the store directly forget that copy first
import { clearNewsMemory } from "../worker/announcements";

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
      store.set(p, { fields: w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields, v: (cur?.v ?? 0) + 1, ut: nextUT() }); }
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


// ================================================================ R17: HTML sanitizer
const S = sanitizeHtml;
check("keeps simple formatting", S("<p><strong>粗</strong> <em>斜</em> <u>底</u> <s>刪</s></p><h3>標題</h3><ul><li>一</li></ul><ol><li>二</li></ol><blockquote>引</blockquote>") ===
  "<p><strong>粗</strong> <em>斜</em> <u>底</u> <s>刪</s></p><h3>標題</h3><ul><li>一</li></ul><ol><li>二</li></ol><blockquote>引</blockquote>");
check("script removed with its content", S("<p>a</p><script>alert(1)</script><p>b</p>") === "<p>a</p><p>b</p>");
check("event handlers and styles stripped", S('<p onclick="x()" style="color:red" class="c">t</p>') === "<p>t</p>");
check("img / input / form removed", S('<img src=x onerror=alert(1)><input value=1><form action=x>f</form>') === "f");
const badLinks = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "&#106;avascript:alert(1)", "&#x6A;avascript:alert(1)", "java\tscript:alert(1)", " javascript:alert(1)",
  "data:text/html,<script>x</script>", "vbscript:x", "//evil.test", "/relative", "#top", "java&#x09;script:x"];
check("unsafe link addresses never become links", badLinks.every(h => { const o = S('<a href="' + h + '">x</a>'); return !o.includes("<a") && !/script/i.test(o.replace(/&lt;|&gt;/g, "")) || o === "x"; }) &&
  badLinks.filter(h => !h.includes("<")).every(h => S('<a href="' + h + '">x</a>') === "x"), badLinks.map(h => S('<a href="' + h + '">x</a>')));
check("safe link kept with target/rel, other attributes dropped", S('<a href="https://example.org/?a=1&amp;b=2" onclick="x" title="t">ok</a>') ===
  '<a href="https://example.org/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">ok</a>');
check("mailto and single-quoted / unquoted href", S("<a href='mailto:q@example.org'>m</a>").startsWith('<a href="mailto:q@example.org"') && S("<a href=https://x.test>u</a>").startsWith('<a href="https://x.test"'));
check("quote in href cannot break out", !S('<a href="https://x.test/&quot; onmouseover=&quot;alert(1)">x</a>').includes('" onmouseover'), S('<a href="https://x.test/&quot; onmouseover=&quot;alert(1)">x</a>'));
check("a/href written without a space is dropped", S('<a/href="javascript:alert(1)">x</a>') === "x");
check("text is escaped, entities not double-escaped", S('<p>1 < 2 & 3 > 2 "q"</p>') === "<p>1 &lt; 2 &amp; 3 &gt; 2 &quot;q&quot;</p>" && S("&lt;script&gt;") === "&lt;script&gt;" && S("&nbsp;a") === " a");
check("comments, doctype removed", S("<!-- <script>x</script> -->ok<!DOCTYPE html>") === "ok" && S("<!-- never closed <script>") === "");
check("svg / style / iframe / template contents removed", S("<svg><script>x</script><a href='https://x'>y</a></svg><style>p{}</style><iframe src=x>i</iframe><template><p>t</p></template>t") === "t");
check("uppercase tags normalised", S('<P CLASS="x">t</P><BR/>') === "<p>t</p><br>");
check("split-tag trick does not produce a script tag", !/<script/i.test(S("<scr<script>ipt>alert(1)</script>")) && !/<script/i.test(S("<<script>script>alert(1)<</script>/script>")));
check("unknown tags dropped, their text kept", S('<span style="x">a</span><font color=red>b</font><div>c</div>') === "ab<div>c</div>");
check("unbalanced tags are closed, stray closes ignored", S("<ul><li>a<li>b") === "<ul><li>a<li>b</li></li></ul>" && S("</div><p>x</p></p></strong>") === "<p>x</p>");
check("an open paragraph is closed before lists / headings; empty paragraphs dropped",
  S("<p><b>活動</b></p><p><ul><li>地點</li></ul><p>報名：<a href=\"https://x.test\">x</a></p></p>") === '<p><b>活動</b></p><ul><li>地點</li></ul><p>報名：<a href="https://x.test" target="_blank" rel="noopener noreferrer nofollow">x</a></p>' &&
  S("<p>a<h3>t</h3>b</p>") === "<p>a</p><h3>t</h3>b" && S("<p></p><p><br></p>") === "<p><br></p>", S("<p><b>活動</b></p><p><ul><li>地點</li></ul><p>報名：<a href=\"https://x.test\">x</a></p></p>"));
check("nesting depth limited to 20", (S("<b>".repeat(30) + "x").match(/<b>/g) ?? []).length === 20);
check("unterminated tag at the end is safe", !/<script/i.test(S("ok<script")) && S("ok<script") === "ok" && S("a <") === "a &lt;");
const corpus = ["<script>", "</script>", "<img src=x onerror=alert(1)>", "<a href=\"javascript:x\">", "<a href=\"https://ok.test\">", "<p>", "</p>", "<b>", "\"", "'", "<", ">", "&#60;script&#62;",
  "<svg onload=x>", "<iframe>", "javascript:", "<style>", "<!--", "-->", "<a href='&#106;avascript:x'>", "<div onclick='y'>", "text", "<br>", "<x onclick=1>", "<a href=https://a.test onmouseover=x>"];
let fuzzOk = true; let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
for (let n = 0; n < 2000 && fuzzOk; n++) {
  let input = ""; for (let k = 0; k < 12; k++) input += corpus[Math.floor(rnd() * corpus.length)];
  const out = S(input);
  if (/<script|<svg|<iframe|<style|<img|\son\w+\s*=|href="(?!https?:|mailto:)/i.test(out) || S(out) !== out) { fuzzOk = false; console.log("fuzz:", input, "=>", out); }
}
check("fuzz: 2000 random mixes never produce scripts, handlers, unsafe links; output is stable", fuzzOk);
check("htmlText: empty editor content is empty", htmlText(S("<p><br></p><div>&nbsp;</div>")) === "" && htmlText(S("<p>a</p><p>b</p>")) === "a b");
check("textToHtml escapes and keeps line breaks", textToHtml("a<b>\nc & d") === "a&lt;b&gt;<br>c &amp; d");
check("safeHref / decodeEntities edge cases", safeHref("HTTPS://X.TEST") === "HTTPS://X.TEST" && safeHref("https://x.test/" + "a".repeat(600)) === null && decodeEntities("&#0;&#xD800;") === "��");

// ================================================================ R17: announcements (audience, HTML, public list)
const NEWV = "U" + "9".repeat(32);
acct[NEWV] = { ck: await login(NEWV, "新人"), cs: "" };
acct[NEWV].cs = ((await (await call("GET", "/api/me", { Cookie: acct[NEWV].ck })).json()) as any).csrfToken;
const evil = '<p>集合<strong>地點</strong></p><script>alert(1)</script><a href="javascript:x">壞連結</a><a href="https://map.test/a">地圖</a><img src=x onerror=alert(1)>';
const P1 = (await J(post(ADM, "/api/admin/announcements", { title: "對外：招募志工", body: evil, status: "published", audience: "public", pinned: true }))).body.id;
const doc1 = store.get("announcements/" + P1)?.fields;
check("create: body sanitized on save, format html, audience public", doc1?.body.stringValue === '<p>集合<strong>地點</strong></p>壞連結<a href="https://map.test/a" target="_blank" rel="noopener noreferrer nofollow">地圖</a>' &&
  doc1?.format.stringValue === "html" && doc1?.audience.stringValue === "public", doc1);
const P2 = (await J(post(ADM, "/api/admin/announcements", { title: "對外：一般", body: "<p>歡迎</p>", status: "published", audience: "public" }))).body.id;
const P3 = (await J(post(ADM, "/api/admin/announcements", { title: "對外草稿", body: "<p>草稿</p>", audience: "public" }))).body.id;
const I1 = (await J(post(ADM, "/api/admin/announcements", { title: "志工限定", body: "<p>內部</p>", status: "published" }))).body.id;
check("audience defaults to volunteers", store.get("announcements/" + I1)?.fields.audience.stringValue === "volunteers");
check("invalid audience -> INVALID_AUDIENCE", (await J(post(ADM, "/api/admin/announcements", { title: "t", body: "<p>b</p>", audience: "everyone" }))).body.error === "INVALID_AUDIENCE");
check("empty formatting only -> INVALID_ANNOUNCEMENT_BODY", (await J(post(ADM, "/api/admin/announcements", { title: "t", body: "<p><br></p><script>x</script>" }))).body.error === "INVALID_ANNOUNCEMENT_BODY");
check("text over 5000 / HTML over 20000 / non-string -> INVALID_ANNOUNCEMENT_BODY",
  (await J(post(ADM, "/api/admin/announcements", { title: "t", body: "x".repeat(5001) }))).body.error === "INVALID_ANNOUNCEMENT_BODY" &&
  (await J(post(ADM, "/api/admin/announcements", { title: "t", body: "<b></b>".repeat(3000) + "a" }))).body.error === "INVALID_ANNOUNCEMENT_BODY" &&
  (await J(post(ADM, "/api/admin/announcements", { title: "t", body: 5 }))).body.error === "INVALID_ANNOUNCEMENT_BODY" &&
  (await post(ADM, "/api/admin/announcements", { title: "t", body: "x".repeat(5000) })).status === 201);
let pub = await J(call("GET", "/api/public/announcements"));
check("public list: no login, only published + public, pinned first, no admin fields", pub.status === 200 &&
  JSON.stringify(pub.body.items.map((i: any) => i.id)) === JSON.stringify([P1, P2]) && pub.body.items.every((i: any) => i.status === undefined && i.createdAt === undefined) &&
  pub.body.items[0].body.includes("<strong>地點</strong>") && !pub.body.items[0].body.includes("script"), pub.body);
check("public list: POST -> 405", (await call("POST", "/api/public/announcements", { Origin: ORIGIN }, "{}")).status === 405);
for (let k = 0; k < 12; k++) set("announcements/" + ("Z" + String(k).padStart(19, "0")), { title: "舊" + k, body: "<p>x</p>", format: "html", audience: "public", status: "published", pinned: false, publishedAt: new Date(Date.UTC(2026, 0, k + 1)) });
clearNewsMemory();
check("public list: at most 10", (await J(call("GET", "/api/public/announcements"))).body.items.length === 10);
for (let k = 0; k < 12; k++) store.delete("announcements/" + ("Z" + String(k).padStart(19, "0")));
let inner = await J(get(V2, "/api/announcements"));
check("volunteer list: both audiences with audience + updatedAt", inner.status === 200 && inner.body.items.some((i: any) => i.id === P1 && i.audience === "public") &&
  inner.body.items.some((i: any) => i.id === I1 && i.audience === "volunteers" && !!i.updatedAt) && !inner.body.items.some((i: any) => i.id === P3));
check("non-volunteer still cannot read the volunteer list", (await get(NEWV, "/api/announcements")).status === 403 && (await call("GET", "/api/announcements")).status === 401);
set("announcements/" + "L".repeat(20), { title: "舊公告", body: "第一行\n<第二行> & 第三", status: "published", pinned: false, publishedAt: new Date("2026-12-01T00:00:00Z") });
clearNewsMemory(); // R46: the signed-in list is kept too (data edited outside the site shows after the next change)
check("legacy plain-text body converted on read (escaped, line breaks), audience volunteers",
  (await J(get(V2, "/api/announcements"))).body.items.find((i: any) => i.id === "L".repeat(20))?.body === "第一行<br>&lt;第二行&gt; &amp; 第三" &&
  (await J(get(V2, "/api/announcements"))).body.items.find((i: any) => i.id === "L".repeat(20))?.audience === "volunteers");
set("announcements/" + "M".repeat(20), { title: "被改過的", body: "<p>ok</p><script>bad()</script>", format: "html", audience: "public", status: "published", pinned: false, publishedAt: new Date() });
clearNewsMemory();
check("HTML is cleaned again on read (data edited outside the site)", (await J(call("GET", "/api/public/announcements"))).body.items.find((i: any) => i.id === "M".repeat(20))?.body === "<p>ok</p>");
check("update audience only", (await post(ADM, `/api/admin/announcements/${P2}`, { audience: "volunteers" })).status === 200 &&
  !(await J(call("GET", "/api/public/announcements"))).body.items.some((i: any) => i.id === P2) && store.get("announcements/" + P2)?.fields.body.stringValue === "<p>歡迎</p>");
check("update body is sanitized again", (await post(ADM, `/api/admin/announcements/${P2}`, { body: "<p onclick=x>新</p><iframe>i</iframe>" })).status === 200 &&
  store.get("announcements/" + P2)?.fields.body.stringValue === "<p>新</p>" && store.get("announcements/" + P2)?.fields.format.stringValue === "html");
check("admin list has audience and status", (await J(get(ADM, "/api/admin/announcements"))).body.items.some((i: any) => i.id === P3 && i.audience === "public" && i.status === "draft"));

// ================================================================ R17: problem reports
const anon = (body: unknown, ip = "203.0.113.1", origin: string | null = ORIGIN) =>
  call("POST", "/api/issue-reports", { "Content-Type": "application/json", "User-Agent": "TestBrowser/1.0", "CF-Connecting-IP": ip, ...(origin ? { Origin: origin } : {}) }, JSON.stringify(body));
const reports = () => [...store.entries()].filter(([p]) => p.startsWith("issueReports/"));
const good = { category: "login", message: "按登入後沒有反應", contact: "0912-000-000", page: "/#mine" };
let ir = await J(anon(good));
const rep1 = store.get("issueReports/" + ir.body.id)?.fields;
check("anonymous report stored: status new, no reporter, user agent, page, contact", ir.status === 201 && rep1?.status.stringValue === "new" &&
  rep1?.reporterSub.nullValue === null && rep1?.reporterName.stringValue === "" && rep1?.userAgent.stringValue === "TestBrowser/1.0" &&
  rep1?.page.stringValue === "/#mine" && rep1?.contact.stringValue === "0912-000-000" && rep1?.message.stringValue === "按登入後沒有反應", rep1);
check("missing or foreign Origin -> 403", (await anon(good, "203.0.113.9", null)).status === 403 && (await anon(good, "203.0.113.9", "https://evil.test")).status === 403);
check("validation: category, message length, contact", (await J(anon({ ...good, category: "spam" }, "203.0.113.8"))).body.error === "INVALID_ISSUE_CATEGORY" &&
  (await J(anon({ ...good, message: "短" }, "203.0.113.8"))).body.error === "INVALID_ISSUE_MESSAGE" &&
  (await J(anon({ ...good, message: "x".repeat(2001) }, "203.0.113.8"))).body.error === "INVALID_ISSUE_MESSAGE" &&
  (await J(anon({ ...good, contact: "x".repeat(101) }, "203.0.113.8"))).body.error === "INVALID_ISSUE_CONTACT" &&
  (await J(anon({ ...good, contact: "a\nb" }, "203.0.113.8"))).body.error === "INVALID_ISSUE_CONTACT");
const before = reports().length;
check("honeypot filled -> looks accepted, nothing stored", (await anon({ ...good, website: "http://spam" }, "203.0.113.7")).status === 201 && reports().length === before);
ir = await J(call("POST", "/api/issue-reports", { Cookie: acct[V2].ck, Origin: ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.5" }, JSON.stringify({ category: "photo", message: "照片上傳卡在 50%" })));
check("logged-in report records who sent it", ir.status === 201 && store.get("issueReports/" + ir.body.id)?.fields.reporterSub.stringValue === V2 &&
  store.get("issueReports/" + ir.body.id)?.fields.reporterName.stringValue === "王小華");
let codes: number[] = [];
for (let k = 0; k < 6; k++) codes.push((await anon({ ...good, message: "第 " + k + " 次回報" }, "192.0.2.50")).status);
check("rate limit: 5 per hour from one address, 6th -> 429", JSON.stringify(codes) === JSON.stringify([201, 201, 201, 201, 201, 429]), codes);
check("another address is not affected", (await anon(good, "192.0.2.51")).status === 201);
check("limit documents never contain the address itself", ![...store.keys()].some(p => p.includes("192.0.2.50")) && ![...store.values()].some(d => JSON.stringify(d.fields).includes("192.0.2.50")));
const limitDoc = [...store.entries()].find(([p, d]) => p.startsWith("issueReportLimits/") && !p.includes("day-") && d.fields.count?.integerValue === "5")!;
limitDoc[1].fields.windowStart = { stringValue: new Date(Date.now() - 2 * 3600000).toISOString() };
check("a new hour resets the per-address limit", (await anon(good, "192.0.2.50")).status === 201);
const dayDoc = [...store.entries()].find(([p]) => p.startsWith("issueReportLimits/day-"))!;
dayDoc[1].fields.count = { integerValue: "200" };
check("daily total cap -> 429 for everyone", (await J(anon(good, "192.0.2.99"))).body.error === "TOO_MANY_REPORTS");
dayDoc[1].fields.count = { integerValue: "20" };
check("GET on the public form -> 405", (await call("GET", "/api/issue-reports")).status === 405);
check("report list: anonymous 401, volunteer 403, general admin 403", (await call("GET", "/api/admin/issue-reports")).status === 401 &&
  (await get(V2, "/api/admin/issue-reports")).status === 403 && (await get(ADM, "/api/admin/issue-reports")).status === 403);
let il = await J(get(SUPER, "/api/admin/issue-reports"));
const total = reports().length;
check("super admin list: newest first, new count, no LINE IDs", il.status === 200 && il.body.items.length === total && il.body.newCount === total &&
  il.body.items.every((i: any, n: number, a: any[]) => n === 0 || Date.parse(a[n - 1].createdAt) >= Date.parse(i.createdAt)) &&
  !JSON.stringify(il.body).includes(V2) && il.body.items.some((i: any) => i.loggedIn && i.reporterName === "王小華"), { n: il.body.items.length, total });
const firstId = il.body.items[0].id;
check("status change needs CSRF and same origin", (await call("POST", `/api/admin/issue-reports/${firstId}`, { Cookie: acct[SUPER].ck, Origin: ORIGIN }, '{"status":"done"}')).status === 403 &&
  (await post(SUPER, `/api/admin/issue-reports/${firstId}`, { status: "done" }, "https://evil.test")).status === 403);
check("general admin cannot change status", (await post(ADM, `/api/admin/issue-reports/${firstId}`, { status: "done" })).status === 403);
check("invalid status / bad id / missing id", (await J(post(SUPER, `/api/admin/issue-reports/${firstId}`, { status: "x" }))).body.error === "INVALID_STATUS" &&
  (await post(SUPER, "/api/admin/issue-reports/bad.id", { status: "done" })).status === 404 && (await post(SUPER, "/api/admin/issue-reports/" + "Q".repeat(20), { status: "done" })).status === 404);
check("mark done: handledAt/By, audit, new count drops", (await post(SUPER, `/api/admin/issue-reports/${firstId}`, { status: "done" })).status === 200 &&
  store.get("issueReports/" + firstId)?.fields.status.stringValue === "done" && store.get("issueReports/" + firstId)?.fields.handledBy.stringValue === SUPER &&
  audits("issue_report_status") === 1 && (await J(get(SUPER, "/api/admin/issue-reports"))).body.newCount === total - 1);
check("filter done / new", (await J(get(SUPER, "/api/admin/issue-reports?status=done"))).body.items.length === 1 &&
  (await J(get(SUPER, "/api/admin/issue-reports?status=new"))).body.items.length === total - 1 && (await get(SUPER, "/api/admin/issue-reports?status=x")).status === 400);
check("reopen -> new, handled fields cleared", (await post(SUPER, `/api/admin/issue-reports/${firstId}`, { status: "new" })).status === 200 &&
  store.get("issueReports/" + firstId)?.fields.status.stringValue === "new" && store.get("issueReports/" + firstId)?.fields.handledBy.nullValue === null);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
