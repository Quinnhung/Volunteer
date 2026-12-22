// R58 (2026-12-21, D-099): the local photo tool (tools/local-watermark-tool.html). Its image and folder functions are
// copied word for word from tools/gas/photo-watermark/VFS_Jpgwm_Code.gs, so the date watermark, the output size and the folder decisions are the same
// as online. Here both are run side by side in Node: the same inputs must give the same bytes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vm from "node:vm";
import { GAS_FUNCTIONS, functionSource } from "../tools/local-watermark-tool-src/gasCopy.mjs";

const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 600))); if (!c) failures++; };

const html = read("tools/local-watermark-tool.html");
const template = read("tools/local-watermark-tool-src/local-watermark-tool.template.html");
const code = read("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs").replace(/\r\n/g, "\n");

// ================================================================ 1. the copy is word for word and up to date
for (const name of GAS_FUNCTIONS) check("same as tools/gas/photo-watermark/VFS_Jpgwm_Code.gs: " + name, html.includes(functionSource(code, name)));
const rebuilt = template.replace("/*@@GAS_FUNCTIONS@@*/", () => GAS_FUNCTIONS.map((n) => "// 來源：tools/gas/photo-watermark/VFS_Jpgwm_Code.gs " + n + "\n" + functionSource(code, n)).join("\n\n"));
check("tools/local-watermark-tool.html is the built template (run node tools/local-watermark-tool-src/build-local-watermark-tool.mjs after changing either)", rebuilt === html);

// ================================================================ 2. run both
const gas: any = vm.createContext({ console, Math, Date, JSON, Uint8Array, PropertiesService: { getScriptProperties: () => ({ getProperty: () => "" }) } });
vm.runInContext(read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs") + "\n" + code, gas);
const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("// @@PURE-END"));
const tool: any = vm.createContext({ console, Math, Date, JSON, Uint8Array, DataView, Map, Set, Number, String, Array, Object, Error });
vm.runInContext(script, tool);
const T = (expr: string) => vm.runInContext(expr, tool);
const G = (expr: string) => vm.runInContext(expr, gas);

const gasConfig = G("JSON.stringify({ MONTH_ARCHIVE: CONFIG.MONTH_ARCHIVE, WM_SUBFOLDER_NAME: CONFIG.WM_SUBFOLDER_NAME, OUTPUT_SUFFIX: CONFIG.OUTPUT_SUFFIX, OUTPUT_FORMAT: CONFIG.OUTPUT_FORMAT, TARGET_SHORT_EDGE: CONFIG.TARGET_SHORT_EDGE, TARGET_LONG_EDGE: CONFIG.TARGET_LONG_EDGE, WATERMARK: CONFIG.WATERMARK })");
check("DEFAULT_CONFIG has the values of tools/gas/photo-watermark/VFS_Jpgwm_Config.gs (no folder ID, no secret)", T("JSON.stringify(DEFAULT_CONFIG)") === gasConfig, { tool: T("JSON.stringify(DEFAULT_CONFIG)"), gas: gasConfig });

const names = ["2026-09-15", "20260915", "2026.09.15", "2026年09月15日", "活動_2026-09-15_淨灘", "115-09-15", "115.09.15 環境日", "2026-09", "專案_2026-11_結案", "2026年9月",
  "202609", "活動_202611_照片", "115-09", "115年9月", "手機匯入", "2026-13-01", "2026-02-31", "12026-09-15", "IMG_20260915_1234", "", "2026-12-21 (2)"];
