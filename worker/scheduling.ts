import type { Env } from "./env";
import type { FirestoreContext, FsValue } from "./firestore";
import {
  FirestoreError, batchGet, batchGetInTransaction, commit, fromFields, getDocument, rollback, runQuery, toFields,
} from "./firestore";
import { getFirestoreContext } from "./gcp";
import { readSession, verifyCsrf } from "./session";

// Phase 2 (R10): tasks, shifts, first-come registration, manual waitlist, admin assignment.
// Business rules confirmed by the project owner on 2026-12-04:
// - overlapping shifts are allowed (no conflict check)
// - volunteers may cancel an active registration until 24 hours before the shift starts
// - when a shift is full, volunteers may join a waitlist; admins promote manually
// - each shift may set its own signup open / close time (optional)
// R13 (2026-12-04): admins mark attendance (present / absent) after a shift starts; hours count only when present
// (default = shift duration, lower bound for a range; admins may change it per person). Tasks and shifts with
// no active / waitlisted registrations can be deleted (test-data clean-up). Volunteers see their own service records.
// R11 changes confirmed 2026-12-04:
// - shift start time only on the hour or half hour; signup open / close only on the hour
// - shifts store a duration in whole hours (single value or a range) instead of an end time;
//   endAt is still stored (start + longest duration) for listing and filtering
// - admins can copy a whole task (with its shifts) to a new date as a new draft

export const CANCEL_HOURS = 24;
const MAX_CAPACITY = 500;
const MAX_DURATION_HOURS = 24;
const MAX_COPY_SHIFTS = 100;
const HOUR_MS = 3600_000;
const DAY_MS = 86400_000;
const TAIPEI_OFFSET_MS = 8 * HOUR_MS;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const ID_PATTERN = /^[A-Za-z0-9]{20}$/;
const SUB_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TASK_STATUSES = ["draft", "published", "closed"] as const;
const SHIFT_STATUSES = ["open", "closed", "cancelled"] as const;

type Values = Record<string, string | number | boolean | null>;
type Doc = { exists: boolean; fields: Record<string, FsValue> | undefined };
type Who = { userSub: string; sessionHash: string; adminRole: string | null; volunteerActive: boolean };

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function fail(error: string, status: number, extra: Record<string, unknown> = {}): Response {
  return json({ error, ...extra }, status);
}
function docName(ctx: FirestoreContext, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}
function randomId(length = 20): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}
function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function num(value: unknown): number { return typeof value === "number" ? value : 0; }
function timeMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}
function regId(shiftId: string, sub: string): string { return shiftId + "__" + sub; }
function isTxConflict(error: unknown): boolean {
  return error instanceof FirestoreError && (error.grpcStatus === "ABORTED" || error.status === 409);
}
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

