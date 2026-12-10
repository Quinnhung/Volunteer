import type { Env } from "./env";
import type { FirestoreContext, FsValue } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, cleanText, docName, fail, getCaller, json, readJson } from "./access";
import { forgetServiceTotals } from "./roster";
import { MAX_HOURS, REQUEST_PEOPLE, REQUEST_SHIFTS, parseDate, startMs, taskKey, yearOf } from "../src/backfill";
import { kindOf } from "../src/taskKinds";

// R39 (2026-12-10, D-080): 補登服務紀錄 — past service pasted from a spreadsheet (one row per person per shift; the page
// checks and groups it with src/backfill.ts). Off unless a super admin turns it on in 系統設定; while on, admins see the
// tool at the top of 任務管理.
//
// - GET  /api/admin/backfill          admins: { enabled, updatedAt }
// - POST /api/admin/backfill/switch   super admin: { enabled } — turns the tool on or off (audit backfill_open/close)
// - GET  /api/admin/backfill/people   admins, while on: volunteers' LINE sub, name, number and status, to match rows
// - POST /api/admin/backfill/rows     admins, while on: { shifts: [{ title, location, date, time, people: [{ sub, hours }] }] }
//                                     at most REQUEST_SHIFTS shifts and REQUEST_PEOPLE people per request
//
// Every activity becomes one task per year — published, like any task whose shifts are over (R39-1: not closed, so it is
// not shown as 已封存; volunteers never see it because its shifts have ended, and attendance is already marked), every
// 日期＋開始時間 one shift, every row a sign-up marked present with its hours. Task and shift IDs come from the year,
// activity name, date and time, so pasting the same rows again (or a longer list later) adds only what is new: a person
// already on that shift is skipped — also when an admin has since cancelled or changed that sign-up.

export const SWITCH_PATH = "system/serviceImport";
const SUB = /^[A-Za-z0-9_-]{1,128}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HOUR_MS = 3600_000;
const READ_CHUNK = 300;

/** A 20-character document ID (the same pattern as random IDs) that is always the same for the same parts. */
export async function stableId(...parts: string[]): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("vfs-backfill\u0000" + parts.join("\u0000"))));
  let out = "";
  for (let i = 0; i < 20; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}
export const taskIdFor = (title: string, date: string) => stableId("task", taskKey(title, date));
export const shiftIdFor = (taskId: string, date: string, time: string) => stableId("shift", taskId, date, time);

type Doc = { exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string };
async function readMany(ctx: FirestoreContext, paths: string[]): Promise<Map<string, Doc>> {
  const chunks: string[][] = [];
  for (let i = 0; i < paths.length; i += READ_CHUNK) chunks.push(paths.slice(i, i + READ_CHUNK));
  const maps = await Promise.all(chunks.map((chunk) => batchGet(ctx, chunk)));
  const out = new Map<string, Doc>();
  for (const map of maps) for (const [key, value] of map) out.set(key, value as Doc);
  return out;
}
const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const ms = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null);
function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

async function status(ctx: FirestoreContext): Promise<Response> {
  const values = fromFields((await getDocument(ctx, SWITCH_PATH)).fields);
  return json({ enabled: values.enabled === true, updatedAt: values.updatedAt ?? null });
}

async function setSwitch(ctx: FirestoreContext, who: string, body: Record<string, unknown>, now: Date): Promise<Response> {
  if (typeof body.enabled !== "boolean") return fail("INVALID_SWITCH", 400);
  await commit(ctx, [
    { update: { name: docName(ctx, SWITCH_PATH), fields: toFields({ enabled: body.enabled, updatedAt: now, updatedBy: who }) } },
    auditWrite(ctx, who, body.enabled ? "backfill_open" : "backfill_close", SWITCH_PATH, now),
  ]);
  return json({ enabled: body.enabled, updatedAt: now.toISOString() });
}

async function enabled(ctx: FirestoreContext): Promise<boolean> {
  return fromFields((await getDocument(ctx, SWITCH_PATH)).fields).enabled === true;
}

async function people(ctx: FirestoreContext): Promise<Response> {
  if (!(await enabled(ctx))) return fail("BACKFILL_DISABLED", 403);
  const docs = await runQuery(ctx, "volunteers", { select: ["realName", "volunteerCode", "status"], limit: 5000 });
  const items = docs.map((doc) => {
    const v = fromFields(doc.fields);
    return { sub: doc.id, name: str(v.realName), code: str(v.volunteerCode), status: str(v.status) };
  }).sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  return json({ items });
}

type Entry = { title: string; location: string; date: string; time: string; startMs: number; people: Map<string, number>; taskId: string; shiftId: string };
type Skip = { title: string; date: string; time: string; sub: string; reason: string };

