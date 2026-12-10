// R41 (2026-12-10, D-082): four task types. 固定班次 and 彈性時段 are duty (值勤: service hours, as before); 增能課程
// (training) and 活動 (event) always have fixed start and end times like 固定班次 (several sessions are several shifts).
// Attending a course records training hours, kept apart from service hours; attending an event only counts (no
// hours). The type is chosen when the task is made and cannot be changed (KIND_LOCKED). Shared by the page and the Worker.

export type TaskKind = "fixed" | "flexible" | "training" | "event";
export const TASK_KINDS: readonly TaskKind[] = ["fixed", "flexible", "training", "event"];
export const KIND_LABEL: Record<TaskKind, string> = { fixed: "固定班次", flexible: "彈性時段", training: "增能課程", event: "活動" };

/** The stored type of a task; anything else (older tasks have none) is 固定班次. */
export function kindOf(value: unknown): TaskKind {
  return value === "flexible" || value === "training" || value === "event" ? value : "fixed";
}
export const isDuty = (kind: TaskKind) => kind === "fixed" || kind === "flexible";

/** Attendance added up by type: duty (times, service hours), courses (times, training hours), events (times). */
export type KindTotals = { dutyCount: number; dutyHours: number; trainingCount: number; trainingHours: number; eventCount: number };
export const emptyTotals = (): KindTotals => ({ dutyCount: 0, dutyHours: 0, trainingCount: 0, trainingHours: 0, eventCount: 0 });
const round1 = (n: number) => Math.round(n * 10) / 10;
/** Adds one present sign-up (hours are ignored for an event). */
export function addPresent(totals: KindTotals, kind: TaskKind, hours: number): KindTotals {
  if (kind === "event") totals.eventCount += 1;
  else if (kind === "training") { totals.trainingCount += 1; totals.trainingHours = round1(totals.trainingHours + hours); }
  else { totals.dutyCount += 1; totals.dutyHours = round1(totals.dutyHours + hours); }
  return totals;
}
export function sumTotals(a: KindTotals, b: KindTotals): KindTotals {
  return {
    dutyCount: a.dutyCount + b.dutyCount, dutyHours: round1(a.dutyHours + b.dutyHours),
    trainingCount: a.trainingCount + b.trainingCount, trainingHours: round1(a.trainingHours + b.trainingHours),
    eventCount: a.eventCount + b.eventCount,
  };
}
/** One line, e.g. 「值勤 5 次・12 小時｜增能課程 1 次・3 小時｜活動 2 次」; kinds with nothing are left out. */
export function totalsLine(t: KindTotals, empty = "沒有出席紀錄"): string {
  const parts: string[] = [];
  if (t.dutyCount) parts.push(`值勤 ${t.dutyCount} 次・${t.dutyHours} 小時`);
  if (t.trainingCount) parts.push(`增能課程 ${t.trainingCount} 次・${t.trainingHours} 小時`);
  if (t.eventCount) parts.push(`活動 ${t.eventCount} 次`);
  return parts.length ? parts.join("｜") : empty;
}
