import { useCallback, useEffect, useState } from "react";
import { errorText, formatDate, formatDateTime, formatTime, getJson, isoToLocalInput, localInputToIso, postJson } from "./scheduleFormat";

type Task = { id: string; title: string; description: string; location: string; status: "draft" | "published" | "closed"; upcomingShifts: number };
type Shift = {
  id: string; location: string; note: string; startAt: string; endAt: string; capacity: number; registeredCount: number;
  waitlistCount: number; status: "open" | "closed" | "cancelled"; signupOpensAt: string | null; signupClosesAt: string | null;
};
type Registration = { volunteerId: string; realName: string; status: "active" | "waitlisted" | "cancelled"; source: string; registeredAt: string | null; waitlistedAt: string | null };
type Volunteer = { id: string; realName: string; displayName: string };

const TASK_STATUS: Record<string, string> = { draft: "草稿（志工看不到）", published: "已發布", closed: "已關閉" };
const SHIFT_STATUS: Record<string, string> = { open: "開放報名", closed: "停止報名", cancelled: "已取消" };
const REG_STATUS: Record<string, string> = { active: "已報名", waitlisted: "候補", cancelled: "已取消" };

const emptyShift = { start: "", end: "", capacity: "5", location: "", note: "", opens: "", closes: "" };

