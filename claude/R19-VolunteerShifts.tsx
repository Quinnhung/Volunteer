import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { durationText, errorOf, formatDate, formatDateTime, formatTime, getJson, postJson, shiftTimeText, taipeiParts } from "./scheduleFormat";

type ServiceRecord = {
  shiftId: string; taskTitle: string; startAt: string; durationHours: number; durationMaxHours: number | null;
  attendance: "present" | "absent" | null; serviceHours: number | null;
};
type Records = { items: ServiceRecord[]; presentCount: number; totalHours: number };

type Shift = {
  id: string;
  taskId: string;
  taskTitle: string;
  taskDescription: string;
  location: string;
  note: string;
  startAt: string;
  durationHours: number;
  durationMaxHours: number | null;
  capacity: number;
  registeredCount: number;
  remaining: number;
  waitlistCount: number;
  status: string;
  signupOpensAt: string | null;
  signupClosesAt: string | null;
  signupState: "open" | "not_yet" | "closed" | "started" | "unavailable";
  myStatus: "active" | "waitlisted" | null;
  cancelDeadline: string;
};

// R19 (2026-12-05): "可登記班次" can be shown as cards grouped by task (as before) or as a list sorted by date
// (one row per shift, a heading for each day), with a date range filter. The choice is remembered on this device.
type Layout = "cards" | "list";
const LAYOUT_KEY = "vfs-open-layout";
function savedLayout(): Layout {
  try { return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "cards"; } catch { return "cards"; }
}

/** "09:00–12:00" or "08:30 起，約 1～3 小時" */
function timeOnly(shift: { startAt: string; durationHours: number; durationMaxHours: number | null }): string {
  if (shift.durationMaxHours) return `${formatTime(shift.startAt)} 起，${durationText(shift.durationHours, shift.durationMaxHours)}`;
  return `${formatTime(shift.startAt)}–${formatTime(new Date(Date.parse(shift.startAt) + shift.durationHours * 3600_000).toISOString())}`;
}

