// Shared helpers for the scheduling screens. All times are shown and entered in Taiwan time (UTC+8, no daylight saving).
const TZ = "Asia/Taipei";
const OFFSET_MS = 8 * 3600_000;

export function formatDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("zh-TW", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short" });
}

export function formatTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("zh-TW", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  return formatDate(iso) + " " + formatTime(iso);
}

export function durationText(hours: number, maxHours: number | null): string {
  return maxHours ? `約 ${hours}～${maxHours} 小時` : `${hours} 小時`;
}

/** "12/20（六）09:00–12:00（3 小時）" or "12/20（六）09:00 開始，約 2～3 小時" */
export function shiftTimeText(shift: { startAt: string; durationHours: number; durationMaxHours: number | null }): string {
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
export const MAX_DURATION_HOURS = 24;

/** Round "HH:MM" down to the nearest option in the list (for shifts created before R11). */
export function snapTime(time: string, step: 30 | 60): string {
  const [h, m] = time.split(":").map(Number);
  const minutes = step === 60 ? 0 : m >= 30 ? 30 : 0;
  return `${pad(h)}:${pad(minutes)}`;
}

export const ERROR_TEXT: Record<string, string> = {
  SHIFT_FULL: "名額已滿",
  ALREADY_REGISTERED: "您已經登記過這個班次",
  NOT_REGISTERED: "目前沒有這筆登記",
  CANCEL_DEADLINE_PASSED: "班次開始前 24 小時內無法自行取消，請聯絡管理員",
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
  INVALID_DURATION: "時間長度須為 1～24 小時的整數；區間的上限要大於下限",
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
  TOO_MANY_SHIFTS: "班次超過 100 個，無法一次複製",
  INVALID_VOLUNTEER: "請先選擇志工",
  NOTHING_TO_UPDATE: "沒有需要儲存的變更",
  ALREADY_PENDING: "申請已送出，正在等待審核",
  ALREADY_VOLUNTEER: "您已經是志工",
  APPLICATION_CHANGED: "資料已被其他管理員處理，請重新整理",
  CONSENT_REQUIRED: "請先勾選同意個人資料蒐集說明",
  INVALID_REAL_NAME: "請填寫真實姓名（30 字以內）",
  NOT_PENDING: "這筆申請已經處理過了",
  LOGIN_REQUIRED: "登入已逾時，請重新整理頁面後再登入",
  CSRF_INVALID: "頁面已過期，請重新整理後再試",
  ORIGIN_MISMATCH: "頁面已過期，請重新整理後再試",
  FORBIDDEN: "您沒有這個操作的權限",
  NOT_FOUND: "找不到資料，可能已被變更，請重新整理",
  REQUEST_FAILED: "系統暫時無法處理，請稍後再試",
  SCHEDULING_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試",
  APPLICATION_INTERNAL_ERROR: "系統暫時無法處理，請稍後再試",
};

export function errorText(code: string): string {
  return ERROR_TEXT[code] ?? code;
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
