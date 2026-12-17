// R48 (2026-12-11, D-090): thumbnails of the uploader's own photos, made in the browser and kept on this phone for
// 7 days. Nothing goes to the server: the original file is uploaded exactly as before (no compression), and the
// Worker, Firestore and Drive see no extra calls. This is the one exception to R23's "nothing is kept on the phone":
// only the uploader's own photos, at most 7 days and MAX_KEPT pictures.
// - Each photo gets a thumbnail (long edge THUMB_EDGE) for the grid and a larger picture (LARGE_EDGE) for the
//   enlarged view, both JPEG data: URLs (the site's CSP allows img-src data:, not blob:; data: strings also avoid
//   storing Blobs, which older iOS IndexedDB handles badly).
// - They are stored under the upload record ID (photoUploads/{id}); "我上傳的檔案" only lists the signed-in person's
//   own uploads, so someone else signing in on the same phone never matches them. Signing out does not clear them
//   (decided 2026-12-11: a mistaken sign-out should not lose them); they go after KEEP_DAYS, when more than MAX_KEPT,
//   or when the file is deleted here.
// - Photos are decoded one at a time with a pause in between, and very large photos (over MAX_PIXELS, read from the
//   JPEG/PNG header before decoding) are skipped: a decoded photo takes width × height × 4 bytes, and a phone tab that
//   runs out of memory reloads the whole page (uploads then resume, R33, but it is disruptive).
// - Videos, HEIC on browsers that cannot decode it, broken files, private browsing or LINE's browser refusing storage:
//   the grid shows an icon instead; no error is shown.
// R49 (2026-12-17, D-091): the uploader's other devices. After an upload the small thumbnail (not the larger picture)
// is also sent to the Worker, which keeps it in Workers KV for 7 days (createThumbSync: a few at a time, or after a
// short pause, and right away when the page is hidden). Another phone or computer of the same person that lists the
// file without a thumbnail asks for that date's thumbnails once (fillThumbs keeps them here too). An enlarged picture
// missing here is fetched once from Drive's own preview through the Worker (loadPreview, about 800 px) and kept as
// `large`. Records made that way may have an empty `thumb` or `large` ("" = not available here).
// R51 (2026-12-17, D-093): (1) photos are decoded already shrunk to LARGE_EDGE when the browser can (createImageBitmap
// with resizeWidth; probed once), so phones with 50–200 megapixel cameras get thumbnails too without holding the
// whole photo in memory (up to MAX_PIXELS; browsers that cannot shrink while decoding keep the old FULL_DECODE_MAX).
// The uploaded file is still the untouched original. (2) A photo or video still without a thumbnail after KV gets one
// from Drive's own small preview, a date at a time (loadDriveThumbs → /api/photos/mine/drive-thumbs); the Worker also
// keeps those in KV for the next device.

export const THUMB_EDGE = 240;
export const LARGE_EDGE = 800;
export const KEEP_DAYS = 7;
export const KEEP_MS = KEEP_DAYS * 86400_000;
export const MAX_KEPT = 300;
/** R51: largest photo (from its header) a thumbnail is made of when the browser shrinks while decoding */
export const MAX_PIXELS = 250_000_000;
/** the R48 limit, still used by browsers that can only decode the whole photo */
export const FULL_DECODE_MAX = 50_000_000;
/** pause after each photo so an older phone stays responsive (uploads run meanwhile) */
export const PAUSE_MS = 120;

/** thumb / large: JPEG data: URLs, "" when not available on this device (R49); at: upload time (ms) */
export type ThumbRecord = { id: string; thumb: string; large: string; at: number };
export type Thumbs = { thumb: string; large: string };

/** Where the pictures are kept. The browser uses IndexedDB; tests replace it with useThumbBackend. */
export type ThumbBackend = {
  get(ids: string[]): Promise<ThumbRecord[]>;
  put(record: ThumbRecord): Promise<void>;
  remove(ids: string[]): Promise<void>;
  /** id and time of every record (for clearing old ones) */
  list(): Promise<Array<{ id: string; at: number }>>;
};

