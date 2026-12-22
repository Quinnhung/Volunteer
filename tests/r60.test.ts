// R60 (2026-12-22, D-101): tidy folders — the Apps Script code moves from gas/ to tools/gas/ (one folder per project,
// appsscript.json next to its code), the local tool's sources to tools/local-watermark-tool-src/; gas/ keeps an
// identical copy for one round so the R59 RepoSync (gas/ only) can still update itself; the date watermark moves to
// the bottom-right corner (online and local tool alike).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import * as vm from "node:vm";

const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 700))); if (!c) failures++; };
const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir + "/" + e.name) : [dir + "/" + e.name])).sort();

// ================================================================ 1. folders
check("tools/gas/: shared RepoSync and list; one folder per project with its appsscript.json; READMEs", JSON.stringify(walk("tools/gas")) === JSON.stringify([
  "tools/gas/README.md", "tools/gas/RepoSync.gs",
  "tools/gas/health-check/HealthCheck.gs", "tools/gas/health-check/README.md", "tools/gas/health-check/appsscript.json",
  "tools/gas/photo-watermark/README.md", "tools/gas/photo-watermark/VFS_Jpgwm_Code.gs", "tools/gas/photo-watermark/VFS_Jpgwm_Config.gs", "tools/gas/photo-watermark/appsscript.json",
  "tools/gas/sync-manifest.json"]), walk("tools/gas"));
check("tools/: overview README, the tool where it was, its sources renamed (tools/src is gone)", existsSync(join(root, "tools/README.md")) && existsSync(join(root, "tools/local-watermark-tool.html")) &&
  existsSync(join(root, "tools/local-watermark-tool-src/README.md")) && !existsSync(join(root, "tools/src")));
