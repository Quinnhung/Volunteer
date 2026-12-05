import { requestLogs } from "./quiet-logs";
import worker from "../worker/index";
import { errorCodeOf, logEntry, safePath } from "../worker/requestLog";
import { CONSENT_VERSION } from "../worker/applications";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// R21: request log lines (no LINE sub, no query string, no login codes), Workers Logs settings,
// and the application form's notice text together with its consent version.

let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };

// The bundle runs from a temporary folder; tests/run.mjs passes the repository folder.
const root = process.env.VFS_ROOT ?? process.cwd();
const SUB = "U0123456789abcdef0123456789abcdef";
const ORIGIN = "https://vfs.test";
const env: any = {
  SESSION_HASH_SECRET: "s".repeat(64), LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "secret",
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback", LINE_OAUTH_STATE_SECRET: "x".repeat(64),
};
// Nothing here should reach the network.
globalThis.fetch = (async () => { throw new Error("network not allowed in r21 test"); }) as typeof fetch;

const lastLog = () => JSON.parse(requestLogs[requestLogs.length - 1] ?? "null");
async function call(path: string, init: RequestInit = {}, useEnv: any = env) {
  const before = requestLogs.length;
  const response = await worker.fetch(new Request(ORIGIN + path, init), useEnv);
  return { response, logged: requestLogs.length - before, line: requestLogs[requestLogs.length - 1] ?? "", entry: lastLog() };
}

// ---------- safePath ----------
check("route words are kept", safePath("/api/admin/volunteer-roster") === "/api/admin/volunteer-roster", safePath("/api/admin/volunteer-roster"));
check("LINE sub and shift ID become :id",
  safePath(`/api/admin/shifts/Ab3dEf9hIjKlMnOpQrSt/registrations/${SUB}/promote`) === "/api/admin/shifts/:id/registrations/:id/promote",
  safePath(`/api/admin/shifts/Ab3dEf9hIjKlMnOpQrSt/registrations/${SUB}/promote`));
check("upload and task IDs become :id", safePath("/api/photos/uploads/0f1e2d3c4b5a69788796a5b4c3d2e1f0/chunk") === "/api/photos/uploads/:id/chunk"
  && safePath("/api/admin/tasks/TASK_1/copy") === "/api/admin/tasks/:id/copy");
check("encoded or odd segments become :id", safePath("/api/shifts/%55abc/register") === "/api/shifts/:id/register" && safePath("/api/a.b/c") === "/api/:id/c");
check("very long paths are cut", safePath("/" + "a/".repeat(300)).length <= 200);

// ---------- logEntry / errorCodeOf ----------
const e1 = logEntry("POST", `/api/admin/volunteer-roster/${SUB}/revoke`, 403, 12.6, "FORBIDDEN");
check("logEntry keeps method, safe path, status, code, whole ms",
  e1.method === "POST" && e1.path === "/api/admin/volunteer-roster/:id/revoke" && e1.status === 403 && e1.error === "FORBIDDEN" && e1.ms === 13, e1);
check("logEntry drops anything that is not an upper-case code",
  logEntry("GET", "/api/me", 400, 1, "someone@example.org").error === undefined && logEntry("GET", "/api/me", 400, 1, "Bad input").error === undefined
  && logEntry("GET", "/api/me", 400, 1, 42).error === undefined);
check("logEntry hides unusual methods", logEntry("get<script>", "/api/me", 200, 1).method === "OTHER");
{
  const r = new Response(JSON.stringify({ error: "SHIFT_FULL", canWaitlist: true }), { status: 409, headers: { "Content-Type": "application/json" } });
  const code = await errorCodeOf(r);
  const body = await r.json() as any;
  check("errorCodeOf reads the code and leaves the body readable", code === "SHIFT_FULL" && body.canWaitlist === true, { code, body });
  check("errorCodeOf ignores success, HTML and odd codes",
    await errorCodeOf(new Response(JSON.stringify({ error: "X_Y" }), { status: 200, headers: { "Content-Type": "application/json" } })) === undefined
    && await errorCodeOf(new Response("<p>error</p>", { status: 502, headers: { "Content-Type": "text/html" } })) === undefined
    && await errorCodeOf(new Response(JSON.stringify({ error: "users/" + SUB }), { status: 500, headers: { "Content-Type": "application/json" } })) === undefined);
}