function cleanText(value: unknown, max: number, required: boolean): string | null {
  if (value === undefined || value === null) return required ? null : "";
  if (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
  const text = value.trim();
  const length = Array.from(text).length;
  if (required && length === 0) return null;
  return length <= max ? text : null;
}
function parseTime(value: unknown): Date | null | undefined {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !ISO_PATTERN.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await request.json();
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Runs read-decide-write in a Firestore transaction, retrying on contention (max 4 attempts). */
async function inTransaction(
  ctx: FirestoreContext,
  paths: string[],
  decide: (docs: Map<string, Doc>, now: Date) => { writes: Array<Record<string, unknown>>; response: Response } | Response,
): Promise<Response> {
  for (let attempt = 1; attempt <= 4; attempt++) {
    let transaction = "";
    try {
      const read = await batchGetInTransaction(ctx, paths);
      transaction = read.transaction;
      const outcome = decide(read.docs, new Date());
      if (outcome instanceof Response) {
        await rollback(ctx, transaction).catch(() => undefined);
        return outcome;
      }
      await commit(ctx, outcome.writes, transaction);
      return outcome.response;
    } catch (error) {
      if (isTxConflict(error)) {
        if (attempt < 4) { await sleep(20 + Math.random() * 80 * attempt); continue; }
        return fail("BUSY_TRY_AGAIN", 503);
      }
      if (transaction) await rollback(ctx, transaction).catch(() => undefined);
      throw error;
    }
  }
  return fail("BUSY_TRY_AGAIN", 503);
}

function audit(ctx: FirestoreContext, actorSub: string, action: string, target: string, now: Date): Record<string, unknown> {
  return {
    update: {
      name: docName(ctx, "auditLogs/" + randomId()),
      fields: toFields({ action, actorSub, target, createdAt: now }),
    },
    currentDocument: { exists: false },
  };
}
function setShiftCounts(ctx: FirestoreContext, shiftId: string, registeredCount: number, waitlistCount: number, now: Date) {
  return {
    update: { name: docName(ctx, "shifts/" + shiftId), fields: toFields({ registeredCount, waitlistCount, updatedAt: now }) },
    updateMask: { fieldPaths: ["registeredCount", "waitlistCount", "updatedAt"] },
    currentDocument: { exists: true },
  };
}
function writeRegistration(ctx: FirestoreContext, id: string, values: Record<string, string | number | boolean | Date | null>) {
  return { update: { name: docName(ctx, "registrations/" + id), fields: toFields(values) } };
}
const REG_TIME_KEYS = new Set(["registeredAt", "waitlistedAt", "cancelledAt", "updatedAt", "attendanceAt"]);
/**
 * Existing registration values with timestamp strings turned back into Dates, plus overrides.
 * Leaving the "active" status clears attendance, so a cancelled registration never counts as service.
 */
function regValues(reg: Values, overrides: Record<string, string | number | boolean | Date | null>) {
  const out: Record<string, string | number | boolean | Date | null> = {};
  for (const [key, value] of Object.entries(reg)) {
    out[key] = REG_TIME_KEYS.has(key) && typeof value === "string" && value !== "" ? new Date(value) : value;
  }
  if (overrides.status !== undefined && overrides.status !== "active") {
    Object.assign(out, { attendance: null, serviceHours: null, attendanceBy: null, attendanceAt: null });
  }
  return { ...out, ...overrides };
}

// ---------------------------------------------------------------- views

/** Duration in whole hours; shifts created before R11 derive it from endAt. */
function durations(shift: Values): { durationHours: number; durationMaxHours: number | null } {
  const stored = num(shift.durationHours);
  if (Number.isInteger(stored) && stored >= 1) {
    const max = num(shift.durationMaxHours);
    return { durationHours: stored, durationMaxHours: Number.isInteger(max) && max > stored ? max : null };
  }
  const start = timeMs(shift.startAt) ?? 0;
  const end = timeMs(shift.endAt) ?? start;
  return { durationHours: Math.min(MAX_DURATION_HOURS, Math.max(1, Math.round((end - start) / HOUR_MS))), durationMaxHours: null };
}

/** R19: service hours filled in when marking present — the longest length of the shift (e.g. 3 for "1～3 小時"). */
function defaultServiceHours(shift: Values): number {
  const { durationHours, durationMaxHours } = durations(shift);
  return durationMaxHours ?? durationHours;
}

function shiftView(id: string, shift: Values, task: Values, myStatus: string | null, nowMs: number) {
  const startMs = timeMs(shift.startAt) ?? 0;
  const opensMs = timeMs(shift.signupOpensAt);
  const closesMs = timeMs(shift.signupClosesAt);
  const capacity = num(shift.capacity);
  const registeredCount = num(shift.registeredCount);
  let signupState = "open";
  if (str(task.status) !== "published" || str(shift.status) === "cancelled") signupState = "unavailable";
  else if (str(shift.status) === "closed") signupState = "closed";
  else if (nowMs >= startMs) signupState = "started";
  else if (opensMs !== null && nowMs < opensMs) signupState = "not_yet";
  else if (closesMs !== null && nowMs >= closesMs) signupState = "closed";
  return {
    id,
    taskId: str(shift.taskId),
    taskTitle: str(task.title),
    taskDescription: str(task.description),
    location: str(shift.location) || str(task.location),
    note: str(shift.note),
    startAt: shift.startAt ?? null,
    endAt: shift.endAt ?? null,
    ...durations(shift),
    capacity,
    registeredCount,
    remaining: Math.max(0, capacity - registeredCount),
    waitlistCount: num(shift.waitlistCount),
    status: str(shift.status),
    signupOpensAt: shift.signupOpensAt ?? null,
    signupClosesAt: shift.signupClosesAt ?? null,
    signupState,
    myStatus,
    cancelDeadline: new Date(startMs - CANCEL_HOURS * 3600_000).toISOString(),
  };
}

async function listVolunteerShifts(ctx: FirestoreContext, who: Who): Promise<Response> {
  const now = new Date();
  const [shifts, mine] = await Promise.all([
    runQuery(ctx, "shifts", { filters: [{ field: "endAt", op: "GREATER_THAN_OR_EQUAL", value: now }], orderBy: "endAt", limit: 300 }),
    runQuery(ctx, "registrations", { filters: [{ field: "volunteerSub", op: "EQUAL", value: who.userSub }], limit: 500 }),
  ]);
  const myStatus = new Map<string, string>();
  for (const reg of mine) {
    const values = fromFields(reg.fields);
    myStatus.set(str(values.shiftId), str(values.status));
  }
  const taskIds = [...new Set(shifts.map((shift) => str(fromFields(shift.fields).taskId)).filter((id) => ID_PATTERN.test(id)))];
  const tasks = taskIds.length ? await batchGet(ctx, taskIds.map((id) => "tasks/" + id)) : new Map<string, Doc>();
  const items = [];
  for (const shift of shifts) {
    const values = fromFields(shift.fields);
    const task = tasks.get("tasks/" + str(values.taskId));
    const taskValues = task?.exists ? fromFields(task.fields) : null;
    const status = myStatus.get(shift.id) ?? null;
    const mineActive = status === "active" || status === "waitlisted";
    if (!taskValues) continue;
    const visible = taskValues.status === "published" && values.status !== "cancelled";
    if (!visible && !mineActive) continue;
    items.push(shiftView(shift.id, values, taskValues, status === "cancelled" ? null : status, now.getTime()));
  }
  items.sort((a, b) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0));
  return json({ items, cancelHours: CANCEL_HOURS });
}

// ---------------------------------------------------------------- volunteer actions

async function register(ctx: FirestoreContext, who: Who, shiftId: string, body: Record<string, unknown>): Promise<Response> {
  const allowWaitlist = body.allowWaitlist === true;
  const shiftPath = "shifts/" + shiftId;
  const shiftSnap = await getDocument(ctx, shiftPath);
  if (!shiftSnap.exists) return fail("NOT_FOUND", 404);
  const taskId = str(fromFields(shiftSnap.fields).taskId);
  if (!ID_PATTERN.test(taskId)) return fail("NOT_FOUND", 404);
  const rid = regId(shiftId, who.userSub);
  const paths = [shiftPath, "tasks/" + taskId, "registrations/" + rid, "volunteers/" + who.userSub];
  return inTransaction(ctx, paths, (docs, now) => {
    const shiftDoc = docs.get(paths[0]);
    const taskDoc = docs.get(paths[1]);
    if (!shiftDoc?.exists || !taskDoc?.exists) return fail("NOT_FOUND", 404);
    const volunteer = fromFields(docs.get(paths[3])?.fields);
    if (!docs.get(paths[3])?.exists || volunteer.status !== "active") return fail("NOT_ACTIVE_VOLUNTEER", 403);
    const shift = fromFields(shiftDoc.fields);
    const task = fromFields(taskDoc.fields);
    const nowMs = now.getTime();
    if (task.status !== "published") return fail("TASK_NOT_PUBLISHED", 409);
    if (shift.status !== "open") return fail("SHIFT_NOT_OPEN", 409);
    if (nowMs >= (timeMs(shift.startAt) ?? 0)) return fail("SHIFT_STARTED", 409);
    const opensMs = timeMs(shift.signupOpensAt);
    const closesMs = timeMs(shift.signupClosesAt);
    if (opensMs !== null && nowMs < opensMs) return fail("SIGNUP_NOT_OPEN", 409);
    if (closesMs !== null && nowMs >= closesMs) return fail("SIGNUP_CLOSED", 409);
    const existing = docs.get(paths[2]);
    const existingStatus = existing?.exists ? fromFields(existing.fields).status : null;
    if (existingStatus === "active" || existingStatus === "waitlisted") return fail("ALREADY_REGISTERED", 409, { myStatus: existingStatus });
    const capacity = num(shift.capacity);
    const registered = num(shift.registeredCount);
    const waitlisted = num(shift.waitlistCount);
    const hasSeat = registered < capacity;
    if (!hasSeat && !allowWaitlist) return fail("SHIFT_FULL", 409, { canWaitlist: true });
    const status = hasSeat ? "active" : "waitlisted";
    return {
      writes: [
        writeRegistration(ctx, rid, {
          shiftId, taskId, volunteerSub: who.userSub, realName: str(volunteer.realName), status, source: "volunteer",
          registeredAt: hasSeat ? now : null, waitlistedAt: hasSeat ? null : now, cancelledAt: null, managedBy: null, updatedAt: now,
        }),
        setShiftCounts(ctx, shiftId, hasSeat ? registered + 1 : registered, hasSeat ? waitlisted : waitlisted + 1, now),
      ],
      response: json({ status }, 201),
    };
  });
}

async function cancelOwn(ctx: FirestoreContext, who: Who, shiftId: string): Promise<Response> {
  const rid = regId(shiftId, who.userSub);
  const paths = ["shifts/" + shiftId, "registrations/" + rid];
  return inTransaction(ctx, paths, (docs, now) => {
    const shiftDoc = docs.get(paths[0]);
    const regDoc = docs.get(paths[1]);
    if (!shiftDoc?.exists) return fail("NOT_FOUND", 404);
    const reg = fromFields(regDoc?.fields);
    if (!regDoc?.exists || (reg.status !== "active" && reg.status !== "waitlisted")) return fail("NOT_REGISTERED", 409);
    const shift = fromFields(shiftDoc.fields);
    const startMs = timeMs(shift.startAt) ?? 0;
    const nowMs = now.getTime();
    if (nowMs >= startMs) return fail("SHIFT_STARTED", 409);
    if (reg.status === "active" && nowMs > startMs - CANCEL_HOURS * 3600_000) {
      return fail("CANCEL_DEADLINE_PASSED", 409, { cancelHours: CANCEL_HOURS });
    }
    const wasActive = reg.status === "active";
    return {
      writes: [
        writeRegistration(ctx, rid, regValues(reg, { status: "cancelled", cancelledAt: now, cancelledBy: who.userSub, updatedAt: now })),
        setShiftCounts(ctx, shiftId,
          Math.max(0, num(shift.registeredCount) - (wasActive ? 1 : 0)),
          Math.max(0, num(shift.waitlistCount) - (wasActive ? 0 : 1)), now),
      ],
      response: json({ status: "cancelled" }),
    };
  });
}

// ---------------------------------------------------------------- admin: tasks & shifts

function taskInput(body: Record<string, unknown>, partial: boolean): Record<string, string> | Response {
  const out: Record<string, string> = {};
  const fields: Array<[string, number, boolean]> = [["title", 60, true], ["description", 1000, false], ["location", 100, false]];
  for (const [key, max, required] of fields) {
    if (partial && body[key] === undefined) continue;
    const value = cleanText(body[key], max, required);
    if (value === null) return fail("INVALID_" + key.toUpperCase(), 400);
    out[key] = value;
  }
  if (!partial || body.status !== undefined) {
    const status = body.status ?? "draft";
    if (typeof status !== "string" || !(TASK_STATUSES as readonly string[]).includes(status)) return fail("INVALID_STATUS", 400);
    out.status = status;
  }
  return out;
}

// R19 (2026-12-05): task list with each task's period (first shift start ～ last shift end), whether it has ended
// (it has shifts and all non-cancelled shifts are over) and how many attendances are still unconfirmed.
// Open tasks are computed from their shifts (taskId IN …, 30 ids per query). Archived ("關閉封存", status closed) tasks
// keep the period stored when they were archived, so old tasks do not make this list slower over time; archived tasks
// from before R19 are computed once and the period is stored.
const IN_LIMIT = 30;
const SHIFT_SUMMARY_FIELDS = ["taskId", "startAt", "endAt", "status", "capacity", "registeredCount", "waitlistCount"];

async function queryByTaskIds(ctx: FirestoreContext, collection: string, taskIds: string[], select: string[]) {
  const chunks: string[][] = [];
  for (let i = 0; i < taskIds.length; i += IN_LIMIT) chunks.push(taskIds.slice(i, i + IN_LIMIT));
  const results = await Promise.all(chunks.map((ids) =>
    runQuery(ctx, collection, { filters: [{ field: "taskId", op: "IN", value: ids }], select, limit: 5000 })));
  return results.flat();
}

type TaskFacts = {
  firstStartMs: number | null; lastEndMs: number | null; shiftCount: number;
  upcoming: number; nextMs: number | null; registered: number; capacity: number; waitlist: number;
  started: Set<string>;
};

function taskFacts(shifts: Array<{ id: string; fields: Record<string, FsValue> | undefined }>, nowMs: number): Map<string, TaskFacts> {
  const facts = new Map<string, TaskFacts>();
  for (const shift of shifts) {
    const values = fromFields(shift.fields);
    if (values.status === "cancelled") continue;
    const taskId = str(values.taskId);
    const item = facts.get(taskId) ?? { firstStartMs: null, lastEndMs: null, shiftCount: 0, upcoming: 0, nextMs: null, registered: 0, capacity: 0, waitlist: 0, started: new Set<string>() };
    const startMs = timeMs(values.startAt);
    const endMs = timeMs(values.endAt) ?? startMs;
    item.shiftCount += 1;
    if (startMs !== null && (item.firstStartMs === null || startMs < item.firstStartMs)) item.firstStartMs = startMs;
    if (endMs !== null && (item.lastEndMs === null || endMs > item.lastEndMs)) item.lastEndMs = endMs;
    if (startMs !== null && startMs <= nowMs) item.started.add(shift.id);
    // upcoming = not yet ended (same as before R19)
    if (endMs !== null && endMs >= nowMs) {
      item.upcoming += 1;
      if (startMs !== null && (item.nextMs === null || startMs < item.nextMs)) item.nextMs = startMs;
      item.registered += num(values.registeredCount);
      item.capacity += num(values.capacity);
      item.waitlist += num(values.waitlistCount);
    }
    facts.set(taskId, item);
  }
  return facts;
}

/** Active registrations without attendance on shifts that have started, per task. */
async function pendingAttendance(ctx: FirestoreContext, facts: Map<string, TaskFacts>): Promise<Map<string, number>> {
  const taskIds = [...facts.entries()].filter(([, item]) => item.started.size > 0).map(([id]) => id);
  const pending = new Map<string, number>();
  if (taskIds.length === 0) return pending;
  const regs = await queryByTaskIds(ctx, "registrations", taskIds, ["taskId", "shiftId", "status", "attendance"]);
  for (const reg of regs) {
    const values = fromFields(reg.fields);
    const taskId = str(values.taskId);
    if (values.status !== "active" || values.attendance === "present" || values.attendance === "absent") continue;
    if (!facts.get(taskId)?.started.has(str(values.shiftId))) continue;
    pending.set(taskId, (pending.get(taskId) ?? 0) + 1);
  }
  return pending;
}

async function listTasks(ctx: FirestoreContext): Promise<Response> {
  const tasks = await runQuery(ctx, "tasks", { limit: 500 });
  const now = new Date();
  const nowMs = now.getTime();
  const taskValues = new Map(tasks.map((task) => [task.id, fromFields(task.fields)]));
  const hasStoredPeriod = (values: Values) => values.periodStoredAt !== undefined && values.periodStoredAt !== null;
  const compute = tasks.filter((task) => ID_PATTERN.test(task.id) &&
    (taskValues.get(task.id)!.status !== "closed" || !hasStoredPeriod(taskValues.get(task.id)!))).map((task) => task.id);
  const facts = compute.length ? taskFacts(await queryByTaskIds(ctx, "shifts", compute, SHIFT_SUMMARY_FIELDS), nowMs) : new Map<string, TaskFacts>();
  const openFacts = new Map([...facts].filter(([id]) => taskValues.get(id)?.status !== "closed"));
  const pending = await pendingAttendance(ctx, openFacts);

  // archived before R19: store the period now (one commit, best effort)
  const backfill = compute.filter((id) => taskValues.get(id)!.status === "closed");
  if (backfill.length) {
    try {
      await commit(ctx, backfill.map((id) => periodWrite(ctx, id, facts.get(id), now)));
    } catch {
      // computed again next time
    }
  }

  const items = tasks.map((task) => {
    const v = taskValues.get(task.id)!;
    const archived = v.status === "closed";
    const f = facts.get(task.id);
    const stored = archived && hasStoredPeriod(v);
    const firstMs = stored ? timeMs(v.firstShiftAt) : f?.firstStartMs ?? null;
    const lastMs = stored ? timeMs(v.lastShiftEndAt) : f?.lastEndMs ?? null;
    const shiftCount = stored ? num(v.shiftCount) : f?.shiftCount ?? 0;
    return {
      id: task.id, title: str(v.title), description: str(v.description), location: str(v.location),
      status: str(v.status), createdAt: v.createdAt ?? null, updatedAt: v.updatedAt ?? null,
      upcomingShifts: archived ? 0 : f?.upcoming ?? 0,
      nextShiftAt: !archived && f?.nextMs != null ? new Date(f.nextMs).toISOString() : null,
      registeredTotal: archived ? 0 : f?.registered ?? 0, capacityTotal: archived ? 0 : f?.capacity ?? 0, waitlistTotal: archived ? 0 : f?.waitlist ?? 0,
      shiftCount,
      firstShiftAt: firstMs !== null ? new Date(firstMs).toISOString() : null,
      lastShiftEndAt: lastMs !== null ? new Date(lastMs).toISOString() : null,
      ended: shiftCount > 0 && lastMs !== null && lastMs < nowMs,
      pendingAttendance: archived ? null : pending.get(task.id) ?? 0,
    };
  });
  items.sort((a, b) => (timeMs(b.createdAt) ?? 0) - (timeMs(a.createdAt) ?? 0));
  return json({ items });
}

/** Stores the period of an archived task (first start, last end, number of non-cancelled shifts). */
function periodWrite(ctx: FirestoreContext, taskId: string, item: TaskFacts | undefined, now: Date, precondition?: Record<string, unknown>) {
  const fields = {
    firstShiftAt: item?.firstStartMs != null ? new Date(item.firstStartMs) : null,
    lastShiftEndAt: item?.lastEndMs != null ? new Date(item.lastEndMs) : null,
    shiftCount: item?.shiftCount ?? 0,
    periodStoredAt: now,
  };
  return {
    update: { name: docName(ctx, "tasks/" + taskId), fields: toFields(fields) },
    updateMask: { fieldPaths: Object.keys(fields) },
    currentDocument: precondition ?? { exists: true },
  };
}

// R19: archive ("關閉封存") several tasks at once — only tasks that have ended and whose attendance is all confirmed.
const MAX_ARCHIVE = 50;
async function archiveTasks(ctx: FirestoreContext, who: Who, body: Record<string, unknown>): Promise<Response> {
  const ids = body.taskIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ARCHIVE || ids.some((id) => typeof id !== "string" || !ID_PATTERN.test(id))) {
    return fail("INVALID_TASKS", 400, { max: MAX_ARCHIVE });
  }
  const unique = [...new Set(ids as string[])];
  const docs = await batchGet(ctx, unique.map((id) => "tasks/" + id));
  const now = new Date();
  const facts = taskFacts(await queryByTaskIds(ctx, "shifts", unique, SHIFT_SUMMARY_FIELDS), now.getTime());
  const pending = await pendingAttendance(ctx, facts);
  const writes: Array<Record<string, unknown>> = [];
  const archived: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  for (const id of unique) {
    const doc = docs.get("tasks/" + id);
    const item = facts.get(id);
    if (!doc?.exists) { skipped.push({ id, reason: "NOT_FOUND" }); continue; }
    if (fromFields(doc.fields).status === "closed") { skipped.push({ id, reason: "ALREADY_ARCHIVED" }); continue; }
    if (!item || item.lastEndMs === null || item.lastEndMs >= now.getTime()) { skipped.push({ id, reason: "NOT_ENDED" }); continue; }
    if ((pending.get(id) ?? 0) > 0) { skipped.push({ id, reason: "ATTENDANCE_PENDING" }); continue; }
    const fields = { status: "closed", updatedAt: now };
    writes.push({
      update: { name: docName(ctx, "tasks/" + id), fields: toFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) },
      currentDocument: { exists: true },
    });
    writes.push(periodWrite(ctx, id, item, now));
    writes.push(audit(ctx, who.userSub, "task_archive", "tasks/" + id, now));
    archived.push(id);
  }
  if (writes.length) await commit(ctx, writes);
  return json({ archived, skipped });
}

