import type { Env } from "./env";
import { take, type Limit } from "./rateLimit";
import type { FirestoreContext, FsValue } from "./firestore";
import {
  FirestoreError, batchGet, batchGetInTransaction, commit, fromFields, getDocument, rollback, runQuery, toFields,
} from "./firestore";
import { getFirestoreContext } from "./gcp";
import { readSession, verifyCsrf } from "./session";
import { forgetServiceTotals } from "./roster";
import { addPresent, emptyTotals, kindOf, type KindTotals, type TaskKind } from "../src/taskKinds";
import { JSON_BODY_LIMIT, readLimitedText } from "./body";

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
// R20 (2026-12-05): shift lengths, hour ranges and service hours are whole hours 1～8 (專案擁有者: 8 小時就很多了)
const MAX_DURATION_HOURS = 8;
const LEGACY_MAX_HOURS = 24; // shifts from before R11 derive their length from endAt
const MAX_COPY_SHIFTS = 100;
const HOUR_MS = 3600_000;
const DAY_MS = 86400_000;
const TAIPEI_OFFSET_MS = 8 * HOUR_MS;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const ID_PATTERN = /^[A-Za-z0-9]{20}$/;
const SUB_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TASK_STATUSES = ["draft", "published", "closed"] as const;
/**
 * R33 (D-074): open tasks (draft, published) and archived ones are read with separate queries. Before, one query read
 * every task with a limit of 500 and no order, so a long history of archived tasks could silently push open tasks out
 * of 任務管理 and the LINE /待辦 counts. Both are single-field conditions (no composite index).
 */
const OPEN_TASKS_MAX = 500;
const CLOSED_TASKS_MAX = 2000;
function openTasksQuery(select?: string[]) {
  return { filters: [{ field: "status", op: "IN" as const, value: ["draft", "published"] }], ...(select ? { select } : {}), limit: OPEN_TASKS_MAX };
}
const SHIFT_STATUSES = ["open", "closed", "cancelled"] as const;

type Values = Record<string, string | number | boolean | null>;
type Doc = { exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string };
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
  // R42: at most JSON_BODY_LIMIT bytes are read (worker/body.ts)
  const raw = await readLimitedText(request, JSON_BODY_LIMIT);
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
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

function audit(ctx: FirestoreContext, actorSub: string, action: string, target: string, now: Date, targetName?: string): Record<string, unknown> {
  return {
    update: {
      name: docName(ctx, "auditLogs/" + randomId()),
      fields: toFields({ action, actorSub, target, createdAt: now, ...(targetName ? { targetName } : {}) }),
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

// R42 (2026-12-10, D-083): checks that read other documents before writing (同一任務不跨年, a flexible task's number
// of slots, a slot's sign-ups inside a new window) are made safe against changes at the same moment:
// - every change to the shifts of a task (new shifts or slots, a new start time) also writes the task document
//   (shiftsChangedAt) and is only written if the task has not changed since it was read before the check
//   (TaskGuard); otherwise the whole change runs again with fresh reads, at most 3 times (then 409 TASK_CHANGED);
// - every change to the sign-ups of a shift writes the shift document (sign-up counts, or updatedAt for a new start
//   time), so a slot whose window changes compares the shift's update time with the one read before its sign-ups
//   were checked (then 409 SHIFT_CHANGED after 3 tries).
// R43 (D-084): marking attendance writes the shift too (updatedAt), so a shift moved to another year, which writes the
// new year on its present sign-ups (presentYear), is checked the same way.
type TaskGuard = { path: string; updateTime: string | undefined };
const STALE_HEADER = "X-VFS-Stale";
const STALE_ATTEMPTS = 3;
/** "Read again and retry": an answer that runAgainIfStale turns into another attempt. */
function stale(code: "TASK_CHANGED" | "SHIFT_CHANGED"): Response {
  const response = fail(code, 409);
  response.headers.set(STALE_HEADER, code);
  return response;
}
async function runAgainIfStale(run: () => Promise<Response>): Promise<Response> {
  let code = "";
  for (let attempt = 1; attempt <= STALE_ATTEMPTS; attempt++) {
    const response = await run();
    code = response.headers.get(STALE_HEADER) ?? "";
    if (!code) return response;
    if (attempt < STALE_ATTEMPTS) await sleep(20 + Math.random() * 60 * attempt);
  }
  return fail(code, 409);
}
function taskGuardOf(taskId: string, doc: { updateTime?: string }): TaskGuard {
  return { path: "tasks/" + taskId, updateTime: doc.updateTime };
}
/** Writes shiftsChangedAt on the task, only if the task is unchanged since the guard was read (outside a transaction). */
function guardedTaskWrite(ctx: FirestoreContext, guard: TaskGuard, now: Date): Record<string, unknown> {
  return {
    update: { name: docName(ctx, guard.path), fields: toFields({ shiftsChangedAt: now }) },
    updateMask: { fieldPaths: ["shiftsChangedAt"] },
    currentDocument: guard.updateTime ? { updateTime: guard.updateTime } : { exists: true },
  };
}
/** Commits shift writes together with the task guard; a changed task gives stale("TASK_CHANGED"). */
async function commitWithTaskGuard(ctx: FirestoreContext, writes: Array<Record<string, unknown>>, guard: TaskGuard, now: Date): Promise<Response | null> {
  try {
    await commit(ctx, [...writes, guardedTaskWrite(ctx, guard, now)]);
    return null;
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "NOT_FOUND")) return stale("TASK_CHANGED");
    throw error;
  }
}
const REG_TIME_KEYS = new Set(["registeredAt", "waitlistedAt", "cancelledAt", "updatedAt", "attendanceAt", "startAt", "changedAt", "changeSeenAt"]); // R57: changedAt, changeSeenAt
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
    Object.assign(out, { attendance: null, serviceHours: null, attendanceBy: null, attendanceAt: null, presentYear: null, presentKind: null });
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
  return { durationHours: Math.min(LEGACY_MAX_HOURS, Math.max(1, Math.round((end - start) / HOUR_MS))), durationMaxHours: null };
}

// ---------------------------------------------------------------- R20: flexible-time tasks (彈性時段)
// A flexible task has a total number of places for its whole period (people × days, D-052), a range of hours each
// volunteer serves (minHours～maxHours) and time slots ("earliest arrival ～ end") with an optional per-slot limit.
// Each slot is a shift (flexible: true, startAt = earliest arrival, endAt = end, capacity = slot limit or null,
// durationHours / durationMaxHours = the task's hour range). Volunteers choose their own start time inside the slot.
// The task total is checked inside the sign-up transaction by reading every shift of the task (their registeredCount),
// so there is no separate counter to keep in step; concurrent sign-ups on other slots of the same task conflict and
// are retried.
const MAX_TOTAL_CAPACITY = 5000;
const MAX_WINDOW_HOURS = 12;
const MAX_TASK_SLOTS = 300;
const isFlexibleTask = (task: Values) => task.kind === "flexible";
const isFlexibleShift = (shift: Values) => shift.flexible === true;
/** per-slot limit; null = no limit (only the task total applies) */
function slotLimit(shift: Values): number | null { return typeof shift.capacity === "number" ? shift.capacity : null; }
function slotFull(shift: Values): boolean { const limit = slotLimit(shift); return limit !== null && num(shift.registeredCount) >= limit; }
/** R31: people signed up beyond the places (fixed shift: capacity; flexible slot: its own limit, none = 0). Never stored:
 * computed each time, so raising the places or a cancellation makes it go away. */
export function overOf(shift: Values): number {
  const limit = isFlexibleShift(shift) ? slotLimit(shift) : num(shift.capacity);
  return limit === null ? 0 : Math.max(0, num(shift.registeredCount) - limit);
}
/** latest start a volunteer may choose: end of the slot minus the minimum hours */
function latestStartMs(shift: Values): number { return (timeMs(shift.endAt) ?? 0) - durations(shift).durationHours * HOUR_MS; }
function chosenStart(shift: Values, value: unknown): Date | Response {
  if (value === undefined || value === null) return new Date(timeMs(shift.startAt) ?? 0);
  const date = parseTime(value);
  if (!date || !onHalfHour(date)) return fail("INVALID_START_TIME", 400);
  const ms = date.getTime();
  if (ms < (timeMs(shift.startAt) ?? 0) || ms > latestStartMs(shift)) return fail("START_OUTSIDE_SLOT", 400);
  return date;
}
/** ids of every shift of a task (to read them inside a transaction) */
async function taskShiftPaths(ctx: FirestoreContext, taskId: string): Promise<string[]> {
  const shifts = await runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], select: ["status"], limit: MAX_TASK_SLOTS + 50 });
  return shifts.map((shift) => "shifts/" + shift.id);
}
/** active registrations (人次) on the non-cancelled shifts read in the transaction */
function taskActiveTotal(docs: Map<string, Doc>, paths: string[]): number {
  let total = 0;
  for (const path of new Set(paths)) {
    const doc = docs.get(path);
    if (!doc?.exists) continue;
    const values = fromFields(doc.fields);
    if (values.status !== "cancelled") total += num(values.registeredCount);
  }
  return total;
}

/**
 * R19: service hours filled in when marking present — the longest length of the shift (e.g. 3 for "1～3 小時").
 * R20: never more than 8; for a flexible slot also not more than the whole hours left between the volunteer's own
 * start time and the end of the slot (e.g. 11:00 start, 12:00 end -> 1).
 */
function defaultServiceHours(shift: Values, reg?: Values | null): number {
  const { durationHours, durationMaxHours } = durations(shift);
  let hours = durationMaxHours ?? durationHours;
  if (isFlexibleShift(shift) && reg) {
    const start = timeMs(reg.startAt) ?? timeMs(shift.startAt);
    const end = timeMs(shift.endAt);
    if (start !== null && end !== null) hours = Math.min(hours, Math.floor((end - start) / HOUR_MS));
  }
  return Math.max(1, Math.min(MAX_SERVICE_HOURS, hours));
}

type TaskTotals = { capacity: number; active: number };
function shiftView(id: string, shift: Values, task: Values, myStatus: string | null, nowMs: number,
  extra: { totals?: TaskTotals; myStartAt?: string | null; myChange?: string } = {}) {
  const startMs = timeMs(shift.startAt) ?? 0;
  const opensMs = timeMs(shift.signupOpensAt);
  const closesMs = timeMs(shift.signupClosesAt);
  const flexible = isFlexibleShift(shift);
  const limit = slotLimit(shift);
  const capacity = flexible ? limit : num(shift.capacity);
  const registeredCount = num(shift.registeredCount);
  // R20: a flexible slot has room when both the slot (if limited) and the task total have room
  const taskRemaining = flexible && extra.totals ? Math.max(0, extra.totals.capacity - extra.totals.active) : null;
  const slotRemaining = capacity === null ? null : Math.max(0, capacity - registeredCount);
  const remaining = flexible
    ? Math.min(slotRemaining ?? Number.MAX_SAFE_INTEGER, taskRemaining ?? Number.MAX_SAFE_INTEGER)
    : slotRemaining ?? 0;
  const ownStartMs = timeMs(extra.myStartAt ?? null) ?? startMs;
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
    remaining: remaining === Number.MAX_SAFE_INTEGER ? null : remaining,
    waitlistCount: num(shift.waitlistCount),
    kind: flexible ? "flexible" : "fixed",
    // R41 (D-082): the task's type (固定班次／彈性時段／增能課程／活動), for labels and attendance
    taskKind: kindOf(task.kind),
    taskCapacity: flexible && extra.totals ? extra.totals.capacity : null,
    taskRemaining,
    latestStartAt: flexible ? new Date(latestStartMs(shift)).toISOString() : null,
    myStartAt: extra.myStartAt ?? null,
    status: str(shift.status),
    signupOpensAt: shift.signupOpensAt ?? null,
    signupClosesAt: shift.signupClosesAt ?? null,
    signupState,
    myStatus,
    cancelDeadline: new Date(ownStartMs - CANCEL_HOURS * 3600_000).toISOString(),
    /** R57: "time", "place" or "time,place" until the volunteer has seen the change once */
    myChange: extra.myChange ?? "",
  };
}

/** R20: total places and active registrations (人次) of flexible tasks, from all their non-cancelled shifts */
async function flexibleTotals(ctx: FirestoreContext, taskIds: string[], tasks: Map<string, Doc>): Promise<Map<string, TaskTotals>> {
  if (taskIds.length === 0) return new Map();
  return totalsFrom(taskIds, tasks, await queryByTaskIds(ctx, "shifts", taskIds, ["taskId", "status", "registeredCount"]));
}
function totalsFrom(taskIds: string[], tasks: Map<string, Doc>, shifts: Array<{ fields: Record<string, FsValue> | undefined }>): Map<string, TaskTotals> {
  const out = new Map<string, TaskTotals>();
  for (const id of taskIds) out.set(id, { capacity: num(fromFields(tasks.get("tasks/" + id)?.fields).totalCapacity), active: 0 });
  for (const shift of shifts) {
    const values = fromFields(shift.fields);
    const item = out.get(str(values.taskId));
    if (item && values.status !== "cancelled") item.active += num(values.registeredCount);
  }
  return out;
}

