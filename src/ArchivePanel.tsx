import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";
import { runSteps } from "./steps";

// R40 (2026-12-10, D-081): 年度封存 on 資料報表. Super admins archive last year in two halves (worker/archive.ts): the
// files first (nothing changes online; a list of what to fix when something is not ready), then — after checking the
// spreadsheet and confirming — every volunteer's history is written and the year's data deleted. Both halves run in
// steps (steps.ts) and can be continued later (e.g. the next day when the daily quota ran out). Every admin can read
// the summary of an archived year (one document per year).

// R41 (D-082): present = every attendance; hours = service hours (值勤); trainingHours = 增能課程; events = 活動 attended
type Counts = { tasks: number; shifts: number; registrations: number; present: number; hours: number; trainingHours?: number; events?: number; people: number; photos: number; photoDays: number; auditLogs: number };
type Job = {
  id: string; year: string; phase: string; label: string; expired: boolean; second: boolean; counts: Counts;
  problems: string[]; problemCount: number; files: { jsonUrl: string; jsonName: string; sheetUrl: string } | null;
  deleteLabel: string | null; deleted: Record<string, number> | null; startedAt: string; builtAt: string | null;
};
type YearItem = {
  year: string; status: "done" | "archiving"; tasks: number; shifts: number; present: number; hours: number; trainingHours?: number; events?: number; people: number; photos: number; auditLogs: number;
  jsonUrl: string | null; sheetUrl: string | null; archivedAt: string | null; doneAt: string | null;
};
type Status = { currentYear: string; years: YearItem[]; candidates?: string[]; job?: Job | null };
type TaskSummary = { title: string; kind?: string; location: string; first: string; last: string; shifts: number; people: number; times: number; hours: number; attendees: Array<[string, number, number]> };
type Summary = { year: string; status: string; jsonUrl: string; sheetUrl: string; summary: { counts: Counts; tasks: TaskSummary[]; photoDays: Array<[string, number, string]> } };

const BUILD_PHASES = new Set(["shifts", "tasks", "cross", "regs", "photos", "photoDays", "audit", "json", "sheet", "records"]);
const isSundayInTaiwan = () => new Date(Date.now() + 8 * 3600_000).getUTCDay() === 0;
const slash = (date: string) => date.replace(/-/g, "/");

function CountList({ counts }: { counts: Counts }) {
  return (
    <dl className="facts">
      <dt>任務／班次</dt><dd>{counts.tasks} 個任務・{counts.shifts} 個班次</dd>
      <dt>出席</dt><dd>{counts.people} 位志工・共 {counts.present} 人次</dd>
      <dt>時數</dt><dd>服務 {counts.hours} 小時・訓練 {counts.trainingHours ?? 0} 小時・活動出席 {counts.events ?? 0} 人次</dd>
      <dt>照片上傳紀錄</dt><dd>{counts.photos} 個檔案（{counts.photoDays} 個活動日期；檔案本身留在雲端硬碟）</dd>
      <dt>操作紀錄</dt><dd>{counts.auditLogs} 筆</dd>
    </dl>
  );
}

