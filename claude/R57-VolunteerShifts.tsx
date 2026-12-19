import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchData, updateData, useData } from "./dataCache";
import { errorOf, errorText, postJson, startChoices, taipeiParts } from "./scheduleFormat";
import { tabName } from "./siteState";
import ServiceHistory, { KindTag, type PendingYear } from "./ServiceHistory";
import { emptyTotals, type KindTotals, type TaskKind } from "./taskKinds";
import BigNotice, { type Notice } from "./BigNotice";
import { clockRange, clockText, dayText, nearDay, whenText } from "./timeText";
import { changeText } from "./changeNote";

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
  /** R57 (D-098): "time", "place" or "time,place" — an admin changed the shift after the volunteer signed up */
  myChange?: string;
};

// R57 (2026-12-19, D-098): a shift whose date／time or place was changed after the volunteer signed up is shown with
// an orange frame and 「注意：本班次日期／時間已更新」 once. The page tells the server it was seen (the note is removed,
// also for LINE); the notes stay in this page (both tabs) until it is loaded again.
const shownChanges = new Map<string, string>();
const sentChanges = new Set<string>();
export const CHANGES_SEEN_URL = "/api/shifts/changes/seen";
/** the notes to show now (also ones already reported as seen in this page), remembering new ones */
export function changeNotes(items: Shift[]): Map<string, string> {
  for (const item of items) if (item.myStatus && changeText(item.myChange)) shownChanges.set(item.id, item.myChange!);
  return shownChanges;
}
/** the shift ids whose notes have not been reported yet (marked as sent) */
export function unsentChanges(items: Shift[]): string[] {
  const ids = items.filter((item) => item.myStatus && changeText(item.myChange) && !sentChanges.has(item.id)).map((item) => item.id).slice(0, 50);
  for (const id of ids) sentChanges.add(id);
  return ids;
}
/** tests only */
export function resetChanges() { shownChanges.clear(); sentChanges.clear(); }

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
/**
 * R53 (D-095): 有名額 also lists shifts whose sign-up has not opened yet (with a grey 「… 開始登記」 button), so
 * volunteers see what is coming; 依日期／依任務 already did.
 */
export function inGapList(item: GapFields): boolean {
  return hasGap(item) || (item.status !== "cancelled" && item.signupState === "not_yet" && item.myStatus === null && item.remaining !== 0);
}
/** R55 (D-096): the tasks in 選任務 — those with a shift a volunteer can see (not cancelled), in order of their first shift */
export function tasksOf(items: Shift[]): Array<{ taskId: string; title: string; count: number }> {
  const out: Array<{ taskId: string; title: string; count: number; first: number }> = [];
  for (const item of items) {
    if (item.status === "cancelled") continue;
    const at = Date.parse(item.startAt);
    const found = out.find(o => o.taskId === item.taskId);
    if (found) { found.count += 1; found.first = Math.min(found.first, at); }
    else out.push({ taskId: item.taskId, title: item.taskTitle, count: 1, first: at });
  }
  return out.sort((a, b) => a.first - b.first || a.title.localeCompare(b.title, "zh-Hant")).map(({ taskId, title, count }) => ({ taskId, title, count }));
}
/** R34: still needs people and starts within URGENT_DAYS */
export function isUrgent(item: GapFields, nowMs: number): boolean {
  return item.remaining !== null && item.remaining > 0 && Date.parse(item.startAt) - nowMs <= URGENT_DAYS * DAY_MS;
}
export const byStart = (a: { startAt: string }, b: { startAt: string }) => Date.parse(a.startAt) - Date.parse(b.startAt);
export const CHANGE_HOURS_MS = 24 * 3600_000;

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
// R52 (2026-12, D-094): 我的班表 and 任務清單 (長者友善版面; R53, D-095: the only layout, the old one was removed):
// - one card per shift: the date and time first and largest, then the task, 「地點：…」 and one status line;
//   the rest (description, deadline, numbers) under 「看詳細說明 ▼」;
// - one full-width main button per card (「我要登記」 or 「加入候補」); cancelling or changing the time is a small
//   outlined button at the bottom right;
// - signing up and joining the waitlist happen at once (no question first) and end with a large message;
//   cancelling still asks first, because it gives the place away;
// - the other ways to look at the list (依日期／依任務 and dates) are under 「依日期或任務查詢 ▼」; dates apply when
//   「查詢」 is pressed, then the page goes to the first shift found (R53).