const cls = (ctx: (e: string) => any) => names.map((n) => ctx("JSON.stringify(classifyFolderByName_(" + JSON.stringify(n) + "))")).join("\n");
check("folder names: same date／month／other as online (" + names.length + " names)", cls(T) === cls(G));
const sizes = [[4000, 3000], [3000, 4000], [4032, 3024], [1600, 1200], [1200, 1600], [1000, 800], [900, 1200], [2048, 1536], [1536, 2048], [1800, 1200], [5000, 1000], [600, 5000], [100, 75], [3, 2], [12000, 9000]];
const dims = (ctx: (e: string) => any) => sizes.map(([w, h]) => ctx(`JSON.stringify([computeTargetOutputDimensions_(${w}, ${h}), computeRequiredThumbLongEdge_(${w}, ${h})])`)).join();
check("output size and working size: same as online (" + sizes.length + " sizes; never enlarged)", dims(T) === dims(G));
check("…examples: 4000×3000 → 2048×1536; 1200×1600 → 1200×1600; 1000×800 → 1000×750; 3024×4032 → 1536×2048",
  T("JSON.stringify([computeTargetOutputDimensions_(4000,3000), computeTargetOutputDimensions_(1200,1600), computeTargetOutputDimensions_(1000,800), computeTargetOutputDimensions_(3024,4032)])") ===
  '[{"outW":2048,"outH":1536},{"outW":1200,"outH":1600},{"outW":1000,"outH":750},{"outW":1536,"outH":2048}]');

// the same pixels in, the same pixels out (crop and resize, then the date)
let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
const cases: Array<[number, number, number, number, string]> = [[400, 300, 400, 300, "2026/12/20"], [640, 480, 400, 300, "2026/12/21"], [300, 400, 240, 320, "2026/11/02"], [2100, 1500, 2048, 1536, "2026/10/05"], [120, 90, 120, 90, "活動-1"]];
let sameAll = true;
for (const [inW, inH, outW, outH, text] of cases) {
  const src = Array.from({ length: inW * inH * 3 }, () => rnd() & 255);
  const run = (ctx: any) => {
    ctx.__src = Uint8Array.from(src);
    return vm.runInContext(`(() => { const out = centerCropAndResizeRgb_(__src, ${inW}, ${inH}, ${outW}, ${outH}); drawVectorDateWatermark_(out, ${outW}, ${outH}, ${JSON.stringify(text)}); return out; })()`, ctx) as Uint8Array;
  };
  const a = run(tool), b = run(gas);
  const same = a.length === b.length && a.every((v, k) => v === b[k]);
  if (!same) sameAll = false;
  check(`pixels: ${inW}×${inH} → ${outW}×${outH} with 「${text}」 — every byte the same as online`, same);
}
check("…and the date really is drawn (white text over a black frame near the bottom middle)", (() => {
  tool.__flat = new Uint8Array(400 * 300 * 3).fill(128);
  vm.runInContext("drawVectorDateWatermark_(__flat, 400, 300, '2026/12/20')", tool);
  const f: Uint8Array = tool.__flat;
  let white = 0, dark = 0, topTouched = 0;
  for (let y = 0; y < 300; y++) for (let x = 0; x < 400; x++) { const v = f[(y * 400 + x) * 3]; if (v > 240) { white++; if (y < 200) topTouched++; } if (v < 40) dark++; }
  return white > 100 && dark > 100 && topTouched === 0;
})());
check("file names: IMG.jpg → IMG_wm.jpg, a.b.png → a.b_wm.jpg; with PNG output → .png (same as online)", (() => {
  const both = (fmt: string) => [T, G].map((ctx) => { ctx(`CONFIG.OUTPUT_FORMAT = '${fmt}'`); return ["IMG.jpg", "a.b.png", "noext"].map((n) => ctx(`buildOutputFileName_(${JSON.stringify(n)})`)).join(); });
  const jpg = both("JPG"), png = both("PNG");
  T("CONFIG.OUTPUT_FORMAT = 'JPG'"); G("CONFIG.OUTPUT_FORMAT = 'JPG'");
  return jpg[0] === jpg[1] && png[0] === png[1] && jpg[0] === "IMG_wm.jpg,a.b_wm.jpg,noext_wm.jpg" && png[0] === "IMG_wm.png,a.b_wm.png,noext_wm.png";
})());
check("new month folder name with prefix and suffix: same as online", (() => {
  T("CONFIG.MONTH_ARCHIVE.MONTH_PREFIX = '專案_'; CONFIG.MONTH_ARCHIVE.MONTH_SUFFIX = '_歸檔'");
  const r = T("buildNewMonthFolderName_('2026-09')");
  T("CONFIG = JSON.parse(JSON.stringify(DEFAULT_CONFIG))");
  return r === "專案_2026-09_歸檔" && G("buildNewMonthFolderName_('2026-09')") === "2026-09";
})());

