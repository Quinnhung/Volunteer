// R34 (2026-12, beta feedback, D-075): 任務清單 (was 可登記班次) shows 有缺額／依日期／依任務 instead of cards/list,
// with 有缺額 (shifts that can be signed up for now and still need people, soonest first, 急需 within 3 days) as the
// default; 我的班表 is always by date; every default menu name is four characters (任務清單, 資料報表); the LINE
// sign-up buttons open "/#gaps". Two changes that cut database reads: coming back to the page reloads a screen only
// when its data is older than its own age limit (at least 60 seconds, the 任務管理 badge 5 minutes), and the photo
// upload lists are read again once per finished batch instead of after every file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSettings, tabField, TAB_KEYS } from "../src/siteConfig";
import { hasGap, isUrgent, savedMode, URGENT_DAYS } from "../src/VolunteerShifts";
import { shouldRefreshList } from "../src/PhotoUpload";
import { WAKE_MIN_AGE_MS } from "../src/dataCache";

let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");
const code = (file: string) => read(file).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

// ================================================================ menu names: four characters
const settings = defaultSettings();
const names = TAB_KEYS.map(key => settings[tabField(key)]);
check("every default menu name is four characters", names.every(name => [...name].length === 4), names);
check("可登記班次 -> 任務清單, 報表 -> 資料報表", settings[tabField("open")] === "任務清單" && settings[tabField("reports")] === "資料報表");
check("the other names are unchanged", ["mine", "photos", "apply", "tasks", "roster", "news", "system", "site"].map(k => settings[tabField(k as never)]).join() ===
  "我的班表,上傳照片,志工申請,任務管理,志工名冊,公告管理,系統設定,網站設定");
check("no screen spells out the old names", ["src/App.tsx", "src/VolunteerShifts.tsx", "src/Reports.tsx", "src/IssueReport.tsx", "src/VolunteerRoster.tsx"]
  .every(file => !code(file).includes("可登記班次") && !code(file).includes("「報表」")));

// ================================================================ 有缺額
const NOW = Date.parse("2026-12-10T02:00:00Z");
const at = (hours: number) => new Date(NOW + hours * 3600_000).toISOString();
const base = { status: "published", signupState: "open", myStatus: null as string | null, remaining: 2 as number | null, startAt: at(48) };
check("open, places left, not mine -> 有缺額", hasGap(base));
check("full (0 left) -> not 有缺額 (only waitlist)", !hasGap({ ...base, remaining: 0 }));
check("no limit (remaining null) -> 有缺額", hasGap({ ...base, remaining: null }));
check("already signed up or on the waitlist -> not 有缺額", !hasGap({ ...base, myStatus: "active" }) && !hasGap({ ...base, myStatus: "waitlisted" }));
check("cancelled shift -> not 有缺額", !hasGap({ ...base, status: "cancelled" }));
check("not open yet / closed / started / unavailable -> not 有缺額", ["not_yet", "closed", "started", "unavailable"].every(state => !hasGap({ ...base, signupState: state })));
check("急需: needs people and starts within " + URGENT_DAYS + " days", URGENT_DAYS === 3 && isUrgent(base, NOW) && isUrgent({ ...base, startAt: at(71) }, NOW));
check("not 急需: more than 3 days away, full or no limit", !isUrgent({ ...base, startAt: at(73) }, NOW) && !isUrgent({ ...base, remaining: 0 }, NOW) && !isUrgent({ ...base, remaining: null }, NOW));

// ================================================================ which view the page opens in
const store = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
check("first visit -> 有缺額", savedMode("#open") === "gaps" && savedMode("") === "gaps");
store.set("vfs-open-mode", "date");
check("remembered 依日期 is used", savedMode("#open") === "date");
store.set("vfs-open-mode", "task");
check("remembered 依任務 is used", savedMode("") === "task");
check("the LINE link #gaps always opens 有缺額", savedMode("#gaps") === "gaps");
store.set("vfs-open-mode", "cards");
check("an unknown remembered value -> 有缺額", savedMode("#open") === "gaps");
(globalThis as any).localStorage = { getItem: () => { throw new Error("blocked"); } };
check("storage blocked -> 有缺額, no error", savedMode("#open") === "gaps");
delete (globalThis as any).localStorage;

