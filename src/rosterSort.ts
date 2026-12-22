// R61 (D-102): how 志工名冊 is sorted. Only volunteers are sorted: applications waiting for review stay on top and
// 已退回 ones at the bottom. An empty value (no volunteer number, never signed in) is always last, in both directions.
export type SortKey = "name" | "code" | "login" | "hours" | "training" | "events";
export type SortDir = "asc" | "desc";
export type RosterSort = { key: SortKey; dir: SortDir };
export type SortableMember = {
  volunteerCode: string; lastLoginAt: string | null; serviceHours: number; trainingHours?: number; eventCount?: number;
};

export const SORT_KEYS: Array<[SortKey, string]> = [
  ["name", "姓名"], ["code", "志工編號"], ["login", "最近登入"], ["hours", "執勤時數"], ["training", "訓練時數"], ["events", "活動次數"],
];
export const DEFAULT_SORT: RosterSort = { key: "name", dir: "asc" };

/** The first click: names and numbers from the start, the latest sign-in and the most hours first. */
export const firstDir = (key: SortKey): SortDir => (key === "name" || key === "code" ? "asc" : "desc");
export const flip = (dir: SortDir): SortDir => (dir === "asc" ? "desc" : "asc");
/** Choosing the column already in use turns the order around. */
export const nextSort = (now: RosterSort, key: SortKey): RosterSort => ({ key, dir: now.key === key ? flip(now.dir) : firstDir(key) });

export function dirText({ key, dir }: RosterSort): string {
  if (key === "login") return dir === "desc" ? "新到舊" : "舊到新";
  if (key === "name" || key === "code") return dir === "asc" ? "正序" : "倒序";
  return dir === "desc" ? "多到少" : "少到多";
}

function valueOf(member: SortableMember, key: SortKey): string | number | null {
  if (key === "code") return member.volunteerCode || null;
  if (key === "login") { const ms = member.lastLoginAt ? Date.parse(member.lastLoginAt) : NaN; return Number.isNaN(ms) ? null : ms; }
  if (key === "hours") return member.serviceHours;
  if (key === "training") return member.trainingHours ?? 0;
  return member.eventCount ?? 0;
}
const byCode = new Intl.Collator("en", { numeric: true });

/** `rows` come in name order (the server sorts them); equal values keep that order in both directions. */
export function sortRoster<T extends { status: string; member?: SortableMember }>(rows: T[], sort: RosterSort): T[] {
  const members = rows.filter(row => row.member);
  if (sort.key === "name") {
    if (sort.dir === "desc") members.reverse();
  } else {
    const sign = sort.dir === "asc" ? 1 : -1;
    members.sort((a, b) => {
      const x = valueOf(a.member!, sort.key), y = valueOf(b.member!, sort.key);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return sign * (typeof x === "string" ? byCode.compare(x, String(y)) : x - Number(y));
    });
  }
  return [...rows.filter(row => !row.member && row.status === "pending"), ...members, ...rows.filter(row => !row.member && row.status !== "pending")];
}
