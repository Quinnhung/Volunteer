import { useCallback, useState, type ReactNode } from "react";
import { fetchData, updateData, useData } from "./dataCache";
import { errorOf, errorText, formatDateTime, postJson, startChoices, taipeiParts } from "./scheduleFormat";
import { tabName } from "./siteState";
import ServiceHistory, { KindTag } from "./ServiceHistory";
import { emptyTotals, type KindTotals } from "./taskKinds";
import BigNotice, { type Notice } from "./BigNotice";
import { clockText, dayText, nearDay } from "./simpleUi";
import {
  byStart, CHANGE_HOURS_MS, hasGap, hoursOf, isFlexible, isUrgent, RECORDS_MAX_AGE_MS, savedMode, SHIFTS_URL, withUpdatedShift,
  type OpenMode, type Records, type Shift, type ShiftList,
} from "./VolunteerShifts";

// R52 (2026-12, D-094): 我的班表 and 任務清單 for the new volunteer screens (長者友善版面). Same data and the same server
// calls as VolunteerShifts; only the layout and the words differ:
// - one card per shift: the date and time first and largest, then the task, 「地點：…」 and one status line;
//   the rest (description, deadline, numbers) under 「看詳細說明 ▼」;
// - one full-width main button per card (「我要登記」 or 「加入候補」); cancelling or changing the time is a small
//   outlined button at the bottom right;
// - signing up and joining the waitlist happen at once (no question first) and end with a large message;
//   cancelling still asks first, because it gives the place away;
// - the other ways to look at the list (依日期／依任務／dates) are under 「其他看法 ▼」.

const MODE_KEY = "vfs-open-mode";
const OTHER_MODES: Array<{ key: OpenMode; label: string }> = [{ key: "gaps", label: "有名額" }, { key: "date", label: "依日期" }, { key: "task", label: "依任務" }];
const LEAVE_TEXT = "開始前 24 小時內如需請假，請聯絡管理員";

/** "上午 9:00–12:00", "上午 9:00–下午 1:00"; flexible slot: "上午 8:30～12:00 之間自選開始" */
export function timeRange(shift: Pick<Shift, "startAt" | "endAt" | "durationHours" | "durationMaxHours" | "kind">): string {
  const start = clockText(shift.startAt);
  const endIso = shift.kind === "flexible" && shift.endAt ? shift.endAt : new Date(Date.parse(shift.startAt) + shift.durationHours * 3600_000).toISOString();
  let end = clockText(endIso);
  if (end.slice(0, 2) === start.slice(0, 2)) end = end.slice(3);
  if (shift.kind === "flexible" && shift.endAt) return `${start}～${end}`;
  if (shift.durationMaxHours) return `${start} 開始，約 ${shift.durationHours}～${shift.durationMaxHours} 小時`;
  return `${start}–${end}`;
}
/** "12/20（六）9:00" for the large messages */
function shortWhen(iso: string): string {
  return dayText(iso) + clockText(iso);
}
/** 「今年：值勤 12 次 36 小時・增能課程 2 次 4 小時・活動 3 次」 (kinds with nothing are left out) */
export function yearLine(t: KindTotals): string {
  const parts: string[] = [];
  if (t.dutyCount) parts.push(`值勤 ${t.dutyCount} 次 ${t.dutyHours} 小時`);
  if (t.trainingCount) parts.push(`增能課程 ${t.trainingCount} 次 ${t.trainingHours} 小時`);
  if (t.eventCount) parts.push(`活動 ${t.eventCount} 次`);
  return parts.length ? "今年：" + parts.join("・") : "今年還沒有服務紀錄";
}

function Fold({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={"simple-fold " + className}>
      <button className="simple-fold-button" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{label} {open ? "▲" : "▼"}</button>
      {open ? <div className="simple-fold-body">{children}</div> : null}
    </div>
  );
}

