// R44 (2026-12-11, D-085): reading a JSON backup file in the browser for 從備份補回 (worker/restore.ts).
// The file stays in this browser: it is read here, checked (format, version, the counts written at its end) and the
// documents of each kind of data are sent to the server in small batches.

/** The kinds of data in a backup, in the order they are written (the same list as worker/backup.ts). */
export const RESTORE_COLLECTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "users", label: "帳號" },
  { id: "volunteerApplications", label: "志工申請" },
  { id: "volunteers", label: "志工" },
  { id: "admins", label: "管理員" },
  { id: "tasks", label: "任務" },
  { id: "shifts", label: "班次" },
  { id: "registrations", label: "登記" },
  { id: "announcements", label: "公告" },
  { id: "photoUploads", label: "上傳紀錄" },
  { id: "driveFolders", label: "資料夾對照" },
  { id: "issueReports", label: "問題回報" },
  { id: "system", label: "網站設定" },
  { id: "privacyNotices", label: "個資告知版本" },
  { id: "serviceHistory", label: "歷年服務紀錄" },
  { id: "archiveYears", label: "年度封存摘要" },
  { id: "auditLogs", label: "操作紀錄" },
];
/** Worked out again from the other data, never put back (R43: the roster gives present sign-ups their year). */
export const DERIVED_DOCS = new Set(["system/rosterIndex"]);
/** Kinds whose documents give people their roles back: the page says so before they are put back. */
export const ROLE_COLLECTIONS = new Set(["volunteers", "admins"]);

export type BackupDoc = { id: string; fields: Record<string, unknown> };
export type BackupGroup = { id: string; label: string; docs: BackupDoc[] };
export type BackupFile = { kind: string; createdAt: string; groups: BackupGroup[]; unknown: string[]; total: number };

export class BackupFileError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The backup in `text`; throws BackupFileError with an error code when it is not a complete backup of this site. */
export function parseBackup(text: string): BackupFile {
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new BackupFileError("RESTORE_FILE_INVALID"); }
  if (!isObject(data) || data.format !== "volunteer-flow-sync-backup") throw new BackupFileError("RESTORE_FILE_INVALID");
  if (data.version !== 1) throw new BackupFileError("RESTORE_FILE_VERSION");
  if (typeof data.createdAt !== "string" || Number.isNaN(Date.parse(data.createdAt))) throw new BackupFileError("RESTORE_FILE_INVALID");
  // the counts are written last: a file cut short has none, or numbers that do not match
  if (!isObject(data.collections) || !isObject(data.counts)) throw new BackupFileError("RESTORE_FILE_INCOMPLETE");
  const collections = data.collections, counts = data.counts;
  for (const [id, docs] of Object.entries(collections)) {
    if (!Array.isArray(docs) || docs.some((doc) => !isObject(doc) || typeof doc.id !== "string" || !isObject(doc.fields))) {
      throw new BackupFileError("RESTORE_FILE_INVALID");
    }
    if (counts[id] !== docs.length) throw new BackupFileError("RESTORE_FILE_INCOMPLETE");
  }
  const known = new Set(RESTORE_COLLECTIONS.map((c) => c.id));
  const groups = RESTORE_COLLECTIONS.filter((c) => Array.isArray(collections[c.id]))
    .map((c) => ({ id: c.id, label: c.label, docs: (collections[c.id] as BackupDoc[]).filter((doc) => !DERIVED_DOCS.has(c.id + "/" + doc.id)) }));
  return {
    kind: typeof data.kind === "string" ? data.kind : "",
    createdAt: data.createdAt,
    groups,
    unknown: Object.keys(collections).filter((id) => !known.has(id)),
    total: groups.reduce((sum, group) => sum + group.docs.length, 0),
  };
}

/** At most this many documents and bytes per request (the server takes 300 documents and 2 MiB). */
export const BATCH_DOCS = 200;
export const BATCH_BYTES = 400_000;
/** One document can be close to Firestore's 1 MiB; written out as JSON it stays under this. */
export const DOC_BYTES_MAX = 1_900_000;