/** Checks what the page sent (the same rules as src/backfill.ts) and merges repeated shifts. */
async function entriesOf(body: Record<string, unknown>, nowMs: number): Promise<Entry[] | Response> {
  const shifts = body.shifts;
  if (!Array.isArray(shifts) || shifts.length === 0 || shifts.length > REQUEST_SHIFTS) return fail("BACKFILL_INVALID", 400, { max: REQUEST_SHIFTS });
  const entries = new Map<string, Entry>();
  let count = 0;
  for (const raw of shifts) {
    if (!raw || typeof raw !== "object") return fail("BACKFILL_INVALID", 400);
    const item = raw as Record<string, unknown>;
    const title = cleanText(item.title, 60, true);
    const location = cleanText(item.location ?? "", 100, false);
    const date = str(item.date), time = str(item.time);
    if (title === null || title === "" || location === null) return fail("BACKFILL_INVALID", 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || parseDate(date) !== date || !/^([01]\d|2[0-3]):(00|30)$/.test(time)) return fail("BACKFILL_INVALID", 400);
    const start = startMs(date, time);
    if (start > nowMs) return fail("BACKFILL_NOT_STARTED", 400);
    if (!Array.isArray(item.people) || item.people.length === 0) return fail("BACKFILL_INVALID", 400);
    const taskId = await taskIdFor(title, date);
    const shiftId = await shiftIdFor(taskId, date, time);
    const entry = entries.get(shiftId) ?? { title, location, date, time, startMs: start, people: new Map<string, number>(), taskId, shiftId };
    if (!entry.location && location) entry.location = location;
    for (const person of item.people as unknown[]) {
      const p = (person ?? {}) as Record<string, unknown>;
      const sub = str(p.sub), hours = p.hours;
      if (!SUB.test(sub) || typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > MAX_HOURS) return fail("BACKFILL_INVALID", 400);
      if (entry.people.has(sub)) return fail("BACKFILL_DUPLICATE", 400);
      entry.people.set(sub, hours);
      count += 1;
    }
    entries.set(shiftId, entry);
  }
  if (count > REQUEST_PEOPLE) return fail("BACKFILL_INVALID", 400, { max: REQUEST_PEOPLE });
  return [...entries.values()];
}

