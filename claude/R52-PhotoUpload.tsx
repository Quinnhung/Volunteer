import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, DragEvent } from "react";
import { StatusChip } from "./Feedback";
import UploadList, { FileIcon } from "./UploadList";
import type { UploadListResponse } from "./UploadList";
import { errorText } from "./scheduleFormat";
import { createThumbQueue, createThumbSync, keepThumbs, postThumbs, pruneThumbs, type Thumbs } from "./thumbs";

// R14 (2026-12-04): photo / video upload for approved volunteers and all admins (moved from the super-admin Drive panel).
// Files go to the super admin's Drive in date folders; the server adds the uploader's code to each file name.
// The resumable-upload logic below is unchanged from R07 / R11.
// R15: the two lists (mine / everyone's) moved to UploadList.tsx with search and filters.
// R29 (2026-12-08, D-070): files can also be dragged in (only where there is a mouse — phones keep the file button);
// the date folder is made first, then up to 3 files upload at the same time (at most 1 video); one progress card for
// the whole batch with the file list folded away; the screen is kept on while uploading (where the browser allows);
// paused files continue by themselves when the page is shown again.
// R48 (2026-12-11, D-090): after the files are chosen the browser makes a small thumbnail of each photo, one at a time
// and apart from the uploads (which do not wait for it). The progress list shows it; once the upload has finished
// it is kept on this phone for 7 days for "我上傳的檔案" (src/thumbs.ts).
// R49 (2026-12-17, D-091): the small thumbnail is also sent to the server (a few at a time) for 7 days, so the same
// person's other devices can show it; the list below shows the last 7 days of uploads.
// thumb: undefined = still being made (or a video), null = none could be made
type PhotoTask = { file: File; name: string; key: string; date: string; id?: string; sent: number; state: string; error?: string; thumb?: string | null };
type Mine = Pick<UploadListResponse, "all" | "uploaderCode" | "driveConnected">;

// R25: types accepted by the server (it also checks the first bytes of each file). A file whose name has no
// usable extension (some Android gallery or cloud apps) gets one from the type the phone reports.
// R33: the upload ID is remembered so an interrupted upload can resume after a reload. Some browsers block site
// storage (or throw when it is full); then uploads still work, they just cannot resume after leaving the page.
export const resumeStore = {
  get(key: string): string | undefined {
    try { return localStorage.getItem(key) ?? undefined; } catch { return undefined; }
  },
  set(key: string, value: string): void {
    try { localStorage.setItem(key, value); } catch { /* not remembered */ }
  },
  remove(key: string): void {
    try { localStorage.removeItem(key); } catch { /* nothing to remove */ }
  },
};

const PHOTO_EXT = [".jpg", ".jpeg", ".jfif", ".png", ".heic", ".heif"];
const VIDEO_EXT = [".mp4", ".mov"];
const EXT_BY_TYPE: Record<string, string> = { "image/jpeg": ".jpg", "image/pjpeg": ".jpg", "image/png": ".png", "image/heic": ".heic", "image/heif": ".heif", "video/mp4": ".mp4", "video/quicktime": ".mov" };
export function uploadName(file: { name: string; type: string }): string | null {
  const dot = file.name.lastIndexOf(".");
  const ext = dot < 0 ? "" : file.name.slice(dot).toLowerCase();
  if (PHOTO_EXT.includes(ext) || VIDEO_EXT.includes(ext)) return file.name;
  const byType = EXT_BY_TYPE[file.type.toLowerCase()];
  return byType ? (file.name || "photo") + byType : null;
}
const isPhotoName = (name: string) => PHOTO_EXT.includes(name.slice(name.lastIndexOf(".")).toLowerCase());
// states that the queue picks up by itself (paused / failed ones wait for 繼續)
const WAITING = "待上傳";
/** R29: files uploading at the same time (videos: one at a time, they are large) */
export const PARALLEL = 3;
const BATCH_DETAIL_OPEN = 3;
type WakeLockLike = { released: boolean; release: () => Promise<void> };
const canDrop = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

/**
 * R34 (D-075): each read of the upload lists reads every upload record, so they are read again once a batch has
 * finished (nothing waiting or uploading) and at least one file finished since the last read — not after every file
 * (50 photos used to mean 50 reads of the whole list).
 */
