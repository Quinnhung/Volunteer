import { Fragment, useCallback, useEffect, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { DEFAULT_SORT, SORT_KEYS, dirText, firstDir, flip, nextSort, sortRoster } from "./rosterSort";
import type { RosterSort, SortKey } from "./rosterSort";
import { errorOf, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";
import VolunteerSchedule from "./VolunteerSchedule";

// R16 (2026-12-04): volunteer roster and application review in one table.
// Editable cells (name, volunteer number) are edited in place with one click; read-only data is shown in dark-blue bold.
type Member = {
  id: string; realName: string; displayName: string; status: "active" | "suspended";
  approvedAt: string | null; lastLoginAt: string | null; presentCount: number; serviceHours: number; isSelf: boolean;
  /** R41 (D-082): this year's 增能課程 hours and 活動 times; suspendedAt for 「停權」 */
  trainingHours?: number; eventCount?: number; suspendedAt?: string | null;
  volunteerCode: string; autoCode: string; isSuperAdmin?: boolean;
};
type Application = {
  id: string; realName: string; displayName: string; status: "pending" | "approved" | "rejected";
  appliedAt: string | null; reviewedAt: string | null; reviewNote: string; rejectedCount: number;
};
type Status = "pending" | "active" | "suspended" | "rejected";
type Row = { key: string; id: string; status: Status; name: string; displayName: string; member?: Member; application?: Application };
type Filter = Status | "all";
type Editing = { key: string; field: "name" | "code"; value: string };

// R18: "停權" was replaced by "註銷志工資格" (the person leaves the roster). The "已停權" filter only appears while
// older suspended records still exist, so they can be restored or revoked.
const FILTERS: Array<[Filter, string]> = [["pending", "待審核"], ["active", "啟用中"], ["rejected", "已退回"], ["suspended", "已停權（舊）"], ["all", "全部"]];
const day = (value: string | null) => value ? new Date(value).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" }) : "—";

/** R61 (D-102): a column title that sorts the table; the arrow shows the order in use. */
function SortTh({ by, sort, onSort, num, children }: { by: SortKey; sort: RosterSort; onSort: (key: SortKey) => void; num?: boolean; children: ReactNode }) {
  const on = sort.key === by;
  return (
    <th className={num ? "num" : undefined} aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}>
      <button className={"th-sort" + (on ? " th-sort-on" : "")} type="button" title={on ? `目前${dirText(sort)}，再點一下反過來` : "點一下依這欄排序"} onClick={() => onSort(by)}>
        <span>{children}</span><span className="th-arrow" aria-hidden="true">{on ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}</span>
      </button>
    </th>
  );
}

/** Roster + applications for admins. `onChanged` refreshes the page (roles, pending count) after a review. */
export default function VolunteerRoster({ csrfToken, onChanged }: { csrfToken: string; onChanged: () => Promise<void> }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [rejecting, setRejecting] = useState<{ key: string; note: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // R27: the volunteer whose shifts are open below their row
  const [openKey, setOpenKey] = useState<string | null>(null);
  // R40 (D-081): 出席／時數 count this year only (Taiwan time); the header says which year
  const [year, setYear] = useState("");
  // R61 (D-102): the order of the volunteers (starts with 姓名)
  const [sort, setSort] = useState<RosterSort>(DEFAULT_SORT);
  const sortBy = (key: SortKey) => setSort(old => nextSort(old, key));
  const fb = useFeedback();

  const load = useCallback(async () => {
    try {
      const [roster, applications] = await Promise.all([
        getJson<{ items: Member[]; year?: string }>("/api/admin/volunteer-roster"),
        getJson<{ items: Application[] }>("/api/admin/applications?status=all"),
      ]);
      const next: Row[] = [];
      const addApplications = (status: "pending" | "rejected") => {
        for (const app of applications.items) {
          if (app.status === status) next.push({ key: "a:" + app.id, id: app.id, status, name: app.realName, displayName: app.displayName, application: app });
        }
      };
      // order: waiting for review, volunteers, then applications that were not approved
      addApplications("pending");
      for (const member of roster.items) {
        next.push({ key: "m:" + member.id, id: member.id, status: member.status, name: member.realName, displayName: member.displayName, member });
      }
      addApplications("rejected");
      setRows(next);
      setYear(roster.year ?? "");
      // first visit: show applications waiting for review, otherwise the active volunteers
      setFilter(old => old ?? (next.some(row => row.status === "pending") ? "pending" : "active"));
    } catch (caught) {
      fb.error("list", errorOf(caught));
      setFilter(old => old ?? "active");
    } finally {
      setLoading(false);
    }
    // load on demand; fb only sets a message
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function run(row: Row, url: string, body: Record<string, unknown>, done: string, reviewed = false) {
    setBusy(true);
    fb.clear();
    try {
      await postJson(url, csrfToken, body);
      setEditing(null);
      setRejecting(null);
      await load();
      fb.ok(reviewed ? "list" : row.key, done);
      if (reviewed) await onChanged();
    } catch (caught) {
      fb.error(row.key, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  const rosterUrl = (row: Row, action: string) => `/api/admin/volunteer-roster/${encodeURIComponent(row.id)}/${action}`;
  const reviewUrl = (row: Row, decision: string) => `/api/admin/applications/${encodeURIComponent(row.id)}/${decision}`;

  function save(row: Row) {
    if (!editing || editing.key !== row.key) return;
    if (editing.field === "name") {
      if (!editing.value.trim() || editing.value.trim() === row.name) { setEditing(null); return; }
      void run(row, rosterUrl(row, "rename"), { realName: editing.value }, "已更新姓名");
    } else {
      if (editing.value.trim() === (row.member?.volunteerCode ?? "")) { setEditing(null); return; }
      void run(row, rosterUrl(row, "code"), { volunteerCode: editing.value }, "已更新志工編號");
    }
  }
  function keys(row: Row) {
    return (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") { event.preventDefault(); save(row); }
      if (event.key === "Escape") setEditing(null);
    };
  }
  function revoke(row: Row) {
    const self = row.member?.isSelf;
    const question = self
      ? "確定要取消您自己的志工資格？\n\n取消後您不會出現在志工名冊，也不能登記班次；管理員權限不受影響。之後可以重新申請成為志工。"
      : `確定要註銷「${row.name}」的志工資格？\n\n註銷後他不會出現在志工名冊，也不能再登記班次；已登記的班次不會自動取消，請另外處理。之後他可以重新申請。`;
    if (!window.confirm(question)) return;
    // refresh the whole page afterwards: the row disappears, and revoking yourself removes your volunteer tabs
    void run(row, rosterUrl(row, "revoke"), {}, self ? "已取消您的志工資格" : `已註銷「${row.name}」的志工資格`, true);
  }
  function restore(row: Row) {
    if (!window.confirm(`確定要恢復「${row.name}」的志工資格？`)) return;
    void run(row, rosterUrl(row, "restore"), {}, "已恢復");
  }

  const keyword = query.trim().toLowerCase();
  const active = filter ?? "active";
  const shown = sortRoster(rows, sort)
    .filter(row => active === "all" || row.status === active)
    .filter(row => !keyword || [row.name, row.displayName, row.member?.volunteerCode ?? ""].join(" ").toLowerCase().includes(keyword));
  const count = (value: Filter) => value === "all" ? rows.length : rows.filter(row => row.status === value).length;

  function editable(row: Row, field: "name" | "code", text: string, placeholder?: string) {
    if (editing?.key === row.key && editing.field === field) {
      return (
        <span className="inline-fields">
          <input className={"input " + (field === "name" ? "input-name" : "input-code")} autoFocus maxLength={field === "name" ? 30 : 12}
            placeholder={placeholder} value={editing.value} onKeyDown={keys(row)}
            onChange={event => setEditing({ ...editing, value: field === "code" ? event.target.value.toUpperCase() : event.target.value })} />
          <button className="btn btn-small btn-primary" type="button" disabled={busy || (field === "name" && !editing.value.trim())} onClick={() => save(row)}>儲存</button>
          <button className="btn btn-small" type="button" disabled={busy} onClick={() => setEditing(null)}>取消</button>
        </span>
      );
    }
    return (
      <button className="cell-edit" type="button" title="點一下修改" disabled={busy}
        onClick={() => { fb.clear(); setRejecting(null); setEditing({ key: row.key, field, value: field === "code" ? row.member?.volunteerCode ?? "" : row.name }); }}>
        {text}
      </button>
    );
  }

  return (
    <div className="stack">
      <p className="section-intro">點<span className="legend-edit">虛線底線</span>的姓名、志工編號可以修改，按 Enter 儲存。志工編號會加在他上傳的照片檔名後面，沒填就用自動碼。要匯出請到「{tabName("reports")}」。</p>
      <div className="toolbar">
        <div className="filter-row" role="group" aria-label="狀態">
          {FILTERS.filter(([value]) => value !== "suspended" || count("suspended") > 0).map(([value, label]) => (
            <button key={value} className={"btn btn-small" + (active === value ? " btn-selected" : "") + (value === "pending" && count("pending") > 0 ? " btn-attention" : "")}
              type="button" onClick={() => { setFilter(value); setEditing(null); setRejecting(null); }}>{label}（{count(value)}）</button>
          ))}
        </div>
        <input className="input roster-search" type="search" placeholder="搜尋姓名、LINE 名稱或志工編號" maxLength={30} value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入中…</p> : shown.length === 0 ? (
        <p className="empty">{active === "pending" && !keyword ? "目前沒有待審核的申請" : "沒有符合的資料"}</p>
      ) : (
        <>
        <div className="roster-bar">
          {year ? <p className="hint roster-year">時數與次數只算 {year} 年（執勤出席次數與歷年紀錄請按「排班」）。</p> : null}
          {/* phones show cards without column titles, so the order is chosen here */}
          <div className="roster-sort">
            <label>排序 <select className="input" value={sort.key} onChange={event => { const key = event.target.value as SortKey; setSort({ key, dir: firstDir(key) }); }}>
              {SORT_KEYS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <button className="btn btn-small" type="button" onClick={() => setSort({ key: sort.key, dir: flip(sort.dir) })}>{dirText(sort)}</button>
          </div>
        </div>
        <div className="table-wrap roster-wrap">
          <table className="data-table roster-table">
            <thead>
              <tr>
                <SortTh by="name" sort={sort} onSort={sortBy}>姓名</SortTh>
                <SortTh by="code" sort={sort} onSort={sortBy}>志工編號</SortTh>
                <th>LINE 名稱</th>
                <th>狀態</th>
                <SortTh by="login" sort={sort} onSort={sortBy}>最近登入</SortTh>
                <SortTh by="hours" sort={sort} onSort={sortBy} num>執勤時數</SortTh>
                <SortTh by="training" sort={sort} onSort={sortBy} num>訓練時數</SortTh>
                <SortTh by="events" sort={sort} onSort={sortBy} num>活動次數</SortTh>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(row => {
                const m = row.member, a = row.application;
                return (
                  <Fragment key={row.key}>
                  <tr className={(row.status === "pending" ? "row-pending" : "") + (openKey === row.key ? " row-open" : "") || undefined}>
                    <td className="cell-name" data-label="姓名">
                      {m ? editable(row, "name", row.name || "（未填）") : <span className="cell-fixed">{row.name || "（未填）"}</span>}
                      {m?.isSelf ? <span className="hint">（您本人）</span> : null}
                    </td>
                    <td data-label="志工編號">
                      {m ? editable(row, "code", m.volunteerCode || m.autoCode + "（自動）", m.autoCode) : <span className="cell-fixed">—</span>}
                    </td>
                    <td className="cell-line" data-label="LINE 名稱"><span className="cell-fixed">{row.displayName || "—"}</span></td>
                    {/* R41: status and its date in one cell — 待審 申請日、啟用 核准日、停權 停權日、退回 審核日 (R45; was 退件) */}
                    <td className="cell-half" data-label="狀態">
                      <span className="status-date">
                        {row.status === "pending" ? <StatusChip tone="amber">待審</StatusChip>
                          : row.status === "active" ? <StatusChip tone="green">啟用</StatusChip>
                          : row.status === "suspended" ? <StatusChip tone="red">停權</StatusChip>
                          : <StatusChip tone="gray">退回</StatusChip>}
                        <span className="cell-fixed">
                          {m ? day(row.status === "suspended" ? m.suspendedAt ?? m.approvedAt : m.approvedAt) : a?.status === "pending" ? day(a.appliedAt) : day(a?.reviewedAt ?? null)}
                        </span>
                      </span>
                      {a && a.rejectedCount > 0 && a.status === "pending" ? <span className="hint">（曾退回 {a.rejectedCount} 次）</span> : null}
                      {a?.status === "rejected" && a.reviewNote ? <span className="hint">備註：{a.reviewNote}</span> : null}
                    </td>
                    <td className="cell-half" data-label="最近登入"><span className="cell-fixed">{m ? day(m.lastLoginAt) : "—"}</span></td>
                    <td className="num" data-label="執勤時數"><span className="cell-fixed">{m ? m.serviceHours : "—"}</span></td>
                    <td className="num" data-label="訓練時數"><span className="cell-fixed">{m ? m.trainingHours ?? 0 : "—"}</span></td>
                    <td className="num" data-label="活動次數"><span className="cell-fixed">{m ? m.eventCount ?? 0 : "—"}</span></td>
                    <td className="cell-actions">
                      {row.status === "pending" ? (
                        rejecting?.key === row.key ? (
                          <span className="inline-fields">
                            <input className="input input-name" autoFocus maxLength={200} placeholder="原因（選填）" value={rejecting.note}
                              onChange={event => setRejecting({ key: row.key, note: event.target.value })} />
                            <button className="btn btn-small btn-danger" type="button" disabled={busy}
                              onClick={() => void run(row, reviewUrl(row, "reject"), { note: rejecting.note }, `已退回「${row.name}」的申請`, true)}>確定退回</button>
                            <button className="btn btn-small" type="button" disabled={busy} onClick={() => setRejecting(null)}>取消</button>
                          </span>
                        ) : (
                          <span className="roster-actions">
                            <button className="btn btn-small btn-primary" type="button" disabled={busy}
                              onClick={() => void run(row, reviewUrl(row, "approve"), { note: "" }, `已核准「${row.name}」，已加入啟用中的志工`, true)}>核准</button>
                            <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => { fb.clear(); setEditing(null); setRejecting({ key: row.key, note: "" }); }}>退回</button>
                          </span>
                        )
                      ) : m ? (
                        <span className="roster-actions">
                          <button className={"btn btn-small" + (openKey === row.key ? " btn-selected" : "")} type="button" aria-expanded={openKey === row.key}
                            onClick={() => setOpenKey(openKey === row.key ? null : row.key)}>{openKey === row.key ? "收合排班" : "排班"}</button>
                          {row.status === "suspended" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => restore(row)}>恢復</button> : null}
                          {m.isSelf || !m.isSuperAdmin ? (
                            <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => revoke(row)}>{m.isSelf ? "取消我的志工資格" : "註銷志工資格"}</button>
                          ) : <span className="hint">超級管理員</span>}
                        </span>
                      ) : <span className="hint">可自行重新申請</span>}
                      <Feedback state={fb.feedback} at={row.key} />
                    </td>
                  </tr>
                  {openKey === row.key && m ? (
                    <tr className="row-detail">
                      <td colSpan={9}><VolunteerSchedule sub={m.id} name={row.name || m.displayName} csrfToken={csrfToken} onChanged={() => void load()} /></td>
                    </tr>
                  ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      )}
    </div>
  );
}
