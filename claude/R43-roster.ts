import type { Env } from "./env";
import type { FirestoreContext, FsValue } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, cleanText, docName, fail, getCaller, json, readJson } from "./access";
import { keyHash, kvDelete, kvGetJson, kvPutJson } from "./kv";
import { addPresent, emptyTotals, kindOf, type KindTotals } from "../src/taskKinds";

// R13 (2026-12-04): volunteer roster for admins — list all approved volunteers with service totals,
// suspend / restore, and correct the real name. Any admin (admin or super_admin) may use it.
// R14: admins may set a volunteer number (volunteerCode, e.g. from their own Excel roster); it is added to the
// names of photos the volunteer uploads. Without one, the last 4 characters of the LINE ID are used.

const SUB_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CODE_PATTERN = /^[A-Z0-9-]{1,12}$/;

function str(value: unknown): string { return typeof value === "string" ? value : ""; }

/** Present-attendance totals per volunteer (count and hours). */
const TAIPEI_MS = 8 * 3600_000;
/** R40: the current year in Taiwan time, and when it starts and ends. */
export function taipeiYearRange(nowMs = Date.now()): { year: string; from: Date; to: Date } {
  const y = new Date(nowMs + TAIPEI_MS).getUTCFullYear();
  return { year: String(y), from: new Date(Date.UTC(y, 0, 1) - TAIPEI_MS), to: new Date(Date.UTC(y + 1, 0, 1) - TAIPEI_MS) };
}
/** R40 (D-081): 出席／時數 of this year only (shifts starting this year, Taiwan time); earlier years are in 歷年服務紀錄.
 * R41 (D-082): added up by the task's type — 值勤 (count, service hours), 增能課程 (count, training hours), 活動 (count).
 * R43 (D-084): a present sign-up carries its shift's year (presentYear, Taiwan time) and the task's type (presentKind),
 * written when attendance is marked (scheduling.ts) or recorded by 補登 (backfill.ts), so only this year's present
 * sign-ups are read. Before R43 every present sign-up of all years, the year's shifts and their tasks were read, and
 * that grows with each year's records. Sign-ups marked before R43 get the two fields once (stampPresentYears); until
 * that is done the totals are worked out the old way. */
export async function serviceTotals(ctx: FirestoreContext): Promise<Map<string, KindTotals>> {
  const { year } = taipeiYearRange();
  const [marker, regs] = await Promise.all([getDocument(ctx, PRESENT_INDEX_PATH), presentOfYear(ctx, year)]);
  if (marker.exists && Number(fromFields(marker.fields).version) >= PRESENT_INDEX_VERSION) return addUp(regs);
  let stamped = false;
  try { stamped = await stampPresentYears(ctx); } catch { /* tried again on the next uncached 志工名冊 */ }
  return stamped ? addUp(await presentOfYear(ctx, year)) : legacyServiceTotals(ctx, year);
}

/** R43: set when every present sign-up carries presentYear and presentKind */
export const PRESENT_INDEX_PATH = "system/rosterIndex";
const PRESENT_INDEX_VERSION = 1;
/** at most this many older sign-ups get the two fields per 志工名冊 load (stays well within one commit and the subrequest limit) */
export const STAMP_MAX = 400;

function presentOfYear(ctx: FirestoreContext, year: string) {
  return runQuery(ctx, "registrations", {
    filters: [{ field: "presentYear", op: "EQUAL", value: year }],
    select: ["status", "attendance", "volunteerSub", "serviceHours", "presentKind"], limit: 20000,
  });
}
function addUp(regs: Array<{ fields: Record<string, FsValue> | undefined }>): Map<string, KindTotals> {
  const totals = new Map<string, KindTotals>();
  for (const reg of regs) {
    const values = fromFields(reg.fields);
    // the year field is only an index: the sign-up still has to be active and present
    if (values.status !== "active" || values.attendance !== "present") continue;
    const sub = str(values.volunteerSub);
    totals.set(sub, addPresent(totals.get(sub) ?? emptyTotals(), kindOf(values.presentKind), typeof values.serviceHours === "number" ? values.serviceHours : 0));
  }
  return totals;
}

