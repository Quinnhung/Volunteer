// R48 (2026-12-11, D-090): thumbnails of the uploader's own photos, made in the browser and kept on this phone for
// 7 days (src/thumbs.ts). The decoding and drawing need a real browser (TEST_RECORD section 31 on real phones); here:
// reading the JPEG/PNG header (size and EXIF orientation), the size guard, turning, the store's rules (kept under the
// upload ID, only the asked IDs, 7 days, 300 pictures, never throwing when the browser refuses storage), the
// one-at-a-time queue, and the page and docs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createThumbQueue, expiredIds, fitSize, forgetThumbs, imageInfo, keepThumbs, KEEP_MS, LARGE_EDGE, MAX_KEPT, MAX_PIXELS, needsTurn,
  pruneThumbs, THUMB_EDGE, thumbsFor, useThumbBackend, type ThumbBackend, type ThumbRecord,
} from "../src/thumbs";

let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");
const code = (file: string) => read(file).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

// ---------------------------------------------------------------- header reading
const u16 = (n: number, little = false) => little ? [n & 255, n >> 8] : [n >> 8, n & 255];
const u32 = (n: number, little = false) => little ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24] : [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
function jpeg(width: number, height: number, orientation: number | null, little = false, sof = 0xc0) {
  const out: number[] = [0xff, 0xd8];
  out.push(0xff, 0xe0, ...u16(16), 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0); // JFIF
  if (orientation !== null) {
    const tiff = [...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42, little), ...u32(8, little), ...u16(2, little),
      ...u16(0x010f, little), ...u16(2, little), ...u32(4, little), 0x41, 0x42, 0x43, 0, // Make "ABC"
      ...u16(0x0112, little), ...u16(3, little), ...u32(1, little), ...u16(orientation, little), 0, 0, ...u32(0, little)];
    const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    out.push(0xff, 0xe1, ...u16(body.length + 2), ...body);
  }
  out.push(0xff, 0xdb, ...u16(4), 0, 0); // a table before the frame
  out.push(0xff, 0xc4, ...u16(4), 0, 0); // DHT is not a frame
  out.push(0xff, sof, ...u16(17), 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
  out.push(0xff, 0xda, 0, 2);
  return new Uint8Array(out);
}
const png = (w: number, h: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...u32(w), ...u32(h), 8, 2, 0, 0, 0]);

const a = imageInfo(jpeg(4000, 3000, 6));
check("JPEG: width, height and EXIF orientation (big-endian) from the header", a?.width === 4000 && a?.height === 3000 && a?.orientation === 6, a);
const b = imageInfo(jpeg(4032, 3024, 8, true, 0xc2));
check("JPEG: little-endian EXIF and a progressive frame (C2); DHT is skipped", b?.width === 4032 && b?.height === 3024 && b?.orientation === 8, b);
check("JPEG without EXIF: orientation 1", imageInfo(jpeg(800, 600, null))?.orientation === 1);
check("PNG: width and height", JSON.stringify(imageInfo(png(1920, 1080))) === JSON.stringify({ width: 1920, height: 1080, orientation: 1 }));
check("not a picture, cut short, or a HEIC: null (decoding decides)", imageInfo(new Uint8Array([1, 2, 3, 4])) === null &&
  imageInfo(jpeg(4000, 3000, 6).slice(0, 30)) === null && imageInfo(new TextEncoder().encode("....ftypheic....")) === null);
// R51 (D-093): 250 MP when the browser shrinks while decoding, else the R48 50 MP (FULL_DECODE_MAX); see r51
check("size guard: " + MAX_PIXELS / 1e6 + " megapixels when shrinking while decoding (a 200 MP photo passes, a 300 MP one is skipped before decoding)",
  4000 * 3000 <= MAX_PIXELS && 16320 * 12240 <= MAX_PIXELS && 20000 * 15000 > MAX_PIXELS && read("src/thumbs.ts").includes("info.width * info.height > (shrink ? MAX_PIXELS : FULL_DECODE_MAX)"));
check("sizes: long edge " + THUMB_EDGE + " and " + LARGE_EDGE + ", never enlarged",
  JSON.stringify(fitSize(4000, 3000, THUMB_EDGE)) === JSON.stringify({ width: 240, height: 180 }) && JSON.stringify(fitSize(3000, 4000, LARGE_EDGE)) === JSON.stringify({ width: 600, height: 800 }) &&
  JSON.stringify(fitSize(200, 100, LARGE_EDGE)) === JSON.stringify({ width: 200, height: 100 }));
