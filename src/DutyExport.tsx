import { useCallback, useEffect, useState } from "react";
import { Feedback, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { runSteps } from "./steps";

// R47 (2026-12-11, D-089): 志工月／年執勤紀錄表 in 資料報表 → 匯出到雲端硬碟. The months offered come from the server: this
// year's up to the current month, and last year's until it has been archived. Read in steps (worker/dutyRecord.ts),
// then written as one Google spreadsheet per table in the Drive folder 報表 (the same file again next time).

type DutyStatus = {
  driveConnected: boolean;
  years: Array<{ year: number; months: number[] }>;
  files: Record<string, { url: string; at: string | null }>;
  feePerTime: number;
};
type Done = { title: string; url: string; counts: { rows: number; people: number; times: number } };

export const monthKey = (year: number, month: number) => `m${year}_${String(month).padStart(2, "0")}`;
export const yearKey = (year: number) => `y${year}`;

export default function DutyExport({ csrfToken }: { csrfToken: string }) {
  const [status, setStatus] = useState<DutyStatus | null>(null);
  const [year, setYear] = useState(0);
  const [month, setMonth] = useState(0);
  const [withTask, setWithTask] = useState(true);
  const [onlyServed, setOnlyServed] = useState(true);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try {
      const next = await getJson<DutyStatus>("/api/admin/reports/duty");
      setStatus(next);
      // the first time: this year and its latest month
      setYear(current => current || next.years[0]?.year || 0);
      setMonth(current => current || next.years[0]?.months.at(-1) || 0);
    } catch (caught) {
      fb.error("duty", errorOf(caught));
    }
    // load once; fb only sets a message
  }, []);
  useEffect(() => { void load(); }, [load]);

  const months = status?.years.find(y => y.year === year)?.months ?? [];
  function pickYear(value: number) {
    setYear(value);
    const list = status?.years.find(y => y.year === value)?.months ?? [];
    if (!list.includes(month)) setMonth(list.at(-1) ?? 0);
  }

  async function run(kind: "month" | "year") {
    setBusy(true);
    setDone(null);
    fb.clear();
    try {
      setStep("準備中");
      const start = await postJson("/api/admin/reports/duty/start", csrfToken,
        kind === "month" ? { kind, year, month, withTask, onlyServed } : { kind, year, withTask, onlyServed }) as { job: string };
      const result = await runSteps("/api/admin/reports/duty/step", csrfToken, start.job, answer => {
        const counts = answer.counts as { shifts?: number; times?: number } | undefined;
        if (answer.done !== true) setStep(answer.phase === "write" ? "正在寫入試算表" : `正在讀取班次（已讀 ${counts?.shifts ?? 0} 班、出席 ${counts?.times ?? 0} 人次）`);
      }) as unknown as Done;
      setDone(result);
      fb.ok("duty", `已匯出「${result.title}」：${result.counts.rows} 列、志工 ${result.counts.people} 位、合計 ${result.counts.times} 人次。`);
      await load();
    } catch (caught) {
      fb.error("duty", errorOf(caught));
    } finally {
      setBusy(false);
      setStep("");
    }
  }

  const monthFile = year && month ? status?.files[monthKey(year, month)] : undefined;
  const yearFile = year ? status?.files[yearKey(year)] : undefined;
  const fee = status?.feePerTime ?? 100;
  const off = busy || !status?.driveConnected || !year;
  return (
    <article className="card">
      <div className="card-head"><strong>志工執勤紀錄表</strong></div>
      <p className="hint">把值勤（固定班次、彈性時段）的出席整理成執勤紀錄表，一份一個 Google 試算表，放在報表資料夾。同一個月份（或年度）再匯出，會更新同一個檔案。</p>
      <div className="duty-form">
        <label className="field">年度
          <select className="input" value={year} disabled={busy || !status} onChange={event => pickYear(Number(event.target.value))}>
            {(status?.years ?? []).map(y => <option key={y.year} value={y.year}>{y.year} 年</option>)}
          </select>
        </label>
        <label className="field">月份（月執勤紀錄表）
          <select className="input" value={month} disabled={busy || !months.length} onChange={event => setMonth(Number(event.target.value))}>
            {months.map(m => <option key={m} value={m}>{m} 月</option>)}
          </select>
        </label>
      </div>
      <label className="check"><input type="checkbox" checked={withTask} disabled={busy} onChange={event => setWithTask(event.target.checked)} />加入「任務名稱」欄（第一欄）</label>
      <label className="check"><input type="checkbox" checked={onlyServed} disabled={busy} onChange={event => setOnlyServed(event.target.checked)} />只列出這段期間有值勤的志工（不勾：列出全部啟用中的志工）</label>
      <div className="actions">
        <button className="btn btn-primary" type="button" disabled={off || !month} onClick={() => void run("month")}>匯出月執勤紀錄表</button>
        <button className="btn" type="button" disabled={off} onClick={() => void run("year")}>匯出年執勤紀錄表</button>
      </div>
      {busy && step ? <p className="hint" role="status" aria-live="polite">{step}。請不要關閉這個頁面；中途關閉的話，再按一次即可。</p> : null}
      <Feedback state={fb.feedback} at="duty" />
      {done ? <p className="hint"><a href={done.url} target="_blank" rel="noopener noreferrer">開啟「{done.title}」</a></p> : null}
      {!done && monthFile ? <p className="hint">{year} 年 {month} 月已匯出過：<a href={monthFile.url} target="_blank" rel="noopener noreferrer">開啟</a>（{formatDateTime(monthFile.at)}）</p> : null}
      {!done && yearFile ? <p className="hint">{year} 年度已匯出過：<a href={yearFile.url} target="_blank" rel="noopener noreferrer">開啟</a>（{formatDateTime(yearFile.at)}）</p> : null}
      <dl className="facts">
        <dt>月表</dt><dd>一天一列（加任務名稱時：一天一個任務一列），格子是時數；同一天做兩班寫成「3/3」，算 2 次</dd>
        <dt>年表</dt><dd>一個月一列（加任務名稱時：一個月一個任務一列），格子是當月時數合計</dd>
        <dt>金額</dt><dd>交通誤餐費、帳戶轉匯總額都是每人次 {fee} 元</dd>
        <dt>列印</dt><dd>在試算表按「檔案 → 列印」：方向選「橫向」、縮放選「符合寬度」，「頁首和頁尾」勾「重複凍結的列」，每一頁都會印出標題與表頭</dd>
      </dl>
    </article>
  );
}
