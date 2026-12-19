import { useCallback, useEffect, useState } from "react";
import { DRIVE_FULL_HINT, spaceText, spaceWarn, type DriveSpace } from "./driveSpace";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";
import { postWithRetry, runSteps } from "./steps";
import RestorePanel from "./RestorePanel";

// R24: 系統紀錄與備份 (super admin only, on the 報表 page). The system log spreadsheet is for viewing; the JSON
// backup files are for restoring. R37: both are done in steps (steps.ts) — the server keeps where the job has got to
// (a backup's parts in Workers KV), the page only asks for the next step and shows how far it is.

type FileItem = { name: string; createdAt: string; size: number };
type KindStatus = { at: string | null; ok: boolean | null; error: string | null; errorText: string | null; file: string | null; successAt: string | null; files: FileItem[]; running?: boolean };
type Status = {
  driveConnected: boolean; folderUrl: string | null; sheet: { url: string | null; syncedAt: string | null };
  auto: KindStatus; manual: KindStatus; attention: boolean; keep: number;
  /** R46 (D-088): the Drive space at the last saved backup */
  driveSpace?: DriveSpace | null;
};
type Progress = { index: number; total: number; label: string; docs: number | null; saving?: boolean };

function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " KB";
}

function ResultChip({ kind }: { kind: KindStatus }) {
  if (!kind.at) return <StatusChip tone="gray">尚未執行</StatusChip>;
  return kind.ok ? <StatusChip tone="green">成功</StatusChip> : <StatusChip tone="red">失敗</StatusChip>;
}

function FileList({ title, files }: { title: string; files: FileItem[] }) {
  return (
    <div>
      <p className="hint"><strong>{title}</strong></p>
      {files.length === 0 ? <p className="hint">還沒有備份檔</p> : (
        <ul className="backup-files">
          {files.map(file => <li key={file.name + file.createdAt}><span>{file.name}</span><span className="hint">{formatDateTime(file.createdAt)}・{sizeText(file.size)}</span></li>)}
        </ul>
      )}
    </div>
  );
}

