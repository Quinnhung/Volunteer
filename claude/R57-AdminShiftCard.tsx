import { useState } from "react";
import type { ReactNode } from "react";
import BatchShiftForm from "./BatchShiftForm";
import type { BatchPayload } from "./BatchShiftForm";
import { Feedback, StatusChip } from "./Feedback";
import type { useFeedback } from "./Feedback";
import ShiftForm from "./ShiftForm";
import type { ShiftLike, ShiftPayload } from "./ShiftForm";
import { errorOf, formatDateTime, formatTime, getJson, postJson, shiftTimeText, startChoices } from "./scheduleFormat";
import { unconfirmed as countUnconfirmed } from "./attendanceUpdate";
import BigNotice, { ConfirmDialog, type Notice } from "./BigNotice";

// R57 (2026-12-19, D-098): changing the date／time or place of a shift people signed up for (or wait for) asks first,
// and afterwards reminds the admin to tell them. The volunteers also see the change once on their cards and in LINE.
export type ShiftChange = { time: boolean; place: boolean };
const sameTime = (a: string | null | undefined, b: string | null | undefined) => (a ? Date.parse(a) : null) === (b ? Date.parse(b) : null);
/** what an edit changes for the people signed up (start, length or end, and place) */
export function shiftChange(shift: AdminShift, payload: ShiftPayload): ShiftChange {
  const time = !sameTime(shift.startAt, payload.startAt)
    || (payload.durationHours !== undefined && payload.durationHours !== shift.durationHours)
    || (payload.durationMaxHours !== undefined && (payload.durationMaxHours ?? null) !== (shift.durationMaxHours ?? null))
    || (payload.endAt !== undefined && !sameTime(shift.endAt, payload.endAt));
  return { time, place: payload.location.trim() !== (shift.location ?? "").trim() };
}
/** 「日期／時間」, 「地點」 or 「日期／時間與地點」 */
export function changeWords(change: ShiftChange): string {
  return change.time && change.place ? "日期／時間與地點" : change.time ? "日期／時間" : "地點";
}
/** 「本班次已有 3 位志工登記（另有 1 位候補），確認調整日期／時間嗎？」 */
export function changeQuestion(shift: Pick<AdminShift, "registeredCount" | "waitlistCount">, change: ShiftChange): string {
  const people = shift.registeredCount > 0
    ? `已有 ${shift.registeredCount} 位志工登記${shift.waitlistCount > 0 ? `（另有 ${shift.waitlistCount} 位候補）` : ""}`
    : `已有 ${shift.waitlistCount} 位志工候補`;
  return `本班次${people}，確認調整${changeWords(change)}嗎？`;
}
export const CHANGE_REMINDER = "請記得提醒已登記的志工";

export type AdminShift = ShiftLike & {
  id: string; registeredCount: number; waitlistCount: number; status: "open" | "closed" | "cancelled";
  /** R30: active sign-ups without attendance on a started shift */
  pendingAttendance?: number;
  /** R31: people signed up beyond the places (computed by the server; 0 when not over) */
  overCount?: number;
  endAt?: string | null; kind?: "fixed" | "flexible";
  /** R41 (D-082): the task's type; an event (活動) records attendance without hours, a course (增能課程) training hours */
  taskKind?: string;
};
type Registration = {
  volunteerId: string; realName: string; status: "active" | "waitlisted" | "cancelled"; source: string;
  attendance: "present" | "absent" | null; serviceHours: number | null;
  startAt?: string | null; defaultHours?: number; // R20: own start time (flexible slots) and default hours per person
  overCapacity?: boolean; // R31: added beyond the places by the super admin
};
type RosterShift = { started: boolean; defaultHours: number; flexible?: boolean; startAt?: string; latestStartAt?: string | null };
type Volunteer = { id: string; realName: string; displayName: string };

/** Shared controls passed down from the task screen: one busy flag and one message slot for the whole screen. */
export type Ctl = {
  csrfToken: string;
  busy: boolean;
  fb: ReturnType<typeof useFeedback>;
  run: (at: string, work: () => Promise<string | { at: string; text: string }>) => Promise<void>;
  /** R31: the super admin may assign beyond the places after confirming */
  superAdmin?: boolean;
};