export default function AdminTasks({ csrfToken }: { csrfToken: string }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selected, setSelected] = useState("");
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [openRoster, setOpenRoster] = useState("");
  const [roster, setRoster] = useState<Registration[]>([]);
  const [volunteers, setVolunteers] = useState<Volunteer[]>([]);
  const [assignId, setAssignId] = useState("");
  const [taskForm, setTaskForm] = useState({ title: "", description: "", location: "" });
  const [shiftForm, setShiftForm] = useState(emptyShift);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const loadTasks = useCallback(async () => {
    try {
      const result = await getJson<{ items: Task[] }>("/api/admin/tasks");
      setTasks(result.items);
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "TASK_LIST_FAILED"));
    }
  }, []);

  const loadShifts = useCallback(async (taskId: string) => {
    if (!taskId) { setShifts([]); return; }
    try {
      const result = await getJson<{ items: Shift[] }>(`/api/admin/tasks/${taskId}/shifts`);
      setShifts(result.items);
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "SHIFT_LIST_FAILED"));
    }
  }, []);

  const loadRoster = useCallback(async (shiftId: string) => {
    if (!shiftId) { setRoster([]); return; }
    try {
      const [regs, vols] = await Promise.all([
        getJson<{ items: Registration[] }>(`/api/admin/shifts/${shiftId}/registrations`),
        getJson<{ items: Volunteer[] }>("/api/admin/volunteers"),
      ]);
      setRoster(regs.items);
      setVolunteers(vols.items);
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "ROSTER_FAILED"));
    }
  }, []);

  useEffect(() => { void loadTasks(); }, [loadTasks]);
  useEffect(() => { void loadShifts(selected); setOpenRoster(""); }, [selected, loadShifts]);
  useEffect(() => { void loadRoster(openRoster); setAssignId(""); }, [openRoster, loadRoster]);

  async function run(work: () => Promise<string>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setNotice(await work());
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED"));
    } finally {
      setBusy(false);
      await loadTasks();
      if (selected) await loadShifts(selected);
      if (openRoster) await loadRoster(openRoster);
    }
  }

  const task = tasks.find(item => item.id === selected) ?? null;

  function createTask() {
    void run(async () => {
      const result = await postJson("/api/admin/tasks", csrfToken, { ...taskForm, status: "draft" });
      setTaskForm({ title: "", description: "", location: "" });
      setSelected(String(result.id));
      return "已建立任務（草稿）。新增班次後再按「發布」，志工才看得到。";
    });
  }

  function setTaskStatus(status: Task["status"]) {
    if (!task) return;
    if (status === "closed" && !window.confirm("關閉後志工就看不到這個任務，也不能再報名。確定？")) return;
    void run(async () => {
      await postJson(`/api/admin/tasks/${task.id}`, csrfToken, { status });
      return `任務已改為：${TASK_STATUS[status]}`;
    });
  }

  function createShift() {
    if (!task) return;
    void run(async () => {
      await postJson(`/api/admin/tasks/${task.id}/shifts`, csrfToken, {
        startAt: localInputToIso(shiftForm.start),
        endAt: localInputToIso(shiftForm.end),
        capacity: Number(shiftForm.capacity),
        location: shiftForm.location,
        note: shiftForm.note,
        signupOpensAt: localInputToIso(shiftForm.opens),
        signupClosesAt: localInputToIso(shiftForm.closes),
      });
      setShiftForm({ ...emptyShift, location: shiftForm.location });
      return "已新增班次";
    });
  }

  function updateShift(shift: Shift, change: Record<string, unknown>, message: string) {
    void run(async () => {
      await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, change);
      return message;
    });
  }

  function editCapacity(shift: Shift) {
    const value = window.prompt(`新的名額（目前已報名 ${shift.registeredCount} 人）`, String(shift.capacity));
    if (value === null) return;
    updateShift(shift, { capacity: Number(value) }, "名額已更新");
  }

  function editSignupWindow(shift: Shift) {
    const opens = window.prompt("開放報名時間（格式 2026-12-20T20:00，留空表示發布後就開放）", isoToLocalInput(shift.signupOpensAt));
    if (opens === null) return;
    const closes = window.prompt("報名截止時間（格式 2026-12-19T23:59，留空表示到班次開始前）", isoToLocalInput(shift.signupClosesAt));
    if (closes === null) return;
    updateShift(shift, { signupOpensAt: localInputToIso(opens.trim()), signupClosesAt: localInputToIso(closes.trim()) }, "報名時間已更新");
  }

  function rosterAction(shiftId: string, reg: Registration, action: "promote" | "cancel") {
    const verb = action === "promote" ? "遞補為正式報名" : "取消報名";
    if (!window.confirm(`確定要將「${reg.realName}」${verb}？`)) return;
    void run(async () => {
      await postJson(`/api/admin/shifts/${shiftId}/registrations/${encodeURIComponent(reg.volunteerId)}/${action}`, csrfToken);
      return `已${verb}：${reg.realName}`;
    });
  }

  function assign(shiftId: string) {
    const volunteer = volunteers.find(item => item.id === assignId);
    if (!volunteer) return;
    void run(async () => {
      await postJson(`/api/admin/shifts/${shiftId}/assign`, csrfToken, { volunteerId: volunteer.id });
      return `已代為安排：${volunteer.realName}`;
    });
  }

  const rosterIds = new Set(roster.filter(reg => reg.status !== "cancelled").map(reg => reg.volunteerId));

  return (
    <section className="drive-panel application-review-panel" aria-label="任務與班次管理">
      <h3>任務與班次管理</h3>
      {notice ? <p className="drive-detail" role="status">{notice}</p> : null}
      {error ? <p className="logout-error" role="alert">{error}</p> : null}

      <label className="drive-detail application-field">選擇任務
        <select className="application-input" value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">＋ 新增任務</option>
          {tasks.map(item => <option key={item.id} value={item.id}>{item.title}（{TASK_STATUS[item.status] ?? item.status}）</option>)}
        </select>
      </label>

      {!task ? (
        <div className="application-review-item">
          <p className="application-person"><strong>新增任務</strong></p>
          <label className="drive-detail application-field">任務名稱
            <input className="application-input" maxLength={60} value={taskForm.title} onChange={event => setTaskForm({ ...taskForm, title: event.target.value })} />
          </label>
          <label className="drive-detail application-field">說明（選填）
            <textarea className="application-input" maxLength={1000} rows={3} value={taskForm.description} onChange={event => setTaskForm({ ...taskForm, description: event.target.value })} />
          </label>
          <label className="drive-detail application-field">地點（選填）
            <input className="application-input" maxLength={100} value={taskForm.location} onChange={event => setTaskForm({ ...taskForm, location: event.target.value })} />
          </label>
          <div className="application-review-actions">
            <button className="drive-button" type="button" disabled={busy || !taskForm.title.trim()} onClick={createTask}>建立任務</button>
          </div>
        </div>
      ) : (
        <>
          <div className="application-review-item">
            <p className="application-person"><strong>{task.title}</strong><span>{TASK_STATUS[task.status]}</span></p>
            {task.location ? <p className="drive-detail">地點：{task.location}</p> : null}
            {task.description ? <p className="drive-detail">{task.description}</p> : null}
            <div className="application-review-actions">
              {task.status !== "published" ? <button className="drive-button" type="button" disabled={busy} onClick={() => setTaskStatus("published")}>發布</button> : null}
              {task.status === "published" ? <button className="drive-button" type="button" disabled={busy} onClick={() => setTaskStatus("draft")}>改回草稿</button> : null}
              {task.status !== "closed" ? <button className="drive-button application-reject-button" type="button" disabled={busy} onClick={() => setTaskStatus("closed")}>關閉任務</button> : null}
            </div>
          </div>

          {shifts.length === 0 ? <p className="drive-detail">這個任務還沒有班次</p> : shifts.map(shift => (
            <div className="application-review-item" key={shift.id}>
              <p className="application-person">
                <strong>{formatDate(shift.startAt)} {formatTime(shift.startAt)}–{formatTime(shift.endAt)}</strong>
                <span>{SHIFT_STATUS[shift.status]}</span>
              </p>
              {shift.location ? <p className="drive-detail">地點：{shift.location}</p> : null}
              {shift.note ? <p className="drive-detail">說明：{shift.note}</p> : null}
              <p className="drive-detail">名額：{shift.registeredCount}／{shift.capacity}{shift.waitlistCount > 0 ? `，候補 ${shift.waitlistCount} 人` : ""}</p>
              <p className="drive-detail">報名時間：{shift.signupOpensAt ? formatDateTime(shift.signupOpensAt) : "發布後"} ～ {shift.signupClosesAt ? formatDateTime(shift.signupClosesAt) : "班次開始前"}</p>
              <div className="application-review-actions">
                <button className="drive-button" type="button" disabled={busy} onClick={() => setOpenRoster(openRoster === shift.id ? "" : shift.id)}>{openRoster === shift.id ? "收起名單" : "名單與代排"}</button>
                <button className="drive-button" type="button" disabled={busy} onClick={() => editCapacity(shift)}>改名額</button>
                <button className="drive-button" type="button" disabled={busy} onClick={() => editSignupWindow(shift)}>改報名時間</button>
                {shift.status === "open" ? <button className="drive-button" type="button" disabled={busy} onClick={() => updateShift(shift, { status: "closed" }, "已停止報名")}>停止報名</button> : null}
                {shift.status === "closed" ? <button className="drive-button" type="button" disabled={busy} onClick={() => updateShift(shift, { status: "open" }, "已重新開放")}>重新開放</button> : null}
                {shift.status !== "cancelled" ? (
                  <button className="drive-button application-reject-button" type="button" disabled={busy}
                    onClick={() => { if (window.confirm("取消班次後志工不能再報名，已報名者會在班表看到「已取消」。確定？")) updateShift(shift, { status: "cancelled" }, "班次已取消"); }}>取消班次</button>
                ) : null}
              </div>
              {openRoster === shift.id ? (
                <div>
                  {roster.length === 0 ? <p className="drive-detail">目前沒有人報名</p> : roster.map(reg => (
                    <p className="drive-detail" key={reg.volunteerId}>
                      {reg.realName || "（未填姓名）"}：{REG_STATUS[reg.status]}{reg.source === "admin" ? "（管理員代排）" : ""}
                      {reg.status === "waitlisted" ? <> <button className="drive-button" type="button" disabled={busy} onClick={() => rosterAction(shift.id, reg, "promote")}>遞補</button></> : null}
                      {reg.status !== "cancelled" ? <> <button className="drive-button application-reject-button" type="button" disabled={busy} onClick={() => rosterAction(shift.id, reg, "cancel")}>取消</button></> : null}
                    </p>
                  ))}
                  {shift.status !== "cancelled" ? (
                    <div className="application-review-actions">
                      <select className="application-input" value={assignId} onChange={event => setAssignId(event.target.value)}>
                        <option value="">選擇志工代為報名</option>
                        {volunteers.filter(item => !rosterIds.has(item.id)).map(item => <option key={item.id} value={item.id}>{item.realName}（{item.displayName}）</option>)}
                      </select>
                      <button className="drive-button" type="button" disabled={busy || !assignId} onClick={() => assign(shift.id)}>代排</button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}

          <div className="application-review-item">
            <p className="application-person"><strong>新增班次</strong></p>
            <label className="drive-detail application-field">開始時間
              <input className="application-input" type="datetime-local" value={shiftForm.start} onChange={event => setShiftForm({ ...shiftForm, start: event.target.value, end: shiftForm.end || event.target.value })} />
            </label>
            <label className="drive-detail application-field">結束時間
              <input className="application-input" type="datetime-local" value={shiftForm.end} onChange={event => setShiftForm({ ...shiftForm, end: event.target.value })} />
            </label>
            <label className="drive-detail application-field">名額
              <input className="application-input" type="number" min={1} max={500} value={shiftForm.capacity} onChange={event => setShiftForm({ ...shiftForm, capacity: event.target.value })} />
            </label>
            <label className="drive-detail application-field">地點（選填，未填則用任務地點）
              <input className="application-input" maxLength={100} value={shiftForm.location} onChange={event => setShiftForm({ ...shiftForm, location: event.target.value })} />
            </label>
            <label className="drive-detail application-field">說明（選填，例如集合時間）
              <input className="application-input" maxLength={200} value={shiftForm.note} onChange={event => setShiftForm({ ...shiftForm, note: event.target.value })} />
            </label>
            <label className="drive-detail application-field">開放報名時間（選填，留空＝發布後就開放）
              <input className="application-input" type="datetime-local" value={shiftForm.opens} onChange={event => setShiftForm({ ...shiftForm, opens: event.target.value })} />
            </label>
            <label className="drive-detail application-field">報名截止時間（選填，留空＝到班次開始前）
              <input className="application-input" type="datetime-local" value={shiftForm.closes} onChange={event => setShiftForm({ ...shiftForm, closes: event.target.value })} />
            </label>
            <div className="application-review-actions">
              <button className="drive-button" type="button" disabled={busy || !shiftForm.start || !shiftForm.end} onClick={createShift}>新增班次</button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
