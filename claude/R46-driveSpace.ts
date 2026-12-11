// R46 (2026-12-11, D-088): the Google Drive space (used / total), shown in 系統設定 → 雲端硬碟 (read when the panel
// opens) and in 資料報表 → 系統紀錄與備份 (read after each saved backup, so at least once a week). A unit on a free
// 15 GB account would otherwise only learn the Drive is full when photo uploads, backups and the annual archive fail.

export type DriveSpace = { usage: number; limit: number | null; trash: number; checkedAt?: string };
/** warn from this share of the total (the same number as the server, worker/backup.ts DRIVE_WARN_SHARE) */
export const DRIVE_WARN_SHARE = 0.9;
export const DRIVE_FULL_HINT = "雲端硬碟空間快滿了：滿了之後照片上傳、備份與年度封存都會失敗。可以先清空雲端硬碟的垃圾桶，或刪除不需要的檔案。";

export function shareOf(space: DriveSpace | null | undefined): number | null {
  return space && space.limit && space.limit > 0 ? space.usage / space.limit : null;
}
export function spaceWarn(space: DriveSpace | null | undefined): boolean {
  const share = shareOf(space);
  return share !== null && share >= DRIVE_WARN_SHARE;
}
export function bytesText(bytes: number): string {
  const units: Array<[number, string]> = [[1024 ** 4, "TB"], [1024 ** 3, "GB"], [1024 ** 2, "MB"], [1024, "KB"]];
  for (const [size, unit] of units) if (bytes >= size) return (bytes / size).toFixed(1) + " " + unit;
  return bytes + " B";
}
/** "已用 12.3 GB／15.0 GB（82%）" or "已用 12.3 GB（沒有上限）" */
export function spaceText(space: DriveSpace): string {
  const share = shareOf(space);
  return share === null ? `已用 ${bytesText(space.usage)}（沒有上限）` : `已用 ${bytesText(space.usage)}／${bytesText(space.limit!)}（${Math.floor(share * 100)}%）`;
}
