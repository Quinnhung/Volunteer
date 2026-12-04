import { useState } from "react";
import { Feedback, StatusChip } from "./Feedback";
import type { useFeedback } from "./Feedback";
import ShiftForm from "./ShiftForm";
import type { ShiftLike, ShiftPayload } from "./ShiftForm";
import { errorOf, formatDateTime, getJson, postJson, shiftTimeText } from "./scheduleFormat";

export type AdminShift = ShiftLike & { id: string; registeredCount: number; waitlistCount: number; status: "open" | "closed" | "cancelled" };
type Registration = { volunteerId: string; realName: string; status: "active" | "waitlisted" | "cancelled"; source: string };
type Volunteer = { id: string; realName: string; displayName: string };

/** Shared controls passed down from the task screen: one busy flag and one message slot for the whole screen. */
export type Ctl = {
  csrfToken: string;
  busy: boolean;
  fb: ReturnType<typeof useFeedback>;
  run: (at: string, work: () => Promise<string | { at: string; text: string }>) => Promise<void>;
};

const REG_STATUS: Record<string, string> = { active: "已登記", waitlisted: "候補", cancelled: "已取消" };

/**
 * One shift for admins. "compact" (task list) shows the roster, assigning and stop / reopen signup;
 * "full" (task detail) also allows editing and cancelling the shift.
 */
export default function AdminShiftCard({ shift, mode, ctl, defaultDate, afterChange }: {
  shift: AdminShift;
  mode: "compact" | "full";
  ctl: Ctl;
  defaultDate: string;
  afterChange: () => Promise<void>;
}) {
  const { csrfToken, busy, fb, run } = ctl;
  const [rosterOpen, setRosterOpen] = useState(false);
  const [roster, setRoster] = useState<Registration[]>([]);
  const [volunteers, setVolunteers] = useState<Volunteer[]>([]);
  const [assignId, setAssignId] = useState("");
  const [editing, setEditing] = useState(false);

  async function loadRoster() {
    const [regs, vols] = await Promise.all([
      getJson<{ items: Registration[] }>(`/api/admin/shifts/${shift.id}/registrations`),
      getJson<{ items: Volunteer[] }>("/api/admin/volunteers"),
    ]);
    setRoster(regs.items);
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

  function changeStatus(status: AdminShift["status"]) {
    if (status === "cancelled" && !window.confirm("取消班次後志工不能再登記，已登記的人會在班表看到「班次已取消」。確定？")) return;
    void run("shift-" + shift.id, async () => {
      await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, { status });
      await refresh();
      return status === "closed" ? "已停止登記" : status === "open" ? "已重新開放登記" : "班次已取消";
    });
  }

  function save(payload: ShiftPayload) {
    void run("shift-edit-" + shift.id, async () => {
      await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, payload);
      await refresh();
      setEditing(false);
      return { at: "shift-" + shift.id, text: "已儲存變更" };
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

  function assign() {
    const volunteer = volunteers.find(item => item.id === assignId);
    if (!volunteer) { fb.error("assign-" + shift.id, "請先選擇志工"); return; }
    void run("assign-" + shift.id, async () => {
      await postJson(`/api/admin/shifts/${shift.id}/assign`, csrfToken, { volunteerId: volunteer.id });
      await refresh();
      setAssignId("");
      return `已代為登記：${volunteer.realName}`;
    });
  }

  const rosterIds = new Set(roster.filter(reg => reg.status !== "cancelled").map(reg => reg.volunteerId));
  const full = mode === "full";

  return (
    <article className={"card shift-card" + (full ? "" : " shift-compact") + (shift.status === "cancelled" ? " card-muted" : "")}>
      <div className="card-head">
        <strong>{shiftTimeText(shift)}</strong>
        {shift.status === "open" ? <StatusChip tone="green">開放登記</StatusChip> : shift.status === "closed" ? <StatusChip tone="gray">停止登記</StatusChip> : <StatusChip tone="red">已取消</StatusChip>}
      </div>
      <dl className="facts">
        <dt>名額</dt><dd>已登記 {shift.registeredCount}／{shift.capacity}{shift.waitlistCount > 0 ? `；候補 ${shift.waitlistCount} 人` : ""}</dd>
        <dt>登記</dt><dd>{shift.signupOpensAt ? formatDateTime(shift.signupOpensAt) + " 開始" : "立即開始"}，{shift.signupClosesAt ? formatDateTime(shift.signupClosesAt) + " 截止" : "不設截止"}</dd>
        {full && shift.location ? <><dt>地點</dt><dd>{shift.location}</dd></> : null}
        {full && shift.note ? <><dt>說明</dt><dd>{shift.note}</dd></> : null}
      </dl>
      <div className="actions">
        <button className="btn" type="button" disabled={busy} onClick={() => void toggleRoster()}>{rosterOpen ? "收起名單" : `名單與代排（${shift.registeredCount + shift.waitlistCount}）`}</button>
        {full && shift.status !== "cancelled" ? <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setEditing(!editing); }}>編輯</button> : null}
        {shift.status === "open" ? <button className="btn" type="button" disabled={busy} onClick={() => changeStatus("closed")}>停止登記</button> : null}
        {shift.status === "closed" ? <button className="btn" type="button" disabled={busy} onClick={() => changeStatus("open")}>重新開放</button> : null}
        {full && shift.status !== "cancelled" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => changeStatus("cancelled")}>取消班次</button> : null}
      </div>
      <Feedback state={fb.feedback} at={"shift-" + shift.id} />

      {full && editing ? (
        <ShiftForm initial={shift} defaultDate={defaultDate} submitLabel="儲存變更" busy={busy} onSubmit={save} onCancel={() => setEditing(false)}
          feedback={<Feedback state={fb.feedback} at={"shift-edit-" + shift.id} />} />
      ) : null}

      {rosterOpen ? (
        <div className="roster">
          <h4>登記名單</h4>
          <Feedback state={fb.feedback} at={"roster-" + shift.id} />
          {roster.length === 0 ? <p className="hint">目前沒有人登記</p> : roster.map(reg => (
            <div className="roster-row" key={reg.volunteerId}>
              <div className="roster-main">
                <span className="roster-name">{reg.realName || "（未填姓名）"}</span>
                <StatusChip tone={reg.status === "active" ? "green" : reg.status === "waitlisted" ? "amber" : "gray"}>{REG_STATUS[reg.status]}</StatusChip>
                {reg.source === "admin" ? <span className="tag">管理員代排</span> : null}
                {reg.status !== "cancelled" ? (
                  <span className="roster-actions">
                    {reg.status === "waitlisted" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => rosterAction(reg, "promote")}>遞補</button> : null}
                    <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => rosterAction(reg, "cancel")}>取消登記</button>
                  </span>
                ) : null}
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
    </article>
  );
}
