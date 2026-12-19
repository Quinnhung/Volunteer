// R55 (2026-12-19, D-096): 依任務 asks for one task; times as 「下午 14:00」 on the site and in the LINE bot; the same
// words everywhere (聯繫廠內人員, 還有 N 個名額, 執勤, 出席, 服務紀錄, 用 LINE 登入, 請稍後再試一次); a page left open
// after a deploy is told to reload; Sunday's automatic backup is tried again on Monday (tests in r37).
import "./quiet-logs";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };

// ================================================================ 1. time words (src/timeText.ts)
const t = await import("../src/timeText");
const at = (s: string) => new Date(s).toISOString();
check("parts of the day: 上午 0–11, 中午 12, 下午 13–17, 晚上 18–23", [0, 11, 12, 13, 17, 18, 23].map(t.dayPart).join() === "上午,上午,中午,下午,下午,晚上,晚上");
check("clock: 上午 9:05, 中午 12:00, 下午 14:00, 晚上 23:30 (no leading zero)", t.clockText(at("2026-12-20T01:05:00Z")) === "上午 9:05" && t.clockText(at("2026-12-20T04:00:00Z")) === "中午 12:00" &&
  t.clockText(at("2026-12-20T06:00:00Z")) === "下午 14:00" && t.clockText(at("2026-12-20T15:30:00Z")) === "晚上 23:30");
check("range: the word only once — 下午 14:00–16:00, 上午 10:00–13:00", t.clockRange(at("2026-12-20T06:00:00Z"), at("2026-12-20T08:00:00Z")) === "下午 14:00–16:00" &&
  t.clockRange(at("2026-12-20T02:00:00Z"), at("2026-12-20T05:00:00Z")) === "上午 10:00–13:00");
check("day and time: 12/20（日）下午 14:00", t.whenText(at("2026-12-20T06:00:00Z")) === "12/20（日）下午 14:00");
const sf = await import("../src/scheduleFormat");
check("admin dates: weekday in one character (was 週日), clock stays 24-hour", sf.formatDateTime(at("2026-12-20T06:00:00Z")) === "12/20（日） 14:00" && !sf.formatDate(at("2026-12-21T01:00:00Z")).includes("週"),
  sf.formatDateTime(at("2026-12-20T06:00:00Z")));

// ================================================================ 2. 依任務 with one task
const vs = await import("../src/VolunteerShifts");
const sh = (id: string, taskId: string, title: string, start: string, status = "published") => ({ id, taskId, taskTitle: title, startAt: start, status }) as any;
const opts = vs.tasksOf([sh("a", "T2", "淨灘", "2026-12-24T01:00:00Z"), sh("b", "T1", "導覽", "2026-12-21T01:00:00Z"), sh("c", "T2", "淨灘", "2026-12-22T01:00:00Z"),
  sh("d", "T3", "已取消的", "2026-12-20T01:00:00Z", "cancelled")]);
check("選任務: tasks in order of their first shift, with counts; cancelled shifts not counted", JSON.stringify(opts) === JSON.stringify([{ taskId: "T1", title: "導覽", count: 1 }, { taskId: "T2", title: "淨灘", count: 2 }]), opts);
const shifts = read("src/VolunteerShifts.tsx");
check("依任務: a 選任務 list (全部任務 first) instead of the dates; 依日期: the dates", shifts.includes('{withModes && draftMode === "task" ? (') && shifts.includes('<option value="">全部任務</option>') &&
  shifts.includes("{option.title}（{option.count} 個）</option>"));
check("查詢: only one condition — the task clears the dates and the dates clear the task", shifts.includes('setDateFrom(""); setDateTo(""); setTaskId(draftTask);') && shifts.includes("setDateFrom(from); setDateTo(to); setTaskId(\"\");"));
check("one task: its shifts by time (no group titles); 全部任務: grouped as before", shifts.includes('} else if (mode === "date" || taskId) {') && shifts.includes(".filter(inRange).filter(inTask).sort(byStart)"));
check("top line: 目前看：淨灘（N 個） or 依任務（全部任務）; 回到有名額 clears it", shifts.includes("`目前看：${taskTitle}（${shownCount} 個）`") && shifts.includes('"目前看：依任務（全部任務）"') &&
  /function clearDates\(\) \{[^}]*setTaskId\(""\)/.test(shifts));