export function shouldRefreshList(busy: boolean, doneCount: number, doneAtLastRead: number): boolean {
  return !busy && doneCount > doneAtLastRead;
}

/** R29: the next file to start, or null: photos in the order chosen, a video only when no other video is uploading. */
export function nextTask<T extends { key: string; name: string; state: string }>(tasks: T[], running: Set<string>, max = PARALLEL): T | null {
  const busy = tasks.filter(task => running.has(task.key));
  if (busy.length >= max) return null;
  const videoBusy = busy.some(task => !isPhotoName(task.name));
  return tasks.find(task => task.state === WAITING && !running.has(task.key) && (isPhotoName(task.name) || !videoBusy)) ?? null;
}

const withCode = (name: string, code: string) => { const dot = name.lastIndexOf("."); return dot < 0 ? name + "_" + code : name.slice(0, dot) + "_" + code + name.slice(dot); };

/** R51 (D-093): LINE's own browser (its user agent has "Line/<version>"), where reading picked photos often fails */
export function inLineApp(userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent): boolean {
  return /\bLine\/\d/i.test(userAgent);
}
/** this page with LINE's openExternalBrowser=1, which asks LINE to open it in the phone's browser */
export function externalBrowserUrl(href = typeof location === "undefined" ? "/" : location.href): string {
  try {
    const url = new URL(href);
    url.searchParams.set("openExternalBrowser", "1");
    return url.toString();
  } catch { return "/?openExternalBrowser=1"; }
}

