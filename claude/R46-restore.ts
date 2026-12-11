import type { Env } from "./env";
import { FirestoreError, batchGet, commit } from "./firestore";
import type { FirestoreContext } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { BACKUP_COLLECTIONS } from "./backup";
import { forgetServiceTotals, PRESENT_INDEX_PATH } from "./roster";
import { STATE_PATH as PHOTO_STATE_PATH } from "./photos";
import { kvDelete } from "./kv";
import { MEMBERS_NEWS_KEY } from "./announcements";
import { toFields } from "./firestore";
import { RESTORE_BATCH_PATH as RESTORE_PATH, RESTORE_BODY_LIMIT } from "./body";

// R44 (2026-12-11, D-085): 從備份補回 — puts the documents of a JSON backup (R24/R37 format) back into Firestore.
// The super admin chooses a backup file in the browser. The page reads it there (the file is never sent whole and
// nothing of it is kept on the server) and sends the documents of one kind of data in batches:
// - check:   compares each document with the database (same / different / missing); nothing is written
// - missing: writes only the documents the database does not have (currentDocument exists:false). Existing documents
//            are never changed or deleted, so a backup can fill an empty database or put back what was deleted.
// Afterwards whatever is worked out from the restored data is worked out again: the photo summaries (R35) when
// upload records come back, the present sign-ups' year (R43) when sign-ups without it come back, and the cached
// 志工名冊 totals and public texts. Each batch that writes something adds one audit entry.

export const RESTORE_DOCS_MAX = 300;
const COLLECTIONS = new Map(BACKUP_COLLECTIONS.map((c) => [c.id, c.label]));
/** never written here: the backup status (not in backups) and what is worked out again from other data (R43) */
const NEVER = new Set(["system/backupStatus", PRESENT_INDEX_PATH]);
const MAX_DEPTH = 20;
const ID_MAX_BYTES = 1500;
const encoder = new TextEncoder();

type Doc = { id: string; fields: Record<string, unknown> };
type Batch = { mode: "check" | "missing"; collection: string; docs: Doc[]; backupAt: string | null; backupKind: string | null };

export async function handleRestoreRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== RESTORE_PATH) return null;
  if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (caller.adminRole !== "super_admin") return fail("FORBIDDEN", 403);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request, RESTORE_BODY_LIMIT);
    if (!body) return fail("INVALID_JSON", 400);
    const batch = parseBatch(body, ctx.projectId);
    if (typeof batch === "string") return fail(batch, 400);
    return await runBatch(env, ctx, caller.userSub, batch);
  } catch (error) {
    // two pages writing the same documents at once: the page asks again and finds them there
    if (error instanceof FirestoreError && (error.grpcStatus === "ALREADY_EXISTS" || error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("BUSY_TRY_AGAIN", 409);
    // Firestore refused a value (a backup file changed by hand)
    if (error instanceof FirestoreError && error.grpcStatus === "INVALID_ARGUMENT") return fail("RESTORE_REJECTED", 400);
    // a used-up daily quota becomes 503 DB_QUOTA_EXCEEDED in index.ts
    return fail("RESTORE_INTERNAL_ERROR", 500);
  }
}

/** The batch, or an error code. */
export function parseBatch(body: Record<string, unknown>, projectId: string): Batch | string {
  const mode = body.mode;
  if (mode !== "check" && mode !== "missing") return "RESTORE_INVALID";
  const collection = body.collection;
  if (typeof collection !== "string" || !COLLECTIONS.has(collection)) return "RESTORE_COLLECTION";
  const docs = body.docs;
  if (!Array.isArray(docs) || docs.length === 0 || docs.length > RESTORE_DOCS_MAX) return "RESTORE_INVALID";
  const seen = new Set<string>();
  const out: Doc[] = [];
  const refPrefix = "projects/" + projectId + "/databases/(default)/documents/";
  for (const raw of docs) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "RESTORE_INVALID";
    const { id, fields } = raw as Record<string, unknown>;
    if (!validId(id) || seen.has(id) || NEVER.has(collection + "/" + id)) return "RESTORE_INVALID";
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) return "RESTORE_INVALID";
    if (!validFields(fields as Record<string, unknown>, 0, refPrefix)) return "RESTORE_INVALID";
    seen.add(id);
    out.push({ id, fields: fields as Record<string, unknown> });
  }
  const backupAt = typeof body.backupAt === "string" && !Number.isNaN(Date.parse(body.backupAt)) ? new Date(body.backupAt).toISOString() : null;
  const backupKind = body.backupKind === "auto" || body.backupKind === "manual" ? body.backupKind : null;
  return { mode, collection, docs: out, backupAt, backupKind };
}