/**
 * R43: gives present sign-ups marked before R43 their shift's year and task type (up to STAMP_MAX per call; one
 * commit). Returns true once none is left, in the same commit that writes system/rosterIndex. A sign-up whose shift
 * no longer exists gets an empty year, so it is never counted (as before). The values only depend on the shift's start
 * and the task's type, so writing them again is harmless; a sign-up deleted meanwhile fails the commit (tried again).
 */
export async function stampPresentYears(ctx: FirestoreContext): Promise<boolean> {
  const regs = await runQuery(ctx, "registrations", {
    filters: [{ field: "attendance", op: "EQUAL", value: "present" }], select: ["shiftId", "presentYear", "presentKind"], limit: 20000,
  });
  const missing = regs.filter((reg) => { const v = fromFields(reg.fields); return typeof v.presentYear !== "string" || typeof v.presentKind !== "string"; });
  const batch = missing.slice(0, STAMP_MAX);
  const shiftIds = [...new Set(batch.map((reg) => str(fromFields(reg.fields).shiftId)).filter(Boolean))];
  const shifts = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < shiftIds.length; i += 100) {
    const docs = await batchGet(ctx, shiftIds.slice(i, i + 100).map((id) => "shifts/" + id));
    for (const [path, doc] of docs) if (doc.exists) shifts.set(path.slice("shifts/".length), fromFields(doc.fields));
  }
  const taskIds = [...new Set([...shifts.values()].map((shift) => str(shift.taskId)).filter(Boolean))];
  const kinds = new Map<string, ReturnType<typeof kindOf>>();
  for (let i = 0; i < taskIds.length; i += 100) {
    const docs = await batchGet(ctx, taskIds.slice(i, i + 100).map((id) => "tasks/" + id));
    for (const id of taskIds.slice(i, i + 100)) kinds.set(id, kindOf(fromFields(docs.get("tasks/" + id)?.fields).kind));
  }
  const writes: Array<Record<string, unknown>> = batch.map((reg) => {
    const shift = shifts.get(str(fromFields(reg.fields).shiftId));
    const startMs = shift ? Date.parse(str(shift.startAt)) : NaN;
    const presentYear = Number.isNaN(startMs) ? "" : taipeiYearRange(startMs).year;
    return {
      update: { name: docName(ctx, "registrations/" + reg.id), fields: toFields({ presentYear, presentKind: kinds.get(str(shift?.taskId)) ?? "fixed" }) },
      updateMask: { fieldPaths: ["presentYear", "presentKind"] },
      currentDocument: { exists: true },
    };
  });
  const done = missing.length <= STAMP_MAX;
  if (done) writes.push({ update: { name: docName(ctx, PRESENT_INDEX_PATH), fields: toFields({ version: PRESENT_INDEX_VERSION, doneAt: new Date() }) } });
  if (writes.length) await commit(ctx, writes);
  return done;
}

/** The totals as worked out before R43 (only while older sign-ups are still being given their year). */
async function legacyServiceTotals(ctx: FirestoreContext, year: string): Promise<Map<string, KindTotals>> {
  const range = taipeiYearRange();
  if (range.year !== year) return new Map(); // the year turned while this request ran
  const [regs, shifts] = await Promise.all([
    runQuery(ctx, "registrations", { filters: [{ field: "attendance", op: "EQUAL", value: "present" }], select: ["status", "volunteerSub", "serviceHours", "shiftId"], limit: 20000 }),
    runQuery(ctx, "shifts", { filters: [{ field: "startAt", op: "GREATER_THAN_OR_EQUAL", value: range.from }, { field: "startAt", op: "LESS_THAN", value: range.to }], select: ["taskId"], limit: 20000 }),
  ]);
  const taskOfShift = new Map(shifts.map((doc) => [doc.id, str(fromFields(doc.fields).taskId)]));
  // the type of each of this year's tasks (only the ones with present sign-ups are read)
  const used = new Set<string>();
  for (const reg of regs) {
    const values = fromFields(reg.fields);
    const taskId = taskOfShift.get(str(values.shiftId));
    if (values.status === "active" && taskId) used.add(taskId);
  }
  const ids = [...used];
  const kinds = new Map<string, ReturnType<typeof kindOf>>();
  for (let i = 0; i < ids.length; i += 100) {
    const docs = await batchGet(ctx, ids.slice(i, i + 100).map((id) => "tasks/" + id));
    for (const id of ids.slice(i, i + 100)) kinds.set(id, kindOf(fromFields(docs.get("tasks/" + id)?.fields).kind));
  }
  const totals = new Map<string, KindTotals>();
  for (const reg of regs) {
    const values = fromFields(reg.fields);
    const taskId = taskOfShift.get(str(values.shiftId));
    if (values.status !== "active" || !taskId) continue;
    const sub = str(values.volunteerSub);
    totals.set(sub, addPresent(totals.get(sub) ?? emptyTotals(), kinds.get(taskId) ?? "fixed", typeof values.serviceHours === "number" ? values.serviceHours : 0));
  }
  return totals;
}