/**
 * R36 (D-077): one volunteer's registrations on the given shifts only (volunteerSub == sub AND shiftId IN …, 30 shifts
 * per query). Before R36 every registration the volunteer ever made was read, a list that grows with every shift
 * served. If Firestore wants an index for this query (FAILED_PRECONDITION), the old way is used.
 */
async function myRegistrationsOn(ctx: FirestoreContext, sub: string, shiftIds: string[]) {
  const ids = [...new Set(shiftIds)];
  if (ids.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_LIMIT) chunks.push(ids.slice(i, i + IN_LIMIT));
  try {
    const results = await Promise.all(chunks.map((chunk) => runQuery(ctx, "registrations", {
      filters: [{ field: "volunteerSub", op: "EQUAL", value: sub }, { field: "shiftId", op: "IN", value: chunk }],
      limit: chunk.length, // one registration per shift and volunteer (registrations/{shiftId}__{sub})
    })));
    return results.flat();
  } catch (error) {
    if (!(error instanceof FirestoreError && error.grpcStatus === "FAILED_PRECONDITION")) throw error;
    const wanted = new Set(ids);
    const all = await runQuery(ctx, "registrations", { filters: [{ field: "volunteerSub", op: "EQUAL", value: sub }], limit: 2000 });
    return all.filter((reg) => wanted.has(str(fromFields(reg.fields).shiftId)));
  }
}

/** R28: the list behind 我的班表 and 任務清單 (also used by the LINE bot). Without `sub`, nobody's own sign-ups are read. */
export async function volunteerShiftItems(ctx: FirestoreContext, sub: string | null) {
  const now = new Date();
  const shifts = await runQuery(ctx, "shifts", { filters: [{ field: "endAt", op: "GREATER_THAN_OR_EQUAL", value: now }], orderBy: "endAt", limit: 300 });
  // R36: the volunteer's own sign-ups on these shifts only, read together with the tasks below
  const minePromise = sub ? myRegistrationsOn(ctx, sub, shifts.map((shift) => shift.id)) : Promise.resolve([]);
  const myStatus = new Map<string, string>();
  const myStart = new Map<string, string | null>();
  const myChange = new Map<string, string>();
  const fillMine = (mine: Awaited<typeof minePromise>) => {
    for (const reg of mine) {
      const values = fromFields(reg.fields);
      myStatus.set(str(values.shiftId), str(values.status));
      myStart.set(str(values.shiftId), typeof values.startAt === "string" ? values.startAt : null);
      myChange.set(str(values.shiftId), str(values.changeNote));
    }
  };
  const taskIds = [...new Set(shifts.map((shift) => str(fromFields(shift.fields).taskId)).filter((id) => ID_PATTERN.test(id)))];
  // R23: the task documents and the totals of flexible tasks are read at the same time (a flexible task's shifts are
  // marked flexible, so the task document is not needed to know which totals to read)
  const flexibleIds = [...new Set(shifts.map((shift) => fromFields(shift.fields)).filter(isFlexibleShift).map((values) => str(values.taskId)).filter((id) => ID_PATTERN.test(id)))];
  const [tasks, flexShifts, mine] = await Promise.all([
    taskIds.length ? batchGet(ctx, taskIds.map((id) => "tasks/" + id)) : Promise.resolve(new Map<string, Doc>()),
    flexibleIds.length ? queryByTaskIds(ctx, "shifts", flexibleIds, ["taskId", "status", "registeredCount"]) : Promise.resolve([]),
    minePromise,
  ]);
  fillMine(mine);
  // R20: totals of flexible tasks (all their shifts, also past ones)
  const totals = totalsFrom(flexibleIds.filter((id) => { const doc = tasks.get("tasks/" + id); return doc?.exists && isFlexibleTask(fromFields(doc.fields)); }), tasks, flexShifts);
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
    const mineNow = status === "cancelled" ? null : status;
    items.push(shiftView(shift.id, values, taskValues, mineNow, now.getTime(),
      { totals: totals.get(str(values.taskId)), myStartAt: mineNow ? myStart.get(shift.id) ?? null : null, myChange: mineNow ? myChange.get(shift.id) ?? "" : "" }));
  }
  items.sort((a, b) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0));
  return items;
}
export type VolunteerShiftItem = Awaited<ReturnType<typeof volunteerShiftItems>>[number];

async function listVolunteerShifts(ctx: FirestoreContext, who: Who): Promise<Response> {
  return json({ items: await volunteerShiftItems(ctx, who.userSub), cancelHours: CANCEL_HOURS });
}

/** R57 (D-098): the volunteer has seen the change notes of these shifts (once): they are removed from the sign-ups.
 * Only the caller's own sign-ups (registrations/{shiftId}__{sub}); at most CHANGE_SEEN_MAX per call. */
export const CHANGE_SEEN_MAX = 50;
export async function clearChangeNotes(ctx: FirestoreContext, sub: string, shiftIds: string[]): Promise<number> {
  const ids = [...new Set(shiftIds)].filter((id) => ID_PATTERN.test(id)).slice(0, CHANGE_SEEN_MAX);
  if (ids.length === 0) return 0;
  const now = new Date();
  const write = (id: string) => ({
    update: { name: docName(ctx, "registrations/" + regId(id, sub)), fields: toFields({ changeSeenAt: now }) },
    updateMask: { fieldPaths: ["changeNote", "changeSeenAt"] }, // changeNote is left out of the fields: removed
    currentDocument: { exists: true },
  });
  try {
    await commit(ctx, ids.map(write));
    return ids.length;
  } catch (error) {
    if (!(error instanceof FirestoreError)) throw error;
  }
  // one of them is gone (for example moved by the yearly archive): the others one by one (rare)
  let cleared = 0;
  for (const id of ids.slice(0, 10)) {
    try { await commit(ctx, [write(id)]); cleared++; } catch (error) { if (!(error instanceof FirestoreError)) throw error; }
  }
  return cleared;
}
/** R57: one person's 「已看過」 calls — a page sends one per load; this only stops a loop from writing all day */
export const CHANGE_SEEN_LIMIT: Limit = { limit: 30, windowMs: 10 * 60_000 };
async function seenChanges(ctx: FirestoreContext, who: Who, body: Record<string, unknown>): Promise<Response> {
  if (!take("changeseen:" + who.userSub, CHANGE_SEEN_LIMIT)) return fail("TOO_MANY_REQUESTS", 429);
  const ids = Array.isArray(body.shiftIds) ? body.shiftIds.filter((id): id is string => typeof id === "string") : null;
  if (!ids || ids.length === 0 || ids.length > CHANGE_SEEN_MAX) return fail("INVALID_INPUT", 400);
  return json({ cleared: await clearChangeNotes(ctx, who.userSub, ids) });
}

// ---------------------------------------------------------------- R26: data for the LINE bot

export type LineShift = {
  id: string; taskTitle: string; location: string; startAt: string; endAt: string; flexible: boolean;
  /** R41: the task's type (a course or event is labelled in the card) */
  taskKind: TaskKind;
  /** places left (fixed: shift capacity; flexible: slot limit and task total); null = no limit */
  remaining: number | null;
  registered: Array<{ name: string; startAt: string | null }>;
  waitlisted: string[];
};

/** Published, not cancelled shifts starting in [fromMs, toMs), with the names of who signed up (current roster names). */
export async function shiftsForLine(ctx: FirestoreContext, fromMs: number, toMs: number): Promise<LineShift[]> {
  const shifts = await runQuery(ctx, "shifts", { filters: [
    { field: "startAt", op: "GREATER_THAN_OR_EQUAL", value: new Date(fromMs) },
    { field: "startAt", op: "LESS_THAN", value: new Date(toMs) },
  ], orderBy: "startAt", limit: 300 });
  const live = shifts.map((shift) => ({ id: shift.id, values: fromFields(shift.fields) }))
    .filter(({ values }) => values.status !== "cancelled" && ID_PATTERN.test(str(values.taskId)));
  if (live.length === 0) return [];
  const taskIds = [...new Set(live.map(({ values }) => str(values.taskId)))];
  const flexibleIds = [...new Set(live.filter(({ values }) => isFlexibleShift(values)).map(({ values }) => str(values.taskId)))];
  const shiftIds = live.map(({ id }) => id);
  const chunks: string[][] = [];
  for (let i = 0; i < shiftIds.length; i += IN_LIMIT) chunks.push(shiftIds.slice(i, i + IN_LIMIT));
  const [tasks, flexShifts, regLists] = await Promise.all([
    batchGet(ctx, taskIds.map((id) => "tasks/" + id)),
    flexibleIds.length ? queryByTaskIds(ctx, "shifts", flexibleIds, ["taskId", "status", "registeredCount"]) : Promise.resolve([]),
    Promise.all(chunks.map((ids) => runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "IN", value: ids }], limit: 5000 }))),
  ]);
  const totals = totalsFrom(flexibleIds, tasks, flexShifts);
  const regs = regLists.flat().map((reg) => fromFields(reg.fields)).filter((reg) => reg.status === "active" || reg.status === "waitlisted");
  const subs = [...new Set(regs.map((reg) => str(reg.volunteerSub)).filter(Boolean))];
  const people = subs.length ? await batchGet(ctx, subs.map((sub) => "volunteers/" + sub)) : new Map<string, Doc>();
  const nameOf = (reg: Values) => str(fromFields(people.get("volunteers/" + str(reg.volunteerSub))?.fields).realName) || str(reg.realName) || "（未填姓名）";
  const out: LineShift[] = [];
  for (const { id, values } of live) {
    const task = tasks.get("tasks/" + str(values.taskId));
    const taskValues = task?.exists ? fromFields(task.fields) : null;
    if (!taskValues || taskValues.status !== "published") continue;
    const view = shiftView(id, values, taskValues, null, Date.now(), { totals: totals.get(str(values.taskId)) });
    const mine = regs.filter((reg) => reg.shiftId === id);
    const byTime = (a: Values, b: Values) => (timeMs(a.registeredAt) ?? 0) - (timeMs(b.registeredAt) ?? 0);
    out.push({
      id, taskTitle: str(taskValues.title), location: view.location, startAt: str(values.startAt), endAt: str(values.endAt),
      flexible: view.kind === "flexible", taskKind: view.taskKind, remaining: view.remaining,
      registered: mine.filter((reg) => reg.status === "active").sort(byTime).map((reg) => ({ name: nameOf(reg), startAt: typeof reg.startAt === "string" ? reg.startAt : null })),
      waitlisted: mine.filter((reg) => reg.status === "waitlisted").sort((a, b) => (timeMs(a.waitlistedAt) ?? 0) - (timeMs(b.waitlistedAt) ?? 0)).map(nameOf),
    });
  }
  return out;
}

export type LineMyShift = { taskTitle: string; location: string; startAt: string; endAt: string; myStartAt: string | null; status: "active" | "waitlisted"; flexible: boolean; taskKind?: TaskKind;
  /** R57: the shift's id and its change note ("" when nothing changed since the volunteer last looked) */
  shiftId?: string; change?: string };

/** One volunteer's registrations (active or waitlisted) on shifts that have not ended, soonest first. */
export async function myShiftsForLine(ctx: FirestoreContext, sub: string): Promise<LineMyShift[]> {
  // R36 (D-077): shifts that have not ended first, then the volunteer's sign-ups on those only (before: every sign-up
  // ever made, and each of their shifts — a cost that kept growing with the shifts served)
  const nowMs = Date.now();
  const shiftList = (await runQuery(ctx, "shifts", {
    filters: [{ field: "endAt", op: "GREATER_THAN_OR_EQUAL", value: new Date(nowMs) }], orderBy: "endAt", limit: 300,
    select: ["taskId", "status", "startAt", "endAt", "location", "flexible"],
  })).filter((shift) => { const values = fromFields(shift.fields); return values.status !== "cancelled" && (timeMs(values.endAt) ?? 0) > nowMs; });
  if (shiftList.length === 0) return [];
  const shiftOf = new Map(shiftList.map((shift) => [shift.id, fromFields(shift.fields)]));
  const regs = (await myRegistrationsOn(ctx, sub, [...shiftOf.keys()]))
    .map((reg) => fromFields(reg.fields))
    .filter((reg) => (reg.status === "active" || reg.status === "waitlisted") && shiftOf.has(str(reg.shiftId)));
  const rows = regs.map((reg) => ({ reg, shift: shiftOf.get(str(reg.shiftId))! }))
    .filter(({ shift }) => ID_PATTERN.test(str(shift.taskId)));
  if (rows.length === 0) return [];
  const tasks = await batchGet(ctx, [...new Set(rows.map(({ shift }) => "tasks/" + str(shift.taskId)))]);
  return rows.map(({ reg, shift }) => {
    const task = fromFields(tasks.get("tasks/" + str(shift.taskId))?.fields);
    return {
      taskTitle: str(task.title), location: str(shift.location) || str(task.location), startAt: str(shift.startAt), endAt: str(shift.endAt),
      myStartAt: typeof reg.startAt === "string" ? reg.startAt : null, status: reg.status as "active" | "waitlisted", flexible: isFlexibleShift(shift),
      taskKind: kindOf(task.kind), shiftId: str(reg.shiftId), change: str(reg.changeNote),
    };
  }).sort((a, b) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0));
}

