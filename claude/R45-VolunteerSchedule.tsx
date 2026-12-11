import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDate, formatTime, getJson, postJson } from "./scheduleFormat";
import { fetchData, peekData } from "./dataCache";
import ServiceHistory, { KindTag } from "./ServiceHistory";
import { emptyTotals, totalsLine, type KindTotals } from "./taskKinds";

// R27 (D-067): one volunteer's shifts, opened from the 志工名冊. Shifts that have not ended (signed up or
// waitlisted) can be cancelled here; the last 12 months of ended shifts show attendance and hours.

type Base = { shiftId: string; taskTitle: string; taskStatus: string; taskKind?: string; location: string; startAt: string | null; endAt: string | null; myStartAt: string | null; flexible: boolean };
type Upcoming = Base & { status: "active" | "waitlisted"; started: boolean };
type History = Base & { attendance: "present" | "absent" | null; serviceHours: number | null };
type Result = { upcoming: Upcoming[]; history: History[]; historyCount: number; presentCount: number; totalHours: number; totals?: KindTotals; historyDays: number };

function when(item: Base): string {
  const start = item.myStartAt ?? item.startAt;
  if (!start) return "—";
  return formatDate(start) + " " + formatTime(start) + (item.endAt ? "–" + formatTime(item.endAt) : "");
}

export default function VolunteerSchedule({ sub, name, csrfToken, onChanged }: { sub: string; name: string; csrfToken: string; onChanged?: () => void }) {
  const [data, setData] = useState<Result | null>(null);
  const [busy, setBusy] = useState("");
  const fb = useFeedback();
  const url = `/api/admin/volunteers/${encodeURIComponent(sub)}/shifts`;

  const load = useCallback(async () => {
    try { setData(await getJson<Result>(url)); } catch (caught) { fb.error("schedule", errorOf(caught)); }
    // load once per volunteer; fb only sets a message
  }, [url]);
  useEffect(() => { void load(); }, [load]);

  async function cancel(item: Upcoming) {
    const label = `${when(item)} ${item.taskTitle}`;
    if (!window.confirm(`確定要取消「${name}」在「${label}」的${item.status === "waitlisted" ? "候補" : "登記"}嗎？取消後不會自動遞補，候補的人請到任務管理手動遞補。`)) return;
    setBusy(item.shiftId);
    fb.clear();
    try {
      await postJson(`/api/admin/shifts/${encodeURIComponent(item.shiftId)}/registrations/${encodeURIComponent(sub)}/cancel`, csrfToken);
      await load();
      // the task list keeps counts in memory: refresh it in the background if it was loaded
      if (peekData("/api/admin/tasks")) void fetchData("/api/admin/tasks").catch(() => undefined);
      onChanged?.();
      fb.ok("schedule", `已取消「${label}」`);
    } catch (caught) {
      fb.error("schedule", errorOf(caught));
    } finally {
      setBusy("");
    }
  }

  if (!data) return <div className="volunteer-schedule"><p className="hint">載入排班中…</p><Feedback state={fb.feedback} at="schedule" /></div>;
  return (
    <div className="volunteer-schedule">
      <h3 className="schedule-title">接下來的班次（{data.upcoming.length}）</h3>
      {data.upcoming.length === 0 ? <p className="hint">沒有登記中的班次</p> : (
        <ul className="schedule-list">
          {data.upcoming.map(item => (
            <li key={item.shiftId}>
              <span className="schedule-main"><strong>{when(item)}</strong> {item.taskTitle}{item.location ? <span className="hint">　{item.location}</span> : null}</span>
              <span className="schedule-side">
                {item.status === "waitlisted" ? <StatusChip tone="amber">候補</StatusChip> : item.started ? <StatusChip tone="blue">進行中</StatusChip> : <StatusChip tone="green">已登記</StatusChip>}
                <button className="btn btn-small btn-danger" type="button" disabled={busy !== ""} onClick={() => void cancel(item)}>{busy === item.shiftId ? "取消中…" : "取消登記"}</button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <Feedback state={fb.feedback} at="schedule" />
      {/* R41 (D-082): by type — 值勤, 增能課程 (training hours), 活動 (times) */}
      <h3 className="schedule-title">最近 12 個月的出勤（{totalsLine(data.totals ?? { ...emptyTotals(), dutyCount: data.presentCount, dutyHours: data.totalHours })}）</h3>
      {data.history.length === 0 ? <p className="hint">沒有紀錄</p> : (
        <ul className="schedule-list">
          {data.history.map(item => (
            <li key={item.shiftId}>
              <span className="schedule-main"><strong>{when(item)}</strong> {item.taskTitle}<KindTag kind={item.taskKind} />{item.taskStatus === "closed" ? <span className="hint">（已封存）</span> : null}</span>
              <span className="schedule-side">
                {item.attendance === "present" ? <StatusChip tone="green">{item.taskKind === "event" ? "出席活動" : `出席 ${item.serviceHours ?? 0} 小時`}</StatusChip>
                  : item.attendance === "absent" ? <StatusChip tone="red">未出席</StatusChip> : <StatusChip tone="gray">未確認</StatusChip>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {data.historyCount > data.history.length ? <p className="hint">只列出最近 {data.history.length} 筆（共 {data.historyCount} 筆）</p> : null}
      {/* R40 (D-081): the same 歷年服務紀錄 fold as the volunteer's own 我的班表 */}
      <ServiceHistory url={`/api/admin/volunteers/${encodeURIComponent(sub)}/history`} />
    </div>
  );
}