// ---------------------------------------------------------------- the store (logic, testable)

let backend: ThumbBackend | null | undefined;
/** tests (and browsers without IndexedDB): set the backend; null = nothing is kept */
export function useThumbBackend(next: ThumbBackend | null): void { backend = next; }
function store(): ThumbBackend | null {
  if (backend === undefined) backend = indexedDbBackend();
  return backend;
}

/** Thumbnails for these upload IDs that are not older than KEEP_DAYS (others are left out). Never throws. */
export async function thumbsFor(ids: string[], now = Date.now()): Promise<Map<string, ThumbRecord>> {
  const result = new Map<string, ThumbRecord>();
  const db = store();
  if (!db || ids.length === 0) return result;
  try {
    for (const record of await db.get([...new Set(ids)])) if (now - record.at <= KEEP_MS) result.set(record.id, record);
  } catch { /* storage refused: icons are shown */ }
  return result;
}

/** Keeps the pictures of a finished upload, then clears old ones. Never throws. */
export async function keepThumbs(id: string, thumbs: Thumbs, now = Date.now()): Promise<boolean> {
  const db = store();
  if (!db || !id) return false;
  try {
    await db.put({ id, thumb: thumbs.thumb, large: thumbs.large, at: now });
  } catch { return false; }
  await pruneThumbs(now);
  return true;
}

/**
 * R49: pictures from the server (KV thumbnails, Drive previews) kept with what is already here — a non-empty picture
 * is never replaced by an empty one. `at` is the upload time, so they expire 7 days after the upload. Never throws.
 */
export async function fillThumbs(records: Array<{ id: string; thumb?: string; large?: string; at: number }>, now = Date.now()): Promise<ThumbRecord[]> {
  const fresh = records.filter(record => record.id && now - record.at <= KEEP_MS);
  const merged: ThumbRecord[] = [];
  const db = store();
  let have = new Map<string, ThumbRecord>();
  if (db && fresh.length) { try { have = new Map((await db.get(fresh.map(record => record.id))).map(record => [record.id, record])); } catch { /* not kept */ } }
  for (const record of fresh) {
    const old = have.get(record.id);
    merged.push({ id: record.id, thumb: old?.thumb || record.thumb || "", large: old?.large || record.large || "", at: old?.at ?? record.at });
  }
  if (db && merged.length) {
    try { for (const record of merged) await db.put(record); } catch { /* not kept: still shown this time */ }
    await pruneThumbs(now);
  }
  return merged;
}

/** The file was deleted here: its pictures go too. Never throws. */
export async function forgetThumbs(ids: string[]): Promise<void> {
  const db = store();
  if (!db || ids.length === 0) return;
  try { await db.remove(ids); } catch { /* nothing to remove */ }
}

/** Which IDs to remove: older than KEEP_DAYS, then the oldest beyond MAX_KEPT. */
export function expiredIds(records: Array<{ id: string; at: number }>, now: number, max = MAX_KEPT): string[] {
  const old = records.filter(record => !(now - record.at <= KEEP_MS)).map(record => record.id);
  const fresh = records.filter(record => now - record.at <= KEEP_MS).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  return [...old, ...fresh.slice(max).map(record => record.id)];
}

/** Clears pictures older than KEEP_DAYS and beyond MAX_KEPT (run when the upload page opens and after each save). */
export async function pruneThumbs(now = Date.now()): Promise<number> {
  const db = store();
  if (!db) return 0;
  try {
    const ids = expiredIds(await db.list(), now);
    if (ids.length) await db.remove(ids);
    return ids.length;
  } catch { return 0; }
}

// ---------------------------------------------------------------- IndexedDB