// ================================================================ 3. the specification from the internet
const parsed = T(`JSON.stringify(sanitizeConfig(parseRemoteConfig(${JSON.stringify(read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs"))}), DEFAULT_CONFIG))`);
check("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs as it is in the repo: read without running it (getters skipped); every field accepted", parsed === JSON.stringify({ config: JSON.parse(gasConfig), rejected: [] }), parsed);
const changed = read("tools/gas/photo-watermark/VFS_Jpgwm_Config.gs").replace("WM_SUBFOLDER_NAME: '已加水印_WM'", "WM_SUBFOLDER_NAME: '浮水印'").replace("HEIGHT_RATIO: 0.028", "HEIGHT_RATIO: 0.04");
check("…a changed value online is used", T(`(() => { const c = sanitizeConfig(parseRemoteConfig(${JSON.stringify(changed)}), DEFAULT_CONFIG).config; return c.WM_SUBFOLDER_NAME + '|' + c.WATERMARK.HEIGHT_RATIO; })()`) === "浮水印|0.04");
check("JSON is accepted too (flat, or inside {\"CONFIG\": …})",
  T(`sanitizeConfig(parseRemoteConfig('{"OUTPUT_SUFFIX":"_dated","WATERMARK":{"MIN_FONT_PX":20}}'), DEFAULT_CONFIG).config.OUTPUT_SUFFIX`) === "_dated" &&
  T(`sanitizeConfig(parseRemoteConfig('{"CONFIG":{"WATERMARK":{"MIN_FONT_PX":20}}}'), DEFAULT_CONFIG).config.WATERMARK.MIN_FONT_PX`) === 20);
const bad = T(`JSON.stringify(sanitizeConfig({ WM_SUBFOLDER_NAME: '../外面', OUTPUT_SUFFIX: '', OUTPUT_FORMAT: 'GIF', TARGET_SHORT_EDGE: 3000, TARGET_LONG_EDGE: 2000,
  MONTH_ARCHIVE: { ENABLED: 'yes', MONTH_PREFIX: 'a/b' }, WATERMARK: { HEIGHT_RATIO: 5, TEXT_RGB: [255, 255], OUTLINE_OPACITY: -1 } }, DEFAULT_CONFIG))`);
check("unreasonable values are refused one by one (the default stays): path characters, empty suffix, format, sizes, colours", (() => {
  const r = JSON.parse(bad);
  return r.config.WM_SUBFOLDER_NAME === "已加水印_WM" && r.config.OUTPUT_SUFFIX === "_wm" && r.config.OUTPUT_FORMAT === "JPG" && r.config.TARGET_SHORT_EDGE === 1536 && r.config.TARGET_LONG_EDGE === 2048 &&
    r.config.MONTH_ARCHIVE.ENABLED === true && r.config.MONTH_ARCHIVE.MONTH_PREFIX === "" && r.config.WATERMARK.HEIGHT_RATIO === 0.028 && r.rejected.length === 9;
})(), bad);
check("a page that is not a specification is an error (then the cached or built-in one is used)", (() => { try { T("parseRemoteConfig('<html>404</html>')"); return false; } catch { return true; } })() &&
  (() => { try { T("parseRemoteConfig('const CONFIG = { A: `${x}` }')"); return false; } catch { return true; } })());
check("…the code inside a getter is never run", T("JSON.stringify(parseRemoteConfig('const CONFIG = { get ROOT_FOLDER_ID() { throw new Error(\"ran\"); }, OUTPUT_SUFFIX: \\'_x\\' }'))") === '{"OUTPUT_SUFFIX":"_x"}');
check("local changes: JPG quality 0.5–1, month prefix／suffix; nothing else", T(`JSON.stringify((() => { const r = applyOverrides(DEFAULT_CONFIG, { quality: 0.8, monthPrefix: 'P_', monthSuffix: '_S', WM_SUBFOLDER_NAME: 'x' }); return [r.quality, r.config.MONTH_ARCHIVE.MONTH_PREFIX, r.config.MONTH_ARCHIVE.MONTH_SUFFIX, r.config.WM_SUBFOLDER_NAME]; })())`) === '[0.8,"P_","_S","已加水印_WM"]' &&
  T("applyOverrides(DEFAULT_CONFIG, { quality: 0.2 }).quality") === 0.92 && T("applyOverrides(DEFAULT_CONFIG, null).quality") === 0.92);