const MODE_LABEL: Record<OpenMode, string> = { gaps: "有名額", date: "依日期", task: "依任務" };
const QUERY_MODES: OpenMode[] = ["date", "task"];
/** R53: words for asking for leave once the volunteer can no longer cancel */
export const LEAVE_TEXT = "不可取消，如需請假，請聯繫廠內人員";
/** R53: 「12/27（日）上午 9:00後，不可自行取消」 next to 「✓ 你已登記」 */
export const cancelUntilText = (deadline: string) => `${whenText(deadline)}後，不可自行取消`;

/** R55 (D-096): "上午 9:00–12:00", "上午 10:00–13:00", "下午 14:00 開始，約 1～3 小時"; flexible slot: "上午 8:30–12:00"
 * (the card adds 之間自選開始). The part-of-day word is written once, at the start (src/timeText.ts). */
export function timeRange(shift: Pick<Shift, "startAt" | "endAt" | "durationHours" | "durationMaxHours" | "kind">): string {
  const endIso = shift.kind === "flexible" && shift.endAt ? shift.endAt : new Date(Date.parse(shift.startAt) + shift.durationHours * 3600_000).toISOString();
  if (shift.durationMaxHours && !(shift.kind === "flexible" && shift.endAt)) return `${clockText(shift.startAt)} 開始，約 ${shift.durationHours}～${shift.durationMaxHours} 小時`;
  return clockRange(shift.startAt, endIso);
}
/** "12/20（日）上午 9:00" for the large messages */
const shortWhen = whenText;
/** 「今年：執勤 12 次 36 小時・增能課程 2 次 4 小時・活動 3 次」 (kinds with nothing are left out) */
export function yearLine(t: KindTotals): string {
  const parts: string[] = [];
  if (t.dutyCount) parts.push(`執勤 ${t.dutyCount} 次 ${t.dutyHours} 小時`);
  if (t.trainingCount) parts.push(`增能課程 ${t.trainingCount} 次 ${t.trainingHours} 小時`);
  if (t.eventCount) parts.push(`活動 ${t.eventCount} 次`);
  return parts.length ? "今年：" + parts.join("・") : "今年還沒有服務紀錄";
}

function Fold({ label, children, className = "", open: shown, onToggle }: { label: string; children: ReactNode; className?: string; open?: boolean; onToggle?: (open: boolean) => void }) {
  const [kept, setKept] = useState(false);
  const open = shown ?? kept;
  const setOpen = (value: boolean) => { if (onToggle) onToggle(value); else setKept(value); };
  return (
    <div className={"simple-fold " + className}>
      <button className="simple-fold-button" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{label} {open ? "▲" : "▼"}</button>
      {open ? <div className="simple-fold-body">{children}</div> : null}
    </div>
  );
}