const DB_NAME = "vfs-thumbs";
const STORE = "thumbs";
function indexedDbBackend(): ThumbBackend | null {
  if (typeof indexedDB === "undefined") return null;
  let opening: Promise<IDBDatabase> | null = null;
  const open = () => opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(DB_NAME, 1); } catch (error) { reject(error); return; }
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "id" }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("blocked"));
  }).catch(error => { opening = null; throw error; });
  const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  const ask = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return {
    async get(ids) {
      const tx = (await open()).transaction(STORE, "readonly");
      const found = await Promise.all(ids.map(id => ask(tx.objectStore(STORE).get(id) as IDBRequest<ThumbRecord | undefined>)));
      return found.filter((record): record is ThumbRecord => Boolean(record && typeof record.thumb === "string"));
    },
    async put(record) {
      const tx = (await open()).transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(record);
      await done(tx);
    },
    async remove(ids) {
      const tx = (await open()).transaction(STORE, "readwrite");
      for (const id of ids) tx.objectStore(STORE).delete(id);
      await done(tx);
    },
    async list() {
      const tx = (await open()).transaction(STORE, "readonly");
      const out: Array<{ id: string; at: number }> = [];
      await new Promise<void>((resolve, reject) => {
        const cursor = tx.objectStore(STORE).openCursor();
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c) { resolve(); return; }
          const value = c.value as ThumbRecord;
          out.push({ id: value.id, at: Number(value.at) || 0 });
          c.continue();
        };
        cursor.onerror = () => reject(cursor.error);
      });
      return out;
    },
  };
}

// ---------------------------------------------------------------- reading the header (before decoding)

export type ImageInfo = { width: number; height: number; orientation: number };

/** Width, height and EXIF orientation from the first bytes of a JPEG or PNG; null when not found. */
export function imageInfo(bytes: Uint8Array): ImageInfo | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20), orientation: 1 };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let orientation = 1;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = view.getUint16(at + 2);
    if (length < 2) return null;
    if (marker === 0xe1 && at + 10 <= bytes.length && view.getUint32(at + 4) === 0x45786966) orientation = exifOrientation(view, at + 10, Math.min(at + 2 + length, bytes.length)) ?? orientation;
    // start-of-frame markers (not DHT C4, JPG C8, DAC CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return null;
      return { height: view.getUint16(at + 5), width: view.getUint16(at + 7), orientation };
    }
    at += 2 + length;
  }
  return null;
}
function exifOrientation(view: DataView, tiff: number, end: number): number | null {
  if (tiff + 8 > end) return null;
  const little = view.getUint16(tiff) === 0x4949;
  if (!little && view.getUint16(tiff) !== 0x4d4d) return null;
  const u16 = (p: number) => view.getUint16(p, little);
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > end) return null;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return null;
    if (u16(entry) === 0x0112) { const value = u16(entry + 8); return value >= 1 && value <= 8 ? value : null; }
  }
  return null;
}