/** R28 (LINE /待辦): the same counts the 任務管理 page shows — active sign-ups without attendance on started shifts of
 * tasks that are not archived (待確認出席), and shifts that have not ended with people waiting (候補), how many of those
 * have a free place to promote someone into. */
export async function adminTodoForLine(ctx: FirestoreContext): Promise<{ pendingAttendance: number; waitlistShifts: number; waitlistWithRoom: number }> {
  const tasks = await runQuery(ctx, "tasks", openTasksQuery(["status", "kind", "totalCapacity"]));
  const openIds = tasks.filter((task) => ID_PATTERN.test(task.id) && fromFields(task.fields).status !== "closed").map((task) => task.id);
  if (openIds.length === 0) return { pendingAttendance: 0, waitlistShifts: 0, waitlistWithRoom: 0 };
  const [shiftDocs, regDocs] = await Promise.all([
    queryByTaskIds(ctx, "shifts", openIds, []),
    queryByTaskIds(ctx, "registrations", openIds, ["taskId", "shiftId", "status", "attendance"]),
  ]);
  const nowMs = Date.now();
  const facts = taskFacts(shiftDocs, nowMs);
  let pendingAttendance = 0;
  for (const count of countPending(facts, regDocs).values()) pendingAttendance += count;
  const taskDocs = new Map<string, Doc>(tasks.map((task) => ["tasks/" + task.id, { exists: true, fields: task.fields }]));
  const flexibleIds = openIds.filter((id) => isFlexibleTask(fromFields(taskDocs.get("tasks/" + id)?.fields)));
  const totals = totalsFrom(flexibleIds, taskDocs, shiftDocs);
  let waitlistShifts = 0, waitlistWithRoom = 0;
  for (const shift of shiftDocs) {
    const values = fromFields(shift.fields);
    if (values.status === "cancelled" || num(values.waitlistCount) <= 0 || (timeMs(values.endAt) ?? 0) < nowMs) continue;
    waitlistShifts += 1;
    const view = shiftView(shift.id, values, fromFields(taskDocs.get("tasks/" + str(values.taskId))?.fields), null, nowMs, { totals: totals.get(str(values.taskId)) });
    if (view.remaining === null || view.remaining > 0) waitlistWithRoom += 1;
  }
  return { pendingAttendance, waitlistShifts, waitlistWithRoom };
}

// ---------------------------------------------------------------- volunteer actions

/**
 * R23: after signing up, cancelling or changing the start time, the answer also carries the shift as the volunteer now
 * sees it (same shape as one item of GET /api/shifts), so the page updates that one row instead of reloading the list.
 * Read after the commit; if the read fails the answer is sent without it (the page then reloads the list).
 */
async function withShiftView(ctx: FirestoreContext, sub: string, shiftId: string, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const body = await response.clone().json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return response;
  try {
    const paths = ["shifts/" + shiftId, "registrations/" + regId(shiftId, sub)];
    const first = await batchGet(ctx, paths);
    const shiftDoc = first.get(paths[0]);
    if (!shiftDoc?.exists) return response;
    const shift = fromFields(shiftDoc.fields);
    const taskId = str(shift.taskId);
    const flexible = isFlexibleShift(shift);
    const [tasks, slots] = await Promise.all([
      batchGet(ctx, ["tasks/" + taskId]),
      flexible ? queryByTaskIds(ctx, "shifts", [taskId], ["taskId", "status", "registeredCount"]) : Promise.resolve([]),
    ]);
    const taskDoc = tasks.get("tasks/" + taskId);
    if (!taskDoc?.exists) return response;
    const reg = fromFields(first.get(paths[1])?.fields);
    const mine = reg.status === "active" || reg.status === "waitlisted" ? str(reg.status) : null;
    const totals = flexible ? totalsFrom([taskId], tasks, slots).get(taskId) : undefined;
    const view = shiftView(shiftId, shift, fromFields(taskDoc.fields), mine, Date.now(),
      { totals, myStartAt: mine && typeof reg.startAt === "string" ? reg.startAt : null });
    return json({ ...body, shift: view }, response.status);
  } catch {
    return response;
  }
}