// ---------- the Worker writes one safe line per API request ----------
{
  const r = await call("/api/health");
  check("health: one line, path and status", r.logged === 1 && r.entry.path === "/api/health" && r.entry.status === 200 && r.entry.method === "GET", r.line);
}
{
  const r = await call("/api/auth/line/callback?code=ONE-TIME-CODE-123&state=STATE-456");
  check("LINE callback: no code, no state, no query string in the line",
    r.logged === 1 && r.entry.path === "/api/auth/line/callback" && !/ONE-TIME|STATE-456|code=|\?/.test(r.line), r.line);
}
{
  const r = await call("/api/admin/drive/callback?code=GOOGLE-CODE-789&state=S", { headers: { Cookie: "vfs_session=abc" } });
  check("Drive callback: no code in the line", r.logged === 1 && !/GOOGLE-CODE|code=|vfs_session/.test(r.line), r.line);
}
{
  const r = await call(`/api/admin/shifts/Ab3dEf9hIjKlMnOpQrSt/registrations/${SUB}/promote`, { method: "POST", headers: { Origin: ORIGIN, "X-CSRF-Token": "csrf-secret-value" } });
  check("admin path with a LINE sub: sub and CSRF token are not logged",
    r.logged === 1 && r.entry.path === "/api/admin/shifts/:id/registrations/:id/promote" && !r.line.includes(SUB) && !r.line.includes("csrf-secret") && r.entry.status >= 400, r.line);
}
{
  const r = await call("/api/no-such-route");
  check("unknown API route: 404 with NOT_FOUND code", r.entry.status === 404 && r.entry.error === "NOT_FOUND", r.line);
}
{
  const r = await call("/assets/app.js");
  check("non-API requests are not logged", r.logged === 0 && r.response.status === 404);
}
{
  const throwing = new Proxy({}, { get() { throw new Error("boom with users/" + SUB); } });
  const r = await call("/api/auth/line/config", {}, throwing);
  const body = await r.response.json() as any;
  check("uncaught error: 500 INTERNAL_ERROR, logged as UNCAUGHT without the message",
    r.response.status === 500 && body.error === "INTERNAL_ERROR" && r.entry.error === "UNCAUGHT" && !r.line.includes("boom") && !r.line.includes(SUB), { line: r.line, body });
}
check("every captured line is a single small JSON object with only the five keys",
  requestLogs.every(line => { const o = JSON.parse(line); return line.length < 300 && Object.keys(o).every(k => ["method", "path", "status", "error", "ms"].includes(k)); }));

// ---------- Workers Logs settings ----------
{
  const text = readFileSync(join(root, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const cfg = JSON.parse(text);
  const o = cfg.observability ?? {};
  check("wrangler: logs on, invocation logs off, query strings redacted, traces off",
    o.enabled === true && o.logs?.enabled === true && o.logs?.invocation_logs === false && o.redact_query_string === true && o.traces?.enabled === false, o);
  check("wrangler: existing settings unchanged", cfg.keep_vars === true && cfg.main === "./worker/index.ts" && cfg.assets?.run_worker_first?.[0] === "/api/*");
}

// ---------- application notice and consent version ----------
{
  // R22: the built-in notice moved from src/App.tsx to src/siteConfig.ts (editable in 網站設定)
  const app = readFileSync(join(root, "src/siteConfig.ts"), "utf8");
  check("notice lists shifts, hours, photos and the deletion rule",
    ["班次登記、出勤與服務時數", "上傳的照片與影片", "Google 試算表與雲端硬碟", "停止使用本平台時將全部刪除"].every(t => app.includes(t)));
  check("old notice text is gone", !app.includes("本平台僅蒐集您的真實姓名與 LINE 顯示名稱"));
  check("consent version bumped with the new text", CONSENT_VERSION === "2026-12-05-v2", CONSENT_VERSION);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