const PAIRS: Record<string, string> = {
  "gas/RepoSync.gs": "tools/gas/RepoSync.gs",
  "gas/VFS_Jpgwm_Config.gs": "tools/gas/photo-watermark/VFS_Jpgwm_Config.gs",
  "gas/VFS_Jpgwm_Code.gs": "tools/gas/photo-watermark/VFS_Jpgwm_Code.gs",
  "gas/HealthCheck.gs": "tools/gas/health-check/HealthCheck.gs",
  "gas/manifests/VFS_Jpgwm.appsscript.json": "tools/gas/photo-watermark/appsscript.json",
  "gas/manifests/VFS_Health.appsscript.json": "tools/gas/health-check/appsscript.json",
};
check("gas/ (transition): only the copies, a README and the old-style list", JSON.stringify(walk("gas")) === JSON.stringify([...Object.keys(PAIRS), "gas/README.md", "gas/sync-manifest.json"].sort()), walk("gas"));
check("gas/ copies are byte for byte the tools/gas/ files", Object.entries(PAIRS).every(([a, b]) => read(a) === read(b)));
const newList = JSON.parse(read("tools/gas/sync-manifest.json")), oldList = JSON.parse(read("gas/sync-manifest.json"));
const back = Object.fromEntries(Object.entries(PAIRS).map(([a, b]) => [b, a]));
check("gas/sync-manifest.json: the same projects and file names, every path the gas/ copy of the tools/gas/ one", (() => {
  for (const key of Object.keys(newList.projects)) {
    const n = newList.projects[key], o = oldList.projects[key];
    if (!o || o.manifest !== back[n.manifest] || o.webapp !== n.webapp || o.files.length !== n.files.length) return false;
    if (!n.files.every((f: any, i: number) => o.files[i].name === f.name && o.files[i].path === back[f.path])) return false;
  }
  return Object.keys(oldList.projects).length === Object.keys(newList.projects).length;
})());
check("every path in the new list is under tools/gas/ and exists; the old list only gas/ (what the R59 RepoSync accepts)", (() => {
  const paths = (l: any) => Object.values<any>(l.projects).flatMap((p) => [p.manifest, ...p.files.map((f: any) => f.path)]);
  return paths(newList).every((p) => /^tools\/gas\//.test(p) && existsSync(join(root, p))) && paths(oldList).every((p) => /^gas\/[A-Za-z0-9_\-./]+$/.test(p) && existsSync(join(root, p)));
})());
check("gas/README says: moved, do not edit, removed after both projects updated", read("gas/README.md").includes("已搬到 tools/gas/") && read("gas/README.md").includes("請勿修改") && read("gas/README.md").includes("下一輪會刪除整個 `gas/`"));

// ================================================================ 2. the move, as the Apps Script projects will see it
type File = { name: string; type: string; source: string };
const OLD_SYNC = read("tests/fixtures/r59-RepoSync.gs");
const NEW_SYNC = read("tools/gas/RepoSync.gs");
check("fixture: the R59 RepoSync (reads gas/sync-manifest.json, accepts gas/ paths only)", OLD_SYNC.includes("MANIFEST_PATH: 'gas/sync-manifest.json'") && OLD_SYNC.includes("if (!/^gas\\/[A-Za-z0-9_\\-./]+$/.test(path)"));
check("new RepoSync: reads tools/gas/sync-manifest.json, accepts tools/gas/ paths only", NEW_SYNC.includes("MANIFEST_PATH: 'tools/gas/sync-manifest.json'") && NEW_SYNC.includes("if (!/^tools\\/gas\\/[A-Za-z0-9_\\-./]+$/.test(path)"));
function project(key: string, files: File[], syncName: string) {
  const repoNow: Record<string, string> = {};
  for (const p of [...walk("tools/gas"), ...walk("gas")]) repoNow[p] = read(p);
  const props = new Map<string, string>([["SYNC_PROJECT", key], ["SYNC_DEPLOYMENT_ID", "AKfyDEP"]]);
  const state = { files: files.map((f) => ({ ...f })), versions: [] as File[][], deployment: 0 };
  const logs: string[] = [];
  const respond = (code: number, body: unknown) => ({ getResponseCode: () => code, getContentText: () => (typeof body === "string" ? body : JSON.stringify(body)) });
  const fetch = (url: string, o: any = {}) => {
    const method = (o.method || "get").toLowerCase();
    if (url.startsWith("https://api.github.com/")) return respond(200, { sha: "a".repeat(40), commit: { message: "R60", committer: { date: "2026-12-22T02:00:00Z" } } });
    const raw = /^https:\/\/raw\.githubusercontent\.com\/Quinnhung\/Volunteer\/[^/]+\/(.+)$/.exec(url);
    if (raw) return repoNow[raw[1]] !== undefined ? respond(200, repoNow[raw[1]]) : respond(404, "404: Not Found");
    const api = /^https:\/\/script\.googleapis\.com\/v1\/projects\/S\/(.+)$/.exec(url);
    if (!api) return respond(404, "");
    const body = o.payload ? JSON.parse(o.payload) : null;
    if (method === "get" && api[1] === "content") return respond(200, { files: state.files });
    if (method === "put" && api[1] === "content") { state.files = body.files; return respond(200, {}); }
    if (method === "post" && api[1] === "versions") { state.versions.push(state.files.map((f) => ({ ...f }))); return respond(200, { versionNumber: state.versions.length }); }
    if (method === "put" && api[1] === "deployments/AKfyDEP") { state.deployment = body.deploymentConfig.versionNumber; return respond(200, {}); }
    return respond(404, { error: { message: "?" } });
  };
  // like Apps Script: every run loads the project's current files (here: its RepoSync file)
  const run = (fn: string) => {
    logs.length = 0;
    const sync = state.files.find((f) => f.name === syncName);
    const ctx = vm.createContext({
      console: { log: (...a: unknown[]) => logs.push(a.join(" ")) }, JSON, Math, Date, Number, String, Object, Array, Error, encodeURIComponent,
      PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => { props.set(k, v); }, deleteProperty: (k: string) => { props.delete(k); } }) },
      ScriptApp: { getOAuthToken: () => "T", getScriptId: () => "S" },
      Utilities: { DigestAlgorithm: {}, Charset: {}, computeDigest: (_a: string, t: string) => [...createHash("sha256").update(t, "utf8").digest()].map((b) => (b > 127 ? b - 256 : b)), formatDate: (d: Date) => d.toISOString().slice(0, 16) },
      UrlFetchApp: { fetch },
    });
    vm.runInContext(sync!.source, ctx);
    try { vm.runInContext(fn + "()", ctx); return null; } catch (e: any) { return String(e.message); }
  };
  return { state, logs, run };
}
const gs = (name: string, source: string): File => ({ name, type: "SERVER_JS", source });
const json = (p: string): File => ({ name: "appsscript", type: "JSON", source: read(p) });
// what the projects hold now (after R59): the R59 files, with the R59 RepoSync
const r59Code = read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs").replace(/\n  \/\/ R60：右下角[^]*?: \(imgW - totalW\) \/ 2;/, "\n  const originX = (imgW - totalW) / 2;");
const jp = project("VFS_Jpgwm", [json("tools/gas/photo-watermark/appsscript.json"), gs("VFS_Jpgwm_Config", "// R59 設定"), gs("VFS_Jpgwm_Code", r59Code), gs("VFS_Jpgwm_RepoSync", OLD_SYNC)], "VFS_Jpgwm_RepoSync");
let err = jp.run("checkRepoUpdate");
let log = jp.logs.join("\n");
check("照片加浮水印 with the R59 RepoSync: check reads gas/ and lists Config, Code (the corner) and RepoSync as changed", err === null &&
  log.includes("【VFS_Jpgwm_Config】修改") && log.includes("【VFS_Jpgwm_Code】修改") && log.includes("【VFS_Jpgwm_RepoSync】修改") && !log.includes("將移除") && log.includes("+   // R60：右下角"), { err, log });