async function register(ctx: FirestoreContext, who: Who, shiftId: string, body: Record<string, unknown>): Promise<Response> {
  const allowWaitlist = body.allowWaitlist === true;
  const shiftPath = "shifts/" + shiftId;
  const shiftSnap = await getDocument(ctx, shiftPath);
  if (!shiftSnap.exists) return fail("NOT_FOUND", 404);
  const before = fromFields(shiftSnap.fields);
  const taskId = str(before.taskId);
  if (!ID_PATTERN.test(taskId)) return fail("NOT_FOUND", 404);
  const rid = regId(shiftId, who.userSub);
  // R20: a flexible slot also reads every shift of the task, to check the task total in the same transaction
  const slots = isFlexibleShift(before) ? await taskShiftPaths(ctx, taskId) : [];
  const paths = [shiftPath, "tasks/" + taskId, "registrations/" + rid, "volunteers/" + who.userSub, ...slots.filter((path) => path !== shiftPath)];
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
    const flexible = isFlexibleShift(shift);
    let startAt: Date | null = null;
    if (flexible) {
      const chosen = chosenStart(shift, body.startAt);
      if (chosen instanceof Response) return chosen;
      startAt = chosen;
    }
    const registered = num(shift.registeredCount);
    const waitlisted = num(shift.waitlistCount);
    const taskFull = flexible && taskActiveTotal(docs, [paths[0], ...slots]) >= num(task.totalCapacity);
    const hasSeat = flexible ? !slotFull(shift) && !taskFull : registered < num(shift.capacity);
    if (!hasSeat && !allowWaitlist) return fail("SHIFT_FULL", 409, { canWaitlist: true, taskFull });
    const status = hasSeat ? "active" : "waitlisted";
    return {
      writes: [
        writeRegistration(ctx, rid, {
          shiftId, taskId, volunteerSub: who.userSub, realName: str(volunteer.realName), status, source: "volunteer",
          registeredAt: hasSeat ? now : null, waitlistedAt: hasSeat ? null : now, cancelledAt: null, managedBy: null, updatedAt: now,
          ...(flexible ? { startAt } : {}),
        }),
        setShiftCounts(ctx, shiftId, hasSeat ? registered + 1 : registered, hasSeat ? waitlisted : waitlisted + 1, now),
      ],
      response: json({ status, startAt }, 201),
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
    const ownStartMs = timeMs(reg.startAt) ?? startMs; // R20: flexible slots use the volunteer's own start time
    const nowMs = now.getTime();
    if (nowMs >= startMs) return fail("SHIFT_STARTED", 409);
    if (reg.status === "active" && nowMs > ownStartMs - CANCEL_HOURS * 3600_000) {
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

/** R20: kind and, for flexible tasks, total places and the hour range (whole hours 1～8). R41 (D-082): two more kinds,
 * 增能課程 (training) and 活動 (event), set like 固定班次 (fixed start and end); the kind never changes afterwards. */
type FlexTaskInput = { kind?: TaskKind; totalCapacity?: number; minHours?: number; maxHours?: number };
function flexTaskInput(body: Record<string, unknown>, current: Values | null): FlexTaskInput | Response {
  const out: FlexTaskInput = {};
  const kind = current ? kindOf(current.kind) : body.kind === undefined ? "fixed" : body.kind;
  if (kind !== "fixed" && kind !== "flexible" && kind !== "training" && kind !== "event") return fail("INVALID_KIND", 400);
  if (current && body.kind !== undefined && body.kind !== kind) return fail("KIND_LOCKED", 409);
  if (!current) out.kind = kind;
  if (kind !== "flexible") return out;
  if (!current || body.totalCapacity !== undefined) {
    const total = body.totalCapacity;
    if (typeof total !== "number" || !Number.isInteger(total) || total < 1 || total > MAX_TOTAL_CAPACITY) return fail("INVALID_TOTAL_CAPACITY", 400);
    out.totalCapacity = total;
  }
  if (!current || body.minHours !== undefined || body.maxHours !== undefined) {
    const min = wholeHours(body.minHours ?? (current ? current.minHours : undefined));
    const max = wholeHours(body.maxHours ?? (current ? current.maxHours : undefined));
    if (min === null || max === null || max < min) return fail("INVALID_HOURS", 400);
    out.minHours = min;
    out.maxHours = max;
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
/** R23: shifts sent with each task in the task list, so expanding a task shows them at once */
const PREVIEW_SHIFTS = 6;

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
  started: Set<string>; active: number;
};

function taskFacts(shifts: Array<{ id: string; fields: Record<string, FsValue> | undefined }>, nowMs: number): Map<string, TaskFacts> {
  const facts = new Map<string, TaskFacts>();
  for (const shift of shifts) {
    const values = fromFields(shift.fields);
    if (values.status === "cancelled") continue;
    const taskId = str(values.taskId);
    const item = facts.get(taskId) ?? { firstStartMs: null, lastEndMs: null, shiftCount: 0, upcoming: 0, nextMs: null, registered: 0, capacity: 0, waitlist: 0, started: new Set<string>(), active: 0 };
    const startMs = timeMs(values.startAt);
    const endMs = timeMs(values.endAt) ?? startMs;
    item.shiftCount += 1;
    item.active += num(values.registeredCount);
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
  if (taskIds.length === 0) return new Map();
  return countPending(facts, await queryByTaskIds(ctx, "registrations", taskIds, ["taskId", "shiftId", "status", "attendance"]));
}
function countPending(facts: Map<string, TaskFacts>, regs: Array<{ fields: Record<string, FsValue> | undefined }>): Map<string, number> {
  const pending = new Map<string, number>();
  for (const reg of regs) {
    const values = fromFields(reg.fields);
    const taskId = str(values.taskId);
    if (values.status !== "active" || values.attendance === "present" || values.attendance === "absent") continue;
    if (!facts.get(taskId)?.started.has(str(values.shiftId))) continue;
    pending.set(taskId, (pending.get(taskId) ?? 0) + 1);
  }
  return pending;
}

/**
 * 任務管理's list. R36 (D-077): tasks that are not archived by default; the archived ones (已關閉封存) only with
 * ?archived=1, which the page asks for when the 已關閉封存 or 全部 filter is chosen (each one is a read, and the number
 * only grows).
 */
async function listTasks(ctx: FirestoreContext, archived = false): Promise<Response> {
  const tasks = await runQuery(ctx, "tasks", archived
    ? { filters: [{ field: "status", op: "EQUAL", value: "closed" }], limit: CLOSED_TASKS_MAX }
    : openTasksQuery());
  const now = new Date();
  const nowMs = now.getTime();
  const taskValues = new Map(tasks.map((task) => [task.id, fromFields(task.fields)]));
  const hasStoredPeriod = (values: Values) => values.periodStoredAt !== undefined && values.periodStoredAt !== null;
  const compute = tasks.filter((task) => ID_PATTERN.test(task.id) &&
    (taskValues.get(task.id)!.status !== "closed" || !hasStoredPeriod(taskValues.get(task.id)!))).map((task) => task.id);
  // R23: the shifts and the registrations of the open tasks are read at the same time (before, the registrations
  // waited for the shifts); full shift fields, so the first shifts of each task can be sent along (PREVIEW_SHIFTS)
  const openIds = compute.filter((id) => taskValues.get(id)!.status !== "closed");
  const [shiftDocs, regDocs] = await Promise.all([
    compute.length ? queryByTaskIds(ctx, "shifts", compute, []) : Promise.resolve([]),
    openIds.length ? queryByTaskIds(ctx, "registrations", openIds, ["taskId", "shiftId", "status", "attendance"]) : Promise.resolve([]),
  ]);
  const facts = taskFacts(shiftDocs, nowMs);
  const openFacts = new Map([...facts].filter(([id]) => taskValues.get(id)?.status !== "closed"));
  const pending = countPending(openFacts, regDocs);
  // R30: unconfirmed attendance per shift, from the same registrations
  const pendingByShift = pendingPerShift(openFacts, regDocs);
  const shiftsOf = new Map<string, Array<{ id: string; values: Values }>>();
  for (const shift of shiftDocs) {
    const values = fromFields(shift.fields);
    const list = shiftsOf.get(str(values.taskId)) ?? [];
    list.push({ id: shift.id, values });
    shiftsOf.set(str(values.taskId), list);
  }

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
      // R20
      kind: kindOf(v.kind),
      totalCapacity: isFlexibleTask(v) ? num(v.totalCapacity) : null,
      minHours: isFlexibleTask(v) ? num(v.minHours) : null,
      maxHours: isFlexibleTask(v) ? num(v.maxHours) : null,
      activeTotal: archived ? null : f?.active ?? 0,
      // R31: 合計超 N (flexible) and how many shifts are over their places (computed, never stored)
      totalOver: !archived && isFlexibleTask(v) ? Math.max(0, (f?.active ?? 0) - num(v.totalCapacity)) : 0,
      overShifts: archived ? 0 : (shiftsOf.get(task.id) ?? []).filter(({ values }) => values.status !== "cancelled" && overOf(values) > 0).length,
      // R23: the shifts shown first when the task is expanded (not cancelled, ended at most 7 days ago, by start time);
      // complete = these are all of the task's shifts, so the page does not need to load the list
      shiftPreview: archived ? null : previewOf(shiftsOf.get(task.id) ?? [], v, f, nowMs, pendingByShift),
    };
  });
  items.sort((a, b) => (timeMs(b.createdAt) ?? 0) - (timeMs(a.createdAt) ?? 0));
  if (archived) return json({ items, archived: true });
  // R30: the 待處理 block at the top of 任務管理 and the number on the menu, from the same data (no extra reads)
  const attention = attentionOf(shiftDocs, taskValues, facts, pendingByShift, nowMs);
  return json({ items, attention });
}

// R30 (2026-12-08, D-071): 待處理 — shifts (not tasks) that need an admin, in three groups:
//   pending  已開始、仍有人未標出席或缺席（no time limit; oldest first; at most ATTENTION_PENDING_MAX listed, all counted）
//   today    today's shifts (Taiwan date) of published tasks, or of any open task when someone is signed up
//   short    published, sign-up open now, starting within the next 7 days and not full (flexible slots: the smaller of
//            the slot's and the task total's places left); shifts whose sign-up has closed, is stopped or has not opened
//            yet are left out, because volunteers cannot sign up for them now
// Archived tasks (關閉封存) are left out, as in 待確認出席 on the task cards.
export const ATTENTION_PENDING_MAX = 50;
export const ATTENTION_LIST_MAX = 30;
export const SHORT_DAYS = 7;
/** 00:00 Taiwan time of the day containing ms */
export function taipeiDayStart(ms: number): number {
  return Math.floor((ms + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS - TAIPEI_OFFSET_MS;
}

function pendingPerShift(facts: Map<string, TaskFacts>, regs: Array<{ fields: Record<string, FsValue> | undefined }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const reg of regs) {
    const values = fromFields(reg.fields);
    if (values.status !== "active" || values.attendance === "present" || values.attendance === "absent") continue;
    const shiftId = str(values.shiftId);
    if (!facts.get(str(values.taskId))?.started.has(shiftId)) continue;
    out.set(shiftId, (out.get(shiftId) ?? 0) + 1);
  }
  return out;
}

function attentionOf(shiftDocs: Array<{ id: string; fields: Record<string, FsValue> | undefined }>, taskValues: Map<string, Values>,
  facts: Map<string, TaskFacts>, pendingByShift: Map<string, number>, nowMs: number) {
  const today = taipeiDayStart(nowMs);
  const shortUntil = nowMs + SHORT_DAYS * DAY_MS;
  type Row = ReturnType<typeof shiftView> & { taskStatus: string; minHours: number | null; maxHours: number | null; pendingAttendance: number; daysAgo: number; overCount: number };
  const pending: Row[] = [], todays: Row[] = [], short: Row[] = [];
  let pendingPeople = 0;
  for (const doc of shiftDocs) {
    const shift = fromFields(doc.fields);
    const task = taskValues.get(str(shift.taskId));
    if (!task || task.status === "closed" || shift.status === "cancelled") continue;
    const startMs = timeMs(shift.startAt);
    if (startMs === null) continue;
    const flexible = isFlexibleTask(task);
    const totals: TaskTotals | undefined = flexible ? { capacity: num(task.totalCapacity), active: facts.get(str(shift.taskId))?.active ?? 0 } : undefined;
    const waiting = pendingByShift.get(doc.id) ?? 0;
    const row = (): Row => ({
      ...shiftView(doc.id, shift, task, null, nowMs, { totals }),
      taskStatus: str(task.status),
      minHours: flexible ? num(task.minHours) : null, maxHours: flexible ? num(task.maxHours) : null,
      pendingAttendance: waiting,
      daysAgo: Math.max(0, Math.round((today - taipeiDayStart(startMs)) / DAY_MS)),
      overCount: overOf(shift),
    });
    if (waiting > 0) { pending.push(row()); pendingPeople += waiting; }
    if (startMs >= today && startMs < today + DAY_MS && (task.status === "published" || num(shift.registeredCount) + num(shift.waitlistCount) > 0)) todays.push(row());
    if (task.status === "published" && startMs > nowMs && startMs <= shortUntil) {
      const view = row();
      if (view.signupState === "open" && view.remaining !== null && view.remaining > 0) short.push(view);
    }
  }
  const byStart = (a: Row, b: Row) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0);
  pending.sort(byStart); todays.sort(byStart); short.sort(byStart);
  return {
    pending: pending.slice(0, ATTENTION_PENDING_MAX), pendingShifts: pending.length, pendingPeople,
    today: todays.slice(0, ATTENTION_LIST_MAX), todayCount: todays.length,
    short: short.slice(0, ATTENTION_LIST_MAX), shortCount: short.length,
    shortMissing: short.reduce((sum, row) => sum + (row.remaining ?? 0), 0),
  };
}

function previewOf(shifts: Array<{ id: string; values: Values }>, task: Values, facts: TaskFacts | undefined, nowMs: number, pendingByShift?: Map<string, number>) {
  const recent = shifts
    .filter(({ values }) => values.status !== "cancelled" && (timeMs(values.endAt) ?? timeMs(values.startAt) ?? 0) >= nowMs - 7 * 86400_000)
    .sort((a, b) => (timeMs(a.values.startAt) ?? 0) - (timeMs(b.values.startAt) ?? 0));
  const totals: TaskTotals | undefined = isFlexibleTask(task) ? { capacity: num(task.totalCapacity), active: facts?.active ?? 0 } : undefined;
  const items = recent.slice(0, PREVIEW_SHIFTS).map(({ id, values }) => ({ ...shiftView(id, values, task, null, nowMs, { totals }), pendingAttendance: pendingByShift?.get(id) ?? 0, overCount: overOf(values) }));
  return { items, complete: items.length === shifts.length };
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
  const flex = flexTaskInput(body, null);
  if (flex instanceof Response) return flex;
  const id = randomId();
  const now = new Date();
  await commit(ctx, [
    {
      update: {
        name: docName(ctx, "tasks/" + id),
        fields: toFields({ ...input, ...flex, createdBy: who.userSub, createdAt: now, updatedAt: now, publishedAt: input.status === "published" ? now : null }),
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
  const current = await getDocument(ctx, "tasks/" + taskId);
  if (!current.exists) return fail("NOT_FOUND", 404);
  const currentValues = fromFields(current.fields);
  const flex = flexTaskInput(body, currentValues);
  if (flex instanceof Response) return flex;
  if (Object.keys(input).length === 0 && Object.keys(flex).length === 0) return fail("NOTHING_TO_UPDATE", 400);
  const now = new Date();
  const values: Record<string, string | number | Date> = { ...input, ...flex, updatedAt: now };
  if (input.status === "published" && !currentValues.publishedAt) values.publishedAt = now;
  const writes: Array<Record<string, unknown>> = [];
  // R20: a flexible task's total may not drop below the people already signed up; a new hour range is copied to every
  // slot, and every slot must stay long enough and every chosen start time must stay valid
  if (flex.totalCapacity !== undefined || flex.minHours !== undefined) {
    const [shifts, regs] = await Promise.all([
      runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], limit: MAX_TASK_SLOTS + 50 }),
      flex.minHours !== undefined ? runQuery(ctx, "registrations", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], select: ["shiftId", "status", "startAt"], limit: 5000 }) : Promise.resolve([]),
    ]);
    if (flex.totalCapacity !== undefined) {
      const active = shifts.reduce((sum, shift) => { const v = fromFields(shift.fields); return v.status === "cancelled" ? sum : sum + num(v.registeredCount); }, 0);
      // R31: after an over-capacity sign-up the total may stay as it is or be raised; only lowering it below the people signed up is refused
      if (flex.totalCapacity < active && flex.totalCapacity < num(currentValues.totalCapacity)) return fail("TOTAL_BELOW_REGISTERED", 409, { registered: active });
    }
    if (flex.minHours !== undefined) {
      const ends = new Map<string, number>();
      for (const shift of shifts) {
        const v = fromFields(shift.fields);
        const startMs = timeMs(v.startAt) ?? 0;
        const endMs = timeMs(v.endAt) ?? 0;
        ends.set(shift.id, endMs);
        if (v.status !== "cancelled" && endMs - startMs < flex.minHours * HOUR_MS) return fail("SLOT_TOO_SHORT", 409);
      }
      for (const reg of regs) {
        const v = fromFields(reg.fields);
        if (v.status !== "active" && v.status !== "waitlisted") continue;
        const startMs = timeMs(v.startAt);
        const endMs = ends.get(str(v.shiftId));
        if (startMs !== null && endMs !== undefined && startMs > endMs - flex.minHours * HOUR_MS) return fail("REGISTRATIONS_OUT_OF_RANGE", 409);
      }
      const hours = { durationHours: flex.minHours, durationMaxHours: flex.maxHours! > flex.minHours ? flex.maxHours! : null, updatedAt: now };
      for (const shift of shifts) {
        writes.push({ update: { name: docName(ctx, "shifts/" + shift.id), fields: toFields(hours) }, updateMask: { fieldPaths: Object.keys(hours) }, currentDocument: { exists: true } });
      }
    }
  }
  writes.unshift({
    update: { name: docName(ctx, "tasks/" + taskId), fields: toFields(values) },
    updateMask: { fieldPaths: Object.keys(values) },
    currentDocument: { exists: true },
  });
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

/**
 * R20: a slot of a flexible task — earliest arrival (startAt) ～ end (endAt), both on the half hour, at least the
 * task's minimum hours and at most 12 hours long; capacity is the optional per-slot limit (null = none).
 */
type FlexSlotInput = {
  startAt?: Date; endAt?: Date; capacity?: number | null; status?: string; location?: string; note?: string;
  signupOpensAt?: Date | null; signupClosesAt?: Date | null;
};
function flexSlotInput(body: Record<string, unknown>, partial: boolean): FlexSlotInput | Response {
  const out: FlexSlotInput = {};
  for (const key of ["startAt", "endAt"] as const) {
    if (partial && body[key] === undefined) continue;
    const value = parseTime(body[key]);
    if (!value || !onHalfHour(value)) return fail(key === "startAt" ? "INVALID_STARTAT" : "INVALID_ENDAT", 400);
    out[key] = value;
  }
  if (!partial || body.capacity !== undefined) {
    const capacity = body.capacity ?? null;
    if (capacity !== null && (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY)) return fail("INVALID_CAPACITY", 400);
    out.capacity = capacity as number | null;
  }
  const common = shiftInput({ ...body, startAt: undefined, durationHours: undefined, durationMaxHours: undefined, capacity: undefined }, true);
  if (common instanceof Response) return common;
  for (const key of ["status", "location", "note", "signupOpensAt", "signupClosesAt"] as const) {
    if (common[key] !== undefined) (out as Record<string, unknown>)[key] = common[key];
    else if (!partial && (key === "location" || key === "note")) (out as Record<string, unknown>)[key] = "";
    else if (!partial && (key === "signupOpensAt" || key === "signupClosesAt")) (out as Record<string, unknown>)[key] = null;
  }
  return out;
}
function checkSlot(startAt: Date, endAt: Date, minHours: number, signupOpensAt: Date | null, signupClosesAt: Date | null): Response | null {
  const length = endAt.getTime() - startAt.getTime();
  if (length < minHours * HOUR_MS || length > MAX_WINDOW_HOURS * HOUR_MS) return fail("INVALID_SLOT", 400, { minHours, maxHours: MAX_WINDOW_HOURS });
  return checkTimes({ startAt, durationHours: minHours, durationMaxHours: null, signupOpensAt, signupClosesAt });
}
function flexSlotFields(task: Values, slot: { startAt: Date; endAt: Date; capacity: number | null }) {
  const min = num(task.minHours) || 1;
  const max = num(task.maxHours) || min;
  return {
    flexible: true, startAt: slot.startAt, endAt: slot.endAt, durationHours: min, durationMaxHours: max > min ? max : null, capacity: slot.capacity,
  };
}
async function slotRoom(ctx: FirestoreContext, taskId: string, adding: number): Promise<Response | null> {
  const existing = (await taskShiftPaths(ctx, taskId)).length;
  return existing + adding > MAX_TASK_SLOTS ? fail("TOO_MANY_SHIFTS", 400, { max: MAX_TASK_SLOTS }) : null;
}

async function createShift(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  return runAgainIfStale(() => createShiftOnce(ctx, who, taskId, body));
}
async function createShiftOnce(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  // R20: slots of a flexible task
  const taskDoc = await getDocument(ctx, "tasks/" + taskId);
  if (!taskDoc.exists) return fail("NOT_FOUND", 404);
  const guard = taskGuardOf(taskId, taskDoc); // R42: read before the year and slot checks below
  const taskValues = fromFields(taskDoc.fields);
  if (isFlexibleTask(taskValues)) {
    const slot = flexSlotInput(body, false);
    if (slot instanceof Response) return slot;
    const slotError = checkSlot(slot.startAt!, slot.endAt!, num(taskValues.minHours) || 1, slot.signupOpensAt ?? null, slot.signupClosesAt ?? null);
    if (slotError) return slotError;
    const yearError = await yearCheck(ctx, taskId, [slot.startAt!.getTime()]);
    if (yearError) return yearError;
    const full = await slotRoom(ctx, taskId, 1);
    if (full) return full;
    const id = randomId();
    const now = new Date();
    const changed = await commitWithTaskGuard(ctx, [
      {
        update: {
          name: docName(ctx, "shifts/" + id),
          fields: toFields({
            taskId, ...flexSlotFields(taskValues, { startAt: slot.startAt!, endAt: slot.endAt!, capacity: slot.capacity ?? null }),
            registeredCount: 0, waitlistCount: 0, status: slot.status ?? "open", location: slot.location ?? "", note: slot.note ?? "",
            signupOpensAt: slot.signupOpensAt ?? null, signupClosesAt: slot.signupClosesAt ?? null, createdBy: who.userSub, createdAt: now, updatedAt: now,
          }),
        },
        currentDocument: { exists: false },
      },
      audit(ctx, who.userSub, "shift_create", "shifts/" + id, now),
    ], guard, now);
    return changed ?? json({ id }, 201);
  }
  const input = shiftInput(body, false);
  if (input instanceof Response) return input;
  const times: ShiftTimes = {
    startAt: input.startAt!, durationHours: input.durationHours!, durationMaxHours: input.durationMaxHours ?? null,
    signupOpensAt: input.signupOpensAt ?? null, signupClosesAt: input.signupClosesAt ?? null,
  };
  const timeError = checkTimes(times);
  if (timeError) return timeError;
  const yearError = await yearCheck(ctx, taskId, [times.startAt.getTime()]);
  if (yearError) return yearError;
  const id = randomId();
  const now = new Date();
  const changed = await commitWithTaskGuard(ctx, [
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
  ], guard, now);
  return changed ?? json({ id }, 201);
}

/** R20: edit a slot of a flexible task (window, limit, places, notes, sign-up times, status). */
async function updateSlot(
  ctx: FirestoreContext, who: Who, shiftId: string, body: Record<string, unknown>,
  before: { exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string }, guard: TaskGuard | null,
  yearMove: YearMove | null = null,
): Promise<Response> {
  const input = flexSlotInput(body, true);
  if (input instanceof Response) return input;
  if (Object.keys(input).length === 0) return fail("NOTHING_TO_UPDATE", 400);
  const windowChange = input.startAt !== undefined || input.endAt !== undefined;
  // R57: the window or place changed -> mark the sign-ups
  const old = fromFields(before.fields);
  const change: ShiftChange = { time: !sameMs(old.startAt, input.startAt) || !sameMs(old.endAt, input.endAt), place: input.location !== undefined && input.location !== str(old.location) };
  // chosen start times must stay inside the new window. The sign-ups are read before the transaction; R42: `before`
  // (the slot) was read first, and every sign-up change writes the slot, so a changed update time below means a
  // sign-up changed in between and everything is read again (runAgainIfStale in updateShift). R57: the same read
  // gives the sign-ups to mark (one query, not two)
  const regs = windowChange
    ? await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "EQUAL", value: shiftId }], select: ["status", "startAt", "changeNote"], limit: 1000 })
    : [];
  const targets = await changeTargets(ctx, shiftId, old, change, windowChange ? regs : undefined);
  const path = "shifts/" + shiftId;
  // R25: reopening a cancelled slot that still has sign-ups counts them against the task's total again, so the
  // task and all its slots are read in the transaction to check the total
  let extra: string[] = [];
  if (input.status !== undefined && input.status !== "cancelled") {
    const beforeValues = fromFields(before.fields);
    if (before.exists && beforeValues.status === "cancelled" && num(beforeValues.registeredCount) > 0 && str(beforeValues.taskId)) {
      extra = ["tasks/" + str(beforeValues.taskId), ...(await taskShiftPaths(ctx, str(beforeValues.taskId))).filter((p) => p !== path)];
    }
  }
  const paths = [...new Set([path, ...extra, ...(guard ? [guard.path] : [])])];
  return inTransaction(ctx, paths, (docs, now) => {
    const doc = docs.get(path);
    if (!doc?.exists) return fail("NOT_FOUND", 404);
    if ((windowChange || targets.length) && doc.updateTime !== before.updateTime) return stale("SHIFT_CHANGED");
    if (guard && docs.get(guard.path)?.updateTime !== guard.updateTime) return stale("TASK_CHANGED");
    const current = fromFields(doc.fields);
    if (!isFlexibleShift(current)) return fail("NOT_FLEXIBLE", 409);
    if (current.status === "cancelled" && input.status !== undefined && input.status !== "cancelled" && num(current.registeredCount) > 0) {
      const taskPath = "tasks/" + str(current.taskId);
      // the slot was cancelled after the paths were chosen: ask to try again
      if (extra[0] !== taskPath) return fail("SHIFT_CHANGED", 409);
      const capacity = num(fromFields(docs.get(taskPath)?.fields).totalCapacity);
      const total = taskActiveTotal(docs, extra.slice(1)) + num(current.registeredCount);
      if (total > capacity) return fail("TASK_TOTAL_EXCEEDED", 409, { total, capacity, registeredCount: num(current.registeredCount) });
    }
    const asDate = (value: unknown): Date | null => (timeMs(value) === null ? null : new Date(timeMs(value)!));
    const startAt = input.startAt ?? asDate(current.startAt)!;
    const endAt = input.endAt ?? asDate(current.endAt)!;
    const minHours = durations(current).durationHours;
    const opens = input.signupOpensAt !== undefined ? input.signupOpensAt : asDate(current.signupOpensAt);
    const closes = input.signupClosesAt !== undefined ? input.signupClosesAt : asDate(current.signupClosesAt);
    const slotError = checkSlot(startAt, endAt, minHours, opens, closes);
    if (slotError) return slotError;
    // R31: lowering the slot limit below the people signed up is refused; unchanged or raised is fine even while over
    const currentLimit = slotLimit(current);
    if (input.capacity !== undefined && input.capacity !== null && input.capacity < num(current.registeredCount) && (currentLimit === null || input.capacity < currentLimit)) {
      return fail("CAPACITY_BELOW_REGISTERED", 409, { registeredCount: num(current.registeredCount) });
    }
    for (const reg of regs) {
      const v = fromFields(reg.fields);
      const ms = timeMs(v.startAt);
      if ((v.status === "active" || v.status === "waitlisted") && ms !== null && (ms < startAt.getTime() || ms > endAt.getTime() - minHours * HOUR_MS)) {
        return fail("REGISTRATIONS_OUT_OF_RANGE", 409);
      }
    }
    const values: Record<string, string | number | Date | null> = { updatedAt: now };
    for (const [key, value] of Object.entries(input)) values[key] = value as string | number | Date | null;
    return {
      writes: [
        { update: { name: docName(ctx, path), fields: toFields(values) }, updateMask: { fieldPaths: Object.keys(values) }, currentDocument: { exists: true } },
        ...(guard ? [taskTouch(ctx, guard, now)] : []),
        ...yearMoveWrites(ctx, yearMove), // R43 (the slot's update time is checked above: windowChange)
        ...changeWrites(ctx, targets, change, now),
        audit(ctx, who.userSub, "shift_update", path, now),
      ],
      response: json({ id: shiftId, notified: targets.length }),
    };
  });
}

