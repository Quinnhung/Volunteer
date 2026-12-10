// R40 (2026-12-10, D-081): the rows of 歷年服務紀錄 (ServiceHistory.tsx), kept apart from the component so the tests can
// use them. Dates of archived years come as "YYYY-MM-DD" and are shown as "YYYY/MM/DD".

const datePart = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 10).replace(/-/g, "/");

export type PendingYear = {
  year: string; presentCount: number; totalHours: number;
  items: Array<{ shiftId: string; taskTitle: string; startAt: string | null; serviceHours: number | null }>;
};
export type ArchivedYear = { year: string; count: number; hours: number; items: Array<[string, string, number]> };
export type CurrentYear = { year: string; count: number; hours: number };
export type YearRow = { year: string; label: string; count: number; hours: number; items: Array<{ key: string; date: string; title: string; hours: number }> };
/** The rows of the fold: years still online first (整理中), then archived years, each newest first. */
export function yearRows(pending: PendingYear[], archived: ArchivedYear[]): YearRow[] {
  const rows: YearRow[] = pending.map((p) => ({
    year: p.year, label: p.year + "年（整理中）", count: p.presentCount, hours: p.totalHours,
    items: p.items.map((item) => ({ key: item.shiftId, date: item.startAt ? datePart(item.startAt) : "—", title: item.taskTitle, hours: item.serviceHours ?? 0 })),
  }));
  const online = new Set(rows.map((r) => r.year));
  for (const a of [...archived].sort((x, y) => y.year.localeCompare(x.year))) {
    if (online.has(a.year)) continue; // an archived year is never also online; if it is, the online figures win
    rows.push({
      year: a.year, label: a.year + "年", count: a.count, hours: a.hours,
      items: a.items.map(([date, title, hours], i) => ({ key: a.year + "-" + i, date: date.replace(/-/g, "/"), title, hours })),
    });
  }
  return rows.sort((x, y) => y.year.localeCompare(x.year));
}
/** 歷年合計: every year in the fold and this year. */
export function grandTotal(rows: YearRow[], current: CurrentYear | null): { count: number; hours: number } {
  const total = rows.reduce((t, r) => ({ count: t.count + r.count, hours: t.hours + r.hours }), { count: current?.count ?? 0, hours: current?.hours ?? 0 });
  return { count: total.count, hours: Math.round(total.hours * 10) / 10 };
}