const REG_STATUS: Record<string, string> = { active: "已登記", waitlisted: "候補", cancelled: "已取消" };
// R20: whole hours 1～8 (an older value such as 1.5 is still shown when it is the current one)
const HOUR_CHOICES = Array.from({ length: 8 }, (_, i) => i + 1);
const hourChoices = (current: number | null) => current !== null && !HOUR_CHOICES.includes(current) ? [...HOUR_CHOICES, current].sort((a, b) => a - b) : HOUR_CHOICES;

/** One shift for admins: roster (attendance, waitlist, assigning), stop / reopen, edit, cancel and delete. */
export default function AdminShiftCard({ taskId, shift, ctl, defaultDate, afterChange, afterAttendance, flexible, heading, tags, rosterOnly }: {
  taskId: string;
  shift: AdminShift;
  ctl: Ctl;
  defaultDate: string;
  afterChange: () => Promise<void>;
  /** R43 (D-084): after marking attendance, the shift's unconfirmed people before and after (the task screen changes its
   * kept numbers in place instead of reading the whole task list; without it afterChange runs as before) */
  afterAttendance?: (shiftId: string, before: number, after: number) => Promise<void>;
  /** R20: this shift is a slot of a flexible task */
  flexible?: { minHours: number; maxHours: number };
  /** R30 (待處理 block): task name above the time, extra labels, and only the roster button (edit and copy stay in the task) */
  heading?: ReactNode;
  tags?: ReactNode;
  rosterOnly?: boolean;
}) {
  const { csrfToken, busy, fb, run } = ctl;
  const isEvent = shift.taskKind === "event";
  const isTraining = shift.taskKind === "training";
  const [rosterOpen, setRosterOpen] = useState(false);
  const [roster, setRoster] = useState<Registration[]>([]);
  const [rosterShift, setRosterShift] = useState<RosterShift>({ started: false, defaultHours: shift.durationHours });
  const [volunteers, setVolunteers] = useState<Volunteer[]>([]);
  const [assignId, setAssignId] = useState("");
  const [editing, setEditing] = useState(false);
  const [copying, setCopying] = useState(false);
  const [asking, setAsking] = useState<{ payload: ShiftPayload; change: ShiftChange } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function loadRegistrations() {
    const regs = await getJson<{ items: Registration[]; shift: RosterShift }>(`/api/admin/shifts/${shift.id}/registrations`);
    setRoster(regs.items);
    setRosterShift(regs.shift);
    return regs;
  }
  async function loadRoster() {
    const [, vols] = await Promise.all([loadRegistrations(), getJson<{ items: Volunteer[] }>("/api/admin/volunteers")]);
    setVolunteers(vols.items);
  }

  async function toggleRoster() {
    fb.clear();
    if (rosterOpen) { setRosterOpen(false); return; }
    setRosterOpen(true);
    try { await loadRoster(); } catch (caught) { fb.error("roster-" + shift.id, errorOf(caught)); }
  }

  async function refresh() {
    await afterChange();
    if (rosterOpen) await loadRoster();
  }
  // R43 (D-084): after attendance only this roster is read again (not the volunteer list, which it does not change),
  // and the task screen updates its numbers from it (attendanceUpdate.ts)
  async function attendanceDone(before: number) {
    if (!afterAttendance) { await refresh(); return; }
    const regs = await loadRegistrations();
    await afterAttendance(shift.id, before, countUnconfirmed(regs.items, regs.shift.started));
  }

  function changeStatus(status: AdminShift["status"]) {
    if (status === "cancelled" && !window.confirm("取消班次後志工不能再登記，已登記的人會在班表看到「班次已取消」。確定？")) return;
    void run("shift-" + shift.id, async () => {
      await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, { status });
      await refresh();
      return status === "closed" ? "已停止登記" : status === "open" ? "已重新開放登記" : "班次已取消";
    });
  }

  function save(payload: ShiftPayload) {
    const change = shiftChange(shift, payload);
    if ((change.time || change.place) && shift.registeredCount + shift.waitlistCount > 0) { setAsking({ payload, change }); return; }
    send(payload, null);
  }
  function send(payload: ShiftPayload, change: ShiftChange | null) {
    setAsking(null);
    void run("shift-edit-" + shift.id, async () => {
      const result = await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, payload);
      await refresh();
      setEditing(false);
      if (change) {
        const notified = typeof result.notified === "number" ? result.notified : 0;
        setNotice({ tone: "ok", title: `已調整${changeWords(change)}。${CHANGE_REMINDER}。`,
          note: `名單在本班次的「名單與出席」。${notified > 0 ? `這 ${notified} 位志工下次打開「我的班表」（網站或 LINE）時，也會看到一次「本班次${changeWords(change)}已更新」。` : ""}` });
        return { at: "shift-" + shift.id, text: `已儲存變更。${CHANGE_REMINDER}。` };
      }
      return { at: "shift-" + shift.id, text: "已儲存變更" };
    });
  }

  function remove(at: string) {
    if (!window.confirm("確定要刪除這個班次？刪除後無法復原。只有沒有人登記或候補時才能刪除。")) return;
    void run(at, async () => {
      await postJson(`/api/admin/shifts/${shift.id}/delete`, csrfToken);
      await afterChange();
      return "已刪除";
    });
  }

  function rosterAction(reg: Registration, action: "promote" | "cancel") {
    const verb = action === "promote" ? "遞補為正式登記" : "取消登記";
    if (!window.confirm(`確定要將「${reg.realName}」${verb}？`)) return;
    void run(`reg-${shift.id}-${reg.volunteerId}`, async () => {
      await postJson(`/api/admin/shifts/${shift.id}/registrations/${encodeURIComponent(reg.volunteerId)}/${action}`, csrfToken);
      await refresh();
      return `已${verb}`;
    });
  }

  function mark(reg: Registration, attendance: "present" | "absent" | null, hours?: number) {
    const before = countUnconfirmed(roster, rosterShift.started);
    void run(`reg-${shift.id}-${reg.volunteerId}`, async () => {
      await postJson(`/api/admin/shifts/${shift.id}/registrations/${encodeURIComponent(reg.volunteerId)}/attendance`, csrfToken,
        attendance === "present" ? { attendance, hours: hours ?? null } : { attendance });
      // R30: the 待處理 block, the task list and the number on the menu change with it
      await attendanceDone(before);
      return attendance === "present" ? "已標記出席" : attendance === "absent" ? "已標記未出席" : "已改回未確認";
    });
  }

  function markAllPresent() {
    const pending = roster.filter(reg => reg.status === "active" && reg.attendance === null);
    if (pending.length === 0) { fb.error("roster-" + shift.id, "沒有未確認的人"); return; }
    const hoursNote = isEvent ? "活動不記時數" : flexible ? "每人套用自己的預設時數" : `時數 ${rosterShift.defaultHours} 小時`;
    if (!window.confirm(`將 ${pending.length} 位未確認的人全部標記出席（${hoursNote}）？`)) return;
    const before = countUnconfirmed(roster, rosterShift.started);
    void run("roster-" + shift.id, async () => {
      // R25: one request per person; if one fails, stop, reload the list either way and say how far it got
      let done = 0;
      try {
        for (const reg of pending) {
          await postJson(`/api/admin/shifts/${shift.id}/registrations/${encodeURIComponent(reg.volunteerId)}/attendance`, csrfToken, { attendance: "present" });
          done += 1;
        }
      } catch (caught) {
        const who = pending[done]?.realName || "（未填姓名）";
        throw new Error(`已標記 ${done} 位出席；${who} 沒有標記成功（${errorOf(caught)}）。名單已重新整理，請再按一次「未確認者全部標出席」。`);
      } finally {
        try { await attendanceDone(before); } catch { /* the message above still says what happened */ }
      }
      return `已將 ${pending.length} 位標記出席`;
    });
  }

  // R20: change a volunteer's own start time in a flexible slot (admins: no 24-hour limit)
  function changeStart(reg: Registration, startAt: string) {
    void run(`reg-${shift.id}-${reg.volunteerId}`, async () => {
      await postJson(`/api/admin/shifts/${shift.id}/registrations/${encodeURIComponent(reg.volunteerId)}/start`, csrfToken, { startAt });
      await loadRoster();
      return `已改為 ${formatTime(startAt)} 開始`;
    });
  }
  const startOptions = flexible && rosterShift.startAt && rosterShift.latestStartAt ? startChoices(rosterShift.startAt, rosterShift.latestStartAt) : [];

  // R18: copy this shift to other dates (same time, length, places and notes)
  function copyTo(payload: BatchPayload) {
    void run("shift-copy-" + shift.id, async () => {
      const result = await postJson(`/api/admin/tasks/${taskId}/shifts/batch`, csrfToken, payload);
      setCopying(false);
      await afterChange();
      return { at: "shift-" + shift.id, text: `已複製成 ${Number(result.created)} 個班次` };
    });
  }

  function assign() {
    const volunteer = volunteers.find(item => item.id === assignId);
    if (!volunteer) { fb.error("assign-" + shift.id, "請先選擇志工"); return; }
    const url = `/api/admin/shifts/${shift.id}/assign`;
    void run("assign-" + shift.id, async () => {
      try {
        await postJson(url, csrfToken, { volunteerId: volunteer.id });
      } catch (caught) {
        const code = caught instanceof Error ? caught.message : "";
        if (code !== "SHIFT_FULL" && code !== "TASK_FULL") throw caught;
        // R31: other admins keep the old rule; the super admin is asked before going over the places
        if (!ctl.superAdmin) throw new Error(code === "TASK_FULL" ? "ASSIGN_TASK_FULL" : "ASSIGN_FULL");
        const what = code === "TASK_FULL" ? "這個任務的合計名額已滿" : flexible ? "此時段已額滿" : "此班次已額滿";
        if (!window.confirm(`${what}，仍要超額代排「${volunteer.realName}」？\n\n超額人數會標示在班次上；超額期間不能從候補遞補，要等有人取消或增加名額。這次操作會寫入操作紀錄。`)) return "沒有代排";
        const result = await postJson(url, csrfToken, { volunteerId: volunteer.id, allowOverCapacity: true });
        await refresh();
        setAssignId("");
        return `已超額代排：${volunteer.realName}（超額 ${Number(result.over) || 1} 人）`;
      }
      await refresh();
      setAssignId("");
      return `已代為登記：${volunteer.realName}`;
    });
  }

  const rosterIds = new Set(roster.filter(reg => reg.status !== "cancelled").map(reg => reg.volunteerId));
  const started = rosterOpen ? rosterShift.started : Date.parse(shift.startAt) <= Date.now();
  const presentCount = roster.filter(reg => reg.status === "active" && reg.attendance === "present").length;
  const unconfirmed = roster.filter(reg => reg.status === "active" && reg.attendance === null).length;

  return (
    <article id={rosterOnly ? undefined : "shift-" + shift.id} className={"card shift-card shift-compact" + (shift.status === "cancelled" ? " card-muted" : "") + ((shift.pendingAttendance ?? 0) > 0 ? " shift-pending" : "")}>
      {heading ? <div className="shift-heading">{heading}</div> : null}
      <div className="card-head">
        <strong>{shiftTimeText(shift)}</strong>
        <span className="chips">
          {tags}
          {(shift.overCount ?? 0) > 0 ? <StatusChip tone="red">超 {shift.overCount}</StatusChip> : null}
          {(shift.pendingAttendance ?? 0) > 0 ? <StatusChip tone="amber">待確認出席 {shift.pendingAttendance} 人</StatusChip> : null}
          {shift.status === "open" ? <StatusChip tone="green">開放登記</StatusChip> : shift.status === "closed" ? <StatusChip tone="gray">停止登記</StatusChip> : <StatusChip tone="red">已取消</StatusChip>}
        </span>
      </div>
      <dl className="facts">
        <dt>{flexible ? "人數" : "名額"}</dt>
        <dd>
          {flexible
            ? `已登記 ${shift.registeredCount} 人${shift.capacity === null ? "（時段不限人數，受任務合計名額限制）" : `／時段上限 ${shift.capacity}`}`
            : `已登記 ${shift.registeredCount}／${shift.capacity}`}
          {shift.waitlistCount > 0 ? `；候補 ${shift.waitlistCount} 人` : ""}
        </dd>
        {rosterOnly ? null : <><dt>登記</dt><dd>{shift.signupOpensAt ? formatDateTime(shift.signupOpensAt) + " 開始" : "立即開始"}，{shift.signupClosesAt ? formatDateTime(shift.signupClosesAt) + " 截止" : "不設截止"}</dd></>}
        {shift.location ? <><dt>地點</dt><dd>{shift.location}</dd></> : null}
        {shift.note && !rosterOnly ? <><dt>說明</dt><dd>{shift.note}</dd></> : null}
      </dl>
      <div className="actions">
        <button className="btn" type="button" disabled={busy} onClick={() => void toggleRoster()}>
          {rosterOpen ? "收起名單" : started ? `名單與出席（${shift.registeredCount + shift.waitlistCount}）` : `名單與代排（${shift.registeredCount + shift.waitlistCount}）`}
        </button>
        {rosterOnly ? null : (
          <>
            {shift.status !== "cancelled" ? <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setCopying(false); setEditing(!editing); }}>{editing ? "收起編輯" : "編輯"}</button> : null}
            <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setEditing(false); setCopying(!copying); }}>{copying ? "收起複製" : "複製"}</button>
            {shift.status === "open" ? <button className="btn" type="button" disabled={busy} onClick={() => changeStatus("closed")}>停止登記</button> : null}
            {shift.status === "closed" ? <button className="btn" type="button" disabled={busy} onClick={() => changeStatus("open")}>重新開放</button> : null}
            {shift.status !== "cancelled" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => changeStatus("cancelled")}>取消班次</button> : null}
            {shift.status === "cancelled" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => remove("shift-" + shift.id)}>刪除班次</button> : null}
          </>
        )}
      </div>
      <Feedback state={fb.feedback} at={"shift-" + shift.id} />

      {copying ? (
        <BatchShiftForm initial={shift} defaultDate={defaultDate} title={flexible ? "複製這個時段到其他日期" : "複製這個班次到其他日期"} busy={busy} onSubmit={copyTo} onCancel={() => setCopying(false)} flexible={flexible}
          feedback={<Feedback state={fb.feedback} at={"shift-copy-" + shift.id} />} />
      ) : null}

      {editing ? (
        <>
          <ShiftForm initial={shift} defaultDate={defaultDate} submitLabel="儲存變更" busy={busy} onSubmit={save} onCancel={() => setEditing(false)} flexible={flexible}
            feedback={<Feedback state={fb.feedback} at={"shift-edit-" + shift.id} />} />
          <div className="danger-zone">
            <span className="hint">測試用或建錯的班次可以刪除（必須沒有人登記或候補）。</span>
            <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => remove("shift-del-" + shift.id)}>刪除這個班次</button>
          </div>
          <Feedback state={fb.feedback} at={"shift-del-" + shift.id} />
        </>
      ) : null}

      {rosterOpen ? (
        <div className="roster">
          <div className="toolbar">
            <h4>{started ? `登記名單與出席（出席 ${presentCount}，未確認 ${unconfirmed}）` : "登記名單"}</h4>
            {started && unconfirmed > 0 ? <button className="btn btn-small" type="button" disabled={busy} onClick={markAllPresent}>未確認者全部標出席</button> : null}
          </div>
          {started ? <p className="hint">{isEvent ? "活動要點名：出席只記次數，不記時數。"
            : isTraining ? `出席記為訓練時數（不算服務時數），預設 ${rosterShift.defaultHours} 小時，可逐人調整（1～8 小時）。`
            : `出席才會計入服務時數，預設 ${flexible ? "依各人開始時間，最多" : ""} ${rosterShift.defaultHours} 小時，可逐人調整（1～8 小時）。`}</p> : null}
          {flexible && startOptions.length > 0 ? <p className="hint">志工自選開始時間；管理員可以直接在名單上修改（不受 24 小時限制）。</p> : null}
          <Feedback state={fb.feedback} at={"roster-" + shift.id} />
          {roster.length === 0 ? <p className="hint">目前沒有人登記</p> : roster.map(reg => (
            <div className="roster-row" key={reg.volunteerId}>
              <div className="roster-main">
                <span className="roster-name">{reg.realName || "（未填姓名）"}</span>
                <StatusChip tone={reg.status === "active" ? "green" : reg.status === "waitlisted" ? "amber" : "gray"}>{REG_STATUS[reg.status]}</StatusChip>
                {reg.overCapacity ? <span className="tag tag-over">超額代排</span> : reg.source === "admin" ? <span className="tag">管理員代排</span> : null}
                {flexible && reg.status !== "cancelled" && reg.startAt ? (
                  startOptions.length > 0 ? (
                    <select className="input input-short" aria-label={`${reg.realName} 的開始時間`} disabled={busy} value={reg.startAt}
                      onChange={event => changeStart(reg, event.target.value)}>
                      {(startOptions.includes(reg.startAt) ? startOptions : [reg.startAt, ...startOptions]).map(option => <option key={option} value={option}>{formatTime(option)} 開始</option>)}
                    </select>
                  ) : <span className="tag">{formatTime(reg.startAt)} 開始</span>
                ) : null}
                {started && reg.status === "active" ? (
                  reg.attendance === "present" ? <StatusChip tone="blue">{isEvent ? "出席活動" : `出席 ${reg.serviceHours} 小時`}</StatusChip>
                    : reg.attendance === "absent" ? <StatusChip tone="red">未出席</StatusChip> : <StatusChip tone="gray">未確認</StatusChip>
                ) : null}
                <span className="roster-actions">
                  {started && reg.status === "active" ? (
                    <>
                      {reg.attendance !== "present" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => mark(reg, "present")}>出席</button> : isEvent ? null : (
                        <select className="input input-short" aria-label={`${reg.realName} 的${isTraining ? "訓練" : "服務"}時數`} disabled={busy} value={reg.serviceHours ?? reg.defaultHours ?? rosterShift.defaultHours}
                          onChange={event => mark(reg, "present", Number(event.target.value))}>
                          {hourChoices(reg.serviceHours).map(h => <option key={h} value={h}>{h} 小時</option>)}
                        </select>
                      )}
                      {reg.attendance !== "absent" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => mark(reg, "absent")}>未出席</button> : null}
                      {reg.attendance !== null ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => mark(reg, null)}>改回未確認</button> : null}
                    </>
                  ) : null}
                  {reg.status === "waitlisted" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => rosterAction(reg, "promote")}>遞補</button> : null}
                  {reg.status !== "cancelled" ? <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => rosterAction(reg, "cancel")}>取消登記</button> : null}
                </span>
              </div>
              <Feedback state={fb.feedback} at={`reg-${shift.id}-${reg.volunteerId}`} />
            </div>
          ))}
          {shift.status !== "cancelled" ? (
            <div className="assign">
              <div className="inline-fields">
                <select className="input assign-select" aria-label="代為登記的志工" value={assignId} onChange={event => setAssignId(event.target.value)}>
                  <option value="">選擇志工代為登記</option>
                  {volunteers.filter(item => !rosterIds.has(item.id)).map(item => <option key={item.id} value={item.id}>{item.realName}（{item.displayName}）</option>)}
                </select>
                <button className="btn btn-primary" type="button" disabled={busy || !assignId} onClick={assign}>代排</button>
              </div>
              <Feedback state={fb.feedback} at={"assign-" + shift.id} />
            </div>
          ) : null}
        </div>
      ) : null}
      {asking ? <ConfirmDialog title={changeQuestion(shift, asking.change)} note="按「確認」後才會儲存。"
        onConfirm={() => send(asking.payload, asking.change)} onCancel={() => setAsking(null)} /> : null}
      {notice ? <BigNotice notice={notice} onClose={() => setNotice(null)} /> : null}
    </article>
  );
}