/** Inside a transaction that read the task (and checked its update time): marks that the task's shifts changed. */
function taskTouch(ctx: FirestoreContext, guard: TaskGuard, now: Date): Record<string, unknown> {
  return {
    update: { name: docName(ctx, guard.path), fields: toFields({ shiftsChangedAt: now }) },
    updateMask: { fieldPaths: ["shiftsChangedAt"] },
    currentDocument: { exists: true },
  };
}

async function updateShift(ctx: FirestoreContext, who: Who, shiftId: string, body: Record<string, unknown>): Promise<Response> {
  return runAgainIfStale(() => updateShiftOnce(ctx, who, shiftId, body));
}
async function updateShiftOnce(ctx: FirestoreContext, who: Who, shiftId: string, body: Record<string, unknown>): Promise<Response> {
  const before = await getDocument(ctx, "shifts/" + shiftId);
  if (!before.exists) return fail("NOT_FOUND", 404);
  // R39: a new start time stays in the year of the task's other shifts (fixed shifts and flexible slots)
  const newStart = body.startAt === undefined ? null : parseTime(body.startAt);
  let guard: TaskGuard | null = null;
  let yearMove: YearMove | null = null;
  if (newStart && onHalfHour(newStart)) { // an invalid time is reported by the checks below
    const taskId = str(fromFields(before.fields).taskId);
    // R42: the task is read before the year check; the change is written only if it is still unchanged
    const taskDoc = await getDocument(ctx, "tasks/" + taskId);
    if (taskDoc.exists) guard = taskGuardOf(taskId, taskDoc);
    const yearError = await yearCheck(ctx, taskId, [newStart.getTime()], shiftId);
    if (yearError) return yearError;
    // R43 (D-084): present sign-ups carry the shift's year (presentYear), so moving a shift to another year writes the
    // new year on them too. They are read after the shift (`before`); marking attendance writes the shift, so a change
    // in between gives a new update time below and everything is read again (runAgainIfStale).
    const oldStart = timeMs(fromFields(before.fields).startAt);
    if (oldStart !== null && taipeiYear(oldStart) !== taipeiYear(newStart.getTime())) {
      const regs = await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "EQUAL", value: shiftId }], select: ["attendance"], limit: 1000 });
      yearMove = { year: taipeiYear(newStart.getTime()), regIds: regs.filter((doc) => fromFields(doc.fields).attendance === "present").map((doc) => doc.id) };
    }
  }
  if (isFlexibleShift(fromFields(before.fields))) return await updateSlot(ctx, who, shiftId, body, before, guard, yearMove);
  const input = shiftInput(body, true);
  if (input instanceof Response) return input;
  if (Object.keys(input).length === 0) return fail("NOTHING_TO_UPDATE", 400);
  const path = "shifts/" + shiftId;
  // R57: date／time (start or length) or place changed -> mark the sign-ups (read after `before`, checked below)
  const old = fromFields(before.fields);
  const oldDur = durations(old);
  const change: ShiftChange = {
    time: !sameMs(old.startAt, input.startAt) || (input.durationHours !== undefined && input.durationHours !== oldDur.durationHours) ||
      (input.durationMaxHours !== undefined && input.durationMaxHours !== oldDur.durationMaxHours),
    place: input.location !== undefined && input.location !== str(old.location),
  };
  const targets = await changeTargets(ctx, shiftId, old, change);
  return inTransaction(ctx, guard ? [path, guard.path] : [path], (docs, now) => {
    const doc = docs.get(path);
    if (!doc?.exists) return fail("NOT_FOUND", 404);
    if (guard && docs.get(guard.path)?.updateTime !== guard.updateTime) return stale("TASK_CHANGED");
    if ((yearMove || targets.length) && doc.updateTime !== before.updateTime) return stale("SHIFT_CHANGED");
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
    // R31: lowering the places below the people signed up is refused; unchanged or raised is fine even while over
    if (input.capacity !== undefined && input.capacity < num(current.registeredCount) && input.capacity < num(current.capacity)) {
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
        ...(guard ? [taskTouch(ctx, guard, now)] : []),
        ...yearMoveWrites(ctx, yearMove),
        ...changeWrites(ctx, targets, change, now),
        audit(ctx, who.userSub, "shift_update", path, now),
      ],
      response: json({ id: shiftId, notified: targets.length }),
    };
  });
}

/** R43: a shift moving to another year, with its present sign-ups (read after the shift) */
type YearMove = { year: string; regIds: string[] };
function yearMoveWrites(ctx: FirestoreContext, move: YearMove | null): Array<Record<string, unknown>> {
  return (move?.regIds ?? []).map((id) => ({
    update: { name: docName(ctx, "registrations/" + id), fields: toFields({ presentYear: move!.year }) },
    updateMask: { fieldPaths: ["presentYear"] },
    currentDocument: { exists: true },
  }));
}

