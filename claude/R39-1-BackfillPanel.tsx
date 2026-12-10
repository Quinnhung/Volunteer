import { useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, errorText, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";
import { fetchData, peekData, putData, useData } from "./dataCache";
import { postWithRetry } from "./steps";
import { BACKFILL_COLUMNS, MAX_ROWS, checkRows, groupShifts, requestsOf, templateCsv, totalsOf } from "./backfill";
import type { Person, Row } from "./backfill";

// R39 (2026-12-10, D-080): 補登服務紀錄. A super admin turns the tool on in 系統設定 (BackfillSwitch); while it is on,
// admins see BackfillTool at the top of 任務管理: paste rows from the template, check them, then add them.

type Status = { enabled: boolean; updatedAt: string | null };
const STATUS_URL = "/api/admin/backfill";
const STATUS_MAX_AGE_MS = 60_000;
const SKIP_TEXT: Record<string, string> = {
  ALREADY_RECORDED: "已經有這筆紀錄（略過）",
  NOT_VOLUNTEER: "名冊裡沒有這位志工",
  SHIFT_CANCELLED: "這個班次已被取消",
};

/** 系統設定: turn the tool on or off (super admin). */
export function BackfillSwitch({ csrfToken }: { csrfToken: string }) {
  const status = useData<Status>(STATUS_URL, STATUS_MAX_AGE_MS);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();
  const on = status.data?.enabled === true;

  async function toggle() {
    const question = on
      ? "確定要關閉補登？\n\n關閉後「" + tabName("tasks") + "」不再顯示補登工具；已經補登的紀錄不受影響。"
      : "確定要開啟補登服務紀錄？\n\n開啟後，管理員在「" + tabName("tasks") + "」最上方會看到「補登服務紀錄」，可以從試算表整批貼上過去的服務紀錄。補登完成後請回來關閉。";
    if (!window.confirm(question)) return;
    setBusy(true);
    fb.clear();
    try {
      const result = await postJson(STATUS_URL + "/switch", csrfToken, { enabled: !on }) as Status;
      putData(STATUS_URL, result);
      fb.ok("backfill-switch", result.enabled ? "已開啟補登；請到「" + tabName("tasks") + "」使用" : "已關閉補登");
    } catch (caught) {
      fb.error("backfill-switch", errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  if (status.error) return <Feedback state={{ kind: "error", at: "backfill-switch", text: errorText(status.error) }} at="backfill-switch" />;
  if (!status.data) return <p className="hint">載入中…</p>;
  return (
    <div className="stack">
      <div className={"gate-status " + (on ? "gate-closed" : "gate-open")}>
        <strong>{on ? "補登開啟中" : "補登已關閉（平常請保持關閉）"}</strong>
        <span className="hint">{on
          ? "管理員在「" + tabName("tasks") + "」最上方可以整批貼上過去的服務紀錄。補登完成後請關閉。" + (status.data.updatedAt ? "（" + formatDateTime(status.data.updatedAt) + " 開啟）" : "")
          : "要補登過去的服務紀錄（例如網站啟用前的紀錄）時再開啟。開啟後，管理員在「" + tabName("tasks") + "」最上方會看到補登工具，可以把試算表範本的內容整批貼上。"}</span>
      </div>
      <div className="actions">
        <button className={"btn" + (on ? " btn-danger" : "")} type="button" disabled={busy} onClick={() => void toggle()}>{on ? "關閉補登" : "開啟補登"}</button>
      </div>
      <Feedback state={fb.feedback} at="backfill-switch" />
    </div>
  );
}

/** 任務管理: the tool itself (admins), shown only while it is turned on. */
export function BackfillTool({ csrfToken, onAdded }: { csrfToken: string; onAdded: () => void }) {
  const status = useData<Status>(STATUS_URL, STATUS_MAX_AGE_MS);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [tooMany, setTooMany] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<{ added: number; hours: number; tasksCreated: number; shiftsCreated: number; skipped: Array<{ title: string; date: string; time: string; sub: string; reason: string }> } | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const fb = useFeedback();
  if (!status.data?.enabled) return null;

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([templateCsv()], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "補登服務紀錄範本.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function check() {
    setBusy(true);
    fb.clear();
    setResult(null);
    try {
      const list = (await getJson<{ items: Person[] }>(STATUS_URL + "/people")).items;
      setPeople(list);
      const checked = checkRows(text, list, Date.now());
      setRows(checked.rows);
      setTooMany(checked.tooMany);
      if (checked.rows.length === 0) fb.error("backfill", "沒有讀到任何資料列。請從範本複製（含或不含第一列欄位名稱）貼到上面的框。");
    } catch (caught) {
      fb.error("backfill", errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    if (!rows) return;
    const requests = requestsOf(groupShifts(rows));
    const totals = totalsOf(rows);
    if (!window.confirm("確定要補登 " + totals.ok + " 人次、" + totals.hours + " 小時（" + totals.tasks + " 個任務、" + totals.shifts + " 個班次）？\n\n補登的任務會和一般已結束的任務一樣列在「" + tabName("tasks") + "」，出席與時數會算進志工的服務紀錄。")) return;
    setBusy(true);
    fb.clear();
    const sum = { added: 0, hours: 0, tasksCreated: 0, shiftsCreated: 0, skipped: [] as Array<{ title: string; date: string; time: string; sub: string; reason: string }> };
    try {
      for (let i = 0; i < requests.length; i += 1) {
        setProgress("補登中 " + (i + 1) + "／" + requests.length);
        const answer = await postWithRetry(STATUS_URL + "/rows", csrfToken, { shifts: requests[i] }) as typeof sum;
        sum.added += answer.added; sum.hours += answer.hours; sum.tasksCreated += answer.tasksCreated; sum.shiftsCreated += answer.shiftsCreated;
        sum.skipped.push(...answer.skipped);
      }
      setResult(sum);
      setRows(null);
      setText("");
      fb.ok("backfill", "已補登 " + sum.added + " 人次、" + sum.hours + " 小時" + (sum.skipped.length ? "；" + sum.skipped.length + " 筆略過" : ""));
    } catch (caught) {
      if (sum.added) setResult(sum);
      fb.error("backfill", errorOf(caught) + (sum.added ? "（已補登 " + sum.added + " 人次；修正後再貼一次，已補登的會自動略過）" : ""));
    } finally {
      setBusy(false);
      setProgress("");
      onAdded();
      if (peekData("/api/admin/tasks?archived=1")) void fetchData("/api/admin/tasks?archived=1").catch(() => undefined);
    }
  }

  const totals = rows ? totalsOf(rows) : null;
  const problems = rows ? rows.filter((row) => row.errors.length || row.warnings.length) : [];
  const nameOf = (sub: string) => people.find((p) => p.sub === sub)?.name || sub.slice(-4);
  return (
    <section className="invite-fold" aria-label="補登服務紀錄">
      <button className="invite-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>補登服務紀錄 <StatusChip tone="amber">開啟中</StatusChip></span><span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <div className="stack">
          <p className="hint">從試算表一次貼上過去的服務紀錄：一列是一個人參加一個班次。欄位依序為 {BACKFILL_COLUMNS.join("、")}（志工編號和姓名填一個即可，兩個都填時以編號為準）。
            同一年、同一個活動名稱會成為一個任務，同一天同一開始時間是一個班次；補登的任務和一般已結束的任務一樣（志工看不到、不能登記），出席已標好。一次最多 {MAX_ROWS} 列，同一筆貼兩次不會重複。</p>
          <div className="actions"><button className="btn btn-small" type="button" onClick={downloadTemplate}>下載範本（CSV）</button></div>
          <label className="field">
            <span>貼上試算表內容</span>
            <textarea className="input backfill-paste" rows={8} value={text} spellCheck={false} placeholder={BACKFILL_COLUMNS.join("\t")}
              onChange={(event) => { setText(event.target.value); setRows(null); }} />
          </label>
          <div className="actions">
            <button className="btn" type="button" disabled={busy || !text.trim()} onClick={() => void check()}>檢查</button>
            {rows && totals && totals.ok > 0 && totals.errors === 0 && !tooMany
              ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void add()}>補登 {totals.ok} 人次</button> : null}
            {progress ? <span className="hint" role="status">{progress}</span> : null}
          </div>
          <Feedback state={fb.feedback} at="backfill" />
          {rows && totals ? (
            <div className="stack">
              <p className="section-intro" role="status">
                共 {totals.rows} 列：可以補登 {totals.ok} 人次、{totals.hours} 小時（{totals.years.join("、")} 年，{totals.tasks} 個任務、{totals.shifts} 個班次）
                {totals.errors ? `；${totals.errors} 列有錯誤，請在試算表修正後重新貼上` : ""}{tooMany ? `；超過 ${MAX_ROWS} 列，請分批貼上` : ""}
              </p>
              {problems.length ? (
                <div className="table-wrap"><table className="data-table backfill-table">
                  <thead><tr><th className="num">列</th><th>內容</th><th>問題</th></tr></thead>
                  <tbody>{problems.slice(0, 200).map((row) => (
                    <tr key={row.line} className={row.errors.length ? "backfill-error" : ""}>
                      <td className="num">{row.line}</td>
                      <td>{[row.date, row.time, row.title, row.code || row.name].filter(Boolean).join("　")}</td>
                      <td>{[...row.errors, ...row.warnings].join("；")}</td>
                    </tr>))}</tbody>
                </table></div>
              ) : null}
              {totals.people.length ? (
                <details className="backfill-people">
                  <summary>每位志工補登的次數與時數（{totals.people.length} 位）</summary>
                  <div className="table-wrap"><table className="data-table">
                    <thead><tr><th>姓名</th><th className="num">次數</th><th className="num">時數</th></tr></thead>
                    <tbody>{totals.people.map((p) => <tr key={p.name}><td>{p.name}</td><td className="num">{p.count}</td><td className="num">{p.hours}</td></tr>)}</tbody>
                  </table></div>
                </details>
              ) : null}
            </div>
          ) : null}
          {result ? (
            <div className="stack" role="status">
              <p className="section-intro">補登完成：{result.added} 人次、{result.hours} 小時；新增 {result.tasksCreated} 個任務、{result.shiftsCreated} 個班次。
                可在「{tabName("tasks")}」選「已結束」查看；志工在「{tabName("mine")}」的服務紀錄最多 10 分鐘內會看到（重新整理就立即看到）。</p>
              {result.skipped.length ? (
                <div className="table-wrap"><table className="data-table">
                  <thead><tr><th>班次</th><th>志工</th><th>原因</th></tr></thead>
                  <tbody>{result.skipped.slice(0, 200).map((s, i) => (
                    <tr key={i}><td>{s.date} {s.time} {s.title}</td><td>{nameOf(s.sub)}</td><td>{SKIP_TEXT[s.reason] ?? s.reason}</td></tr>))}</tbody>
                </table></div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
