import { useCallback, useEffect, useRef, useState } from "react";
import AdminShiftCard from "./AdminShiftCard";
import type { AdminShift, Ctl } from "./AdminShiftCard";
import BatchShiftForm from "./BatchShiftForm";
import type { BatchPayload } from "./BatchShiftForm";
import { Feedback, Refreshing, StatusChip, useFeedback } from "./Feedback";
import LinePromo from "./LinePromo";
import type { PromoOption } from "./LinePromo";
import { KIND_LABEL, kindOf, type TaskKind } from "./taskKinds";
import ShiftForm from "./ShiftForm";
import type { ShiftPayload } from "./ShiftForm";
import TaskAttention from "./TaskAttention";
import { BackfillTool } from "./BackfillPanel";
import type { Attention } from "./TaskAttention";
import { addDays, errorOf, errorText, formatDate, formatTime, postJson, taipeiParts, todayTaipei } from "./scheduleFormat";
import { fetchData, peekData, updateData, useData } from "./dataCache";
import { withPendingChange, withShiftPending } from "./attendanceUpdate";

const TASKS_URL = "/api/admin/tasks";
/** R36 (D-077): archived tasks are loaded only when a filter shows them */
const CLOSED_URL = "/api/admin/tasks?archived=1";
const ARCHIVED_MAX_AGE_MS = 10 * 60_000;
/** filters that show archived tasks */
export const needsArchived = (filter: StatusFilter) => filter === "closed" || filter === "all";
export type TasksResponse = { items: Task[]; attention?: Attention };

/** R30: when a shift ends (flexible slots: the slot's end; otherwise start + longest length) */
const shiftEndMs = (shift: AdminShift) => shift.endAt ? Date.parse(shift.endAt) : Date.parse(shift.startAt) + (shift.durationMaxHours ?? shift.durationHours) * 3600_000;
/** R30: past shifts with every attendance marked (and cancelled ones) are folded away in a task */
export const isHandledPast = (shift: AdminShift, nowMs: number) =>
  shift.status === "cancelled" || (shiftEndMs(shift) < nowMs && !(shift.pendingAttendance ?? 0));
/** R30: where to scroll when a task is opened — the first shift with attendance to confirm, else today's or the next one */
export function scrollTarget(shifts: AdminShift[], nowMs: number): AdminShift | null {
  const shown = shifts.filter(shift => !isHandledPast(shift, nowMs));
  return shown.find(shift => (shift.pendingAttendance ?? 0) > 0) ?? shown.find(shift => shiftEndMs(shift) >= nowMs) ?? null;
}

type TaskStatus = "draft" | "published" | "closed";
type Task = {
  id: string; title: string; description: string; location: string; status: TaskStatus; createdAt: string | null;
  upcomingShifts: number; nextShiftAt: string | null; registeredTotal: number; capacityTotal: number; waitlistTotal: number;
  // R19
  shiftCount: number; firstShiftAt: string | null; lastShiftEndAt: string | null; ended: boolean; pendingAttendance: number | null;
  // R20: flexible-time tasks
  kind?: TaskKind; totalCapacity?: number | null; minHours?: number | null; maxHours?: number | null; activeTotal?: number | null;
  // R23: the first shifts of the task (complete = all of them), shown at once when the task is expanded
  shiftPreview?: { items: AdminShift[]; complete: boolean } | null;
  // R31: 合計超 N (flexible tasks) and the number of shifts over their places
  totalOver?: number; overShifts?: number;
};
type KindFilter = "all" | TaskKind;
type TaskForm = { title: string; description: string; location: string; kind: TaskKind; totalCapacity: string; minHours: number; maxHours: number };
const EMPTY_TASK: TaskForm = { title: "", description: "", location: "", kind: "fixed", totalCapacity: "10", minHours: 1, maxHours: 3 };
const HOUR_LIST = Array.from({ length: 8 }, (_, i) => i + 1);
const isFlexible = (task: Task) => task.kind === "flexible";
/** request body for creating / editing a task (flexible tasks also send the total and the hour range) */
function taskBody(form: TaskForm, creating: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { title: form.title, description: form.description, location: form.location };
  if (creating) body.kind = form.kind;
  if (form.kind === "flexible") Object.assign(body, { totalCapacity: Number(form.totalCapacity), minHours: form.minHours, maxHours: form.maxHours });
  return body;
}
function taskFormProblem(form: TaskForm): string {
  if (!form.title.trim()) return "請填寫任務名稱";
  if (form.kind !== "flexible") return "";
  const total = Number(form.totalCapacity);
  if (!Number.isInteger(total) || total < 1 || total > 5000) return "合計名額請填 1～5000 的整數";
  if (form.maxHours < form.minHours) return "值勤時數的上限不能小於下限";
  return "";
}
export type StatusFilter = "open" | "running" | "ended" | "closed" | "all";
/** R46: tasks that ended more than this many days ago and are not archived are pointed out */
export const STALE_DAYS = 30;
type FormKind = "add" | "copy" | "edit" | "promo";
type OpenForm = { taskId: string; kind: FormKind } | null;

