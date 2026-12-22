// R59 (2026-12-21, D-100): the Apps Script projects update themselves from the repo (tools/gas/RepoSync.gs) — no Google
// credentials outside Google. Run here in a simulated Apps Script: GitHub (commit API and raw files) and the Apps Script
// API (content, versions, deployments) are fakes that record what was asked.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import * as vm from "node:vm";

const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 700))); if (!c) failures++; };

const SYNC = read("tools/gas/RepoSync.gs");
const syncManifest = JSON.parse(read("tools/gas/sync-manifest.json"));
// every file under tools/gas/ and gas/ (R60: gas/ is the transition copy), by repo path
const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir + "/" + e.name) : [dir + "/" + e.name]));
const repoFiles = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const p of [...walk("tools/gas"), ...walk("gas")]) out[p] = read(p);
  return out;
};
const SHA1 = "1".repeat(40), SHA2 = "2".repeat(40);
const USER_JPGWM_MANIFEST = { timeZone: "Asia/Taipei", dependencies: { enabledAdvancedServices: [{ userSymbol: "Drive", version: "v3", serviceId: "drive" }] }, exceptionLogging: "STACKDRIVER", runtimeVersion: "V8", webapp: { executeAs: "USER_DEPLOYING", access: "ANYONE_ANONYMOUS" } };
const USER_HEALTH_MANIFEST = { timeZone: "Asia/Taipei", dependencies: {}, exceptionLogging: "STACKDRIVER", runtimeVersion: "V8" };

