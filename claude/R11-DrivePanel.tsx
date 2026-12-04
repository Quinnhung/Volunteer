import { useEffect, useState } from "react";
import type { ChangeEvent } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";

// Google Drive connection and photo / video upload (super_admin only). Logic moved unchanged from App.tsx in R11.
type DriveStatus = { configured: boolean; connected: boolean; status: string; connectedEmail: string | null; folderName: string | null; folderId: string | null; connectedAt: string | null };
type PhotoTask = { file: File; key: string; date: string; id?: string; sent: number; state: string; error?: string };

export default function DrivePanel({ csrfToken }: { csrfToken: string }) {
  const [driveStatus, setDriveStatus] = useState<DriveStatus | null>(null);
  const [driveStatusFailed, setDriveStatusFailed] = useState(false);
  const [driveLoading, setDriveLoading] = useState(false);
  const [photoDate, setPhotoDate] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date()));
  const [photoTasks, setPhotoTasks] = useState<PhotoTask[]>([]);
  const [photoErrors, setPhotoErrors] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const fb = useFeedback();

  useEffect(() => {
    let active = true;
    fetch("/api/admin/drive/status", { credentials: "same-origin" })
      .then(async response => {
        if (!response.ok) throw new Error("DRIVE_STATUS_FAILED");
        return await response.json() as DriveStatus;
      })
      .then(result => { if (active) setDriveStatus(result); })
      .catch(() => { if (active) { setDriveStatus(null); setDriveStatusFailed(true); } });
    return () => { active = false; };
  }, []);

  async function testDriveUpload() {
    setDriveLoading(true);
    fb.clear();
    try {
      const response = await fetch("/api/admin/drive/test-upload", {
        method: "POST",
        headers: { "X-CSRF-Token": csrfToken },
        credentials: "same-origin",
      });
      const result = await response.json() as { ok?: boolean; name?: string; error?: string };
      if (!response.ok || !result.ok || !result.name) throw new Error(result.error ?? "DRIVE_UPLOAD_FAILED");
      fb.ok("test", "已上傳：" + result.name);
    } catch (error) {
      fb.error("test", error instanceof Error ? error.message : "DRIVE_UPLOAD_FAILED");
    } finally {
      setDriveLoading(false);
    }
  }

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

  const connected = driveStatus?.connected === true;
  return (
    <div className="stack">
      <article className="card">
        <div className="card-head">
          <strong>Google Drive 連線</strong>
          {driveStatusFailed ? <StatusChip tone="red">狀態讀取失敗</StatusChip> : !driveStatus ? <StatusChip tone="gray">載入中</StatusChip>
            : driveStatus.status === "connected" ? <StatusChip tone="green">已連線</StatusChip>
            : driveStatus.status === "reauth_required" ? <StatusChip tone="amber">需要重新授權</StatusChip> : <StatusChip tone="gray">未連線</StatusChip>}
        </div>
        <dl className="facts">
          <dt>設定</dt><dd>{driveStatusFailed ? "狀態讀取失敗" : driveStatus ? (driveStatus.configured ? "已完成" : "未完成") : "載入中"}</dd>
          <dt>連線帳號</dt><dd>{driveStatus?.connectedEmail ?? "—"}</dd>
          <dt>資料夾</dt><dd>{driveStatus?.folderName ?? "—"}</dd>
        </dl>
        <div className="actions">
          <button className="btn" type="button" onClick={() => { window.location.href = "/api/admin/drive/connect"; }}>{connected ? "重新連線" : "連線 Google Drive"}</button>
          {connected ? <button className="btn" type="button" disabled={driveLoading} onClick={testDriveUpload}>{driveLoading ? "上傳中…" : "上傳測試檔"}</button> : null}
        </div>
        <Feedback state={fb.feedback} at="test" />
      </article>

      {connected ? (
        <article className="card">
          <div className="card-head"><strong>照片／影片上傳</strong></div>
          <label className="field">上傳日期<input className="input" type="date" value={photoDate} onChange={event => setPhotoDate(event.target.value)} /></label>
          <label className="field">選擇照片或影片<input className="input" type="file" multiple accept="image/jpeg,image/png,image/heic,image/heif,video/mp4,video/quicktime,.jpg,.jpeg,.png,.heic,.heif,.mp4,.mov" onChange={changePhotoFiles} /></label>
          {photoErrors.map((error, i) => <p className="feedback feedback-error" key={i}>{error}</p>)}
          <p className="hint">上傳期間請保持此頁開啟；若中斷，重新選擇同一個檔案與同一日期即可從中斷處繼續。</p>
          {photoTasks.map(task => (
            <div className="photo-upload-item" key={task.key}>
              <div className="photo-upload-heading"><strong>{task.file.name}</strong><span>{task.state}</span></div>
              <p className="hint">{(task.sent / 1048576).toFixed(2)} / {(task.file.size / 1048576).toFixed(2)} MiB（{Math.floor(task.sent / Math.max(task.file.size, 1) * 100)}%）</p>
              <progress className="photo-progress" max={task.file.size} value={task.sent} />
              <div className="actions">
                {["已暫停", "失敗"].includes(task.state) ? <button className="btn btn-small" type="button" disabled={photoBusy} onClick={() => void runPhotoSingle(task)}>繼續</button> : null}
                {!["完成", "已取消"].includes(task.state) ? <button className="btn btn-small" type="button" disabled={photoBusy} onClick={() => void cancelPhoto(task)}>取消</button> : null}
              </div>
              {task.error ? <p className="feedback feedback-error">{task.error}</p> : null}
            </div>
          ))}
          {photoTasks.some(task => ["待上傳", "已暫停", "失敗"].includes(task.state)) ? (
            <div className="actions"><button className="btn btn-primary" type="button" disabled={photoBusy} onClick={() => void runPhotoQueue()}>{photoBusy ? "依序上傳中…" : "開始／繼續上傳"}</button></div>
          ) : null}
        </article>
      ) : null}
    </div>
  );
}
