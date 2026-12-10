import { useState } from "react";
import { StatusChip } from "./Feedback";
import { useData } from "./dataCache";
import { errorText } from "./scheduleFormat";
import { grandTotal, yearRows, type ArchivedYear, type CurrentYear, type PendingYear, type YearItem } from "./serviceYears";
import { emptyTotals, totalsLine, type KindTotals } from "./taskKinds";

export type { PendingYear } from "./serviceYears";

// R40 (2026-12-10, D-081): 歷年服務紀錄 — a fold below 「YYYY年服務紀錄」 (我的班表) and in 志工名冊 → 排班. Each year is one
// row (出席次數與時數), newest first; a row opens to that year's shifts. Years that are archived come from
// serviceHistory/{sub} (read only when the fold is opened); an earlier year still online (January, before the annual
// archive) is shown at the top as 「YYYY年（整理中）」. The last line adds everything up, this year included.

type Answer = { years: ArchivedYear[]; records?: { year: string; presentCount: number; totalHours: number; totals?: KindTotals; pending: PendingYear[] } };

/** R41 (D-082): 增能課程 and 活動 are labelled; an event shows 「出席活動」 instead of hours. */
export function ItemChip({ item }: { item: Pick<YearItem, "kind" | "hours"> }) {
  return item.kind === "event" ? <StatusChip tone="green">出席活動</StatusChip> : <StatusChip tone="green">{item.hours} 小時</StatusChip>;
}
export function KindTag({ kind }: { kind?: string }) {
  return kind === "training" ? <span className="tag tag-inline">增能課程</span> : kind === "event" ? <span className="tag tag-inline">活動</span> : null;
}

const HISTORY_MAX_AGE_MS = 10 * 60_000;

export default function ServiceHistory({ url, pending, current }: { url: string; pending?: PendingYear[]; current?: CurrentYear }) {
  const [open, setOpen] = useState(false);
  const [openYear, setOpenYear] = useState("");
  const answer = useData<Answer>(open ? url : null, HISTORY_MAX_AGE_MS);
  const records = answer.data?.records;
  const pendingYears = records ? records.pending : pending ?? [];
  const thisYear: CurrentYear | null = records
    ? { year: records.year, totals: records.totals ?? { ...emptyTotals(), dutyCount: records.presentCount, dutyHours: records.totalHours } } : current ?? null;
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
                          <strong>{row.label}</strong><span>{totalsLine(row.totals)}</span><span aria-hidden="true">{openYear === row.year ? "▴" : "▸"}</span>
                        </button>
                        {openYear === row.year ? (
                          row.items.length === 0 ? <p className="hint">沒有出席紀錄</p> : (
                            <div className="record-list">
                              {row.items.map((item) => (
                                <div className="record-row" key={item.key}>
                                  <span className="record-main"><strong>{item.title}<KindTag kind={item.kind} /></strong><span className="hint">{item.date}</span></span>
                                  <ItemChip item={item} />
                                </div>
                              ))}
                            </div>
                          )
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="history-total">歷年合計{thisYear ? `（含 ${thisYear.year} 年）` : ""}：{totalsLine(total)}</p>
              </div>
            )
      ) : null}
    </div>
  );
}