/** Size of the picture drawn with the long edge at most `edge` (never enlarged). */
export function fitSize(width: number, height: number, edge: number): { width: number; height: number } {
  const scale = Math.min(1, edge / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Whether the browser already turned the photo upright: with orientation 5–8 the upright picture has width and
 * height swapped. When the decoded size still matches the stored one, the browser ignored the orientation and the
 * canvas has to turn it (then for 2–4 too).
 */
export function needsTurn(info: ImageInfo, decoded: { width: number; height: number }): boolean {
  if (info.orientation <= 1 || info.width === info.height) return false;
  // R51: compared by shape, as the decoded picture may already be shrunk
  const shape = decoded.width / Math.max(decoded.height, 1);
  const swapped = Math.abs(shape - info.height / info.width) < Math.abs(shape - info.width / info.height);
  if (info.orientation >= 5) return !swapped;
  // 2–4 keep the size: guessed from how the browser handles the others — modern browsers apply all of them
  return false;
}

// ---------------------------------------------------------------- making the pictures (browser only)

const isPhoto = (name: string) => /\.(jpe?g|jfif|png|heic|heif)$/i.test(name);
const HEAD_BYTES = 262144;

/**
 * R51: whether this browser shrinks while decoding (createImageBitmap's resizeWidth); asked once with a 2×2 picture.
 * Browsers that ignore the option would decode whole photos, so they keep FULL_DECODE_MAX.
 */
let resizeProbe: Promise<boolean> | null = null;
export function canShrinkWhileDecoding(): Promise<boolean> {
  if (!resizeProbe) {
    resizeProbe = (async () => {
      try {
        if (typeof ImageData !== "function" || typeof createImageBitmap !== "function") return false;
        const probe = await createImageBitmap(new ImageData(2, 2), { resizeWidth: 1, resizeHeight: 1 });
        const ok = probe.width === 1 && probe.height === 1;
        probe.close();
        return ok;
      } catch { return false; }
    })();
  }
  return resizeProbe;
}
/** for the tests */
export function setShrinkSupport(value: boolean | null): void { resizeProbe = value === null ? null : Promise.resolve(value); }

/**
 * R51: the width to ask the decoder for so the upright picture's long edge is LARGE_EDGE (never enlarged). Only the
 * width is given, so the browser keeps the shape whichever way it applies the orientation (Chrome sizes the upright
 * picture; drawing then fits it to LARGE_EDGE anyway).
 */
export function decodeWidth(info: ImageInfo, edge = LARGE_EDGE): number {
  const sideways = info.orientation >= 5;
  const w = sideways ? info.height : info.width, h = sideways ? info.width : info.height;
  const long = Math.max(w, h, 1);
  return Math.max(1, Math.round(w * Math.min(1, edge / long)));
}

/** Makes the thumbnail and the larger picture of one photo, or null (video, too large, cannot decode). */
export async function makeThumbs(file: File, name = file.name): Promise<Thumbs | null> {
  if (!isPhoto(name) || typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let info: ImageInfo | null = null;
  try { info = imageInfo(new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer())); } catch { info = null; }
  // R51: shrink while decoding when the size is known and the browser can (much less memory for large photos)
  const shrink = info !== null && await canShrinkWhileDecoding();
  if (info && info.width * info.height > (shrink ? MAX_PIXELS : FULL_DECODE_MAX)) return null;
  // HEIC has no header we read: only browsers that decode it (Safari) get here with a size check skipped,
  // so a very large HEIC is still guarded by the decoded size below
  let bitmap: ImageBitmap | null = null;
  try {
    const options = { imageOrientation: "from-image", ...(shrink && info ? { resizeWidth: decodeWidth(info), resizeQuality: "high" } : {}) } as ImageBitmapOptions;
    try { bitmap = await createImageBitmap(file, options); }
    catch {
      // without the options the whole photo is decoded: only when it is small enough
      if (info && info.width * info.height > FULL_DECODE_MAX) return null;
      bitmap = await createImageBitmap(file);
    }
    if (bitmap.width * bitmap.height > FULL_DECODE_MAX) return null;
    const turn = info ? needsTurn(info, bitmap) : false;
    const large = draw(bitmap, LARGE_EDGE, turn ? info!.orientation : 1, 0.82);
    bitmap.close(); bitmap = null;
    if (!large) return null;
    const thumb = draw(large.canvas, THUMB_EDGE, 1, 0.78);
    large.canvas.width = 0; large.canvas.height = 0;
    if (!thumb) return null;
    thumb.canvas.width = 0; thumb.canvas.height = 0;
    return { thumb: thumb.url, large: large.url };
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

function draw(source: CanvasImageSource & { width: number; height: number }, edge: number, orientation: number, quality: number): { canvas: HTMLCanvasElement; url: string } | null {
  const size = fitSize(source.width, source.height, edge);
  const sideways = orientation >= 5;
  const canvas = document.createElement("canvas");
  canvas.width = sideways ? size.height : size.width;
  canvas.height = sideways ? size.width : size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const w = size.width, h = size.height;
  // EXIF orientation transforms (the picture is w × h before turning)
  const t: Record<number, [number, number, number, number, number, number]> = {
    2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w],
  };
  if (t[orientation]) ctx.setTransform(...t[orientation]);
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  const url = canvas.toDataURL("image/jpeg", quality);
  return url.startsWith("data:image/jpeg") ? { canvas, url } : null;
}

/**
 * One photo at a time, in the order added; uploads do not wait for it. `onReady` gets null when no picture could be
 * made. Returns a function that drops a file not started yet (cancelled uploads).
 */
export function createThumbQueue(make: (file: File, name: string) => Promise<Thumbs | null> = makeThumbs, pause = PAUSE_MS) {
  const waiting: Array<{ key: string; file: File; name: string; onReady: (thumbs: Thumbs | null) => void }> = [];
  let running = false;
  async function run() {
    if (running) return;
    running = true;
    try {
      for (let next = waiting.shift(); next; next = waiting.shift()) {
        let result: Thumbs | null = null;
        try { result = await make(next.file, next.name); } catch { result = null; }
        next.onReady(result);
        if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
      }
    } finally { running = false; }
  }
  return {
    add(key: string, file: File, name: string, onReady: (thumbs: Thumbs | null) => void) {
      waiting.push({ key, file, name, onReady });
      void run();
    },
    drop(key: string) {
      const at = waiting.findIndex(item => item.key === key);
      if (at >= 0) waiting.splice(at, 1);
    },
    get size() { return waiting.length; },
  };
}

/** "14:32" in Taiwan time for a grid cell */
export function clockText(value: string | null): string {
  if (!value) return "";
  return new Date(value).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hour12: false });
}

// ---------------------------------------------------------------- R49: other devices

/** a thumbnail the server accepts (worker/photos.ts validThumb: JPEG data: URL, at most 40,000 characters) */
export const SYNC_THUMB_MAX = 40000;
/** one request: at most SYNC_MAX_ITEMS thumbnails and SYNC_MAX_CHARS characters (the Worker reads at most 256 KB) */
export const SYNC_MAX_ITEMS = 10;
export const SYNC_MAX_CHARS = 180_000;
/** pause after the last finished upload before what is waiting is sent */
export const SYNC_IDLE_MS = 4000;
/** requests sent while the page is being hidden use keepalive, which browsers allow only up to 64 KB */
export const KEEPALIVE_CHARS = 60_000;
export type SyncSend = (date: string, thumbs: Record<string, string>, keepalive: boolean) => Promise<void>;
type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * R49: collects the thumbnails of finished uploads and sends them in batches — when SYNC_MAX_ITEMS (or SYNC_MAX_CHARS)
 * are waiting, SYNC_IDLE_MS after the last one, or at once on flush() (the page is hidden or closed). One request at a
 * time; a failed one is dropped (the other device then shows an icon).
 */
export function createThumbSync(send: SyncSend, timers: Timers = realTimers, idleMs = SYNC_IDLE_MS) {
  const waiting = new Map<string, Map<string, string>>();
  let timer: unknown = null;
  let chain: Promise<void> = Promise.resolve();
  const chars = (items: Map<string, string>) => { let n = 0; for (const [id, url] of items) n += id.length + url.length + 8; return n; };
  function takeBatch(date: string, maxChars: number): Record<string, string> | null {
    const items = waiting.get(date);
    if (!items || items.size === 0) return null;
    const batch: Record<string, string> = {};
    let used = 0, count = 0;
    for (const [id, url] of items) {
      const size = id.length + url.length + 8;
      if (count > 0 && (count >= SYNC_MAX_ITEMS || used + size > maxChars)) break;
      batch[id] = url; used += size; count += 1;
      items.delete(id);
    }
    if (items.size === 0) waiting.delete(date);
    return batch;
  }
  function sendAll(date: string, keepalive: boolean) {
    for (let batch = takeBatch(date, keepalive ? KEEPALIVE_CHARS : SYNC_MAX_CHARS); batch; batch = takeBatch(date, keepalive ? KEEPALIVE_CHARS : SYNC_MAX_CHARS)) {
      const body = batch;
      chain = chain.then(() => send(date, body, keepalive)).catch(() => undefined);
    }
  }
  function flush(keepalive = false) {
    if (timer !== null) { timers.clear(timer); timer = null; }
    for (const date of [...waiting.keys()]) sendAll(date, keepalive);
    return chain;
  }
  return {
    add(date: string, id: string, thumb: string) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[A-Za-z0-9]{20}$/.test(id) || !thumb.startsWith("data:image/jpeg;base64,") || thumb.length > SYNC_THUMB_MAX) return;
      const items = waiting.get(date) ?? new Map<string, string>();
      items.set(id, thumb);
      waiting.set(date, items);
      if (items.size >= SYNC_MAX_ITEMS || chars(items) >= SYNC_MAX_CHARS) sendAll(date, false);
      if (timer !== null) timers.clear(timer);
      timer = waiting.size ? timers.set(() => { timer = null; flush(false); }, idleMs) : null;
    },
    flush,
    get waiting() { let n = 0; for (const items of waiting.values()) n += items.size; return n; },
    /** resolves when every request started so far has ended (tests) */
    settled() { return chain; },
  };
}

