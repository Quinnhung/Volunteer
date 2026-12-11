import { useState } from "react";
import type { ChangeEvent } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf } from "./scheduleFormat";
import { postWithRetry } from "./steps";
import { BackupFileError, ROLE_COLLECTIONS, labeller, parseBackup, runRestore, taipeiStamp } from "./restore";
import type { BackupFile, BackupGroup, BatchAnswer } from "./restore";
import { tabName } from "./siteState";

// R44 (2026-12-11, D-085): 從備份補回, inside 系統紀錄與備份 (super admin). The chosen backup file is read in this
// browser; its documents go to the server in batches (worker/restore.ts), first to compare (nothing written), then
// to put back only what the database does not have. Existing data is never changed or deleted.

const PATH = "/api/admin/restore/batch";
const EXAMPLES = 5;
type Check = { same: number; different: string[]; missing: string[] };
type Progress = { done: number; total: number; label: string; writing: boolean };

export default function RestorePanel({ csrfToken, disabled }: { csrfToken: string; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<BackupFile | null>(null);
  const [fileName, setFileName] = useState("");
  const [checks, setChecks] = useState<Record<string, Check> | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [written, setWritten] = useState<Record<string, number> | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const fb = useFeedback();
  const busy = progress !== null;

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    fb.clear();
    setFile(null); setChecks(null); setSelected(new Set()); setWritten(null);
    const chosen = event.target.files?.[0];
    if (!chosen) return;
    setFileName(chosen.name);
    try {
      setFile(parseBackup(await chosen.text()));
    } catch (caught) {
      fb.error("restore", errorOf(caught instanceof BackupFileError ? caught : new Error("RESTORE_FILE_INVALID")));
    }
  }

  /** Sends the documents of the groups in batches (restore.ts runRestore); the answers per group. */
  function send(f: BackupFile, picks: Array<{ group: BackupGroup; ids: Set<string> | null }>, mode: "check" | "missing") {
    return runRestore(f, picks, mode, body => postWithRetry(PATH, csrfToken, body) as Promise<BatchAnswer>,
      (done, total, label) => setProgress({ done, total, label, writing: mode === "missing" }));
  }

  async function check() {
    if (!file) return;
    fb.clear(); setChecks(null); setSelected(new Set()); setWritten(null);
    try {
      const answers = await send(file, file.groups.filter(group => group.docs.length > 0).map(group => ({ group, ids: null })), "check");
      const result: Record<string, Check> = {};
      for (const group of file.groups) result[group.id] = answers[group.id] ?? { same: 0, different: [], missing: [] };
      setChecks(result);
      const missing = Object.values(result).reduce((sum, item) => sum + item.missing.length, 0);
      fb.ok("restore", missing === 0 ? "檢查完成：目前的資料庫沒有缺少這份備份裡的資料。" : `檢查完成：有 ${missing} 筆資料目前的資料庫沒有。勾選要補回的資料後按「補回」。`);
    } catch (caught) {
      fb.error("restore", errorOf(caught));
    } finally {
      setProgress(null);
    }
  }

  async function restore() {
    if (!file || !checks) return;
    const groups = file.groups.filter(group => selected.has(group.id) && (checks[group.id]?.missing.length ?? 0) > 0);
    if (groups.length === 0) return;
    const lines = groups.map(group => `${group.label} ${checks[group.id].missing.length} 筆`).join("、");
    const roles = groups.some(group => ROLE_COLLECTIONS.has(group.id)) ? "\n補回的志工或管理員會恢復原本的資格（例如備份之後被註銷的人），請確認名單。" : "";
    if (!window.confirm(`將從 ${taipeiStamp(file.createdAt)} 的備份補回：${lines}。\n只會新增目前沒有的資料，不會修改或刪除現有資料。${roles}\n建議先按上方「立即備份」保留目前的資料。\n\n確定要補回？`)) return;
    fb.clear();
    try {
      const answers = await send(file, groups.map(group => ({ group, ids: new Set(checks[group.id].missing) })), "missing");
      const counts: Record<string, number> = {};
      for (const group of groups) counts[group.id] = answers[group.id]?.written.length ?? 0;
      setWritten(counts);
      const sum = Object.values(counts).reduce((a, b) => a + b, 0);
      // what was put back is no longer missing
      setChecks(old => {
        if (!old) return old;
        const next = { ...old };
        for (const group of groups) {
          const back = new Set(answers[group.id]?.written ?? []);
          next[group.id] = { ...old[group.id], missing: old[group.id].missing.filter(id => !back.has(id)), same: old[group.id].same + back.size };
        }
        return next;
      });
      setSelected(new Set());
      fb.ok("restore", `已補回 ${sum} 筆。請檢查${tabName("roster")}、${tabName("tasks")}與${tabName("mine")}（操作手冊第 26 節）。`);
    } catch (caught) {
      fb.error("restore", errorOf(caught) + "（已補回的資料留著；再按一次「檢查」會看到還缺哪些）");
    } finally {
      setProgress(null);
    }
  }

  const label = file ? labeller(file) : null;
  const toggle = (id: string) => setSelected(old => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const missingGroups = file && checks ? file.groups.filter(group => (checks[group.id]?.missing.length ?? 0) > 0) : [];
  const chosenCount = missingGroups.filter(group => selected.has(group.id)).reduce((sum, group) => sum + checks![group.id].missing.length, 0);

  return (
    <section className="invite-fold" aria-label="從備份補回資料">
      <button className="invite-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>從備份補回資料</span><span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <div className="stack">
          <p className="hint">用上面的 JSON 備份檔，把目前資料庫裡<strong>沒有</strong>的資料補回來，例如被誤刪的任務，或資料庫清空後重建。只會新增缺少的資料，<strong>不會修改或刪除現有的資料</strong>；備份之後才新增或修改的資料維持原樣。</p>
          <ol className="hint restore-steps">
            <li>開啟「系統紀錄與備份」資料夾，在要用的備份檔上按右鍵 →「下載」。</li>
            <li>在下面選擇那個檔案（只在這個瀏覽器裡讀取，不會把整個檔案上傳）。</li>
            <li>按「檢查」，看哪些資料和目前的不一樣（不會寫入）。</li>
            <li>勾選要補回的資料，按「補回」。</li>
          </ol>
          <label className="restore-file">
            <span>備份檔</span>
            <input type="file" accept=".json,application/json" disabled={disabled || busy} onChange={event => void choose(event)} />
          </label>
          {file ? (
            <dl className="facts">
              <dt>檔案</dt><dd>{fileName}</dd>
              <dt>備份時間</dt><dd>{taipeiStamp(file.createdAt)}（{file.kind === "auto" ? "自動" : file.kind === "manual" ? "手動" : "備份"}）・共 {file.total} 筆</dd>
            </dl>
          ) : null}
          {file && file.unknown.length > 0 ? <p className="hint">這份備份還有這個工具不認得的資料，不會補回：{file.unknown.join("、")}</p> : null}
          {file ? (
            <div className="actions">
              <button className="btn" type="button" disabled={disabled || busy} onClick={() => void check()}>{progress && !progress.writing ? "檢查中…" : "檢查（不會寫入）"}</button>
            </div>
          ) : null}
          {progress ? (
            <div className="backup-progress" role="status" aria-live="polite">
              <progress className="photo-progress" max={Math.max(1, progress.total)} value={progress.done} />
              <p className="hint">{progress.writing ? "正在補回" : "正在檢查"}：{progress.label}。請不要關閉這個頁面。</p>
            </div>
          ) : null}
          <Feedback state={fb.feedback} at="restore" />
          {file && checks ? (
            <>
              <div className="table-wrap"><table className="data-table restore-table">
                <thead><tr><th>資料</th><th className="num">備份</th><th className="num">相同</th><th className="num">不同</th><th className="num">缺少</th><th>補回</th></tr></thead>
                <tbody>
                  {file.groups.map(group => {
                    const item = checks[group.id];
                    const missing = item?.missing.length ?? 0;
                    return (
                      <tr key={group.id}>
                        <td>{group.label}{ROLE_COLLECTIONS.has(group.id) && missing > 0 ? <> <StatusChip tone="amber">會恢復資格</StatusChip></> : null}</td>
                        <td className="num">{group.docs.length}</td>
                        <td className="num">{item?.same ?? 0}</td>
                        <td className="num">{item?.different.length ?? 0}</td>
                        <td className="num">{missing}</td>
                        <td>{missing > 0 ? <label className="restore-pick"><input type="checkbox" checked={selected.has(group.id)} disabled={busy} onChange={() => toggle(group.id)} /><span className="restore-pick-text">補回</span></label>
                          : written?.[group.id] ? <span className="hint">已補回 {written[group.id]}</span> : <span className="hint">—</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
              {missingGroups.length > 0 ? (
                <details className="restore-examples">
                  <summary>看缺少的是哪些</summary>
                  <ul>
                    {missingGroups.map(group => {
                      const ids = checks[group.id].missing;
                      const docs = new Map(group.docs.map(doc => [doc.id, doc]));
                      const names = ids.slice(0, EXAMPLES).map(id => label!(group.id, docs.get(id) ?? { id, fields: {} }));
                      return <li key={group.id}><strong>{group.label}</strong>：{names.join("、")}{ids.length > EXAMPLES ? `…等 ${ids.length} 筆` : ""}</li>;
                    })}
                  </ul>
                </details>
              ) : null}
              <p className="hint">「不同」是備份之後被修改過的資料，這個工具不會覆蓋。需要改回備份的內容時，請把那幾類資料告訴開發者。</p>
              {missingGroups.length > 0 ? (
                <div className="actions">
                  <button className="btn" type="button" disabled={busy} onClick={() => setSelected(new Set(missingGroups.map(group => group.id)))}>全部勾選</button>
                  <button className="btn btn-primary" type="button" disabled={disabled || busy || chosenCount === 0} onClick={() => void restore()}>
                    {progress?.writing ? "補回中…" : `補回勾選的資料（${chosenCount} 筆）`}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
