import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import ShiftForm from "./ShiftForm";
import type { ShiftLike, ShiftPayload } from "./ShiftForm";
import { addDays, errorOf, formatDateTime, getJson, postJson, shiftTimeText, taipeiParts, todayTaipei } from "./scheduleFormat";

type TaskStatus = "draft" | "published" | "closed";
type Task = { id: string; title: string; description: string; location: string; status: TaskStatus; upcomingShifts: number; createdAt: string | null };
type Shift = ShiftLike & { id: string; registeredCount: number; waitlistCount: number; status: "open" | "closed" | "cancelled" };
type Registration = { volunteerId: string; realName: string; status: "active" | "waitlisted" | "cancelled"; source: string };
type Volunteer = { id: string; realName: string; displayName: string };

const TASK_STATUS: Record<TaskStatus, string> = { draft: "草稿", published: "已發布", closed: "已關閉" };
const TASK_TONE: Record<TaskStatus, "gray" | "green" | "red"> = { draft: "gray", published: "green", closed: "red" };
const TASK_ORDER: Record<TaskStatus, number> = { published: 0, draft: 1, closed: 2 };
const REG_STATUS: Record<string, string> = { active: "已登記", waitlisted: "候補", cancelled: "已取消" };

export default function AdminTasks({ csrfToken }: { csrfToken: string }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [selectedId, setSelectedId] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTask, setNewTask] = useState({ title: "", description: "", location: "" });
  const [editingTask, setEditingTask] = useState(false);
  const [taskEdit, setTaskEdit] = useState({ title: "", description: "", location: "" });
  const [copying, setCopying] = useState(false);
  const [copyForm, setCopyForm] = useState({ title: "", date: "" });
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [addingShift, setAddingShift] = useState(false);
  const [editingShiftId, setEditingShiftId] = useState("");
  const [rosterId, setRosterId] = useState("");
  const [roster, setRoster] = useState<Registration[]>([]);
  const [volunteers, setVolunteers] = useState<Volunteer[]>([]);
  const [assignId, setAssignId] = useState("");
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const loadTasks = useCallback(async () => {
    try {
      const result = await getJson<{ items: Task[] }>("/api/admin/tasks");
      setTasks(result.items);
    } catch (caught) {
      fb.error("list", errorOf(caught));
    } finally {
      setTasksLoading(false);
    }
  }, []);

  const loadShifts = useCallback(async (taskId: string) => {
    if (!taskId) { setShifts([]); return; }
    const result = await getJson<{ items: Shift[] }>(`/api/admin/tasks/${taskId}/shifts`);
    setShifts(result.items);
  }, []);

  const loadRoster = useCallback(async (shiftId: string) => {
    if (!shiftId) { setRoster([]); return; }
    const [regs, vols] = await Promise.all([
      getJson<{ items: Registration[] }>(`/api/admin/shifts/${shiftId}/registrations`),
      getJson<{ items: Volunteer[] }>("/api/admin/volunteers"),
    ]);
    setRoster(regs.items);
    setVolunteers(vols.items);
  }, []);

  useEffect(() => { void loadTasks(); }, [loadTasks]);
  useEffect(() => {
    setAddingShift(false); setEditingShiftId(""); setRosterId(""); setEditingTask(false); setCopying(false);
    loadShifts(selectedId).catch(caught => fb.error("task-head", errorOf(caught)));
  }, [selectedId, loadShifts]);
  useEffect(() => {
    setAssignId("");
    loadRoster(rosterId).catch(caught => fb.error("roster-" + rosterId, errorOf(caught)));
  }, [rosterId, loadRoster]);

  /**
   * Runs an action. Errors appear below the button identified by `at`; the success message appears there too,
   * or at another place when the action moves the screen (e.g. after creating or copying a task).
   */
  async function run(at: string, work: () => Promise<string | { at: string; text: string }>) {
    setBusy(true);
    fb.clear();
    try {
      const done = await work();
      if (typeof done === "string") fb.ok(at, done);
      else fb.ok(done.at, done.text);
    } catch (caught) {
      fb.error(at, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    await loadTasks();
    if (selectedId) await loadShifts(selectedId);
    if (rosterId) await loadRoster(rosterId);
  }

  const task = tasks.find(item => item.id === selectedId) ?? null;

  // ------------------------------------------------------------ task list
  if (!task) {
    const sorted = [...tasks].sort((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status] || (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0));
    return (
      <div className="stack">
        <div className="toolbar">
          <p className="section-intro">先建立任務，再新增班次；按「發布」後志工才看得到。</p>
          {!creatingTask ? <button className="btn btn-primary" type="button" onClick={() => { setCreatingTask(true); fb.clear(); }}>＋ 新增任務</button> : null}
        </div>
        {creatingTask ? (
          <div className="form-card">
            <h3>新增任務</h3>
            <label className="field">任務名稱
              <input className="input" maxLength={60} value={newTask.title} onChange={event => setNewTask({ ...newTask, title: event.target.value })} />
            </label>
            <label className="field">任務說明（選填）
              <textarea className="input" maxLength={1000} rows={3} value={newTask.description} onChange={event => setNewTask({ ...newTask, description: event.target.value })} />
            </label>
            <label className="field">地點（選填）
              <input className="input" maxLength={100} value={newTask.location} onChange={event => setNewTask({ ...newTask, location: event.target.value })} />
            </label>
            <div className="actions">
              <button className="btn btn-primary" type="button" disabled={busy || !newTask.title.trim()} onClick={() => void run("task-new", async () => {
                const result = await postJson("/api/admin/tasks", csrfToken, { ...newTask, status: "draft" });
                await loadTasks();
                setNewTask({ title: "", description: "", location: "" });
                setCreatingTask(false);
                setSelectedId(String(result.id));
                return { at: "task-head", text: "已建立任務（草稿）。接著新增班次，確認後按「發布」。" };
              })}>建立任務</button>
              <button className="btn" type="button" disabled={busy} onClick={() => setCreatingTask(false)}>取消</button>
            </div>
            <Feedback state={fb.feedback} at="task-new" />
          </div>
        ) : null}
        <Feedback state={fb.feedback} at="list" />
        {tasksLoading ? <p className="hint">載入中…</p> : sorted.length === 0 ? <p className="empty">還沒有任務</p> : <div className="cards">{sorted.map(item => (
          <article className="card task-card" key={item.id}>
            <div className="card-head">
              <strong>{item.title}</strong>
              <StatusChip tone={TASK_TONE[item.status]}>{TASK_STATUS[item.status]}</StatusChip>
            </div>
            <p className="hint">{item.location ? item.location + "・" : ""}即將到來的班次 {item.upcomingShifts} 個</p>
            <div className="actions">
              <button className="btn" type="button" onClick={() => { fb.clear(); setSelectedId(item.id); }}>管理班次</button>
            </div>
          </article>
        ))}</div>}
      </div>
    );
  }

  // ------------------------------------------------------------ task detail
  const lastShift = shifts[shifts.length - 1];
  const defaultShiftDate = lastShift ? taipeiParts(lastShift.startAt).date : todayTaipei();
  const activeShifts = shifts.filter(shift => shift.status !== "cancelled");
  const firstDate = activeShifts.length ? taipeiParts(activeShifts[0].startAt).date : "";
  const rosterIds = new Set(roster.filter(reg => reg.status !== "cancelled").map(reg => reg.volunteerId));

  function setTaskStatus(status: TaskStatus) {
    if (!task) return;
    if (status === "closed" && !window.confirm("關閉後志工就看不到這個任務，也不能再登記。確定？")) return;
    if (status === "published" && activeShifts.length === 0 && !window.confirm("這個任務還沒有班次，仍要發布嗎？")) return;
    void run("task-head", async () => {
      await postJson(`/api/admin/tasks/${task.id}`, csrfToken, { status });
      await loadTasks();
      return status === "published" ? "已發布，志工現在看得到這個任務" : `任務已改為：${TASK_STATUS[status]}`;
    });
  }

  function saveShift(at: string, shift: Shift | null, payload: ShiftPayload) {
    if (!task) return;
    void run(at, async () => {
      if (shift) await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, payload);
      else await postJson(`/api/admin/tasks/${task.id}/shifts`, csrfToken, payload);
      await refresh();
      if (shift) { setEditingShiftId(""); return { at: "shift-" + shift.id, text: "已儲存變更" }; }
      setAddingShift(false);
      return { at: "shift-add", text: "已新增班次" };
    });
  }

  function changeShiftStatus(shift: Shift, status: Shift["status"]) {
    if (status === "cancelled" && !window.confirm("取消班次後志工不能再登記，已登記的人會在班表看到「班次已取消」。確定？")) return;
    void run("shift-" + shift.id, async () => {
      await postJson(`/api/admin/shifts/${shift.id}`, csrfToken, { status });
      await refresh();
      return status === "closed" ? "已停止登記" : status === "open" ? "已重新開放登記" : "班次已取消";
    });
  }

  function rosterAction(shiftId: string, reg: Registration, action: "promote" | "cancel") {
    const verb = action === "promote" ? "遞補為正式登記" : "取消登記";
    if (!window.confirm(`確定要將「${reg.realName}」${verb}？`)) return;
    void run(`reg-${shiftId}-${reg.volunteerId}`, async () => {
      await postJson(`/api/admin/shifts/${shiftId}/registrations/${encodeURIComponent(reg.volunteerId)}/${action}`, csrfToken);
      await refresh();
      return `已${verb}`;
    });
  }

  function assign(shiftId: string) {
    const volunteer = volunteers.find(item => item.id === assignId);
    if (!volunteer) { fb.error("assign-" + shiftId, "請先選擇志工"); return; }
    void run("assign-" + shiftId, async () => {
      await postJson(`/api/admin/shifts/${shiftId}/assign`, csrfToken, { volunteerId: volunteer.id });
      await refresh();
      setAssignId("");
      return `已代為登記：${volunteer.realName}`;
    });
  }

  return (
    <div className="stack">
      <button className="link-button" type="button" onClick={() => { fb.clear(); setSelectedId(""); }}>← 返回任務列表</button>

      <article className="card">
        <div className="card-head">
          <strong className="card-title-lg">{task.title}</strong>
          <StatusChip tone={TASK_TONE[task.status]}>{TASK_STATUS[task.status]}</StatusChip>
        </div>
        <dl className="facts">
          {task.location ? <><dt>地點</dt><dd>{task.location}</dd></> : null}
          {task.description ? <><dt>說明</dt><dd className="pre-line">{task.description}</dd></> : null}
        </dl>
        <div className="actions">
          {task.status !== "published" ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => setTaskStatus("published")}>發布</button> : null}
          {task.status === "published" ? <button className="btn" type="button" disabled={busy} onClick={() => setTaskStatus("draft")}>改回草稿</button> : null}
          <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setCopying(false); setTaskEdit({ title: task.title, description: task.description, location: task.location }); setEditingTask(!editingTask); }}>編輯任務資料</button>
          <button className="btn" type="button" disabled={busy} onClick={() => {
            fb.clear(); setEditingTask(false);
            const suggested = firstDate && addDays(firstDate, 7) > todayTaipei() ? addDays(firstDate, 7) : addDays(todayTaipei(), 7);
            setCopyForm({ title: task.title, date: suggested }); setCopying(!copying);
          }}>複製任務</button>
          {task.status !== "closed" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => setTaskStatus("closed")}>關閉任務</button> : null}
        </div>
        <Feedback state={fb.feedback} at="task-head" />

        {editingTask ? (
          <div className="form-card">
            <h4>編輯任務資料</h4>
            <label className="field">任務名稱
              <input className="input" maxLength={60} value={taskEdit.title} onChange={event => setTaskEdit({ ...taskEdit, title: event.target.value })} />
            </label>
            <label className="field">任務說明（選填）
              <textarea className="input" maxLength={1000} rows={3} value={taskEdit.description} onChange={event => setTaskEdit({ ...taskEdit, description: event.target.value })} />
            </label>
            <label className="field">地點（選填）
              <input className="input" maxLength={100} value={taskEdit.location} onChange={event => setTaskEdit({ ...taskEdit, location: event.target.value })} />
            </label>
            <div className="actions">
              <button className="btn btn-primary" type="button" disabled={busy || !taskEdit.title.trim()} onClick={() => void run("task-edit", async () => {
                await postJson(`/api/admin/tasks/${task.id}`, csrfToken, taskEdit);
                await loadTasks();
                setEditingTask(false);
                return { at: "task-head", text: "已儲存任務資料" };
              })}>儲存</button>
              <button className="btn" type="button" disabled={busy} onClick={() => setEditingTask(false)}>取消</button>
            </div>
            <Feedback state={fb.feedback} at="task-edit" />
          </div>
        ) : null}

        {copying ? (
          <div className="form-card">
            <h4>複製任務</h4>
            <p className="hint">會複製任務資料和所有未取消的班次（時間、時間長度、名額、地點、說明、登記時間），整批搬到新日期；登記名單不會複製。複製後是草稿，可以修改後再發布。</p>
            <label className="field">新任務名稱
              <input className="input" maxLength={60} value={copyForm.title} onChange={event => setCopyForm({ ...copyForm, title: event.target.value })} />
            </label>
            {activeShifts.length > 0 ? (
              <label className="field">第一個班次的新日期（原本是 {firstDate}，其他班次依相同間隔排列）
                <input className="input" type="date" min={todayTaipei()} value={copyForm.date} onChange={event => setCopyForm({ ...copyForm, date: event.target.value })} />
              </label>
            ) : <p className="hint">這個任務沒有班次，只會複製任務資料。</p>}
            <div className="actions">
              <button className="btn btn-primary" type="button" disabled={busy || !copyForm.title.trim() || (activeShifts.length > 0 && !copyForm.date)} onClick={() => void run("task-copy", async () => {
                const result = await postJson(`/api/admin/tasks/${task.id}/copy`, csrfToken, { title: copyForm.title, startDate: copyForm.date || undefined });
                await loadTasks();
                setCopying(false);
                setSelectedId(String(result.id));
                return { at: "task-head", text: `已複製成新任務（草稿），共 ${Number(result.shifts)} 個班次。請確認內容後按「發布」。` };
              })}>{busy ? "複製中…" : "複製"}</button>
              <button className="btn" type="button" disabled={busy} onClick={() => setCopying(false)}>取消</button>
            </div>
            <Feedback state={fb.feedback} at="task-copy" />
          </div>
        ) : null}
      </article>

      <div className="toolbar">
        <h3 className="section-title">班次（{activeShifts.length}）</h3>
        {!addingShift ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => { fb.clear(); setAddingShift(true); }}>＋ 新增班次</button> : null}
      </div>
      <Feedback state={fb.feedback} at="shift-add" />
      {addingShift ? (
        <ShiftForm initial={null} defaultDate={defaultShiftDate} submitLabel="新增班次" busy={busy}
          onSubmit={payload => saveShift("shift-new", null, payload)} onCancel={() => setAddingShift(false)}
          feedback={<Feedback state={fb.feedback} at="shift-new" />} />
      ) : null}

      {shifts.length === 0 ? <p className="empty">這個任務還沒有班次</p> : shifts.map(shift => (
        <article className={"card shift-card" + (shift.status === "cancelled" ? " card-muted" : "")} key={shift.id}>
          <div className="card-head">
            <strong>{shiftTimeText(shift)}</strong>
            {shift.status === "open" ? <StatusChip tone="green">開放登記</StatusChip> : shift.status === "closed" ? <StatusChip tone="gray">停止登記</StatusChip> : <StatusChip tone="red">已取消</StatusChip>}
          </div>
          <dl className="facts">
            <dt>名額</dt><dd>已登記 {shift.registeredCount}／{shift.capacity}{shift.waitlistCount > 0 ? `；候補 ${shift.waitlistCount} 人` : ""}</dd>
            <dt>登記</dt><dd>{shift.signupOpensAt ? formatDateTime(shift.signupOpensAt) + " 開始" : "立即開始"}，{shift.signupClosesAt ? formatDateTime(shift.signupClosesAt) + " 截止" : "不設截止"}</dd>
            {shift.location ? <><dt>地點</dt><dd>{shift.location}</dd></> : null}
            {shift.note ? <><dt>說明</dt><dd>{shift.note}</dd></> : null}
          </dl>
          <div className="actions">
            <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setRosterId(rosterId === shift.id ? "" : shift.id); }}>{rosterId === shift.id ? "收起名單" : `名單與代排（${shift.registeredCount + shift.waitlistCount}）`}</button>
            {shift.status !== "cancelled" ? <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setEditingShiftId(editingShiftId === shift.id ? "" : shift.id); }}>編輯</button> : null}
            {shift.status === "open" ? <button className="btn" type="button" disabled={busy} onClick={() => changeShiftStatus(shift, "closed")}>停止登記</button> : null}
            {shift.status === "closed" ? <button className="btn" type="button" disabled={busy} onClick={() => changeShiftStatus(shift, "open")}>重新開放</button> : null}
            {shift.status !== "cancelled" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => changeShiftStatus(shift, "cancelled")}>取消班次</button> : null}
          </div>
          <Feedback state={fb.feedback} at={"shift-" + shift.id} />

          {editingShiftId === shift.id ? (
            <ShiftForm initial={shift} defaultDate={defaultShiftDate} submitLabel="儲存變更" busy={busy}
              onSubmit={payload => saveShift("shift-edit-" + shift.id, shift, payload)} onCancel={() => setEditingShiftId("")}
              feedback={<Feedback state={fb.feedback} at={"shift-edit-" + shift.id} />} />
          ) : null}

          {rosterId === shift.id ? (
            <div className="roster">
              <h4>登記名單</h4>
              <Feedback state={fb.feedback} at={"roster-" + shift.id} />
              {roster.length === 0 ? <p className="hint">目前沒有人登記</p> : roster.map(reg => (
                <div className="roster-row" key={reg.volunteerId}>
                  <div className="roster-main">
                    <span className="roster-name">{reg.realName || "（未填姓名）"}</span>
                    <StatusChip tone={reg.status === "active" ? "green" : reg.status === "waitlisted" ? "amber" : "gray"}>{REG_STATUS[reg.status]}</StatusChip>
                    {reg.source === "admin" ? <span className="tag">管理員代排</span> : null}
                  </div>
                  {reg.status !== "cancelled" ? (
                    <div className="actions">
                      {reg.status === "waitlisted" ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => rosterAction(shift.id, reg, "promote")}>遞補</button> : null}
                      <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => rosterAction(shift.id, reg, "cancel")}>取消登記</button>
                    </div>
                  ) : null}
                  <Feedback state={fb.feedback} at={`reg-${shift.id}-${reg.volunteerId}`} />
                </div>
              ))}
              {shift.status !== "cancelled" ? (
                <div className="assign">
                  <label className="field">代為登記（從已核准志工中選）
                    <select className="input" value={assignId} onChange={event => setAssignId(event.target.value)}>
                      <option value="">請選擇志工</option>
                      {volunteers.filter(item => !rosterIds.has(item.id)).map(item => <option key={item.id} value={item.id}>{item.realName}（{item.displayName}）</option>)}
                    </select>
                  </label>
                  <div className="actions">
                    <button className="btn btn-primary" type="button" disabled={busy || !assignId} onClick={() => assign(shift.id)}>代排</button>
                  </div>
                  <Feedback state={fb.feedback} at={"assign-" + shift.id} />
                </div>
              ) : null}
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}
