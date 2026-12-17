import { useState, type ReactNode } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { durationText, errorOf, errorText, formatDate, formatDateTime, formatTime, postJson, shiftTimeText, startChoices, taipeiParts } from "./scheduleFormat";
import { tabName } from "./siteState";
import { fetchData, updateData, useData } from "./dataCache";
import { Refreshing } from "./Feedback";
import ServiceHistory, { KindTag, type PendingYear } from "./ServiceHistory";
import { emptyTotals, type KindTotals, type TaskKind } from "./taskKinds";

export type ServiceRecord = {
  shiftId: string; taskTitle: string; startAt: string; durationHours: number; durationMaxHours: number | null;
  attendance: "present" | "absent" | null; serviceHours: number | null; kind?: TaskKind;
};
// R40 (D-081): this year only (Taiwan time); earlier years still online come as `pending`, archived years from /api/shifts/history
export type Records = { year: string; items: ServiceRecord[]; presentCount: number; totalHours: number; totals?: KindTotals; pending?: PendingYear[] };

export type Shift = {
  id: string;
  taskId: string;
  taskTitle: string;
  taskDescription: string;
  location: string;
  note: string;
  startAt: string;
  endAt: string | null;
  durationHours: number;
  durationMaxHours: number | null;
  capacity: number | null;
  registeredCount: number;
  remaining: number | null;
  waitlistCount: number;
  status: string;
  signupOpensAt: string | null;
  signupClosesAt: string | null;
  signupState: "open" | "not_yet" | "closed" | "started" | "unavailable";
  myStatus: "active" | "waitlisted" | null;
  cancelDeadline: string;
  // R20: flexible slots (彈性時段)
  kind?: "fixed" | "flexible";
  /** R41 (D-082): the task's type (固定班次／彈性時段／增能課程／活動) */
  taskKind?: TaskKind;
  taskCapacity?: number | null;
  taskRemaining?: number | null;
  latestStartAt?: string | null;
  myStartAt?: string | null;
};

// R19 (2026-12-05): the open shifts could be shown as cards grouped by task or as a list sorted by date, with a date
// range filter. R34 (2026-12, beta feedback, D-075): on a phone the two looked alike, and finding a shift that still
// needs people meant scrolling through everything. The page (now 任務清單) has three ways to look at it instead:
//   有缺額 (R45: 有名額) — shifts that can be signed up for right now and still have places, soonest first (the default);
//   依日期 — every shift by date (the old list);  依任務 — grouped by task (the old cards).
// The choice is remembered on this device; the LINE buttons open "/#gaps", which always shows 有名額.
// R45 (D-086): the words are inviting rather than pressing — 有名額, 尚有 N 位, 即將開始, 未出席, 加入候補 — while the
// stored values and "#gaps" stay the same.
// 我的班表 is always by date (its cards/list choice is gone). Flexible slots let volunteers pick and change their start time.
export type OpenMode = "gaps" | "date" | "task";
const MODE_KEY = "vfs-open-mode";
const MODES: Array<{ key: OpenMode; label: string }> = [{ key: "gaps", label: "有名額" }, { key: "date", label: "依日期" }, { key: "task", label: "依任務" }];
/** R34: shifts starting within this many days that still have places are marked 即將開始 (R45; was 急需) */
export const URGENT_DAYS = 3;
const DAY_MS = 24 * 3600_000;
export function savedMode(hash: string): OpenMode {
  if (hash === "#gaps") return "gaps";
  try {
    const kept = localStorage.getItem(MODE_KEY);
    return kept === "date" || kept === "task" ? kept : "gaps";
  } catch { return "gaps"; }
}
type GapFields = { status: string; signupState: string; myStatus: string | null; remaining: number | null; startAt: string };
/**
 * R34: a shift this volunteer can sign up for right now (not only join the waitlist): open for sign-up, not cancelled,
 * not their own, and places left. For a flexible slot `remaining` is already the smaller of the slot and the task total;
 * null means no limit.
 */
