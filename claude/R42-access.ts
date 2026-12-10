import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { batchGet, fromFields, toFields } from "./firestore";
import { readSession, verifyCsrf } from "./session";
import { JSON_BODY_LIMIT, readLimitedText } from "./body";

// Shared helpers for the R13 modules (volunteer roster, announcements, Google Sheets export).

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export type Caller = {
  userSub: string;
  sessionHash: string;
  adminRole: "super_admin" | "admin" | null;
  volunteerStatus: "active" | "suspended" | null;
  /** R14: name and short code used to mark who uploaded a photo */
  realName: string;
  displayName: string;
  volunteerCode: string;
};

/** Short code put at the end of uploaded file names: the volunteer number if set, otherwise the last 4 characters of the LINE ID. */
export function uploaderCode(caller: Pick<Caller, "userSub" | "volunteerCode">): string {
  return caller.volunteerCode || caller.userSub.slice(-4).toUpperCase();
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

export function fail(error: string, status: number, extra: Record<string, unknown> = {}): Response {
  return json({ error, ...extra }, status);
}

export function docName(ctx: FirestoreContext, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}

export function randomId(length = 20): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

/** Trimmed text without control characters (line breaks allowed only when multiline). null = invalid. */
export function cleanText(value: unknown, max: number, required: boolean, multiline = false): string | null {
  if (value === undefined || value === null) return required ? null : "";
  if (typeof value !== "string") return null;
  const forbidden = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (forbidden.test(value)) return null;
  const text = value.trim();
  const length = Array.from(text).length;
  if (required && length === 0) return null;
  return length <= max ? text : null;
}

/** R42: at most `limit` bytes are read (null when the body is larger; index.ts already refused a larger Content-Length). */
export async function readJson(request: Request, limit = JSON_BODY_LIMIT): Promise<Record<string, unknown> | null> {
  const raw = await readLimitedText(request, limit);
  if (raw === null) return null;
  if (raw.trim() === "") return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function auditWrite(ctx: FirestoreContext, actorSub: string, action: string, target: string, now: Date): Record<string, unknown> {
  return {
    update: { name: docName(ctx, "auditLogs/" + randomId()), fields: toFields({ action, actorSub, target, createdAt: now }) },
    currentDocument: { exists: false },
  };
}

/** Signed-in user with their current admin role and volunteer status, or null when not signed in. */
export async function getCaller(request: Request, env: Env, ctx: FirestoreContext): Promise<Caller | null> {
  const session = await readSession(request, env, ctx);
  if (!session) return null;
  const adminPath = "admins/" + session.userSub;
  const volunteerPath = "volunteers/" + session.userSub;
  const userPath = "users/" + session.userSub;
  const docs = await batchGet(ctx, [adminPath, volunteerPath, userPath]);
  const admin = fromFields(docs.get(adminPath)?.fields);
  const volunteer = fromFields(docs.get(volunteerPath)?.fields);
  const user = fromFields(docs.get(userPath)?.fields);
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const adminRole = docs.get(adminPath)?.exists && admin.status === "active" && (admin.role === "super_admin" || admin.role === "admin")
    ? admin.role : null;
  const volunteerStatus = docs.get(volunteerPath)?.exists && (volunteer.status === "active" || volunteer.status === "suspended")
    ? volunteer.status : null;
  return {
    userSub: session.userSub, sessionHash: session.sessionHash, adminRole, volunteerStatus,
    realName: text(volunteer.realName), displayName: text(user.displayName) || text(volunteer.displayName), volunteerCode: text(volunteer.volunteerCode),
  };
}

/** Origin and CSRF checks for state-changing requests. Returns an error response, or null when allowed. */
export async function checkWrite(request: Request, env: Env, url: URL, caller: Caller): Promise<Response | null> {
  if (request.headers.get("Origin") !== url.origin) return fail("ORIGIN_MISMATCH", 403);
  if (!(await verifyCsrf(env, caller.sessionHash, request.headers.get("X-CSRF-Token")))) return fail("CSRF_INVALID", 403);
  return null;
}