type File = { name: string; type: string; source: string };
function world(opts: { project: string | null; files: File[]; deploymentId?: string; commitApi?: boolean }) {
  const repo: Record<string, Record<string, string>> = { [SHA1]: repoFiles() };
  repo.main = repo[SHA1];
  let head = SHA1;
  const props = new Map<string, string>();
  if (opts.project) props.set("SYNC_PROJECT", opts.project);
  if (opts.deploymentId) props.set("SYNC_DEPLOYMENT_ID", opts.deploymentId);
  const state = { files: opts.files.map((f) => ({ ...f })), versions: [] as File[][], deployments: { [opts.deploymentId ?? "AKfyDEP"]: 0 } as Record<string, number>, puts: 0 };
  const calls: string[] = [];
  const logs: string[] = [];
  let apiError: { code: number; message: string } | null = null;
  const respond = (code: number, body: unknown) => ({ getResponseCode: () => code, getContentText: () => (typeof body === "string" ? body : JSON.stringify(body)) });
  const ctx: any = vm.createContext({
    console: { log: (...a: unknown[]) => logs.push(a.join(" ")) },
    JSON, Math, Date, Number, String, Object, Array, Error,
    encodeURIComponent,
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => { props.set(k, v); }, deleteProperty: (k: string) => { props.delete(k); } }) },
    ScriptApp: { getOAuthToken: () => "TOKEN", getScriptId: () => "SCRIPT1" },
    Utilities: {
      DigestAlgorithm: { SHA_256: "sha256" }, Charset: { UTF_8: "utf8" },
      computeDigest: (_a: string, text: string) => [...createHash("sha256").update(text, "utf8").digest()].map((b) => (b > 127 ? b - 256 : b)),
      formatDate: (d: Date) => d.toISOString().slice(0, 16),
    },
    UrlFetchApp: {
      fetch: (url: string, o: any = {}) => {
        const method = (o.method || "get").toLowerCase();
        calls.push(method + " " + url.replace("https://", ""));
        if (url.startsWith("https://api.github.com/repos/Quinnhung/Volunteer/commits/main")) {
          if (opts.commitApi === false) return respond(403, { message: "API rate limit exceeded" });
          return respond(200, { sha: head, commit: { message: "R59：測試 commit\n\n細節", committer: { date: "2026-12-21T02:00:00Z" } } });
        }
        const raw = /^https:\/\/raw\.githubusercontent\.com\/Quinnhung\/Volunteer\/([^/]+)\/(.+)$/.exec(url);
        if (raw) { const files = repo[raw[1]]; return files && files[raw[2]] !== undefined ? respond(200, files[raw[2]]) : respond(404, "404: Not Found"); }
        const api = /^https:\/\/script\.googleapis\.com\/v1\/projects\/SCRIPT1\/(.+)$/.exec(url);
        if (api) {
          if (o.headers?.Authorization !== "Bearer TOKEN") return respond(401, { error: { message: "no token" } });
          if (apiError) return respond(apiError.code, { error: { message: apiError.message } });
          const body = o.payload ? JSON.parse(o.payload) : null;
          const path = api[1];
          if (method === "get" && path === "content") return respond(200, { scriptId: "SCRIPT1", files: state.files.map((f) => ({ ...f, lastModifyUser: {}, createTime: "x" })) });
          const ver = /^content\?versionNumber=(\d+)$/.exec(path);
          if (method === "get" && ver) return respond(200, { files: state.versions[+ver[1] - 1].map((f) => ({ ...f, updateTime: "x" })) });
          if (method === "put" && path === "content") { state.files = body.files.map((f: File) => ({ ...f })); state.puts++; return respond(200, body); }
          if (method === "post" && path === "versions") { state.versions.push(state.files.map((f) => ({ ...f }))); return respond(200, { versionNumber: state.versions.length, description: body.description }); }
          const dep = /^deployments\/(.+)$/.exec(path);
          if (method === "put" && dep) {
            const id = decodeURIComponent(dep[1]);
            if (!(id in state.deployments)) return respond(404, { error: { message: "Requested entity was not found." } });
            if (body.deploymentConfig.scriptId !== "SCRIPT1" || body.deploymentConfig.manifestFileName !== "appsscript") return respond(400, { error: { message: "bad config" } });
            state.deployments[id] = body.deploymentConfig.versionNumber;
            return respond(200, {});
          }
          return respond(404, { error: { message: "unknown " + method + " " + path } });
        }
        return respond(404, "nope");
      },
    },
  });
  vm.runInContext(SYNC, ctx);
  return {
    ctx, state, props, calls, logs, repo,
    run: (fn: string) => { logs.length = 0; try { vm.runInContext(fn + "()", ctx); return null; } catch (e: any) { return String(e.message); } },
    push: (sha: string, change: (f: Record<string, string>) => void) => { const f = { ...repo[head] }; change(f); repo[sha] = f; repo.main = f; head = sha; },
    fail: (code: number, message: string) => { apiError = { code, message }; },
    ok: () => { apiError = null; },
  };
}
const gs = (name: string, source: string): File => ({ name, type: "SERVER_JS", source });
const manifestFile = (m: object): File => ({ name: "appsscript", type: "JSON", source: JSON.stringify(m, null, 2) });

// ================================================================ 1. the repo
const gasFiles = walk("tools/gas").filter((f) => f.endsWith(".gs")).sort();
check("tools/gas/: one folder per project, the watermark files have the prefix VFS_Jpgwm_ (R60 layout)", JSON.stringify(gasFiles) === JSON.stringify(["tools/gas/RepoSync.gs", "tools/gas/health-check/HealthCheck.gs", "tools/gas/photo-watermark/VFS_Jpgwm_Code.gs", "tools/gas/photo-watermark/VFS_Jpgwm_Config.gs"]), gasFiles);
const listed = new Set<string>();
for (const p of Object.values<any>(syncManifest.projects)) for (const f of p.files) listed.add(f.path);
check("sync-manifest: every tools/gas/**/*.gs belongs to a project; every path exists", gasFiles.every((f) => listed.has(f)) && [...listed].every((p) => { try { read(p); return true; } catch { return false; } }));
check("sync-manifest: 照片加浮水印 = VFS_Jpgwm_Config, VFS_Jpgwm_Code, VFS_Jpgwm_RepoSync (web app); 健康檢查 = HealthCheck, RepoSync",
  JSON.stringify(syncManifest.projects.VFS_Jpgwm.files.map((f: any) => f.name)) === '["VFS_Jpgwm_Config","VFS_Jpgwm_Code","VFS_Jpgwm_RepoSync"]' && syncManifest.projects.VFS_Jpgwm.webapp === true &&
  JSON.stringify(syncManifest.projects.VFS_Health.files.map((f: any) => f.name)) === '["HealthCheck","RepoSync"]' && syncManifest.projects.VFS_Health.webapp === false);
