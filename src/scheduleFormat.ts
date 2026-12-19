import { withTabNames } from "./siteState";

// Shared helpers for the scheduling screens. All times are shown and entered in Taiwan time (UTC+8, no daylight saving).
const TZ = "Asia/Taipei";
const OFFSET_MS = 8 * 3600_000;

/** "12/20（日）" — R55 (D-096): the weekday in one character everywhere (the browser wrote 「週日」) */
export function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(Date.parse(iso) + OFFSET_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${"日一二三四五六"[d.getUTCDay()]}）`;
}

export function formatTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("zh-TW", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  return formatDate(iso) + " " + formatTime(iso);
}

export function hoursText(hours: number, maxHours: number | null): string {
  return maxHours ? `${hours}～${maxHours} 小時` : `${hours} 小時`;
}

/** R20: start times a volunteer can pick in a flexible slot, every 30 minutes from `fromIso` to `toIso` (inclusive). */
export function startChoices(fromIso: string, toIso: string): string[] {
  const out: string[] = [];
  for (let ms = Date.parse(fromIso); ms <= Date.parse(toIso) && out.length < 48; ms += 1800_000) out.push(new Date(ms).toISOString());
  return out;
}

export function durationText(hours: number, maxHours: number | null): string {
  return maxHours ? `約 ${hours}～${maxHours} 小時` : `${hours} 小時`;
}

/**
 * "12/20（六）09:00–12:00（3 小時）" or "12/20（六）09:00 開始，約 2～3 小時";
 * R20 flexible slot: "12/20（六）08:30–12:00，自選開始時間，執勤 1～3 小時" (R55: a time range always uses –)
 */
export function shiftTimeText(shift: { startAt: string; durationHours: number; durationMaxHours: number | null; kind?: string; endAt?: string | null }): string {
  if (shift.kind === "flexible" && shift.endAt) {
    return `${formatDate(shift.startAt)} ${formatTime(shift.startAt)}–${formatTime(shift.endAt)}，自選開始時間，執勤 ${hoursText(shift.durationHours, shift.durationMaxHours)}`;
  }
  const start = formatDate(shift.startAt) + " " + formatTime(shift.startAt);
  if (shift.durationMaxHours) return `${start} 開始，${durationText(shift.durationHours, shift.durationMaxHours)}`;
  const end = new Date(Date.parse(shift.startAt) + shift.durationHours * 3600_000).toISOString();
  return `${start}–${formatTime(end)}（${durationText(shift.durationHours, null)}）`;
}

/** Taiwan date "YYYY-MM-DD" and time "HH:MM" of an ISO timestamp. */
export function taipeiParts(iso: string): { date: string; time: string } {
  const shifted = new Date(Date.parse(iso) + OFFSET_MS).toISOString();
  return { date: shifted.slice(0, 10), time: shifted.slice(11, 16) };
}

export function todayTaipei(): string {
  return new Date(Date.now() + OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86400_000).toISOString().slice(0, 10);
}

/** Taiwan date + "HH:MM" -> ISO string with +08:00. */
export function toIso(date: string, time: string): string {
  return `${date}T${time}:00+08:00`;
}

const pad = (value: number) => String(value).padStart(2, "0");
export const HALF_HOUR_OPTIONS = Array.from({ length: 48 }, (_, i) => `${pad(Math.floor(i / 2))}:${i % 2 ? "30" : "00"}`);
export const HOUR_OPTIONS = Array.from({ length: 24 }, (_, i) => `${pad(i)}:00`);
export const MAX_DURATION_HOURS = 8; // R20: shift lengths and service hours are whole hours 1～8

/** Round "HH:MM" down to the nearest option in the list (for shifts created before R11). */
export function snapTime(time: string, step: 30 | 60): string {
  const [h, m] = time.split(":").map(Number);
  const minutes = step === 60 ? 0 : m >= 30 ? 30 : 0;
  return `${pad(h)}:${pad(minutes)}`;
}

/** R51: an upload the browser could not send (network gone, or — often in LINE's browser — the file could not be read) */
export const NETWORK_TEXT = "網路中斷或讀不到檔案。請按「繼續」；仍然失敗請重新選擇檔案，或改用 Chrome、Safari 等瀏覽器開啟網站。";
/** R51: any other request that did not get through (the browser's own English words are not shown) */
export const OFFLINE_TEXT = "網路連線中斷，請確認網路後再試一次。";
export const ERROR_TEXT: Record<string, string> = {
  // R32: member gate and invitation links
  MEMBER_GATE_CLOSED: "網站僅限本廠志工使用",
  INVITE_ADMIN_SUPER_ONLY: "只有超級管理員可以邀請或撤銷管理員",
  INVALID_INVITE: "邀請內容不正確：有效時間只能選 24、48 或 72 小時，對象最多 30 字、職稱最多 20 字",
  INVITE_NOT_ACTIVE: "這個邀請連結已經使用、過期或撤銷",
  INVITE_CHANGED: "邀請連結剛被變更，請重新整理頁面後再試一次",
  SHIFT_FULL: "名額已滿",
  // R31
  ASSIGN_FULL: "名額已滿。額滿時請讓志工候補；需要超額時請超級管理員代排",
  ASSIGN_TASK_FULL: "任務的合計名額已滿。額滿時請讓志工候補；需要超額時請超級管理員代排",
  OVER_CAPACITY: "目前已超額，不能從候補遞補；要等有人取消登記或增加名額後才能遞補",
  OVER_CAPACITY_SUPER_ONLY: "只有超級管理員可以超額代排",
  ALREADY_REGISTERED: "您已經登記過這個班次",
  NOT_REGISTERED: "目前沒有這筆登記",
  CANCEL_DEADLINE_PASSED: "已過可自行取消的時間，如需請假，請聯繫廠內人員", // R53 (D-095)
  SHIFT_STARTED: "班次已經開始",
  SHIFT_NOT_OPEN: "這個班次目前不開放登記",
  SIGNUP_NOT_OPEN: "尚未開放登記",
  SIGNUP_CLOSED: "登記已截止",
  TASK_NOT_PUBLISHED: "這個任務目前未開放",
  NOT_ACTIVE_VOLUNTEER: "只有已核准的志工可以登記",
  BUSY_TRY_AGAIN: "目前登記人數較多，請稍後再試一次",
  CAPACITY_BELOW_REGISTERED: "名額不能少於目前已登記人數",
  NOT_WAITLISTED: "這位志工不在候補名單",
  USE_PROMOTE: "這位志工在候補名單，請改用「遞補」",
  SHIFT_CANCELLED: "這個班次已取消",
  INVALID_STARTAT: "開始時間只能是整點或半點",
  INVALID_DURATION: "時間長度須為 1～8 小時的整數；區間的上限要大於下限",
  INVALID_SIGNUPOPENSAT: "開始登記時間只能是整點",
  INVALID_SIGNUPCLOSESAT: "登記截止時間只能是整點",
  INVALID_SIGNUP_WINDOW: "開始登記與截止時間都要早於班次開始，且開始要早於截止",
  INVALID_TITLE: "請填寫任務名稱（60 字以內）",
  INVALID_DESCRIPTION: "任務說明最多 1000 字",
  INVALID_LOCATION: "地點最多 100 字",
  INVALID_NOTE: "說明或備註最多 200 字",
  INVALID_CAPACITY: "名額必須是 1～500 的整數",
  INVALID_START_DATE: "請選擇新的日期",
  START_DATE_IN_PAST: "新的日期不能早於今天",
  TOO_MANY_SHIFTS: "班次數量超過上限（複製任務最多 100 個、一次建立最多 60 個、彈性時段任務最多 300 個時段）",
  INVALID_VOLUNTEER: "請先選擇志工",
  NOTHING_TO_UPDATE: "沒有需要儲存的變更",
  ALREADY_PENDING: "申請已送出，正在等待審核",
  ALREADY_VOLUNTEER: "您已經是志工",
  APPLICATION_CHANGED: "資料已被其他管理員處理，請重新整理頁面",
  CONSENT_REQUIRED: "請先勾選同意個人資料蒐集說明",
  INVALID_REAL_NAME: "請填寫真實姓名（30 字以內）",
  NOT_PENDING: "這筆申請已經處理過了",
  ATTENDANCE_TOO_EARLY: "班次開始後才能標記出席",
  INVALID_ATTENDANCE: "出席狀態不正確，請重新整理頁面",
  INVALID_HOURS: "時數須為 1～8 小時的整數",
  // R20: flexible-time tasks
  TASK_FULL: "任務的合計名額已滿",
  INVALID_START_TIME: "請選擇開始時間（整點或半點）",
  START_OUTSIDE_SLOT: "開始時間要在這個時段內，且要留足最少執勤時數",
  CHANGE_DEADLINE_PASSED: "已過可自行修改的時間，如需調整，請聯繫廠內人員", // R53 (D-095)
  NOT_FLEXIBLE: "這個班次不是彈性時段",
  INVALID_KIND: "請選擇任務類型",
  KIND_LOCKED: "任務類型建立後不能變更",
  INVALID_TOTAL_CAPACITY: "合計名額必須是 1～5000 的整數",
  TOTAL_BELOW_REGISTERED: "合計名額不能少於目前已登記的人次",
  SLOT_TOO_SHORT: "有時段比最少執勤時數還短，請先調整時段",
  REGISTRATIONS_OUT_OF_RANGE: "有志工選的開始時間會落在時段外，請先調整他們的開始時間",
  INVALID_ENDAT: "結束時間只能是整點或半點",
  INVALID_SLOT: "時段長度要至少等於最少執勤時數，最多 12 小時",
  INVALID_SLOTS: "請設定至少一個時段",
  HAS_REGISTRATIONS: "還有人登記或候補，不能刪除；請先取消他們的登記",
  UNPUBLISH_BEFORE_DELETE: "已發布的任務不能刪除，請先改回草稿或關閉",
  TOO_MANY_TO_DELETE: "資料太多，無法一次刪除",
  NOT_ACTIVE: "這位志工目前不是啟用狀態",
  NOT_SUSPENDED: "這位志工目前沒有被停權",
  CANNOT_CHANGE_SELF: "不能停權自己",
  VOLUNTEER_CHANGED: "資料已被其他管理員變更，請重新整理頁面",
  INVALID_ANNOUNCEMENT_TITLE: "請填寫公告標題（60 字以內，不能換行）",
  INVALID_ANNOUNCEMENT_BODY: "請填寫公告內容（5000 字以內）",
  INVALID_AUDIENCE: "請選擇公告對象",
  INVALID_ISSUE_CATEGORY: "請選擇問題類型",
  INVALID_ISSUE_MESSAGE: "請描述遇到的問題（5～2000 字）",
  INVALID_ISSUE_CONTACT: "聯絡方式請在 100 字以內，不能換行",
  TOO_MANY_REPORTS: "送出次數太多，請過一段時間再試",
  // R36
  TOO_MANY_REQUESTS: "操作次數太多，請過幾分鐘再試",
  DB_QUOTA_EXCEEDED: "今天的資料庫使用量已達免費方案上限，暫時無法讀取資料，約台灣時間下午 3～4 點後恢復。",
  ISSUE_REPORT_CHANGED: "這筆回報剛被更新，請重新整理頁面",
  ISSUE_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  ANNOUNCEMENT_CHANGED: "公告已被其他管理員變更，請重新整理頁面",
  DRIVE_NOT_CONNECTED: "雲端硬碟尚未連線，請超級管理員到「{tab:system}」分頁連線",
  DRIVE_REAUTH_REQUIRED: "雲端硬碟授權已失效，請超級管理員到「{tab:system}」分頁重新連線",
  DRIVE_TOKEN_REFRESH_FAILED: "暫時無法連到 Google，請稍後再試一次",
  DRIVE_FOLDER_MISSING: "雲端硬碟的資料夾不見了，請超級管理員到「{tab:system}」分頁重新連線",
  DRIVE_REQUEST_FAILED: "暫時無法連到 Google 雲端硬碟，請稍後再試一次",
  SHEETS_API_DISABLED: "Google 試算表 API 尚未啟用，請超級管理員到 Google Cloud 主控台啟用「Google Sheets API」",
  SHEETS_REQUEST_FAILED: "寫入 Google 試算表失敗，請稍後再試一次",
  INVALID_JSON: "資料格式錯誤，請重新整理頁面後再試一次",
  ROSTER_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  ANNOUNCEMENT_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  SHEETS_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  INVALID_VOLUNTEER_CODE: "志工編號只能用英文、數字、減號，最多 12 字",
  VOLUNTEER_CODE_TAKEN: "這個志工編號已經有人使用",
  UNSUPPORTED_TYPE: "只能上傳 JPG、PNG、HEIC 照片或 MP4、MOV 影片",
  PHOTO_TOO_LARGE: "照片超過 30 MB",
  INVALID_FILE_NAME: "檔名不正確",
  INVALID_SIZE: "檔案大小不正確",
  INVALID_DATE: "活動日期不正確（不能晚於明天）",
  FILE_SIGNATURE_MISMATCH: "檔案內容和副檔名不符",
  DRIVE_STORAGE_FULL: "雲端硬碟空間已滿，請聯絡超級管理員",
  DELETE_WINDOW_PASSED: "上傳超過 7 天，不能自己刪除了，請聯繫廠內人員",
  THUMBS_INVALID: "縮圖格式不正確",
  PREVIEW_FAILED: "預覽暫時載入不了",
  PREVIEW_NOT_READY: "雲端硬碟還在產生預覽，稍後再試",
  WATERMARK_NOT_CONFIGURED: "照片加浮水印還沒設定（超級管理員設定 GAS_WATERMARK_URL 與 GAS_WATERMARK_WEBHOOK_TOKEN，見操作手冊第 32 節）",
  WATERMARK_BUSY: "另一個加水印的工作正在進行（可能是半夜的自動處理），請過幾分鐘再試",
  WATERMARK_TIMEOUT: "加水印服務太久沒有回應，請再按一次（已完成的不會重做）",
  WATERMARK_UNREACHABLE: "連不到加水印服務，請稍後再試一次",
  WATERMARK_BAD_RESPONSE: "加水印服務沒有回應正確的結果，請超級管理員確認 Apps Script 的部署",
  WATERMARK_TOKEN_INVALID: "加水印服務的密鑰不符，請超級管理員確認 Cloudflare 與 Apps Script 的密鑰相同",
  WATERMARK_FOLDER_NOT_FOUND: "找不到這個資料夾，請按「重新整理清單」",
  WATERMARK_FAILED: "加水印失敗，請稍後再試一次",
  FOLDER_INVALID: "資料夾不正確，請重新選擇",
  DRIVE_DELETE_FAILED: "雲端硬碟暫時無法刪除這個檔案，請稍後再試一次",
  DRIVE_SESSION_FAILED: "暫時無法開始上傳，請稍後再試一次",
  DRIVE_UPLOAD_FAILED: "上傳中斷，請按「繼續」",
  DRIVE_FOLDER_FAILED: "暫時無法建立資料夾，請稍後再試一次",
  UPLOAD_NOT_ACTIVE: "這次上傳已失效，請重新選擇檔案",
  PHOTO_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  // R51 (D-093): uploads that did not get through; and what browsers say for other requests that did not
  NETWORK_ERROR: NETWORK_TEXT,
  "Failed to fetch": OFFLINE_TEXT,
  "Load failed": OFFLINE_TEXT,
  "NetworkError when attempting to fetch resource.": OFFLINE_TEXT,
  "Network request failed": OFFLINE_TEXT,
  LOGIN_REQUIRED: "登入已逾時，請重新整理頁面後再登入",
  CSRF_INVALID: "頁面已過期，請重新整理頁面後再試一次",
  ORIGIN_MISMATCH: "頁面已過期，請重新整理頁面後再試一次",
  FORBIDDEN: "您沒有這個操作的權限",
  NOT_FOUND: "找不到資料，可能已被變更，請重新整理頁面",
  REQUEST_FAILED: "系統暫時無法處理，請稍後再試一次",
  SCHEDULING_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  APPLICATION_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  // R22: site settings
  CONSENT_VERSION_CHANGED: "個資告知剛更新，請重新閱讀後再勾選同意",
  INVALID_SITE_SETTINGS: "資料格式錯誤，請重新整理頁面後再試一次",
  INVALID_SITE_FIELD: "有欄位格式不正確或超過字數，請檢查標紅色的欄位",
  INVALID_THEME: "請選擇配色",
  INVALID_PRIVACY_NOTICE: "請填寫個資告知（3000 字以內）",
  SITE_SETTINGS_CHANGED: "設定剛被修改過，請重新整理頁面後再試一次",
  SITE_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  // R26
  LINE_BOT_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  // R25
  TASK_TOTAL_EXCEEDED: "這個時段裡還有人登記，重新開放後任務合計人次會超過上限。請先取消這個時段的部分登記，或提高任務的合計名額。",
  SHIFT_CHANGED: "班次剛被修改，請重新整理頁面後再試一次",
  // R42 (D-083): another change to the same task or slot at the same moment
  TASK_CHANGED: "這個任務的班次剛被其他人修改，請重新整理頁面後再試一次",
  PAYLOAD_TOO_LARGE: "送出的資料太大，請減少內容後再試",
  // R24: system log and backups
  BACKUP_JOB_INVALID: "備份工作已逾時或失效，請重新按「立即備份」",
  BACKUP_READ_FAILED: "暫時無法讀取資料庫，請稍後再試一次",
  BACKUP_UPLOAD_FAILED: "備份檔上傳到雲端硬碟失敗，請稍後再試一次",
  BACKUP_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次",
  // R37
  // R55 (D-096): usually the day's Workers KV writes are used up; they come back at 08:00 Taiwan time
  BACKUP_STORAGE_UNAVAILABLE: "今天的暫存空間（Workers KV）額度可能已用完，這次沒有備份。請明天早上 8 點後再按一次備份",
  BACKUP_TEMP_MISSING: "暫存的備份資料不完整，請重新按「立即備份」",
  BACKUP_NOT_READY: "備份還沒讀完，請重新按「立即備份」",
  // R44: 從備份補回
  RESTORE_FILE_INVALID: "這不是本網站的備份檔（或檔案已損壞）。請選擇「備份-自動-…」或「備份-手動-…」開頭的 JSON 檔",
  RESTORE_FILE_VERSION: "這份備份檔的版本這個工具不支援，請告訴開發者",
  RESTORE_FILE_INCOMPLETE: "備份檔不完整（筆數對不上），請換一份備份檔",
  RESTORE_DOC_TOO_LARGE: "備份檔裡有一筆資料太大，無法補回，請告訴開發者",
  RESTORE_INVALID: "備份檔的內容不正確（可能被修改過），已停止",
  RESTORE_COLLECTION: "這個工具不認得這類資料，已停止",
  RESTORE_REJECTED: "資料庫不接受這批資料（備份檔可能被修改過），已停止",
  RESTORE_INTERNAL_ERROR: "補回時發生錯誤，請稍後再按一次（已補回的不會重複）",
  BACKUP_TOO_LARGE: "資料量超過分批備份的上限（或排程時間內讀不完），請聯絡開發者",
  SYNC_JOB_INVALID: "已逾時或中斷，請再按一次重新開始",
  TOO_MANY_STEPS: "步驟太多而停止，請聯絡開發者",
  // R47 (D-089): 志工執勤紀錄表
  DUTY_PERIOD_INVALID: "只能匯出今年已經到的月份，或還沒年度封存的去年",
  DUTY_TOO_LARGE: "這段期間的紀錄太多，請改匯出月執勤紀錄表",
  DUTY_EXPORT_FAILED: "匯出時發生錯誤，請稍後再試一次",
  // R39
  TASK_YEAR_MIXED: "同一個任務的班次要在同一個年度（依開始時間，1 月 1 日到 12 月 31 日）。跨年的活動請分成兩個任務。",
  BACKFILL_DISABLED: "補登服務紀錄目前關閉，請超級管理員到「{tab:system}」開啟",
  BACKFILL_INVALID: "補登資料的格式不正確，請重新檢查後再匯入",
  BACKFILL_NOT_STARTED: "有還沒開始的班次，不能補登",
  BACKFILL_DUPLICATE: "同一個班次有重複的志工，請重新檢查後再匯入",
  INVALID_SWITCH: "設定不正確，請重新整理頁面後再試一次",
  // R40
  ARCHIVE_YEAR_INVALID: "只能封存今年以前的年度",
  ARCHIVE_ALREADY_DONE: "這一年已經封存過了",
  ARCHIVE_IN_PROGRESS: "還有一個年度封存沒有完成，請先按「繼續封存」把它做完",
  ARCHIVE_JOB_INVALID: "封存工作已失效（可能在別的分頁重新開始了），請重新整理頁面",
  ARCHIVE_EXPIRED: "封存檔產生太久了（或中途停太久），請重新按「產生封存檔」",
  ARCHIVE_NOT_READY: "封存檔還沒產生完成",
  ARCHIVE_STORAGE_UNAVAILABLE: "暫存空間（Workers KV）暫時無法使用，請稍後再試一次",
  ARCHIVE_TEMP_MISSING: "暫存資料還沒準備好，請稍後再按一次",
  ARCHIVE_TOO_LARGE: "這一年的資料量超過年度封存的上限，請聯絡開發者",
  ARCHIVE_UPLOAD_FAILED: "封存檔上傳到雲端硬碟失敗，請稍後再試一次",
  ARCHIVE_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試一次；年度封存可以從停下的地方繼續",
  ARCHIVE_STATE_MISSING: "這一年的封存在刪除途中中斷，而且進度紀錄不見了。請不要重新產生（歷年服務紀錄會不完整），請聯絡開發者",
};

export function errorText(code: string): string {
  // R22: menu names in messages follow 網站設定
  return withTabNames(ERROR_TEXT[code] ?? code);
}

export function errorOf(caught: unknown, fallback = "REQUEST_FAILED"): string {
  return errorText(caught instanceof Error ? caught.message : fallback);
}

export async function postJson(path: string, csrfToken: string, body: unknown = {}): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "REQUEST_FAILED");
  return result;
}

export async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin" });
  const result = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(result.error ?? "REQUEST_FAILED");
  return result;
}

/** Day of the week of a "YYYY-MM-DD" date (0 = Sunday). */
export function weekdayOf(date: string): number {
  return new Date(date + "T00:00:00Z").getUTCDay();
}
export const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
