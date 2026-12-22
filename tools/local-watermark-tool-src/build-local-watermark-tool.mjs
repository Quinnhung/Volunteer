// R58 (2026-12-21, D-099): builds tools/local-watermark-tool.html from the template, copying the image and folder
// functions of tools/gas/photo-watermark/VFS_Jpgwm_Code.gs word for word, so the local tool draws the same date watermark and makes the same folder
// decisions as the online Apps Script. Run after changing tools/gas/photo-watermark/VFS_Jpgwm_Code.gs or the template:
//   node tools/local-watermark-tool-src/build-local-watermark-tool.mjs
// tests/r58 checks that the html still holds exactly these functions of tools/gas/photo-watermark/VFS_Jpgwm_Code.gs.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GAS_FUNCTIONS, functionSource } from "./gasCopy.mjs";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
{
  const code = readFileSync(join(root, "tools/gas/photo-watermark/VFS_Jpgwm_Code.gs"), "utf8").replace(/\r\n/g, "\n");
  const template = readFileSync(join(root, "tools/local-watermark-tool-src/local-watermark-tool.template.html"), "utf8");
  const body = GAS_FUNCTIONS.map((name) => "// 來源：tools/gas/photo-watermark/VFS_Jpgwm_Code.gs " + name + "\n" + functionSource(code, name)).join("\n\n");
  if (!template.includes("/*@@GAS_FUNCTIONS@@*/")) throw new Error("template has no /*@@GAS_FUNCTIONS@@*/");
  writeFileSync(join(root, "tools/local-watermark-tool.html"), template.replace("/*@@GAS_FUNCTIONS@@*/", () => body));
  console.log("tools/local-watermark-tool.html written (" + GAS_FUNCTIONS.length + " functions from tools/gas/photo-watermark/VFS_Jpgwm_Code.gs)");
}