const info6 = { width: 4000, height: 3000, orientation: 6 };
check("turning: a browser that turned an orientation-6 photo (3000×4000) is left alone; one that did not (4000×3000) is turned",
  !needsTurn(info6, { width: 3000, height: 4000 }) && needsTurn(info6, { width: 4000, height: 3000 }) && !needsTurn({ ...info6, orientation: 1 }, { width: 4000, height: 3000 }));

// ---------------------------------------------------------------- the store
const NOW = Date.UTC(2026, 11, 11, 4);
const memory = new Map<string, ThumbRecord>();
let calls: string[] = [];
const mem: ThumbBackend = {
  async get(ids) { calls.push("get " + ids.join(",")); return ids.map(id => memory.get(id)).filter((r): r is ThumbRecord => Boolean(r)); },
  async put(record) { calls.push("put " + record.id); memory.set(record.id, record); },
  async remove(ids) { calls.push("remove " + ids.join(",")); for (const id of ids) memory.delete(id); },
  async list() { return [...memory.values()].map(r => ({ id: r.id, at: r.at })); },
};
useThumbBackend(mem);
const pic = (n: string) => ({ thumb: "data:image/jpeg;base64,T" + n, large: "data:image/jpeg;base64,L" + n });
check("kept under the upload ID", await keepThumbs("up1", pic("1"), NOW) && memory.get("up1")?.thumb === pic("1").thumb && memory.get("up1")?.at === NOW);
await keepThumbs("up2", pic("2"), NOW - KEEP_MS + 60_000);
memory.set("other", { id: "other", ...pic("x"), at: NOW });
calls = [];
const got = await thumbsFor(["up1", "up2", "up9"], NOW);
check("only the asked IDs (another account's pictures on this phone are never listed)", [...got.keys()].sort().join() === "up1,up2" && calls.join() === "get up1,up2,up9");
check("older than 7 days: not shown", (await thumbsFor(["up2"], NOW + 120_000)).size === 0 && (await thumbsFor(["up1"], NOW + KEEP_MS)).size === 1);
check("nothing asked: nothing read", (calls = [], (await thumbsFor([], NOW)).size === 0 && calls.length === 0));
check("cleared after 7 days", await pruneThumbs(NOW + 120_000) === 1 && !memory.has("up2") && memory.has("up1"));
const many = Array.from({ length: MAX_KEPT + 5 }, (_, i) => ({ id: "m" + i, at: NOW - i * 1000 }));
const gone = expiredIds([...many, { id: "old", at: NOW - KEEP_MS - 1 }], NOW);
check("more than " + MAX_KEPT + ": the oldest go first", gone.length === 6 && gone[0] === "old" && gone.slice(1).join() === "m300,m301,m302,m303,m304", gone);
check("saving clears too (old ones go when a new one is kept)", (memory.set("stale", { id: "stale", ...pic("s"), at: NOW - KEEP_MS - 5 }), await keepThumbs("up3", pic("3"), NOW), !memory.has("stale") && memory.has("up3")));
await forgetThumbs(["up3"]);
check("deleting the file here deletes its pictures", !memory.has("up3"));
check("signing out does not clear them (nothing in the app removes them on sign-out)", !code("src/App.tsx").includes("forgetThumbs") && !code("src/App.tsx").includes("vfs-thumbs"));
const broken: ThumbBackend = { get: async () => { throw new Error("x"); }, put: async () => { throw new Error("x"); }, remove: async () => { throw new Error("x"); }, list: async () => { throw new Error("x"); } };
useThumbBackend(broken);
check("storage refused (private browsing, LINE's browser): nothing throws, icons are shown",
  (await thumbsFor(["up1"], NOW)).size === 0 && await keepThumbs("up1", pic("1"), NOW) === false && await pruneThumbs(NOW) === 0 && (await forgetThumbs(["up1"]), true));
useThumbBackend(null);
check("no storage at all: nothing kept", await keepThumbs("up1", pic("1"), NOW) === false && (await thumbsFor(["up1"], NOW)).size === 0);
useThumbBackend(mem);

