// R45 (2026-12-11, D-086): the site and the LINE cards use inviting words instead of pressing or refusing ones —
// 有名額, 尚有 N 位, 即將開始, 未出席, 加入候補, 退回, 新成員加入方式（自由申請／僅限邀請）, and "開始前 24 小時內如需…，請聯絡
// 管理員". Only the words on the screen change: the stored values (absent, rejected, closed), "#gaps", the API paths, the
// error and audit codes stay, and the old LINE command /缺額班次 still works.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultSettings, GATE_CLOSED_TEXT, NOT_MEMBER_TEXT } from "../src/siteConfig";
import { errorText } from "../src/scheduleFormat";
import {
  COMMANDS, dayMessage, groupHelpMessage, helpMessage, hoursMessage, myMessage, openMessage, outsiderMessage, parseCommand, shiftsMessage, weekMessage,
} from "../worker/line-bot";
import { ACTION_LABELS } from "../worker/backup";

let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");
/** the file without comments (a "//" inside a string such as a URL also cuts the rest of that line — that only hides text) */
const code = (file: string) => read(file).replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const T = (x: unknown) => JSON.stringify(x);

const SITE = "https://vfs.test";
const settings = { ...defaultSettings(), orgName: "新店廠志工隊" };
const DAY = 86400_000;
const NOW = Date.parse("2026-12-11T02:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

// ================================================================ 1. no old word on any screen or card
const SCREENS = [
  "src/VolunteerShifts.tsx", "src/TaskAttention.tsx", "src/VolunteerRoster.tsx", "src/AdminShiftCard.tsx", "src/VolunteerSchedule.tsx",
  "src/MemberAccess.tsx", "src/App.tsx", "src/LineBotPanel.tsx", "src/siteConfig.ts", "src/scheduleFormat.ts", "worker/line-bot.ts", "worker/sheets.ts",
];
const OLD = ["缺額", "還缺", "急需", "缺人", "缺席", "退件", "拒絕", "外部人員", "門禁", "無法自行", "不能自行", "已過取消期限", "名額已滿，加入候補", "尚無", "目前剩", "成員專用", "僅限本隊成員", "未通過"];
const leftovers: string[] = [];
for (const file of SCREENS) {
  // the old command stays as an alias (and is named in the help so admins know it still works)
  const text = code(file).replace(/\/缺額班次|\/缺額任務/g, ""); // R46: /缺額任務 is an old-style alias too
  for (const word of OLD) if (text.includes(word)) leftovers.push(file + ": " + word);
}
check("no old word on the screens, the LINE cards or the spreadsheet (comments and the /缺額班次 alias aside)", leftovers.length === 0, leftovers);
const remaining = SCREENS.filter(file => /["`]剩 |，剩 |剩 \$\{/.test(code(file)));
check("no 剩 N in the places text (尚有 N 位 / 尚有 N 人次)", remaining.length === 0, remaining);

// ================================================================ 2. 任務清單 (VolunteerShifts)
const shifts = read("src/VolunteerShifts.tsx");
check("first view is 有名額; its key and the LINE link #gaps stay", shifts.includes('{ key: "gaps", label: "有名額" }') && shifts.includes('if (hash === "#gaps") return "gaps";'));
check("chips: amber 即將開始 within 3 days, green 尚有 N 位 (was red 急需 and amber 還缺)",
  shifts.includes('<StatusChip tone="amber">即將開始</StatusChip>') && shifts.includes('<StatusChip tone="green">尚有 {item.remaining} 位</StatusChip>'));
check("hint names 即將開始; empty: 目前開放的班次皆已額滿 with the link to 依日期; date range: 這段日期沒有尚有名額的班次",
  shifts.includes("天內開始的標「即將開始」") && shifts.includes("目前開放的班次皆已額滿，可以到") && shifts.includes('"這段日期沒有尚有名額的班次"'));
check("places: 已登記 2／5，尚有 3 位; short: 尚有 N／M 位; flexible: 尚有 N 人次 (row and task card)",
  shifts.includes("`，尚有 ${item.remaining} 位`") && shifts.includes("`尚有 ${item.remaining}${isFlexible(item)") &&
  shifts.includes("人次，尚有 ${item.taskRemaining ?? 0} 人次`") && shifts.includes("人次，尚有 {group.shifts[0].taskRemaining ?? 0} 人次；"));
check("waitlist: button 加入候補, confirm 目前名額已滿，要登記候補「…」嗎？有空位時將由管理員協助遞補。",
  shifts.includes('onClick={() => void act(item, "waitlist")}>加入候補</button>') &&
  shifts.includes("`目前名額已滿，要登記候補「${label}」嗎？有空位時將由管理員協助遞補。`") && shifts.includes('"已加入候補，有空位時將由管理員協助遞補"'));
check("within 24 hours: 如需調整／如需請假或取消，請聯絡管理員 (row, card, intro)",
  shifts.includes("開始前 24 小時內如需調整，請聯絡管理員</span>") && shifts.includes("<p className=\"hint\">開始前 24 小時內如需請假或取消，請聯絡管理員。</p>") &&
  shifts.includes("開始前 24 小時內如需請假或取消，請聯絡管理員。「彈性時段」"));
check("服務紀錄: 未出席 (still the stored value absent)", shifts.includes('record.attendance === "absent" ? <StatusChip tone="red">未出席</StatusChip>'));
check("server messages: CANCEL_DEADLINE_PASSED, CHANGE_DEADLINE_PASSED, MEMBER_GATE_CLOSED",
  errorText("CANCEL_DEADLINE_PASSED") === "開始前 24 小時內如需請假或取消，請聯絡管理員" && errorText("CHANGE_DEADLINE_PASSED") === "開始前 24 小時內如需調整，請聯絡管理員" &&
  errorText("MEMBER_GATE_CLOSED") === "目前採邀請制，新夥伴請向管理員索取專屬邀請連結",
  [errorText("CANCEL_DEADLINE_PASSED"), errorText("CHANGE_DEADLINE_PASSED"), errorText("MEMBER_GATE_CLOSED")]);

// ================================================================ 3. admin screens
const attention = read("src/TaskAttention.tsx");
check("待處理: 近期尚有名額（未來 7 天）, N 班・尚有 N 位, row chip 尚有 N 位, 出席或未出席",
  attention.includes('"近期尚有名額（未來 7 天）"') && attention.includes("`${attention.shortCount} 班・尚有 ${attention.shortMissing} 位`") &&
  attention.includes('<StatusChip tone="amber">尚有 {shift.remaining} 位</StatusChip>') && attention.includes("都已標好出席或未出席。"));
const card = read("src/AdminShiftCard.tsx");
check("名單: chip and button 未出席, 已標記未出席 (the request still sends absent)",
  card.includes('<StatusChip tone="red">未出席</StatusChip>') && card.includes('onClick={() => mark(reg, "absent")}>未出席</button>') && card.includes('"已標記未出席"') &&
  card.includes('attendance === "present" ? { attendance, hours: hours ?? null } : { attendance }'));
check("志工名冊 → 排班: 未出席", read("src/VolunteerSchedule.tsx").includes('<StatusChip tone="red">未出席</StatusChip>'));
const roster = read("src/VolunteerRoster.tsx");
check("志工名冊: 2-character 退回, 曾退回 N 次, buttons 退回／確定退回, 已退回「…」的申請, filter 已退回 (status rejected)",
  roster.includes('<StatusChip tone="gray">退回</StatusChip>') && roster.includes("（曾退回 {a.rejectedCount} 次）") && roster.includes(">確定退回</button>") &&
  roster.includes('setRejecting({ key: row.key, note: "" }); }}>退回</button>') && roster.includes("`已退回「${row.name}」的申請`") &&
  roster.includes('["rejected", "已退回"]') && roster.includes('reviewUrl(row, "reject")'));
const app = read("src/App.tsx");
check("applicant: 志工申請已退回; 您先前的申請已退回，可以修改後重新送出 (still application === rejected)",
  app.includes('if (account.roles.application === "rejected") return "志工申請已退回";') && app.includes('<p className="feedback feedback-warn">您先前的申請已退回，可以修改後重新送出。</p>'));

// ================================================================ 4. 新成員加入方式 and the turned-away login
check("texts: 目前採邀請制…專屬邀請連結。 and 此 LINE 帳號尚未加入本隊。",
  GATE_CLOSED_TEXT === "目前採邀請制，新夥伴請向管理員索取專屬邀請連結。" && NOT_MEMBER_TEXT === "此 LINE 帳號尚未加入本隊。");
check("login turned away: 此 LINE 帳號尚未加入本隊。目前採邀請制… in amber (not red); the home page's 第一次使用 shows only the second sentence",
  app.includes("{loginClosed ? <p className=\"feedback feedback-warn\" role=\"status\">{NOT_MEMBER_TEXT}{GATE_CLOSED_TEXT}</p> : null}") &&
  app.includes('site.memberGate === "closed" ? { ...site, firstUse: GATE_CLOSED_TEXT } : site'));
check("系統設定: fold 新成員加入方式與邀請連結 (id kept) with 僅限邀請／自由申請",
  app.includes('<Fold id="member-access" title="新成員加入方式與邀請連結" note={site.memberGate === "closed" ? "僅限邀請" : "自由申請"}>'));
const access = read("src/MemberAccess.tsx");
check("panel: 目前：僅限邀請／自由申請, buttons 切換為僅限邀請／切換為自由申請, results 已切換為…, confirm names the home text",
  access.includes('{closed ? "目前：僅限邀請" : "目前：自由申請"}') && access.includes('{closed ? "切換為自由申請" : "切換為僅限邀請"}') &&
  access.includes('closed ? "已切換為自由申請" : "已切換為僅限邀請"') && access.includes("確定要切換為「僅限邀請」？") && access.includes("GATE_CLOSED_TEXT.replace(/。$/, \"\")") &&
  access.includes("新夥伴需透過下方的邀請連結加入") && access.includes('{ closed: !closed }'));
check("invite panel: 目前新成員加入方式為「僅限邀請」／「自由申請」",
  access.includes("目前新成員加入方式為「僅限邀請」，新夥伴需透過邀請連結加入。") && access.includes("目前新成員加入方式為「自由申請」"));

// ================================================================ 5. LINE cards
// R46 (D-087): the group commands say 任務 (有名額任務); 有名額班次 and 缺額班次 stay as aliases
check("/有名額任務 (R46), /有名額班次, the old /缺額班次 and /open are one command", T(COMMANDS.open) === T(["/有名額任務", "/有名額班次", "/缺額班次", "/缺額任務", "/open"]) &&
  ["/有名額任務", "/有名額班次", "/缺額班次", "/open", "/OPEN", "　/有名額班次　"].every(word => parseCommand(word)?.cmd === "open"));
const listItem = (startMs: number, remaining: number | null, title = "淨灘") =>
  ({ taskTitle: title, location: "海邊", startAt: iso(startMs), endAt: iso(startMs + 2 * 3600_000), remaining, kind: "fixed", signupState: "open", myStatus: null, latestStartAt: null }) as never;
let m = openMessage([listItem(NOW + DAY, 2), listItem(NOW + 3 * DAY, 3, "環境教育")], settings, SITE) as any;
check("有名額任務 card: title, 尚有 N 位, alt 尚有 5 位名額, button to #gaps",
  m.contents.header.contents[0].text === "有名額任務" && T(m).includes("尚有 2 位") && T(m).includes("尚有 3 位") &&
  m.altText === "有名額任務：未來 14 天有 2 個班次，尚有 5 位名額" && T(m).includes(SITE + "/#gaps"), m.altText);
m = openMessage([], settings, SITE) as any;
check("有名額任務 empty: 未來 14 天的任務皆已額滿。", T(m).includes("未來 14 天的任務皆已額滿。") && m.altText === "有名額任務：未來 14 天的任務皆已額滿", m.altText);
const lineShift = (startMs: number, remaining: number | null, names: string[]) => ({
  id: "s" + startMs, taskTitle: "淨灘", location: "海邊", startAt: iso(startMs), endAt: iso(startMs + 3 * 3600_000), flexible: false, taskKind: "duty",
  remaining, registered: names.map(name => ({ name, startAt: null })), waitlisted: [],
}) as never;
m = dayMessage([lineShift(NOW + 3600_000, 3, []), lineShift(NOW + 5 * 3600_000, 1, ["陳小明"])], NOW, "今日班表", settings, SITE) as any;
check("班表 card: nobody yet -> 已登記（0）：歡迎登記; places -> 尚有 N 位; alt 尚有 4 位名額",
  T(m).includes("已登記（0）：歡迎登記") && T(m).includes("尚有 3 位") && T(m).includes("已登記（1）：陳小明") && T(m).includes("尚有 1 位") && m.altText.endsWith("2 個班次，尚有 4 位名額"), m.altText);
m = weekMessage([lineShift(NOW + 3600_000, 0, ["甲", "乙"])], NOW, "本週班表", settings, SITE) as any;
check("full shift: 已額滿, no 尚有 in the alt", T(m).includes("已額滿") && m.altText.endsWith("1 個班次"), m.altText);
m = shiftsMessage([listItem(NOW + DAY, 2), listItem(NOW + 2 * DAY, 0)], settings, SITE, []) as any;
check("任務清單 card: 可登記・尚有 N 位, 額滿・可候補", T(m).includes("可登記・尚有 2 位") && T(m).includes("額滿・可候補"));
const mine = (startMs: number) => ({ taskTitle: "淨灘", location: "", startAt: iso(startMs), endAt: iso(startMs + 2 * 3600_000), myStartAt: null, status: "active", flexible: false }) as never;
m = myMessage([mine(NOW + 5 * 3600_000), mine(NOW + 3 * DAY)], "陳小明", settings, SITE, [], NOW) as any;
const buttons = m.contents.footer.contents.map((b: any) => [b.action.label, b.action.uri]);
check("我的班表 card: within 24 h -> 開始前 24 小時內如需請假或取消，請聯絡管理員; later -> 可取消至; button 找有名額的班次 to #gaps",
  T(m).includes("開始前 24 小時內如需請假或取消，請聯絡管理員") && T(m).includes("可取消至") && T(buttons[1]) === T(["找有名額的班次", SITE + "/#gaps"]), buttons);
m = hoursMessage({ year: "2026", totals: null, items: [
  { attendance: "absent", kind: "duty", serviceHours: null, startAt: iso(NOW - DAY), taskTitle: "淨灘" },
  { attendance: "present", kind: "duty", serviceHours: 3, startAt: iso(NOW - 2 * DAY), taskTitle: "環境教育" },
] } as never, "陳小明", settings, SITE, []) as any;
check("我的時數 card: 未出席 (absent), 出席 3 小時", T(m).includes("\"未出席\"") && T(m).includes("出席 3 小時") && !T(m).includes("缺席"));
m = groupHelpMessage(settings) as any;
check("/群組指令: /有名額任務（/open）尚有名額的任務, old words still named; 下週…任務與名額 (R46)",
  T(m).includes("/有名額任務（/open）") && T(m).includes("未來 14 天尚有名額的任務") && T(m).includes("舊的指令（例如 /今日班表、/有名額班次）也照樣可用") &&
  T(m).includes("下週一到週日的任務與名額") && m.altText === "群組指令：/今日任務 /明日任務 /本週任務 /下週任務 /未來5天任務 /有名額任務", m.altText);
check("admin 功能選單 lists /有名額任務", T(helpMessage(settings, SITE, true)).includes("/有名額任務") && !T(helpMessage(settings, SITE, true)).includes("/缺額班次"));
m = outsiderMessage(settings) as any;
check("outsider: 歡迎來到「新店廠志工隊」！此帳號提供本隊成員查詢班表使用。 and the second line kept",
  m.altText === "歡迎來到「新店廠志工隊」！此帳號提供本隊成員查詢班表使用。" && T(m).includes("本隊志工若剛完成加入手續，請等管理員核准後再試。"), m.altText);
check("系統設定 → LINE 機器人 help: /有名額任務, old words work, outsiders get a welcome (R46 layout)",
  read("src/LineBotPanel.tsx").includes("<dt>/有名額任務</dt>") && read("src/LineBotPanel.tsx").includes("舊的指令（例如 /今日班表、/有名額班次）也照樣可用") &&
  read("src/LineBotPanel.tsx").includes("不論傳什麼都只會收到歡迎訊息"));

// ================================================================ 6. spreadsheet and audit labels
check("試算表 登記紀錄 出勤: 未出席 for absent", code("worker/sheets.ts").includes('reg.attendance === "absent" ? "未出席" : "未確認"'));
check("操作紀錄 labels: 退回志工申請, 新成員加入方式改為僅限邀請／自由申請 (codes unchanged)",
  ACTION_LABELS.application_reject === "退回志工申請" && ACTION_LABELS.member_gate_close === "新成員加入方式改為僅限邀請" &&
  ACTION_LABELS.member_gate_open === "新成員加入方式改為自由申請", [ACTION_LABELS.application_reject, ACTION_LABELS.member_gate_close, ACTION_LABELS.member_gate_open]);

// ================================================================ 7. nothing stored changes
const worker = ["worker/scheduling.ts", "worker/applications.ts", "worker/siteSettings.ts", "worker/invites.ts"].map(read).join("\n");
check("stored values and codes unchanged: absent, rejected, closed／open, MEMBER_GATE_CLOSED, application_reject, member_gate_close",
  worker.includes('"absent"') && worker.includes('"rejected"') && worker.includes('memberGate: body.closed ? "closed" : "open"') && worker.includes('"MEMBER_GATE_CLOSED"') &&
  worker.includes("application_reject") && worker.includes("member_gate_close"));
check("every LINE sign-up button still opens /#gaps", (read("worker/line-bot.ts").match(/site \+ "\/#gaps"/g) ?? []).length >= 5);

// ================================================================ 8. docs
const decisions = read("docs/DECISIONS.md"), ops = read("docs/OPERATIONS.md"), prd = read("docs/PRD.md"), record = read("docs/TEST_RECORD.md");
check("DECISIONS D-086 with the word table and what stays", decisions.includes("## D-086：介面與 LINE 卡片用詞正向化（R45）") && decisions.includes("| D-086 |") &&
  decisions.includes("不改**資料庫的值") && decisions.includes("琥珀色「即將開始」"));
check("OPERATIONS 第 27 節 (words, /缺額班次 still works, spreadsheet formulas) and 第 18 節 renamed",
  ops.includes("## 27. 畫面用詞調整（R45）") && ops.includes("改成 `\"未出席\"`") && ops.includes("## 18. 新成員加入方式與邀請連結（R32）") && ops.includes("按「切換為僅限邀請」"));
check("PRD: /有名額任務 (R46; old words kept), 有名額, 未出席, 新成員加入方式", prd.includes("| `/有名額任務` |") && prd.includes("`/缺額班次`") && prd.includes("「有名額」（預設") &&
  prd.includes("「出席」「未出席」「改回未確認」") && prd.includes("### 6.11 新成員加入方式與邀請連結（D-073）"));
check("TEST_RECORD 第 28 節 and the r45 row", record.includes("## 28. R45 實測項目") && record.includes("| r45 |"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " FAILURE(S)");
if (failures) process.exitCode = 1;