// ================================================================ 4. self-update
check("version: read from the html; 1.0.10 > 1.0.9 > 1.0.0", T("versionInHtml(" + JSON.stringify(html) + ")") === T("TOOL_VERSION") && /^\d+\.\d+\.\d+$/.test(T("TOOL_VERSION")) &&
  T("compareVersions('1.0.10', '1.0.9')") > 0 && T("compareVersions('1.0.9', '1.0.0')") > 0 && T("compareVersions('1.0.0', '1.0.0')") === 0 && T("compareVersions('0.9.9', '1.0.0')") < 0 && T("versionInHtml('<html>')") === null);
check("addresses: the public repo's tools/gas/photo-watermark/VFS_Jpgwm_Config.gs and this file on main; heic2any 0.0.4 next to the file, then the CDN",
  T("REMOTE_CONFIG_URL") === "https://raw.githubusercontent.com/Quinnhung/Volunteer/main/tools/gas/photo-watermark/VFS_Jpgwm_Config.gs" &&
  T("REMOTE_TOOL_HTML_URL") === "https://raw.githubusercontent.com/Quinnhung/Volunteer/main/tools/local-watermark-tool.html" &&
  T("HEIC_LIB_LOCAL_FILE") === "heic2any.min.js" && T("HEIC_LIB_CDN_URL") === "https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js");