// R36 (D-077): the totals above read every present registration, a number that only grows (R43: only this year's). They are kept in Workers KV
// for 10 minutes (keyed by a hash of the LINE ID, never the ID itself) and cleared when an admin marks attendance or
// cancels a sign-up (scheduling.ts). KV may take up to a minute to show the clearing in other Cloudflare locations;
// without KV (or when its daily write limit is reached) the totals are read every time, as before.
// R41: "v2" holds [值勤次數, 值勤時數, 課程次數, 訓練時數, 活動次數] (v1 had [次數, 時數] and is no longer read).
const TOTALS_KEY = "roster-totals:v2";
const TOTALS_TTL_SECONDS = 600;
type CachedTotals = Record<string, [number, number, number, number, number]>;
const totalsKey = (sub: string) => keyHash("roster-sub:" + sub);

export async function forgetServiceTotals(env: Env): Promise<void> {
  await kvDelete(env, TOTALS_KEY);
}

async function rosterTotals(env: Env, ctx: FirestoreContext): Promise<(sub: string) => Promise<KindTotals>> {
  const cached = await kvGetJson<CachedTotals>(env, TOTALS_KEY);
  if (cached && typeof cached === "object") {
    return async (sub) => {
      const item = cached[await totalsKey(sub)];
      return Array.isArray(item) && item.length === 5 && item.every((n) => typeof n === "number")
        ? { dutyCount: item[0], dutyHours: item[1], trainingCount: item[2], trainingHours: item[3], eventCount: item[4] } : emptyTotals();
    };
  }
  const totals = await serviceTotals(ctx);
  if (env.VFS_CACHE) {
    const value: CachedTotals = {};
    for (const [sub, t] of totals) value[await totalsKey(sub)] = [t.dutyCount, t.dutyHours, t.trainingCount, t.trainingHours, t.eventCount];
    await kvPutJson(env, TOTALS_KEY, value, TOTALS_TTL_SECONDS);
  }
  return async (sub) => totals.get(sub) ?? emptyTotals();
}

