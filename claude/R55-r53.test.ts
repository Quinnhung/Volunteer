// R53 (2026-12-19, D-095): the R52 volunteer screens are the only ones (the old layout and 「回到舊版畫面」 removed);
// 我的班表 shows until when the volunteer can cancel next to 「✓ 你已登記」 and, after that, 「不可取消，如需請假，請聯繫廠內人員」;
// 任務清單: 有名額 also lists shifts not open yet (grey 「… 開始登記」 button); 「依日期或任務查詢」 with a 「查詢」 button.
import "./quiet-logs";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };

const { inGapList, hasGap, cancelUntilText, LEAVE_TEXT } = await import("../src/VolunteerShifts");
const { errorText } = await import("../src/scheduleFormat");
const base = { status: "published", signupState: "open", myStatus: null as string | null, remaining: 2 as number | null, startAt: "2026-12-30T01:00:00Z" };
// ================================================================ 1. 有名額 includes shifts not open yet
check("open with places: in 有名額 (as before)", inGapList(base) && hasGap(base));
check("not open yet: in 有名額 now (hasGap stays false: it cannot be signed up for yet)", inGapList({ ...base, signupState: "not_yet" }) && !hasGap({ ...base, signupState: "not_yet" }));
check("not open yet but no limit: in 有名額", inGapList({ ...base, signupState: "not_yet", remaining: null }));
check("not open yet and no place (already filled by an admin), cancelled or mine: not in 有名額",
  !inGapList({ ...base, signupState: "not_yet", remaining: 0 }) && !inGapList({ ...base, signupState: "not_yet", status: "cancelled" }) && !inGapList({ ...base, signupState: "not_yet", myStatus: "active" }));
check("closed / started / full: not in 有名額", ["closed", "started"].every(state => !inGapList({ ...base, signupState: state })) && !inGapList({ ...base, remaining: 0 }));

// ================================================================ 2. the words
check("until when: 12/27（日）上午 9:00後，不可自行取消 (Taiwan time)", cancelUntilText("2026-12-27T01:00:00Z") === "12/27（日）上午 9:00後，不可自行取消", cancelUntilText("2026-12-27T01:00:00Z"));
check("after that: 不可取消，如需請假，請聯繫廠內人員", LEAVE_TEXT === "不可取消，如需請假，請聯繫廠內人員");
check("server answers use the same words", errorText("CANCEL_DEADLINE_PASSED") === "已過可自行取消的時間，如需請假，請聯繫廠內人員" &&
  errorText("CHANGE_DEADLINE_PASSED") === "已過可自行修改的時間，如需調整，請聯繫廠內人員");

const shifts = read("src/VolunteerShifts.tsx");
check("✓ 你已登記 then (a little apart, another colour) until when, only while the volunteer can cancel",
  shifts.includes("{canCancel ? <span className=\"simple-until\">{cancelUntilText(item.cancelDeadline)}</span> : null}") && /\.simple-until \{[^}]*margin-left: 10px;[^}]*background: #e8eef6;/.test(read("src/styles.css")));
check("詳細說明 no longer says 可以自己取消到", !shifts.includes("可以自己取消到"));
check("past it: the line on a coloured background", shifts.includes('{!canCancel ? <p className="simple-leave">{LEAVE_TEXT}</p> : null}') && /\.simple-leave \{[^}]*background: #fbefd9;/.test(read("src/styles.css")));
check("登記成功: the small words say until when and who to ask", shifts.includes("`${cancelUntilText(deadline)}，如需請假，請聯繫廠內人員`") && !shifts.includes("請聯絡管理員"));
check("not open yet: a grey button in the place of 我要登記 that cannot be pressed",
  shifts.includes('<button className="btn btn-block btn-notyet" type="button" disabled>{shortWhen(item.signupOpensAt)} 開始登記</button>') &&
  !shifts.includes("開始登記</p>") && /\.btn-notyet, \.btn-notyet:disabled \{[^}]*border: 2px dashed/.test(read("src/styles.css")));

// ================================================================ 3. 依日期或任務查詢 with 查詢
check("the box: 依日期或任務查詢 (我的班表: 依日期查詢), only 依日期／依任務 inside (no 有名額)",
  shifts.includes('withModes ? "依日期或任務查詢" : "依日期查詢"') && shifts.includes("{QUERY_MODES.map(key => (") && !shifts.includes("其他看法"));
check("typing dates changes nothing until 查詢", shifts.includes("onChange={event => setDraftFrom(event.target.value)}") && shifts.includes("onChange={event => setDraftTo(event.target.value)}") &&
  shifts.includes('<button className="btn btn-primary btn-block" type="button" onClick={runQuery}>查詢</button>'));
check("查詢: dates (swapped if reversed) and the view apply, the box closes, the page goes to the top of the list",
  shifts.includes("if (from && to && to < from) [from, to] = [to, from];") && shifts.includes("if (view === \"open\") chooseMode(draftMode);") &&
  shifts.includes("setQueryOpen(false);") && shifts.includes("setJump(n => n + 1);") && shifts.includes('listTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });'));
check("the top line says what is shown and goes back (R55: also the task)", shifts.includes(": `目前看：${MODE_LABEL[mode]}${filtering ? `・${rangeText}（${shownCount} 個）` : \"\"}`;") &&
  shifts.includes("onClick={() => { clearDates(); chooseMode(\"gaps\"); }}>回到有名額</button>") && shifts.includes("的班次（{shown.length} 個）"));
check("the list top is not hidden under the 3 buttons", read("src/styles.css").includes(".simple { scroll-margin-top: 84px; }"));

// ================================================================ 4. one layout
const app = read("src/App.tsx");
check("old layout removed: no app-header, no 回到舊版, no simple switch", !app.includes('className="app-header"') && !app.includes("leaveSimpleUi") && !app.includes("simpleUi()") && !app.includes("const [simple"));
check("files: SimpleShifts.tsx gone (VolunteerShifts.tsx is the new screen)", !existsSync(join(root, "src/SimpleShifts.tsx")) && shifts.includes("export default function VolunteerShifts({ csrfToken, view, onGoOpen }"));
check("admins: volunteer tabs use the same screens, admin tabs unchanged", app.includes("{active === \"mine\" ? <VolunteerShifts key=\"mine\"") && !app.slice(app.indexOf("function adminPanel")).slice(0, 3000).includes("VolunteerShifts"));
check("the header shows the name and the role", app.includes("{account.displayName || \"已登入\"}・{identityLabel(account)}"));
const views = read("src/AnnouncementViews.tsx");
check("one announcement board (the old one with the pinned text always open removed)", !views.includes("SimpleBoard") && !views.includes("vfs_board_folded") && (views.match(/export function AnnouncementBoard/g) ?? []).length === 1);
const photo = read("src/PhotoUpload.tsx");
check("upload page: one layout, no simple switch; drag and drop still works on computers", !photo.includes("simple?: boolean") && !photo.includes("if (simple)") &&
  photo.includes("onDragOver={dropEnabled ? onDragOver : undefined}") && photo.includes("onDrop={dropEnabled ? onDrop : undefined}"));
const ui = read("src/simpleUi.ts");
check("an old /new link still opens the site; the R52 choice is cleaned up", ui.includes("write(OLD_UI_KEY, null);") && !ui.includes("export function simpleUi") && !ui.includes("leaveSimpleUi"));

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
if (failures) process.exit(1);