// ================================================================ 3. the same words everywhere
const files = (dir: string) => readdirSync(join(root, dir)).filter(f => /\.(ts|tsx)$/.test(f)).map(f => dir + "/" + f);
const code = [...files("src"), ...files("worker")].map(p => [p, read(p)] as const);
const having = (re: RegExp) => code.filter(([, s]) => re.test(s)).map(([p]) => p);
check("執勤 (not 值勤) everywhere", having(/值勤/).length === 0, having(/值勤/));
check("出席 (not 出勤) everywhere, except the built-in privacy notice people agreed to (kept word for word)", having(/出勤/).join() === "src/siteConfig.ts" &&
  (read("src/siteConfig.ts").match(/出勤/g) ?? []).length === 2 && read("src/siteConfig.ts").includes("班次登記、出勤與服務時數"), having(/出勤/));
check("用 LINE 登入 (not 使用 LINE 登入)", having(/使用 LINE 登入/).length === 0, having(/使用 LINE 登入/));
check("請稍後再試一次 and 請重新整理頁面 (one way each)", having(/請稍後再試(?!一次)/).length === 0 && having(/請重新整理(?!頁面)/).length === 0, [having(/請稍後再試(?!一次)/), having(/請重新整理(?!頁面)/)]);
check("no 「Session」 in what people read", !read("worker/index.ts").includes("網站 Session 設定尚未完成"));
check("volunteers are told to ask 廠內人員 (停權, 無法上傳, 超過 7 天)", read("src/App.tsx").includes("如有疑問請聯繫廠內人員") && read("src/PhotoUpload.tsx").includes("目前無法上傳，請聯繫廠內人員") &&
  sf.errorText("DELETE_WINDOW_PASSED") === "上傳超過 7 天，不能自己刪除了，請聯繫廠內人員");

// ================================================================ 4. the LINE bot says what the site says
const bot = await import("../worker/line-bot");
const { defaultSettings } = await import("../src/siteConfig");
const NOW = Date.parse("2026-12-19T02:00:00Z");
const item = (start: number, extra: Record<string, unknown>) => ({ taskTitle: "淨灘", location: "", startAt: new Date(start).toISOString(), endAt: new Date(start + 2 * 3600_000).toISOString(),
  remaining: 2, kind: "fixed", signupState: "open", myStatus: null, latestStartAt: null, ...extra }) as any;
const notYet = item(NOW + 3 * 86400_000, { signupState: "not_yet", signupOpensAt: "2026-12-20T15:00:00Z" });
check("任務清單 and 有名額任務 list a shift not open yet (as the site); cancelled and full-not-open left out",
  bot.signupShifts([notYet, item(NOW + 86400_000, { signupState: "not_yet", status: "cancelled" })], NOW).length === 1 &&
  bot.openShifts([notYet, item(NOW + 86400_000, { signupState: "not_yet", remaining: 0 })], NOW).length === 1);
const T = (m: unknown) => JSON.stringify(m);
const list = bot.shiftsMessage([notYet, item(NOW + 86400_000, {}), item(NOW + 2 * 86400_000, { remaining: 0 })], defaultSettings(), "https://vfs.test", []);
check("its words: 12/20（日）晚上 23:00 開始登記, 還有 2 個名額, 已額滿，可加入候補; times 上午 10:00–12:00",
  T(list).includes("12/20（日）晚上 23:00 開始登記") && T(list).includes("還有 2 個名額") && T(list).includes("已額滿，可加入候補") && T(list).includes("12/20（日）上午 10:00–12:00"), T(list).slice(0, 900));