// R57 (2026-12-19, D-098): when an admin changes the date, time or place of a shift that people have signed up for
// (or are waiting for), each of their sign-ups gets `changeNote` ("time", "place" or "time,place"), written with the
// shift. The volunteer's 我的班表／任務清單 (and LINE 我的班表) show it once — those lists read the sign-ups anyway — and
// then clear it (POST /api/shifts/changes/seen, or the LINE reply itself).
type ShiftChange = { time: boolean; place: boolean };
type ChangeTarget = { id: string; note: string };
const CHANGE_KINDS = ["time", "place"] as const;
function mergeNote(old: string, change: ShiftChange): string {
  const kinds = new Set(old.split(",").filter((k) => (CHANGE_KINDS as readonly string[]).includes(k)));
  if (change.time) kinds.add("time");
  if (change.place) kinds.add("place");
  return CHANGE_KINDS.filter((k) => kinds.has(k)).join(",");
}
/** the sign-ups to mark (active or waiting), read only when something people need to know changed */
const needsMarks = (before: Values, change: ShiftChange) => (change.time || change.place) && num(before.registeredCount) + num(before.waitlistCount) > 0;
async function changeTargets(ctx: FirestoreContext, shiftId: string, before: Values, change: ShiftChange, read?: Array<{ id: string; fields: Record<string, FsValue> | undefined }>): Promise<ChangeTarget[]> {
  if (!needsMarks(before, change)) return [];
  const regs = read ?? await runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "EQUAL", value: shiftId }], select: ["status", "changeNote"], limit: 1000 });
  return regs.filter((doc) => { const st = fromFields(doc.fields).status; return st === "active" || st === "waitlisted"; })
    .map((doc) => ({ id: doc.id, note: str(fromFields(doc.fields).changeNote) }));
}
function changeWrites(ctx: FirestoreContext, targets: ChangeTarget[], change: ShiftChange, now: Date): Array<Record<string, unknown>> {
  return targets.map((t) => ({
    update: { name: docName(ctx, "registrations/" + t.id), fields: toFields({ changeNote: mergeNote(t.note, change), changedAt: now }) },
    updateMask: { fieldPaths: ["changeNote", "changedAt"] },
    currentDocument: { exists: true },
  }));
}
const sameMs = (a: unknown, b: Date | null | undefined) => b === undefined || (timeMs(a) ?? null) === (b === null ? null : b.getTime());

function taipeiDate(ms: number): string {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

// R39 (2026-12-10, D-080): every shift of a task starts in the same year (Taiwan time, by start time; a shift that runs
// past midnight into 1 January belongs to the year it starts in), so a year can be archived task by task (R40).
const taipeiYear = (ms: number) => taipeiDate(ms).slice(0, 4);
/** null when the new start times and the task's other shifts (also cancelled ones) are all in one year. */
async function yearCheck(ctx: FirestoreContext, taskId: string, starts: number[], exceptShiftId = ""): Promise<Response | null> {
  const years = new Set(starts.map(taipeiYear));
  if (years.size > 1) return fail("TASK_YEAR_MIXED", 409, { years: [...years].sort() });
  if (years.size === 0) return null;
  const others = await runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], select: ["startAt"], limit: 1000 });
  for (const doc of others) {
    if (doc.id === exceptShiftId) continue;
    const ms = timeMs(fromFields(doc.fields).startAt);
    if (ms !== null && !years.has(taipeiYear(ms))) return fail("TASK_YEAR_MIXED", 409, { year: taipeiYear(ms) });
  }
  return null;
}

/** Copies a task and its non-cancelled shifts as a new draft, moving all shifts so the earliest falls on startDate. */
// R18 (2026-12-04): create many similar shifts at once (same time length, places and notes; different dates and start
// times), e.g. every working day 12/02～12/11 at 08:30 and 15:00. Also used by "複製班次". One commit, so either all
// shifts are created or none. All shifts share one optional sign-up opening time; there is no closing time (each shift can
// be edited later).
const MAX_BATCH_SHIFTS = 60;
async function createShiftBatch(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  return runAgainIfStale(() => createShiftBatchOnce(ctx, who, taskId, body));
}
async function createShiftBatchOnce(ctx: FirestoreContext, who: Who, taskId: string, body: Record<string, unknown>): Promise<Response> {
  const task = await getDocument(ctx, "tasks/" + taskId);
  if (!task.exists) return fail("NOT_FOUND", 404);
  const guard = taskGuardOf(taskId, task); // R42: read before the year check below
  if (isFlexibleTask(fromFields(task.fields))) return await createSlotBatch(ctx, who, taskId, fromFields(task.fields), body, guard);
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
  const yearError = await yearCheck(ctx, taskId, times.map((t) => t.getTime()));
  if (yearError) return yearError;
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
  const changed = await commitWithTaskGuard(ctx, writes, guard, now);
  return changed ?? json({ created: times.length }, 201);
}

