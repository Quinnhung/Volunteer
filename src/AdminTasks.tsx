import { useCallback, useEffect, useState } from "react";
import AdminShiftCard from "./AdminShiftCard";
import type { AdminShift, Ctl } from "./AdminShiftCard";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import ShiftForm from "./ShiftForm";
import type { ShiftPayload } from "./ShiftForm";
import { addDays, errorOf, formatDate, formatTime, getJson, postJson, taipeiParts, todayTaipei } from "./scheduleFormat";

type TaskStatus = "draft" | "published" | "closed";
type Task = {
  id: string; title: string; description: string; location: string; status: TaskStatus; createdAt: string | null;
  upcomingShifts: number; nextShiftAt: string | null; registeredTotal: number; capacityTotal: number; waitlistTotal: number;
};
type OpenForm = { taskId: string; kind: "add" | "copy" } | null;

const TASK_STATUS: Record<TaskStatus, string> = { draft: "草稿", published: "已發布", closed: "已關閉" };
const TASK_TONE: Record<TaskStatus, "gray" | "green" | "red"> = { draft: "gray", published: "green", closed: "red" };
const TASK_ORDER: Record<TaskStatus, number> = { published: 0, draft: 1, closed: 2 };

export default function AdminTasks({ csrfToken }: { csrfToken: string }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [showClosed, setShowClosed] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [shiftsByTask, setShiftsByTask] = useState<Record<string, AdminShift[]>>({});
  const [openForm, setOpenForm] = useState<OpenForm>(null);
  const [copyForm, setCopyForm] = useState({ title: "", date: "", firstDate: "" });
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTask, setNewTask] = useState({ title: "", description: "", location: "" });
  const [detailId, setDetailId] = useState("");
  const [editingTask, setEditingTask] = useState(false);
  const [taskEdit, setTaskEdit] = useState({ title: "", description: "", location: "" });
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
    // load on demand; fb only sets a message
  }, []);

  const loadShifts = useCallback(async (taskId: string): Promise<AdminShift[]> => {
    const result = await getJson<{ items: AdminShift[] }>(`/api/admin/tasks/${taskId}/shifts`);
    setShiftsByTask(old => ({ ...old, [taskId]: result.items }));
    return result.items;
  }, []);

  useEffect(() => { void loadTasks(); }, [loadTasks]);

  /**
   * Runs an action. Errors appear below the button identified by `at`; the success message appears there too,
   * or at another place when the action moves the screen (e.g. after copying a task).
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
  const ctl: Ctl = { csrfToken, busy, fb, run };

  const afterShiftChange = (taskId: string) => async () => {
    await Promise.all([loadShifts(taskId), loadTasks()]);
  };

  async function toggleExpand(task: Task) {
    fb.clear();
    if (expanded[task.id]) { setExpanded(old => ({ ...old, [task.id]: false })); return; }
    setExpanded(old => ({ ...old, [task.id]: true }));
    try { await loadShifts(task.id); } catch (caught) { fb.error("task-" + task.id, errorOf(caught)); }
  }

  function setTaskStatus(task: Task, status: TaskStatus) {
    if (status === "closed" && !window.confirm(`關閉「${task.title}」後志工就看不到這個任務，也不能再登記。確定？`)) return;
    if (status === "published" && task.upcomingShifts === 0 && !window.confirm("這個任務沒有即將到來的班次，仍要發布嗎？")) return;
    void run("task-" + task.id, async () => {
      await postJson(`/api/admin/tasks/${task.id}`, csrfToken, { status });
      await loadTasks();
      return status === "published" ? "已發布，志工現在看得到這個任務" : `任務已改為：${TASK_STATUS[status]}`;
    });
  }

  function lastShiftDate(taskId: string): string {
    const list = shiftsByTask[taskId] ?? [];
    return list.length ? taipeiParts(list[list.length - 1].startAt).date : todayTaipei();
  }

  async function openAdd(task: Task) {
    fb.clear();
    if (openForm?.taskId === task.id && openForm.kind === "add") { setOpenForm(null); return; }
    try { if (!shiftsByTask[task.id]) await loadShifts(task.id); } catch { /* default date falls back to today */ }
    setOpenForm({ taskId: task.id, kind: "add" });
  }

  async function openCopy(task: Task) {
    fb.clear();
    if (openForm?.taskId === task.id && openForm.kind === "copy") { setOpenForm(null); return; }
    let list = shiftsByTask[task.id];
    try { list = await loadShifts(task.id); } catch (caught) { fb.error("task-" + task.id, errorOf(caught)); return; }
    const active = (list ?? []).filter(shift => shift.status !== "cancelled");
    const firstDate = active.length ? taipeiParts(active[0].startAt).date : "";
    const suggested = firstDate && addDays(firstDate, 7) > todayTaipei() ? addDays(firstDate, 7) : addDays(todayTaipei(), 7);
    setCopyForm({ title: task.title, date: firstDate ? suggested : "", firstDate });
    setOpenForm({ taskId: task.id, kind: "copy" });
  }

  function addShift(task: Task, payload: ShiftPayload) {
    void run("add-" + task.id, async () => {
      await postJson(`/api/admin/tasks/${task.id}/shifts`, csrfToken, payload);
      setOpenForm(null);
      setExpanded(old => ({ ...old, [task.id]: true }));
      await Promise.all([loadShifts(task.id), loadTasks()]);
      return { at: "task-" + task.id, text: "已新增班次" };
    });
  }

  function copyTask(task: Task) {
    void run("copy-" + task.id, async () => {
      const result = await postJson(`/api/admin/tasks/${task.id}/copy`, csrfToken, { title: copyForm.title, startDate: copyForm.date || undefined });
      const newId = String(result.id);
      setOpenForm(null);
      await Promise.all([loadTasks(), loadShifts(newId)]);
      setExpanded(old => ({ ...old, [newId]: true }));
      return { at: "task-" + newId, text: `已從「${task.title}」複製，共 ${Number(result.shifts)} 個班次。目前是草稿，確認後按「發布」。` };
    });
  }

  function summaryText(task: Task): string {
    const parts: string[] = [];
    if (task.location) parts.push(task.location);
    if (task.nextShiftAt) parts.push(`最近班次 ${formatDate(task.nextShiftAt)} ${formatTime(task.nextShiftAt)}`);
    parts.push(task.upcomingShifts ? `之後共 ${task.upcomingShifts} 個班次` : "沒有即將到來的班次");
    if (task.upcomingShifts) parts.push(`已登記 ${task.registeredTotal}／${task.capacityTotal}`);
    if (task.waitlistTotal) parts.push(`候補 ${task.waitlistTotal}`);
    return parts.join("・");
  }

  /** The add-shift and copy forms, opened from either the list card or the detail header. */
  function inlineForms(task: Task) {
    if (openForm?.taskId !== task.id) return null;
    if (openForm.kind === "add") {
      return (
        <ShiftForm key={"add-" + task.id} initial={null} defaultDate={lastShiftDate(task.id)} submitLabel="新增班次" busy={busy}
          onSubmit={payload => addShift(task, payload)} onCancel={() => setOpenForm(null)}
          feedback={<Feedback state={fb.feedback} at={"add-" + task.id} />} />
      );
    }
    return (
      <div className="form-card">
        <h4>複製任務</h4>
        <p className="hint">複製任務資料和所有未取消的班次（時間、時間長度、名額、地點、說明、登記時間），整批搬到新日期；登記名單不會複製。複製後是草稿，可以修改後再發布。</p>
        <div className="form-grid">
          <label className="field">新任務名稱
            <input className="input" maxLength={60} value={copyForm.title} onChange={event => setCopyForm({ ...copyForm, title: event.target.value })} />
          </label>
          {copyForm.firstDate ? (
            <label className="field">第一個班次的新日期（原本 {copyForm.firstDate}）
              <input className="input" type="date" min={todayTaipei()} value={copyForm.date} onChange={event => setCopyForm({ ...copyForm, date: event.target.value })} />
            </label>
          ) : <p className="hint">這個任務沒有班次，只會複製任務資料。</p>}
        </div>
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={busy || !copyForm.title.trim() || (!!copyForm.firstDate && !copyForm.date)} onClick={() => copyTask(task)}>{busy ? "複製中…" : "複製"}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setOpenForm(null)}>取消</button>
        </div>
        <Feedback state={fb.feedback} at={"copy-" + task.id} />
      </div>
    );
  }

  /** Quick action buttons shared by the list card and the detail header. */
  function quickActions(task: Task) {
    return (
      <>
        {task.status !== "published" ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => setTaskStatus(task, "published")}>{task.status === "closed" ? "重新發布" : "發布"}</button> : null}
        {task.status === "published" ? <button className="btn" type="button" disabled={busy} onClick={() => setTaskStatus(task, "draft")}>改回草稿</button> : null}
        {task.status !== "closed" ? <button className="btn" type="button" disabled={busy} onClick={() => void openAdd(task)}>＋ 新增班次</button> : null}
        <button className="btn" type="button" disabled={busy} onClick={() => void openCopy(task)}>複製任務</button>
        {task.status !== "closed" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => setTaskStatus(task, "closed")}>關閉任務</button> : null}
      </>
    );
  }

  // ------------------------------------------------------------ task detail (editing task data and shifts)
  const detail = tasks.find(item => item.id === detailId) ?? null;
  if (detail) {
    const shifts = shiftsByTask[detail.id] ?? [];
    const activeCount = shifts.filter(shift => shift.status !== "cancelled").length;
    return (
      <div className="stack">
        <button className="link-button" type="button" onClick={() => { fb.clear(); setOpenForm(null); setEditingTask(false); setDetailId(""); }}>← 返回任務列表</button>
        <article className="card">
          <div className="card-head">
            <strong className="card-title-lg">{detail.title}</strong>
            <StatusChip tone={TASK_TONE[detail.status]}>{TASK_STATUS[detail.status]}</StatusChip>
          </div>
          <dl className="facts">
            {detail.location ? <><dt>地點</dt><dd>{detail.location}</dd></> : null}
            {detail.description ? <><dt>說明</dt><dd className="pre-line">{detail.description}</dd></> : null}
          </dl>
          <div className="actions">
            {quickActions(detail)}
            <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setOpenForm(null); setTaskEdit({ title: detail.title, description: detail.description, location: detail.location }); setEditingTask(!editingTask); }}>編輯任務資料</button>
          </div>
          <Feedback state={fb.feedback} at={"task-" + detail.id} />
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
                  await postJson(`/api/admin/tasks/${detail.id}`, csrfToken, taskEdit);
                  await loadTasks();
                  setEditingTask(false);
                  return { at: "task-" + detail.id, text: "已儲存任務資料" };
                })}>儲存</button>
                <button className="btn" type="button" disabled={busy} onClick={() => setEditingTask(false)}>取消</button>
              </div>
              <Feedback state={fb.feedback} at="task-edit" />
            </div>
          ) : null}
          {inlineForms(detail)}
        </article>
        <h3 className="section-title">全部班次（{activeCount}）</h3>
        <p className="hint">包含已結束的班次；已取消的班次以灰色標示。</p>
        {shifts.length === 0 ? <p className="empty">這個任務還沒有班次</p> : shifts.map(shift => (
          <AdminShiftCard key={shift.id} shift={shift} mode="full" ctl={ctl} defaultDate={lastShiftDate(detail.id)} afterChange={afterShiftChange(detail.id)} />
        ))}
      </div>
    );
  }

  // ------------------------------------------------------------ task list with quick actions and inline shifts
  const closedCount = tasks.filter(task => task.status === "closed").length;
  const shown = tasks
    .filter(task => showClosed || task.status !== "closed")
    .sort((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status] || (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0));
  const nowMs = Date.now();

  return (
    <div className="stack">
      <div className="toolbar">
        <p className="section-intro">先建立任務，再新增班次；按「發布」後志工才看得到。改班次時間或任務說明請按「細部管理」。</p>
        <div className="actions">
          {closedCount > 0 ? (
            <label className="check"><input type="checkbox" checked={showClosed} onChange={event => setShowClosed(event.target.checked)} /><span>顯示已關閉（{closedCount}）</span></label>
          ) : null}
          {!creatingTask ? <button className="btn btn-primary" type="button" onClick={() => { fb.clear(); setCreatingTask(true); }}>＋ 新增任務</button> : null}
        </div>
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
              const id = String(result.id);
              await loadTasks();
              setNewTask({ title: "", description: "", location: "" });
              setCreatingTask(false);
              setShiftsByTask(old => ({ ...old, [id]: [] }));
              setOpenForm({ taskId: id, kind: "add" });
              return { at: "task-" + id, text: "已建立任務（草稿）。請在下方新增班次，確認後按「發布」。" };
            })}>建立任務</button>
            <button className="btn" type="button" disabled={busy} onClick={() => setCreatingTask(false)}>取消</button>
          </div>
          <Feedback state={fb.feedback} at="task-new" />
        </div>
      ) : null}

      <Feedback state={fb.feedback} at="list" />
      {tasksLoading ? <p className="hint">載入中…</p> : shown.length === 0 ? <p className="empty">還沒有任務</p> : shown.map(task => {
        const isOpen = !!expanded[task.id];
        const all = shiftsByTask[task.id];
        const upcoming = (all ?? []).filter(shift => shift.status !== "cancelled" && Date.parse(shift.startAt) + (shift.durationMaxHours ?? shift.durationHours) * 3600_000 >= nowMs);
        const hidden = (all?.length ?? 0) - upcoming.length;
        return (
          <article className="card task-card" key={task.id}>
            <div className="card-head">
              <strong className="card-title-lg">{task.title}</strong>
              <StatusChip tone={TASK_TONE[task.status]}>{TASK_STATUS[task.status]}</StatusChip>
            </div>
            <p className="task-summary">{summaryText(task)}</p>
            <div className="actions">
              {quickActions(task)}
              <span className="actions-spacer" />
              <button className="btn" type="button" disabled={busy} onClick={() => void toggleExpand(task)}>{isOpen ? "收起班次 ▲" : `展開班次（${task.upcomingShifts}）▼`}</button>
              <button className="btn" type="button" disabled={busy} onClick={() => { fb.clear(); setOpenForm(null); setEditingTask(false); setDetailId(task.id); void loadShifts(task.id).catch(() => undefined); }}>細部管理 →</button>
            </div>
            <Feedback state={fb.feedback} at={"task-" + task.id} />
            {inlineForms(task)}
            {isOpen ? (
              <div className="task-shifts">
                {!all ? <p className="hint">載入班次中…</p> : upcoming.length === 0 ? <p className="hint">沒有即將到來的班次</p> : upcoming.map(shift => (
                  <AdminShiftCard key={shift.id} shift={shift} mode="compact" ctl={ctl} defaultDate={lastShiftDate(task.id)} afterChange={afterShiftChange(task.id)} />
                ))}
                {hidden > 0 ? <p className="hint">另有 {hidden} 個已結束或已取消的班次，請到「細部管理」查看。</p> : null}
              </div>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
