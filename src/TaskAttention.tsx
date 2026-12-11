import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import AdminShiftCard from "./AdminShiftCard";
import type { AdminShift, Ctl } from "./AdminShiftCard";
import { StatusChip } from "./Feedback";
import { formatDate, formatTime, taipeiParts } from "./scheduleFormat";

// R30 (2026-12-08, D-071): 待處理 at the top of 任務管理 — shifts (not tasks) that need an admin, in three groups:
// 待確認出勤 (started, someone not marked present or absent; oldest first, no time limit), 今天的班次, and 近期缺人
// (R45: 近期尚有名額; next 7 days, sign-up open, not full). Each row opens its roster in place with the usual 出席／未出席 buttons and
// 未確認者全部標出席. The data comes with the task list (/api/admin/tasks), so marking someone updates this block, the
// task list and the number on the menu together. A shift whose attendance is all marked leaves 待確認出勤 and
// "已完成" shows for a few seconds.

export type AttentionShift = AdminShift & {
  taskId: string; taskTitle: string; taskStatus: string; minHours: number | null; maxHours: number | null;
  pendingAttendance: number; daysAgo: number; remaining: number | null;
};
export type Attention = {
  pending: AttentionShift[]; pendingShifts: number; pendingPeople: number;
  today: AttentionShift[]; todayCount: number;
  short: AttentionShift[]; shortCount: number; shortMissing: number;
};
type Group = "pending" | "today" | "short";
const DONE_MS = 6000;

const when = (shift: AttentionShift) => `${formatDate(shift.startAt)} ${formatTime(shift.startAt)}`;

export default function TaskAttention({ attention, ctl, afterChange, afterAttendance }: {
  attention: Attention | undefined;
  ctl: Ctl;
  /** reloads the task list (and the task's shifts when they are on screen) */
  afterChange: (taskId: string) => Promise<void>;
  /** R43: after marking attendance — changes the kept numbers in place (attendanceUpdate.ts) */
  afterAttendance?: (taskId: string, shiftId: string, before: number, after: number) => Promise<void>;
}) {
  const [closed, setClosed] = useState<Record<Group, boolean>>({ pending: false, today: false, short: true });
  const [done, setDone] = useState<AttentionShift[]>([]);
  const touched = useRef(new Set<string>());
  const shown = useRef(new Map<string, AttentionShift>());

  // a shift someone just marked here or in the task list that left 待確認出勤 → "已完成" for a few seconds
  useEffect(() => {
    if (!attention) return;
    const now = new Map(attention.pending.map(shift => [shift.id, shift]));
    const finished = [...shown.current.values()].filter(shift => !now.has(shift.id) && touched.current.has(shift.id));
    shown.current = now;
    if (finished.length === 0) return;
    for (const shift of finished) touched.current.delete(shift.id);
    setDone(old => [...old.filter(item => !finished.some(f => f.id === item.id)), ...finished]);
    const timer = window.setTimeout(() => setDone(old => old.filter(item => !finished.some(f => f.id === item.id))), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [attention]);

  if (!attention) return null;
  const toggle = (group: Group) => setClosed(old => ({ ...old, [group]: !old[group] }));

  const row = (shift: AttentionShift, tags: ReactNode) => (
    <AdminShiftCard
      key={shift.id} taskId={shift.taskId} shift={shift} ctl={ctl} rosterOnly
      defaultDate={taipeiParts(shift.startAt).date}
      flexible={shift.kind === "flexible" ? { minHours: shift.minHours ?? 1, maxHours: shift.maxHours ?? shift.minHours ?? 1 } : undefined}
      heading={<><strong>{shift.taskTitle}</strong>{shift.taskKind === "training" ? <span className="tag">增能課程</span> : shift.taskKind === "event" ? <span className="tag">活動</span> : null}{shift.taskStatus === "draft" ? <span className="tag">草稿</span> : null}</>}
      tags={tags}
      afterChange={() => { touched.current.add(shift.id); return afterChange(shift.taskId); }}
      afterAttendance={afterAttendance ? (shiftId, before, after) => { touched.current.add(shift.id); return afterAttendance(shift.taskId, shiftId, before, after); } : undefined}
    />
  );
  const head = (group: Group, title: string, summary: string, tone: "amber" | "blue" | "gray") => (
    <button className="attention-head" type="button" aria-expanded={!closed[group]} onClick={() => toggle(group)}>
      <span aria-hidden="true">{closed[group] ? "▸" : "▾"}</span>
      <strong>{title}</strong>
      <StatusChip tone={tone}>{summary}</StatusChip>
    </button>
  );
  const nothing = attention.pendingShifts === 0 && attention.todayCount === 0 && attention.shortCount === 0 && done.length === 0;

  return (
    <section className="attention-panel" aria-label="待處理">
      <div className="attention-title">
        <h2 className="section-title">待處理</h2>
        {nothing ? <span className="hint">目前沒有要處理的班次 ✓</span> : null}
      </div>
      {nothing ? null : (
        <>
          <div className="attention-group">
            {head("pending", "待確認出勤", attention.pendingShifts ? `${attention.pendingShifts} 班・${attention.pendingPeople} 人` : "沒有", attention.pendingShifts ? "amber" : "gray")}
            {closed.pending ? null : (
              <div className="attention-list">
                {done.map(shift => <p className="attention-done" role="status" key={"done-" + shift.id}>✓ {when(shift)} {shift.taskTitle}：出勤都確認了，已完成</p>)}
                {attention.pending.length === 0 && done.length === 0 ? <p className="hint">所有已開始的班次都已標好出席或未出席。</p> : null}
                {attention.pending.map(shift => row(shift, <StatusChip tone={shift.daysAgo > 0 ? "red" : "gray"}>{shift.daysAgo > 0 ? `已過 ${shift.daysAgo} 天` : "今天"}</StatusChip>))}
                {attention.pendingShifts > attention.pending.length ? <p className="hint">還有 {attention.pendingShifts - attention.pending.length} 班（較新的），處理完上面的就會補上來。</p> : null}
              </div>
            )}
          </div>
          <div className="attention-group">
            {head("today", "今天的班次", attention.todayCount ? `${attention.todayCount} 班` : "沒有", attention.todayCount ? "blue" : "gray")}
            {closed.today ? null : (
              <div className="attention-list">
                {attention.today.length === 0 ? <p className="hint">今天沒有班次。</p> : attention.today.map(shift => row(shift, null))}
                {attention.todayCount > attention.today.length ? <p className="hint">還有 {attention.todayCount - attention.today.length} 班，請到下方任務裡查看。</p> : null}
              </div>
            )}
          </div>
          <div className="attention-group">
            {head("short", "近期尚有名額（未來 7 天）", attention.shortCount ? `${attention.shortCount} 班・尚有 ${attention.shortMissing} 位` : "沒有", attention.shortCount ? "amber" : "gray")}
            {closed.short ? null : (
              <div className="attention-list">
                {attention.short.length === 0 ? <p className="hint">未來 7 天開放登記的班次都已額滿。</p> : attention.short.map(shift => row(shift, <StatusChip tone="amber">尚有 {shift.remaining} 位</StatusChip>))}
                {attention.shortCount > attention.short.length ? <p className="hint">還有 {attention.shortCount - attention.short.length} 班，請到下方任務裡查看。</p> : null}
                <p className="hint">只列出現在開放登記的班次（已截止、停止登記或還沒開放的不列）。</p>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