function validId(id: unknown): id is string {
  if (typeof id !== "string" || id === "" || id === "." || id === ".." || id.includes("/")) return false;
  if (/^__.*__$/.test(id)) return false;
  return encoder.encode(id).length <= ID_MAX_BYTES;
}
function validFields(fields: Record<string, unknown>, depth: number, refPrefix: string): boolean {
  if (depth > MAX_DEPTH) return false;
  for (const [key, value] of Object.entries(fields)) {
    if (key === "" || /^__.*__$/.test(key) || !validValue(value, depth, refPrefix)) return false;
  }
  return true;
}
/** A Firestore REST value: one known kind, the right type (Firestore checks the rest when it is written). */
function validValue(value: unknown, depth: number, refPrefix: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const v = (value as Record<string, unknown>)[keys[0]];
  switch (keys[0]) {
    case "nullValue": return v === null || v === "NULL_VALUE";
    case "booleanValue": return typeof v === "boolean";
    case "integerValue": return (typeof v === "string" && /^-?\d{1,19}$/.test(v)) || (typeof v === "number" && Number.isSafeInteger(v));
    case "doubleValue": return typeof v === "number" || v === "NaN" || v === "Infinity" || v === "-Infinity";
    case "timestampValue": return typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]+(Z|[+-]\d{2}:\d{2})$/.test(v);
    case "stringValue": return typeof v === "string";
    case "bytesValue": return typeof v === "string" && /^[A-Za-z0-9+/=_-]*$/.test(v);
    case "referenceValue": return typeof v === "string" && v.startsWith(refPrefix) && v.length > refPrefix.length;
    case "geoPointValue": {
      const point = v as Record<string, unknown> | null;
      return !!point && typeof point === "object" && Object.keys(point).every((k) => (k === "latitude" || k === "longitude") && typeof point[k] === "number");
    }
    case "arrayValue": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      const values = (v as Record<string, unknown>).values;
      if (Object.keys(v).some((k) => k !== "values")) return false;
      return values === undefined || (Array.isArray(values) && depth < MAX_DEPTH && values.every((item) => validValue(item, depth + 1, refPrefix)));
    }
    case "mapValue": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return false;
      const inner = (v as Record<string, unknown>).fields;
      if (Object.keys(v).some((k) => k !== "fields")) return false;
      return inner === undefined || (!!inner && typeof inner === "object" && !Array.isArray(inner) && validFields(inner as Record<string, unknown>, depth + 1, refPrefix));
    }
    default: return false;
  }
}

/** The same value whatever order its keys come in (Firestore does not keep the order of fields). */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

const TAIPEI_MS = 8 * 3600_000;
function backupText(batch: Batch): string {
  if (!batch.backupAt) return "";
  const at = new Date(Date.parse(batch.backupAt) + TAIPEI_MS).toISOString();
  const kind = batch.backupKind === "auto" ? "自動" : batch.backupKind === "manual" ? "手動" : "";
  return "（" + at.slice(0, 10) + " " + at.slice(11, 16) + (kind ? " " + kind : "") + "備份）";
}

/** A present sign-up without the year written since R43: the roster has to give it one (roster.ts). */
function needsPresentYear(doc: Doc): boolean {
  const field = (name: string) => (doc.fields[name] as { stringValue?: unknown } | undefined)?.stringValue;
  return field("attendance") === "present" && (typeof field("presentYear") !== "string" || typeof field("presentKind") !== "string");
}

async function runBatch(env: Env, ctx: FirestoreContext, who: string, batch: Batch): Promise<Response> {
  const paths = batch.docs.map((doc) => batch.collection + "/" + doc.id);
  const current = new Map<string, { exists: boolean; fields: Record<string, unknown> | undefined }>();
  for (let i = 0; i < paths.length; i += 100) {
    for (const [path, doc] of await batchGet(ctx, paths.slice(i, i + 100))) current.set(path, doc);
  }
  let same = 0;
  const different: string[] = [];
  const missing: Doc[] = [];
  for (const doc of batch.docs) {
    const now = current.get(batch.collection + "/" + doc.id);
    if (!now?.exists) missing.push(doc);
    else if (canonical(now.fields ?? {}) === canonical(doc.fields)) same += 1;
    else different.push(doc.id);
  }
  if (batch.mode === "check") return json({ same, different, missing: missing.map((doc) => doc.id) });
  if (missing.length > 0) {
    const now = new Date();
    const writes: Array<Record<string, unknown>> = missing.map((doc) => ({
      update: { name: docName(ctx, batch.collection + "/" + doc.id), fields: doc.fields },
      currentDocument: { exists: false },
    }));
    // worked out again from the restored data: the photo list's summaries (R35) and the present sign-ups' year (R43)
    if (batch.collection === "photoUploads") writes.push({ delete: docName(ctx, PHOTO_STATE_PATH) });
    if (batch.collection === "registrations" && missing.some(needsPresentYear)) writes.push({ delete: docName(ctx, PRESENT_INDEX_PATH) });
    writes.push({
      update: {
        name: docName(ctx, "auditLogs/" + randomId()),
        fields: toFields({ action: "restore_missing", actorSub: who, target: "restore/" + batch.collection, createdAt: now,
          targetName: "補回 " + missing.length + " 筆" + backupText(batch) }),
      },
      currentDocument: { exists: false },
    });
    await commit(ctx, writes);
    // cached copies of what may have come back
    if (batch.collection === "registrations" || batch.collection === "shifts" || batch.collection === "tasks") await forgetServiceTotals(env);
    if (batch.collection === "system") await kvDelete(env, "public:site:v1");
    if (batch.collection === "announcements") { await kvDelete(env, "public:news:v1"); await kvDelete(env, MEMBERS_NEWS_KEY); }
  }
  return json({ same, different, written: missing.map((doc) => doc.id) });
}