const shifts = read("src/VolunteerShifts.tsx");
// R45 (D-086): the first button reads 有名額 (the key and #gaps stay)
// R53 (D-095): 有名額 first; 依日期／依任務 under 「依日期或任務查詢」 (no 有名額 there, no count)
check("three views 有名額／依日期／依任務", shifts.includes('const MODE_LABEL: Record<OpenMode, string> = { gaps: "有名額", date: "依日期", task: "依任務" };') &&
  shifts.includes('const QUERY_MODES: OpenMode[] = ["date", "task"];'));
check("有缺額 is sorted by start time and filtered by the date range (R53: also not open yet)", shifts.includes("items.filter(inGapList).filter(inRange).sort(byStart)"));
check("cards/list choice is gone (also from 我的班表)", !shifts.includes("卡片（依任務）") && !shifts.includes("清單（依日期）") && !shifts.includes("vfs-mine-layout") && !shifts.includes("vfs-open-layout"));
check("有名額 empty: points to 依日期 for the waitlist", shifts.includes("目前的班次都已額滿") && shifts.includes('onClick={() => chooseMode("date")}'));
check("cards show until when to cancel (R53: next to ✓ 你已登記) and 登記截止 (詳細說明)", shifts.includes("{cancelUntilText(item.cancelDeadline)}") && shifts.includes("`登記截止：${shortWhen(item.signupClosesAt)}`"));

// ================================================================ links
const app = read("src/App.tsx");
check("#gaps opens the 任務清單 tab", /TAB_ALIAS[^\n]*gaps: "open"/.test(app));
const bot = code("worker/line-bot.ts");
check("LINE 到網站登記 buttons open #gaps (5 buttons), none open #open", (bot.match(/\/#gaps"/g) ?? []).length === 5 && !bot.includes('"/#open"'));

// ================================================================ fewer reads when coming back to the page
const cache = code("src/dataCache.ts");
check("coming back reloads only data older than the screen's age (at least 60 s)", WAKE_MIN_AGE_MS === 60_000 &&
  cache.includes("Date.now() - kept.at > Math.max(maxAgeMs, WAKE_MIN_AGE_MS)") && !cache.includes("5_000"));
check("the 任務管理 badge reloads the task list after 5 minutes, not 60 s", /BADGE_MAX_AGE_MS = 5 \* 60_000/.test(app) &&
  app.includes('useData<{ attention?: { pendingShifts?: number } }>(isAdmin ? "/api/admin/tasks" : null, BADGE_MAX_AGE_MS)'));

// ================================================================ photo lists: once per batch
check("lists are not read while the batch is still uploading", !shouldRefreshList(true, 5, 0));
check("read once when the batch has finished and something finished", shouldRefreshList(false, 5, 0));
check("not read again when nothing new finished, or after 清除已完成", !shouldRefreshList(false, 5, 5) && !shouldRefreshList(false, 0, 5));
// the effect in PhotoUpload, run as the states change during a batch of 50 files (3 at a time, one pause)
let refreshes = 0, last = 0;
const step = (busy: boolean, done: number) => { if (shouldRefreshList(busy, done, last)) refreshes++; if (!busy) last = done; };
for (let done = 0; done <= 49; done++) step(true, done);
step(false, 49); // one file paused: the queue stops
step(false, 49);
step(true, 49); step(false, 50); // 繼續 -> the last one finishes
check("a batch of 50 files (one paused, then resumed) reads the lists 2 times, not 50", refreshes === 2, refreshes);
const photo = read("src/PhotoUpload.tsx");
// R52: the new volunteer screens have their own copy of 我上傳的檔案 (3 lists: new, old, admin)
// R53: the old layout was removed (2 lists again: mine, admin)
check("both lists use the batch counter", (photo.match(/refreshKey=\{listVersion \+ deletedCount\}/g) ?? []).length === 2 && !photo.includes("doneCount + deletedCount"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