async function createTask(ctx: FirestoreContext, who: Who, body: Record<string, unknown>): Promise<Response> {
  const input = taskInput(body, false);
  if (input instanceof Response) return input;
  const id = randomId();
  const now = new Date();
  await commit(ctx, [
    {
      update: {
        name: docName(ctx, "tasks/" + id),
        fields: toFields({ ...input, createdBy: who.userSub, createdAt: now, updatedAt: now, publishedAt: input.status === "published" ? now : null }),
      },
      currentDocument: { exists: false },
    },
    audit(ctx, who.userSub, "task_create", "tasks/" + id, now),
  ]);
  return json({ id }, 201);
}

async function updateTask(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  const input = taskInput(body, true);
  if (input instanceof Response) return input;
  if (Object.keys(input).length === 0) return fail("NOTHING_TO_UPDATE", 400);
  const current = await getDocument(ctx, "tasks/" + taskId);
  if (!current.exists) return fail("NOT_FOUND", 404);
  const now = new Date();
  const values: Record<string, string | Date> = { ...input, updatedAt: now };
  if (input.status === "published" && !fromFields(current.fields).publishedAt) values.publishedAt = now;
  const writes: Array<Record<string, unknown>> = [
    {
      update: { name: docName(ctx, "tasks/" + taskId), fields: toFields(values) },
      updateMask: { fieldPaths: Object.keys(values) },
      currentDocument: { exists: true },
    },
  ];
  // R19: "關閉封存" stores the task period (see listTasks)
  if (input.status === "closed") {
    const facts = taskFacts(await queryByTaskIds(ctx, "shifts", [taskId], SHIFT_SUMMARY_FIELDS), now.getTime());
    writes.push(periodWrite(ctx, taskId, facts.get(taskId), now));
  }
  writes.push(audit(ctx, who.userSub, "task_update", "tasks/" + taskId, now));
  await commit(ctx, writes);
  return json({ id: taskId });
}

