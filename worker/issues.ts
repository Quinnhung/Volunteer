import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { allowAnonymous } from "./rateLimit";
import { auditWrite, checkWrite, cleanText, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { ANONYMOUS_BODY_LIMIT } from "./body";

// R17 (2026-12-04): "問題回報" — anyone (logged in or not) can send a problem report from the page footer.
// Reports are stored in Firestore (no e-mail yet, by the owner's choice) and listed for the super admin in
// 系統設定. Abuse limits: same-origin requests only, a hidden honeypot field, and at most 5 reports per hour
// from one network address (kept only as an HMAC hash) plus 200 per day in total.

export const ISSUE_CATEGORIES = ["login", "shift", "photo", "ui", "other"] as const;
const ID_PATTERN = /^[A-Za-z0-9]{20}$/;
const PER_SOURCE_PER_HOUR = 5;
const PER_DAY_TOTAL = 200;

const encoder = new TextEncoder();
async function sourceHash(env: Env, ip: string): Promise<string> {
  const secret = env.SESSION_HASH_SECRET;
  if (!secret || secret.length < 32) throw new Error("SESSION_NOT_CONFIGURED");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode("issue-source:" + ip)));
  return Array.from(signature.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}
function taipeiDate(time: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date(time));
}

/** Counter document write that checks nobody else changed it in between (one retry happens in the caller). */
function counterWrite(ctx: FirestoreContext, path: string, doc: { exists: boolean; updateTime?: string }, fields: Record<string, unknown>) {
  return {
    update: { name: docName(ctx, path), fields: toFields(fields as Record<string, string | number | Date>) },
    currentDocument: doc.exists && doc.updateTime ? { updateTime: doc.updateTime } : { exists: false },
  };
}

async function submit(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("Origin") !== url.origin) return fail("ORIGIN_MISMATCH", 403);
  // R36: a first, approximate limit kept in memory, so a flood is stopped before the counters below are read
  if (!allowAnonymous(request, "issue")) return fail("TOO_MANY_REPORTS", 429);
  const body = await readJson(request, ANONYMOUS_BODY_LIMIT);
  if (!body) return fail("INVALID_JSON", 400);
  // bots fill every field; people never see this one
  if (typeof body.website === "string" && body.website.trim() !== "") return json({ ok: true }, 201);
  const category = typeof body.category === "string" && (ISSUE_CATEGORIES as readonly string[]).includes(body.category) ? body.category : null;
  if (!category) return fail("INVALID_ISSUE_CATEGORY", 400);
  const message = cleanText(body.message, 2000, true, true);
  if (message === null || Array.from(message).length < 5) return fail("INVALID_ISSUE_MESSAGE", 400);
  const contact = cleanText(body.contact ?? "", 100, false);
  if (contact === null) return fail("INVALID_ISSUE_CONTACT", 400);
  const page = cleanText(body.page ?? "", 200, false) ?? "";
  const userAgent = (request.headers.get("User-Agent") ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 300);

  const ctx = await getFirestoreContext(env);
  const caller = await getCaller(request, env, ctx);
  const now = new Date();
  // stored as text (not a timestamp) so the comparison below is exact
  const hourStart = new Date(Math.floor(now.getTime() / 3600000) * 3600000);
  const sourcePath = "issueReportLimits/" + (await sourceHash(env, request.headers.get("CF-Connecting-IP") ?? "unknown"));
  const dayPath = "issueReportLimits/day-" + taipeiDate(now.getTime());

  for (let attempt = 0; attempt < 2; attempt++) {
    const [source, day] = await Promise.all([getDocument(ctx, sourcePath), getDocument(ctx, dayPath)]);
    const sourceValues = fromFields(source.fields);
    const sameHour = source.exists && sourceValues.windowStart === hourStart.toISOString();
    const sourceCount = sameHour && typeof sourceValues.count === "number" ? sourceValues.count : 0;
    const dayCount = day.exists && typeof fromFields(day.fields).count === "number" ? fromFields(day.fields).count as number : 0;
    if (sourceCount >= PER_SOURCE_PER_HOUR || dayCount >= PER_DAY_TOTAL) return fail("TOO_MANY_REPORTS", 429);
    const id = randomId();
    const report: Record<string, string | Date | null> = {
      category, message, contact, page, userAgent, status: "new", createdAt: now,
      reporterSub: caller?.userSub ?? null, reporterName: caller ? caller.realName || caller.displayName : "",
    };
    try {
      await commit(ctx, [
        { update: { name: docName(ctx, "issueReports/" + id), fields: toFields(report) }, currentDocument: { exists: false } },
        counterWrite(ctx, sourcePath, source, { windowStart: hourStart.toISOString(), count: sourceCount + 1, updatedAt: now }),
        counterWrite(ctx, dayPath, day, { count: dayCount + 1, updatedAt: now }),
      ]);
      return json({ ok: true, id }, 201);
    } catch (error) {
      const conflict = error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS" || error.status === 409);
      if (!conflict || attempt === 1) throw error;
    }
  }
  return fail("BUSY_TRY_AGAIN", 503);
}

