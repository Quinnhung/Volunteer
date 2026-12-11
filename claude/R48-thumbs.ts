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

export const THUMB_EDGE = 240;
export const LARGE_EDGE = 800;
export const KEEP_DAYS = 7;
export const KEEP_MS = KEEP_DAYS * 86400_000;
export const MAX_KEPT = 300;
export const MAX_PIXELS = 50_000_000;
/** pause after each photo so an older phone stays responsive (uploads run meanwhile) */
export const PAUSE_MS = 120;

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
  const swapped = decoded.width === info.height && decoded.height === info.width;
  if (info.orientation >= 5) return !swapped;
  // 2–4 keep the size: guessed from how the browser handles the others — modern browsers apply all of them
  return false;
}

// ---------------------------------------------------------------- making the pictures (browser only)

const isPhoto = (name: string) => /\.(jpe?g|jfif|png|heic|heif)$/i.test(name);
const HEAD_BYTES = 262144;

/** Makes the thumbnail and the larger picture of one photo, or null (video, too large, cannot decode). */
export async function makeThumbs(file: File, name = file.name): Promise<Thumbs | null> {
  if (!isPhoto(name) || typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let info: ImageInfo | null = null;
  try { info = imageInfo(new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer())); } catch { info = null; }
  if (info && info.width * info.height > MAX_PIXELS) return null;
  // HEIC has no header we read: only browsers that decode it (Safari) get here with a size check skipped,
  // so a very large HEIC is still guarded by the decoded size below
  let bitmap: ImageBitmap | null = null;
  try {
    try { bitmap = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions); }
    catch { bitmap = await createImageBitmap(file); }
    if (bitmap.width * bitmap.height > MAX_PIXELS) return null;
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