const TASK_STATUS: Record<TaskStatus, string> = { draft: "草稿", published: "已發布", closed: "已關閉封存" };
const TASK_TONE: Record<TaskStatus, "gray" | "green" | "red"> = { draft: "gray", published: "green", closed: "red" };
const TASK_ORDER: Record<TaskStatus, number> = { published: 0, draft: 1, closed: 2 };
// R19: "進行中" = not archived and not ended (includes drafts and tasks without shifts)
const STATUS_FILTERS: Array<[StatusFilter, string]> = [["open", "未封存"], ["running", "進行中"], ["ended", "已結束"], ["closed", "已關閉封存"], ["all", "全部"]];
const matchesStatus = (task: Task, filter: StatusFilter) =>
  filter === "all" ? true
    : filter === "closed" ? task.status === "closed"
      : task.status === "closed" ? false
        : filter === "running" ? !task.ended : filter === "ended" ? task.ended : true;
/** R20: hour range of a flexible task, for the slot forms */
function flexibleOf(task: Task): { minHours: number; maxHours: number } | undefined {
  return isFlexible(task) ? { minHours: task.minHours ?? 1, maxHours: task.maxHours ?? task.minHours ?? 1 } : undefined;
}

/** R20: total places and hour range of a flexible task */
function FlexibleFields({ form, onChange }: { form: TaskForm; onChange: (patch: Partial<TaskForm>) => void }) {
  return (
    <div className="form-grid">
      <label className="field">合計名額（整段期間的總人次；同一人來兩天算 2 人次）
        <input className="input" type="number" min={1} max={5000} inputMode="numeric" value={form.totalCapacity} onChange={event => onChange({ totalCapacity: event.target.value })} />
      </label>
      <div className="field">值勤時數（志工每次值勤幾小時）
        <span className="inline-fields">
          <select className="input input-short" aria-label="值勤時數下限" value={form.minHours} onChange={event => { const min = Number(event.target.value); onChange({ minHours: min, maxHours: Math.max(min, form.maxHours) }); }}>
            {HOUR_LIST.map(h => <option key={h} value={h}>{h}</option>)}
          </select>
          <span>～</span>
          <select className="input input-short" aria-label="值勤時數上限" value={form.maxHours} onChange={event => onChange({ maxHours: Number(event.target.value) })}>
            {HOUR_LIST.filter(h => h >= form.minHours).map(h => <option key={h} value={h}>{h}</option>)}
          </select>
          <span>小時</span>
        </span>
      </div>
    </div>
  );
}

/** "12/02～12/11" (Taiwan dates of the first shift start and the last shift end) */
function periodText(task: Task): string {
  if (!task.firstShiftAt || !task.lastShiftEndAt) return "";
  const md = (iso: string) => { const d = taipeiParts(iso).date; return `${Number(d.slice(5, 7))}/${d.slice(8, 10)}`; };
  const from = md(task.firstShiftAt), to = md(new Date(Date.parse(task.lastShiftEndAt) - 1).toISOString());
  return from === to ? from : `${from}～${to}`;
}