type ShiftInput = {
  startAt?: Date; durationHours?: number; durationMaxHours?: number | null; capacity?: number; status?: string;
  location?: string; note?: string; signupOpensAt?: Date | null; signupClosesAt?: Date | null;
};

function onHalfHour(date: Date): boolean {
  return date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0 && date.getUTCMinutes() % 30 === 0;
}
function onHour(date: Date): boolean {
  return date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0 && date.getUTCMinutes() === 0;
}
function wholeHours(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_DURATION_HOURS ? value : null;
}

function shiftInput(body: Record<string, unknown>, partial: boolean): ShiftInput | Response {
  const out: ShiftInput = {};
  if (!partial || body.startAt !== undefined) {
    const value = parseTime(body.startAt);
    if (!value || !onHalfHour(value)) return fail("INVALID_STARTAT", 400);
    out.startAt = value;
  }
  if (!partial || body.durationHours !== undefined) {
    const hours = wholeHours(body.durationHours);
    if (hours === null) return fail("INVALID_DURATION", 400);
    out.durationHours = hours;
  }
  if (body.durationMaxHours === undefined) {
    if (!partial) out.durationMaxHours = null;
  } else if (body.durationMaxHours === null) {
    out.durationMaxHours = null;
  } else {
    const hours = wholeHours(body.durationMaxHours);
    if (hours === null) return fail("INVALID_DURATION", 400);
    out.durationMaxHours = hours;
  }
  for (const key of ["signupOpensAt", "signupClosesAt"] as const) {
    if (body[key] === undefined) { if (!partial) out[key] = null; continue; }
    const value = parseTime(body[key]);
    if (value === undefined || (value !== null && !onHour(value))) return fail("INVALID_" + key.toUpperCase(), 400);
    out[key] = value;
  }
  if (!partial || body.capacity !== undefined) {
    const capacity = body.capacity;
    if (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) return fail("INVALID_CAPACITY", 400);
    out.capacity = capacity;
  }
  if (body.status !== undefined) {
    if (typeof body.status !== "string" || !(SHIFT_STATUSES as readonly string[]).includes(body.status)) return fail("INVALID_STATUS", 400);
    out.status = body.status;
  }
  for (const [key, max] of [["location", 100], ["note", 200]] as const) {
    if (body[key] === undefined) { if (!partial) out[key] = ""; continue; }
    const value = cleanText(body[key], max, false);
    if (value === null) return fail("INVALID_" + key.toUpperCase(), 400);
    out[key] = value;
  }
  return out;
}

type ShiftTimes = {
  startAt: Date; durationHours: number; durationMaxHours: number | null; signupOpensAt: Date | null; signupClosesAt: Date | null;
};

function checkTimes(merged: ShiftTimes): Response | null {
  const start = merged.startAt.getTime();
  if (merged.durationMaxHours !== null && merged.durationMaxHours <= merged.durationHours) return fail("INVALID_DURATION", 400);
  if (merged.signupOpensAt && merged.signupOpensAt.getTime() >= start) return fail("INVALID_SIGNUP_WINDOW", 400);
  if (merged.signupClosesAt && merged.signupClosesAt.getTime() > start) return fail("INVALID_SIGNUP_WINDOW", 400);
  if (merged.signupOpensAt && merged.signupClosesAt && merged.signupOpensAt.getTime() >= merged.signupClosesAt.getTime()) {
    return fail("INVALID_SIGNUP_WINDOW", 400);
  }
  return null;
}

