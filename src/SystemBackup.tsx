import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";

// R24: 系統紀錄與備份 (super admin only, on the 報表 page). The system log spreadsheet is for viewing; the JSON
// backup files are for restoring. A manual backup is read in batches: one request per page of one kind of data,
// then one request that saves the file.

type FileItem = { name: string; createdAt: string; size: number };
type KindStatus = { at: string | null; ok: boolean | null; error: string | null; errorText: string | null; file: string | null; successAt: string | null; files: FileItem[] };
type Status = {
  driveConnected: boolean; folderUrl: string | null; sheet: { url: string | null; syncedAt: string | null };
  auto: KindStatus; manual: KindStatus; attention: boolean; keep: number;
};
type Collection = { id: string; label: string };
type Part = { c: string; p: number; a: string; l: string; d: boolean; n: number; t: string; s: string };
type Progress = { index: number; total: number; label: string; page: number; docs: number };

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

export default function SystemBackup({ csrfToken, onChanged }: { csrfToken: string; onChanged: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try { setStatus(await getJson<Status>("/api/admin/backup/status")); } catch (caught) { fb.error("backup", errorOf(caught)); }
    // load once; fb only sets a message
  }, []);
  useEffect(() => { void load(); }, [load]);

  const busy = syncing || progress !== null;

  async function syncSheet() {
    setSyncing(true);
    fb.clear();
    try {
      const result = await postJson("/api/admin/backup/sheet", csrfToken) as { created?: boolean; auditCount?: number };
      await load();
      fb.ok("sheet", `${result.created ? "已建立「系統紀錄」試算表並同步" : "已同步「系統紀錄」試算表"}：最近 12 個月的操作紀錄 ${result.auditCount ?? 0} 筆。`);
    } catch (caught) {
      fb.error("sheet", errorOf(caught));
    } finally {
      setSyncing(false);
    }
  }

  async function backupNow() {
    fb.clear();
    const parts: Part[] = [];
    try {
      const start = await postJson("/api/admin/backup/manual/start", csrfToken) as { job: string; collections: Collection[] };
      let docs = 0;
      for (const [index, collection] of start.collections.entries()) {
        let page = 0, after = "", done = false;
        while (!done) {
          setProgress({ index, total: start.collections.length, label: collection.label, page: page + 1, docs });
          const result = await postJson("/api/admin/backup/manual/part", csrfToken, { job: start.job, collection: collection.id, page, after }) as { part: Part };
          parts.push(result.part);
          docs += result.part.n;
          after = result.part.l;
          done = result.part.d;
          page += 1;
        }
      }
      setProgress({ index: start.collections.length, total: start.collections.length, label: "存到雲端硬碟", page: 0, docs });
      const saved = await postJson("/api/admin/backup/manual/finish", csrfToken, { job: start.job, parts }) as { file: FileItem };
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
      <div className="card-head">
        <strong className="card-title-lg">系統紀錄與備份</strong>
        <StatusChip tone="blue">只有超級管理員看得到</StatusChip>
      </div>
      {status?.attention ? (
        <p className="feedback feedback-warn" role="alert">
          {auto?.ok === false ? `上次自動備份失敗（${auto.errorText ?? "原因不明"}）。` : "已經超過一週沒有成功的備份。"}請按下面的「立即備份」手動補一份。
        </p>
      ) : null}

      <h3 className="section-title">資料庫備份（JSON，還原用）</h3>
      <p className="hint">每週日凌晨 3 點（台灣時間）自動備份一次；也可以隨時手動備份。每次都另存一個帶日期的新檔，自動和手動各保留最近 {status?.keep ?? 4} 份，更舊的會自動刪除。</p>
      <dl className="facts">
        <dt>上次自動備份</dt>
        <dd>{auto?.at ? formatDateTime(auto.at) : "—"} {auto ? <ResultChip kind={auto} /> : null}{auto?.ok === false && auto.errorText ? <span className="hint">　{auto.errorText}</span> : null}</dd>
        <dt>上次手動備份</dt>
        <dd>{manual?.at ? formatDateTime(manual.at) : "—"} {manual ? <ResultChip kind={manual} /> : null}{manual?.ok === false && manual.errorText ? <span className="hint">　{manual.errorText}</span> : null}</dd>
        <dt>備份資料夾</dt>
        <dd>{status?.folderUrl ? <a href={status.folderUrl} target="_blank" rel="noopener noreferrer">開啟「系統紀錄與備份」資料夾</a> : "第一次備份或同步時建立"}</dd>
      </dl>
      <div className="actions">
        <button className="btn btn-primary" type="button" disabled={busy || !status?.driveConnected} onClick={() => void backupNow()}>{progress ? "備份中…" : "立即備份"}</button>
      </div>
      {progress ? (
        <div className="backup-progress" role="status" aria-live="polite">
          <progress className="photo-progress" max={progress.total} value={progress.index} />
          <p className="hint">{progress.index < progress.total ? `正在讀取：${progress.label}（第 ${progress.page} 批）・已讀 ${progress.docs} 筆` : `正在存到雲端硬碟・共 ${progress.docs} 筆`}。請不要關閉這個頁面。</p>
        </div>
      ) : null}
      <Feedback state={fb.feedback} at="backup" />
      {status ? (
        <div className="backup-lists">
          <FileList title="自動備份" files={status.auto.files} />
          <FileList title="手動備份" files={status.manual.files} />
        </div>
      ) : null}

      <h3 className="section-title">系統紀錄試算表（查看用）</h3>
      <p className="hint">把摘要、最近 12 個月的操作紀錄、各類資料整理成「系統紀錄」試算表，放在「系統紀錄與備份」資料夾，和報表是不同的檔案。每按一次就整個覆寫成最新資料。</p>
      <dl className="facts">
        <dt>試算表</dt><dd>{status?.sheet.url ? <a href={status.sheet.url} target="_blank" rel="noopener noreferrer">開啟「系統紀錄」</a> : "尚未建立（第一次同步時建立）"}</dd>
        <dt>上次同步</dt><dd>{status?.sheet.syncedAt ? formatDateTime(status.sheet.syncedAt) : "—"}</dd>
      </dl>
      <div className="actions">
        <button className="btn" type="button" disabled={busy || !status?.driveConnected} onClick={() => void syncSheet()}>{syncing ? "同步中…" : "同步系統紀錄"}</button>
      </div>
      <Feedback state={fb.feedback} at="sheet" />

      {status && !status.driveConnected ? <p className="hint">請先到「{tabName("system")}」分頁連線 Google Drive。</p> : null}
      <p className="hint">備份檔和試算表含所有人的個人資料，請不要共用給別人。試算表只供查看；要還原資料時以 JSON 備份檔為準（步驟見操作手冊）。</p>
    </article>
  );
}
