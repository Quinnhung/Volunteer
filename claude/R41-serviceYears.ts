// R40 (2026-12-10, D-081): the rows of 歷年服務紀錄 (ServiceHistory.tsx), kept apart from the component so the tests can
// use them. Dates of archived years come as "YYYY-MM-DD" and are shown as "YYYY/MM/DD".
// R41 (D-082): every year is added up by task type (值勤, 增能課程, 活動) and every item carries its type.

import { emptyTotals, sumTotals, type KindTotals, type TaskKind } from "./taskKinds";

const datePart = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, "/");

/** An earlier year still online (from /api/shifts/records `pending`). */
export type PendingYear = {
  year: string; presentCount: number; totalHours: number; totals?: KindTotals;
  items: Array<{ shiftId: string; taskTitle: string; startAt: string | null; serviceHours: number | null; kind?: TaskKind }>;
};
/** An archived year (serviceHistory): count / hours are 值勤; an item's fourth value is "training" or "event". */
export type ArchivedYear = {
  year: string; count: number; hours: number; trainingCount?: number; trainingHours?: number; eventCount?: number;
  items: Array<[string, string, number] | [string, string, number, string]>;
};
export type CurrentYear = { year: string; totals: KindTotals };
export type YearItem = { key: string; date: string; title: string; hours: number; kind: TaskKind };
export type YearRow = { year: string; label: string; totals: KindTotals; items: YearItem[] };

const kindCode = (value: unknown): TaskKind => (value === "training" || value === "event" ? value : "fixed");

export function archivedTotals(a: ArchivedYear): KindTotals {
  return { dutyCount: a.count, dutyHours: a.hours, trainingCount: a.trainingCount ?? 0, trainingHours: a.trainingHours ?? 0, eventCount: a.eventCount ?? 0 };
}

/** The rows of the fold: years still online first (整理中), then archived years, each newest first. */
export function yearRows(pending: PendingYear[], archived: ArchivedYear[]): YearRow[] {
  const rows: YearRow[] = pending.map((p) => ({
    year: p.year, label: p.year + "年（整理中）",
    totals: p.totals ?? { ...emptyTotals(), dutyCount: p.presentCount, dutyHours: p.totalHours },
    items: p.items.map((item) => ({ key: item.shiftId, date: item.startAt ? datePart(item.startAt) : "—", title: item.taskTitle, hours: item.serviceHours ?? 0, kind: item.kind ?? "fixed" })),
  }));
  const online = new Set(rows.map((r) => r.year));
  for (const a of [...archived].sort((x, y) => y.year.localeCompare(x.year))) {
    if (online.has(a.year)) continue; // an archived year is never also online; if it is, the online figures win
    rows.push({
      year: a.year, label: a.year + "年", totals: archivedTotals(a),
      items: a.items.map((item, i) => ({ key: a.year + "-" + i, date: item[0].replace(/-/g, "/"), title: item[1], hours: item[2], kind: kindCode(item[3]) })),
    });
  }
  return rows.sort((x, y) => y.year.localeCompare(x.year));
}
/** 歷年合計: every year in the fold and this year, by type. */
export function grandTotal(rows: YearRow[], current: CurrentYear | null): KindTotals {
  return rows.reduce((t, r) => sumTotals(t, r.totals), current?.totals ?? emptyTotals());
}