err = jp.run("applyRepoUpdate");
check("…apply: the project now holds the new files, its RepoSync is the one that reads tools/gas/; web app on the new version", err === null &&
  jp.state.files.find((f) => f.name === "VFS_Jpgwm_RepoSync")!.source === NEW_SYNC && jp.state.files.find((f) => f.name === "VFS_Jpgwm_Code")!.source === read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs") &&
  jp.state.deployment === 2, { err, log: jp.logs });
err = jp.run("checkRepoUpdate");
check("…next check (now with the new RepoSync, reading tools/gas/): 「和 repo 完全相同」", err === null && jp.logs.join("\n").includes("和 repo 完全相同"), { err, log: jp.logs });
const hc = project("VFS_Health", [json("tools/gas/health-check/appsscript.json"), gs("HealthCheck", read("tools/gas/health-check/HealthCheck.gs").replace("tools/gas/README.md", "gas/README.md")), gs("RepoSync", OLD_SYNC)], "RepoSync");
hc.run("checkRepoUpdate");
err = hc.run("applyRepoUpdate");
check("健康檢查 the same way: R59 RepoSync → new RepoSync → 「完全相同」; no deployment", err === null && hc.state.files.find((f) => f.name === "RepoSync")!.source === NEW_SYNC &&
  hc.run("checkRepoUpdate") === null && hc.logs.join("\n").includes("和 repo 完全相同") && hc.state.deployment === 0, hc.logs);

// ================================================================ 3. the date in the bottom-right corner
const cfgSrc = read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs");
check("Config: POSITION 'BOTTOM_RIGHT' and SIDE_MARGIN_RATIO 0.032 (same as the bottom margin)", cfgSrc.includes("POSITION: 'BOTTOM_RIGHT',") && cfgSrc.includes("SIDE_MARGIN_RATIO: 0.032,"));
const gas: any = vm.createContext({ console, Math, Date, JSON, Uint8Array, PropertiesService: { getScriptProperties: () => ({ getProperty: () => "" }) } });
vm.runInContext(cfgSrc + "\n" + read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs"), gas);
function inked(W: number, H: number, text: string) {
  gas.__img = new Uint8Array(W * H * 3).fill(128);
  vm.runInContext(`drawVectorDateWatermark_(__img, ${W}, ${H}, ${JSON.stringify(text)})`, gas);
  const img: Uint8Array = gas.__img;
  let minX = W, maxX = -1, minY = H, maxY = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 3; if (img[i] !== 128 || img[i + 1] !== 128 || img[i + 2] !== 128) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); } }
  return { minX, maxX, minY, maxY };
}
for (const [W, H] of [[2048, 1536], [1536, 2048], [400, 300]]) {
  const b = inked(W, H, "2026/12/22");
  const margin = Math.round(Math.min(W, H) * 0.032);
  check(`${W}×${H}: the date is in the bottom-right corner (about ${margin}px from the right and the bottom)`, b.minX > W / 2 && Math.abs((W - 1 - b.maxX) - margin) <= 12 && Math.abs((H - 1 - b.maxY) - margin) <= 12 && b.minY > H * 0.85, { b, margin });
}
vm.runInContext("CONFIG.WATERMARK.POSITION = 'BOTTOM_CENTER'", gas);
const c = inked(2048, 1536, "2026/12/22");
check("POSITION 'BOTTOM_CENTER' still gives the old centred date", Math.abs((c.minX + c.maxX) / 2 - 1024) <= 6, c);
vm.runInContext("CONFIG.WATERMARK.POSITION = 'BOTTOM_RIGHT'; delete CONFIG.WATERMARK.SIDE_MARGIN_RATIO", gas);
const d = inked(2048, 1536, "2026/12/22");
check("without SIDE_MARGIN_RATIO the bottom margin is used on the right too", Math.abs((2047 - d.maxX) - 49) <= 12, d);
check("a very long text never starts left of the picture", (() => { vm.runInContext("CONFIG.WATERMARK.SIDE_MARGIN_RATIO = 0.032", gas); return inked(200, 150, "2026/12/22 這是很長很長很長的文字").minX >= 0; })());