export default function SystemBackup({ csrfToken, onChanged, inFold = false }: { csrfToken: string; onChanged: () => void; inFold?: boolean }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [syncing, setSyncing] = useState<Progress | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try { setStatus(await getJson<Status>("/api/admin/backup/status")); } catch (caught) { fb.error("backup", errorOf(caught)); }
    // load once; fb only sets a message
  }, []);
  useEffect(() => { void load(); }, [load]);

  const busy = syncing !== null || progress !== null;

  async function syncSheet() {
    fb.clear();
    try {
      setSyncing({ index: 0, total: 1, label: "準備試算表", docs: null });
      const start = await postJson("/api/admin/backup/sheet/start", csrfToken) as { job: string; total: number };
      const result = await runSteps("/api/admin/backup/sheet/step", csrfToken, start.job, answer => {
        if (answer.done !== true) setSyncing({ index: Number(answer.index ?? 0), total: Number(answer.total ?? start.total), label: String(answer.label ?? ""), docs: null });
      }) as { created?: boolean; auditCount?: number };
      await load();
      fb.ok("sheet", `${result.created ? "已建立「系統紀錄」試算表並同步" : "已同步「系統紀錄」試算表"}：最近 12 個月的操作紀錄 ${result.auditCount ?? 0} 筆。`);
    } catch (caught) {
      fb.error("sheet", errorOf(caught));
    } finally {
      setSyncing(null);
    }
  }

  async function backupNow() {
    fb.clear();
    try {
      const start = await postJson("/api/admin/backup/manual/start", csrfToken) as { job: string; collections: Array<{ label: string }> };
      const total = start.collections.length;
      setProgress({ index: 0, total, label: start.collections[0]?.label ?? "", docs: 0 });
      let docs = 0;
      await runSteps("/api/admin/backup/manual/step", csrfToken, start.job, answer => {
        docs = Number(answer.docs ?? docs);
        setProgress({ index: Number(answer.index ?? 0), total, label: String(answer.label ?? ""), docs });
      });
      setProgress({ index: total, total, label: "存到雲端硬碟", docs, saving: true });
      const saved = await postWithRetry("/api/admin/backup/manual/finish", csrfToken, { job: start.job }, 3000) as { file: FileItem };
      fb.ok("backup", `已備份 ${docs} 筆資料：${saved.file.name}（${sizeText(saved.file.size)}）。`);
    } catch (caught) {
      fb.error("backup", errorOf(caught));
    } finally {
      setProgress(null);
      await load();
      onChanged();
    }
  }

  const auto = status?.auto, manual = status?.manual;
  return (
    <article className="card" id="system-backup">
      {/* R41: inside the 資料報表 fold the fold's title is the title */}
      <div className="card-head">
        {inFold ? null : <strong className="card-title-lg">系統紀錄與備份</strong>}
        <StatusChip tone="blue">只有超級管理員看得到</StatusChip>
      </div>
      {status?.attention ? (
        <p className="feedback feedback-warn" role="alert">
          {auto?.ok === false ? `上次自動備份失敗（${auto.errorText ?? "原因不明"}）。` : "已經超過一週沒有成功的備份。"}請按下面的「立即備份」手動補一份。
        </p>
      ) : null}
      {spaceWarn(status?.driveSpace) ? <p className="feedback feedback-warn" role="status">{DRIVE_FULL_HINT}</p> : null}

      <h3 className="section-title">資料庫備份（JSON，還原用）</h3>
      <p className="hint">每週日凌晨 3～4 點（台灣時間）自動分批備份一次，沒有成功時星期一同一時間再試一次；也可以隨時手動備份。每次都另存一個帶日期的新檔，自動和手動各保留最近 {status?.keep ?? 4} 份，更舊的會自動刪除。</p>
      <dl className="facts">
        <dt>上次自動備份</dt>
        <dd>{auto?.at ? formatDateTime(auto.at) : "—"} {auto ? <ResultChip kind={auto} /> : null}{auto?.ok === false && auto.errorText ? <span className="hint">　{auto.errorText}</span> : null}
          {auto?.running ? <span className="hint">　本週的自動備份進行中（凌晨 3～4 點分批讀取）</span> : null}</dd>
        <dt>上次手動備份</dt>
        <dd>{manual?.at ? formatDateTime(manual.at) : "—"} {manual ? <ResultChip kind={manual} /> : null}{manual?.ok === false && manual.errorText ? <span className="hint">　{manual.errorText}</span> : null}</dd>
        {status?.driveSpace ? <><dt>雲端硬碟空間</dt><dd>{spaceText(status.driveSpace)}{status.driveSpace.checkedAt ? <span className="hint">　{formatDateTime(status.driveSpace.checkedAt)} 備份時檢查</span> : null}</dd></> : null}
        <dt>備份資料夾</dt>
        <dd>{status?.folderUrl ? <a href={status.folderUrl} target="_blank" rel="noopener noreferrer">開啟「系統紀錄與備份」資料夾</a> : "第一次備份或同步時建立"}</dd>
      </dl>
      <div className="actions">
        <button className="btn btn-primary" type="button" disabled={busy || !status?.driveConnected} onClick={() => void backupNow()}>{progress ? "備份中…" : "立即備份"}</button>
      </div>
      {progress ? (
        <div className="backup-progress" role="status" aria-live="polite">
          <progress className="photo-progress" max={progress.total} value={progress.index} />
          <p className="hint">{progress.saving ? `正在存到雲端硬碟・共 ${progress.docs ?? 0} 筆` : `正在讀取：${progress.label}・已讀 ${progress.docs ?? 0} 筆`}。請不要關閉這個頁面。</p>
        </div>
      ) : null}
      <Feedback state={fb.feedback} at="backup" />
      {status ? (
        <div className="backup-lists">
          <FileList title="自動備份" files={status.auto.files} />
          <FileList title="手動備份" files={status.manual.files} />
        </div>
      ) : null}
      {/* R44 (D-085): put back what the database does not have, from a backup file chosen on this computer */}
      <RestorePanel csrfToken={csrfToken} disabled={busy} />

      <h3 className="section-title">系統紀錄試算表（查看用）</h3>
      <p className="hint">把摘要、最近 12 個月的操作紀錄、各類資料整理成「系統紀錄」試算表，放在「系統紀錄與備份」資料夾，和報表是不同的檔案。每按一次就整個覆寫成最新資料。</p>
      <dl className="facts">
        <dt>試算表</dt><dd>{status?.sheet.url ? <a href={status.sheet.url} target="_blank" rel="noopener noreferrer">開啟「系統紀錄」</a> : "尚未建立（第一次同步時建立）"}</dd>
        <dt>上次同步</dt><dd>{status?.sheet.syncedAt ? formatDateTime(status.sheet.syncedAt) : "—"}</dd>
      </dl>
      <div className="actions">
        <button className="btn" type="button" disabled={busy || !status?.driveConnected} onClick={() => void syncSheet()}>{syncing ? "同步中…" : "同步系統紀錄"}</button>
      </div>
      {syncing ? (
        <div className="backup-progress" role="status" aria-live="polite">
          <progress className="photo-progress" max={syncing.total} value={syncing.index} />
          <p className="hint">正在寫入：{syncing.label}。請不要關閉這個頁面；中途關閉的話，再按一次「同步系統紀錄」即可。</p>
        </div>
      ) : null}
      <Feedback state={fb.feedback} at="sheet" />

      {status && !status.driveConnected ? <p className="hint">請先到「{tabName("system")}」分頁連線 Google Drive。</p> : null}
      <p className="hint">備份檔和試算表含所有人的個人資料，請不要共用給別人。試算表只供查看；要還原資料時以 JSON 備份檔為準（上面的「從備份補回資料」，步驟見操作手冊第 26 節）。</p>
    </article>
  );
}
