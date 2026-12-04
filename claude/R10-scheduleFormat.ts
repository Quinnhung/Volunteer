// Shared date helpers for the scheduling screens (all times shown in Taiwan time).
const TZ = "Asia/Taipei";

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

/** "2026-12-20T09:00" (datetime-local, Taiwan time) -> ISO string with +08:00, or null when empty. */
export function localInputToIso(value: string): string | null {
  if (!value) return null;
  return value.length === 16 ? value + ":00+08:00" : value + "+08:00";
}

/** ISO string -> "YYYY-MM-DDTHH:mm" in Taiwan time for datetime-local inputs. */
export function isoToLocalInput(iso: string | null): string {
  if (!iso) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}`;
}

export const ERROR_TEXT: Record<string, string> = {
  SHIFT_FULL: "名額已滿",
  ALREADY_REGISTERED: "您已經報名過這個班次",
  NOT_REGISTERED: "目前沒有這筆報名",
  CANCEL_DEADLINE_PASSED: "班次開始前 24 小時內無法自行取消，請聯絡管理員",
  SHIFT_STARTED: "班次已經開始",
  SHIFT_NOT_OPEN: "這個班次目前不開放報名",
  SIGNUP_NOT_OPEN: "尚未開放報名",
  SIGNUP_CLOSED: "報名已截止",
  TASK_NOT_PUBLISHED: "這個任務目前未開放",
  NOT_ACTIVE_VOLUNTEER: "只有已核准的志工可以報名",
  BUSY_TRY_AGAIN: "目前報名人數較多，請稍後再試一次",
  CAPACITY_BELOW_REGISTERED: "名額不能少於目前已報名人數",
  NOT_WAITLISTED: "這位志工不在候補名單",
  USE_PROMOTE: "這位志工在候補名單，請改用「遞補」",
  SHIFT_CANCELLED: "這個班次已取消",
  INVALID_TIME_RANGE: "結束時間必須晚於開始時間（最長 7 天）",
  INVALID_SIGNUP_WINDOW: "報名開放與截止時間必須早於班次開始，且開放早於截止",
  INVALID_TITLE: "請填寫任務名稱（60 字以內）",
  INVALID_CAPACITY: "名額必須是 1～500 的整數",
};

export function errorText(code: string): string {
  return ERROR_TEXT[code] ?? code;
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