// ================================================================ 4. the local tool
const tool = read("tools/local-watermark-tool.html");
check("local tool 1.0.2 reads tools/gas/photo-watermark/VFS_Jpgwm_Config.gs; the old address still answers during the move",
  tool.includes("const TOOL_VERSION = '1.0.2';") && tool.includes("main/tools/gas/photo-watermark/VFS_Jpgwm_Config.gs'") && read("gas/VFS_Jpgwm_Config.gs") === cfgSrc);
check("local tool: knows POSITION and SIDE_MARGIN_RATIO (built-in and from the specification), shows the position", tool.includes("POSITION: 'BOTTOM_RIGHT',") && tool.includes("SIDE_MARGIN_RATIO: 0.032,") &&
  tool.includes("'WATERMARK.POSITION': (v) => v === 'BOTTOM_RIGHT' || v === 'BOTTOM_CENTER',") && tool.includes("['日期位置',"));
const script = tool.slice(tool.indexOf("<script>") + 8, tool.indexOf("// @@PURE-END"));
const t: any = vm.createContext({ console, Math, Date, JSON, Uint8Array, DataView, Map, Set, Number, String, Array, Object, Error });
vm.runInContext(script, t);
check("…a specification asking for 'TOP_LEFT' or a side margin of 2 is refused (defaults kept)", vm.runInContext(`JSON.stringify(sanitizeConfig({ WATERMARK: { POSITION: 'TOP_LEFT', SIDE_MARGIN_RATIO: 2 } }, DEFAULT_CONFIG))`, t) ===
  JSON.stringify({ config: JSON.parse(vm.runInContext("JSON.stringify(DEFAULT_CONFIG)", t)), rejected: ["WATERMARK.POSITION", "WATERMARK.SIDE_MARGIN_RATIO"] }));
check("…the build script and tests use the new folders", read("tools/local-watermark-tool-src/build-local-watermark-tool.mjs").includes('"tools/gas/photo-watermark/VFS_Jpgwm_Code.gs"') &&
  read("tools/local-watermark-tool-src/build-local-watermark-tool.mjs").includes('"tools/local-watermark-tool-src/local-watermark-tool.template.html"'));

// ================================================================ 5. docs and the commit messages
const handoff = read("docs/HANDOFF_PROMPT.md"), readme = read("README.md"), tr = read("tools/README.md"), ops = read("docs/OPERATIONS.md");
check("commit message rule written down: 「部分：做了什麼（Rxx）」, one commit per part", handoff.includes("<部分>：<這次做了什麼>（Rxx）") && handoff.includes("依部分分開 commit"));
check("README: the folder map (website at the root, tools/ for what runs in Google or on a computer)", readme.includes("## 資料夾") && readme.includes("tools/gas/") && readme.includes("tools/local-watermark-tool-src/"));
check("tools/README: what is here and where each part runs", tr.includes("gas/photo-watermark/") && tr.includes("gas/health-check/") && tr.includes("local-watermark-tool-src/"));
check("docs: D-101, OPERATIONS 第 37 節 (moving the two projects), TEST_RECORD §42, the corner in tools/gas/README",
  read("docs/DECISIONS.md").includes("| D-101 |") && read("docs/DECISIONS.md").includes("## D-101：") && ops.includes("## 37.") && read("docs/TEST_RECORD.md").includes("## 42. R60") &&
  read("tools/gas/README.md").includes("右下角"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED");
if (failures) process.exit(1);
