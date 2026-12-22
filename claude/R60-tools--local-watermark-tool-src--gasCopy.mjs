// R58 (D-099): which functions of tools/gas/photo-watermark/VFS_Jpgwm_Code.gs the local tool copies, and how one is cut out of the source text.
// Used by build-local-watermark-tool.mjs and tests/r58.test.ts.
export const GAS_FUNCTIONS = [
  "classifyFolderByName_", "buildNewMonthFolderName_", "computeTargetOutputDimensions_", "computeRequiredThumbLongEdge_",
  "centerCropAndResizeRgb_", "drawVectorDateWatermark_", "buildSegmentsFromPaths_", "distToSegment_", "clamp01_",
  "arcPts_", "getVectorGlyphMap_", "buildOutputFileName_", "extractDateFromText_",
];

/** the whole `function name(...) { ... }` of a source text (braces counted; strings and comments of these functions hold no braces that matter) */
export function functionSource(src, name) {
  const start = src.indexOf("function " + name + "(");
  if (start < 0) throw new Error("tools/gas/photo-watermark/VFS_Jpgwm_Code.gs has no function " + name);
  let i = src.indexOf("{", start), depth = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === "`") { const q = c; i++; while (i < src.length && src[i] !== q) { if (src[i] === "\\") i++; i++; } continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error("unbalanced braces in " + name);
}