const mine = bot.myMessage([{ taskTitle: "淨灘", location: "", startAt: new Date(NOW + 3 * 86400_000).toISOString(), endAt: new Date(NOW + 3 * 86400_000 + 7200_000).toISOString(), myStartAt: null, status: "active", flexible: false } as never,
  { taskTitle: "導覽", location: "", startAt: new Date(NOW + 3600_000).toISOString(), endAt: new Date(NOW + 7200_000).toISOString(), myStartAt: null, status: "active", flexible: false } as never], "王小明", defaultSettings(), "https://vfs.test", [], NOW);
check("我的班表: ✓ 你已登記, 「…後，不可自行取消」, and within 24 hours 「不可取消，如需請假，請聯繫廠內人員」",
  T(mine).includes("✓ 你已登記") && T(mine).includes("12/21（一）上午 10:00後，不可自行取消") && T(mine).includes("不可取消，如需請假，請聯繫廠內人員") && !T(mine).includes("可取消至"), T(mine).slice(0, 900));
const lineSrc = read("worker/line-bot.ts");
check("服務紀錄: the card's name and quick reply; 我的時數 still works", lineSrc.includes('hours: ["服務紀錄", "/服務紀錄", "我的時數", "/我的時數", "/hours"],') && lineSrc.includes('header("服務紀錄"') &&
  !/\[n\.mine, n\.open, "我的時數"/.test(lineSrc));

// ================================================================ 5. 網站已更新
const up = await import("../src/updateCheck");
const doc = (src: string | null) => ({ querySelector: () => (src === null ? null : { getAttribute: () => src }) }) as never;
check("own program file read from the page (null in development)", up.ownScript(doc("/assets/index-BSqAwdQv.js")) === "/assets/index-BSqAwdQv.js" && up.ownScript(doc(null)) === null &&
  up.ownScript(doc("/src/main.tsx")) === null);
const page = (name: string) => `<!doctype html><script type="module" crossorigin src="${name}"></script>`;
const fake = (body: string, ok = true) => (async () => new Response(body, { status: ok ? 200 : 500 })) as unknown as typeof fetch;
check("newer program -> true; same -> false; error or no file -> false (never a false alarm)",
  await up.newerVersion("/assets/index-A1.js", fake(page("/assets/index-B2.js"))) && !(await up.newerVersion("/assets/index-A1.js", fake(page("/assets/index-A1.js")))) &&
  !(await up.newerVersion("/assets/index-A1.js", fake("", false))) && !(await up.newerVersion("/assets/index-A1.js", fake("<html></html>"))) &&
  !(await up.newerVersion(null, fake(page("/assets/index-B2.js")))) && !(await up.newerVersion("/assets/index-A1.js", (async () => { throw new TypeError("Failed to fetch"); }) as never)));
const updateSrc = read("src/updateCheck.ts");
check("reads index.html with no cache, when the page comes back and every 30 minutes (at most every 5); never reloads by itself",
  updateSrc.includes('fetcher("/", { cache: "no-store", credentials: "same-origin" })') && updateSrc.includes("const CHECK_EVERY_MS = 30 * 60_000;") && updateSrc.includes("const MIN_GAP_MS = 5 * 60_000;") &&
  !updateSrc.includes("location.reload"));
const app = read("src/App.tsx");
check("the banner: 網站已更新，請按這裡重新整理 (a big button), on every screen", app.includes("const updateReady = useUpdateCheck();") && app.includes(">網站已更新，請按這裡重新整理</button>") &&
  (app.match(/\{offlineBanner\}/g) ?? []).length >= 2);

// ================================================================ 6. backup texts
check("manual backup without Workers KV: says when to try again", sf.errorText("BACKUP_STORAGE_UNAVAILABLE") === "今天的暫存空間（Workers KV）額度可能已用完，這次沒有備份。請明天早上 8 點後再按一次備份");
check("備份 card says Monday tries again", read("src/SystemBackup.tsx").includes("沒有成功時星期一同一時間再試一次"));
check("sessions are still cleaned once a week (Sunday's first run only)", read("worker/index.ts").includes("if (at.getUTCMinutes() === 0 && sunday) ctx.waitUntil(cleanSessions(env));"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