function endOf(times: { startAt: Date; durationHours: number; durationMaxHours: number | null }): Date {
  return new Date(times.startAt.getTime() + (times.durationMaxHours ?? times.durationHours) * HOUR_MS);
}

async function createShift(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  const input = shiftInput(body, false);
  if (input instanceof Response) return input;
  const times: ShiftTimes = {
    startAt: input.startAt!, durationHours: input.durationHours!, durationMaxHours: input.durationMaxHours ?? null,
    signupOpensAt: input.signupOpensAt ?? null, signupClosesAt: input.signupClosesAt ?? null,
  };
  const timeError = checkTimes(times);
  if (timeError) return timeError;
  const task = await getDocument(ctx, "tasks/" + taskId);
  if (!task.exists) return fail("NOT_FOUND", 404);
  const id = randomId();
  const now = new Date();
  await commit(ctx, [
    {
      update: {
        name: docName(ctx, "shifts/" + id),
        fields: toFields({
          taskId, startAt: times.startAt, endAt: endOf(times), durationHours: times.durationHours, durationMaxHours: times.durationMaxHours,
          capacity: input.capacity!, registeredCount: 0, waitlistCount: 0,
          status: input.status ?? "open", location: input.location ?? "", note: input.note ?? "",
          signupOpensAt: input.signupOpensAt ?? null, signupClosesAt: input.signupClosesAt ?? null,
          createdBy: who.userSub, createdAt: now, updatedAt: now,
        }),
      },
      currentDocument: { exists: false },
    },
    audit(ctx, who.userSub, "shift_create", "shifts/" + id, now),
  ]);
  return json({ id }, 201);
}

async function updateShift(ctx: FirestoreContext, who: Who, shiftId: string, body: Record<string, unknown>): Promise<Response> {
  const input = shiftInput(body, true);
  if (input instanceof Response) return input;
  if (Object.keys(input).length === 0) return fail("NOTHING_TO_UPDATE", 400);
  const path = "shifts/" + shiftId;
  return inTransaction(ctx, [path], (docs, now) => {
    const doc = docs.get(path);
    if (!doc?.exists) return fail("NOT_FOUND", 404);
    const current = fromFields(doc.fields);
    const asDate = (value: unknown): Date | null => (timeMs(value) === null ? null : new Date(timeMs(value)!));
    const existing = durations(current);
    const merged: ShiftTimes = {
      startAt: input.startAt ?? asDate(current.startAt)!,
      durationHours: input.durationHours ?? existing.durationHours,
      durationMaxHours: input.durationMaxHours !== undefined ? input.durationMaxHours : existing.durationMaxHours,
      signupOpensAt: input.signupOpensAt !== undefined ? input.signupOpensAt : asDate(current.signupOpensAt),
      signupClosesAt: input.signupClosesAt !== undefined ? input.signupClosesAt : asDate(current.signupClosesAt),
    };
    const timeError = checkTimes(merged);
    if (timeError) return timeError;
    if (input.capacity !== undefined && input.capacity < num(current.registeredCount)) {
      return fail("CAPACITY_BELOW_REGISTERED", 409, { registeredCount: num(current.registeredCount) });
    }
    const values: Record<string, string | number | Date | null> = { updatedAt: now };
    for (const [key, value] of Object.entries(input)) values[key] = value as string | number | Date | null;
    if (input.startAt !== undefined || input.durationHours !== undefined || input.durationMaxHours !== undefined) {
      values.durationHours = merged.durationHours;
      values.durationMaxHours = merged.durationMaxHours;
      values.endAt = endOf(merged);
    }
    return {
      writes: [
        { update: { name: docName(ctx, path), fields: toFields(values) }, updateMask: { fieldPaths: Object.keys(values) }, currentDocument: { exists: true } },
        audit(ctx, who.userSub, "shift_update", path, now),
      ],
      response: json({ id: shiftId }),
    };
  });
}

function taipeiDate(ms: number): string {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

/** Copies a task and its non-cancelled shifts as a new draft, moving all shifts so the earliest falls on startDate. */
// R18 (2026-12-04): create many similar shifts at once (same time length, places and notes; different dates and start
// times), e.g. every working day 12/02～12/11 at 08:30 and 15:00. Also used by "複製班次". One commit, so either all
// shifts are created or none. All shifts share one optional sign-up opening time; there is no closing time (each shift can
// be edited later).
const MAX_BATCH_SHIFTS = 60;
async function createShiftBatch(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  const starts = body.startAts;
  if (!Array.isArray(starts) || starts.length === 0) return fail("INVALID_STARTAT", 400);
  if (starts.length > MAX_BATCH_SHIFTS) return fail("TOO_MANY_SHIFTS", 400, { max: MAX_BATCH_SHIFTS });
  const common = shiftInput({ ...body, startAt: starts[0], signupClosesAt: null, status: undefined }, false);
  if (common instanceof Response) return common;
  const seen = new Set<number>();
  const times: Date[] = [];
  for (const raw of starts) {
    const value = parseTime(raw);
    if (!value || !onHalfHour(value)) return fail("INVALID_STARTAT", 400);
    if (seen.has(value.getTime())) return fail("DUPLICATE_STARTAT", 400);
    seen.add(value.getTime());
    times.push(value);
  }
  const durationMaxHours = common.durationMaxHours ?? null;
  const signupOpensAt = common.signupOpensAt ?? null;
  for (const startAt of times) {
    const timeError = checkTimes({ startAt, durationHours: common.durationHours!, durationMaxHours, signupOpensAt, signupClosesAt: null });
    if (timeError) return timeError;
  }
  const task = await getDocument(ctx, "tasks/" + taskId);
  if (!task.exists) return fail("NOT_FOUND", 404);
  const now = new Date();
  const writes: Array<Record<string, unknown>> = times.sort((a, b) => a.getTime() - b.getTime()).map((startAt) => ({
    update: {
      name: docName(ctx, "shifts/" + randomId()),
      fields: toFields({
        taskId, startAt, endAt: endOf({ startAt, durationHours: common.durationHours!, durationMaxHours }),
        durationHours: common.durationHours!, durationMaxHours, capacity: common.capacity!, registeredCount: 0, waitlistCount: 0,
        status: "open", location: common.location ?? "", note: common.note ?? "", signupOpensAt, signupClosesAt: null,
        createdBy: who.userSub, createdAt: now, updatedAt: now,
      }),
    },
    currentDocument: { exists: false },
  }));
  writes.push(audit(ctx, who.userSub, "shift_batch_create", "tasks/" + taskId, now));
  await commit(ctx, writes);
  return json({ created: times.length }, 201);
}

async function copyTask(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  const source = await getDocument(ctx, "tasks/" + taskId);
  if (!source.exists) return fail("NOT_FOUND", 404);
  const task = fromFields(source.fields);
  const title = body.title === undefined ? str(task.title) : cleanText(body.title, 60, true);
  if (title === null || title === "") return fail("INVALID_TITLE", 400);
  const shifts = (await runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], limit: 500 }))
    .map((doc) => fromFields(doc.fields))
    .filter((shift) => shift.status !== "cancelled" && timeMs(shift.startAt) !== null);
  if (shifts.length > MAX_COPY_SHIFTS) return fail("TOO_MANY_SHIFTS", 400, { max: MAX_COPY_SHIFTS });
  const now = new Date();
  let offset = 0;
  if (shifts.length > 0) {
    const startDate = body.startDate;
    if (typeof startDate !== "string" || !DATE_PATTERN.test(startDate) || Number.isNaN(Date.parse(startDate + "T00:00:00Z")) ||
      new Date(startDate + "T00:00:00Z").toISOString().slice(0, 10) !== startDate) return fail("INVALID_START_DATE", 400);
    if (startDate < taipeiDate(now.getTime())) return fail("START_DATE_IN_PAST", 400);
    const earliest = Math.min(...shifts.map((shift) => timeMs(shift.startAt)!));
    offset = Date.parse(startDate + "T00:00:00Z") - Date.parse(taipeiDate(earliest) + "T00:00:00Z");
  }
  const newTaskId = randomId();
  const move = (value: unknown): Date | null => (timeMs(value) === null ? null : new Date(timeMs(value)! + offset));
  const writes: Array<Record<string, unknown>> = [{
    update: {
      name: docName(ctx, "tasks/" + newTaskId),
      fields: toFields({
        title, description: str(task.description), location: str(task.location), status: "draft", copiedFrom: taskId,
        createdBy: who.userSub, createdAt: now, updatedAt: now, publishedAt: null,
      }),
    },
    currentDocument: { exists: false },
  }];
  for (const shift of shifts) {
    const startAt = move(shift.startAt)!;
    const { durationHours, durationMaxHours } = durations(shift);
    writes.push({
      update: {
        name: docName(ctx, "shifts/" + randomId()),
        fields: toFields({
          taskId: newTaskId, startAt, endAt: move(shift.endAt) ?? endOf({ startAt, durationHours, durationMaxHours }),
          durationHours, durationMaxHours, capacity: num(shift.capacity), registeredCount: 0, waitlistCount: 0, status: "open",
          location: str(shift.location), note: str(shift.note), signupOpensAt: move(shift.signupOpensAt), signupClosesAt: move(shift.signupClosesAt),
          createdBy: who.userSub, createdAt: now, updatedAt: now,
        }),
      },
      currentDocument: { exists: false },
    });
  }
  writes.push(audit(ctx, who.userSub, "task_copy", "tasks/" + newTaskId, now));
  await commit(ctx, writes);
  return json({ id: newTaskId, shifts: shifts.length }, 201);
}