async function addRows(env: Env, ctx: FirestoreContext, who: string, body: Record<string, unknown>, now: Date): Promise<Response> {
  const entries = await entriesOf(body, now.getTime());
  if (entries instanceof Response) return entries;
  const subs = [...new Set(entries.flatMap((e) => [...e.people.keys()]))];
  const taskIds = [...new Set(entries.map((e) => e.taskId))];
  const regPaths = entries.flatMap((e) => [...e.people.keys()].map((sub) => "registrations/" + e.shiftId + "__" + sub));
  const docs = await readMany(ctx, [SWITCH_PATH, ...taskIds.map((id) => "tasks/" + id), ...entries.map((e) => "shifts/" + e.shiftId),
    ...regPaths, ...subs.map((sub) => "volunteers/" + sub)]);
  if (fromFields(docs.get(SWITCH_PATH)?.fields).enabled !== true) return fail("BACKFILL_DISABLED", 403);

  const writes: Array<Record<string, unknown>> = [];
  const skipped: Skip[] = [];
  const periods = new Map<string, { first: number; last: number; newShifts: number; location: string; title: string; year: string }>();
  let added = 0, hoursAdded = 0, shiftsCreated = 0, shiftsUpdated = 0;
  for (const entry of entries) {
    const shiftDoc = docs.get("shifts/" + entry.shiftId);
    const shift = fromFields(shiftDoc?.fields);
    const skip = (sub: string, reason: string) => skipped.push({ title: entry.title, date: entry.date, time: entry.time, sub, reason });
    if (shiftDoc?.exists && (shift.status === "cancelled" || str(shift.taskId) !== entry.taskId)) {
      for (const sub of entry.people.keys()) skip(sub, "SHIFT_CANCELLED");
      continue;
    }
    const newPeople: Array<[string, number, string]> = [];
    for (const [sub, hours] of entry.people) {
      const volunteer = docs.get("volunteers/" + sub);
      if (!volunteer?.exists) { skip(sub, "NOT_VOLUNTEER"); continue; }
      if (docs.get("registrations/" + entry.shiftId + "__" + sub)?.exists) { skip(sub, "ALREADY_RECORDED"); continue; }
      newPeople.push([sub, hours, str(fromFields(volunteer.fields).realName)]);
    }
    if (newPeople.length === 0) continue;
    const longest = Math.max(...newPeople.map(([, hours]) => hours), shiftDoc?.exists ? num(shift.durationHours) : 0);
    const startAt = new Date(entry.startMs);
    const endAt = new Date(entry.startMs + longest * HOUR_MS);
    if (!shiftDoc?.exists) {
      writes.push({
        update: {
          name: docName(ctx, "shifts/" + entry.shiftId),
          fields: toFields({
            taskId: entry.taskId, startAt, endAt, durationHours: longest, durationMaxHours: null,
            capacity: newPeople.length, registeredCount: newPeople.length, waitlistCount: 0, status: "open",
            location: entry.location, note: "", signupOpensAt: null, signupClosesAt: null,
            createdBy: who, createdAt: now, updatedAt: now, imported: true,
          }),
        },
        currentDocument: { exists: false },
      });
      shiftsCreated += 1;
    } else {
      const registered = num(shift.registeredCount) + newPeople.length;
      const fields = { registeredCount: registered, capacity: Math.max(num(shift.capacity), registered), durationHours: longest, endAt, updatedAt: now };
      writes.push({
        update: { name: docName(ctx, "shifts/" + entry.shiftId), fields: toFields(fields) },
        updateMask: { fieldPaths: Object.keys(fields) },
        currentDocument: { updateTime: shiftDoc.updateTime },
      });
      shiftsUpdated += 1;
    }
    for (const [sub, hours, realName] of newPeople) {
      writes.push({
        update: {
          name: docName(ctx, "registrations/" + entry.shiftId + "__" + sub),
          fields: toFields({
            shiftId: entry.shiftId, taskId: entry.taskId, volunteerSub: sub, realName, status: "active", source: "import",
            registeredAt: startAt, waitlistedAt: null, cancelledAt: null, managedBy: who, updatedAt: now,
            attendance: "present", serviceHours: hours, attendanceBy: who, attendanceAt: now,
            // R43 (D-084): the year of the shift (the date is Taiwan time) and the task's type, for 志工名冊 (roster.ts)
            presentYear: yearOf(entry.date), presentKind: kindOf(fromFields(docs.get("tasks/" + entry.taskId)?.fields).kind),
          }),
        },
        currentDocument: { exists: false },
      });
      added += 1;
      hoursAdded += hours;
    }
    const period = periods.get(entry.taskId) ?? { first: entry.startMs, last: endAt.getTime(), newShifts: 0, location: entry.location, title: entry.title, year: yearOf(entry.date) };
    period.first = Math.min(period.first, entry.startMs);
    period.last = Math.max(period.last, endAt.getTime());
    if (!shiftDoc?.exists) period.newShifts += 1;
    if (!period.location && entry.location) period.location = entry.location;
    periods.set(entry.taskId, period);
  }

  for (const [taskId, period] of periods) {
    const taskDoc = docs.get("tasks/" + taskId);
    if (!taskDoc?.exists) {
      writes.push({
        update: {
          name: docName(ctx, "tasks/" + taskId),
          fields: toFields({
            title: period.title, description: "", location: period.location, status: "published", kind: "fixed",
            createdBy: who, createdAt: now, updatedAt: now, publishedAt: now, imported: true, year: period.year,
            firstShiftAt: new Date(period.first), lastShiftEndAt: new Date(period.last), shiftCount: period.newShifts, periodStoredAt: now,
          }),
        },
        currentDocument: { exists: false },
      });
    } else {
      const task = fromFields(taskDoc.fields);
      const first = ms(task.firstShiftAt), last = ms(task.lastShiftEndAt);
      const fields = {
        firstShiftAt: new Date(first === null ? period.first : Math.min(first, period.first)),
        lastShiftEndAt: new Date(last === null ? period.last : Math.max(last, period.last)),
        shiftCount: num(task.shiftCount) + period.newShifts, periodStoredAt: now, updatedAt: now,
      };
      writes.push({
        update: { name: docName(ctx, "tasks/" + taskId), fields: toFields(fields) },
        updateMask: { fieldPaths: Object.keys(fields) },
        currentDocument: { updateTime: taskDoc.updateTime },
      });
    }
  }
  const tasksCreated = [...periods.keys()].filter((id) => !docs.get("tasks/" + id)?.exists).length;
  if (added > 0) {
    writes.push({
      update: {
        name: docName(ctx, "auditLogs/" + randomId()),
        fields: toFields({ action: "service_import", actorSub: who, target: SWITCH_PATH, createdAt: now,
          targetName: "新增 " + added + " 人次、" + hoursAdded + " 小時（" + shiftsCreated + " 個新班次）" }),
      },
      currentDocument: { exists: false },
    });
    await commit(ctx, writes);
    await forgetServiceTotals(env); // 志工名冊 totals (R36 cache) include the new hours at once
  }
  return json({ added, hours: hoursAdded, tasksCreated, shiftsCreated, shiftsUpdated, skipped });
}

export async function handleBackfillRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/api/admin/backfill" && !path.startsWith("/api/admin/backfill/")) return null;
  const route = ({ "/api/admin/backfill": "status", "/api/admin/backfill/switch": "switch", "/api/admin/backfill/people": "people",
    "/api/admin/backfill/rows": "rows" } as Record<string, string>)[path];
  if (!route) return fail("NOT_FOUND", 404);
  if (request.method !== (route === "status" || route === "people" ? "GET" : "POST")) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (route === "status") return await status(ctx);
    if (route === "people") return await people(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    const now = new Date();
    if (route === "switch") {
      if (caller.adminRole !== "super_admin") return fail("FORBIDDEN", 403);
      return await setSwitch(ctx, caller.userSub, body, now);
    }
    return await addRows(env, ctx, caller.userSub, body, now);
  } catch (error) {
    // the same rows sent twice at once, or an admin changing the same shift: the page asks again
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS" || error.status === 409)) {
      return fail("BUSY_TRY_AGAIN", 409);
    }
    return fail("BACKFILL_INTERNAL_ERROR", 500);
  }
}
