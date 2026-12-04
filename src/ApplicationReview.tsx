import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, postJson } from "./scheduleFormat";

type AdminApplication = {
  id: string;
  realName: string;
  displayName: string;
  status: "pending" | "approved" | "rejected";
  appliedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  rejectedCount: number;
  lastRejectedAt: string | null;
};
type Filter = "pending" | "approved" | "rejected" | "all";

const FILTERS: Array<[Filter, string]> = [["pending", "待審核"], ["approved", "已核准"], ["rejected", "未通過"], ["all", "全部"]];
const formatTime = (value: string | null) => value ? new Date(value).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—";

/** Volunteer application review (admin and super_admin). `onReviewed` lets the page refresh roles, e.g. after approving yourself. */
export default function ApplicationReview({ csrfToken, onReviewed }: { csrfToken: string; onReviewed: () => Promise<void> }) {
  const [filter, setFilter] = useState<Filter>("pending");
  const [items, setItems] = useState<AdminApplication[]>([]);
  const [loading, setLoading] = useState(true);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/applications?status=" + filter, { credentials: "same-origin" });
      const result = await response.json() as { items?: AdminApplication[]; error?: string };
      if (!response.ok || !Array.isArray(result.items)) throw new Error(result.error ?? "REQUEST_FAILED");
      setItems(result.items);
    } catch (caught) {
      setItems([]);
      fb.error("list", errorOf(caught));
    } finally {
      setLoading(false);
    }
    // reload only when the filter changes (fb only sets a message)
  }, [filter]);

  useEffect(() => { void load(); }, [load]);

  async function review(item: AdminApplication, decision: "approve" | "reject") {
    if (busy) return;
    setBusy(true);
    fb.clear();
    try {
      await postJson("/api/admin/applications/" + encodeURIComponent(item.id) + "/" + decision, csrfToken, { note: notes[item.id] ?? "" });
      fb.ok("list", decision === "approve" ? `已核准「${item.realName}」` : `已拒絕「${item.realName}」的申請`);
      await load();
      await onReviewed();
    } catch (caught) {
      fb.error(item.id, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <p className="section-intro">請對照您的志工名冊後再核准。核准後對方就能登記班次。</p>
      <div className="filter-row" role="group" aria-label="申請狀態">
        {FILTERS.map(([value, label]) => (
          <button className={"btn btn-small" + (filter === value ? " btn-selected" : "")} type="button" key={value}
            onClick={() => { setFilter(value); setNotes({}); fb.clear(); }}>{label}</button>
        ))}
      </div>
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入申請清單中…</p> : items.length === 0 ? <p className="empty">目前沒有資料</p> : items.map(item => (
        <article className="card" key={item.id}>
          <div className="card-head">
            <strong>{item.realName}</strong>
            {item.status === "pending" ? <StatusChip tone="amber">待審核</StatusChip> : item.status === "approved" ? <StatusChip tone="green">已核准</StatusChip> : <StatusChip tone="red">未通過</StatusChip>}
          </div>
          <dl className="facts">
            <dt>LINE 名稱</dt><dd>{item.displayName || "未提供"}</dd>
            <dt>申請時間</dt><dd>{formatTime(item.appliedAt)}</dd>
            {item.rejectedCount > 0 ? <><dt>曾被拒絕</dt><dd>{item.rejectedCount} 次</dd></> : null}
            {item.status !== "pending" ? <><dt>審核時間</dt><dd>{formatTime(item.reviewedAt)}</dd><dt>審核備註</dt><dd>{item.reviewNote || "—"}</dd></> : null}
          </dl>
          {item.status === "pending" ? (
            <>
              <label className="field">審核備註（選填）
                <input className="input" type="text" maxLength={200} value={notes[item.id] ?? ""} onChange={event => setNotes(old => ({ ...old, [item.id]: event.target.value }))} />
              </label>
              <div className="actions">
                <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void review(item, "approve")}>核准</button>
                <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void review(item, "reject")}>拒絕</button>
              </div>
              <Feedback state={fb.feedback} at={item.id} />
            </>
          ) : null}
        </article>
      ))}
    </div>
  );
}