// ---------------------------------------------------------------- one at a time
const order: string[] = [];
let active = 0, most = 0;
const queue = createThumbQueue(async (_file, name) => {
  active += 1; most = Math.max(most, active); order.push("start " + name);
  await new Promise(resolve => setTimeout(resolve, 5));
  active -= 1;
  if (name === "bad.jpg") throw new Error("decode");
  return name === "none.heic" ? null : pic(name);
}, 1);
const results: Record<string, unknown> = {};
const fake = {} as File;
await new Promise<void>(resolve => {
  let left = 4;
  const done = (key: string) => (made: unknown) => { results[key] = made; if (--left === 0) resolve(); };
  for (const name of ["a.jpg", "b.jpg", "skip.jpg", "bad.jpg", "none.heic"]) queue.add(name, fake, name, done(name));
  queue.drop("skip.jpg");
});
check("thumbnails are made one at a time, in order; a cancelled file is skipped", most === 1 && order.join() === "start a.jpg,start b.jpg,start bad.jpg,start none.heic", order);
check("a photo that cannot be decoded (or HEIC elsewhere) gets an icon, not an error", results["bad.jpg"] === null && results["none.heic"] === null && (results["a.jpg"] as { thumb: string }).thumb.endsWith("a.jpg"));

// ---------------------------------------------------------------- the page
const thumbs = code("src/thumbs.ts"), upload = code("src/PhotoUpload.tsx"), list = code("src/UploadList.tsx");
// R49 (D-091) sends the small thumbnail to the Worker (KV, 7 days) and reads Drive previews; still data: only
check("pictures are data: URLs (the CSP is unchanged, no blob:); the only requests are R49's own thumbnail and preview addresses",
  [...thumbs.matchAll(/fetch\("([^"]+)"/g)].every(m => m[1].startsWith("/api/photos/")) && !thumbs.includes("createObjectURL") && thumbs.includes('toDataURL("image/jpeg"') && read("public/_headers").includes("img-src 'self' data:;") && !read("public/_headers").includes("blob:"));
check("decoding: createImageBitmap one photo at a time, closed after use; videos skipped",
  thumbs.includes("createImageBitmap(file") && thumbs.includes("bitmap.close()") && thumbs.includes("isPhoto(name)"));
check("upload page: thumbnails apart from the uploads, kept only after the upload finished, the cancelled one dropped",
  upload.includes("thumbQueue.current.add(task.key") && upload.includes('task.state !== "完成" || !task.id') && upload.includes("keepThumbs(task.id, made)") &&
  upload.includes("thumbQueue.current.drop(task.key)") && upload.includes("void pruneThumbs()"));
check("upload page: the parallel upload rules are unchanged (3 at a time, 1 video)", read("src/PhotoUpload.tsx").includes("export const PARALLEL = 3;") && upload.includes("nextTask(tasksRef.current, runningRef.current)"));
check("progress list: a small picture on the left, the file name on one line", upload.includes('className="upload-thumb"') && read("src/styles.css").includes(".photo-upload-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }"));
check("my files: a grid (3 a row on phones, 4–5 wider) of buttons named by file name and time, with the time in the corner",
  list.includes('className="thumb-grid"') && list.includes('aria-label={item.fileName + "，"') && list.includes('className="thumb-time"') &&
  read("src/styles.css").includes("grid-template-columns: repeat(3, minmax(0, 1fr))") && read("src/styles.css").includes("repeat(5, minmax(0, 1fr))"));
check("my files: the enlarged view has the picture, file name, time, size, number, and the delete button (not on the grid)",
  list.includes("function PhotoViewer") && list.includes('role="dialog"') && list.includes("<dt>檔名</dt>") && list.includes("<dt>識別碼</dt>") &&
  list.includes("deleteButton={deleteButton(viewing)}") && !/thumb-cell[\s\S]{0,600}deleteButton\(item\)/.test(list));
check("my files: deleting removes the pictures on this phone; only the own list reads them (admins' table unchanged)",
  list.includes("await forgetThumbs([item.id])") && list.includes("if (admin) return;") && list.includes("<th>檔名</th><th>上傳者</th>"));
check("search still works on the open dates (D-041), results in the grid", list.includes("state.items.filter(matches)") && list.includes("在展開的日期中搜尋檔名"));
// R49 (D-091) added the server side (worker/photos.ts); worker/index.ts still only routes
check("worker/index.ts has nothing of its own about thumbnails (R49's are in photos.ts)", !code("worker/index.ts").toLowerCase().includes("thumb"));

// ---------------------------------------------------------------- docs
const decisions = read("docs/DECISIONS.md");
check("docs: D-090 (the exception to R23), PRD, SECURITY, OPERATIONS, TEST_RECORD section 31",
  decisions.includes("## D-090") && decisions.includes("| D-090 |") && read("docs/PRD.md").includes("縮圖") && read("docs/SECURITY.md").includes("vfs-thumbs") &&
  read("docs/OPERATIONS.md").includes("## 30.") && read("docs/TEST_RECORD.md").includes("## 31.") && read("docs/TEST_RECORD.md").includes("| r48 |"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