function view(id: string, v: ReturnType<typeof fromFields>) {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    id, category: text(v.category), message: text(v.message), contact: text(v.contact), page: text(v.page), userAgent: text(v.userAgent),
    status: v.status === "done" ? "done" : "new", createdAt: v.createdAt ?? null, handledAt: v.handledAt ?? null,
    reporterName: text(v.reporterName), loggedIn: typeof v.reporterSub === "string" && v.reporterSub !== "",
  };
}

async function list(ctx: FirestoreContext, url: URL): Promise<Response> {
  const status = url.searchParams.get("status") ?? "all";
  if (!["new", "done", "all"].includes(status)) return fail("INVALID_STATUS", 400);
  const docs = await runQuery(ctx, "issueReports", { limit: 1000 });
  const all = docs.map((doc) => view(doc.id, fromFields(doc.fields)));
  const items = all.filter((item) => status === "all" || item.status === status)
    .sort((a, b) => (Date.parse(String(b.createdAt ?? "")) || 0) - (Date.parse(String(a.createdAt ?? "")) || 0));
  return json({ items: items.slice(0, 300), newCount: all.filter((item) => item.status === "new").length });
}

async function setStatus(ctx: FirestoreContext, actor: string, id: string, body: Record<string, unknown>): Promise<Response> {
  if (body.status !== "new" && body.status !== "done") return fail("INVALID_STATUS", 400);
  const path = "issueReports/" + id;
  const doc = await getDocument(ctx, path);
  if (!doc.exists || !doc.updateTime) return fail("NOT_FOUND", 404);
  const now = new Date();
  const fields = body.status === "done" ? { status: "done", handledAt: now, handledBy: actor } : { status: "new", handledAt: null, handledBy: null };
  try {
    await commit(ctx, [
      { update: { name: docName(ctx, path), fields: toFields(fields) }, updateMask: { fieldPaths: Object.keys(fields) }, currentDocument: { updateTime: doc.updateTime } },
      auditWrite(ctx, actor, "issue_report_status", path, now),
    ]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("ISSUE_REPORT_CHANGED", 409);
    throw error;
  }
  return json({ ok: true });
}

// R18: delete a report for good (the super admin confirms once in the browser first)
async function removeReport(ctx: FirestoreContext, actor: string, id: string): Promise<Response> {
  const path = "issueReports/" + id;
  const doc = await getDocument(ctx, path);
  if (!doc.exists || !doc.updateTime) return fail("NOT_FOUND", 404);
  const now = new Date();
  try {
    await commit(ctx, [
      { delete: docName(ctx, path), currentDocument: { updateTime: doc.updateTime } },
      auditWrite(ctx, actor, "issue_report_delete", path, now),
    ]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("ISSUE_REPORT_CHANGED", 409);
    throw error;
  }
  return json({ ok: true });
}

export async function handleIssueRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/issue-reports") {
    if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
    try { return await submit(request, env, url); } catch { return fail("ISSUE_INTERNAL_ERROR", 500); }
  }
  if (path !== "/api/admin/issue-reports" && !path.startsWith("/api/admin/issue-reports/")) return null;
  const match = path.match(/^\/api\/admin\/issue-reports\/([^/]+?)(\/delete)?$/);
  if (path !== "/api/admin/issue-reports" && (!match || !ID_PATTERN.test(match[1]))) return fail("NOT_FOUND", 404);
  if (!match && request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
  if (match && request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (caller.adminRole !== "super_admin") return fail("FORBIDDEN", 403);
    if (!match) return await list(ctx, url);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    if (match[2]) return await removeReport(ctx, caller.userSub, match[1]);
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    return await setStatus(ctx, caller.userSub, match[1], body);
  } catch {
    return fail("ISSUE_INTERNAL_ERROR", 500);
  }
}