function YearSummary({ year }: { year: string }) {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [openTask, setOpenTask] = useState(-1);
  useEffect(() => {
    getJson<Summary>(`/api/admin/archive/years/${year}`).then(setData, (caught) => setError(errorOf(caught)));
  }, [year]);
  if (error) return <p className="feedback feedback-error" role="alert">{error}</p>;
  if (!data) return <p className="hint">載入中…</p>;
  const { tasks, photoDays } = data.summary;
  return (
    <div className="stack archive-summary">
      {tasks.length === 0 ? <p className="hint">這一年沒有任務</p> : (
        <ul className="history-years">
          {tasks.map((t, i) => (
            <li key={t.title + t.first + i}>
              <button className="history-year" type="button" aria-expanded={openTask === i} onClick={() => setOpenTask(openTask === i ? -1 : i)}>
                <strong>{t.title}{t.kind && t.kind !== "固定班次" && t.kind !== "彈性時段" ? <span className="tag tag-inline">{t.kind}</span> : null}</strong>
                <span>{slash(t.first)}{t.last !== t.first ? "～" + slash(t.last) : ""}{t.location ? "・" + t.location : ""}・{t.shifts} 班・{t.people} 人・{t.kind === "活動" ? `${t.times} 人次` : `${t.hours} 小時`}</span>
                <span aria-hidden="true">{openTask === i ? "▴" : "▸"}</span>
              </button>
              {openTask === i ? (
                t.attendees.length === 0 ? <p className="hint">沒有出席紀錄</p> : (
                  <div className="record-list">
                    {t.attendees.map(([name, count, hours], j) => (
                      <div className="record-row" key={name + j}>
                        <span className="record-main"><strong>{name}</strong></span>
                        <StatusChip tone="green">{t.kind === "活動" ? `${count} 次` : `${count} 次・${hours} 小時`}</StatusChip>
                      </div>
                    ))}
                  </div>
                )
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {photoDays.length > 0 ? (
        <div>
          <p className="hint"><strong>照片資料夾（依活動日期）</strong></p>
          <ul className="archive-photo-days">
            {photoDays.map(([date, count, url]) => (
              <li key={date}>{url ? <a href={url} target="_blank" rel="noopener noreferrer">{slash(date)}</a> : slash(date)}<span className="hint">　{count} 個檔案</span></li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export default function ArchivePanel({ csrfToken, superAdmin, inFold = false, onChanged = () => {} }: {
  csrfToken: string; superAdmin: boolean; inFold?: boolean;
  /** R41: after a step that changes what the fold's title says (the page asks /api/admin/backup/status again) */
  onChanged?: () => void;
}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [year, setYear] = useState("");
  const [running, setRunning] = useState("");
  const [openYear, setOpenYear] = useState("");
  const fb = useFeedback();

  const load = useCallback(async () => {
    try {
      const next = await getJson<Status>("/api/admin/archive");
      setStatus(next);
      setYear(old => old && next.candidates?.includes(old) ? old : next.candidates?.[0] ?? "");
    } catch (caught) { fb.error("archive", errorOf(caught)); }
    // load once; fb only sets a message
  }, []);
  useEffect(() => { void load(); }, [load]);

  const job = status?.job ?? null;
  const busy = running !== "";

  function progressOf(answer: Record<string, unknown>): string {
    const counts = answer.counts as Counts | undefined;
    if (answer.phase === "delete") {
      const deleted = Object.values((answer.deleted as Record<string, number> | null) ?? {}).reduce((t, n) => t + n, 0);
      return `刪除線上資料：${String(answer.deleteLabel ?? "")}（已刪除 ${deleted} 筆）`;
    }
    const detail = counts ? `・班次 ${counts.shifts} 個、登記 ${counts.registrations} 筆、照片 ${counts.photos} 個、操作紀錄 ${counts.auditLogs} 筆` : "";
    return String(answer.label ?? "") + (answer.phase === "history" ? "" : detail);
  }

  async function steps(jobId: string, second: boolean) {
    return await runSteps("/api/admin/archive/step", csrfToken, jobId, answer => setRunning(progressOf(answer)),
      answer => second ? answer.finished === true : answer.done === true);
  }

  async function makeFiles(continueJob?: Job) {
    fb.clear();
    setRunning("準備中");
    try {
      const jobId = continueJob ? continueJob.id : String((await postJson("/api/admin/archive/start", csrfToken, { year }) as { job: string }).job);
      const last = await steps(jobId, false);
      if (last.phase === "blocked") fb.error("archive", "還有需要先處理的事項，請看下面的清單。");
      else fb.ok("archive", "封存檔已經放到雲端硬碟「年度封存」資料夾。請打開試算表檢查，沒問題再按「確認封存」。");
    } catch (caught) {
      fb.error("archive", errorOf(caught));
    } finally {
      setRunning("");
      await load();
      onChanged();
    }
  }

  async function confirmArchive(target: Job) {
    if (!window.confirm(`確定封存 ${target.year} 年？\n\n確認後會先把服務紀錄寫進每位志工的「歷年服務紀錄」，再從網站刪除這一年的任務、班次、登記、照片上傳紀錄和操作紀錄（照片檔案留在雲端硬碟）。刪除後無法從網站復原，只能看封存檔。`)) return;
    fb.clear();
    setRunning("寫入志工的歷年服務紀錄");
    try {
      await postJson("/api/admin/archive/confirm", csrfToken, { job: target.id });
      await steps(target.id, true);
      fb.ok("archive", `${target.year} 年的年度封存完成。`);
    } catch (caught) {
      fb.error("archive", errorOf(caught) + "。可以稍後回到這裡按「繼續封存」。");
    } finally {
      setRunning("");
      await load();
      onChanged();
    }
  }

  async function continueArchive(target: Job) {
    fb.clear();
    setRunning(target.label);
    try {
      await steps(target.id, true);
      fb.ok("archive", `${target.year} 年的年度封存完成。`);
    } catch (caught) {
      fb.error("archive", errorOf(caught) + "。可以稍後再按「繼續封存」。");
    } finally {
      setRunning("");
      await load();
      onChanged();
    }
  }

  async function cancel(target: Job) {
    fb.clear();
    try {
      await postJson("/api/admin/archive/cancel", csrfToken, { job: target.id });
      fb.ok("archive", "已取消。已經放到雲端硬碟的封存檔不會自動刪除，不需要的話可以自己刪掉。");
    } catch (caught) {
      fb.error("archive", errorOf(caught));
    } finally {
      await load();
      onChanged();
    }
  }

  const candidates = status?.candidates ?? [];
  const building = job && BUILD_PHASES.has(job.phase) && !job.expired;
  return (
    <article className="card" id="annual-archive">
      {inFold && !superAdmin ? null : (
        <div className="card-head">
          {inFold ? null : <strong className="card-title-lg">年度封存</strong>}
          {superAdmin ? <StatusChip tone="blue">只有超級管理員可以封存</StatusChip> : null}
        </div>
      )}
      <p className="hint">每年 1 月把前一年（1 月 1 日到 12 月 31 日，依班次開始時間）的服務紀錄整理成封存檔，放到雲端硬碟「年度封存」資料夾，再從網站刪除那一年的任務、班次、登記、照片上傳紀錄和操作紀錄，讓網站一直維持在免費用量內。照片檔案留在雲端硬碟；志工在「{tabName("mine")}」→「歷年服務紀錄」看得到自己每一年的紀錄。</p>

      {superAdmin && status ? (
        <div className="stack">
          {job?.second ? (
            <div className="feedback feedback-warn" role="status">
              <p>{job.year} 年的封存還沒完成（{job.deleteLabel ? "刪除線上資料：" + job.deleteLabel : job.label}）。請按「繼續封存」把它做完；今天的資料庫用量用完的話，明天下午 4 點後再按。</p>
              <div className="actions"><button className="btn btn-primary" type="button" disabled={busy} onClick={() => void continueArchive(job)}>{busy ? "封存中…" : "繼續封存"}</button></div>
            </div>
          ) : (
            <>
              <ol className="archive-steps">
                <li>先在下面「系統紀錄與備份」按「立即備份」。{isSundayInTaiwan() ? <strong>今天（星期日）凌晨有自動備份，建議改天再封存，避免超過每日免費用量。</strong> : null}</li>
                <li>選年度，按「產生封存檔」：檢查那一年的任務都已「關閉封存」、出席都確認了，再把資料存成 JSON 檔和試算表（網站上的資料還不會動）。</li>
                <li>打開試算表檢查，沒問題再按「確認封存」。</li>
              </ol>
              {candidates.length === 0 ? <p className="hint">目前沒有可以封存的年度（{status.currentYear} 年的紀錄要到明年才能封存）。</p> : (
                <div className="actions">
                  <label className="inline-fields">年度
                    <select className="input input-short" value={year} disabled={busy} onChange={event => setYear(event.target.value)}>
                      {candidates.map(y => <option key={y} value={y}>{y} 年</option>)}
                    </select>
                  </label>
                  <button className="btn btn-primary" type="button" disabled={busy || !year} onClick={() => void makeFiles()}>{busy ? "處理中…" : "產生封存檔"}</button>
                  {building && !busy ? <button className="btn" type="button" onClick={() => void makeFiles(job)}>繼續產生 {job.year} 年</button> : null}
                </div>
              )}
              {job?.expired ? <p className="hint">上次產生的 {job.year} 年封存檔已逾時，請重新按「產生封存檔」。</p> : null}
              {job?.phase === "blocked" ? (
                <div className="feedback feedback-error" role="alert">
                  <p><strong>{job.year} 年還不能封存，請先處理：</strong></p>
                  <ul className="archive-problems">{job.problems.map((text, i) => <li key={i}>{text}</li>)}</ul>
                  {job.problemCount > job.problems.length ? <p>還有 {job.problemCount - job.problems.length} 項沒有列出。</p> : null}
                  <p>處理好之後再按一次「產生封存檔」。</p>
                </div>
              ) : null}
              {job?.phase === "ready" && !job.expired ? (
                <div className="archive-ready">
                  <p><strong>{job.year} 年的封存檔已完成</strong>（{job.builtAt ? formatDateTime(job.builtAt) : ""}；要在 24 小時內確認）</p>
                  <CountList counts={job.counts} />
                  <p className="hint">
                    {job.files?.sheetUrl ? <a href={job.files.sheetUrl} target="_blank" rel="noopener noreferrer">開啟試算表「{job.year}年度服務紀錄」</a> : null}
                    {job.files?.jsonUrl ? <>　<a href={job.files.jsonUrl} target="_blank" rel="noopener noreferrer">JSON 檔</a></> : null}
                  </p>
                  <div className="actions">
                    <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void confirmArchive(job)}>確認封存 {job.year} 年</button>
                    <button className="btn" type="button" disabled={busy} onClick={() => void cancel(job)}>取消</button>
                  </div>
                </div>
              ) : null}
            </>
          )}
          {busy ? <p className="hint" role="status" aria-live="polite">正在處理：{running}。請不要關閉這個頁面；中途關閉的話，回到這裡就能繼續。</p> : null}
        </div>
      ) : null}
      <Feedback state={fb.feedback} at="archive" />

      <h3 className="section-title">已封存的年度</h3>
      {!status ? <p className="hint">載入中…</p> : status.years.length === 0 ? <p className="hint">還沒有封存過任何年度</p> : (
        <ul className="history-years">
          {status.years.map(item => (
            <li key={item.year}>
              <button className="history-year" type="button" aria-expanded={openYear === item.year} onClick={() => setOpenYear(openYear === item.year ? "" : item.year)}>
                <strong>{item.year} 年</strong>
                <span>{item.tasks} 個任務・{item.people} 位志工・服務 {item.hours} 小時・訓練 {item.trainingHours ?? 0} 小時・活動 {item.events ?? 0} 人次・照片 {item.photos} 個</span>
                {item.status === "done" ? <StatusChip tone="green">已封存</StatusChip> : <StatusChip tone="amber">封存中</StatusChip>}
              </button>
              {openYear === item.year ? (
                <div className="stack">
                  <p className="hint">
                    {item.sheetUrl ? <a href={item.sheetUrl} target="_blank" rel="noopener noreferrer">試算表</a> : null}
                    {item.jsonUrl ? <>　<a href={item.jsonUrl} target="_blank" rel="noopener noreferrer">JSON 檔</a></> : null}
                    {item.doneAt ? `　封存於 ${formatDateTime(item.doneAt)}` : ""}
                  </p>
                  <YearSummary year={item.year} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <p className="hint">封存檔在超級管理員的雲端硬碟，含所有人的個人資料；其他管理員要打開，請超級管理員個別共用，不要公開分享。</p>
    </article>
  );
}