const jm = JSON.parse(read("tools/gas/photo-watermark/appsscript.json")), hm = JSON.parse(read("tools/gas/health-check/appsscript.json"));
const without = (m: any) => { const c = { ...m }; delete c.oauthScopes; return JSON.stringify(c); };
check("appsscript.json: the owner's settings unchanged (Drive v3, web app as the deployer, anyone), only oauthScopes added", without(jm) === JSON.stringify(USER_JPGWM_MANIFEST) && without(hm) === JSON.stringify(USER_HEALTH_MANIFEST));
const scope = (s: string) => "https://www.googleapis.com/auth/" + s;
check("scopes cover what the code uses: 照片 = drive, external_request, script.projects, script.deployments",
  JSON.stringify(jm.oauthScopes) === JSON.stringify([scope("drive"), scope("script.external_request"), scope("script.projects"), scope("script.deployments")]) &&
  /DriveApp|Drive\.Files/.test(read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs")) && /UrlFetchApp/.test(read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs")) && !/MailApp|GmailApp|SpreadsheetApp|ScriptApp\.newTrigger/.test(read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs") + read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs")));
check("scopes: 健康檢查 = external_request, send_mail (MailApp), scriptapp (triggers), script.projects",
  JSON.stringify(hm.oauthScopes) === JSON.stringify([scope("script.external_request"), scope("script.send_mail"), scope("script.scriptapp"), scope("script.projects")]) &&
  /MailApp/.test(read("tools/gas/health-check/HealthCheck.gs")) && /ScriptApp\.newTrigger/.test(read("tools/gas/health-check/HealthCheck.gs")) && !/DriveApp|Drive\./.test(read("tools/gas/health-check/HealthCheck.gs")));
const loads = (files: string[]) => { try { vm.runInContext(files.map(read).join("\n"), vm.createContext({ console, PropertiesService: {} })); return true; } catch (e) { return String(e); } };
check("each project's files load together (no name declared twice)", loads(["tools/gas/photo-watermark/VFS_Jpgwm_Config.gs", "tools/gas/photo-watermark/VFS_Jpgwm_Code.gs", "tools/gas/RepoSync.gs"]) === true && loads(["tools/gas/health-check/HealthCheck.gs", "tools/gas/RepoSync.gs"]) === true);
check("RepoSync.gs: no secret, no folder ID, no Email; reads only the public repo; GitHub gets nothing",
  !/[\w.]+@[\w-]+\.[a-z]{2,}/.test(SYNC) && !/AKfy|ghp_|github_pat_/.test(SYNC) && !/Authorization[^\n]*github|token[^\n]*raw\.githubusercontent/i.test(SYNC) && SYNC.includes("REPO: 'Quinnhung/Volunteer'"));