/** R52 (D-094): `simple` = the new volunteer screens: big date and button, the long explanations under 「說明 ▼」 */
export default function PhotoUpload({ csrfToken, isAdmin, simple = false }: { csrfToken: string; isAdmin: boolean; simple?: boolean }) {
  const [photoDate, setPhotoDate] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date()));
  const [photoTasks, setTasksState] = useState<PhotoTask[]>([]);
  // R25: the queue reads the latest list from a ref, so files chosen while another file is uploading join the queue
  const tasksRef = useRef<PhotoTask[]>([]);
  const setPhotoTasks = useCallback((update: (old: PhotoTask[]) => PhotoTask[]) => {
    tasksRef.current = update(tasksRef.current);
    setTasksState(tasksRef.current);
  }, []);
  const runningRef = useRef(new Set<string>());
  const pumpingRef = useRef(false);
  const pumpAgainRef = useRef(false);
  const foldersRef = useRef(new Set<string>());
  const [photoErrors, setPhotoErrors] = useState<string[]>([]);
  const [showDetails, setShowDetails] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [dropEnabled] = useState(canDrop);
  const [deletedCount, setDeletedCount] = useState(0);
  const [mine, setMine] = useState<Mine | null>(null);
  const [showAll, setShowAll] = useState(false);
  // R48: thumbnails being made (one at a time), the pictures waiting for their upload to finish, and the uploads kept
  const thumbQueue = useRef(createThumbQueue());
  const madeRef = useRef(new Map<string, Thumbs>());
  const keptRef = useRef(new Set<string>());
  const [thumbVersion, setThumbVersion] = useState(0);
  useEffect(() => { void pruneThumbs(); }, []);
  // R49: thumbnails sent for my other devices; what is still waiting goes at once when the page is hidden or left
  const csrfRef = useRef(csrfToken);
  csrfRef.current = csrfToken;
  const thumbSync = useRef(createThumbSync(postThumbs(() => csrfRef.current)));
  useEffect(() => {
    const sync = thumbSync.current;
    const onHide = () => { if (document.visibilityState === "hidden") void sync.flush(true); };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return () => { document.removeEventListener("visibilitychange", onHide); window.removeEventListener("pagehide", onHide); void sync.flush(false); };
  }, []);
  const onMine = useCallback((data: UploadListResponse) => {
    setMine({ all: data.all, uploaderCode: data.uploaderCode, driveConnected: data.driveConnected });
  }, []);

  // finished uploads refresh the lists — R34: once the batch has finished, see shouldRefreshList
  const doneCount = photoTasks.filter(task => task.state === "完成").length;

  function changePhotoFiles(event: ChangeEvent<HTMLInputElement>) {
    addFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  }
  /** Files from the file button or dropped on the page: checked, added to the list, and the queue starts. */
  function addFiles(files: File[], extraErrors: string[] = []) {
    const next: PhotoTask[] = [];
    const errors: string[] = [...extraErrors];
    for (const file of files) {
      const name = uploadName(file);
      if (!name) { errors.push(file.name + "：不支援的格式"); continue; }
      if (isPhotoName(name) && file.size > 31457280) { errors.push(file.name + "：照片超過 30 MiB"); continue; }
      const key = "vfs_upload:" + photoDate + "|" + file.name + "|" + file.size + "|" + file.lastModified;
      if (tasksRef.current.some(task => task.key === key && task.state !== "已取消") || next.some(task => task.key === key)) { errors.push(file.name + "：已在上傳清單中"); continue; }
      next.push({ file, name, key, date: photoDate, id: resumeStore.get(key), sent: 0, state: WAITING });
    }
    setPhotoErrors(errors); setPhotoTasks(old => [...old, ...next]);
    // R48: thumbnails of the photos, apart from the uploads
    for (const task of next) {
      if (!isPhotoName(task.name)) continue;
      thumbQueue.current.add(task.key, task.file, task.name, made => {
        if (made) madeRef.current.set(task.key, made);
        patchPhoto(task.key, { thumb: made?.thumb ?? null });
      });
    }
    // R25: start right away (choosing the files was the step people thought finished the upload)
    if (next.length) void pump();
  }
  // R29: drag and drop (computers). Folders cannot be read reliably in every browser, so they are refused.
  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = driveOff ? "none" : "copy";
    setDragOver(true);
  }
  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragOver(false);
    if (driveOff) return;
    const files: File[] = [];
    let folders = 0;
    const items = Array.from(event.dataTransfer.items ?? []);
    if (items.length) {
      for (const item of items) {
        if (item.kind !== "file") continue;
        const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }).webkitGetAsEntry?.();
        if (entry?.isDirectory) { folders += 1; continue; }
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    } else files.push(...Array.from(event.dataTransfer.files));
    addFiles(files, folders ? ["資料夾不能直接拖進來：請打開資料夾，選取裡面的照片或影片再拖進來"] : []);
  }
  /** R51: a request the browser could not send at all (TypeError, e.g. "Failed to fetch") is NETWORK_ERROR */
  function uploadError(err: unknown, fallback = "NETWORK_ERROR"): string {
    if (err instanceof TypeError) return "NETWORK_ERROR";
    return err instanceof Error && err.message ? err.message : fallback;
  }
  function patchPhoto(key: string, fields: Partial<PhotoTask>) {
    setPhotoTasks(old => old.map(task => task.key === key ? { ...task, ...fields } : task));
  }
  async function runPhoto(task: PhotoTask) {
    let id = task.id ?? resumeStore.get(task.key);
    let sent = task.sent;
    patchPhoto(task.key, { state: "上傳中", error: undefined });
    async function status(idValue: string) {
      const res = await fetch("/api/photos/uploads/" + idValue, { credentials: "same-origin" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error((await res.json() as { error?: string }).error ?? "DRIVE_STATUS_FAILED");
      return await res.json() as { status: string; uploadedBytes?: number };
    }
    try {
      if (id) {
        const st = await status(id);
        if (!st || ["expired", "cancelled", "failed"].includes(st.status)) { resumeStore.remove(task.key); id = undefined; sent = 0; }
        else if (st.status === "completed") { resumeStore.remove(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
        else sent = st.uploadedBytes ?? 0;
      }
      if (!id) {
        const res = await fetch("/api/photos/uploads", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: JSON.stringify({ fileName: task.name, size: task.file.size, date: task.date }) });
        const data = await res.json() as { uploadId?: string; error?: string };
        if (!res.ok || !data.uploadId) throw new Error(data.error ?? "UPLOAD_CREATE_FAILED");
        id = data.uploadId; resumeStore.set(task.key, id);
      }
      while (sent < task.file.size) {
        const part = task.file.slice(sent, Math.min(sent + 8388608, task.file.size));
        let ok = false;
        for (let retry = 0; retry < 5 && !ok; retry++) {
          try {
            const res = await fetch("/api/photos/uploads/" + id + "?offset=" + sent, { method: "PUT", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken }, body: part });
            const data = await res.json() as { status?: string; uploadedBytes?: number; error?: string };
            if (res.ok && data.status === "completed") { resumeStore.remove(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
            if (res.ok && data.status === "active") { sent = data.uploadedBytes ?? sent + part.size; ok = true; }
            else if (res.status === 409 && data.error === "OFFSET_MISMATCH") { sent = data.uploadedBytes ?? sent; ok = true; }
            else if (res.status >= 500 || data.error === "DRIVE_UPLOAD_FAILED") {
              const st = await status(id);
              if (st?.status === "completed") { resumeStore.remove(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
              if (st?.status === "active") sent = st.uploadedBytes ?? sent;
              else throw new Error(data.error ?? "UPLOAD_FAILED");
              await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 16000][retry]));
            } else throw new Error(data.error ?? "UPLOAD_FAILED");
          } catch (err) {
            if (retry === 4) { patchPhoto(task.key, { state: "已暫停", sent, id, error: uploadError(err) }); return; }
            await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 16000][retry]));
            const st = await status(id).catch(() => null);
            if (st?.status === "completed") { resumeStore.remove(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
            if (st?.status === "active") sent = st.uploadedBytes ?? sent;
          }
        }
        if (!ok) { patchPhoto(task.key, { state: "已暫停", sent, id }); return; }
        patchPhoto(task.key, { sent, id, state: "上傳中" });
      }
      resumeStore.remove(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id });
    } catch (err) { patchPhoto(task.key, { state: "失敗", error: uploadError(err, "UPLOAD_FAILED"), id, sent }); }
  }
  /** R29: makes the date folder before files of that date start, so parallel uploads do not each try to make it. */
  async function prepareFolder(date: string): Promise<string | null> {
    try {
      const res = await fetch("/api/photos/folders", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: JSON.stringify({ date }) });
      if (res.ok) return null;
      return (await res.json().catch(() => ({})) as { error?: string }).error ?? "DRIVE_FOLDER_FAILED";
    } catch { return "NETWORK_ERROR"; }
  }
  /** Starts waiting files until PARALLEL are uploading (files added meanwhile join in); runs again when one ends. */
  async function pump() {
    if (pumpingRef.current) { pumpAgainRef.current = true; return; }
    pumpingRef.current = true;
    try {
      do {
        pumpAgainRef.current = false;
        for (;;) {
          const task = nextTask(tasksRef.current, runningRef.current);
          if (!task) break;
          if (!foldersRef.current.has(task.date)) {
            const error = await prepareFolder(task.date);
            if (error) {
              const paused = error === "NETWORK_ERROR";
              setPhotoTasks(old => old.map(t => t.state === WAITING && t.date === task.date ? { ...t, state: paused ? "已暫停" : "失敗", error } : t));
              continue;
            }
            foldersRef.current.add(task.date);
          }
          runningRef.current.add(task.key);
          void runPhoto(task).finally(() => { runningRef.current.delete(task.key); void pump(); });
        }
      } while (pumpAgainRef.current);
    } finally {
      pumpingRef.current = false;
    }
  }
  function resume(keys: string[]) {
    setPhotoTasks(old => old.map(task => keys.includes(task.key) ? { ...task, state: WAITING, error: undefined } : task));
    void pump();
  }
  function clearFinished() {
    for (const task of tasksRef.current) if (["完成", "已取消"].includes(task.state) && task.thumb !== undefined) madeRef.current.delete(task.key);
    setPhotoTasks(old => old.filter(task => !["完成", "已取消"].includes(task.state)));
  }
  async function cancelPhoto(task: PhotoTask) {
    if (task.id) {
      const res = await fetch("/api/photos/uploads/" + task.id, { method: "DELETE", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken } });
      if (!res.ok && res.status !== 404) { patchPhoto(task.key, { error: (await res.json() as { error?: string }).error ?? "CANCEL_FAILED" }); return; }
    }
    thumbQueue.current.drop(task.key); madeRef.current.delete(task.key);
    resumeStore.remove(task.key); patchPhoto(task.key, { state: "已取消" });
  }

  const photoBusy = photoTasks.some(task => task.state === WAITING || task.state === "上傳中");

  // R48: a finished upload whose pictures are ready is kept on this phone under its upload ID (only finished ones:
  // a failed or cancelled upload keeps nothing); the grid below reads them again
  useEffect(() => {
    for (const task of photoTasks) {
      if (task.state !== "完成" || !task.id || keptRef.current.has(task.key)) continue;
      const made = madeRef.current.get(task.key);
      if (!made) continue;
      keptRef.current.add(task.key);
      madeRef.current.delete(task.key);
      void keepThumbs(task.id, made).then(ok => { if (ok) setThumbVersion(version => version + 1); });
      // R49: and for my other devices (kept 7 days on the server)
      thumbSync.current.add(task.date, task.id, made.thumb);
    }
  }, [photoTasks]);
  const driveOff = mine !== null && !mine.driveConnected;

  // R34: the lists below are read again once per batch, not after every finished file
  const [listVersion, setListVersion] = useState(0);
  const refreshedDone = useRef(0);
  useEffect(() => {
    if (shouldRefreshList(photoBusy, doneCount, refreshedDone.current)) setListVersion(version => version + 1);
    if (!photoBusy) refreshedDone.current = doneCount;
  }, [photoBusy, doneCount]);

  // R29: keep the screen on while uploading (phones stop the page when the screen turns off). Not every browser
  // allows it (LINE's built-in browser may not); then nothing happens. The lock ends when the page is hidden, so it
  // is asked for again when the page comes back.
  useEffect(() => {
    if (!photoBusy) return;
    const nav = navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockLike> } };
    if (!nav.wakeLock) return;
    let lock: WakeLockLike | null = null;
    let ended = false;
    const ask = async () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try { lock = await nav.wakeLock!.request("screen"); if (ended) void lock.release().catch(() => undefined); } catch { /* not allowed here */ }
    };
    void ask();
    const onShow = () => { void ask(); };
    document.addEventListener("visibilitychange", onShow);
    return () => { ended = true; document.removeEventListener("visibilitychange", onShow); if (lock && !lock.released) void lock.release().catch(() => undefined); };
  }, [photoBusy]);

  // R29: files paused while the page was in the background (screen off, another app) continue when it is shown again
  const resumeRef = useRef(resume);
  resumeRef.current = resume;
  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState !== "visible") return;
      const paused = tasksRef.current.filter(task => task.state === "已暫停").map(task => task.key);
      if (paused.length) resumeRef.current(paused);
    };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, []);

  // R29: a file dropped next to the drop area must not open in the browser and leave the page
  useEffect(() => {
    if (!dropEnabled) return;
    const stop = (event: globalThis.DragEvent) => { if (event.dataTransfer && Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault(); };
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => { window.removeEventListener("dragover", stop); window.removeEventListener("drop", stop); };
  }, [dropEnabled]);

  // R25: ask before leaving the page while a file is uploading (phones may ignore this; the banner and resuming cover them)
  useEffect(() => {
    if (!photoBusy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [photoBusy]);

  const stalled = photoTasks.filter(task => ["已暫停", "失敗"].includes(task.state));
  const remaining = photoTasks.filter(task => task.state === WAITING || task.state === "上傳中").length;
  const code = mine?.uploaderCode ?? "";
  // R29: one card for the whole batch
  const batch = photoTasks.filter(task => task.state !== "已取消");
  const batchBytes = batch.reduce((sum, task) => sum + task.file.size, 0);
  const batchSent = batch.reduce((sum, task) => sum + (task.state === "完成" ? task.file.size : task.sent), 0);
  const batchDone = batch.filter(task => task.state === "完成").length;
  const uploadingNow = photoTasks.filter(task => task.state === "上傳中").length;
  const detailsOpen = showDetails || photoTasks.length <= BATCH_DETAIL_OPEN;
  const shownTasks = detailsOpen ? photoTasks : stalled;
  const mbText = (bytes: number) => (bytes / 1048576).toFixed(bytes >= 104857600 ? 0 : 1) + " MB";
  const fileInput = useRef<HTMLInputElement>(null);
  const progressCard = batch.length ? (
    <div className="batch-card" aria-live="polite">
      <div className="batch-card-head">
        <strong>{photoBusy ? `正在上傳，完成 ${batchDone} / ${batch.length}` : batchDone === batch.length ? `全部完成（${batchDone} 個）` : `完成 ${batchDone} / ${batch.length}`}</strong>
        <span className="hint">{mbText(batchSent)} / {mbText(batchBytes)}</span>
      </div>
      <progress className="photo-progress" max={Math.max(batchBytes, 1)} value={batchSent} />
      <div className="actions">
        {photoTasks.length > BATCH_DETAIL_OPEN ? (
          <button className="btn btn-small" type="button" aria-expanded={detailsOpen} onClick={() => setShowDetails(open => !open)}>{detailsOpen ? "收合明細" : `顯示明細（${photoTasks.length} 個）`}</button>
        ) : null}
        {!photoBusy && photoTasks.some(task => ["完成", "已取消"].includes(task.state)) ? <button className="btn btn-small" type="button" onClick={clearFinished}>清除已完成</button> : null}
      </div>
    </div>
  ) : null;
  const taskRows = shownTasks.map(task => (
    <div className="photo-upload-item photo-upload-row" key={task.key}>
      <span className="upload-thumb">{task.thumb ? <img src={task.thumb} alt="" /> : <FileIcon kind={isPhotoName(task.name) ? "photo" : "video"} />}</span>
      <div className="photo-upload-main">
      <div className="photo-upload-heading"><strong className="photo-upload-name">{task.name}</strong><span>{task.state}</span></div>
      <p className="hint">{(task.sent / 1048576).toFixed(2)} / {(task.file.size / 1048576).toFixed(2)} MB（{Math.floor(task.sent / Math.max(task.file.size, 1) * 100)}%）</p>
      <progress className="photo-progress" max={task.file.size} value={task.sent} />
      <div className="actions">
        {["已暫停", "失敗"].includes(task.state) ? <button className="btn btn-small" type="button" onClick={() => resume([task.key])}>繼續</button> : null}
        {!["完成", "已取消"].includes(task.state) ? <button className="btn btn-small" type="button" disabled={task.state === "上傳中"} onClick={() => void cancelPhoto(task)}>取消</button> : null}
      </div>
      {task.error ? <p className="feedback feedback-error">{errorText(task.error)}</p> : null}
      </div>
    </div>
  ));
  const adminPart = (
        <section className="task-group">
          <h3>全部上傳紀錄（管理員）</h3>
          {showAll ? (
            <>
              <UploadList admin refreshKey={listVersion + deletedCount} csrfToken={csrfToken} onDeleted={() => setDeletedCount(n => n + 1)} />
              <p className="hint">檔案存放在超級管理員的雲端硬碟；其他管理員要開啟，需由超級管理員共用資料夾。</p>
            </>
          ) : (
            <div className="actions"><button className="btn" type="button" onClick={() => setShowAll(true)}>顯示全部上傳紀錄</button></div>
          )}
        </section>
  );
  if (simple) {
    return (
      <div className="stack simple">
        <article className="simple-card">
          {driveOff ? <p className="simple-stop">目前無法上傳，請聯絡管理員</p> : null}
          <label className="simple-select simple-date">活動日期<input className="input" type="date" value={photoDate} onChange={event => setPhotoDate(event.target.value)} /></label>
          {inLineApp() ? (
            <p className="simple-line-hint">在 LINE 裡上傳常會失敗，建議<a href={externalBrowserUrl()}>改用瀏覽器開啟</a></p>
          ) : null}
          <input ref={fileInput} className="visually-hidden" type="file" multiple disabled={driveOff} tabIndex={-1} aria-hidden="true"
            accept="image/jpeg,image/png,image/heic,image/heif,video/mp4,video/quicktime,.jpg,.jpeg,.jfif,.png,.heic,.heif,.mp4,.mov" onChange={changePhotoFiles} />
          <button className="btn btn-primary btn-block" type="button" disabled={driveOff} onClick={() => fileInput.current?.click()}>選照片上傳</button>
          {photoErrors.map((error, i) => <p className="feedback feedback-error" key={i}>{error}</p>)}
          {photoBusy ? <p className="feedback feedback-warn upload-banner" role="status">上傳中，請不要關閉這個頁面（還有 {remaining} 個）</p> : null}
          {progressCard}
          {taskRows}
          {stalled.length > 1 ? <button className="btn btn-primary btn-block" type="button" onClick={() => resume(stalled.map(task => task.key))}>全部繼續上傳（{stalled.length} 個）</button> : null}
          <details className="simple-fold simple-help">
            <summary className="simple-fold-button">說明</summary>
            <div className="simple-fold-body">
              <p className="simple-detail">照片每張 30 MB 以內，影片不限大小，都保留原始畫質。</p>
              <p className="simple-detail">可以一次選很多張，選好就會自動上傳。</p>
              <p className="simple-detail">如果中途關掉了，重新選同一個檔案、同一個日期，會從中斷的地方繼續。</p>
              <p className="simple-detail">下面只列出最近 7 天上傳的檔案，可以點開放大或刪除誤傳的檔案。</p>
            </div>
          </details>
        </article>
        <section className="stack">
          <h2 className="simple-group-title">我最近上傳的</h2>
          <UploadList admin={false} refreshKey={listVersion + deletedCount} onLoaded={onMine} csrfToken={csrfToken} onDeleted={() => setDeletedCount(n => n + 1)} thumbVersion={thumbVersion} />
        </section>
        {isAdmin ? adminPart : null}
      </div>
    );
  }
  return (
    <div className="stack">
      <article className="card">
        <div className="card-head">
          <strong className="card-title-lg">上傳活動照片／影片</strong>
          {mine ? (mine.driveConnected ? <StatusChip tone="green">可以上傳</StatusChip> : <StatusChip tone="red">暫停上傳</StatusChip>) : null}
        </div>
        {mine && !mine.driveConnected ? <p className="feedback feedback-error">雲端硬碟尚未連線，請聯絡超級管理員。</p> : null}
        <p className="hint">照片（JPG、PNG、HEIC）每張 30 MB 以內，影片（MP4、MOV）不限大小，保留原始畫質。檔案會依你選的日期放進資料夾。</p>
        {code ? <p className="hint">你的識別碼是 <strong>{code}</strong>，檔名會自動加在後面，例如 {withCode("IMG_1234.JPG", code)}。</p> : null}
        <label className="field">活動日期<input className="input" type="date" value={photoDate} onChange={event => setPhotoDate(event.target.value)} /></label>
        {dropEnabled ? (
          <div className={"drop-zone" + (dragOver ? " drop-zone-over" : "") + (driveOff ? " drop-zone-off" : "")} onDragOver={onDragOver} onDragEnter={onDragOver}
            onDragLeave={() => setDragOver(false)} onDrop={onDrop} aria-disabled={driveOff}>
            <strong>{driveOff ? "雲端硬碟尚未連線，暫時不能上傳" : "把照片或影片拖到這裡"}</strong>
            {driveOff ? null : <span className="hint">可以一次拖多個檔案，放開就會開始上傳；也可以用下面的按鈕選檔案</span>}
          </div>
        ) : null}
        {inLineApp() ? (
          <p className="feedback feedback-warn line-browser-hint">
            在 LINE 裡開啟的頁面上傳照片常會失敗。建議點右上角選單，選「用預設瀏覽器開啟」，或用 Chrome、Safari 打開網站再上傳（第一次要再用 LINE 登入一次）。
            {" "}<a href={externalBrowserUrl()}>用瀏覽器開啟</a>
          </p>
        ) : null}
        <label className="field">選擇照片或影片（可一次選多個，選好就會自動上傳）<input className="input" type="file" multiple disabled={driveOff} accept="image/jpeg,image/png,image/heic,image/heif,video/mp4,video/quicktime,.jpg,.jpeg,.jfif,.png,.heic,.heif,.mp4,.mov" onChange={changePhotoFiles} /></label>
        {photoErrors.map((error, i) => <p className="feedback feedback-error" key={i}>{error}</p>)}
        {photoBusy ? <p className="feedback feedback-warn upload-banner" role="status">上傳中（還有 {remaining} 個），請不要關閉或離開這個頁面</p> : null}
        {batch.length ? (
          <div className="batch-card" aria-live="polite">
            <div className="batch-card-head">
              <strong>{photoBusy ? `正在上傳 ${uploadingNow} 個・完成 ${batchDone} / ${batch.length}` : batchDone === batch.length ? `全部完成（${batchDone} 個）` : `完成 ${batchDone} / ${batch.length}`}</strong>
              <span className="hint">{mbText(batchSent)} / {mbText(batchBytes)}</span>
            </div>
            <progress className="photo-progress" max={Math.max(batchBytes, 1)} value={batchSent} />
            <div className="actions">
              {photoTasks.length > BATCH_DETAIL_OPEN ? (
                <button className="btn btn-small" type="button" aria-expanded={detailsOpen} onClick={() => setShowDetails(open => !open)}>{detailsOpen ? "收合明細" : `顯示明細（${photoTasks.length} 個）`}</button>
              ) : null}
              {!photoBusy && photoTasks.some(task => ["完成", "已取消"].includes(task.state)) ? <button className="btn btn-small" type="button" onClick={clearFinished}>清除已完成</button> : null}
            </div>
          </div>
        ) : null}
        {shownTasks.map(task => (
          <div className="photo-upload-item photo-upload-row" key={task.key}>
            <span className="upload-thumb">{task.thumb ? <img src={task.thumb} alt="" /> : <FileIcon kind={isPhotoName(task.name) ? "photo" : "video"} />}</span>
            <div className="photo-upload-main">
            <div className="photo-upload-heading"><strong className="photo-upload-name">{task.name}</strong><span>{task.state}</span></div>
            <p className="hint">{(task.sent / 1048576).toFixed(2)} / {(task.file.size / 1048576).toFixed(2)} MB（{Math.floor(task.sent / Math.max(task.file.size, 1) * 100)}%）</p>
            <progress className="photo-progress" max={task.file.size} value={task.sent} />
            <div className="actions">
              {["已暫停", "失敗"].includes(task.state) ? <button className="btn btn-small" type="button" onClick={() => resume([task.key])}>繼續</button> : null}
              {!["完成", "已取消"].includes(task.state) ? <button className="btn btn-small" type="button" disabled={task.state === "上傳中"} onClick={() => void cancelPhoto(task)}>取消</button> : null}
            </div>
            {task.error ? <p className="feedback feedback-error">{errorText(task.error)}</p> : null}
            </div>
          </div>
        ))}
        {stalled.length > 1 ? (
          <div className="actions"><button className="btn btn-primary" type="button" onClick={() => resume(stalled.map(task => task.key))}>全部繼續上傳（{stalled.length} 個）</button></div>
        ) : null}
        <p className="hint">選好檔案就會自動上傳（同時最多 {PARALLEL} 個，影片一次 1 個），上傳時請保持這個頁面開著；切到別的 App 再回來，暫停的檔案會自己繼續。如果關掉了頁面，重新選同一個檔案、同一個日期，就會從中斷的地方繼續。</p>
      </article>

      <section className="task-group">
        <h3>我上傳的檔案</h3>
        <p className="hint">只顯示最近 7 天內上傳的檔案（依活動日期分組），方便核對與刪除誤傳；超過 7 天會自動從這裡隱藏，原檔仍保存在雲端硬碟。點一下可以放大，看檔名或刪除。</p>
        <UploadList admin={false} refreshKey={listVersion + deletedCount} onLoaded={onMine} csrfToken={csrfToken} onDeleted={() => setDeletedCount(n => n + 1)} thumbVersion={thumbVersion} />
        <p className="hint">照片的小縮圖會暫存 7 天（這台裝置與網站各一份），讓你用自己的其他手機或電腦登入也看得到，到期自動清除。</p>
      </section>

      {isAdmin ? adminPart : null}
    </div>
  );
}