/** Task list: every management action is on the task card or in its expanded shift list (R13: no separate detail page). */
export default function AdminTasks({ csrfToken, superAdmin = false }: { csrfToken: string; superAdmin?: boolean }) {
  // R23: the task list is kept while the page is open (dataCache.ts), so coming back to this tab shows it at once
  const tasksData = useData<TasksResponse>(TASKS_URL);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  // R36: archived tasks once 已關閉封存 or 全部 is chosen (then kept like the main list)
  const [wantArchived, setWantArchived] = useState(() => !!peekData(CLOSED_URL));
  useEffect(() => { if (needsArchived(statusFilter)) setWantArchived(true); }, [statusFilter]);
  // archived tasks rarely change (archiving and reopening here refresh the list): read again after 10 minutes at most
  const closedData = useData<TasksResponse>(wantArchived ? CLOSED_URL : null, ARCHIVED_MAX_AGE_MS);
  const archivedLoaded = !!closedData.data;
  const openItems = tasksData.data?.items ?? [];
  const openIds = new Set(openItems.map(task => task.id));
  // while both lists reload after archiving, a task may briefly be in both: the main list wins
  const tasks = [...openItems, ...(closedData.data?.items ?? []).filter(task => !openIds.has(task.id))];
  const tasksLoading = tasksData.loading || (needsArchived(statusFilter) && closedData.loading);
  const [shiftsRefreshing, setShiftsRefreshing] = useState<Record<string, boolean>>({});
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showPast, setShowPast] = useState<Record<string, boolean>>({});
  const [shiftsByTask, setShiftsByTask] = useState<Record<string, AdminShift[]>>({});
  const [openForm, setOpenForm] = useState<OpenForm>(null);
  const [addMode, setAddMode] = useState<"single" | "batch">("single");
  const [multiPromo, setMultiPromo] = useState<PromoOption[] | null>(null);
  const [copyForm, setCopyForm] = useState({ title: "", date: "", firstDate: "" });
  const [taskEdit, setTaskEdit] = useState<TaskForm>(EMPTY_TASK);
  const [creatingTask, setCreatingTask] = useState(false);
  const [newTask, setNewTask] = useState<TaskForm>(EMPTY_TASK);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [busy, setBusy] = useState(false);
  const [scrollTask, setScrollTask] = useState<string | null>(null);
  const fb = useFeedback();
  const loadedShifts = useRef(new Set<string>());

  const loadTasks = useCallback(async () => {
    try {
      // archiving or reopening moves a task between the two lists, so the archived one is refreshed too once loaded
      await Promise.all([fetchData(TASKS_URL), peekData(CLOSED_URL) ? fetchData(CLOSED_URL) : Promise.resolve()]);
    } catch (caught) {
      fb.error("list", errorOf(caught));
    }
    // fb only sets a message
  }, []);
  useEffect(() => { if (tasksData.error && !tasksData.data) fb.error("list", errorText(tasksData.error)); }, [tasksData.error]);
  useEffect(() => { if (closedData.error && !closedData.data) fb.error("list", errorText(closedData.error)); }, [closedData.error]);

  const loadShifts = useCallback(async (taskId: string): Promise<AdminShift[]> => {
    setShiftsRefreshing(old => ({ ...old, [taskId]: true }));
    try {
      const result = await fetchData<{ items: AdminShift[] }>(`/api/admin/tasks/${taskId}/shifts`);
      loadedShifts.current.add(taskId);
      setShiftsByTask(old => ({ ...old, [taskId]: result.items }));
      return result.items;
    } finally {
      setShiftsRefreshing(old => ({ ...old, [taskId]: false }));
    }
  }, []);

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
  const ctl: Ctl = { csrfToken, busy, fb, run, superAdmin };

  const afterShiftChange = (taskId: string) => async () => {
    await Promise.all([loadShifts(taskId), loadTasks()]);
  };
  // R30: a change in 待處理 also refreshes that task's shifts when they are on screen
  const afterAttentionChange = async (taskId: string) => {
    await Promise.all([loadTasks(), loadedShifts.current.has(taskId) ? loadShifts(taskId).then(() => undefined) : Promise.resolve()]);
  };
  // R43 (D-084): marking attendance changes the kept task list, 待處理 and the task's shifts in place instead of
  // reading them all again; the task list is read again only when the change cannot be made here
  const afterAttendance = async (taskId: string, shiftId: string, before: number, after: number) => {
    updateData<{ items: AdminShift[] }>(`/api/admin/tasks/${taskId}/shifts`, old => ({ ...old, items: withShiftPending(old.items, shiftId, after) }));
    setShiftsByTask(old => old[taskId] ? { ...old, [taskId]: withShiftPending(old[taskId], shiftId, after) } : old);
    let reread = false;
    updateData<TasksResponse>(TASKS_URL, old => {
      const next = withPendingChange(old, { taskId, shiftId, before, after });
      if (!next) reread = true;
      return next ?? old;
    });
    if (reread) await loadTasks();
  };

  // R30: after a task is opened, scroll to the shift that needs attention (once its shift list is final)
  useEffect(() => {
    if (!scrollTask) return;
    const list = shiftsByTask[scrollTask];
    if (!list || shiftsRefreshing[scrollTask]) return;
    setScrollTask(null);
    const target = scrollTarget(list, Date.now());
    if (!target) return;
    window.requestAnimationFrame(() => {
      const element = document.getElementById("shift-" + target.id);
      if (!element) return;
      const top = element.getBoundingClientRect().top;
      if (top < 80 || top > window.innerHeight * 0.6) element.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, [scrollTask, shiftsByTask, shiftsRefreshing]);

  async function toggleExpand(task: Task) {
    fb.clear();
    if (expanded[task.id]) { setExpanded(old => ({ ...old, [task.id]: false })); return; }
    setExpanded(old => ({ ...old, [task.id]: true }));
    setScrollTask(task.id);
    // R23: show the shifts already known (from an earlier visit, or sent with the task list) at once
    const known = peekData<{ items: AdminShift[] }>(`/api/admin/tasks/${task.id}/shifts`)?.data.items ?? shiftsByTask[task.id] ?? task.shiftPreview?.items;
    if (known) setShiftsByTask(old => ({ ...old, [task.id]: known }));
    if (task.shiftPreview?.complete && !shiftsByTask[task.id]) return; // the preview is the whole list
    try { await loadShifts(task.id); } catch (caught) { fb.error("task-" + task.id, errorOf(caught)); }
  }

  function setTaskStatus(task: Task, status: TaskStatus) {
    if (status === "closed") {
      // R19: "關閉封存", with a reminder when people are still signed up or attendance is unconfirmed
      const notes: string[] = [];
      if (task.registeredTotal > 0) notes.push(`之後的班次還有 ${task.registeredTotal} 人登記，封存不會取消他們的登記，請另外通知。`);
      if ((task.pendingAttendance ?? 0) > 0) notes.push(`還有 ${task.pendingAttendance} 人的出勤沒有確認。`);
      const text = `關閉封存「${task.title}」後，志工就看不到這個任務，也不能再登記；任務會移到「已關閉封存」，之後可以「重新發布」。` +
        (notes.length ? "\n\n注意：" + notes.join("") : "") + "\n\n確定？";
      if (!window.confirm(text)) return;
    }
    if (status === "published" && task.upcomingShifts === 0 && !window.confirm("這個任務沒有即將到來的班次，仍要發布嗎？")) return;
    void run("task-" + task.id, async () => {
      await postJson(`/api/admin/tasks/${task.id}`, csrfToken, { status });
      await loadTasks();
      // an archived task leaves the default list, so say so above the list
      if (status === "closed") return { at: "list", text: `已關閉封存「${task.title}」，可在篩選「已關閉封存」找到` };
      return status === "published" ? "已發布，志工現在看得到這個任務" : `任務已改為：${TASK_STATUS[status]}`;
    });
  }

  function lastShiftDate(taskId: string): string {
    const list = shiftsByTask[taskId] ?? [];
    return list.length ? taipeiParts(list[list.length - 1].startAt).date : todayTaipei();
  }

  function toggleForm(task: Task, kind: FormKind) {
    fb.clear();
    if (openForm?.taskId === task.id && openForm.kind === kind) { setOpenForm(null); return true; }
    return false;
  }

  async function openAdd(task: Task) {
    if (toggleForm(task, "add")) return;
    try { if (!shiftsByTask[task.id]) await loadShifts(task.id); } catch { /* default date falls back to today */ }
    setAddMode("single");
    setOpenForm({ taskId: task.id, kind: "add" });
  }

  const promoItem = (task: Task, shifts: AdminShift[]): PromoOption => ({ id: task.id, item: { task, shifts } });

  async function openPromo(task: Task) {
    if (toggleForm(task, "promo")) return;
    try { await loadShifts(task.id); } catch (caught) { fb.error("task-" + task.id, errorOf(caught)); return; }
    setOpenForm({ taskId: task.id, kind: "promo" });
  }

  /** One message for several tasks: every published task that still has shifts coming up. */
  function openMultiPromo() {
    fb.clear();
    if (multiPromo) { setMultiPromo(null); return; }
    const list = tasks.filter(task => task.status === "published" && task.upcomingShifts > 0);
    if (list.length === 0) { fb.error("promo-all", "目前沒有已發布、而且有即將到來班次的任務"); return; }
    setBusy(true);
    void Promise.all(list.map(task => loadShifts(task.id)))
      .then(shifts => setMultiPromo(list.map((task, index) => promoItem(task, shifts[index]))))
      .catch(caught => fb.error("promo-all", errorOf(caught)))
      .finally(() => setBusy(false));
  }

  async function openCopy(task: Task) {
    if (toggleForm(task, "copy")) return;
    let list: AdminShift[];
    try { list = await loadShifts(task.id); } catch (caught) { fb.error("task-" + task.id, errorOf(caught)); return; }
    const active = list.filter(shift => shift.status !== "cancelled");
    const firstDate = active.length ? taipeiParts(active[0].startAt).date : "";
    const suggested = firstDate && addDays(firstDate, 7) > todayTaipei() ? addDays(firstDate, 7) : addDays(todayTaipei(), 7);
    setCopyForm({ title: task.title, date: firstDate ? suggested : "", firstDate });
    setOpenForm({ taskId: task.id, kind: "copy" });
  }

  function openEdit(task: Task) {
    if (toggleForm(task, "edit")) return;
    setTaskEdit({
      title: task.title, description: task.description, location: task.location, kind: kindOf(task.kind),
      totalCapacity: String(task.totalCapacity ?? 10), minHours: task.minHours ?? 1, maxHours: task.maxHours ?? 3,
    });
    setOpenForm({ taskId: task.id, kind: "edit" });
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

  function addShifts(task: Task, payload: BatchPayload) {
    void run("add-" + task.id, async () => {
      const result = await postJson(`/api/admin/tasks/${task.id}/shifts/batch`, csrfToken, payload);
      setOpenForm(null);
      setExpanded(old => ({ ...old, [task.id]: true }));
      await Promise.all([loadShifts(task.id), loadTasks()]);
      return { at: "task-" + task.id, text: `已新增 ${Number(result.created)} 個班次` };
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

  function saveTask(task: Task) {
    void run("edit-" + task.id, async () => {
      await postJson(`/api/admin/tasks/${task.id}`, csrfToken, taskBody(taskEdit, false));
      await loadTasks();
      setOpenForm(null);
      return { at: "task-" + task.id, text: "已儲存任務資料" };
    });
  }

  function deleteTask(task: Task) {
    if (!window.confirm(`確定要刪除「${task.title}」和它所有的班次？刪除後無法復原。`)) return;
    void run("delete-" + task.id, async () => {
      await postJson(`/api/admin/tasks/${task.id}/delete`, csrfToken);
      setOpenForm(null);
      await loadTasks();
      return { at: "list", text: `已刪除「${task.title}」` };
    });
  }

  /** R19: archive every task that has ended and whose attendance is all confirmed */
  function archiveFinished(list: Task[]) {
    const names = list.slice(0, 10).map(task => "・" + task.title).join("\n") + (list.length > 10 ? `\n…等 ${list.length} 個` : "");
    if (!window.confirm(`要把這 ${list.length} 個已結束、出勤都已確認的任務關閉封存嗎？\n\n${names}`)) return;
    void run("archive-all", async () => {
      const result = await postJson("/api/admin/tasks/archive", csrfToken, { taskIds: list.slice(0, 50).map(task => task.id) });
      await loadTasks();
      const archived = Array.isArray(result.archived) ? result.archived.length : 0;
      const skipped = Array.isArray(result.skipped) ? result.skipped.length : 0;
      return `已關閉封存 ${archived} 個任務` + (skipped ? `；${skipped} 個因狀態已變更而略過` : "");
    });
  }

  function summaryText(task: Task): string {
    const parts: string[] = [];
    if (task.location) parts.push(task.location);
    if (task.status === "closed" || task.ended) {
      const period = periodText(task);
      parts.push(period ? `期間 ${period}` : "沒有班次");
      if (task.shiftCount) parts.push(`共 ${task.shiftCount} 個班次`);
      return parts.join("・");
    }
    if (task.firstShiftAt) parts.push(`期間 ${periodText(task)}`);
    const unit = isFlexible(task) ? "時段" : "班次";
    if (task.nextShiftAt) parts.push(`最近${unit} ${formatDate(task.nextShiftAt)} ${formatTime(task.nextShiftAt)}`);
    parts.push(task.upcomingShifts ? `之後共 ${task.upcomingShifts} 個${unit}` : `沒有即將到來的${unit}`);
    if (isFlexible(task)) parts.push(`合計名額 已登記 ${task.activeTotal ?? 0}／${task.totalCapacity ?? 0} 人次・值勤 ${task.minHours === task.maxHours ? task.minHours : `${task.minHours}～${task.maxHours}`} 小時`);
    else if (task.upcomingShifts) parts.push(`已登記 ${task.registeredTotal}／${task.capacityTotal}`);
    if (task.waitlistTotal) parts.push(`候補 ${task.waitlistTotal}`);
    return parts.join("・");
  }

  function inlineForm(task: Task) {
    if (openForm?.taskId !== task.id) return null;
    if (openForm.kind === "add") {
      return (
        <div className="stack-tight">
          <div className="segmented" role="group" aria-label="新增方式">
            <button type="button" aria-pressed={addMode === "single"} className={addMode === "single" ? "segmented-on" : undefined} onClick={() => { fb.clear(); setAddMode("single"); }}>{isFlexible(task) ? "一個時段" : "一個班次"}</button>
            <button type="button" aria-pressed={addMode === "batch"} className={addMode === "batch" ? "segmented-on" : undefined} onClick={() => { fb.clear(); setAddMode("batch"); }}>多個日期／時段（批次）</button>
          </div>
          {addMode === "single" ? (
            <ShiftForm key={"add-" + task.id} initial={null} defaultDate={lastShiftDate(task.id)} submitLabel={isFlexible(task) ? "新增時段" : "新增班次"} busy={busy} flexible={flexibleOf(task)}
              onSubmit={payload => addShift(task, payload)} onCancel={() => setOpenForm(null)}
              feedback={<Feedback state={fb.feedback} at={"add-" + task.id} />} />
          ) : (
            <BatchShiftForm key={"batch-" + task.id} initial={null} defaultDate={lastShiftDate(task.id)} title={isFlexible(task) ? "一次建立多個時段" : "一次建立多個班次"} busy={busy} flexible={flexibleOf(task)}
              onSubmit={payload => addShifts(task, payload)} onCancel={() => setOpenForm(null)}
              feedback={<Feedback state={fb.feedback} at={"add-" + task.id} />} />
          )}
        </div>
      );
    }
    if (openForm.kind === "promo") {
      return <LinePromo key={"promo-" + task.id} options={[promoItem(task, shiftsByTask[task.id] ?? [])]} title="LINE 宣傳訊息" onClose={() => setOpenForm(null)} />;
    }
    if (openForm.kind === "edit") {
      return (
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
          {taskEdit.kind === "flexible" ? <FlexibleFields form={taskEdit} onChange={patch => setTaskEdit({ ...taskEdit, ...patch })} /> : null}
          {taskFormProblem(taskEdit) && taskEdit.title.trim() ? <p className="feedback feedback-error">{taskFormProblem(taskEdit)}</p> : null}
          <div className="actions">
            <button className="btn btn-primary" type="button" disabled={busy || !!taskFormProblem(taskEdit)} onClick={() => saveTask(task)}>儲存</button>
            <button className="btn" type="button" disabled={busy} onClick={() => setOpenForm(null)}>取消</button>
          </div>
          <Feedback state={fb.feedback} at={"edit-" + task.id} />
          <div className="danger-zone">
            <span className="hint">測試用或建錯的任務可以刪除：先改回草稿或關閉，且所有班次都沒有人登記或候補。</span>
            <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => deleteTask(task)}>刪除這個任務</button>
          </div>
          <Feedback state={fb.feedback} at={"delete-" + task.id} />
        </div>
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

  // R19 filters: status, date range (tasks whose period overlaps the range), name
  const keyword = query.trim().toLowerCase();
  const fromMs = dateFrom ? Date.parse(dateFrom + "T00:00:00+08:00") : null;
  const toMs = dateTo ? Date.parse(dateTo + "T00:00:00+08:00") + 86400_000 : null;
  const inRange = (task: Task) => {
    if (fromMs === null && toMs === null) return true;
    if (!task.firstShiftAt || !task.lastShiftEndAt) return false;
    return (toMs === null || Date.parse(task.firstShiftAt) < toMs) && (fromMs === null || Date.parse(task.lastShiftEndAt) > fromMs);
  };
  const kindOk = (task: Task) => kindFilter === "all" || kindFilter === kindOf(task.kind);
  const filtered = (status: StatusFilter) => tasks.filter(task => matchesStatus(task, status) && kindOk(task) && inRange(task) && (!keyword || task.title.toLowerCase().includes(keyword)));
  const shown = filtered(statusFilter)
    .sort((a, b) => TASK_ORDER[a.status] - TASK_ORDER[b.status] || Number(a.ended) - Number(b.ended) || (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0));
  const finished = tasks.filter(task => task.status !== "closed" && task.ended && task.pendingAttendance === 0);
  // R46 (D-088): every task that is not archived is read with all its shifts and sign-ups each time this page (and LINE
  // /待辦) loads, so tasks that ended long ago are pointed out (nothing is archived without the admin)
  const staleCut = Date.now() - STALE_DAYS * 24 * 3600_000;
  const stale = tasks.filter(task => task.status !== "closed" && task.ended && (Date.parse(task.lastShiftEndAt ?? "") || 0) < staleCut && task.lastShiftEndAt !== null);
  const staleWaiting = stale.filter(task => (task.pendingAttendance ?? 0) > 0).length;
  const filtering = statusFilter !== "open" || kindFilter !== "all" || !!dateFrom || !!dateTo || !!keyword;
  const nowMs = Date.now();

  return (
    <div className="stack">
      <BackfillTool csrfToken={csrfToken} onAdded={() => void loadTasks()} />
      <TaskAttention attention={tasksData.data?.attention} ctl={ctl} afterChange={afterAttentionChange} afterAttendance={afterAttendance} />
      {stale.length > 0 ? (
        <p className="hint archive-reminder" role="status">
          有 {stale.length} 個任務已結束超過 {STALE_DAYS} 天，還沒關閉封存。關閉封存後，打開任務管理與 LINE /待辦 讀取的資料會比較少；之後仍可在「已關閉封存」查看或重新發布。
          {staleWaiting > 0 ? `其中 ${staleWaiting} 個還有出勤待確認，請先在上方「待處理」確認出勤。` : "可以按下方的「一鍵封存已完成的任務」。"}
        </p>
      ) : null}
      <div className="toolbar">
        <p className="section-intro">先建立任務（固定班次、彈性時段、增能課程或活動），再新增班次或時段（可一次建立多個日期）；按「發布」後志工才看得到。按「展開」可看名單、標出勤、代排、編輯與複製。</p>
        <div className="actions">
          <button className="btn" type="button" disabled={busy} onClick={openMultiPromo}>{multiPromo ? "收起 LINE 宣傳" : "LINE 宣傳（多個任務）"}</button>
          {finished.length > 0 ? <button className="btn" type="button" disabled={busy} onClick={() => archiveFinished(finished)}>一鍵封存已完成的任務（{finished.length}）</button> : null}
          {!creatingTask ? <button className="btn btn-primary" type="button" onClick={() => { fb.clear(); setCreatingTask(true); }}>＋ 新增任務</button> : null}
        </div>
      </div>

      {creatingTask ? (
        <div className="form-card">
          <h3>新增任務</h3>
          <fieldset className="field-group">
            <legend>任務類型（建立後不能變更）</legend>
            <label className="check"><input type="radio" name="new-task-kind" checked={newTask.kind === "fixed"} onChange={() => setNewTask({ ...newTask, kind: "fixed" })} />
              <span><strong>固定班次</strong>：每個班次有固定的開始時間與名額，例如 14:00～17:00 4 位。</span></label>
            <label className="check"><input type="radio" name="new-task-kind" checked={newTask.kind === "flexible"} onChange={() => setNewTask({ ...newTask, kind: "flexible" })} />
              <span><strong>彈性時段</strong>：整個任務設合計名額，志工在時段內（例如 08:30～12:00）自選開始時間，值勤時數為一個區間。</span></label>
            {/* R41 (D-082): courses and events, set like 固定班次 (several sessions are several shifts) */}
            <label className="check"><input type="radio" name="new-task-kind" checked={newTask.kind === "training"} onChange={() => setNewTask({ ...newTask, kind: "training" })} />
              <span><strong>增能課程</strong>：固定的開始與結束時間（分梯次就建多個班次），出席記為<strong>訓練時數</strong>，不算服務時數。</span></label>
            <label className="check"><input type="radio" name="new-task-kind" checked={newTask.kind === "event"} onChange={() => setNewTask({ ...newTask, kind: "event" })} />
              <span><strong>活動</strong>：非值勤的活動（例如聚會、說明會），固定的開始與結束時間；要點名，出席只記次數，<strong>不記時數</strong>。</span></label>
          </fieldset>
          <label className="field">任務名稱
            <input className="input" maxLength={60} value={newTask.title} onChange={event => setNewTask({ ...newTask, title: event.target.value })} />
          </label>
          <label className="field">任務說明（選填）
            <textarea className="input" maxLength={1000} rows={3} value={newTask.description} onChange={event => setNewTask({ ...newTask, description: event.target.value })} />
          </label>
          <label className="field">地點（選填）
            <input className="input" maxLength={100} value={newTask.location} onChange={event => setNewTask({ ...newTask, location: event.target.value })} />
          </label>
          {newTask.kind === "flexible" ? <FlexibleFields form={newTask} onChange={patch => setNewTask({ ...newTask, ...patch })} /> : null}
          {taskFormProblem(newTask) && newTask.title.trim() ? <p className="feedback feedback-error">{taskFormProblem(newTask)}</p> : null}
          <div className="actions">
            <button className="btn btn-primary" type="button" disabled={busy || !!taskFormProblem(newTask)} onClick={() => void run("task-new", async () => {
              const result = await postJson("/api/admin/tasks", csrfToken, { ...taskBody(newTask, true), status: "draft" });
              const id = String(result.id);
              await loadTasks();
              setNewTask(EMPTY_TASK);
              setCreatingTask(false);
              setShiftsByTask(old => ({ ...old, [id]: [] }));
              setOpenForm({ taskId: id, kind: "add" });
              return { at: "task-" + id, text: `已建立任務（草稿）。請在下方新增${newTask.kind === "flexible" ? "時段" : "班次"}，確認後按「發布」。` };
            })}>建立任務</button>
            <button className="btn" type="button" disabled={busy} onClick={() => setCreatingTask(false)}>取消</button>
          </div>
          <Feedback state={fb.feedback} at="task-new" />
        </div>
      ) : null}

      <Feedback state={fb.feedback} at="promo-all" />
      {multiPromo ? <LinePromo options={multiPromo} title="LINE 宣傳訊息（已發布的任務）" onClose={() => setMultiPromo(null)} /> : null}

      <Feedback state={fb.feedback} at="archive-all" />

      <div className="filter-panel" role="search" aria-label="篩選任務">
        <div className="filter-row" role="group" aria-label="任務狀態">
          {STATUS_FILTERS.map(([value, label]) => (
            <button key={value} type="button" className={"btn btn-small" + (statusFilter === value ? " btn-selected" : "")} onClick={() => setStatusFilter(value)}>
              {/* R36: archived tasks are not loaded yet, so their count is unknown */}
              {needsArchived(value) && !archivedLoaded ? label : `${label}（${filtered(value).length}）`}
            </button>
          ))}
        </div>
        <div className="filter-fields">
          <label className="field field-inline">類型
            <select className="input" value={kindFilter} onChange={event => setKindFilter(event.target.value as KindFilter)}>
              <option value="all">全部類型</option>
              {(["fixed", "flexible", "training", "event"] as const).map(kind => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}
            </select>
          </label>
          <label className="field field-inline">從<input className="input" type="date" value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></label>
          <label className="field field-inline">到<input className="input" type="date" min={dateFrom || undefined} value={dateTo} onChange={event => setDateTo(event.target.value)} /></label>
          <input className="input filter-search" type="search" placeholder="搜尋任務名稱" maxLength={60} value={query} onChange={event => setQuery(event.target.value)} aria-label="搜尋任務名稱" />
          {filtering ? <button className="link-button link-small" type="button" onClick={() => { setStatusFilter("open"); setKindFilter("all"); setDateFrom(""); setDateTo(""); setQuery(""); }}>清除篩選</button> : null}
        </div>
      </div>

      <Refreshing on={tasksData.refreshing || closedData.refreshing} />
      <Feedback state={fb.feedback} at="list" />
      {tasksLoading ? <p className="hint">載入中…</p> : shown.length === 0 ? <p className="empty">{tasks.length === 0 ? "還沒有任務" : "沒有符合篩選的任務"}</p> : shown.map(task => {
        const isOpen = !!expanded[task.id];
        const all = shiftsByTask[task.id];
        // R30: past shifts stay in the main list until their attendance is all marked; then they are folded away
        const upcoming = (all ?? []).filter(shift => !isHandledPast(shift, nowMs));
        const past = (all ?? []).filter(shift => isHandledPast(shift, nowMs)).reverse();
        const pastEnded = past.filter(shift => shift.status !== "cancelled").length;
        const pastCancelled = past.length - pastEnded;
        const pastOpen = !!showPast[task.id];
        return (
          <article className={"card task-card task-" + task.status + (task.ended && task.status !== "closed" ? " task-ended" : "")} key={task.id}>
            <div className="card-head">
              <strong className="card-title-lg">{task.title}</strong>
              <span className="chips">
                {task.ended && task.status !== "closed" ? <StatusChip tone="gray">已結束</StatusChip> : null}
                {(task.pendingAttendance ?? 0) > 0 ? <StatusChip tone="amber">待確認出勤 {task.pendingAttendance} 人</StatusChip> : null}
                {(task.totalOver ?? 0) > 0 ? <StatusChip tone="red">合計超 {task.totalOver}</StatusChip> : null}
                {!isFlexible(task) && (task.overShifts ?? 0) > 0 ? <StatusChip tone="red">{task.overShifts} 班超額</StatusChip> : null}
                {kindOf(task.kind) !== "fixed" ? <StatusChip tone="blue">{KIND_LABEL[kindOf(task.kind)]}</StatusChip> : null}
                <StatusChip tone={TASK_TONE[task.status]}>{TASK_STATUS[task.status]}</StatusChip>
              </span>
            </div>
            <p className="task-summary">{summaryText(task)}</p>
            {task.description ? <p className="task-description">{task.description}</p> : null}
            <div className="actions">
              {task.status !== "published" ? <button className="btn btn-primary" type="button" disabled={busy} onClick={() => setTaskStatus(task, "published")}>{task.status === "closed" ? "重新發布" : "發布"}</button> : null}
              {task.status === "published" ? <button className="btn" type="button" disabled={busy} onClick={() => setTaskStatus(task, "draft")}>改回草稿</button> : null}
              {task.status !== "closed" ? <button className="btn" type="button" disabled={busy} onClick={() => void openAdd(task)}>＋ 新增班次</button> : null}
              <button className="btn" type="button" disabled={busy} onClick={() => void openCopy(task)}>複製任務</button>
              <button className="btn btn-line" type="button" disabled={busy} onClick={() => void openPromo(task)}>LINE 宣傳文</button>
              <button className="btn" type="button" disabled={busy} onClick={() => openEdit(task)}>編輯任務</button>
              {task.status !== "closed" ? <button className="btn btn-danger" type="button" disabled={busy} onClick={() => setTaskStatus(task, "closed")}>關閉封存</button> : null}
              <span className="actions-spacer" />
              <button className="btn" type="button" disabled={busy} onClick={() => void toggleExpand(task)}>{isOpen ? `收起${isFlexible(task) ? "時段" : "班次"} ▲` : `展開${isFlexible(task) ? "時段" : "班次"}（${task.upcomingShifts}）▼`}</button>
            </div>
            <Feedback state={fb.feedback} at={"task-" + task.id} />
            {inlineForm(task)}
            {isOpen ? (
              <div className="task-shifts">
                <Refreshing on={!!all && !!shiftsRefreshing[task.id]} />
                {!all ? <p className="hint">載入班次中…</p> : upcoming.length === 0 ? <p className="hint">沒有即將到來或待確認出勤的班次</p> : upcoming.map(shift => (
                  <AdminShiftCard key={shift.id} taskId={task.id} shift={shift} ctl={ctl} defaultDate={lastShiftDate(task.id)} afterChange={afterShiftChange(task.id)} afterAttendance={(shiftId, before, after) => afterAttendance(task.id, shiftId, before, after)} flexible={flexibleOf(task)} />
                ))}
                {past.length > 0 ? (
                  <button className="link-button" type="button" aria-expanded={pastOpen} onClick={() => setShowPast(old => ({ ...old, [task.id]: !pastOpen }))}>
                    {pastOpen ? "收起已結束的班次 ▾" : [pastEnded ? `已結束 ${pastEnded} 班（已處理）` : "", pastCancelled ? `已取消 ${pastCancelled} 班` : ""].filter(Boolean).join("・") + " ▸"}
                  </button>
                ) : null}
                {pastOpen ? past.map(shift => (
                  <AdminShiftCard key={shift.id} taskId={task.id} shift={shift} ctl={ctl} defaultDate={lastShiftDate(task.id)} afterChange={afterShiftChange(task.id)} afterAttendance={(shiftId, before, after) => afterAttendance(task.id, shiftId, before, after)} flexible={flexibleOf(task)} />
                )) : null}
              </div>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
