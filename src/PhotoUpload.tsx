import { useCallback, useEffect, useState } from "react";
import type { ChangeEvent } from "react";
import { StatusChip } from "./Feedback";
import UploadList from "./UploadList";
import type { UploadListResponse } from "./UploadList";
import { errorText } from "./scheduleFormat";

// R14 (2026-12-04): photo / video upload for approved volunteers and all admins (moved from the super-admin Drive panel).
// Files go to the super admin's Drive in date folders; the server adds the uploader's code to each file name.
// The resumable-upload logic below is unchanged from R07 / R11.
// R15: the two lists (mine / everyone's) moved to UploadList.tsx with search and filters.
type PhotoTask = { file: File; key: string; date: string; id?: string; sent: number; state: string; error?: string };
type Mine = Pick<UploadListResponse, "all" | "uploaderCode" | "driveConnected">;

const withCode = (name: string, code: string) => { const dot = name.lastIndexOf("."); return dot < 0 ? name + "_" + code : name.slice(0, dot) + "_" + code + name.slice(dot); };

export default function PhotoUpload({ csrfToken, isAdmin }: { csrfToken: string; isAdmin: boolean }) {
  const [photoDate, setPhotoDate] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date()));
  const [photoTasks, setPhotoTasks] = useState<PhotoTask[]>([]);
  const [photoErrors, setPhotoErrors] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [mine, setMine] = useState<Mine | null>(null);
  const [showAll, setShowAll] = useState(false);
  const onMine = useCallback((data: UploadListResponse) => {
    setMine({ all: data.all, uploaderCode: data.uploaderCode, driveConnected: data.driveConnected });
  }, []);

  // a finished upload refreshes the lists
  const doneCount = photoTasks.filter(task => task.state === "完成").length;

  function changePhotoFiles(event: ChangeEvent<HTMLInputElement>) {
    const next: PhotoTask[] = [];
    const errors: string[] = [];
    for (const file of Array.from(event.target.files ?? [])) {
      const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".heic", ".heif", ".mp4", ".mov"].includes(ext)) { errors.push(file.name + "：不支援的格式"); continue; }
      if ([".jpg", ".jpeg", ".png", ".heic", ".heif"].includes(ext) && file.size > 31457280) { errors.push(file.name + "：照片超過 30 MiB"); continue; }
      const key = "vfs_upload:" + photoDate + "|" + file.name + "|" + file.size + "|" + file.lastModified;
      if (photoTasks.some(task => task.key === key && task.state !== "已取消") || next.some(task => task.key === key)) { errors.push(file.name + "：已在上傳清單中"); continue; }
      next.push({ file, key, date: photoDate, id: localStorage.getItem(key) ?? undefined, sent: 0, state: "待上傳" });
    }
    setPhotoErrors(errors); setPhotoTasks(old => [...old, ...next]); event.target.value = "";
  }
  function patchPhoto(key: string, fields: Partial<PhotoTask>) {
    setPhotoTasks(old => old.map(task => task.key === key ? { ...task, ...fields } : task));
  }
  async function runPhoto(task: PhotoTask) {
    let id = task.id ?? localStorage.getItem(task.key) ?? undefined;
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
        if (!st || ["expired", "cancelled", "failed"].includes(st.status)) { localStorage.removeItem(task.key); id = undefined; sent = 0; }
        else if (st.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
        else sent = st.uploadedBytes ?? 0;
      }
      if (!id) {
        const res = await fetch("/api/photos/uploads", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: JSON.stringify({ fileName: task.file.name, size: task.file.size, date: task.date }) });
        const data = await res.json() as { uploadId?: string; error?: string };
        if (!res.ok || !data.uploadId) throw new Error(data.error ?? "UPLOAD_CREATE_FAILED");
        id = data.uploadId; localStorage.setItem(task.key, id);
      }
      while (sent < task.file.size) {
        const part = task.file.slice(sent, Math.min(sent + 8388608, task.file.size));
        let ok = false;
        for (let retry = 0; retry < 5 && !ok; retry++) {
          try {
            const res = await fetch("/api/photos/uploads/" + id + "?offset=" + sent, { method: "PUT", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken }, body: part });
            const data = await res.json() as { status?: string; uploadedBytes?: number; error?: string };
            if (res.ok && data.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
            if (res.ok && data.status === "active") { sent = data.uploadedBytes ?? sent + part.size; ok = true; }
            else if (res.status === 409 && data.error === "OFFSET_MISMATCH") { sent = data.uploadedBytes ?? sent; ok = true; }
            else if (res.status >= 500 || data.error === "DRIVE_UPLOAD_FAILED") {
              const st = await status(id);
              if (st?.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
              if (st?.status === "active") sent = st.uploadedBytes ?? sent;
              else throw new Error(data.error ?? "UPLOAD_FAILED");
              await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 16000][retry]));
            } else throw new Error(data.error ?? "UPLOAD_FAILED");
          } catch (err) {
            if (retry === 4) { patchPhoto(task.key, { state: "已暫停", sent, id, error: err instanceof Error ? err.message : "NETWORK_ERROR" }); return; }
            await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 16000][retry]));
            const st = await status(id).catch(() => null);
            if (st?.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
            if (st?.status === "active") sent = st.uploadedBytes ?? sent;
          }
        }
        if (!ok) { patchPhoto(task.key, { state: "已暫停", sent, id }); return; }
        patchPhoto(task.key, { sent, id, state: "上傳中" });
      }
      localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id });
    } catch (err) { patchPhoto(task.key, { state: "失敗", error: err instanceof Error ? err.message : "UPLOAD_FAILED", id, sent }); }
  }
  async function runPhotoSingle(task: PhotoTask) {
    if (photoBusy) return;
    setPhotoBusy(true);
    try { await runPhoto(task); }
    finally { setPhotoBusy(false); }
  }
  async function runPhotoQueue() {
    if (photoBusy) return;
    setPhotoBusy(true);
    try { for (const task of photoTasks.filter(t => ["待上傳", "已暫停", "失敗"].includes(t.state))) await runPhoto(task); }
    finally { setPhotoBusy(false); }
  }
  async function cancelPhoto(task: PhotoTask) {
    if (task.id) {
      const res = await fetch("/api/photos/uploads/" + task.id, { method: "DELETE", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken } });
      if (!res.ok && res.status !== 404) { patchPhoto(task.key, { error: (await res.json() as { error?: string }).error ?? "CANCEL_FAILED" }); return; }
    }
    localStorage.removeItem(task.key); patchPhoto(task.key, { state: "已取消" });
  }

  const code = mine?.uploaderCode ?? "";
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
        <label className="field">選擇照片或影片（可一次選多個）<input className="input" type="file" multiple disabled={mine !== null && !mine.driveConnected} accept="image/jpeg,image/png,image/heic,image/heif,video/mp4,video/quicktime,.jpg,.jpeg,.png,.heic,.heif,.mp4,.mov" onChange={changePhotoFiles} /></label>
        {photoErrors.map((error, i) => <p className="feedback feedback-error" key={i}>{error}</p>)}
        {photoTasks.map(task => (
          <div className="photo-upload-item" key={task.key}>
            <div className="photo-upload-heading"><strong>{task.file.name}</strong><span>{task.state}</span></div>
            <p className="hint">{(task.sent / 1048576).toFixed(2)} / {(task.file.size / 1048576).toFixed(2)} MB（{Math.floor(task.sent / Math.max(task.file.size, 1) * 100)}%）</p>
            <progress className="photo-progress" max={task.file.size} value={task.sent} />
            <div className="actions">
              {["已暫停", "失敗"].includes(task.state) ? <button className="btn btn-small" type="button" disabled={photoBusy} onClick={() => void runPhotoSingle(task)}>繼續</button> : null}
              {!["完成", "已取消"].includes(task.state) ? <button className="btn btn-small" type="button" disabled={photoBusy} onClick={() => void cancelPhoto(task)}>取消</button> : null}
            </div>
            {task.error ? <p className="feedback feedback-error">{errorText(task.error)}</p> : null}
          </div>
        ))}
        {photoTasks.some(task => ["待上傳", "已暫停", "失敗"].includes(task.state)) ? (
          <div className="actions"><button className="btn btn-primary" type="button" disabled={photoBusy} onClick={() => void runPhotoQueue()}>{photoBusy ? "依序上傳中…" : "開始／繼續上傳"}</button></div>
        ) : null}
        <p className="hint">上傳時請保持這個頁面開著；如果中斷，重新選同一個檔案、同一個日期，就會從中斷的地方繼續。</p>
      </article>

      <section className="task-group">
        <h3>我上傳的檔案</h3>
        <UploadList admin={false} refreshKey={doneCount} onLoaded={onMine} />
      </section>

      {isAdmin ? (
        <section className="task-group">
          <h3>全部上傳紀錄（管理員）</h3>
          {showAll ? (
            <>
              <UploadList admin refreshKey={doneCount} />
              <p className="hint">檔案存放在超級管理員的雲端硬碟；其他管理員要開啟，需由超級管理員共用資料夾。</p>
            </>
          ) : (
            <div className="actions"><button className="btn" type="button" onClick={() => setShowAll(true)}>顯示全部上傳紀錄</button></div>
          )}
        </section>
      ) : null}
    </div>
  );
}