async function listTaskShifts(ctx: FirestoreContext, taskId: string): Promise<Response> {
  const task = await getDocument(ctx, "tasks/" + taskId);
  if (!task.exists) return fail("NOT_FOUND", 404);
  const taskValues = fromFields(task.fields);
  const shifts = await runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], limit: 500 });
  const nowMs = Date.now();
  const items = shifts.map((shift) => shiftView(shift.id, fromFields(shift.fields), taskValues, null, nowMs));
  items.sort((a, b) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0));
  return json({ items });
}

// ---------------------------------------------------------------- admin: registrations

async function listShiftRegistrations(ctx: FirestoreContext, shiftId: string): Promise<Response> {
  const shift = await getDocument(ctx, "shifts/" + shiftId);
  if (!shift.exists) return fail("NOT_FOUND", 404);
  const regs = await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "EQUAL", value: shiftId }], limit: 1000 });
  const order: Record<string, number> = { active: 0, waitlisted: 1, cancelled: 2 };
  const items = regs.map((reg) => {
    const v = fromFields(reg.fields);
    return {
      volunteerId: str(v.volunteerSub), realName: str(v.realName), status: str(v.status), source: str(v.source),
      registeredAt: v.registeredAt ?? null, waitlistedAt: v.waitlistedAt ?? null, cancelledAt: v.cancelledAt ?? null,
      attendance: v.status === "active" && (v.attendance === "present" || v.attendance === "absent") ? v.attendance : null,
      serviceHours: v.status === "active" && v.attendance === "present" && typeof v.serviceHours === "number" ? v.serviceHours : null,
    };
  });
  items.sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3) ||
    (timeMs(a.registeredAt ?? a.waitlistedAt ?? a.cancelledAt) ?? 0) - (timeMs(b.registeredAt ?? b.waitlistedAt ?? b.cancelledAt) ?? 0));
  const shiftValues = fromFields(shift.fields);
  return json({
    items,
    shift: {
      capacity: num(shiftValues.capacity), registeredCount: num(shiftValues.registeredCount),
      started: (timeMs(shiftValues.startAt) ?? Infinity) <= Date.now(), defaultHours: defaultServiceHours(shiftValues),
    },
  });
}

async function listActiveVolunteers(ctx: FirestoreContext): Promise<Response> {
  const volunteers = await runQuery(ctx, "volunteers", { filters: [{ field: "status", op: "EQUAL", value: "active" }], limit: 1000 });
  const items = volunteers.map((doc) => {
    const v = fromFields(doc.fields);
    return { id: doc.id, realName: str(v.realName), displayName: str(v.displayName) };
  });
  items.sort((a, b) => a.realName.localeCompare(b.realName, "zh-Hant"));
  return json({ items });
}

async function adminRegistrationAction(
  ctx: FirestoreContext, who: Who, shiftId: string, volunteerSub: string, action: "promote" | "cancel" | "assign",
): Promise<Response> {
  const rid = regId(shiftId, volunteerSub);
  const paths = ["shifts/" + shiftId, "registrations/" + rid, "volunteers/" + volunteerSub];
  return inTransaction(ctx, paths, (docs, now) => {
    const shiftDoc = docs.get(paths[0]);
    if (!shiftDoc?.exists) return fail("NOT_FOUND", 404);
    const shift = fromFields(shiftDoc.fields);
    const regDoc = docs.get(paths[1]);
    const reg = regDoc?.exists ? fromFields(regDoc.fields) : null;
    const registered = num(shift.registeredCount);
    const waitlisted = num(shift.waitlistCount);
    const capacity = num(shift.capacity);
    const target = "registrations/" + rid;

    if (action === "cancel") {
      if (!reg || (reg.status !== "active" && reg.status !== "waitlisted")) return fail("NOT_REGISTERED", 409);
      const wasActive = reg.status === "active";
      return {
        writes: [
          writeRegistration(ctx, rid, regValues(reg, { status: "cancelled", cancelledAt: now, cancelledBy: who.userSub, managedBy: who.userSub, updatedAt: now })),
          setShiftCounts(ctx, shiftId, Math.max(0, registered - (wasActive ? 1 : 0)), Math.max(0, waitlisted - (wasActive ? 0 : 1)), now),
          audit(ctx, who.userSub, "registration_admin_cancel", target, now),
        ],
        response: json({ status: "cancelled" }),
      };
    }
    if (shift.status === "cancelled") return fail("SHIFT_CANCELLED", 409);
    if (registered >= capacity) return fail("SHIFT_FULL", 409);
    if (action === "promote") {
      if (!reg || reg.status !== "waitlisted") return fail("NOT_WAITLISTED", 409);
      return {
        writes: [
          writeRegistration(ctx, rid, regValues(reg, { status: "active", registeredAt: now, managedBy: who.userSub, updatedAt: now })),
          setShiftCounts(ctx, shiftId, registered + 1, Math.max(0, waitlisted - 1), now),
          audit(ctx, who.userSub, "registration_promote", target, now),
        ],
        response: json({ status: "active" }),
      };
    }
    // assign
    const volunteerDoc = docs.get(paths[2]);
    const volunteer = fromFields(volunteerDoc?.fields);
    if (!volunteerDoc?.exists || volunteer.status !== "active") return fail("NOT_ACTIVE_VOLUNTEER", 409);
    if (reg && reg.status === "active") return fail("ALREADY_REGISTERED", 409, { myStatus: "active" });
    if (reg && reg.status === "waitlisted") return fail("USE_PROMOTE", 409);
    return {
      writes: [
        writeRegistration(ctx, rid, {
          shiftId, taskId: str(shift.taskId), volunteerSub, realName: str(volunteer.realName), status: "active", source: "admin",
          registeredAt: now, waitlistedAt: null, cancelledAt: null, managedBy: who.userSub, updatedAt: now,
        }),
        setShiftCounts(ctx, shiftId, registered + 1, waitlisted, now),
        audit(ctx, who.userSub, "registration_assign", target, now),
      ],
      response: json({ status: "active" }, 201),
    };
  });
}