export function hasGap(item: GapFields): boolean {
  return item.status !== "cancelled" && item.signupState === "open" && item.myStatus === null && (item.remaining === null || item.remaining > 0);
}
/** R34: still needs people and starts within URGENT_DAYS */
export function isUrgent(item: GapFields, nowMs: number): boolean {
  return item.remaining !== null && item.remaining > 0 && Date.parse(item.startAt) - nowMs <= URGENT_DAYS * DAY_MS;
}
export const byStart = (a: { startAt: string }, b: { startAt: string }) => Date.parse(a.startAt) - Date.parse(b.startAt);
export const CHANGE_HOURS_MS = 24 * 3600_000;

/** "09:00–12:00", "08:30 起，約 1～3 小時"; flexible slot: "08:30～12:00 自選開始" */
export function timeOnly(shift: Shift): string {
  if (shift.kind === "flexible" && shift.endAt) return `${formatTime(shift.startAt)}～${formatTime(shift.endAt)} 自選開始`;
  if (shift.durationMaxHours) return `${formatTime(shift.startAt)} 起，${durationText(shift.durationHours, shift.durationMaxHours)}`;
  return `${formatTime(shift.startAt)}–${formatTime(new Date(Date.parse(shift.startAt) + shift.durationHours * 3600_000).toISOString())}`;
}
export const isFlexible = (shift: Shift) => shift.kind === "flexible";

// R23: 我的班表 and 任務清單 (R34; was 可登記班次) share this one list (kept while the page is open, see dataCache.ts)
export const SHIFTS_URL = "/api/shifts";
export type ShiftList = { items: Shift[] };

/**
 * R23: puts the shift returned after signing up / cancelling / changing the start time into the kept list. For a
 * flexible task the places left in the task changed for its other slots too, so those are updated as well.
 */
export function withUpdatedShift(list: ShiftList, updated: Shift): ShiftList {
  const items = list.items.map(item => {
    if (item.id === updated.id) return updated;
    if (updated.kind === "flexible" && item.taskId === updated.taskId && updated.taskRemaining != null) {
      const slotLeft = item.capacity === null ? null : Math.max(0, item.capacity - item.registeredCount);
      const remaining = slotLeft === null ? updated.taskRemaining : Math.min(slotLeft, updated.taskRemaining);
      return { ...item, taskRemaining: updated.taskRemaining, taskCapacity: updated.taskCapacity ?? item.taskCapacity, remaining };
    }
    return item;
  });
  return { ...list, items: items.some(item => item.id === updated.id) ? items : [...items, updated] };
}
/** R36 (D-077): 服務紀錄 changes only when an admin marks attendance; it is read again after 10 minutes (or on reload),
 * not each time the page comes back into view (it reads every shift the volunteer has served). */
export const RECORDS_MAX_AGE_MS = 10 * 60_000;
export const hoursOf = (shift: Shift) => shift.durationMaxHours ? `${shift.durationHours}～${shift.durationMaxHours}` : String(shift.durationHours);