/** view "mine" = shifts I am signed up for; view "open" = every shift volunteers can see, grouped by task. */
export default function VolunteerShifts({ csrfToken, view }: { csrfToken: string; view: "mine" | "open" }) {
  const [items, setItems] = useState<Shift[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [records, setRecords] = useState<Records | null>(null);
  const [layout, setLayout] = useState<Layout>(savedLayout);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const fb = useFeedback();

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const result = await getJson<{ items: Shift[] }>("/api/shifts");
      setItems(result.items);
    } catch (caught) {
      setLoadError(errorOf(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    if (view === "mine") getJson<Records>("/api/shifts/records").then(setRecords).catch(() => setRecords(null));
  }, [load, view]);

  async function act(shift: Shift, action: "register" | "waitlist" | "cancel") {
    const label = shift.taskTitle + "（" + shiftTimeText(shift) + "）";
    if (action === "cancel" && !window.confirm(`確定要取消「${label}」的登記？`)) return;
    if (action === "waitlist" && !window.confirm(`名額已滿。要加入「${label}」的候補嗎？有空位時由管理員安排遞補。`)) return;
    setBusyId(shift.id);
    fb.clear();
    try {
      if (action === "cancel") {
        await postJson(`/api/shifts/${shift.id}/cancel`, csrfToken);
        fb.ok(shift.id, "已取消登記");
      } else {
        const result = await postJson(`/api/shifts/${shift.id}/register`, csrfToken, { allowWaitlist: action === "waitlist" });
        fb.ok(shift.id, result.status === "waitlisted" ? "已加入候補，有空位時管理員會安排遞補" : "登記成功，已加入「我的班表」");
      }
    } catch (caught) {
      fb.error(shift.id, errorOf(caught));
    } finally {
      setBusyId("");
      await load();
    }
  }

  const nowMs = Date.now();

  function statusChip(item: Shift) {
    if (item.status === "cancelled") return <StatusChip tone="red">班次已取消</StatusChip>;
    if (item.myStatus === "active") return <StatusChip tone="green">已登記</StatusChip>;
    if (item.myStatus === "waitlisted") return <StatusChip tone="amber">候補中</StatusChip>;
    if (item.signupState === "not_yet") return <StatusChip tone="blue">尚未開放</StatusChip>;
    if (item.signupState === "closed" || item.signupState === "started") return <StatusChip tone="gray">已截止</StatusChip>;
    if (item.remaining === 0) return <StatusChip tone="amber">額滿・可候補</StatusChip>;
    return <StatusChip tone="green">可登記</StatusChip>;
  }

  function actions(item: Shift) {
    const busy = busyId !== "";
    if (item.status === "cancelled") return <p className="hint">管理員已取消這個班次。</p>;
    if (item.myStatus === "active") {
      return nowMs <= Date.parse(item.cancelDeadline)
        ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>取消登記</button>
        : <p className="hint">班次開始前 24 小時內無法自行取消，如需異動請聯絡管理員。</p>;
    }
    if (item.myStatus === "waitlisted") return <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>取消候補</button>;
    if (item.signupState === "open") {
      return item.remaining > 0
        ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void act(item, "register")}>{busyId === item.id ? "處理中…" : "登記"}</button>
        : <button className="btn" type="button" disabled={busy} onClick={() => void act(item, "waitlist")}>名額已滿，加入候補</button>;
    }
    if (item.signupState === "not_yet") return <p className="hint">將於 {formatDateTime(item.signupOpensAt)} 開始登記</p>;
    if (item.signupState === "started") return <p className="hint">班次已開始</p>;
    return <p className="hint">登記已截止</p>;
  }

  function card(item: Shift, showTask: boolean) {
    return (
      <article className="card shift-card" key={item.id}>
        <div className="card-head">
          <strong>{showTask ? item.taskTitle : shiftTimeText(item)}</strong>
          {statusChip(item)}
        </div>
        <dl className="facts">
          {showTask ? <><dt>時間</dt><dd>{shiftTimeText(item)}</dd></> : null}
          {item.location ? <><dt>地點</dt><dd>{item.location}</dd></> : null}
          {item.note ? <><dt>說明</dt><dd>{item.note}</dd></> : null}
          <dt>名額</dt>
          <dd>
            已登記 {item.registeredCount}／{item.capacity}{item.remaining > 0 ? `，剩 ${item.remaining} 位` : "，已額滿"}
            {item.waitlistCount > 0 ? `；候補 ${item.waitlistCount} 人` : ""}
          </dd>
          {item.signupClosesAt && item.signupState === "open" && !item.myStatus ? <><dt>截止</dt><dd>{formatDateTime(item.signupClosesAt)}</dd></> : null}
          {item.myStatus === "active" && nowMs <= Date.parse(item.cancelDeadline) ? <><dt>可取消至</dt><dd>{formatDateTime(item.cancelDeadline)}</dd></> : null}
        </dl>
        <div className="actions">{actions(item)}</div>
        <Feedback state={fb.feedback} at={item.id} />
      </article>
    );
  }

  if (loading) return <p className="hint">載入中…</p>;
  if (loadError) {
    return (
      <div className="stack">
        <p className="feedback feedback-error" role="alert">{loadError}</p>
        <button className="btn" type="button" onClick={() => { setLoading(true); void load(); }}>重新載入</button>
      </div>
    );
  }

  if (view === "mine") {
    const mine = items.filter(item => item.myStatus !== null);
    return (
      <div className="stack">
        <p className="section-intro">您已登記或候補中的班次，依時間排列。</p>
        {mine.length === 0 ? <p className="empty">目前沒有登記的班次，可以到「可登記班次」看看。</p> : <div className="cards">{mine.map(item => card(item, true))}</div>}
        {records && records.items.length > 0 ? (
          <section className="task-group">
            <h3>服務紀錄</h3>
            <p className="section-intro">累計出席 {records.presentCount} 次，共 {records.totalHours} 小時（以管理員確認出席為準）。</p>
            <div className="record-list">
              {records.items.map(record => (
                <div className="record-row" key={record.shiftId}>
                  <span className="record-main"><strong>{record.taskTitle}</strong><span className="hint">{shiftTimeText(record)}</span></span>
                  {record.attendance === "present" ? <StatusChip tone="green">出席 {record.serviceHours} 小時</StatusChip>
                    : record.attendance === "absent" ? <StatusChip tone="red">缺席</StatusChip> : <StatusChip tone="gray">待確認</StatusChip>}
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    );
  }

  function chooseLayout(value: Layout) {
    setLayout(value);
    try { localStorage.setItem(LAYOUT_KEY, value); } catch { /* not remembered */ }
  }

  const dateOf = (item: Shift) => taipeiParts(item.startAt).date;
  const visible = items
    .filter(item => item.status !== "cancelled" || item.myStatus !== null)
    .filter(item => (!dateFrom || dateOf(item) >= dateFrom) && (!dateTo || dateOf(item) <= dateTo));
  const filtering = !!dateFrom || !!dateTo;
  const toolbar = (
    <div className="filter-panel">
      <div className="segmented" role="group" aria-label="顯示方式">
        <button type="button" aria-pressed={layout === "cards"} className={layout === "cards" ? "segmented-on" : undefined} onClick={() => chooseLayout("cards")}>卡片（依任務）</button>
        <button type="button" aria-pressed={layout === "list"} className={layout === "list" ? "segmented-on" : undefined} onClick={() => chooseLayout("list")}>清單（依日期）</button>
      </div>
      <div className="filter-fields">
        <label className="field field-inline">從<input className="input" type="date" value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label>
        <label className="field field-inline">到<input className="input" type="date" min={dateFrom || undefined} value={dateTo} onChange={event => setDateTo(event.target.value)} /></label>
        {filtering ? <button className="link-button link-small" type="button" onClick={() => { setDateFrom(""); setDateTo(""); }}>清除日期</button> : null}
      </div>
    </div>
  );
  const emptyText = filtering ? "這段日期沒有班次" : "目前沒有開放的班次";

  if (layout === "list") {
    const days: Array<{ date: string; shifts: Shift[] }> = [];
    for (const item of visible) {
      const date = dateOf(item);
      const day = days[days.length - 1];
      if (day && day.date === date) day.shifts.push(item); else days.push({ date, shifts: [item] });
    }
    return (
      <div className="stack">
        <p className="section-intro">先登記優先；額滿可加入候補，由管理員安排遞補。班次開始前 24 小時內無法自行取消。</p>
        {toolbar}
        {days.length === 0 ? <p className="empty">{emptyText}</p> : days.map(day => (
          <section className="day-group" key={day.date}>
            <h3 className="day-head">{formatDate(day.shifts[0].startAt)}</h3>
            <div className="day-rows">
              {day.shifts.map(item => (
                <article className={"shift-row" + (item.status === "cancelled" ? " card-muted" : "")} key={item.id}>
                  <div className="shift-row-main">
                    <span className="shift-row-time">{timeOnly(item)}</span>
                    <strong className="shift-row-title">{item.taskTitle}</strong>
                    <span className="shift-row-meta">
                      {[item.location, item.remaining > 0 ? `剩 ${item.remaining}／${item.capacity} 位` : `額滿（${item.capacity} 位）`, item.note].filter(Boolean).join("・")}
                    </span>
                  </div>
                  <div className="shift-row-side">
                    {statusChip(item)}
                    <div className="actions">{actions(item)}</div>
                  </div>
                  <Feedback state={fb.feedback} at={item.id} />
                </article>
              ))}
            </div>
          </section>
        ))}
      </div>
    );
  }

  const groups: Array<{ taskId: string; title: string; description: string; shifts: Shift[] }> = [];
  for (const item of visible) {
    let group = groups.find(g => g.taskId === item.taskId);
    if (!group) {
      group = { taskId: item.taskId, title: item.taskTitle, description: item.taskDescription, shifts: [] };
      groups.push(group);
    }
    group.shifts.push(item);
  }
  return (
    <div className="stack">
      <p className="section-intro">先登記優先；額滿可加入候補，由管理員安排遞補。班次開始前 24 小時內無法自行取消。</p>
      {toolbar}
      {groups.length === 0 ? <p className="empty">{emptyText}</p> : groups.map(group => (
        <section className="task-group" key={group.taskId}>
          <h3>{group.title}</h3>
          {group.description ? <p className="task-description">{group.description}</p> : null}
          <div className="cards">{group.shifts.map(item => card(item, false))}</div>
        </section>
      ))}
    </div>
  );
}
