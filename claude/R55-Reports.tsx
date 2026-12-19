import { useCallback, useEffect, useState } from "react";
import type { DriveSpace } from "./driveSpace";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";
import SystemBackup from "./SystemBackup";
import ArchivePanel from "./ArchivePanel";
import Fold from "./Fold";
import { runSteps } from "./steps";
import DutyExport from "./DutyExport";
import WatermarkPanel from "./WatermarkPanel";

type Status = { driveConnected: boolean; url: string | null; lastSyncedAt: string | null };
type SyncResult = { url: string; syncedAt: string; created: boolean; counts: { volunteers: number; registrations: number; shifts: number; photos?: number } };

/** R41: what the closed folds say (from /api/admin/backup/status, super admin only) */
export type SuperNotes = { driveStatus: string; archive: { year: string; state: "unfinished" | "ready" } | null; driveSpace?: DriveSpace | null };

/** R41: 資料報表 in three folds, each drawn (and its data read) only when opened; the backup and the annual archive open
 * by themselves when they need the super admin. R47 (D-089): the first fold is 匯出到雲端硬碟 (before R47 it was the Google spreadsheet sync):
 * 資料報表 as before, and the 志工月／年執勤紀錄表. R50 (D-092): a fourth fold, 照片加浮水印 (src/WatermarkPanel.tsx). */
export default function Reports({ csrfToken, superAdmin = false, backupAlert = false, notes = { driveStatus: "", archive: null }, onBackupChanged = () => {} }: {
  csrfToken: string; superAdmin?: boolean; backupAlert?: boolean; notes?: SuperNotes; onBackupChanged?: () => void;
}) {
  const archive = superAdmin ? notes.archive : null;
  return (
    <div className="stack">
      <Fold title="匯出到雲端硬碟">
        <SheetSync csrfToken={csrfToken} />
        <DutyExport csrfToken={csrfToken} />
      </Fold>
      {/* R50 (D-092): every admin; the list is read from the watermark script when the fold opens */}
      <Fold title="照片加浮水印">
        <WatermarkPanel csrfToken={csrfToken} />
      </Fold>
      {superAdmin ? (
        <Fold title="系統紀錄與備份" note={backupAlert ? "! 備份需要處理" : undefined} tone="red" openWhen={backupAlert}>
          <SystemBackup csrfToken={csrfToken} onChanged={onBackupChanged} inFold />
        </Fold>
      ) : null}
      <Fold title="年度封存" tone="amber" openWhen={archive?.state === "unfinished"}
        note={archive ? archive.year + (archive.state === "unfinished" ? " 年封存未完成" : " 年封存檔待確認") : undefined}>
        <ArchivePanel csrfToken={csrfToken} superAdmin={superAdmin} inFold onChanged={onBackupChanged} />
      </Fold>
    </div>
  );
}

/** Sync all data to one Google Sheets spreadsheet; reports are then built in the spreadsheet. */
function SheetSync({ csrfToken }: { csrfToken: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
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
      // R37: in steps (steps.ts): start, then the next part until done
      setStep("準備試算表");
      const start = await postJson("/api/admin/reports/sheets/start", csrfToken) as { job: string };
      const result = await runSteps("/api/admin/reports/sheets/step", csrfToken, start.job, answer => {
        // the answer names the part written next; counts are what has been written so far
        const counts = answer.counts as SyncResult["counts"] | undefined;
        const done = answer.phase === "shifts" ? `・已寫入登記紀錄 ${counts?.registrations ?? 0} 筆`
          : answer.phase === "photos" ? `・已寫入照片 ${counts?.photos ?? 0} 個` : "";
        if (answer.done !== true) setStep(String(answer.label ?? "") + done);
      }) as unknown as SyncResult;
      await load();
      fb.ok("sync", `${result.created ? "已建立試算表並匯出" : "已匯出資料報表"}：志工 ${result.counts.volunteers} 位、登記紀錄 ${result.counts.registrations} 筆、班次 ${result.counts.shifts} 個、照片 ${result.counts.photos ?? 0} 個。`);
    } catch (caught) {
      fb.error("sync", errorOf(caught));
    } finally {
      setBusy(false);
      setStep("");
    }
  }

  return (
    <>
      <article className="card">
        <div className="card-head">
          <strong>資料報表</strong>
          {!status ? <StatusChip tone="gray">載入中</StatusChip> : status.driveConnected ? <StatusChip tone="green">雲端硬碟已連線</StatusChip> : <StatusChip tone="red">雲端硬碟未連線</StatusChip>}
        </div>
        <p className="hint">把志工名冊、登記紀錄、每月服務時數、任務班次、照片上傳紀錄整理成一份 Google 試算表，放在網站連線的雲端硬碟主資料夾裡的報表資料夾。每按一次就更新成最新資料。</p>
        <dl className="facts">
          <dt>試算表</dt><dd>{status?.url ? <a href={status.url} target="_blank" rel="noopener noreferrer">開啟「Volunteer Flow Sync 資料」</a> : "尚未建立（第一次匯出時建立）"}</dd>
          <dt>上次匯出</dt><dd>{status?.lastSyncedAt ? formatDateTime(status.lastSyncedAt) : "—"}</dd>
        </dl>
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={busy || !status?.driveConnected} onClick={() => void sync()}>{busy ? "匯出中…" : "匯出資料報表"}</button>
        </div>
        {busy && step ? <p className="hint" role="status" aria-live="polite">正在寫入：{step}。請不要關閉這個頁面；中途關閉的話，再按一次「匯出資料報表」即可。</p> : null}
        <Feedback state={fb.feedback} at="sync" />
        {status && !status.driveConnected ? <p className="hint">請超級管理員先到「{tabName("system")}」分頁連線 Google Drive。</p> : null}
      </article>
      <article className="card">
        <div className="card-head"><strong>試算表裡有什麼</strong></div>
        <dl className="facts">
          <dt>志工名冊</dt><dd>姓名、識別碼、LINE 名稱、狀態、核准日期、最近登入、累計出席次數與時數</dd>
          <dt>登記紀錄</dt><dd>每一筆登記：班次日期、任務、志工、登記狀態、出席、服務時數、月份</dd>
          <dt>服務時數</dt><dd>每月每位志工的出席次數與時數</dd>
          <dt>任務班次</dt><dd>每個班次的時間、名額、已登記與候補人數</dd>
          <dt>照片上傳</dt><dd>每個上傳的檔案：活動日期、檔名、上傳者、識別碼、大小、上傳時間</dd>
        </dl>
        <p className="hint">這些分頁每次匯出都會整個覆寫。要做自己的報表，請在試算表另外新增分頁，用公式或樞紐分析表引用它們；自己新增的分頁不會被動到。</p>
        <p className="hint">只含網站上還有的資料：年度封存後，已封存年度的紀錄在下面「年度封存」的試算表裡。</p>
        <p className="hint">試算表建立在超級管理員的雲端硬碟。其他管理員要打開，請超級管理員在雲端硬碟把這份試算表共用給他們。</p>
      </article>
    </>
  );
}