check("the tool knows nothing secret: no folder ID, no webhook secret, no Apps Script address; runs no downloaded code (no eval)",
  !/ROOT_FOLDER_ID|WEBHOOK_TOKEN|script\.google\.com/.test(template) && !/\beval\(|new Function\(/.test(html));
check("update: save over the file (showSaveFilePicker), otherwise download; a cancel changes nothing",
  html.includes("window.showSaveFilePicker({ suggestedName: 'local-watermark-tool.html'") && html.includes("a.download = 'local-watermark-tool.html'") && html.includes("if (e && e.name === 'AbortError') return;"));

// ================================================================ 5. what a folder needs
const plan = T(`JSON.stringify(planFolder(['IMG_A.jpg', 'IMG_B.JPEG', 'C.png', 'X.jpg', 'X.png', 'D.webp', 'H.HEIC', 'h2.heif', 'notes.txt', 'G.gif'], ['IMG_A_wm.jpg']))`);
check("folder plan: done ones skipped, HEIC counted, two photos with one output name reported", plan === JSON.stringify({
  pending: [{ name: "C.png", out: "C_wm.jpg" }, { name: "D.webp", out: "D_wm.jpg" }, { name: "IMG_B.JPEG", out: "IMG_B_wm.jpg" }, { name: "X.jpg", out: "X_wm.jpg" }],
  skipped: ["IMG_A.jpg"], clashes: [{ name: "X.png", out: "X_wm.jpg", with: "X.jpg" }], heic: 2 }), plan);
check("orphans: only 「name_wm.jpg／.png」 whose photo is gone; a HEIC or any photo with that name keeps it; other files untouched",
  T(`JSON.stringify(orphanWatermarks(['A.jpg', 'B.HEIC', 'C.png'], ['A_wm.jpg', 'B_wm.jpg', 'C_wm.png', 'OLD_wm.jpg', 'OLD2_wm.png', '說明.txt', '_wm.jpg', 'Z.jpg', 'Y_wm.webp']))`) === '["OLD_wm.jpg","OLD2_wm.png"]');
check("watermark text: folder date first; otherwise the photo's date, then the file's date; or the folder name if not allowed", (() => {
  const ms = new Date(2026, 11, 3, 10).getTime();
  const r = [T(`JSON.stringify(watermarkTextFor('2026-12-20 淨灘', '2026-01-01', ${ms}))`), T(`JSON.stringify(watermarkTextFor('無日期活動', '2026-10-05', ${ms}))`), T(`JSON.stringify(watermarkTextFor('無日期活動', null, ${ms}))`)];
  T("CONFIG.WATERMARK.FALLBACK_TO_FILE_DATE = false");
  r.push(T(`JSON.stringify(watermarkTextFor('無日期活動', '2026-10-05', ${ms}))`));
  T("CONFIG = JSON.parse(JSON.stringify(DEFAULT_CONFIG))");
  return r.join("|") === '{"text":"2026/12/20","from":"folder"}|{"text":"2026/10/05","from":"exif"}|{"text":"2026/12/03","from":"modified"}|{"text":"無日期活動","from":"name"}';
})());
check("HEIC: already in a date folder → same folder; otherwise a subfolder named by the photo's date (or the file's date)", (() => {
  const ms = new Date(2026, 10, 9, 12).getTime();
  return T(`JSON.stringify([heicTarget('2026-12-20', false, '2026-12-01', 0), heicTarget('手機匯入', false, '2026-11-30', 0), heicTarget('照片', true, '2026-12-18', 0), heicTarget('2026-12', false, null, ${ms}), heicTarget('2026-12-20', true, '2026-12-18', 0)])`) ===
    '[{"sub":"","date":"","from":"folder"},{"sub":"2026-11-30","date":"2026-11-30","from":"exif"},{"sub":"2026-12-18","date":"2026-12-18","from":"exif"},{"sub":"2026-11-09","date":"2026-11-09","from":"modified"},{"sub":"2026-12-18","date":"2026-12-18","from":"exif"}]';
})());
check("month tidy-up plan (R50): root date folders into the first month folder of that month, or a new one; others and the WM／HEIC folders stay",
  T(`JSON.stringify(archivePlan(['2026-12', 'VIP_2026-12_結案', '2026-12-19', '115-11-02 環境日', '手機匯入', '已加水印_WM', '原始檔_HEIC', '2026-11-30']))`) ===
  JSON.stringify([{ name: "115-11-02 環境日", monthKey: "2026-11", month: "2026-11", create: true }, { name: "2026-11-30", monthKey: "2026-11", month: "2026-11", create: true }, { name: "2026-12-19", monthKey: "2026-12", month: "2026-12", create: false }]));

// ================================================================ 6. dates inside photos
function tiff(date: string, le: boolean): number[] {
  const b: number[] = [];
  const u16 = (v: number) => (le ? b.push(v & 255, v >> 8) : b.push(v >> 8, v & 255));
  const u32 = (v: number) => (le ? b.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24) : b.push(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255));
  b.push(...(le ? [0x49, 0x49] : [0x4d, 0x4d])); u16(42); u32(8);
  u16(1); u16(0x8769); u16(4); u32(1); u32(26); u32(0); // IFD0 at 8: one entry → Exif IFD at 26
  u16(1); u16(0x9003); u16(2); u32(20); u32(44); u32(0); // Exif IFD at 26: DateTimeOriginal at 44
  for (const ch of date) b.push(ch.charCodeAt(0)); b.push(0);
  return b;
}
function jpeg(date: string, le: boolean) {
  const t = tiff(date, le);
  const app1 = [0x45, 0x78, 0x69, 0x66, 0, 0, ...t];
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xe1, (app1.length + 2) >> 8, (app1.length + 2) & 255, ...app1, 0xff, 0xda, 0, 2]).buffer;
}
tool.__buf = jpeg("2026:10:05 09:12:00", false);
check("JPEG: the date taken (big-endian EXIF)", T("jpegExifDate(__buf)") === "2026-10-05");
tool.__buf = jpeg("2025:01:31 23:59:59", true);
check("JPEG: the date taken (little-endian EXIF)", T("jpegExifDate(__buf)") === "2025-01-31");
tool.__buf = jpeg("0000:00:00 00:00:00", true);
check("JPEG: an empty date is no date; not a JPEG → null", T("jpegExifDate(__buf)") === null && T("jpegExifDate(new Uint8Array([1,2,3,4]).buffer)") === null);
function box(type: string, body: number[]) { const n = body.length + 8; return [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, ...[...type].map((c) => c.charCodeAt(0)), ...body]; }
function heic(date: string, exifAt: "after" | "missing") {
  const infe = (id: number, t: string) => box("infe", [2, 0, 0, 0, id >> 8, id & 255, 0, 0, ...[...t].map((c) => c.charCodeAt(0)), 0]);
  const iinf = box("iinf", [0, 0, 0, 0, 0, 2, ...infe(1, "hvc1"), ...(exifAt === "missing" ? infe(2, "mime") : infe(2, "Exif"))]);
  const exif = [0, 0, 0, 6, 0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff(date, false)];
  const ilocFor = (exifOffset: number) => box("iloc", [0, 0, 0, 0, 0x44, 0x00, 0, 2, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 1,
    exifOffset >>> 24, (exifOffset >> 16) & 255, (exifOffset >> 8) & 255, exifOffset & 255, 0, 0, 0, exif.length]);
  const ftyp = box("ftyp", [..."heic".split("").map((c) => c.charCodeAt(0)), 0, 0, 0, 0]);
  const metaLen = box("meta", [0, 0, 0, 0, ...iinf, ...ilocFor(0)]).length;
  const offset = ftyp.length + metaLen;
  return Uint8Array.from([...ftyp, ...box("meta", [0, 0, 0, 0, ...iinf, ...ilocFor(offset)]), ...exif]).buffer;
}
tool.__buf = heic("2026:11:30 14:00:00", "after");
check("HEIC: the date taken (meta → iinf Exif item → iloc → EXIF)", T("heicExifDate(__buf)") === "2026-11-30");
tool.__buf = heic("2026:11:30 14:00:00", "missing");
check("HEIC without an Exif item, or not a HEIC: null (then the file's date)", T("heicExifDate(__buf)") === null && T("heicExifDate(new Uint8Array(40).buffer)") === null);