async function listRoster(env: Env, ctx: FirestoreContext, selfSub: string): Promise<Response> {
  const [volunteers, totalOf] = await Promise.all([
    runQuery(ctx, "volunteers", { limit: 5000 }),
    rosterTotals(env, ctx),
  ]);
  // R18: users (LINE name, last login) and admins (to protect super admins) for every volunteer
  const paths = volunteers.flatMap((doc) => ["users/" + doc.id, "admins/" + doc.id]);
  const users = new Map<string, ReturnType<typeof fromFields>>();
  for (let i = 0; i < paths.length; i += 100) {
    const docs = await batchGet(ctx, paths.slice(i, i + 100));
    for (const [path, doc] of docs) if (doc.exists) users.set(path, fromFields(doc.fields));
  }
  const totals = await Promise.all(volunteers.map((doc) => totalOf(doc.id)));
  const items = volunteers.map((doc, index) => {
    const v = fromFields(doc.fields);
    const user = users.get("users/" + doc.id) ?? {};
    const total = totals[index];
    return {
      id: doc.id,
      realName: str(v.realName),
      displayName: str(user.displayName) || str(v.displayName),
      status: v.status === "suspended" ? "suspended" : "active",
      approvedAt: v.approvedAt ?? null,
      // R41: the date shown after 「停權」 (older suspended records; R18 replaced suspending with revoking)
      suspendedAt: v.status === "suspended" ? v.suspendedAt ?? null : null,
      lastLoginAt: user.lastLoginAt ?? null,
      volunteerCode: str(v.volunteerCode),
      autoCode: doc.id.slice(-4).toUpperCase(),
      // R41 (D-082): this year's 值勤 times and hours, 增能課程 hours, 活動 times
      presentCount: total.dutyCount,
      serviceHours: total.dutyHours,
      trainingHours: total.trainingHours,
      trainingCount: total.trainingCount,
      eventCount: total.eventCount,
      isSelf: doc.id === selfSub,
      isSuperAdmin: users.get("admins/" + doc.id)?.role === "super_admin",
    };
  });
  items.sort((a, b) => a.realName.localeCompare(b.realName, "zh-Hant"));
  return json({ items, year: taipeiYearRange().year });
}

// R18 (2026-12-04): "註銷志工資格" replaces suspend in the roster. The volunteer record is removed (the person is
// no longer listed and becomes a plain member again, so they may apply again later) and their application is marked
// "revoked". Admin roles are not touched. Anyone may revoke their own qualification (e.g. a super admin who only
// manages); another super admin's qualification can only be revoked by that super admin. Existing sign-ups stay.
async function revokeVolunteer(ctx: FirestoreContext, actorSub: string, sub: string): Promise<Response> {
  const path = "volunteers/" + sub;
  const [volunteer, admin, application] = await Promise.all([getDocument(ctx, path), getDocument(ctx, "admins/" + sub), getDocument(ctx, "volunteerApplications/" + sub)]);
  if (!volunteer.exists || !volunteer.updateTime) return fail("NOT_FOUND", 404);
  const adminValues = fromFields(admin.fields);
  // same rule as the admin settings (admins.ts): a super admin record is never changed by someone else
  if (sub !== actorSub && admin.exists && adminValues.role === "super_admin") return fail("CANNOT_CHANGE_SUPER_ADMIN", 403);
  const now = new Date();
  const writes: Array<Record<string, unknown>> = [{ delete: docName(ctx, path), currentDocument: { updateTime: volunteer.updateTime } }];
  if (application.exists && application.updateTime) {
    const fields = { status: "revoked", revokedAt: now, revokedBy: actorSub, updatedAt: now };
    writes.push({
      update: { name: docName(ctx, "volunteerApplications/" + sub), fields: toFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) },
      currentDocument: { updateTime: application.updateTime },
    });
  }
  writes.push(auditWrite(ctx, actorSub, "volunteer_revoke", path, now));
  try {
    await commit(ctx, writes);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("VOLUNTEER_CHANGED", 409);
    throw error;
  }
  return json({ ok: true, status: "revoked" });
}

/**
 * R42 (D-083): every change of a volunteer number also writes this one document, with its update time as a precondition,
 * so two admins giving the same number to two volunteers at the same moment cannot both succeed (the second one reads
 * again and finds the number taken). It holds only the time of the last change.
 */
export const CODE_LOCK_PATH = "system/volunteerCodeLock";
const CODE_ATTEMPTS = 3;

async function changeVolunteer(
  ctx: FirestoreContext, actorSub: string, sub: string, action: "suspend" | "restore" | "rename" | "code", body: Record<string, unknown>,
): Promise<Response> {
  if ((action === "suspend" || action === "restore") && sub === actorSub) return fail("CANNOT_CHANGE_SELF", 409);
  const attempts = action === "code" ? CODE_ATTEMPTS : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const outcome = await changeVolunteerOnce(ctx, actorSub, sub, action, body);
    if (outcome !== "conflict") return outcome;
  }
  return fail("VOLUNTEER_CHANGED", 409);
}

