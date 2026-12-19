// R25 (2026-12-05): fixes before the closed beta — photo upload starts by itself, .jfif and files without an
// extension, reopening a cancelled flexible slot checks the task total, mark-all-present progress, current names
// in the shift roster and report, listDocuments pages.
import "./quiet-logs";
import worker from "../worker/index";
import { generateKeyPairSync, randomBytes } from "node:crypto";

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
  if (f.op === "IN") return f.value.arrayValue.values.some((x: any) => x.stringValue === left.stringValue);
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




// ---------- R25 additions to the mock ----------
import { uploadName } from "../src/PhotoUpload";
import { readFileSync as readFile } from "node:fs";
import { join as joinPath } from "node:path";
const root = process.env.VFS_ROOT ?? process.cwd();
let listCalls: string[] = [];
const innerFetch = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  // listDocuments: GET on a collection, pages by pageSize / pageToken (document-name order)
  if (url.startsWith(BASE + "/") && (init.method ?? "GET") === "GET") {
    const u = new URL(url); const rest = decodeURIComponent(u.pathname.slice(new URL(BASE).pathname.length + 1));
    if (rest.split("/").length % 2 === 1) {
      listCalls.push(u.search);
      const size = Number(u.searchParams.get("pageSize") ?? 20);
      const startIdx = Number(u.searchParams.get("pageToken") ?? 0);
      const all = [...store.entries()].filter(([p]) => p.startsWith(rest + "/") && p.split("/").length === rest.split("/").length + 1).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const page = all.slice(startIdx, startIdx + size);
      const next = startIdx + size < all.length ? String(startIdx + size) : undefined;
      return new Response(JSON.stringify({ documents: page.map(([p, d]) => ({ name: PREFIX + p, fields: d.fields })), ...(next ? { nextPageToken: next } : {}) }), { status: 200 });
    }
  }
  return innerFetch(input, init);
};
const HOUR = 3600_000, DAY = 86400_000;
const nowMs = Date.now();
const twDate = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 10);
const tw = (date: string, time: string) => `${date}T${time}:00+08:00`;
const D3 = twDate(nowMs + 3 * DAY), D4 = twDate(nowMs + 4 * DAY);
const errOf = async (p: Promise<Response>) => (await J(p)).body.error;
const shiftDoc = (id: string) => store.get("shifts/" + id)?.fields;
const EXTRA: string[] = [];
for (let i = 0; i < 4; i++) {
  const id = "U" + String(i).padStart(2, "0") + "e".repeat(30);
  acct[id] = { ck: await login(id, "志工" + i), cs: "" };
  set("volunteers/" + id, { status: "active", realName: "志工" + i, displayName: "v" + i, approvedAt: new Date() });
  acct[id].cs = ((await (await call("GET", "/api/me", { Cookie: acct[id].ck })).json()) as any).csrfToken;
  EXTRA.push(id);
}

// ================================================================ 1. photos: .jfif and files without an extension
check("uploadName: known extensions kept (incl. .jfif, upper case)", uploadName({ name: "IMG_1.JPG", type: "image/jpeg" }) === "IMG_1.JPG" &&
  uploadName({ name: "a.jfif", type: "" }) === "a.jfif" && uploadName({ name: "clip.MOV", type: "video/quicktime" }) === "clip.MOV");
check("uploadName: no usable extension -> added from the phone's file type", uploadName({ name: "1700000000123", type: "image/jpeg" }) === "1700000000123.jpg" &&
  uploadName({ name: "photo.tmp", type: "image/png" }) === "photo.tmp.png" && uploadName({ name: "v", type: "video/mp4" }) === "v.mp4" &&
  uploadName({ name: "", type: "image/heic" }) === "photo.heic");
check("uploadName: unknown type and no extension -> rejected", uploadName({ name: "doc", type: "application/pdf" }) === null && uploadName({ name: "x.gif", type: "image/gif" }) === null);
const photos = readFile(joinPath(root, "worker", "photos.ts"), "utf8");
check("server accepts .jfif as JPEG; the JPEG header check still applies", /"\.jfif": \{ kind: "photo", mimeType: "image\/jpeg" \}/.test(photos) && photos.includes('if (mime === "image/jpeg") return eq([0xff, 0xd8, 0xff]);'));
const pu = readFile(joinPath(root, "src", "PhotoUpload.tsx"), "utf8");
// R29: the queue became pump() with up to 3 files at once
check("upload starts right after choosing files (queue picks up files added later)", /if \(next\.length\) void pump\(\);/.test(pu) && pu.includes("nextTask(tasksRef.current, runningRef.current)") && !pu.includes("開始／繼續上傳"));
check("while uploading: banner and a leave-page warning", pu.includes('addEventListener("beforeunload"') && pu.includes("上傳中，請不要關閉這個頁面（還有 {remaining} 個）") /* R53: the R52 banner */ && pu.includes("fileName: task.name"));

