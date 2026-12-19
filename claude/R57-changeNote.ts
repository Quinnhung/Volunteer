// R57 (2026-12-19, D-098): the words shown once on a volunteer's shift after an admin changed its date／time or place
// (the sign-up's changeNote: "time", "place" or "time,place"). Shared by the site and the LINE bot.

/** 「注意：本班次日期／時間已更新」, 「注意：本班次地點已更新」, 「注意：本班次日期／時間與地點已更新」, or "" */
export function changeText(note: string | null | undefined): string {
  const kinds = new Set((note ?? "").split(","));
  const time = kinds.has("time"), place = kinds.has("place");
  if (!time && !place) return "";
  return `注意：本班次${time && place ? "日期／時間與地點" : time ? "日期／時間" : "地點"}已更新`;
}