export default function SimpleShifts({ csrfToken, view, onGoOpen }: { csrfToken: string; view: "mine" | "open"; onGoOpen?: () => void }) {
  const shiftsData = useData<ShiftList>(SHIFTS_URL);
  const items = shiftsData.data?.items ?? [];
  const records = useData<Records>(view === "mine" ? "/api/shifts/records" : null, RECORDS_MAX_AGE_MS).data ?? null;
  const totals: KindTotals = records?.totals ?? { ...emptyTotals(), dutyCount: records?.presentCount ?? 0, dutyHours: records?.totalHours ?? 0 };
  const [busyId, setBusyId] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [mode, setMode] = useState<OpenMode>(() => savedMode(window.location.hash));
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [changing, setChanging] = useState<string | null>(null);
  const closeNotice = useCallback(() => setNotice(null), []);
  const nowMs = Date.now();

  async function afterAction(result: Record<string, unknown> | null) {
    const shift = result?.shift as Shift | undefined;
    if (shift && shift.id) {
      updateData<ShiftList>(SHIFTS_URL, list => withUpdatedShift(list, shift));
      void fetchData(SHIFTS_URL).catch(() => undefined);
    } else {
      await fetchData(SHIFTS_URL).catch(() => undefined);
    }
  }
  function choicesFor(item: Shift, forChange: boolean): string[] {
    if (!isFlexible(item) || !item.latestStartAt) return [];
    const all = startChoices(item.startAt, item.latestStartAt);
    return forChange ? all.filter(option => Date.parse(option) - nowMs > CHANGE_HOURS_MS) : all;
  }
  const pickedFor = (item: Shift) => picked[item.id] ?? (choicesFor(item, false)[0] ?? item.startAt);

  async function act(shift: Shift, action: "register" | "waitlist" | "cancel") {
    const startIso = isFlexible(shift) ? (action === "cancel" ? shift.myStartAt ?? shift.startAt : pickedFor(shift)) : shift.startAt;
    const what = `${shortWhen(startIso)} ${shift.taskTitle}`;
    if (action === "cancel" && !window.confirm(`確定要取消「${what}」嗎？`)) return;
    setBusyId(shift.id);
    let result: Record<string, unknown> | null = null;
    try {
      if (action === "cancel") {
        result = await postJson(`/api/shifts/${shift.id}/cancel`, csrfToken);
        setNotice({ tone: "ok", title: `✓ 已取消：${what}` });
      } else {
        const body: Record<string, unknown> = { allowWaitlist: action === "waitlist" };
        if (isFlexible(shift)) body.startAt = pickedFor(shift);
        result = await postJson(`/api/shifts/${shift.id}/register`, csrfToken, body);
        setNotice(result.status === "waitlisted"
          ? { tone: "ok", title: `✓ 已加入候補：${what}`, note: "有空位時，管理員會協助遞補" }
          : { tone: "ok", title: `✓ 登記成功：${what}`, note: LEAVE_TEXT });
      }
    } catch (caught) {
      setNotice({ tone: "error", title: action === "cancel" ? "沒有取消成功" : "沒有登記成功", note: errorOf(caught) });
    } finally {
      setBusyId("");
      await afterAction(result);
    }
  }

  async function saveStart(shift: Shift) {
    const startAt = picked[shift.id];
    if (!startAt) return;
    setBusyId(shift.id);
    let result: Record<string, unknown> | null = null;
    try {
      result = await postJson(`/api/shifts/${shift.id}/start`, csrfToken, { startAt });
      setNotice({ tone: "ok", title: `✓ 已改時間：${shortWhen(startAt)} ${shift.taskTitle}`, note: LEAVE_TEXT });
      setChanging(null);
    } catch (caught) {
      setNotice({ tone: "error", title: "沒有改成功", note: errorOf(caught) });
    } finally {
      setBusyId("");
      await afterAction(result);
    }
  }

  function startSelect(item: Shift, options: string[], label: string, value: string) {
    return (
      <label className="simple-select">{label}
        <select className="input" disabled={busyId !== ""} value={value} onChange={event => setPicked(old => ({ ...old, [item.id]: event.target.value }))}>
          {options.map(option => <option key={option} value={option}>{clockText(option)} 開始</option>)}
        </select>
      </label>
    );
  }

  /** the one line under the task name: places left, 即將開始, full, or what the volunteer already did */
  function statusLine(item: Shift): ReactNode {
    if (item.status === "cancelled") return <p className="simple-status simple-status-red">這個班次已取消</p>;
    if (item.myStatus === "active") return <p className="simple-status simple-status-green">✓ 你已登記{isFlexible(item) && item.myStartAt ? `，${clockText(item.myStartAt)} 開始` : ""}</p>;
    if (item.myStatus === "waitlisted") return <p className="simple-status simple-status-amber">候補中</p>;
    if (item.signupState === "not_yet") return <p className="simple-status">{formatDateTime(item.signupOpensAt)} 開始登記</p>;
    if (item.signupState === "closed" || item.signupState === "started") return <p className="simple-status">登記已截止</p>;
    if (item.remaining === 0) return <p className="simple-status simple-status-amber">已額滿，可加入候補</p>;
    const places = item.remaining === null ? "還有名額" : `還有 ${item.remaining} 個名額`;
    return (
      <p className="simple-status simple-status-green">
        {isUrgent(item, nowMs) ? <span className="simple-soon">即將開始</span> : null}{places}
      </p>
    );
  }

  function details(item: Shift): ReactNode {
    const lines: string[] = [];
    if (item.taskDescription) lines.push(item.taskDescription);
    if (item.note) lines.push(item.note);
    if (isFlexible(item)) {
      lines.push(`在時段內自選開始時間，值勤 ${hoursOf(item)} 小時。`);
      if (item.taskCapacity != null) lines.push(`這個任務合計 ${item.taskCapacity} 人次，還有 ${item.taskRemaining ?? 0} 人次。`);
    }
    if (item.capacity !== null) lines.push(`名額 ${item.capacity} 位，已登記 ${Math.min(item.registeredCount, item.capacity)} 位。`);
    if (item.waitlistCount > 0) lines.push(`候補 ${item.waitlistCount} 位。`);
    if (!item.myStatus && item.signupState === "open" && item.signupClosesAt) lines.push(`登記截止：${shortWhen(item.signupClosesAt)}`);
    if (item.myStatus === "active" && nowMs <= Date.parse(item.cancelDeadline)) lines.push(`可以自己取消到：${shortWhen(item.cancelDeadline)}`);
    if (lines.length === 0) return null;
    return <Fold label="看詳細說明">{lines.map((line, i) => <p className="simple-detail pre-line" key={i}>{line}</p>)}</Fold>;
  }

  /** main button (full width) or small outlined buttons at the bottom right */
  function buttons(item: Shift): ReactNode {
    const busy = busyId !== "";
    const working = busyId === item.id;
    if (item.status === "cancelled") return null;
    if (item.myStatus === "active") {
      const canCancel = nowMs <= Date.parse(item.cancelDeadline);
      const options = choicesFor(item, true);
      const canChange = isFlexible(item) && !!item.myStartAt && Date.parse(item.myStartAt) - nowMs > CHANGE_HOURS_MS && options.length > 0;
      if (changing === item.id) {
        const value = picked[item.id] ?? (options.includes(item.myStartAt ?? "") ? item.myStartAt! : options[0]);
        return (
          <>
            {startSelect(item, options, "新的開始時間", value)}
            <button className="btn btn-primary btn-block" type="button" disabled={busy || value === item.myStartAt} onClick={() => void saveStart({ ...item })}>{working ? "處理中…" : "改成這個時間"}</button>
            <div className="simple-minor"><button className="btn btn-outline" type="button" disabled={busy} onClick={() => setChanging(null)}>不改了</button></div>
          </>
        );
      }
      return (
        <>
          {!canCancel ? <p className="simple-note">如需請假，請聯絡管理員</p> : null}
          {canCancel || canChange ? (
            <div className="simple-minor">
              {canChange ? <button className="btn btn-outline" type="button" disabled={busy} onClick={() => { setChanging(item.id); setPicked(old => ({ ...old, [item.id]: item.myStartAt! })); }}>修改時間</button> : null}
              {canCancel ? <button className="btn btn-outline" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>{working ? "處理中…" : "取消登記"}</button> : null}
            </div>
          ) : null}
        </>
      );
    }
    if (item.myStatus === "waitlisted") {
      return <div className="simple-minor"><button className="btn btn-outline" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>{working ? "處理中…" : "取消候補"}</button></div>;
    }
    if (item.signupState !== "open") return null;
    const full = item.remaining !== null && item.remaining <= 0;
    const options = choicesFor(item, false);
    return (
      <>
        {isFlexible(item) && options.length > 0 && !full ? startSelect(item, options, "選開始時間", pickedFor(item)) : null}
        <button className={"btn btn-block " + (full ? "btn-primary btn-wait" : "btn-primary")} type="button" disabled={busy} onClick={() => void act(item, full ? "waitlist" : "register")}>
          {working ? "處理中…" : full ? "加入候補" : "我要登記"}
        </button>
      </>
    );
  }

  function card(item: Shift, next = false): ReactNode {
    const near = nearDay(item.myStartAt ?? item.startAt, nowMs);
    // the date and the time each stay on one line, so a narrow screen breaks between them, not inside the time
    const mineStart = isFlexible(item) && item.myStatus && item.myStartAt ? item.myStartAt : null;
    const when = <>
      <span className="nowrap">{dayText(mineStart ?? item.startAt)}</span>
      <span className="nowrap">{mineStart ? `${clockText(mineStart)} 開始` : timeRange(item)}</span>
      {!mineStart && isFlexible(item) ? <span className="nowrap simple-when-more">之間自選開始</span> : null}
    </>;
    return (
      <article className={"simple-card" + (next ? " simple-card-next" : "") + (item.status === "cancelled" ? " simple-card-off" : "")} key={item.id}>
        {next ? <p className="simple-next-label">下一次{near ? `：${near}` : ""}</p> : null}
        <p className="simple-when">{!next && near ? <span className="simple-near">{near}</span> : null}{when}</p>
        <p className="simple-task">{item.taskTitle}<KindTag kind={item.taskKind} /></p>
        {item.location ? <p className="simple-place">地點：{item.location}</p> : null}
        {statusLine(item)}
        {details(item)}
        {buttons(item)}
      </article>
    );
  }

  if (shiftsData.loading) return <p className="simple-hint">載入中…</p>;
  if (!shiftsData.data && shiftsData.error) {
    return (
      <div className="stack">
        <p className="feedback feedback-error" role="alert">{errorText(shiftsData.error)}</p>
        <button className="btn btn-primary btn-block" type="button" onClick={() => void shiftsData.reload()}>重新載入</button>
      </div>
    );
  }

  const dateOf = (item: Shift) => taipeiParts(item.startAt).date;
  const inRange = (item: Shift) => (!dateFrom || dateOf(item) >= dateFrom) && (!dateTo || dateOf(item) <= dateTo);
  const filtering = !!dateFrom || !!dateTo;
  const dateFilter = (
    <div className="simple-dates">
      <label className="simple-select">從哪天<input className="input" type="date" value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label>
      <label className="simple-select">到哪天<input className="input" type="date" min={dateFrom || undefined} value={dateTo} onChange={event => setDateTo(event.target.value)} /></label>
      {filtering ? <button className="btn btn-outline" type="button" onClick={() => { setDateFrom(""); setDateTo(""); }}>清除日期</button> : null}
    </div>
  );
  const dialog = notice ? <BigNotice notice={notice} onClose={closeNotice} /> : null;

  if (view === "mine") {
    const mine = items.filter(item => item.myStatus !== null).sort((a, b) => Date.parse(a.myStartAt ?? a.startAt) - Date.parse(b.myStartAt ?? b.startAt));
    const shown = mine.filter(inRange);
    const first = filtering ? undefined : shown[0];
    const rest = filtering ? shown : shown.slice(1);
    return (
      <div className="stack simple">
        {mine.length === 0 ? (
          <div className="simple-empty">
            <p>目前沒有登記的班次</p>
            {onGoOpen ? <button className="btn btn-primary btn-block" type="button" onClick={onGoOpen}>去看{tabName("open")}</button> : null}
          </div>
        ) : (
          <>
            {first ? card(first, true) : null}
            {rest.map(item => card(item))}
            {filtering && shown.length === 0 ? <p className="simple-hint">這段日期沒有登記的班次</p> : null}
            {mine.length > 2 ? <Fold label="其他看法">{dateFilter}</Fold> : null}
          </>
        )}
        {records ? (
          <section className="simple-record">
            <p className="simple-record-line">{yearLine(totals)}</p>
            {records.items.length > 0 || (records.pending ?? []).length > 0 ? (
              <Fold label="看明細">
                <p className="simple-hint">以管理員確認出席為準。</p>
                <div className="record-list">
                  {records.items.map(record => (
                    <div className="record-row" key={record.shiftId}>
                      <span className="record-main"><strong>{record.taskTitle}<KindTag kind={record.kind} /></strong><span>{dayText(record.startAt)}</span></span>
                      <span className="simple-record-state">{record.attendance === "present" ? (record.kind === "event" ? "出席" : `出席 ${record.serviceHours} 小時`) : record.attendance === "absent" ? "未出席" : "待確認"}</span>
                    </div>
                  ))}
                </div>
                <ServiceHistory url="/api/shifts/history" pending={records.pending ?? []} current={{ year: records.year, totals }} />
              </Fold>
            ) : null}
          </section>
        ) : null}
        {dialog}
      </div>
    );
  }

  function chooseMode(value: OpenMode) {
    setMode(value);
    try { localStorage.setItem(MODE_KEY, value); } catch { /* not remembered */ }
  }
  const visible = items.filter(item => item.status !== "cancelled" || item.myStatus !== null).filter(inRange).sort(byStart);
  const gaps = items.filter(hasGap).filter(inRange).sort(byStart);
  const others = (
    <Fold label="其他看法" className="simple-others">
      <div className="segmented segmented-3" role="group" aria-label="顯示方式">
        {OTHER_MODES.map(option => (
          <button key={option.key} type="button" aria-pressed={mode === option.key} className={mode === option.key ? "segmented-on" : undefined} onClick={() => chooseMode(option.key)}>{option.label}</button>
        ))}
      </div>
      {dateFilter}
    </Fold>
  );
  let body: ReactNode;
  if (mode === "gaps") {
    body = gaps.length > 0 ? gaps.map(item => card(item)) : (
      <div className="simple-empty">
        <p>{filtering ? "這段日期沒有還有名額的班次" : "目前的班次都已額滿"}</p>
        {!filtering ? <button className="btn btn-outline" type="button" onClick={() => chooseMode("date")}>看全部班次（可加入候補）</button> : null}
      </div>
    );
  } else if (mode === "date") {
    body = visible.length > 0 ? visible.map(item => card(item)) : <p className="simple-hint">{filtering ? "這段日期沒有班次" : "目前沒有開放的班次"}</p>;
  } else {
    const groups: Array<{ taskId: string; title: string; shifts: Shift[] }> = [];
    for (const item of visible) {
      let group = groups.find(g => g.taskId === item.taskId);
      if (!group) { group = { taskId: item.taskId, title: item.taskTitle, shifts: [] }; groups.push(group); }
      group.shifts.push(item);
    }
    body = groups.length === 0 ? <p className="simple-hint">{filtering ? "這段日期沒有班次" : "目前沒有開放的班次"}</p> : groups.map(group => (
      <section className="stack" key={group.taskId}>
        <h2 className="simple-group-title">{group.title}</h2>
        {group.shifts.map(item => card(item))}
      </section>
    ));
  }
  return (
    <div className="stack simple">
      {mode !== "gaps" ? <p className="simple-mode">目前看：{OTHER_MODES.find(option => option.key === mode)?.label}<button className="btn btn-outline" type="button" onClick={() => chooseMode("gaps")}>回到有名額</button></p> : null}
      {body}
      {others}
      {dialog}
    </div>
  );
}