// ================================================================ 2. 照片加浮水印: the first update (the old file names)
const OLD_CONFIG = read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs").replace("R59 前叫 gas/Config.gs", "舊");
const bootstrap = () => [manifestFile(USER_JPGWM_MANIFEST), gs("Config", OLD_CONFIG), gs("程式碼", read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs")), gs("VFS_Jpgwm_RepoSync", SYNC)];
let w = world({ project: null, files: bootstrap() });
check("without SYNC_PROJECT: a clear message (which value to set)", (w.run("checkRepoUpdate") ?? "").includes("SYNC_PROJECT") && (w.run("checkRepoUpdate") ?? "").includes("VFS_Jpgwm"));
w = world({ project: "VFS_Jpgwm", files: bootstrap(), deploymentId: "AKfyDEP" });
check("apply before check: refused, nothing changed", (w.run("applyRepoUpdate") ?? "").includes("請先執行 checkRepoUpdate") && w.state.puts === 0 && w.state.versions.length === 0);
let err = w.run("checkRepoUpdate");
let log = w.logs.join("\n");
check("check: the commit, then 5 differences — appsscript (scopes), 2 new prefixed files, the 2 old files to remove; RepoSync itself the same",
  err === null && log.includes("最新 commit 1111111（2026-12-21T02:00）「R59：測試 commit」") && log.includes("有 5 項不同") &&
  log.includes("【appsscript】修改") && log.includes("【VFS_Jpgwm_Config】新增") && log.includes("【VFS_Jpgwm_Code】新增") && log.includes("【Config】將移除") && log.includes("【程式碼】將移除") && !log.includes("【VFS_Jpgwm_RepoSync】"), { err, log });
check("check changes nothing in the project", w.state.puts === 0 && w.state.versions.length === 0 && JSON.parse(w.props.get("SYNC_CHECKED")!).ref === SHA1);
check("…the manifest difference is shown as the added lines (oauthScopes)", /【appsscript】修改：第 \d+ 行起[^\n]*\n[^]*\+   "oauthScopes"/.test(log), log);
err = w.run("applyRepoUpdate");
log = w.logs.join("\n");
check("apply: backup version 1 first, then the content is exactly the repo's (order: appsscript, Config, Code, RepoSync)",
  err === null && w.state.versions.length === 2 && JSON.stringify(w.state.versions[0].map((f) => f.name)) === '["appsscript","Config","程式碼","VFS_Jpgwm_RepoSync"]' &&
  JSON.stringify(w.state.files.map((f) => f.name)) === '["appsscript","VFS_Jpgwm_Config","VFS_Jpgwm_Code","VFS_Jpgwm_RepoSync"]' &&
  w.state.files[2].source === read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs") && JSON.parse(w.state.files[0].source).oauthScopes.length === 4, { err, log, names: w.state.files.map((f) => f.name) });
check("…the web app deployment now uses the new version 2 (same deployment = same address)", w.state.deployments.AKfyDEP === 2 && log.includes("網頁應用程式已改用版本 2"));
check("…the order of API calls (check, then apply): read content; read again, backup version, write content, new version, update deployment", (() => {
  const api = w.calls.filter((c) => c.includes("script.googleapis.com")).map((c) => c.replace("script.googleapis.com/v1/projects/SCRIPT1/", ""));
  return JSON.stringify(api) === '["get content","get content","post versions","put content","post versions","put deployments/AKfyDEP"]'; // check, then apply
})(), w.calls);
check("…reminds to authorize again (appsscript changed) and how to go back", log.includes("請再執行一次 checkRepoUpdate") && log.includes("restoreLastBackup（會換回版本 1）") && w.props.get("SYNC_LAST_BACKUP") === "1" && !w.props.has("SYNC_CHECKED"));
err = w.run("checkRepoUpdate");
check("check again: 「和 repo 完全相同」", err === null && w.logs.join("\n").includes("和 repo 完全相同") && !w.props.has("SYNC_CHECKED"));
check("apply with nothing checked: refused", (w.run("applyRepoUpdate") ?? "").includes("請先執行 checkRepoUpdate"));

// ================================================================ 3. later changes
w.push(SHA2, (f) => { f["tools/gas/photo-watermark/VFS_Jpgwm_Code.gs"] = f["tools/gas/photo-watermark/VFS_Jpgwm_Code.gs"].replace("function buildOutputFileName_(", "// R60：說明\nfunction buildOutputFileName_("); });
w.run("checkRepoUpdate");
log = w.logs.join("\n");
check("a one-line change: 「第 N 行起，刪除 0 行、加入 1 行」 and the line itself", /【VFS_Jpgwm_Code】修改：第 \d+ 行起，刪除 0 行、加入 1 行/.test(log) && log.includes("  + // R60：說明") && log.includes("有 1 項不同"), log);
const checkedRef = JSON.parse(w.props.get("SYNC_CHECKED")!).ref;
w.push("3".repeat(40), (f) => { f["tools/gas/health-check/HealthCheck.gs"] += "\n// 和這個專案無關"; f["tools/gas/photo-watermark/VFS_Jpgwm_Code.gs"] += "\n// 檢查之後才加的"; });
err = w.run("applyRepoUpdate");
check("a commit after the check: the checked commit is applied (pinned by its id), not the newer one", err === null && checkedRef === SHA2 && w.state.files[2].source.includes("// R60：說明") && !w.state.files[2].source.includes("檢查之後才加的"), err);
check("…a change of appsscript.json was not part of it, so no re-authorization message", !w.logs.join("\n").includes("請再執行一次 checkRepoUpdate"));
w.run("checkRepoUpdate");
check("…and the next check shows the newer change", w.logs.join("\n").includes("檢查之後才加的"));

// without the GitHub commit API (rate limited): the branch is read, and a change in between stops the update
w = world({ project: "VFS_Jpgwm", files: bootstrap(), deploymentId: "AKfyDEP", commitApi: false });
w.run("checkRepoUpdate");
check("GitHub commit API not available: reads main and says so", w.logs.join("\n").includes("讀不到 commit 資訊") && JSON.parse(w.props.get("SYNC_CHECKED")!).ref === "main");
w.push(SHA2, (f) => { f["tools/gas/photo-watermark/VFS_Jpgwm_Config.gs"] += "\n// 之後又改"; });
err = w.run("applyRepoUpdate");
check("…main changed after the check: nothing is changed, asks to check again", (err ?? "").includes("和剛才檢查的不一樣") && w.state.puts === 0 && w.state.versions.length === 0 && !w.props.has("SYNC_CHECKED"), err);

// ================================================================ 4. what counts as the same
w = world({ project: "VFS_Health", files: [
  { name: "appsscript", type: "JSON", source: JSON.stringify({ runtimeVersion: "V8", oauthScopes: hm.oauthScopes, exceptionLogging: "STACKDRIVER", dependencies: {}, timeZone: "Asia/Taipei" }) },
  gs("HealthCheck", read("tools/gas/health-check/HealthCheck.gs").replace(/\n/g, "\r\n") + "\n\n  "), gs("RepoSync", SYNC)] });
w.run("checkRepoUpdate");
check("same content with other key order, Windows line ends or trailing blanks: no difference", w.logs.join("\n").includes("和 repo 完全相同"), w.logs);

// ================================================================ 5. 健康檢查: no web app
w = world({ project: "VFS_Health", files: [manifestFile(USER_HEALTH_MANIFEST), gs("程式碼", read("tools/gas/health-check/HealthCheck.gs"))] });
w.run("checkRepoUpdate");
err = w.run("applyRepoUpdate");
check("健康檢查: HealthCheck and RepoSync in, the old 程式碼 out; no deployment touched", err === null &&
  JSON.stringify(w.state.files.map((f) => f.name)) === '["appsscript","HealthCheck","RepoSync"]' && !w.calls.some((c) => c.includes("deployments")) && w.state.versions.length === 1, err);

// ================================================================ 6. the web app without SYNC_DEPLOYMENT_ID, then later
w = world({ project: "VFS_Jpgwm", files: bootstrap() });
w.run("checkRepoUpdate");
err = w.run("applyRepoUpdate");
log = w.logs.join("\n");
check("no SYNC_DEPLOYMENT_ID: the code is updated, the deployment not — with how to finish", err === null && w.state.puts === 1 && log.includes("請在指令碼屬性新增 SYNC_DEPLOYMENT_ID") && w.state.deployments.AKfyDEP === 0);
w.props.set("SYNC_DEPLOYMENT_ID", "AKfyDEP");
err = w.run("updateWebAppDeployment");
check("…updateWebAppDeployment afterwards: a new version for the deployment", err === null && w.state.deployments.AKfyDEP === 2 && w.state.versions.length === 2);
w.props.set("SYNC_DEPLOYMENT_ID", "AKfyWRONG");
check("…a wrong deployment ID: the API's message", (w.run("updateWebAppDeployment") ?? "").includes("Requested entity was not found"));

// ================================================================ 7. going back
w = world({ project: "VFS_Jpgwm", files: bootstrap(), deploymentId: "AKfyDEP" });
w.state.deployments.AKfyDEP = 0;
w.run("checkRepoUpdate"); w.run("applyRepoUpdate");
err = w.run("restoreLastBackup");
check("restoreLastBackup: the files of the backup come back and the web app uses that version", err === null &&
  JSON.stringify(w.state.files.map((f) => f.name)) === '["appsscript","Config","程式碼","VFS_Jpgwm_RepoSync"]' && w.state.files[1].source === OLD_CONFIG &&
  !("updateTime" in w.state.files[0]) && w.state.deployments.AKfyDEP === 1, err);
check("restoreLastBackup with no backup: a clear message", (world({ project: "VFS_Jpgwm", files: bootstrap() }).run("restoreLastBackup") ?? "").includes("沒有備份紀錄"));

// ================================================================ 8. errors explained
w = world({ project: "VFS_Jpgwm", files: bootstrap(), deploymentId: "AKfyDEP" });
w.fail(403, "User has not enabled the Apps Script API. Enable it by visiting https://script.google.com/home/usersettings then retry.");
check("Apps Script API switched off: says where to switch it on", (w.run("checkRepoUpdate") ?? "").includes("script.google.com/home/usersettings"));
w.fail(403, "Google Apps Script API has not been used in project 1234 before or it is disabled.");
check("API not enabled in the Cloud project: points to the README steps", (w.run("checkRepoUpdate") ?? "").includes("尚未啟用 Apps Script API"));
w.fail(403, "Request had insufficient authentication scopes.");
check("missing scope: says which", (w.run("checkRepoUpdate") ?? "").includes("script.projects"));
w.ok();
w.repo[SHA1] = { ...w.repo[SHA1], "tools/gas/sync-manifest.json": JSON.stringify({ projects: { VFS_Jpgwm: { title: "x", manifest: "tools/gas/photo-watermark/appsscript.json", files: [{ name: "Evil", path: "gas/../../etc/passwd" }] } } }) };
check("a path outside gas/ in the list: refused", (w.run("checkRepoUpdate") ?? "").includes("路徑不合規定"));
w.repo[SHA1] = { ...w.repo[SHA1], "tools/gas/sync-manifest.json": JSON.stringify({ projects: { VFS_Jpgwm: { title: "x", manifest: "tools/gas/photo-watermark/appsscript.json", files: [{ name: "appsscript", path: "tools/gas/RepoSync.gs" }] } } }) };
check("a file named appsscript (or a bad name) in the list: refused", (w.run("checkRepoUpdate") ?? "").includes("檔名不合規定"));
w.repo[SHA1] = { ...repoFiles(), "tools/gas/photo-watermark/appsscript.json": "{ broken" };
check("a broken appsscript.json in the repo: stops before anything is written", w.run("checkRepoUpdate") !== null && w.state.puts === 0);

// ================================================================ 9. the local tool follows the new names; docs
const tool = read("tools/local-watermark-tool.html");
check("local tool reads the prefixed VFS_Jpgwm_Config.gs (R60: under tools/gas/photo-watermark/)", tool.includes("/VFS_Jpgwm_Config.gs'") && !tool.includes("main/gas/Config.gs'"));
const decisions = read("docs/DECISIONS.md"), gasReadme = read("tools/gas/README.md"), ops = read("docs/OPERATIONS.md");
check("docs: D-100, gas/README 三、從 repo 更新 (setup, the Cloud project case), OPERATIONS 第 36 節, TEST_RECORD §41",
  decisions.includes("| D-100 |") && decisions.includes("## D-100：") && gasReadme.includes("三、從 repo 更新") && gasReadme.includes("如果出現「尚未啟用 Apps Script API」") &&
  gasReadme.includes("SYNC_DEPLOYMENT_ID") && ops.includes("## 36.") && read("docs/TEST_RECORD.md").includes("## 41. R59"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED");
if (failures) process.exit(1);