/** R49: sends one batch to the Worker (errors are left to createThumbSync, which drops them). */
export function postThumbs(csrfToken: () => string): SyncSend {
  return async (date, thumbs, keepalive) => {
    const res = await fetch("/api/photos/mine/thumbs", { method: "POST", credentials: "same-origin", keepalive,
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() }, body: JSON.stringify({ date, thumbs }) });
    if (!res.ok) throw new Error("THUMBS_NOT_SAVED");
  };
}

/** R49: this date's thumbnails kept for my other devices (an empty object when there are none or on any error). */
export async function loadKvThumbs(date: string): Promise<Record<string, string>> {
  try {
    const res = await fetch("/api/photos/mine/thumbs?date=" + encodeURIComponent(date), { credentials: "same-origin" });
    if (!res.ok) return {};
    const data = await res.json() as { thumbs?: Record<string, unknown> };
    const out: Record<string, string> = {};
    for (const [id, url] of Object.entries(data.thumbs ?? {})) if (typeof url === "string" && url.startsWith("data:image/jpeg;base64,")) out[id] = url;
    return out;
  } catch { return {}; }
}

/**
 * R49: Drive's preview of one of my files through the Worker, as a data: URL (the page's CSP allows data:, not other
 * sites). "not_ready" when Drive has no picture yet; null on other errors.
 */