async function changeVolunteerOnce(
  ctx: FirestoreContext, actorSub: string, sub: string, action: "suspend" | "restore" | "rename" | "code", body: Record<string, unknown>,
): Promise<Response | "conflict"> {
  const path = "volunteers/" + sub;
  const doc = await getDocument(ctx, path);
  if (!doc.exists || !doc.updateTime) return fail("NOT_FOUND", 404);
  const current = fromFields(doc.fields);
  const now = new Date();
  let fields: Record<string, string | Date | null>;
  let auditAction: string;
  let lockWrite: Record<string, unknown> | null = null;
  if (action === "rename") {
    const realName = cleanText(body.realName, 30, true);
    if (realName === null) return fail("INVALID_REAL_NAME", 400);
    fields = { realName, updatedAt: now };
    auditAction = "volunteer_rename";
  } else if (action === "code") {
    if (typeof body.volunteerCode !== "string") return fail("INVALID_VOLUNTEER_CODE", 400);
    const volunteerCode = body.volunteerCode.trim().toUpperCase();
    if (volunteerCode !== "" && !CODE_PATTERN.test(volunteerCode)) return fail("INVALID_VOLUNTEER_CODE", 400);
    // the lock is read before looking for the number, so a change committed in between makes our commit fail
    const lock = await getDocument(ctx, CODE_LOCK_PATH);
    if (volunteerCode !== "") {
      const same = await runQuery(ctx, "volunteers", { filters: [{ field: "volunteerCode", op: "EQUAL", value: volunteerCode }], limit: 5 });
      if (same.some((other) => other.id !== sub)) return fail("VOLUNTEER_CODE_TAKEN", 409);
    }
    fields = { volunteerCode, updatedAt: now };
    auditAction = "volunteer_code";
    lockWrite = {
      update: { name: docName(ctx, CODE_LOCK_PATH), fields: toFields({ updatedAt: now }) },
      currentDocument: lock.exists && lock.updateTime ? { updateTime: lock.updateTime } : { exists: false },
    };
  } else if (action === "suspend") {
    if (current.status !== "active") return fail("NOT_ACTIVE", 409);
    fields = { status: "suspended", suspendedAt: now, suspendedBy: actorSub, updatedAt: now };
    auditAction = "volunteer_suspend";
  } else {
    if (current.status !== "suspended") return fail("NOT_SUSPENDED", 409);
    fields = { status: "active", restoredAt: now, restoredBy: actorSub, updatedAt: now };
    auditAction = "volunteer_restore";
  }
  try {
    await commit(ctx, [
      {
        update: { name: docName(ctx, path), fields: toFields(fields) },
        updateMask: { fieldPaths: Object.keys(fields) },
        currentDocument: { updateTime: doc.updateTime },
      },
      ...(lockWrite ? [lockWrite] : []),
      auditWrite(ctx, actorSub, auditAction, path, now),
    ]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS" || error.status === 409)) return "conflict";
    throw error;
  }
  return json({ ok: true, status: action === "suspend" ? "suspended" : action === "restore" ? "active" : current.status, volunteerCode: fields.volunteerCode ?? undefined });
}

export async function handleRosterRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/api/admin/volunteer-roster" && !path.startsWith("/api/admin/volunteer-roster/")) return null;
  const isList = path === "/api/admin/volunteer-roster";
  const match = path.match(/^\/api\/admin\/volunteer-roster\/([^/]+)\/(suspend|restore|rename|code|revoke)$/);
  if (!isList && !match) return fail("NOT_FOUND", 404);
  if (match && !SUB_PATTERN.test(match[1])) return fail("NOT_FOUND", 404);
  if (request.method !== (isList ? "GET" : "POST")) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (isList) return await listRoster(env, ctx, caller.userSub);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (match![2] === "revoke") return await revokeVolunteer(ctx, caller.userSub, match![1]);
    return await changeVolunteer(ctx, caller.userSub, match![1], match![2] as "suspend" | "restore" | "rename" | "code", body);
  } catch {
    return fail("ROSTER_INTERNAL_ERROR", 500);
  }
}
