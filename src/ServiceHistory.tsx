import { useState } from "react";
import { StatusChip } from "./Feedback";
import { useData } from "./dataCache";
import { errorText } from "./scheduleFormat";
import { grandTotal, yearRows, type ArchivedYear, type CurrentYear, type PendingYear } from "./serviceYears";

export type { PendingYear } from "./serviceYears";

// R40 (2026-12-10, D-081): 歷年服務紀錄 — a fold below 「YYYY年服務紀錄」 (我的班表) and in 志工名冊 → 排班. Each year is one
// row (出席次數與時數), newest first; a row opens to that year's shifts. Years that are archived come from
// serviceHistory/{sub} (read only when the fold is opened); an earlier year still online (January, before the annual
// archive) is shown at the top as 「YYYY年（整理中）」. The last line adds everything up, this year included.

type Answer = { years: ArchivedYear[]; records?: { year: string; presentCount: number; totalHours: number; pending: PendingYear[] } };

const HISTORY_MAX_AGE_MS = 10 * 60_000;

export default function ServiceHistory({ url, pending, current }: { url: string; pending?: PendingYear[]; current?: CurrentYear }) {
  const [open, setOpen] = useState(false);
  const [openYear, setOpenYear] = useState("");
  const answer = useData<Answer>(open ? url : null, HISTORY_MAX_AGE_MS);
  const records = answer.data?.records;
  const pendingYears = records ? records.pending : pending ?? [];
  const thisYear: CurrentYear | null = records ? { year: records.year, count: records.presentCount, hours: records.totalHours } : current ?? null;
  const rows = answer.data ? yearRows(pendingYears, answer.data.years) : [];
  const total = grandTotal(rows, thisYear);
  return (
    <div className="history-fold">
      <button className="invite-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>歷年服務紀錄</span><span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        answer.error ? <p className="feedback feedback-error" role="alert">{errorText(answer.error)}</p>
          : !answer.data ? <p className="hint">載入中…</p>
            : (
              <div className="stack">
                {rows.length === 0 ? <p className="hint">還沒有歷年紀錄（每年年初封存前一年的紀錄後會列在這裡）。</p> : (
                  <ul className="history-years">
                    {rows.map((row) => (
                      <li key={row.year}>
                        <button className="history-year" type="button" aria-expanded={openYear === row.year} onClick={() => setOpenYear(openYear === row.year ? "" : row.year)}>
                          <strong>{row.label}</strong><span>出席 {row.count} 次・{row.hours} 小時</span><span aria-hidden="true">{openYear === row.year ? "▴" : "▸"}</span>
                        </button>
                        {openYear === row.year ? (
                          row.items.length === 0 ? <p className="hint">沒有出席紀錄</p> : (
                            <div className="record-list">
                              {row.items.map((item) => (
                                <div className="record-row" key={item.key}>
                                  <span className="record-main"><strong>{item.title}</strong><span className="hint">{item.date}</span></span>
                                  <StatusChip tone="green">{item.hours} 小時</StatusChip>
                                </div>
                              ))}
                            </div>
                          )
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="history-total">歷年合計{thisYear ? `（含 ${thisYear.year} 年）` : ""}：出席 {total.count} 次・{total.hours} 小時</p>
              </div>
            )
      ) : null}
    </div>
  );
}