/** R20: many slots of a flexible task at once — slots [{startAt, endAt}] with the same limit, places, notes and opening time. */
async function createSlotBatch(ctx: FirestoreContext, who: Who, taskId: string, task: Values, body: Record<string, unknown>, guard: TaskGuard): Promise<Response> {
  const slots = body.slots;
  if (!Array.isArray(slots) || slots.length === 0) return fail("INVALID_SLOTS", 400);
  if (slots.length > MAX_BATCH_SHIFTS) return fail("TOO_MANY_SHIFTS", 400, { max: MAX_BATCH_SHIFTS });
  const common = flexSlotInput({ ...body, startAt: undefined, endAt: undefined, signupClosesAt: undefined, status: undefined }, true);
  if (common instanceof Response) return common;
  const capacity = common.capacity ?? null;
  const signupOpensAt = common.signupOpensAt ?? null;
  const seen = new Set<number>();
  const parsed: Array<{ startAt: Date; endAt: Date }> = [];
  for (const raw of slots) {
    if (!raw || typeof raw !== "object") return fail("INVALID_SLOTS", 400);
    const one = flexSlotInput({ startAt: (raw as Record<string, unknown>).startAt, endAt: (raw as Record<string, unknown>).endAt }, true);
    if (one instanceof Response) return one;
    if (!one.startAt || !one.endAt) return fail("INVALID_SLOTS", 400);
    if (seen.has(one.startAt.getTime())) return fail("DUPLICATE_STARTAT", 400);
    seen.add(one.startAt.getTime());
    const slotError = checkSlot(one.startAt, one.endAt, num(task.minHours) || 1, signupOpensAt, null);
    if (slotError) return slotError;
    parsed.push({ startAt: one.startAt, endAt: one.endAt });
  }
  const yearError = await yearCheck(ctx, taskId, parsed.map((slot) => slot.startAt.getTime()));
  if (yearError) return yearError;
  const full = await slotRoom(ctx, taskId, parsed.length);
  if (full) return full;
  const now = new Date();
  const writes: Array<Record<string, unknown>> = parsed.sort((a, b) => a.startAt.getTime() - b.startAt.getTime()).map((slot) => ({
    update: {
      name: docName(ctx, "shifts/" + randomId()),
      fields: toFields({
        taskId, ...flexSlotFields(task, { ...slot, capacity }), registeredCount: 0, waitlistCount: 0, status: "open",
        location: common.location ?? "", note: common.note ?? "", signupOpensAt, signupClosesAt: null, createdBy: who.userSub, createdAt: now, updatedAt: now,
      }),
    },
    currentDocument: { exists: false },
  }));
  writes.push(audit(ctx, who.userSub, "shift_batch_create", "tasks/" + taskId, now));
  const changed = await commitWithTaskGuard(ctx, writes, guard, now);
  return changed ?? json({ created: parsed.length }, 201);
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
    // R39: the copied shifts must all land in one year
    const years = new Set(shifts.map((shift) => taipeiYear(timeMs(shift.startAt)! + offset)));
    if (years.size > 1) return fail("TASK_YEAR_MIXED", 409, { years: [...years].sort() });
  }
  const newTaskId = randomId();
  const move = (value: unknown): Date | null => (timeMs(value) === null ? null : new Date(timeMs(value)! + offset));
  const writes: Array<Record<string, unknown>> = [{
    update: {
      name: docName(ctx, "tasks/" + newTaskId),
      fields: toFields({
        title, description: str(task.description), location: str(task.location), status: "draft", copiedFrom: taskId,
        createdBy: who.userSub, createdAt: now, updatedAt: now, publishedAt: null,
        ...(isFlexibleTask(task) ? { kind: "flexible", totalCapacity: num(task.totalCapacity), minHours: num(task.minHours), maxHours: num(task.maxHours) } : { kind: kindOf(task.kind) }),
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
          durationHours, durationMaxHours, capacity: isFlexibleShift(shift) ? slotLimit(shift) : num(shift.capacity), registeredCount: 0, waitlistCount: 0, status: "open",
          ...(isFlexibleShift(shift) ? { flexible: true } : {}),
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
  // R23: the task and its shifts are read at the same time
  // R30: and the registrations, for 待確認出席 per shift
  const [task, shifts, regs] = await Promise.all([
    getDocument(ctx, "tasks/" + taskId),
    runQuery(ctx, "shifts", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], limit: 500 }),
    runQuery(ctx, "registrations", { filters: [{ field: "taskId", op: "EQUAL", value: taskId }], select: ["taskId", "shiftId", "status", "attendance"], limit: 5000 }),
  ]);
  if (!task.exists) return fail("NOT_FOUND", 404);
  const taskValues = fromFields(task.fields);
  const nowMs = Date.now();
  const pendingByShift = pendingPerShift(taskFacts(shifts, nowMs), regs);
  // R20: task total of a flexible task, from the same shifts
  const totals: TaskTotals | undefined = isFlexibleTask(taskValues) ? {
    capacity: num(taskValues.totalCapacity),
    active: shifts.reduce((sum, shift) => { const v = fromFields(shift.fields); return v.status === "cancelled" ? sum : sum + num(v.registeredCount); }, 0),
  } : undefined;
  const items = shifts.map((shift) => { const v = fromFields(shift.fields); return { ...shiftView(shift.id, v, taskValues, null, nowMs, { totals }), pendingAttendance: pendingByShift.get(shift.id) ?? 0, overCount: overOf(v) }; });
  items.sort((a, b) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0));
  return json({ items });
}

// ---------------------------------------------------------------- admin: registrations

async function listShiftRegistrations(ctx: FirestoreContext, shiftId: string): Promise<Response> {
  // R23: the shift and its registrations are read at the same time
  const [shift, regs] = await Promise.all([
    getDocument(ctx, "shifts/" + shiftId),
    runQuery(ctx, "registrations", { filters: [{ field: "shiftId", op: "EQUAL", value: shiftId }], limit: 1000 }),
  ]);
  if (!shift.exists) return fail("NOT_FOUND", 404);
  const shiftValues = fromFields(shift.fields);
  // R25: show the current roster name (an admin may have corrected it after the sign-up); the saved name otherwise
  const subs = [...new Set(regs.map((reg) => str(fromFields(reg.fields).volunteerSub)).filter(Boolean))];
  const people = subs.length ? await batchGet(ctx, subs.map((sub) => "volunteers/" + sub)) : new Map();
  const order: Record<string, number> = { active: 0, waitlisted: 1, cancelled: 2 };
  const items = regs.map((reg) => {
    const v = fromFields(reg.fields);
    const current = str(fromFields(people.get("volunteers/" + str(v.volunteerSub))?.fields).realName);
    return {
      volunteerId: str(v.volunteerSub), realName: current || str(v.realName), status: str(v.status), source: str(v.source),
      overCapacity: v.overCapacity === true, // R31: added beyond the places by the super admin
      registeredAt: v.registeredAt ?? null, waitlistedAt: v.waitlistedAt ?? null, cancelledAt: v.cancelledAt ?? null,
      attendance: v.status === "active" && (v.attendance === "present" || v.attendance === "absent") ? v.attendance : null,
      serviceHours: v.status === "active" && v.attendance === "present" && typeof v.serviceHours === "number" ? v.serviceHours : null,
      startAt: typeof v.startAt === "string" ? v.startAt : null,
      defaultHours: defaultServiceHours(shiftValues, v),
    };
  });
  items.sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3) ||
    (timeMs(a.registeredAt ?? a.waitlistedAt ?? a.cancelledAt) ?? 0) - (timeMs(b.registeredAt ?? b.waitlistedAt ?? b.cancelledAt) ?? 0));
  return json({
    items,
    shift: {
      capacity: num(shiftValues.capacity), registeredCount: num(shiftValues.registeredCount),
      started: (timeMs(shiftValues.startAt) ?? Infinity) <= Date.now(), defaultHours: defaultServiceHours(shiftValues),
      flexible: isFlexibleShift(shiftValues), startAt: shiftValues.startAt ?? null, endAt: shiftValues.endAt ?? null,
      latestStartAt: isFlexibleShift(shiftValues) ? new Date(latestStartMs(shiftValues)).toISOString() : null,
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

// R31 (2026-12-08, D-072): a super admin may assign someone to a full shift ("超額代排", after confirming on the page);
// other admins keep the old rule. Over-capacity is never stored on the shift: it is registeredCount − places, so raising
// the places or a cancellation ends it. While a shift (or a flexible task's total) is over, nobody can be promoted from
// the waitlist. The sign-up is marked overCapacity and the audit log says how far over it went.
async function adminRegistrationAction(
  ctx: FirestoreContext, who: Who, shiftId: string, volunteerSub: string, action: "promote" | "cancel" | "assign", allowOver = false,
): Promise<Response> {
  if (allowOver && who.adminRole !== "super_admin") return fail("OVER_CAPACITY_SUPER_ONLY", 403);
  const rid = regId(shiftId, volunteerSub);
  const paths = ["shifts/" + shiftId, "registrations/" + rid, "volunteers/" + volunteerSub];
  // R20: promoting or assigning on a flexible slot checks the slot limit and the task total (all shifts of the task)
  let slots: string[] = [];
  if (action !== "cancel") {
    const before = await getDocument(ctx, paths[0]);
    if (!before.exists) return fail("NOT_FOUND", 404);
    const values = fromFields(before.fields);
    if (isFlexibleShift(values) && ID_PATTERN.test(str(values.taskId))) {
      slots = await taskShiftPaths(ctx, str(values.taskId));
      paths.push("tasks/" + str(values.taskId), ...slots.filter((path) => path !== paths[0]));
    }
  }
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
    const flexible = isFlexibleShift(shift);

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
    // how full it is now: slot / fixed shift, and a flexible task's total
    let full: "" | "SHIFT_FULL" | "TASK_FULL" = "";
    let slotOver = 0, taskOver = 0, taskTotal = 0, taskCapacity = 0;
    if (flexible) {
      if (slots.length === 0) return fail("BUSY_TRY_AGAIN", 503); // became flexible after the first read: cannot happen, kind is fixed
      taskTotal = taskActiveTotal(docs, [paths[0], ...slots]);
      taskCapacity = num(fromFields(docs.get(paths[3])?.fields).totalCapacity);
      slotOver = overOf(shift);
      taskOver = Math.max(0, taskTotal - taskCapacity);
      if (slotFull(shift)) full = "SHIFT_FULL";
      else if (taskTotal >= taskCapacity) full = "TASK_FULL";
    } else {
      slotOver = Math.max(0, registered - capacity);
      if (registered >= capacity) full = "SHIFT_FULL";
    }
    if (action === "promote") {
      // R31: no promotion while over (wait for a cancellation or more places)
      if (slotOver > 0 || taskOver > 0) return fail("OVER_CAPACITY", 409, { over: Math.max(slotOver, taskOver), scope: slotOver > 0 ? "shift" : "task" });
      if (full) return fail(full, 409);
    } else if (full && !allowOver) return fail(full, 409);
    const over = action === "assign" && full !== "";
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
    // someone on the waitlist: promote them (when there is room); a super admin's over-capacity assignment takes them
    // off the waitlist instead
    if (reg && reg.status === "waitlisted" && !over) return fail("USE_PROMOTE", 409);
    const fromWaitlist = reg?.status === "waitlisted";
    const nowOver = flexible
      ? { shift: slotLimit(shift) === null ? 0 : Math.max(0, registered + 1 - slotLimit(shift)!), task: Math.max(0, taskTotal + 1 - taskCapacity) }
      : { shift: Math.max(0, registered + 1 - capacity), task: 0 };
    const overText = [nowOver.shift ? `${flexible ? "時段" : "班次"}超額 ${nowOver.shift} 人` : "", nowOver.task ? `任務合計超額 ${nowOver.task} 人次` : ""].filter(Boolean).join("、");
    return {
      writes: [
        writeRegistration(ctx, rid, {
          ...(fromWaitlist ? regValues(reg!, {}) : {}),
          shiftId, taskId: str(shift.taskId), volunteerSub, realName: str(volunteer.realName), status: "active", source: "admin",
          registeredAt: now, waitlistedAt: null, cancelledAt: null, managedBy: who.userSub, updatedAt: now,
          ...(flexible ? { startAt: fromWaitlist && typeof reg!.startAt === "string" ? new Date(reg!.startAt) : new Date(timeMs(shift.startAt) ?? 0) } : {}),
          ...(over ? { overCapacity: true } : {}),
        }),
        setShiftCounts(ctx, shiftId, registered + 1, fromWaitlist ? Math.max(0, waitlisted - 1) : waitlisted, now),
        over ? audit(ctx, who.userSub, "registration_assign_over", target, now, overText) : audit(ctx, who.userSub, "registration_assign", target, now),
      ],
      response: json({ status: "active", ...(over ? { overCapacity: true, over: Math.max(nowOver.shift, nowOver.task), overShift: nowOver.shift, overTask: nowOver.task } : {}) }, 201),
    };
  });
}

/**
 * R20: change the start time a volunteer chose in a flexible slot (same slot only; another slot = cancel and sign up).
 * Volunteers: only while both the old and the new start time are more than 24 hours away. Admins: any time.
 */
async function changeStart(ctx: FirestoreContext, who: Who, shiftId: string, volunteerSub: string, body: Record<string, unknown>, byAdmin: boolean): Promise<Response> {
  const rid = regId(shiftId, volunteerSub);
  const paths = ["shifts/" + shiftId, "registrations/" + rid];
  return inTransaction(ctx, paths, (docs, now) => {
    const shiftDoc = docs.get(paths[0]);
    if (!shiftDoc?.exists) return fail("NOT_FOUND", 404);
    const shift = fromFields(shiftDoc.fields);
    if (!isFlexibleShift(shift)) return fail("NOT_FLEXIBLE", 409);
    if (shift.status === "cancelled") return fail("SHIFT_CANCELLED", 409);
    const regDoc = docs.get(paths[1]);
    const reg = regDoc?.exists ? fromFields(regDoc.fields) : null;
    if (!reg || (reg.status !== "active" && reg.status !== "waitlisted")) return fail("NOT_REGISTERED", 409);
    if (body.startAt === undefined || body.startAt === null) return fail("INVALID_START_TIME", 400);
    const chosen = chosenStart(shift, body.startAt);
    if (chosen instanceof Response) return chosen;
    if (!byAdmin) {
      const oldMs = timeMs(reg.startAt) ?? timeMs(shift.startAt) ?? 0;
      const limitMs = now.getTime() + CANCEL_HOURS * HOUR_MS;
      if (oldMs < limitMs || chosen.getTime() < limitMs) return fail("CHANGE_DEADLINE_PASSED", 409, { cancelHours: CANCEL_HOURS });
    }
    const values: Record<string, Date | string> = { startAt: chosen, updatedAt: now };
    if (byAdmin) values.managedBy = who.userSub;
    return {
      writes: [
        { update: { name: docName(ctx, "registrations/" + rid), fields: toFields(values) }, updateMask: { fieldPaths: Object.keys(values) }, currentDocument: { exists: true } },
        // R42: every sign-up change writes the slot, so a window change at the same moment notices it (updateSlot)
        { update: { name: docName(ctx, paths[0]), fields: toFields({ updatedAt: now }) }, updateMask: { fieldPaths: ["updatedAt"] }, currentDocument: { exists: true } },
        audit(ctx, who.userSub, "registration_start_change", "registrations/" + rid, now),
      ],
      response: json({ startAt: chosen.toISOString() }),
    };
  });
}

// ---------------------------------------------------------------- R13: attendance

const MAX_SERVICE_HOURS = 8; // R20: whole hours 1～8

/** Marks one active registration present / absent (or clears it). Only after the shift has started. */
async function markAttendance(ctx: FirestoreContext, who: Who, shiftId: string, volunteerSub: string, body: Record<string, unknown>): Promise<Response> {
  const attendance = body.attendance;
  if (attendance !== "present" && attendance !== "absent" && attendance !== null) return fail("INVALID_ATTENDANCE", 400);
  let hours: number | null = null;
  if (attendance === "present" && body.hours !== undefined && body.hours !== null) {
    const value = body.hours;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_SERVICE_HOURS) {
      return fail("INVALID_HOURS", 400);
    }
    hours = value;
  }
  const rid = regId(shiftId, volunteerSub);
  // R41 (D-082): an event (活動) records attendance without hours, so the task's type is read too (the shift is read
  // first to find its task; the type never changes)
  const first = await getDocument(ctx, "shifts/" + shiftId);
  if (!first.exists) return fail("NOT_FOUND", 404);
  const taskPath = "tasks/" + str(fromFields(first.fields).taskId);
  const paths = ["shifts/" + shiftId, "registrations/" + rid, taskPath];
  return inTransaction(ctx, paths, (docs, now) => {
    const shiftDoc = docs.get(paths[0]);
    if (!shiftDoc?.exists) return fail("NOT_FOUND", 404);
    const shift = fromFields(shiftDoc.fields);
    if (shift.status === "cancelled") return fail("SHIFT_CANCELLED", 409);
    if ((timeMs(shift.startAt) ?? Infinity) > now.getTime()) return fail("ATTENDANCE_TOO_EARLY", 409);
    const regDoc = docs.get(paths[1]);
    const reg = regDoc?.exists ? fromFields(regDoc.fields) : null;
    if (!reg || reg.status !== "active") return fail("NOT_REGISTERED", 409);
    const kind = kindOf(fromFields(docs.get(taskPath)?.fields).kind);
    const event = kind === "event";
    const serviceHours = attendance === "present" && !event ? hours ?? defaultServiceHours(shift, reg) : null;
    // R43 (D-084): a present sign-up carries the year of its shift (Taiwan time) and the task's type, so 志工名冊 reads
    // only this year's present sign-ups (roster.ts) instead of every present sign-up, the year's shifts and their tasks
    const present = attendance === "present";
    const presentYear = present ? taipeiYear(timeMs(shift.startAt) ?? now.getTime()) : null;
    return {
      writes: [
        {
          update: {
            name: docName(ctx, "registrations/" + rid),
            fields: toFields({ attendance, serviceHours, attendanceBy: attendance === null ? null : who.userSub, attendanceAt: attendance === null ? null : now, updatedAt: now,
              presentYear, presentKind: present ? kind : null }),
          },
          updateMask: { fieldPaths: ["attendance", "serviceHours", "attendanceBy", "attendanceAt", "updatedAt", "presentYear", "presentKind"] },
          currentDocument: { exists: true },
        },
        // R43: attendance also writes the shift, so moving the shift to another year at the same moment notices it
        { update: { name: docName(ctx, paths[0]), fields: toFields({ updatedAt: now }) }, updateMask: { fieldPaths: ["updatedAt"] }, currentDocument: { exists: true } },
        audit(ctx, who.userSub, "attendance_mark", "registrations/" + rid, now),
      ],
      response: json({ attendance, serviceHours }),
    };
  });
}

/** The signed-in user's past shifts (started, still registered) with attendance and hours. */
/** R28: 我的服務紀錄 (also the LINE bot's 我的時數): shifts that have started, attendance, hours and totals. */
export async function serviceRecords(ctx: FirestoreContext, sub: string) {
  const regs = await runQuery(ctx, "registrations", { filters: [{ field: "volunteerSub", op: "EQUAL", value: sub }], limit: 2000 });
  const active = regs.map((reg) => fromFields(reg.fields)).filter((reg) => reg.status === "active" && ID_PATTERN.test(str(reg.shiftId)));
  // R23: shifts and tasks are read at the same time (registrations carry the task id; a missing one is read after)
  const regTaskIds = [...new Set(active.map((reg) => str(reg.taskId)).filter((id) => ID_PATTERN.test(id)))];
  const [shiftDocs, regTasks] = await Promise.all([
    active.length ? batchGet(ctx, [...new Set(active.map((reg) => "shifts/" + str(reg.shiftId)))]) : Promise.resolve(new Map<string, Doc>()),
    regTaskIds.length ? batchGet(ctx, regTaskIds.map((id) => "tasks/" + id)) : Promise.resolve(new Map<string, Doc>()),
  ]);
  const nowMs = Date.now();
  const rows = [];
  for (const reg of active) {
    const shiftDoc = shiftDocs.get("shifts/" + str(reg.shiftId));
    if (!shiftDoc?.exists) continue;
    const shift = fromFields(shiftDoc.fields);
    if (shift.status === "cancelled" || (timeMs(shift.startAt) ?? Infinity) > nowMs) continue;
    rows.push({ reg, shift });
  }
  const missing = [...new Set(rows.map((row) => str(row.shift.taskId)).filter((id) => ID_PATTERN.test(id) && !regTasks.has("tasks/" + id)))];
  const tasks = missing.length ? new Map([...regTasks, ...await batchGet(ctx, missing.map((id) => "tasks/" + id))]) : regTasks;
  // R40 (D-081): 「YYYY年服務紀錄」 counts this year (Taiwan time, by the shift's start) only; earlier years that are still
  // online (not yet archived, e.g. in January) are returned as `pending` (shown as 「YYYY年（整理中）」).
  // R41 (D-082): every item carries its task's type; `totals` adds them up by type (執勤 hours, 增能課程 hours, 活動
  // times); presentCount / totalHours stay the duty (執勤) figures they always were
  const year = taipeiYear(nowMs);
  const all = rows.map(({ reg, shift }) => {
    const task = fromFields(tasks.get("tasks/" + str(shift.taskId))?.fields);
    const kind = kindOf(task.kind);
    const present = reg.attendance === "present";
    const hours = present && kind !== "event" && typeof reg.serviceHours === "number" ? reg.serviceHours : null;
    return {
      shiftId: str(reg.shiftId), taskTitle: str(task.title), kind,
      startAt: shift.startAt ?? null, ...durations(shift),
      attendance: reg.attendance === "present" || reg.attendance === "absent" ? reg.attendance : null, serviceHours: hours,
      year: taipeiYear(timeMs(shift.startAt) ?? 0),
    };
  });
  all.sort((a, b) => (timeMs(b.startAt) ?? 0) - (timeMs(a.startAt) ?? 0));
  const totalsOf = (list: typeof all): KindTotals => list.reduce((t, item) => item.attendance === "present" ? addPresent(t, item.kind, item.serviceHours ?? 0) : t, emptyTotals());
  const current = all.filter((item) => item.year === year);
  const thisYear = totalsOf(current);
  const pending = [...new Set(all.map((item) => item.year).filter((y) => y < year))].sort().reverse().map((y) => {
    const list = all.filter((item) => item.year === y && item.attendance === "present");
    const t = totalsOf(list);
    return { year: y, presentCount: t.dutyCount, totalHours: t.dutyHours, totals: t, items: list.slice(0, 500) };
  });
  return { year, items: current.slice(0, 200), presentCount: thisYear.dutyCount, totalHours: thisYear.dutyHours, totals: thisYear, pending };
}
/** R40: the archived years of one volunteer (serviceHistory/{sub}, written by the annual archive), newest first. */
export async function serviceHistoryOf(ctx: FirestoreContext, sub: string): Promise<ServiceYear[]> {
  const doc = await getDocument(ctx, "serviceHistory/" + sub);
  return parseHistory(fromFields(doc.fields).years);
}
/** R40: one archived year. R41: count / hours are duty (執勤); courses and events are added up apart, and an item's
 * fourth value is its type when it is not duty ("training" or "event"; an event's hours are 0). */