// ================================================================ 2. reopening a cancelled flexible slot checks the task total
const X = (await J(post(ADM, "/api/admin/tasks", { title: "彈性", kind: "flexible", totalCapacity: 3, minHours: 1, maxHours: 3 }))).body.id;
const slot = async (date: string) => (await J(post(ADM, `/api/admin/tasks/${X}/shifts`, { startAt: tw(date, "08:30"), endAt: tw(date, "12:00"), capacity: null }))).body.id;
const A = await slot(D3), B = await slot(D4);
await post(ADM, `/api/admin/tasks/${X}`, { status: "published" });
for (const who of [EXTRA[0], EXTRA[1]]) await post(who, `/api/shifts/${A}/register`, {});
check("setup: 2 signed up on slot A", shiftDoc(A)!.registeredCount.integerValue === "2");
check("cancel slot A (sign-ups stay)", (await post(ADM, `/api/admin/shifts/${A}`, { status: "cancelled" })).status === 200 && shiftDoc(A)!.status.stringValue === "cancelled");
for (const who of [EXTRA[2], EXTRA[3], V2]) await post(who, `/api/shifts/${B}/register`, {});
check("slot B fills the task total (3)", shiftDoc(B)!.registeredCount.integerValue === "3");
let r = await J(post(ADM, `/api/admin/shifts/${A}`, { status: "open" }));
check("reopen A -> 409 TASK_TOTAL_EXCEEDED (3 + 2 > 3), slot stays cancelled", r.status === 409 && r.body.error === "TASK_TOTAL_EXCEEDED" && r.body.total === 5 && r.body.capacity === 3 &&
  shiftDoc(A)!.status.stringValue === "cancelled", r);
check("other edits of the cancelled slot still allowed", (await post(ADM, `/api/admin/shifts/${A}`, { note: "改期" })).status === 200);
check("raise the task total to 5", (await post(ADM, `/api/admin/tasks/${X}`, { totalCapacity: 5 })).status === 200);
r = await J(post(ADM, `/api/admin/shifts/${A}`, { status: "open" }));
check("reopen A within the total -> 200", r.status === 200 && shiftDoc(A)!.status.stringValue === "open", r);
const C = await slot(twDate(nowMs + 6 * DAY));
await post(ADM, `/api/admin/shifts/${C}`, { status: "cancelled" });
check("reopen an empty cancelled slot: no total check needed", (await post(ADM, `/api/admin/shifts/${C}`, { status: "open" })).status === 200);
const scheduling = readFile(joinPath(root, "worker", "scheduling.ts"), "utf8");
check("check runs inside the transaction (task and all slots read there)", scheduling.includes("new Set([path, ...extra") && scheduling.includes("inTransaction(ctx, paths, (docs, now)") && scheduling.includes('fail("TASK_TOTAL_EXCEEDED"')); // R42: the task guard joins the same read

// ================================================================ 3. mark all present: progress and reload
const card = readFile(joinPath(root, "src", "AdminShiftCard.tsx"), "utf8");
const markAll = card.slice(card.indexOf("function markAllPresent"), card.indexOf("function markAllPresent") + 1500);
// R30: refresh() reloads the roster and the task list (待處理, menu number)
// R43: attendanceDone() reloads the roster and changes the task screen's numbers in place (refresh() without it)
check("mark all present: reloads the list in finally and says how many were marked", /finally \{\s*try \{ await attendanceDone\(before\); \}/.test(markAll) &&
  /async function attendanceDone\(before: number\) \{\s*if \(!afterAttendance\) \{ await refresh\(\); return; \}\s*const regs = await loadRegistrations\(\);/.test(card) &&
  /async function refresh\(\) \{\s*await afterChange\(\);\s*if \(rosterOpen\) await loadRoster\(\);/.test(card) && markAll.includes("已標記 ${done} 位出席") && markAll.includes("沒有標記成功"));

// ================================================================ 4. roster shows the current name
await post(ADM, `/api/admin/volunteer-roster/${EXTRA[0]}/rename`, { realName: "陳大明" });
r = await J(get(ADM, `/api/admin/shifts/${A}/registrations`));
check("shift roster shows the renamed volunteer's current name", r.status === 200 && r.body.items.some((i: any) => i.volunteerId === EXTRA[0] && i.realName === "陳大明") &&
  r.body.items.some((i: any) => i.volunteerId === EXTRA[1] && i.realName === "志工1"), r.body.items);
check("saved sign-up record not rewritten", store.get(`registrations/${A}__${EXTRA[0]}`)!.fields.realName.stringValue === "志工0");
store.delete("volunteers/" + EXTRA[1]);
r = await J(get(ADM, `/api/admin/shifts/${A}/registrations`));
check("no roster record -> name saved at sign-up", r.body.items.some((i: any) => i.volunteerId === EXTRA[1] && i.realName === "志工1"));
const sheets = readFile(joinPath(root, "worker", "sheets.ts"), "utf8");
check("report 登記紀錄 uses the current roster name first (R37: kept in the sync job)", sheets.includes("const realName = safeText(state.volunteers[sub]?.realName) || safeText(reg.realName);"));

// ================================================================ 5. listDocuments follows pages
for (let i = 0; i < 650; i++) set("users/U" + String(i).padStart(4, "0") + "z".repeat(28), { displayName: "路人" + i, createdAt: new Date() });
listCalls = [];
r = await J(get(SUPER, "/api/admin/accounts"));
const userPages = listCalls.filter(q => q.includes("pageSize=300"));
const totalUsers = [...store.keys()].filter(k => k.startsWith("users/")).length;
check("accounts list includes every user beyond the first page", r.status === 200 && (r.body.items ?? r.body.accounts ?? []).length >= totalUsers && userPages.length >= 3,
  { status: r.status, keys: Object.keys(r.body), n: (r.body.items ?? r.body.accounts ?? []).length, totalUsers, userPages });
check("pages requested with pageToken after the first", listCalls.some(q => q.includes("pageToken=300")) && listCalls.some(q => q.includes("pageToken=600")));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
