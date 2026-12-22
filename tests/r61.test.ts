// R61 (2026-12-22, D-102): 志工名冊 — compact rows and sorting by number, sign-in and hours; the big buttons of the
// volunteer screens (R52) no longer reach the admin tabs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SORT, SORT_KEYS, dirText, firstDir, nextSort, sortRoster } from "../src/rosterSort";
import type { SortKey, SortDir } from "../src/rosterSort";

const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 700))); if (!c) failures++; };

// ================================================================ 1. sorting
const m = (id: string, volunteerCode: string, lastLoginAt: string | null, serviceHours: number, trainingHours?: number, eventCount?: number) =>
  ({ id, status: "active", member: { volunteerCode, lastLoginAt, serviceHours, trainingHours, eventCount } });
// in name order, as the server sends them
const rows = [
  { id: "pend", status: "pending" },
  m("a", "V10", "2026-12-01T00:00:00Z", 6, 6, 1), m("b", "V2", null, 21, 0), m("c", "", "2026-12-14T00:00:00Z", 6, 3, 2),
  m("d", "03", "2026-12-13T00:00:00Z", 104), m("e", "", "2026-11-30T00:00:00Z", 0, 12.5),
  { id: "rej", status: "rejected" },
];
const order = (key: SortKey, dir: SortDir) => sortRoster<{ id: string; status: string; member?: any }>(rows, { key, dir }).map((r) => r.id).join(" ");
const expect = (name: string, got: string, want: string) => check(name, got === want, { got, want });
check("starts with 姓名, as before; the list itself is not changed", DEFAULT_SORT.key === "name" && order("name", "asc") === rows.map((r) => r.id).join(" "));
expect("姓名 the other way round", order("name", "desc"), "pend e d c b a rej");
expect("志工編號: numbers by value (V2 before V10), no number last", order("code", "asc"), "pend d b a c e rej");
expect("志工編號 the other way round: no number still last", order("code", "desc"), "pend a b d c e rej");
expect("最近登入: the latest first, never signed in last", order("login", "desc"), "pend c d a e b rej");
expect("最近登入 oldest first: never signed in still last", order("login", "asc"), "pend e a d c b rej");
expect("執勤時數: the most first; the same hours keep the name order", order("hours", "desc"), "pend d b a c e rej");
expect("執勤時數: the fewest first; the same hours keep the name order", order("hours", "asc"), "pend e a c b d rej");
expect("訓練時數 (a missing value counts as 0)", order("training", "desc"), "pend e a c b d rej");
expect("活動次數", order("events", "desc"), "pend c a b d e rej");
check("a new column starts with its usual order; the same column again turns it around", firstDir("code") === "asc" && firstDir("login") === "desc" && firstDir("hours") === "desc" &&
  JSON.stringify(nextSort(DEFAULT_SORT, "hours")) === '{"key":"hours","dir":"desc"}' && JSON.stringify(nextSort({ key: "hours", dir: "desc" }, "hours")) === '{"key":"hours","dir":"asc"}');
check("the order in words", dirText({ key: "login", dir: "desc" }) === "新到舊" && dirText({ key: "hours", dir: "desc" }) === "多到少" && dirText({ key: "training", dir: "asc" }) === "少到多" && dirText(DEFAULT_SORT) === "正序");

// ================================================================ 2. the page
const page = read("src/VolunteerRoster.tsx"), css = read("src/styles.css");
check("every sortable column has a title button; phones get a menu with the same choices", SORT_KEYS.every(([key, label]) => page.includes(`<SortTh by="${key}" `) && page.includes(">" + label + "</SortTh>")) &&
  page.includes("aria-sort=") && page.includes("SORT_KEYS.map(") && /@media \(max-width: 640px\) \{\s*\.roster-bar[^}]*\}\s*\.roster-sort \{ display: flex;/.test(css));
check("no rule makes every button of the signed-in page big (R52's 「.app-simple .btn」)", !/(^|[\s,}])\.app-simple \.btn\b/m.test(css.replace(/\/\*[^]*?\*\//g, "")));
check("volunteer screens, header, announcement, messages and 問題回報 keep the 48px buttons",
  css.includes(".simple-header .btn, .simple-panel .btn, .simple-board .btn, .big-notice .btn, .app-simple > .dialog-backdrop .btn { min-height: 48px;"));
check("roster buttons: 28px in the table, 34px on phones; the two buttons stay on one line", css.includes(".roster-table .btn-small { min-height: 28px;") &&
  css.includes(".roster-table .btn-small { min-height: 34px;") && css.includes(".roster-table .roster-actions { flex-wrap: nowrap;"));

// ================================================================ 3. docs
check("docs: D-102, OPERATIONS 第 38 節, TEST_RECORD §43", read("docs/DECISIONS.md").includes("| D-102 |") && read("docs/DECISIONS.md").includes("## D-102：") &&
  read("docs/OPERATIONS.md").includes("## 38.") && read("docs/TEST_RECORD.md").includes("## 43. R61"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED");
if (failures) process.exit(1);
