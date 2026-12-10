// R43 (2026-12-10, D-084): marking attendance no longer reads the whole task list again.
// Before R43 each 出席／缺席 click (and 未確認者全部標出席) reloaded /api/admin/tasks — every open task with all its shifts
// and sign-ups — and the task's shift list. Attendance only changes how many people on that one shift are still
// unconfirmed, so the page now changes the kept copies in place (dataCache.ts): the shift's number, the task's number,
// 待處理's 待確認出勤 (and the number on the menu, which reads the same copy). The list is read again from the server
// only when the change cannot be made here: a shift that should newly appear in 待確認出勤 (its row is built by the
// server), or one leaving a list that is cut at its limit (the next one moves up). The kept copy keeps its age, so the
// usual reloads (coming back to the page, the age limits) still bring the server's own numbers.

export type PendingChange = { taskId: string; shiftId: string; before: number; after: number };
type Counted = { id: string; pendingAttendance?: number | null };
type TaskLike = { id: string; pendingAttendance: number | null; shiftPreview?: { items: Counted[]; complete: boolean } | null };
type AttentionLike = { pending: Counted[]; pendingShifts: number; pendingPeople: number; today: Counted[]; short: Counted[] };
type ListLike = { items: TaskLike[]; attention?: AttentionLike };

/** The shift's number of unconfirmed people set to `after` in a list of shifts (the list itself when it is not there). */
export function withShiftPending<S extends Counted>(list: S[], shiftId: string, after: number): S[] {
  return list.some(shift => shift.id === shiftId) ? list.map(shift => shift.id === shiftId ? { ...shift, pendingAttendance: after } : shift) : list;
}

/** Unconfirmed people on the shift's roster (attendance is only marked once the shift has started). */
export function unconfirmed(regs: Array<{ status: string; attendance: string | null }>, started = true): number {
  return started ? regs.filter(reg => reg.status === "active" && reg.attendance === null).length : 0;
}

/**
 * The task list (/api/admin/tasks) after one shift's unconfirmed people went from `before` to `after`; null when it
 * has to be read again. `before` is only used when the list does not show the shift (the roster's count before the
 * change); otherwise the list's own number is the starting point, so its totals stay consistent.
 */
export function withPendingChange<T extends ListLike>(data: T, change: PendingChange): T | null {
  const { taskId, shiftId, after } = change;
  const task = data.items.find(item => item.id === taskId);
  if (!task || task.pendingAttendance === null) return data; // archived: no numbers and nothing in 待處理
  const attention = data.attention;
  const shown = [...(attention ? [...attention.pending, ...attention.today, ...attention.short] : []), ...(task.shiftPreview?.items ?? [])]
    .find(shift => shift.id === shiftId && typeof shift.pendingAttendance === "number");
  const before = shown ? shown.pendingAttendance as number : change.before;
  const delta = after - before;
  const items = data.items.map(item => item.id !== taskId ? item : {
    ...item,
    pendingAttendance: Math.max(0, (item.pendingAttendance ?? 0) + delta),
    shiftPreview: item.shiftPreview ? { ...item.shiftPreview, items: withShiftPending(item.shiftPreview.items, shiftId, after) } : item.shiftPreview,
  });
  if (!attention) return { ...data, items };

  const listed = attention.pending.some(shift => shift.id === shiftId);
  const hidden = attention.pendingShifts - attention.pending.length; // counted but not listed (the list's limit)
  let pending = attention.pending;
  let pendingShifts = attention.pendingShifts;
  if (listed) {
    if (after === 0) {
      if (hidden > 0) return null; // the next shift moves up into the list
      pending = pending.filter(shift => shift.id !== shiftId);
      pendingShifts -= 1;
    }
  } else if (before > 0 || after > 0) {
    // not listed: only possible for one of the shifts beyond the list's limit; otherwise the server builds its row
    if (!(before > 0 && hidden > 0)) return null;
    if (after === 0) pendingShifts -= 1;
  }
  return {
    ...data,
    items,
    attention: {
      ...attention,
      pending: withShiftPending(pending, shiftId, after),
      pendingShifts,
      pendingPeople: Math.max(0, attention.pendingPeople + delta),
      today: withShiftPending(attention.today, shiftId, after),
      short: withShiftPending(attention.short, shiftId, after),
    },
  };
}