// ================================================================ 7. the page
check("page: three tabs (裁切與日期加水印, HEIC 批次轉 JPG, 規格檢視與進階設定), progress, pause, stop, preview, log",
  ["① 裁切與日期加水印", "② HEIC 批次轉 JPG", "③ 規格檢視與進階設定", 'id="wm-bar"', 'id="wm-pause"', 'id="wm-stop"', 'id="wm-preview"', 'id="wm-log"', 'id="heic-bar"', 'id="heic-to-wm"', 'id="wm-archive-only"'].every((s) => html.includes(s)));
check("orphans are moved to 「已移除」, never deleted; ticked by default", html.includes("const ORPHAN_FOLDER = '已移除';") && html.includes('<input type="checkbox" id="wm-orphans" checked>') &&
  /orphans[^]*?moveFile\(wmDir, o, bin, await freeName\(bin, o\)\)/.test(html));
check("month tidy-up: same name → not moved, not merged; copying is checked (names and sizes) before the old folder is removed; a failed copy is removed and the original kept",
  html.includes("if (await hasEntry(month, p.name)) {") && /await copyFolder\(src, dst\);\s*if \(!\(await sameContent\(src, dst\)\)\) throw new Error\('複製後內容不符'\);\s*await rootHandle\.removeEntry\(p\.name, \{ recursive: true \}\);/.test(html) &&
  html.includes("try { await month.removeEntry(p.name, { recursive: true }); } catch (_) { /* */ }"));
check("HEIC: three choices (backup default, keep, delete after the jpg is written and not empty); existing jpg skipped",
  html.includes('<option value="backup">移入「原始檔_HEIC」子資料夾備份（建議）</option>') && html.includes("if (check.size > 0) { await j.folder.handle.removeEntry(j.name); s.deleted++; }") &&
  html.includes("if (await hasEntry(outDir, jpgName)) { s.skipped++;"));
check("every written file is read back and its size compared", html.includes("if (written.size !== blob.size) throw new Error('寫入後大小不符"));
check("offline: the last good specification (localStorage), else the built-in one", html.includes("const cached = store.get(KEY_REMOTE);") && html.includes("configSource = 'default';"));

// ================================================================ 8. docs
const decisions = read("docs/DECISIONS.md"), ops = read("docs/OPERATIONS.md");
check("docs: D-099, OPERATIONS 第 35 節 (how to use, offline HEIC, updating), tools/README, TEST_RECORD §40",
  decisions.includes("| D-099 |") && decisions.includes("## D-099：") && ops.includes("## 35.") && ops.includes("heic2any.min.js") && read("tools/local-watermark-tool-src/README.md").includes("build-local-watermark-tool.mjs") &&
  read("docs/TEST_RECORD.md").includes("## 40. R58"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED");
if (failures) process.exit(1);