// ---------------------------------------------------------------- R13: attendance

const MAX_SERVICE_HOURS = 24;

/** Marks one active registration present / absent (or clears it). Only after the shift has started. */
async function markAttendance(ctx: FirestoreContext, who: Who, shiftId: string, volunteerSub: string, body: Record<string, unknown>): Promise<Response> {
  const attendance = body.attendance;
  if (attendance !== "present" && attendance !== "absent" && attendance !== null) return fail("INVALID_ATTENDANCE", 400);
  let hours: number | null = null;
  if (attendance === "present" && body.hours !== undefined && body.hours !== null) {
    const value = body.hours;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_SERVICE_HOURS || Math.round(value * 2) !== value * 2) {
      return fail("INVALID_HOURS", 400);
    }
    hours = value;
  }
  const rid = regId(shiftId, volunteerSub);
  const paths = ["shifts/" + shiftId, "registrations/" + rid];
  return inTransaction(ctx, paths, (docs, now) => {
    const shiftDoc = docs.get(paths[0]);
    if (!shiftDoc?.exists) return fail("NOT_FOUND", 404);
    const shift = fromFields(shiftDoc.fields);
    if (shift.status === "cancelled") return fail("SHIFT_CANCELLED", 409);
    if ((timeMs(shift.startAt) ?? Infinity) > now.getTime()) return fail("ATTENDANCE_TOO_EARLY", 409);
    const regDoc = docs.get(paths[1]);
    const reg = regDoc?.exists ? fromFields(regDoc.fields) : null;
    if (!reg || reg.status !== "active") return fail("NOT_REGISTERED", 409);
    const serviceHours = attendance === "present" ? hours ?? defaultServiceHours(shift) : null;
    return {
      writes: [
        {
          update: {
            name: docName(ctx, "registrations/" + rid),
            fields: toFields({ attendance, serviceHours, attendanceBy: attendance === null ? null : who.userSub, attendanceAt: attendance === null ? null : now, updatedAt: now }),
          },
          updateMask: { fieldPaths: ["attendance", "serviceHours", "attendanceBy", "attendanceAt", "updatedAt"] },
          currentDocument: { exists: true },
        },
        audit(ctx, who.userSub, "attendance_mark", "registrations/" + rid, now),
      ],
      response: json({ attendance, serviceHours }),
    };
  });
}

/** The signed-in user's past shifts (started, still registered) with attendance and hours. */
async function myRecords(ctx: FirestoreContext, who: Who): Promise<Response> {
  const regs = await runQuery(ctx, "registrations", { filters: [{ field: "volunteerSub", op: "EQUAL", value: who.userSub }], limit: 2000 });
  const active = regs.map((reg) => fromFields(reg.fields)).filter((reg) => reg.status === "active" && ID_PATTERN.test(str(reg.shiftId)));
  const shiftDocs = active.length ? await batchGet(ctx, [...new Set(active.map((reg) => "shifts/" + str(reg.shiftId)))]) : new Map<string, Doc>();
  const nowMs = Date.now();
  const rows = [];
  for (const reg of active) {
    const shiftDoc = shiftDocs.get("shifts/" + str(reg.shiftId));
    if (!shiftDoc?.exists) continue;
    const shift = fromFields(shiftDoc.fields);
    if (shift.status === "cancelled" || (timeMs(shift.startAt) ?? Infinity) > nowMs) continue;
    rows.push({ reg, shift });
  }
  const taskIds = [...new Set(rows.map((row) => str(row.shift.taskId)).filter((id) => ID_PATTERN.test(id)))];
  const tasks = taskIds.length ? await batchGet(ctx, taskIds.map((id) => "tasks/" + id)) : new Map<string, Doc>();
  let presentCount = 0;
  let totalHours = 0;
  const items = rows.map(({ reg, shift }) => {
    const present = reg.attendance === "present";
    const hours = present && typeof reg.serviceHours === "number" ? reg.serviceHours : null;
    if (present) { presentCount += 1; totalHours += hours ?? 0; }
    return {
      shiftId: str(reg.shiftId), taskTitle: str(fromFields(tasks.get("tasks/" + str(shift.taskId))?.fields).title),
      startAt: shift.startAt ?? null, ...durations(shift),
      attendance: reg.attendance === "present" || reg.attendance === "absent" ? reg.attendance : null, serviceHours: hours,
    };
  });
  items.sort((a, b) => (timeMs(b.startAt) ?? 0) - (timeMs(a.startAt) ?? 0));
  return json({ items: items.slice(0, 200), presentCount, totalHours });
}

// ---------------------------------------------------------------- R13: delete (test-data clean-up)

const MAX_DELETE_WRITES = 450;

/** Deletes a task that is not published and has no active / waitlisted registrations, with its shifts and cancelled registrations. */
async function deleteTask(ctx: FirestoreContext, who: Who, taskId: string): Promise<Response> {
  const [shifts, regs] = await Promise.all([
    runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], limit: 1000 }),
    runQuery(ctx, "registrations", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], limit: 5000 }),
  ]);
  const live = regs.filter((reg) => { const status = fromFields(reg.fields).status; return status === "active" || status === "waitlisted"; }).length;
  if (live > 0) return fail("HAS_REGISTRATIONS", 409, { count: live });
  if (shifts.length + regs.length + 2 > MAX_DELETE_WRITES) return fail("TOO_MANY_TO_DELETE", 409);
  const taskPath = "tasks/" + taskId;
  return inTransaction(ctx, [taskPath, ...shifts.map((shift) => "shifts/" + shift.id)], (docs, now) => {
    const task = docs.get(taskPath);
    if (!task?.exists) return fail("NOT_FOUND", 404);
    if (fromFields(task.fields).status === "published") return fail("UNPUBLISH_BEFORE_DELETE", 409);
    for (const shift of shifts) {
      const values = fromFields(docs.get("shifts/" + shift.id)?.fields);
      if (num(values.registeredCount) > 0 || num(values.waitlistCount) > 0) return fail("HAS_REGISTRATIONS", 409);
    }
    return {
      writes: [
        { delete: docName(ctx, taskPath) },
        ...shifts.map((shift) => ({ delete: docName(ctx, "shifts/" + shift.id) })),
        ...regs.map((reg) => ({ delete: docName(ctx, "registrations/" + reg.id) })),
        audit(ctx, who.userSub, "task_delete", taskPath, now),
      ],
      response: json({ deleted: true, shifts: shifts.length }),
    };
  });
}

