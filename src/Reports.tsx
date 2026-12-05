import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";
import SystemBackup from "./SystemBackup";

type Status = { driveConnected: boolean; url: string | null; lastSyncedAt: string | null };
type SyncResult = { url: string; syncedAt: string; created: boolean; counts: { volunteers: number; registrations: number; shifts: number; photos?: number } };

/** Sync all data to one Google Sheets spreadsheet; reports are then built in the spreadsheet. */
export default function Reports({ csrfToken, superAdmin = false, onBackupChanged = () => {} }: { csrfToken: string; superAdmin?: boolean; onBackupChanged?: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try { setStatus(await getJson<Status>("/api/admin/reports/sheets")); } catch (caught) { fb.error("sync", errorOf(caught)); }
    // load once; fb only sets a message
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function sync() {
    setBusy(true);
    fb.clear();
    try {
      const result = await postJson("/api/admin/reports/sheets/sync", csrfToken) as unknown as SyncResult;
      await load();
      fb.ok("sync", `${result.created ? "已建立試算表並同步" : "已同步"}：志工 ${result.counts.volunteers} 位、登記紀錄 ${result.counts.registrations} 筆、班次 ${result.counts.shifts} 個、照片 ${result.counts.photos ?? 0} 個。`);
    } catch (caught) {
      fb.error("sync", errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <article className="card">
        <div className="card-head">
          <strong className="card-title-lg">同步到 Google 試算表</strong>
          {!status ? <StatusChip tone="gray">載入中</StatusChip> : status.driveConnected ? <StatusChip tone="green">雲端硬碟已連線</StatusChip> : <StatusChip tone="red">雲端硬碟未連線</StatusChip>}
        </div>
        <p className="hint">把志工名冊、登記紀錄、每月服務時數、任務班次、照片上傳紀錄整理成一份 Google 試算表，放在網站連線的雲端硬碟主資料夾裡的報表資料夾。每按一次就更新成最新資料。</p>
        <dl className="facts">
          <dt>試算表</dt><dd>{status?.url ? <a href={status.url} target="_blank" rel="noopener noreferrer">開啟「Volunteer Flow Sync 資料」</a> : "尚未建立（第一次同步時建立）"}</dd>
          <dt>上次同步</dt><dd>{status?.lastSyncedAt ? formatDateTime(status.lastSyncedAt) : "—"}</dd>
        </dl>
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={busy || !status?.driveConnected} onClick={() => void sync()}>{busy ? "同步中…" : "立即同步"}</button>
        </div>
        <Feedback state={fb.feedback} at="sync" />
        {status && !status.driveConnected ? <p className="hint">請超級管理員先到「{tabName("system")}」分頁連線 Google Drive。</p> : null}
      </article>
      <article className="card">
        <div className="card-head"><strong>試算表裡有什麼</strong></div>
        <dl className="facts">
          <dt>志工名冊</dt><dd>姓名、識別碼、LINE 名稱、狀態、核准日期、最近登入、累計出席次數與時數</dd>
          <dt>登記紀錄</dt><dd>每一筆登記：班次日期、任務、志工、登記狀態、出勤、服務時數、月份</dd>
          <dt>服務時數</dt><dd>每月每位志工的出席次數與時數</dd>
          <dt>任務班次</dt><dd>每個班次的時間、名額、已登記與候補人數</dd>
          <dt>照片上傳</dt><dd>每個上傳的檔案：活動日期、檔名、上傳者、識別碼、大小、上傳時間</dd>
        </dl>
        <p className="hint">這些分頁每次同步都會整個覆寫。要做自己的報表，請在試算表另外新增分頁，用公式或樞紐分析表引用它們；自己新增的分頁不會被動到。</p>
        <p className="hint">試算表建立在超級管理員的雲端硬碟。其他管理員要打開，請超級管理員在雲端硬碟把這份試算表共用給他們。</p>
      </article>
      {superAdmin ? <SystemBackup csrfToken={csrfToken} onChanged={onBackupChanged} /> : null}
    </div>
  );
}