/** The documents split into requests; a document larger than BATCH_BYTES goes alone. */
export function batchesOf(docs: BackupDoc[], maxDocs = BATCH_DOCS, maxBytes = BATCH_BYTES): BackupDoc[][] {
  const encoder = new TextEncoder();
  const out: BackupDoc[][] = [];
  let current: BackupDoc[] = [];
  let size = 0;
  for (const doc of docs) {
    const bytes = encoder.encode(JSON.stringify(doc)).length;
    if (bytes > DOC_BYTES_MAX) throw new BackupFileError("RESTORE_DOC_TOO_LARGE");
    if (current.length > 0 && (current.length >= maxDocs || size + bytes > maxBytes)) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(doc);
    size += bytes;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export type BatchAnswer = { same?: unknown; different?: unknown; missing?: unknown; written?: unknown };
export type GroupResult = { same: number; different: string[]; missing: string[]; written: string[] };
const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);

/**
 * Sends the chosen documents of each group in batches, one request at a time, and adds up the answers.
 * `ids` limits a group to those documents (the missing ones found by a check); null sends all of them.
 */
export async function runRestore(
  file: BackupFile, picks: Array<{ group: BackupGroup; ids: Set<string> | null }>, mode: "check" | "missing",
  post: (body: Record<string, unknown>) => Promise<BatchAnswer>, onProgress?: (done: number, total: number, label: string) => void,
): Promise<Record<string, GroupResult>> {
  const plan = picks.map(({ group, ids: only }) => ({ group, batches: batchesOf(only ? group.docs.filter((doc) => only.has(doc.id)) : group.docs) }));
  const total = plan.reduce((sum, item) => sum + item.batches.length, 0);
  const backupKind = file.kind === "auto" || file.kind === "manual" ? file.kind : null;
  const results: Record<string, GroupResult> = {};
  let done = 0;
  for (const { group, batches } of plan) {
    const result: GroupResult = results[group.id] = { same: 0, different: [], missing: [], written: [] };
    for (const docs of batches) {
      onProgress?.(done, total, group.label);
      const answer = await post({ mode, collection: group.id, docs, backupAt: file.createdAt, backupKind });
      result.same += Number(answer.same) || 0;
      result.different.push(...ids(answer.different));
      result.missing.push(...ids(answer.missing));
      result.written.push(...ids(answer.written));
      done += 1;
    }
  }
  onProgress?.(done, total, "");
  return results;
}

const TAIPEI_MS = 8 * 3600_000;
/** "2026/12/13 03:00" (Taiwan time) */
export function taipeiStamp(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const t = new Date(ms + TAIPEI_MS).toISOString();
  return t.slice(0, 10).replace(/-/g, "/") + " " + t.slice(11, 16);
}

const text = (doc: BackupDoc | undefined, name: string): string => {
  const value = doc?.fields[name] as { stringValue?: unknown; timestampValue?: unknown } | undefined;
  return typeof value?.stringValue === "string" ? value.stringValue : typeof value?.timestampValue === "string" ? value.timestampValue : "";
};
const SYSTEM_LABELS: Record<string, string> = {
  siteSettings: "網站設定", serviceImport: "補登服務紀錄開關", volunteerCodeLock: "志工編號的檢查紀錄",
  rosterIndex: "名冊的出席年度紀錄", bootstrap: "第一位超級管理員的紀錄",
};

/** Names for showing which documents are missing (only what the backup itself contains). */
export function labeller(file: BackupFile): (collection: string, doc: BackupDoc) => string {
  const byId = (id: string) => new Map((file.groups.find((g) => g.id === id)?.docs ?? []).map((doc) => [doc.id, doc]));
  const volunteers = byId("volunteers"), users = byId("users"), applications = byId("volunteerApplications");
  const tasks = byId("tasks"), shifts = byId("shifts");
  const person = (sub: string) => text(volunteers.get(sub), "realName") || text(applications.get(sub), "realName") || text(users.get(sub), "displayName") || "帳號…" + sub.slice(-4);
  const shiftText = (shiftId: string) => {
    const shift = shifts.get(shiftId);
    const title = text(tasks.get(text(shift, "taskId")), "title");
    const start = taipeiStamp(text(shift, "startAt"));
    return [title, start].filter(Boolean).join(" ") || "班次…" + shiftId.slice(-4);
  };
  return (collection, doc) => {
    switch (collection) {
      case "users": return text(doc, "displayName") || person(doc.id);
      case "volunteerApplications": return text(doc, "realName") || person(doc.id);
      case "volunteers": { const code = text(doc, "volunteerCode"); return (text(doc, "realName") || person(doc.id)) + (code ? "（" + code + "）" : ""); }
      case "admins": case "serviceHistory": return person(doc.id);
      case "tasks": return text(doc, "title") || doc.id;
      case "shifts": return shiftText(doc.id);
      case "registrations": {
        const [shiftId, sub = ""] = doc.id.split("__");
        return (text(doc, "realName") || person(text(doc, "volunteerSub") || sub)) + "／" + shiftText(text(doc, "shiftId") || shiftId);
      }
      case "announcements": return text(doc, "title") || doc.id;
      case "photoUploads": return [text(doc, "date"), text(doc, "originalFileName") || text(doc, "fileName")].filter(Boolean).join(" ") || doc.id;
      case "issueReports": return "問題回報 " + (taipeiStamp(text(doc, "createdAt")) || doc.id);
      case "system": return SYSTEM_LABELS[doc.id] ?? doc.id;
      case "privacyNotices": return "個資告知 " + doc.id;
      case "archiveYears": return doc.id + " 年度封存";
      case "auditLogs": return "操作紀錄 " + (taipeiStamp(text(doc, "createdAt")) || doc.id);
      default: return doc.id;
    }
  };
}
