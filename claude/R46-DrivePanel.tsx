import { useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { tabName } from "./siteState";
import { DRIVE_FULL_HINT, shareOf, spaceText, spaceWarn, bytesText, type DriveSpace } from "./driveSpace";

// Google Drive connection (super_admin only). R14: photo / video upload moved to PhotoUpload.tsx (open to volunteers).
type DriveStatus = { configured: boolean; connected: boolean; status: string; connectedEmail: string | null; folderName: string | null; folderId: string | null; connectedAt: string | null;
  /** R46 (D-088): the account's space now; null when it could not be read */
  space?: DriveSpace | null };

export default function DrivePanel({ csrfToken }: { csrfToken: string }) {
  const [driveStatus, setDriveStatus] = useState<DriveStatus | null>(null);
  const [driveStatusFailed, setDriveStatusFailed] = useState(false);
  const [driveLoading, setDriveLoading] = useState(false);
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
          {connected ? <><dt>空間</dt><dd>{driveStatus?.space ? (
            <span className="drive-space">
              <span>{spaceText(driveStatus.space)}{driveStatus.space.trash > 0 ? `，其中垃圾桶 ${bytesText(driveStatus.space.trash)}` : ""}</span>
              {shareOf(driveStatus.space) !== null ? <meter min={0} max={1} low={0.75} high={0.9} optimum={0} value={shareOf(driveStatus.space)!} aria-label="雲端硬碟已用比例" /> : null}
            </span>
          ) : "無法讀取"}</dd></> : null}
        </dl>
        {connected && spaceWarn(driveStatus?.space) ? <p className="feedback feedback-warn" role="status">{DRIVE_FULL_HINT}</p> : null}
        <div className="actions">
          <button className="btn" type="button" onClick={() => { window.location.href = "/api/admin/drive/connect"; }}>{connected ? "重新連線" : "連線 Google Drive"}</button>
          {connected ? <button className="btn" type="button" disabled={driveLoading} onClick={testDriveUpload}>{driveLoading ? "上傳中…" : "上傳測試檔"}</button> : null}
        </div>
        <Feedback state={fb.feedback} at="test" />
      </article>

      <p className="hint">照片與影片上傳已移到「{tabName("photos")}」分頁，志工與管理員都可以上傳；檔案會存到這裡連線的雲端硬碟。</p>
    </div>
  );
}