export default function VolunteerShifts({ csrfToken, view, onGoOpen }: { csrfToken: string; view: "mine" | "open"; onGoOpen?: () => void }) {
  const shiftsData = useData<ShiftList>(SHIFTS_URL);
  const items = shiftsData.data?.items ?? [];
  const records = useData<Records>(view === "mine" ? "/api/shifts/records" : null, RECORDS_MAX_AGE_MS).data ?? null;
  const totals: KindTotals = records?.totals ?? { ...emptyTotals(), dutyCount: records?.presentCount ?? 0, dutyHours: records?.totalHours ?? 0 };
  const [busyId, setBusyId] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [mode, setMode] = useState<OpenMode>(() => savedMode(window.location.hash));
  // the dates typed in (draft) apply only when 「查詢」 is pressed
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [draftFrom, setDraftFrom] = useState("");
  const [draftTo, setDraftTo] = useState("");
  const [queryOpen, setQueryOpen] = useState(false);
  const [draftMode, setDraftMode] = useState<OpenMode>("date");
  // R55 (D-096): 依任務 asks for one task (or 全部任務) instead of dates; one condition at a time
  const [taskId, setTaskId] = useState("");
  const [draftTask, setDraftTask] = useState("");
  const [jump, setJump] = useState(0);
  const listTop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (jump === 0) return;
    listTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [jump]);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [changing, setChanging] = useState<string | null>(null);
  const closeNotice = useCallback(() => setNotice(null), []);
  const nowMs = Date.now();
  const changes = changeNotes(items);
  useEffect(() => {
    const ids = unsentChanges(items);
    if (ids.length === 0) return;
    // shown once: if this fails, the note simply shows again next time
    void postJson(CHANGES_SEEN_URL, csrfToken, { shiftIds: ids }).catch(() => { for (const id of ids) sentChanges.delete(id); });
  }, [items, csrfToken]);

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
        const after = result.shift as Shift | undefined;
        setNotice(result.status === "waitlisted"
          ? { tone: "ok", title: `✓ 已加入候補：${what}`, note: "有空位時，管理員會協助遞補" }
          : { tone: "ok", title: `✓ 登記成功：${what}`, note: leaveNote(after?.cancelDeadline ?? shift.cancelDeadline) });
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
      setNotice({ tone: "ok", title: `✓ 已改時間：${shortWhen(startAt)} ${shift.taskTitle}`, note: leaveNote((result.shift as Shift | undefined)?.cancelDeadline ?? shift.cancelDeadline) });
      setChanging(null);
    } catch (caught) {
      setNotice({ tone: "error", title: "沒有改成功", note: errorOf(caught) });
    } finally {
      setBusyId("");
      await afterAction(result);
    }
  }

  /** the small words under 「✓ 登記成功」: until when the volunteer can cancel, and who to ask after that */
  function leaveNote(deadline: string): string {
    return deadline ? `${cancelUntilText(deadline)}，如需請假，請聯繫廠內人員` : "如需請假，請聯繫廠內人員";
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
    if (item.myStatus === "active") {
      const canCancel = nowMs <= Date.parse(item.cancelDeadline);
      return (
        <p className="simple-status simple-status-green">
          ✓ 你已登記{isFlexible(item) && item.myStartAt ? `，${clockText(item.myStartAt)} 開始` : ""}
          {canCancel ? <span className="simple-until">{cancelUntilText(item.cancelDeadline)}</span> : null}
        </p>
      );
    }
    if (item.myStatus === "waitlisted") return <p className="simple-status simple-status-amber">候補中</p>;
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
      lines.push(`在時段內自選開始時間，執勤 ${hoursOf(item)} 小時。`);
      if (item.taskCapacity != null) lines.push(`這個任務合計 ${item.taskCapacity} 人次，還有 ${item.taskRemaining ?? 0} 人次。`);
    }
    if (item.capacity !== null) lines.push(`名額 ${item.capacity} 位，已登記 ${Math.min(item.registeredCount, item.capacity)} 位。`);
    if (item.waitlistCount > 0) lines.push(`候補 ${item.waitlistCount} 位。`);
    if (!item.myStatus && item.signupState === "open" && item.signupClosesAt) lines.push(`登記截止：${shortWhen(item.signupClosesAt)}`);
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
          {!canCancel ? <p className="simple-leave">{LEAVE_TEXT}</p> : null}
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
    if (item.signupState === "not_yet" && item.signupOpensAt) {
      // R53: not open yet: a grey button that cannot be pressed, in the place of 「我要登記」
      return <button className="btn btn-block btn-notyet" type="button" disabled>{shortWhen(item.signupOpensAt)} 開始登記</button>;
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
    const changed = item.myStatus ? changeText(changes.get(item.id)) : "";
    return (
      <article className={"simple-card" + (next ? " simple-card-next" : "") + (changed ? " simple-card-changed" : "") + (item.status === "cancelled" ? " simple-card-off" : "")} key={item.id}>
        {next ? <p className="simple-next-label">下一次{near ? `：${near}` : ""}</p> : null}
        <p className="simple-when">{!next && near ? <span className="simple-near">{near}</span> : null}{when}</p>
        {changed ? <p className="simple-changed" role="status">⚠ {changed}</p> : null}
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
  const inTask = (item: Shift) => !taskId || item.taskId === taskId;
  const taskOptions = tasksOf(items);
  const dialog = notice ? <BigNotice notice={notice} onClose={closeNotice} /> : null;

  function chooseMode(value: OpenMode) {
    setMode(value);
    try { localStorage.setItem(MODE_KEY, value); } catch { /* not remembered */ }
  }
  function toggleQuery(open: boolean) {
    if (open) { setDraftFrom(dateFrom); setDraftTo(dateTo); setDraftTask(taskId); setDraftMode(QUERY_MODES.includes(mode) ? mode : "date"); }
    setQueryOpen(open);
  }
  /** 「查詢」: the dates (依日期) or the task (依任務) apply now — only one of them, the other is cleared — the box closes
   * and the page goes to the first shift found */
  function runQuery() {
    if (view === "open" && draftMode === "task") {
      setDateFrom(""); setDateTo(""); setTaskId(draftTask);
    } else {
      let from = draftFrom, to = draftTo;
      if (from && to && to < from) [from, to] = [to, from];
      setDateFrom(from); setDateTo(to); setTaskId("");
    }
    if (view === "open") chooseMode(draftMode);
    setQueryOpen(false);
    setJump(n => n + 1);
  }
  function clearDates() {
    setDateFrom(""); setDateTo(""); setDraftFrom(""); setDraftTo(""); setTaskId(""); setDraftTask("");
  }
  const md = (date: string) => date.slice(5).replace(/^0/, "").replace("-0", "/").replace("-", "/");
  const rangeText = `${dateFrom ? md(dateFrom) : "今天"}～${dateTo ? md(dateTo) : "之後"}`;
  const queryBox = (withModes: boolean) => (
    <Fold label={withModes ? "依日期或任務查詢" : "依日期查詢"} className="simple-others" open={queryOpen} onToggle={toggleQuery}>
      {withModes ? (
        <div className="segmented" role="group" aria-label="顯示方式">
          {QUERY_MODES.map(key => (
            <button key={key} type="button" aria-pressed={draftMode === key} className={draftMode === key ? "segmented-on" : undefined} onClick={() => setDraftMode(key)}>{MODE_LABEL[key]}</button>
          ))}
        </div>
      ) : null}
      {withModes && draftMode === "task" ? (
        <label className="simple-select">選任務
          <select className="input" value={draftTask} onChange={event => setDraftTask(event.target.value)}>
            <option value="">全部任務</option>
            {taskOptions.map(option => <option key={option.taskId} value={option.taskId}>{option.title}（{option.count} 個）</option>)}
          </select>
        </label>
      ) : (
        <div className="simple-dates">
          <label className="simple-select">從哪天<input className="input" type="date" value={draftFrom} onChange={event => setDraftFrom(event.target.value)} /></label>
          <label className="simple-select">到哪天<input className="input" type="date" min={draftFrom || undefined} value={draftTo} onChange={event => setDraftTo(event.target.value)} /></label>
        </div>
      )}
      <button className="btn btn-primary btn-block" type="button" onClick={runQuery}>查詢</button>
    </Fold>
  );

  if (view === "mine") {
    const mine = items.filter(item => item.myStatus !== null).sort((a, b) => Date.parse(a.myStartAt ?? a.startAt) - Date.parse(b.myStartAt ?? b.startAt));
    const shown = mine.filter(inRange);
    const first = filtering ? undefined : shown[0];
    const rest = filtering ? shown : shown.slice(1);
    return (
      <div className="stack simple" ref={listTop}>
        {mine.length === 0 ? (
          <div className="simple-empty">
            <p>目前沒有登記的班次</p>
            {onGoOpen ? <button className="btn btn-primary btn-block" type="button" onClick={onGoOpen}>去看{tabName("open")}</button> : null}
          </div>
        ) : (
          <>
            {filtering ? <p className="simple-mode">{rangeText} 的班次（{shown.length} 個）<button className="btn btn-outline" type="button" onClick={clearDates}>清除日期</button></p> : null}
            {first ? card(first, true) : null}
            {rest.map(item => card(item))}
            {filtering && shown.length === 0 ? <p className="simple-hint">這段日期沒有登記的班次</p> : null}
            {mine.length > 2 ? queryBox(false) : null}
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

  const visible = items.filter(item => item.status !== "cancelled" || item.myStatus !== null).filter(inRange).filter(inTask).sort(byStart);
  const gaps = items.filter(inGapList).filter(inRange).sort(byStart);
  const shownCount = mode === "gaps" ? gaps.length : visible.length;
  const taskTitle = taskOptions.find(option => option.taskId === taskId)?.title ?? visible[0]?.taskTitle ?? "";
  const nowShowing = mode === "task"
    ? (taskId ? `目前看：${taskTitle}（${shownCount} 個）` : "目前看：依任務（全部任務）")
    : `目前看：${MODE_LABEL[mode]}${filtering ? `・${rangeText}（${shownCount} 個）` : ""}`;
  let body: ReactNode;
  if (mode === "gaps") {
    body = gaps.length > 0 ? gaps.map(item => card(item)) : (
      <div className="simple-empty">
        <p>{filtering ? "這段日期沒有還有名額的班次" : "目前的班次都已額滿"}</p>
        {!filtering ? <button className="btn btn-outline" type="button" onClick={() => chooseMode("date")}>看全部班次（可加入候補）</button> : null}
      </div>
    );
  } else if (mode === "date" || taskId) {
    body = visible.length > 0 ? visible.map(item => card(item)) : <p className="simple-hint">{taskId ? "這個任務目前沒有班次" : filtering ? "這段日期沒有班次" : "目前沒有開放的班次"}</p>;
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
    <div className="stack simple" ref={listTop}>
      {mode !== "gaps" || filtering ? (
        <p className="simple-mode">
          <span>{nowShowing}</span>
          <button className="btn btn-outline" type="button" onClick={() => { clearDates(); chooseMode("gaps"); }}>回到有名額</button>
        </p>
      ) : null}
      {body}
      {queryBox(true)}
      {dialog}
    </div>
  );
}
