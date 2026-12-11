import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, toFields } from "./firestore";

// R37 (2026-12-09, D-078): work that is too big for one request on the free plan (10 ms of CPU and 50 outside calls
// per request) is done in small steps — the weekly backup by the scheduled runs, a manual backup and the two
// spreadsheet syncs by the page, which keeps asking for the next step. Where each job has got to is kept in
// batchJobs/{name} as one JSON text field. A step reads the job, does its part and saves the new position only if
// nobody else saved in between (Firestore updateTime), so two steps running at the same moment never both count.
//
// Jobs: backupAuto, backupManual (backup.ts), systemLog (backup.ts), reportSheet (sheets.ts), annualArchive (archive.ts, R40),
// dutyRecord (dutyRecord.ts, R47).
// batchJobs is not backed up and can be deleted at any time (a running sync or backup then has to start again).

export const JOBS_COLLECTION = "batchJobs";
export type JobName = "backupAuto" | "backupManual" | "systemLog" | "reportSheet" | "annualArchive" | "dutyRecord";

/** Another step saved the job first (or it was restarted). */
export class JobConflict extends Error {
  constructor() { super("BUSY_TRY_AGAIN"); }
}

export type Loaded<T> = { state: T; updateTime: string };

function docName(ctx: FirestoreContext, name: JobName): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + JOBS_COLLECTION + "/" + name;
}

export async function loadJob<T>(ctx: FirestoreContext, name: JobName): Promise<Loaded<T> | null> {
  const doc = await getDocument(ctx, JOBS_COLLECTION + "/" + name);
  if (!doc.exists || !doc.updateTime) return null;
  const text = fromFields(doc.fields).state;
  if (typeof text !== "string") return null;
  try {
    return { state: JSON.parse(text) as T, updateTime: doc.updateTime };
  } catch {
    return null;
  }
}

/** Saves the job. With `updateTime`, only when it is still the version that was read (JobConflict otherwise);
 * without, the job is replaced (a new job). */
export async function saveJob<T>(ctx: FirestoreContext, name: JobName, state: T, updateTime: string | null,
  extra: Array<Record<string, unknown>> = []): Promise<void> {
  const write = {
    update: { name: docName(ctx, name), fields: toFields({ state: JSON.stringify(state), updatedAt: new Date() }) },
    ...(updateTime ? { currentDocument: { updateTime } } : {}),
  };
  try {
    await commit(ctx, [write, ...extra]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) throw new JobConflict();
    throw error;
  }
}

export function deleteJobWrite(ctx: FirestoreContext, name: JobName): Record<string, unknown> {
  return { delete: docName(ctx, name) };
}