/** view "mine" = shifts I am signed up for, by date; view "open" (任務清單) = every shift volunteers can see, in one of the three modes. */
export default function VolunteerShifts({ csrfToken, view }: { csrfToken: string; view: "mine" | "open" }) {
  const shiftsData = useData<ShiftList>(SHIFTS_URL);
  const items = shiftsData.data?.items ?? [];
  const records = useData<Records>(view === "mine" ? "/api/shifts/records" : null, RECORDS_MAX_AGE_MS).data ?? null;
  const totals: KindTotals = records?.totals ?? { ...emptyTotals(), dutyCount: records?.presentCount ?? 0, dutyHours: records?.totalHours ?? 0 };
  const [busyId, setBusyId] = useState("");
  const [mode, setMode] = useState<OpenMode>(() => savedMode(window.location.hash));
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // R20: start time picked for a flexible slot (before signing up, or when changing it)
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [changing, setChanging] = useState<string | null>(null);
  const fb = useFeedback();

  /** R23: the changed shift from the answer replaces its row at once; the whole list is refreshed in the background. */
  async function afterAction(result: Record<string, unknown> | null) {
    const shift = result?.shift as Shift | undefined;
    if (shift && shift.id) {
      updateData<ShiftList>(SHIFTS_URL, list => withUpdatedShift(list, shift));
      void fetchData(SHIFTS_URL).catch(() => undefined);
    } else {
      await fetchData(SHIFTS_URL).catch(() => undefined);
    }
  }

  const nowMs = Date.now();
  /** start times a volunteer can choose; when changing, only times more than 24 hours away */
  function choicesFor(item: Shift, forChange: boolean): string[] {
    if (!isFlexible(item) || !item.latestStartAt) return [];
    const all = startChoices(item.startAt, item.latestStartAt);
    return forChange ? all.filter(option => Date.parse(option) - nowMs > CHANGE_HOURS_MS) : all;
  }
  const pickedFor = (item: Shift) => picked[item.id] ?? item.startAt;

  async function act(shift: Shift, action: "register" | "waitlist" | "cancel") {
    const when = isFlexible(shift) && action !== "cancel" ? `${formatDate(shift.startAt)} ${formatTime(pickedFor(shift))} 開始` : shiftTimeText(shift);
    const label = shift.taskTitle + "（" + when + "）";
    if (action === "cancel" && !window.confirm(`確定要取消「${label}」的登記？`)) return;
    if (action === "waitlist" && !window.confirm(`目前名額已滿，要登記候補「${label}」嗎？有空位時將由管理員協助遞補。`)) return;
    setBusyId(shift.id);
    fb.clear();
    let result: Record<string, unknown> | null = null;
    try {
      if (action === "cancel") {
        result = await postJson(`/api/shifts/${shift.id}/cancel`, csrfToken);
        fb.ok(shift.id, "已取消登記");
      } else {
        const body: Record<string, unknown> = { allowWaitlist: action === "waitlist" };
        if (isFlexible(shift)) body.startAt = pickedFor(shift);
        result = await postJson(`/api/shifts/${shift.id}/register`, csrfToken, body);
        fb.ok(shift.id, result.status === "waitlisted" ? "已加入候補，有空位時將由管理員協助遞補" : `登記成功，已加入「${tabName("mine")}」`);
      }
    } catch (caught) {
      fb.error(shift.id, errorOf(caught));
    } finally {
      setBusyId("");
      await afterAction(result);
    }
  }

  async function saveStart(shift: Shift) {
    const startAt = picked[shift.id];
    if (!startAt) return;
    setBusyId(shift.id);
    fb.clear();
    let result: Record<string, unknown> | null = null;
    try {
      result = await postJson(`/api/shifts/${shift.id}/start`, csrfToken, { startAt });
      fb.ok(shift.id, `已改為 ${formatTime(startAt)} 開始`);
      setChanging(null);
    } catch (caught) {
      fb.error(shift.id, errorOf(caught));
    } finally {
      setBusyId("");
      await afterAction(result);
    }
  }

  function statusChip(item: Shift) {
    if (item.status === "cancelled") return <StatusChip tone="red">班次已取消</StatusChip>;
    if (item.myStatus === "active") return <StatusChip tone="green">已登記</StatusChip>;
    if (item.myStatus === "waitlisted") return <StatusChip tone="amber">候補中</StatusChip>;
    if (item.signupState === "not_yet") return <StatusChip tone="blue">尚未開放</StatusChip>;
    if (item.signupState === "closed" || item.signupState === "started") return <StatusChip tone="gray">已截止</StatusChip>;
    if (item.remaining === 0) return <StatusChip tone="amber">額滿・可候補</StatusChip>;
    return <StatusChip tone="green">可登記</StatusChip>;
  }

  function startSelect(item: Shift, options: string[], label: string) {
    return (
      <select className="input input-short" aria-label={label} disabled={busyId !== ""} value={picked[item.id] ?? (options.includes(item.myStartAt ?? "") ? item.myStartAt! : options[0])}
        onChange={event => setPicked(old => ({ ...old, [item.id]: event.target.value }))}>
        {options.map(option => <option key={option} value={option}>{formatTime(option)} 開始</option>)}
      </select>
    );
  }

  /** R20: own start time in a flexible slot, with "修改" while more than 24 hours away */
  function myStart(item: Shift) {
    if (!isFlexible(item) || !item.myStatus || !item.myStartAt) return null;
    const options = choicesFor(item, true);
    const canChange = Date.parse(item.myStartAt) - nowMs > CHANGE_HOURS_MS && options.length > 0 && item.status !== "cancelled";
    if (changing === item.id) {
      return (
        <span className="inline-fields">
          {startSelect(item, options, "新的開始時間")}
          <button className="btn btn-small btn-primary" type="button" disabled={busyId !== "" || !picked[item.id] || picked[item.id] === item.myStartAt} onClick={() => void saveStart(item)}>儲存</button>
          <button className="btn btn-small" type="button" disabled={busyId !== ""} onClick={() => { setChanging(null); setPicked(old => { const next = { ...old }; delete next[item.id]; return next; }); }}>取消</button>
        </span>
      );
    }
    return (
      <span className="inline-fields">
        <strong>{formatTime(item.myStartAt)} 開始</strong>
        {canChange ? <button className="link-button link-small" type="button" onClick={() => { fb.clear(); setChanging(item.id); setPicked(old => ({ ...old, [item.id]: item.myStartAt! })); }}>修改</button>
          : <span className="hint">開始前 24 小時內如需調整，請聯絡管理員</span>}
      </span>
    );
  }

  function actions(item: Shift) {
    const busy = busyId !== "";
    if (item.status === "cancelled") return <p className="hint">管理員已取消這個班次。</p>;
    if (item.myStatus === "active") {
      return nowMs <= Date.parse(item.cancelDeadline)
        ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>取消登記</button>
        : <p className="hint">開始前 24 小時內如需請假或取消，請聯絡管理員。</p>;
    }
    if (item.myStatus === "waitlisted") return <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>取消候補</button>;
    if (item.signupState === "open") {
      const options = choicesFor(item, false);
      const select = isFlexible(item) && options.length > 0 ? startSelect(item, options, "開始時間") : null;
      return (
        <>
          {select}
          {item.remaining === null || item.remaining > 0
            ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void act(item, "register")}>{busyId === item.id ? "處理中…" : "登記"}</button>
            : <button className="btn" type="button" disabled={busy} onClick={() => void act(item, "waitlist")}>加入候補</button>}
        </>
      );
    }
    if (item.signupState === "not_yet") return <p className="hint">將於 {formatDateTime(item.signupOpensAt)} 開始登記</p>;
    if (item.signupState === "started") return <p className="hint">班次已開始</p>;
    return <p className="hint">登記已截止</p>;
  }

  /** "已登記 2／5，尚有 3 位"; flexible: the slot and the task total */
  function placesText(item: Shift): string {
    if (isFlexible(item)) {
      // R31: a slot assigned beyond its limit by the super admin shows as full, never "6／5"
      const slot = item.capacity === null ? `本時段已登記 ${item.registeredCount} 人` : item.registeredCount > item.capacity ? `本時段已額滿（上限 ${item.capacity} 人）` : `本時段已登記 ${item.registeredCount}／${item.capacity}`;
      const total = item.taskCapacity != null ? `；任務合計 ${item.taskCapacity} 人次，尚有 ${item.taskRemaining ?? 0} 人次` : "";
      return slot + total + (item.waitlistCount > 0 ? `；候補 ${item.waitlistCount} 人` : "");
    }
    if (item.capacity !== null && item.registeredCount > item.capacity) return `已額滿（名額 ${item.capacity} 位）` + (item.waitlistCount > 0 ? `；候補 ${item.waitlistCount} 人` : "");
    return `已登記 ${item.registeredCount}／${item.capacity ?? 0}${(item.remaining ?? 0) > 0 ? `，尚有 ${item.remaining} 位` : "，已額滿"}` +
      (item.waitlistCount > 0 ? `；候補 ${item.waitlistCount} 人` : "");
  }
  function shortPlaces(item: Shift): string {
    if (item.remaining === null) return "名額充足";
    return item.remaining > 0 ? `尚有 ${item.remaining}${isFlexible(item) ? "" : `／${item.capacity}`} 位` : `額滿${isFlexible(item) ? "" : `（${item.capacity} 位）`}`;
  }

  /** 依任務: one card per shift under its task heading */
  function card(item: Shift) {
    return (
      <article className="card shift-card" key={item.id}>
        <div className="card-head">
          <strong>{shiftTimeText(item)}</strong>
          {statusChip(item)}
        </div>
        <dl className="facts">
          {isFlexible(item) && item.myStatus ? <><dt>我的開始</dt><dd>{myStart(item)}</dd></> : null}
          {item.location ? <><dt>地點</dt><dd>{item.location}</dd></> : null}
          {item.note ? <><dt>說明</dt><dd>{item.note}</dd></> : null}
          <dt>名額</dt>
          <dd>{placesText(item)}</dd>
          {item.signupClosesAt && item.signupState === "open" && !item.myStatus ? <><dt>截止</dt><dd>{formatDateTime(item.signupClosesAt)}</dd></> : null}
          {item.myStatus === "active" && nowMs <= Date.parse(item.cancelDeadline) ? <><dt>可取消至</dt><dd>{formatDateTime(item.cancelDeadline)}</dd></> : null}
        </dl>
        <div className="actions">{actions(item)}</div>
        <Feedback state={fb.feedback} at={item.id} />
      </article>
    );
  }

  /** R34: on 有名額 the row shows how many places are left (and 即將開始) instead of the status. R45: green for the
   * places (an invitation, as on the LINE cards) and amber for 即將開始 (was red 急需). */
  function gapChips(item: Shift) {
    return (
      <span className="chip-pair">
        {isUrgent(item, nowMs) ? <StatusChip tone="amber">即將開始</StatusChip> : null}
        {item.remaining === null ? <StatusChip tone="green">名額充足</StatusChip> : <StatusChip tone="green">尚有 {item.remaining} 位</StatusChip>}
      </span>
    );
  }

  function row(item: Shift, gapView = false) {
    // R34: the cancel deadline and the sign-up deadline (shown on the cards before) are in the row now, because
    // 我的班表 is always a list
    const deadline = item.myStatus === "active" && item.status !== "cancelled" && nowMs <= Date.parse(item.cancelDeadline)
      ? `可取消至 ${formatDateTime(item.cancelDeadline)}`
      : !item.myStatus && item.signupState === "open" && item.signupClosesAt ? `登記截止 ${formatDateTime(item.signupClosesAt)}` : "";
    return (
      <article className={"shift-row" + (item.status === "cancelled" ? " card-muted" : "")} key={item.id}>
        <div className="shift-row-main">
          <span className="shift-row-time">{timeOnly(item)}</span>
          <strong className="shift-row-title">{item.taskTitle}{isFlexible(item) ? <span className="tag tag-inline">彈性時段</span> : <KindTag kind={item.taskKind} />}</strong>
          <span className="shift-row-meta">
            {[item.location, isFlexible(item) ? `值勤 ${hoursOf(item)} 小時` : "", gapView ? "" : shortPlaces(item), item.note, deadline].filter(Boolean).join("・")}
          </span>
          {isFlexible(item) && item.myStatus ? <span className="shift-row-mine">我的開始：{myStart(item)}</span> : null}
        </div>
        <div className="shift-row-side">
          {gapView ? gapChips(item) : statusChip(item)}
          <div className="actions">{actions(item)}</div>
        </div>
        <Feedback state={fb.feedback} at={item.id} />
      </article>
    );
  }

  if (shiftsData.loading) return <p className="hint">載入中…</p>;
  if (!shiftsData.data && shiftsData.error) {
    return (
      <div className="stack">
        <p className="feedback feedback-error" role="alert">{errorText(shiftsData.error)}</p>
        <button className="btn" type="button" onClick={() => void shiftsData.reload()}>重新載入</button>
      </div>
    );
  }
  const refreshing = <Refreshing on={shiftsData.refreshing} />;

  function chooseMode(value: OpenMode) {
    setMode(value);
    try { localStorage.setItem(MODE_KEY, value); } catch { /* not remembered */ }
  }

  const dateOf = (item: Shift) => taipeiParts(item.startAt).date;
  const inRange = (item: Shift) => (!dateFrom || dateOf(item) >= dateFrom) && (!dateTo || dateOf(item) <= dateTo);
  const filtering = !!dateFrom || !!dateTo;
  const gaps = items.filter(hasGap).filter(inRange).sort(byStart);
  const dateFilter = (
    <div className="filter-fields">
      <label className="field field-inline">從<input className="input" type="date" value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label>
      <label className="field field-inline">到<input className="input" type="date" min={dateFrom || undefined} value={dateTo} onChange={event => setDateTo(event.target.value)} /></label>
      {filtering ? <button className="link-button link-small" type="button" onClick={() => { setDateFrom(""); setDateTo(""); }}>清除日期</button> : null}
    </div>
  );
  const toolbar = view === "open" ? (
    <div className="filter-panel">
      <div className="segmented segmented-3" role="group" aria-label="顯示方式">
        {MODES.map(option => (
          <button key={option.key} type="button" aria-pressed={mode === option.key} className={mode === option.key ? "segmented-on" : undefined} onClick={() => chooseMode(option.key)}>
            {option.label}{option.key === "gaps" ? <span className="segmented-count">{gaps.length}</span> : null}
          </button>
        ))}
      </div>
      {dateFilter}
    </div>
  ) : <div className="filter-panel">{dateFilter}</div>;
  function dayList(list: Shift[], emptyText: ReactNode, gapView = false) {
    const days: Array<{ date: string; shifts: Shift[] }> = [];
    for (const item of list) {
      const date = dateOf(item);
      const day = days[days.length - 1];
      if (day && day.date === date) day.shifts.push(item); else days.push({ date, shifts: [item] });
    }
    return days.length === 0 ? <p className="empty">{emptyText}</p> : days.map(day => (
      <section className="day-group" key={day.date}>
        <h3 className="day-head">{formatDate(day.shifts[0].startAt)}</h3>
        <div className="day-rows">{day.shifts.map(item => row(item, gapView))}</div>
      </section>
    ));
  }

  if (view === "mine") {
    const mine = items.filter(item => item.myStatus !== null);
    const shown = mine.filter(inRange);
    const emptyText = mine.length === 0 ? `目前沒有登記的班次，可以到「${tabName("open")}」看看。` : "這段日期沒有登記的班次";
    return (
      <div className="stack">
        <p className="section-intro">您已登記或候補中的班次，依時間排列。彈性時段可以在開始前 24 小時以前修改自己的開始時間。</p>
        {refreshing}
        {mine.length > 0 ? toolbar : null}
        {dayList(shown, emptyText)}
        {records ? (
          <section className="task-group">
            <h3>{records.year}年服務紀錄</h3>
            {records.items.length > 0 ? (
              // R41 (D-082): 值勤 (service hours), 增能課程 (training hours) and 活動 (times) are counted apart
              <dl className="facts record-totals">
                <dt>值勤</dt><dd>出席 {totals.dutyCount} 次，共 {totals.dutyHours} 小時</dd>
                <dt>增能課程</dt><dd>出席 {totals.trainingCount} 次，共 {totals.trainingHours} 小時</dd>
                <dt>活動</dt><dd>出席 {totals.eventCount} 次</dd>
              </dl>
            ) : <p className="section-intro">今年還沒有服務紀錄。</p>}
            {records.items.length > 0 ? <p className="hint">以管理員確認出席為準。</p> : null}
            {records.items.length > 0 ? <div className="record-list">
              {records.items.map(record => (
                <div className="record-row" key={record.shiftId}>
                  <span className="record-main"><strong>{record.taskTitle}<KindTag kind={record.kind} /></strong><span className="hint">{shiftTimeText(record)}</span></span>
                  {record.attendance === "present" ? <StatusChip tone="green">{record.kind === "event" ? "出席活動" : `出席 ${record.serviceHours} 小時`}</StatusChip>
                    : record.attendance === "absent" ? <StatusChip tone="red">未出席</StatusChip> : <StatusChip tone="gray">待確認</StatusChip>}
                </div>
              ))}
            </div> : null}
            <ServiceHistory url="/api/shifts/history" pending={records.pending ?? []} current={{ year: records.year, totals }} />
          </section>
        ) : null}
      </div>
    );
  }

  const visible = items.filter(item => item.status !== "cancelled" || item.myStatus !== null).filter(inRange);
  const emptyText = filtering ? "這段日期沒有班次" : "目前沒有開放的班次";
  const intro = <>
    <p className="section-intro">先登記優先；額滿可加入候補，由管理員協助遞補。開始前 24 小時內如需請假或取消，請聯絡管理員。「彈性時段」可以自選開始時間。</p>
    {refreshing}
  </>;

  if (mode === "gaps") {
    const gapEmpty = filtering ? "這段日期沒有尚有名額的班次" : (
      <>目前開放的班次皆已額滿，可以到<button className="link-button" type="button" onClick={() => chooseMode("date")}>「依日期」</button>加入候補。</>
    );
    return (
      <div className="stack">
        {intro}
        {toolbar}
        {gaps.length > 0 ? <p className="hint">現在就能登記、尚有名額的班次，依時間排列；{URGENT_DAYS} 天內開始的標「即將開始」。額滿可候補的班次在「依日期」。</p> : null}
        {dayList(gaps, gapEmpty, true)}
      </div>
    );
  }

  if (mode === "date") {
    return (
      <div className="stack">
        {intro}
        {toolbar}
        {dayList(visible, emptyText)}
      </div>
    );
  }

  const groups: Array<{ taskId: string; title: string; description: string; flexible: boolean; taskKind?: TaskKind; shifts: Shift[] }> = [];
  for (const item of visible) {
    let group = groups.find(g => g.taskId === item.taskId);
    if (!group) {
      group = { taskId: item.taskId, title: item.taskTitle, description: item.taskDescription, flexible: isFlexible(item), taskKind: item.taskKind, shifts: [] };
      groups.push(group);
    }
    group.shifts.push(item);
  }
  return (
    <div className="stack">
      {intro}
      {toolbar}
      {groups.length === 0 ? <p className="empty">{emptyText}</p> : groups.map(group => (
        <section className="task-group" key={group.taskId}>
          <h3>{group.title}{group.flexible ? <span className="tag tag-inline">彈性時段</span> : <KindTag kind={group.taskKind} />}</h3>
          {group.flexible && group.shifts[0].taskCapacity != null ? (
            <p className="task-description">合計 {group.shifts[0].taskCapacity} 人次，尚有 {group.shifts[0].taskRemaining ?? 0} 人次；在時段內自選開始時間，值勤 {hoursOf(group.shifts[0])} 小時。</p>
          ) : null}
          {group.description ? <p className="task-description">{group.description}</p> : null}
          <div className="cards">{group.shifts.map(item => card(item))}</div>
        </section>
      ))}
    </div>
  );
}