export type ServiceYear = {
  year: string; count: number; hours: number; trainingCount?: number; trainingHours?: number; eventCount?: number;
  items: Array<[string, string, number] | [string, string, number, "training" | "event"]>;
};
export function parseHistory(raw: unknown): ServiceYear[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? (list as ServiceYear[]).filter((y) => y && typeof y.year === "string").sort((a, b) => b.year.localeCompare(a.year)) : [];
  } catch {
    return [];
  }
}
async function myHistory(ctx: FirestoreContext, who: Who): Promise<Response> {
  return json({ years: await serviceHistoryOf(ctx, who.userSub) });
}
async function volunteerHistory(ctx: FirestoreContext, sub: string): Promise<Response> {
  const [records, years] = await Promise.all([serviceRecords(ctx, sub), serviceHistoryOf(ctx, sub)]);
  return json({ records, years });
}
async function myRecords(ctx: FirestoreContext, who: Who): Promise<Response> {
  return json(await serviceRecords(ctx, who.userSub));
}

// ---------------------------------------------------------------- R27: one volunteer's shifts (志工名冊)

const HISTORY_DAYS = 365;
const HISTORY_MAX = 100;

/** For the roster: a volunteer's shifts that have not ended (signed up or waitlisted), and the last 12 months of
 * shifts that have ended (attendance and hours), closed and archived tasks included. */
export async function volunteerShiftData(ctx: FirestoreContext, sub: string) {
  const regs = (await runQuery(ctx, "registrations", { filters: [{ field: "volunteerSub", op: "EQUAL", value: sub }], limit: 2000 }))
    .map((reg) => fromFields(reg.fields))
    .filter((reg) => (reg.status === "active" || reg.status === "waitlisted") && ID_PATTERN.test(str(reg.shiftId)));
  // R28: all-time totals, same rule as the roster's 出席／時數 columns (serviceTotals in roster.ts)
  let allPresentCount = 0, allServiceHours = 0;
  for (const reg of regs) {
    if (reg.status !== "active" || reg.attendance !== "present") continue;
    allPresentCount += 1;
    allServiceHours += typeof reg.serviceHours === "number" ? reg.serviceHours : 0;
  }
  const shiftDocs = regs.length ? await batchGet(ctx, [...new Set(regs.map((reg) => "shifts/" + str(reg.shiftId)))]) : new Map<string, Doc>();
  const nowMs = Date.now();
  const since = nowMs - HISTORY_DAYS * 24 * 3600_000;
  const year = taipeiYear(nowMs);
  const rows = regs.map((reg) => ({ reg, shift: fromFields(shiftDocs.get("shifts/" + str(reg.shiftId))?.fields) }))
    .filter(({ shift }) => shift.status !== "cancelled" && ID_PATTERN.test(str(shift.taskId)));
  const upcomingRows = rows.filter(({ shift }) => (timeMs(shift.endAt) ?? 0) > nowMs);
  const historyRows = rows.filter(({ reg, shift }) => reg.status === "active" && (timeMs(shift.endAt) ?? 0) <= nowMs && (timeMs(shift.startAt) ?? 0) >= since);
  // R40: this year's totals (LINE /查志工), the same rule as the roster's columns; R41: by the task's type
  const yearRows = rows.filter(({ reg, shift }) => reg.status === "active" && reg.attendance === "present" &&
    (timeMs(shift.startAt) ?? Infinity) <= nowMs && taipeiYear(timeMs(shift.startAt) ?? 0) === year);
  const taskPaths = [...new Set([...upcomingRows, ...historyRows, ...yearRows].map(({ shift }) => "tasks/" + str(shift.taskId)))];
  const tasks = taskPaths.length ? await batchGet(ctx, taskPaths) : new Map<string, Doc>();
  const kindOfRow = ({ shift }: { shift: Values }) => kindOf(fromFields(tasks.get("tasks/" + str(shift.taskId))?.fields).kind);
  const hoursOfRow = (row: { reg: Values; shift: Values }) => kindOfRow(row) !== "event" && typeof row.reg.serviceHours === "number" ? row.reg.serviceHours : 0;
  const yearTotals = yearRows.reduce((t, row) => addPresent(t, kindOfRow(row), hoursOfRow(row)), emptyTotals());
  const base = ({ reg, shift }: { reg: Values; shift: Values }) => {
    const task = fromFields(tasks.get("tasks/" + str(shift.taskId))?.fields);
    return {
      shiftId: str(reg.shiftId), taskTitle: str(task.title), taskStatus: str(task.status), taskKind: kindOf(task.kind),
      location: str(shift.location) || str(task.location), startAt: shift.startAt ?? null, endAt: shift.endAt ?? null,
      myStartAt: typeof reg.startAt === "string" ? reg.startAt : null, flexible: isFlexibleShift(shift),
    };
  };
  const upcoming = upcomingRows.map((row) => ({ ...base(row), status: row.reg.status, started: (timeMs(row.shift.startAt) ?? 0) <= nowMs }))
    .sort((a, b) => (timeMs(a.startAt) ?? 0) - (timeMs(b.startAt) ?? 0));
  let totals = emptyTotals();
  const history = historyRows.map((row) => {
    const attendance = row.reg.attendance === "present" || row.reg.attendance === "absent" ? row.reg.attendance : null;
    const kind = kindOfRow(row);
    const hours = attendance === "present" && kind !== "event" && typeof row.reg.serviceHours === "number" ? row.reg.serviceHours : null;
    if (attendance === "present") totals = addPresent(totals, kind, hours ?? 0);
    return { ...base(row), attendance, serviceHours: hours };
  }).sort((a, b) => (timeMs(b.startAt) ?? 0) - (timeMs(a.startAt) ?? 0));
  return { upcoming, history: history.slice(0, HISTORY_MAX), historyCount: history.length, presentCount: totals.dutyCount, totalHours: totals.dutyHours, totals,
    historyDays: HISTORY_DAYS, allPresentCount, allServiceHours,
    year, yearPresentCount: yearTotals.dutyCount, yearServiceHours: yearTotals.dutyHours, yearTotals };
}
async function volunteerShifts(ctx: FirestoreContext, sub: string): Promise<Response> {
  return json(await volunteerShiftData(ctx, sub));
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
    path.startsWith("/api/admin/shifts/") || path === "/api/admin/volunteers" || /^\/api\/admin\/volunteers\/[^/]+\/(shifts|history)$/.test(path);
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
  on(/^\/api\/shifts\/history$/, "GET", "my_history");
  on(/^\/api\/shifts\/([^/]+)\/register$/, "POST", "register");
  on(/^\/api\/shifts\/([^/]+)\/cancel$/, "POST", "cancel_own");
  on(/^\/api\/shifts\/([^/]+)\/start$/, "POST", "start_own");
  on(/^\/api\/shifts\/changes\/seen$/, "POST", "changes_seen"); // R57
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
  on(/^\/api\/admin\/shifts\/([^/]+)\/registrations\/([^/]+)\/start$/, "POST", "reg_start");
  on(/^\/api\/admin\/shifts\/([^/]+)\/assign$/, "POST", "assign");
  on(/^\/api\/admin\/volunteers$/, "GET", "volunteers");
  on(/^\/api\/admin\/volunteers\/([^/]+)\/shifts$/, "GET", "volunteer_shifts");
  on(/^\/api\/admin\/volunteers\/([^/]+)\/history$/, "GET", "volunteer_history");
  if (!route) return allowed.length ? fail("METHOD_NOT_ALLOWED", 405) : fail("NOT_FOUND", 404);
  const { kind, params } = route as Route;
  const withSub = kind === "reg_action" || kind === "attendance" || kind === "reg_start";
  // R27: the volunteer's shifts take a LINE sub, not a document ID
  const bySub = kind === "volunteer_shifts" || kind === "volunteer_history";
  if (bySub && !SUB_PATTERN.test(params[0])) return fail("NOT_FOUND", 404);
  const idParams = bySub ? [] : withSub ? [params[0]] : params;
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
      case "my_history": return await myHistory(ctx, who);
      case "changes_seen": return await seenChanges(ctx, who, body);
      case "task_delete": return await deleteTask(ctx, who, params[0]);
      case "shift_delete": return await deleteShift(ctx, who, params[0]);
      case "attendance": {
        // R36: the roster's 出席／時數 totals are cached for 10 minutes; a change of attendance clears them
        const response = await markAttendance(ctx, who, params[0], params[1], body);
        if (response.ok) await forgetServiceTotals(env);
        return response;
      }
      case "register": return await withShiftView(ctx, who.userSub, params[0], await register(ctx, who, params[0], body));
      case "cancel_own": return await withShiftView(ctx, who.userSub, params[0], await cancelOwn(ctx, who, params[0]));
      case "start_own":
        if (!who.volunteerActive) return fail("FORBIDDEN", 403);
        return await withShiftView(ctx, who.userSub, params[0], await changeStart(ctx, who, params[0], who.userSub, body, false));
      case "reg_start": return await changeStart(ctx, who, params[0], params[1], body, true);
      case "task_list": return await listTasks(ctx, url.searchParams.get("archived") === "1");
      case "task_create": return await createTask(ctx, who, body);
      case "task_archive": return await archiveTasks(ctx, who, body);
      case "task_update": return await updateTask(ctx, who, params[0], body);
      case "task_copy": return await copyTask(ctx, who, params[0], body);
      case "shift_list": return await listTaskShifts(ctx, params[0]);
      case "shift_create": return await createShift(ctx, who, params[0], body);
      case "shift_batch": return await createShiftBatch(ctx, who, params[0], body);
      case "shift_update": return await updateShift(ctx, who, params[0], body);
      case "reg_list": return await listShiftRegistrations(ctx, params[0]);
      case "reg_action": {
        const response = await adminRegistrationAction(ctx, who, params[0], params[1], params[2] as "promote" | "cancel");
        // cancelling clears the attendance of that sign-up (regValues), so the roster totals may change
        if (response.ok && params[2] === "cancel") await forgetServiceTotals(env);
        return response;
      }
      case "assign": {
        const volunteerId = body.volunteerId;
        if (typeof volunteerId !== "string" || !SUB_PATTERN.test(volunteerId)) return fail("INVALID_VOLUNTEER", 400);
        // R31: allowOverCapacity = the super admin confirmed "此班次已額滿，仍要超額代排？"
        return await adminRegistrationAction(ctx, who, params[0], volunteerId, "assign", body.allowOverCapacity === true);
      }
      case "volunteers": return await listActiveVolunteers(ctx);
      case "volunteer_shifts": return await volunteerShifts(ctx, params[0]);
      case "volunteer_history": return await volunteerHistory(ctx, params[0]);
    }
    return fail("NOT_FOUND", 404);
  } catch {
    return fail("SCHEDULING_INTERNAL_ERROR", 500);
  }
}
