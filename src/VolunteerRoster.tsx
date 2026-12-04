import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, getJson, postJson } from "./scheduleFormat";

type Member = {
  id: string; realName: string; displayName: string; status: "active" | "suspended";
  approvedAt: string | null; lastLoginAt: string | null; presentCount: number; serviceHours: number; isSelf: boolean;
  volunteerCode: string; autoCode: string;
};
type Filter = "active" | "suspended" | "all";

const day = (value: string | null) => value ? new Date(value).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" }) : "—";

/** Volunteer roster for admins: search, suspend / restore, correct names, see service totals. */
export default function VolunteerRoster({ csrfToken }: { csrfToken: string }) {
  const [items, setItems] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("active");
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [coding, setCoding] = useState<{ id: string; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try {
      setItems((await getJson<{ items: Member[] }>("/api/admin/volunteer-roster")).items);
    } catch (caught) {
      fb.error("list", errorOf(caught));
    } finally {
      setLoading(false);
    }
    // load on demand; fb only sets a message
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function act(member: Member, action: "suspend" | "restore" | "rename" | "code") {
    if (action === "suspend" && !window.confirm(`確定要停權「${member.realName}」？停權後對方不能登記班次，已登記的班次不會自動取消。`)) return;
    if (action === "restore" && !window.confirm(`確定要恢復「${member.realName}」的志工資格？`)) return;
    setBusy(true);
    fb.clear();
    try {
      const body = action === "rename" ? { realName: renaming?.name ?? "" } : action === "code" ? { volunteerCode: coding?.code ?? "" } : {};
      await postJson(`/api/admin/volunteer-roster/${encodeURIComponent(member.id)}/${action}`, csrfToken, body);
      await load();
      setRenaming(null);
      setCoding(null);
      fb.ok(member.id, action === "suspend" ? "已停權" : action === "restore" ? "已恢復" : action === "code" ? "已更新志工編號" : "已更新姓名");
    } catch (caught) {
      fb.error(member.id, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  const keyword = query.trim().toLowerCase();
  const shown = items
    .filter(item => filter === "all" || item.status === filter)
    .filter(item => !keyword || (item.realName + " " + item.displayName).toLowerCase().includes(keyword));
  const count = (status: Filter) => status === "all" ? items.length : items.filter(item => item.status === status).length;

  return (
    <div className="stack">
      <p className="section-intro">已核准的志工。停權後不能再登記班次；服務時數只計算標記「出席」的班次。志工編號會加在他上傳的照片檔名後面（沒填就用自動碼），可填英文、數字、減號，最多 12 字。要匯出請到「報表」。</p>
      <div className="toolbar">
        <div className="filter-row" role="group" aria-label="志工狀態">
          {([["active", "啟用中"], ["suspended", "已停權"], ["all", "全部"]] as Array<[Filter, string]>).map(([value, label]) => (
            <button key={value} className={"btn btn-small" + (filter === value ? " btn-selected" : "")} type="button" onClick={() => setFilter(value)}>{label}（{count(value)}）</button>
          ))}
        </div>
        <input className="input roster-search" type="search" placeholder="搜尋姓名或 LINE 名稱" maxLength={30} value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入中…</p> : shown.length === 0 ? <p className="empty">沒有符合的志工</p> : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr><th>姓名</th><th>志工編號</th><th>LINE 名稱</th><th>狀態</th><th>核准日期</th><th>最近登入</th><th className="num">出席</th><th className="num">時數</th><th>操作</th></tr>
            </thead>
            <tbody>
              {shown.map(member => (
                <tr key={member.id}>
                  <td>
                    {renaming?.id === member.id ? (
                      <span className="inline-fields">
                        <input className="input input-name" maxLength={30} value={renaming.name} onChange={event => setRenaming({ id: member.id, name: event.target.value })} />
                        <button className="btn btn-small btn-primary" type="button" disabled={busy || !renaming.name.trim()} onClick={() => void act(member, "rename")}>儲存</button>
                        <button className="btn btn-small" type="button" disabled={busy} onClick={() => setRenaming(null)}>取消</button>
                      </span>
                    ) : <strong>{member.realName || "（未填）"}</strong>}
                    {member.isSelf ? <span className="hint">（您本人）</span> : null}
                  </td>
                  <td>
                    {coding?.id === member.id ? (
                      <span className="inline-fields">
                        <input className="input input-code" maxLength={12} placeholder={member.autoCode} value={coding.code} onChange={event => setCoding({ id: member.id, code: event.target.value.toUpperCase() })} />
                        <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => void act(member, "code")}>儲存</button>
                        <button className="btn btn-small" type="button" disabled={busy} onClick={() => setCoding(null)}>取消</button>
                      </span>
                    ) : (
                      <button className="link-button" type="button" title="點一下修改；照片檔名會加上這個編號" onClick={() => { fb.clear(); setCoding({ id: member.id, code: member.volunteerCode }); }}>
                        {member.volunteerCode ? member.volunteerCode : <span className="hint">{member.autoCode}（自動）</span>}
                      </button>
                    )}
                  </td>
                  <td>{member.displayName || "—"}</td>
                  <td>{member.status === "active" ? <StatusChip tone="green">啟用中</StatusChip> : <StatusChip tone="red">已停權</StatusChip>}</td>
                  <td>{day(member.approvedAt)}</td>
                  <td>{day(member.lastLoginAt)}</td>
                  <td className="num">{member.presentCount}</td>
                  <td className="num">{member.serviceHours}</td>
                  <td>
                    <span className="roster-actions">
                      {renaming?.id !== member.id ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => { fb.clear(); setRenaming({ id: member.id, name: member.realName }); }}>改姓名</button> : null}
                      {!member.isSelf && member.status === "active" ? <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => void act(member, "suspend")}>停權</button> : null}
                      {member.status === "suspended" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => void act(member, "restore")}>恢復</button> : null}
                    </span>
                    <Feedback state={fb.feedback} at={member.id} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