/** Deletes a shift with no active / waitlisted registrations (and its cancelled registrations). */
async function deleteShift(ctx: FirestoreContext, who: Who, shiftId: string): Promise<Response> {
  const regs = await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "EQUAL", value: shiftId }], limit: 2000 });
  const live = regs.filter((reg) => { const status = fromFields(reg.fields).status; return status === "active" || status === "waitlisted"; }).length;
  if (live > 0) return fail("HAS_REGISTRATIONS", 409, { count: live });
  if (regs.length + 2 > MAX_DELETE_WRITES) return fail("TOO_MANY_TO_DELETE", 409);
  const shiftPath = "shifts/" + shiftId;
  return inTransaction(ctx, [shiftPath], (docs, now) => {
    const shift = docs.get(shiftPath);
    if (!shift?.exists) return fail("NOT_FOUND", 404);
    const values = fromFields(shift.fields);
    if (num(values.registeredCount) > 0 || num(values.waitlistCount) > 0) return fail("HAS_REGISTRATIONS", 409);
    return {
      writes: [
        { delete: docName(ctx, shiftPath) },
        ...regs.map((reg) => ({ delete: docName(ctx, "registrations/" + reg.id) })),
        audit(ctx, who.userSub, "shift_delete", shiftPath, now),
      ],
      response: json({ deleted: true }),
    };
  });
}

// ---------------------------------------------------------------- router

async function whoAmI(request: Request, env: Env, ctx: FirestoreContext): Promise<Who | null> {
  const session = await readSession(request, env, ctx);
  if (!session) return null;
  const docs = await batchGet(ctx, ["admins/" + session.userSub, "volunteers/" + session.userSub]);
  const admin = fromFields(docs.get("admins/" + session.userSub)?.fields);
  const volunteer = fromFields(docs.get("volunteers/" + session.userSub)?.fields);
  const adminRole = docs.get("admins/" + session.userSub)?.exists && admin.status === "active" &&
    (admin.role === "super_admin" || admin.role === "admin") ? str(admin.role) : null;
  return {
    userSub: session.userSub,
    sessionHash: session.sessionHash,
    adminRole,
    volunteerActive: Boolean(docs.get("volunteers/" + session.userSub)?.exists) && volunteer.status === "active",
  };
}

export async function handleSchedulingRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const isVolunteerPath = path === "/api/shifts" || path.startsWith("/api/shifts/");
  const isAdminPath = path === "/api/admin/tasks" || path.startsWith("/api/admin/tasks/") ||
    path.startsWith("/api/admin/shifts/") || path === "/api/admin/volunteers";
  if (!isVolunteerPath && !isAdminPath) return null;

  const method = request.method;
  type Route = { kind: string; params: string[] };
  let route: Route | null = null;
  const allowed: string[] = [];
  const on = (pattern: RegExp, verb: string, kind: string) => {
    const hit = path.match(pattern);
    if (!hit) return;
    allowed.push(verb);
    if (verb === method && !route) route = { kind, params: hit.slice(1) };
  };
  on(/^\/api\/shifts$/, "GET", "volunteer_list");
  on(/^\/api\/shifts\/records$/, "GET", "my_records");
  on(/^\/api\/shifts\/([^/]+)\/register$/, "POST", "register");
  on(/^\/api\/shifts\/([^/]+)\/cancel$/, "POST", "cancel_own");
  on(/^\/api\/admin\/tasks$/, "GET", "task_list");
  on(/^\/api\/admin\/tasks$/, "POST", "task_create");
  on(/^\/api\/admin\/tasks\/archive$/, "POST", "task_archive");
  on(/^\/api\/admin\/tasks\/([^/]+)$/, "POST", "task_update");
  on(/^\/api\/admin\/tasks\/([^/]+)\/copy$/, "POST", "task_copy");
  on(/^\/api\/admin\/tasks\/([^/]+)\/delete$/, "POST", "task_delete");
  on(/^\/api\/admin\/shifts\/([^/]+)\/delete$/, "POST", "shift_delete");
  on(/^\/api\/admin\/tasks\/([^/]+)\/shifts$/, "GET", "shift_list");
  on(/^\/api\/admin\/tasks\/([^/]+)\/shifts$/, "POST", "shift_create");
  on(/^\/api\/admin\/tasks\/([^/]+)\/shifts\/batch$/, "POST", "shift_batch");
  on(/^\/api\/admin\/shifts\/([^/]+)$/, "POST", "shift_update");
  on(/^\/api\/admin\/shifts\/([^/]+)\/registrations$/, "GET", "reg_list");
  on(/^\/api\/admin\/shifts\/([^/]+)\/registrations\/([^/]+)\/(promote|cancel)$/, "POST", "reg_action");
  on(/^\/api\/admin\/shifts\/([^/]+)\/registrations\/([^/]+)\/attendance$/, "POST", "attendance");
  on(/^\/api\/admin\/shifts\/([^/]+)\/assign$/, "POST", "assign");
  on(/^\/api\/admin\/volunteers$/, "GET", "volunteers");
  if (!route) return allowed.length ? fail("METHOD_NOT_ALLOWED", 405) : fail("NOT_FOUND", 404);
  const { kind, params } = route as Route;
  const withSub = kind === "reg_action" || kind === "attendance";
  const idParams = withSub ? [params[0]] : params;
  if (idParams.some((id) => !ID_PATTERN.test(id))) return fail("NOT_FOUND", 404);
  if (withSub && !SUB_PATTERN.test(params[1])) return fail("NOT_FOUND", 404);

  try {
    if (method === "POST" && request.headers.get("Origin") !== url.origin) return fail("ORIGIN_MISMATCH", 403);
    const ctx = await getFirestoreContext(env);
    const who = await whoAmI(request, env, ctx);
    if (!who) return fail("LOGIN_REQUIRED", 401);
    if (isAdminPath && !who.adminRole) return fail("FORBIDDEN", 403);
    if (kind === "volunteer_list" && !who.volunteerActive && !who.adminRole) return fail("FORBIDDEN", 403);
    let body: Record<string, unknown> = {};
    if (method === "POST") {
      if (!(await verifyCsrf(env, who.sessionHash, request.headers.get("X-CSRF-Token")))) return fail("CSRF_INVALID", 403);
      const parsed = await readBody(request);
      if (!parsed) return fail("INVALID_REQUEST", 400);
      body = parsed;
    }
    switch (kind) {
      case "volunteer_list": return await listVolunteerShifts(ctx, who);
      case "my_records": return await myRecords(ctx, who);
      case "task_delete": return await deleteTask(ctx, who, params[0]);
      case "shift_delete": return await deleteShift(ctx, who, params[0]);
      case "attendance": return await markAttendance(ctx, who, params[0], params[1], body);
      case "register": return await register(ctx, who, params[0], body);
      case "cancel_own": return await cancelOwn(ctx, who, params[0]);
      case "task_list": return await listTasks(ctx);
      case "task_create": return await createTask(ctx, who, body);
      case "task_archive": return await archiveTasks(ctx, who, body);
      case "task_update": return await updateTask(ctx, who, params[0], body);
      case "task_copy": return await copyTask(ctx, who, params[0], body);
      case "shift_list": return await listTaskShifts(ctx, params[0]);
      case "shift_create": return await createShift(ctx, who, params[0], body);
      case "shift_batch": return await createShiftBatch(ctx, who, params[0], body);
      case "shift_update": return await updateShift(ctx, who, params[0], body);
      case "reg_list": return await listShiftRegistrations(ctx, params[0]);
      case "reg_action": return await adminRegistrationAction(ctx, who, params[0], params[1], params[2] as "promote" | "cancel");
      case "assign": {
        const volunteerId = body.volunteerId;
        if (typeof volunteerId !== "string" || !SUB_PATTERN.test(volunteerId)) return fail("INVALID_VOLUNTEER", 400);
        return await adminRegistrationAction(ctx, who, params[0], volunteerId, "assign");
      }
      case "volunteers": return await listActiveVolunteers(ctx);
    }
    return fail("NOT_FOUND", 404);
  } catch {
    return fail("SCHEDULING_INTERNAL_ERROR", 500);
  }
}