export async function loadPreview(id: string): Promise<string | "not_ready" | null> {
  try {
    const res = await fetch("/api/photos/files/" + encodeURIComponent(id) + "/preview", { credentials: "same-origin" });
    if (res.status === 202) return "not_ready";
    const type = (res.headers.get("Content-Type") ?? "").toLowerCase();
    if (!res.ok || !type.startsWith("image/")) return null;
    return await blobToDataUrl(await res.blob());
  } catch { return null; }
}
/** bytes to a data: URL (no FileReader, so it also runs in the tests) */
export async function blobToDataUrl(blob: Blob): Promise<string | null> {
  const type = (blob.type || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|webp)$/.test(type)) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!bytes.length) return null;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return "data:" + type + ";base64," + btoa(binary);
}

/** R51: Drive's small previews asked for at most this many files per request (the Worker's outside-call limit) */
export const DRIVE_THUMB_BATCH = 16;
/**
 * R51: small pictures of my files of one date from Drive's own previews (photos and video covers), for files that have
 * none here or in KV. Asked DRIVE_THUMB_BATCH at a time; files Drive has no picture for yet are left out. Never throws.
 */
export async function loadDriveThumbs(date: string, ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += DRIVE_THUMB_BATCH) {
    const part = ids.slice(i, i + DRIVE_THUMB_BATCH);
    try {
      const res = await fetch("/api/photos/mine/drive-thumbs?date=" + encodeURIComponent(date) + "&ids=" + part.map(encodeURIComponent).join(","), { credentials: "same-origin" });
      if (!res.ok) break;
      const data = await res.json() as { thumbs?: Record<string, unknown> };
      for (const [id, url] of Object.entries(data.thumbs ?? {})) if (part.includes(id) && typeof url === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(url)) out[id] = url;
    } catch { break; }
  }
  return out;
}
