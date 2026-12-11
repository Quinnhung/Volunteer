import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import type { FsValue } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { SETTINGS_PATH, gateClosedOf } from "./siteSettings";
import { signValue, verifySigned } from "./session";
import { allowAnonymous } from "./rateLimit";
import { ANONYMOUS_BODY_LIMIT } from "./body";

// R32 (2026-12-08, D-073): member gate and one-time invitation links.
// - The gate (system/siteSettings memberGate, switched in worker/siteSettings.ts) is checked when someone logs in with
//   LINE. While it is closed only members may log in: active admins, volunteers, people whose application is waiting
//   for review, and people holding a usable invitation. Everyone else is sent back to the home page without a session,
//   and nothing is stored about them.
// - An invitation is a random token (32 bytes) shown once to the admin who made it, as a link "/?invite=<token>".
//   Only its SHA-256 is stored (invites/{hash}); the token itself never reaches the database or the logs.
//   Checking a link (the home page, LINE's link preview) never uses it up: only finishing the LINE login does.
// - role "admin" (super admin only): logging in with it makes the person an admin at once (with the title chosen).
// - role "volunteer" (any admin): logging in ties the invitation to that LINE account ("bound", and users/{sub}
//   inviteHash points at it); when that person sends the application form it is approved at once and the invitation
//   is used up. A bound invitation does not expire.
// - Valid for 24, 48 or 72 hours, once, and can be withdrawn while unused or bound.

/** R36 (D-077): 32 random characters + "." + 22-character signature (codes made before R36 no longer work) */
export const INVITE_TOKEN = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22}$/;
const INVITE_PURPOSE = "invite";
const HASH_ID = /^[0-9a-f]{64}$/;
export const INVITE_HOURS = [24, 48, 72] as const;
const NOTE_MAX = 30;
const TITLE_MAX = 20;
/** Used, withdrawn or expired invitations stay in the list this long. */
const LIST_DAYS = 30;
const LIST_MAX = 100;

type Values = ReturnType<typeof fromFields>;
type Doc = { exists: boolean; fields: Parameters<typeof fromFields>[0]; updateTime?: string };
export type InviteRole = "admin" | "volunteer";
export type InviteState = "active" | "bound" | "used" | "revoked" | "expired";

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Document ID of an invitation: SHA-256 of the token, in hex. */
export async function inviteHash(token: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

async function newToken(env: Env): Promise<string> {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return signValue(env, INVITE_PURPOSE, btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

/** R36: the code has the right form and was signed by this site (checked before anything is read). */
export async function inviteTokenValid(env: Env, token: unknown): Promise<boolean> {
  return typeof token === "string" && INVITE_TOKEN.test(token) && (await verifySigned(env, INVITE_PURPOSE, token)) !== null;
}

const ms = (value: unknown) => (typeof value === "string" ? Date.parse(value) : NaN);
const str = (value: unknown) => (typeof value === "string" ? value : "");

export function inviteState(values: Values, now: Date): InviteState {
  if (values.status === "used") return "used";
  if (values.status === "revoked") return "revoked";
  if (values.status === "bound") return "bound";
  return ms(values.expiresAt) > now.getTime() ? "active" : "expired";
}

const roleOf = (values: Values): InviteRole => (values.role === "admin" ? "admin" : "volunteer");
const roleText = (values: Values) => (roleOf(values) === "admin" ? "管理員" + (str(values.title) ? "（" + str(values.title) + "）" : "") : "志工");
const precondition = (doc: Doc) => (doc.updateTime ? { updateTime: doc.updateTime } : { exists: true });

function audit(ctx: FirestoreContext, actorSub: string, action: string, hash: string, targetName: string, now: Date): Record<string, unknown> {
  return {
    update: { name: docName(ctx, "auditLogs/" + randomId()), fields: toFields({ action, actorSub, target: "invites/" + hash, targetName, createdAt: now }) },
    currentDocument: { exists: false },
  };
}

function isConflict(error: unknown): boolean {
  return error instanceof FirestoreError &&
    (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS" || error.grpcStatus === "NOT_FOUND" || error.status === 409);
}

// ---------------------------------------------------------------- login (called from worker/index.ts)

/** Documents the login needs besides users/{sub}; read together in one request. */
export function loginPaths(sub: string, hash: string | null): string[] {
  const paths = [SETTINGS_PATH, "admins/" + sub, "volunteers/" + sub, "volunteerApplications/" + sub];
  if (hash) paths.push("invites/" + hash);
  return paths;
}

export type LoginDecision = {
  /** false = the gate is closed and this person is neither a member nor invited: no session */
  allowed: boolean;
  /** what happened to the invitation, shown on the page after login ("?joined=") */
  joined: "admin" | "volunteer" | "already" | "invalid" | null;
  /** writes that use the invitation, committed together with the session */
  writes: Array<Record<string, unknown>>;
  /** extra fields for users/{sub} (the bound volunteer invitation) */
  userFields: Record<string, string>;
};

/** Decides whether this LINE account may log in now, and what the invitation (if any) does. */
export function decideLogin(
  ctx: FirestoreContext,
  docs: Map<string, Doc>,
  sub: string,
  hash: string | null,
  now: Date,
): LoginDecision {
  const settings = fromFields(docs.get(SETTINGS_PATH)?.fields);
  const adminDoc = docs.get("admins/" + sub);
  const admin = fromFields(adminDoc?.fields);
  const volunteer = fromFields(docs.get("volunteers/" + sub)?.fields);
  const application = fromFields(docs.get("volunteerApplications/" + sub)?.fields);
  const isAdmin = Boolean(adminDoc?.exists) && admin.status === "active" && (admin.role === "admin" || admin.role === "super_admin");
  const isVolunteer = Boolean(docs.get("volunteers/" + sub)?.exists) && (volunteer.status === "active" || volunteer.status === "suspended");
  const isPending = Boolean(docs.get("volunteerApplications/" + sub)?.exists) && application.status === "pending";
  const member = isAdmin || isVolunteer || isPending;
  const open = !gateClosedOf(settings);

  let invited = false;
  let joined: LoginDecision["joined"] = null;
  const writes: Array<Record<string, unknown>> = [];
  const userFields: Record<string, string> = {};
  if (hash) {
    const doc = docs.get("invites/" + hash);
    const values = fromFields(doc?.fields);
    const state = doc?.exists ? inviteState(values, now) : null;
    if (state === "bound" && values.boundSub === sub) {
      // the same person coming back before sending the application
      invited = true;
      joined = "volunteer";
    } else if (state !== "active" || !doc) {
      joined = "invalid";
    } else if (roleOf(values) === "admin") {
      if (isAdmin) {
        joined = "already";
      } else {
        invited = true;
        joined = "admin";
        writes.push(
          {
            update: { name: docName(ctx, "invites/" + hash), fields: toFields({ status: "used", usedBy: sub, usedAt: now }) },
            updateMask: { fieldPaths: ["status", "usedBy", "usedAt"] },
            currentDocument: precondition(doc),
          },
          {
            // same document as 「設為管理員」 (worker/admins.ts); a disabled admin record is replaced
            update: {
              name: docName(ctx, "admins/" + sub),
              fields: toFields({
                lineSub: sub, role: "admin", status: "active", title: str(values.title),
                grantedAt: now, grantedBy: str(values.createdBy), viaInvite: true, updatedAt: now,
              }),
            },
            currentDocument: adminDoc?.exists ? precondition(adminDoc) : { exists: false },
          },
          audit(ctx, sub, "invite_use", hash, roleText(values), now),
        );
      }
    } else if (isVolunteer || isPending) {
      joined = "already";
    } else {
      invited = true;
      joined = "volunteer";
      writes.push({
        update: { name: docName(ctx, "invites/" + hash), fields: toFields({ status: "bound", boundSub: sub, boundAt: now }) },
        updateMask: { fieldPaths: ["status", "boundSub", "boundAt"] },
        currentDocument: precondition(doc),
      });
      userFields.inviteHash = hash;
    }
  }
  return { allowed: open || member || invited, joined, writes, userFields };
}

// ---------------------------------------------------------------- application form (called from worker/applications.ts)

export type BoundInvite = { hash: string; values: Values; doc: Doc };

/** The volunteer invitation tied to this LINE account and not used or withdrawn yet, if any. */
export async function boundInvite(
  ctx: FirestoreContext, sub: string, userFields?: Record<string, FsValue>,
): Promise<BoundInvite | null> {
  const user = fromFields(userFields ?? (await getDocument(ctx, "users/" + sub)).fields);
  const hash = user.inviteHash;
  if (typeof hash !== "string" || !HASH_ID.test(hash)) return null;
  const doc = await getDocument(ctx, "invites/" + hash);
  const values = fromFields(doc.fields);
  if (!doc.exists || values.status !== "bound" || values.boundSub !== sub || roleOf(values) !== "volunteer") return null;
  return { hash, values, doc };
}

/** Writes that use up a bound invitation when its holder's application is approved. */
export function useBoundInvite(ctx: FirestoreContext, sub: string, invite: BoundInvite, now: Date): Array<Record<string, unknown>> {
  return [
    {
      update: { name: docName(ctx, "invites/" + invite.hash), fields: toFields({ status: "used", usedBy: sub, usedAt: now }) },
      updateMask: { fieldPaths: ["status", "usedBy", "usedAt"] },
      currentDocument: precondition(invite.doc),
    },
    audit(ctx, sub, "invite_use", invite.hash, roleText(invite.values), now),
  ];
}

// ---------------------------------------------------------------- admin API

async function namesOf(ctx: FirestoreContext, subs: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(subs.filter((sub) => /^[A-Za-z0-9_-]{1,128}$/.test(sub)))];
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  const docs = await batchGet(ctx, unique.flatMap((sub) => ["volunteers/" + sub, "users/" + sub]));
  for (const sub of unique) {
    const name = str(fromFields(docs.get("volunteers/" + sub)?.fields).realName) || str(fromFields(docs.get("users/" + sub)?.fields).displayName);
    if (name) names.set(sub, name);
  }
  return names;
}

async function listInvites(ctx: FirestoreContext, superAdmin: boolean, now: Date): Promise<Response> {
  const since = now.getTime() - LIST_DAYS * 24 * 3600_000;
  // R46 (D-088): only invitations made in the last LIST_DAYS + 3 days (a link is valid for at most 72 hours, so every one
  // that ended within LIST_DAYS is among them) and those still bound to someone who has not sent the application (listed
  // until used or revoked, however old); before, every invitation ever made was read each time
  const [recent, bound, settings] = await Promise.all([
    runQuery(ctx, "invites", { filters: [{ field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: new Date(since - 3 * 24 * 3600_000) }], limit: 1000 }),
    runQuery(ctx, "invites", { filters: [{ field: "status", op: "EQUAL", value: "bound" }], limit: 200 }),
    getDocument(ctx, SETTINGS_PATH),
  ]);
  const docs = [...new Map([...recent, ...bound].map((doc) => [doc.id, doc])).values()];
  const rows = docs.map((doc) => ({ hash: doc.id, values: fromFields(doc.fields) }))
    .filter((doc) => superAdmin || roleOf(doc.values) === "volunteer")
    .map((doc) => ({ ...doc, state: inviteState(doc.values, now) }))
    .filter((doc) => {
      if (doc.state === "active" || doc.state === "bound") return true;
      const ended = doc.state === "used" ? ms(doc.values.usedAt) : doc.state === "revoked" ? ms(doc.values.revokedAt) : ms(doc.values.expiresAt);
      return (ended || 0) >= since;
    })
    .sort((a, b) => (ms(b.values.createdAt) || 0) - (ms(a.values.createdAt) || 0))
    .slice(0, LIST_MAX);
  const names = await namesOf(ctx, rows.flatMap((row) => [str(row.values.createdBy), str(row.values.boundSub), str(row.values.usedBy)]).filter(Boolean));
  const nameOf = (sub: unknown) => (typeof sub === "string" ? names.get(sub) ?? "" : "");
  return json({
    gateClosed: gateClosedOf(fromFields(settings.fields)),
    canInviteAdmin: superAdmin,
    items: rows.map((row) => ({
      id: row.hash,
      role: roleOf(row.values),
      title: str(row.values.title),
      note: str(row.values.note),
      state: row.state,
      createdAt: row.values.createdAt ?? null,
      createdByName: nameOf(row.values.createdBy),
      expiresAt: row.values.expiresAt ?? null,
      personName: nameOf(row.values.usedBy ?? row.values.boundSub),
      boundAt: row.values.boundAt ?? null,
      usedAt: row.values.usedAt ?? null,
      revokedAt: row.values.revokedAt ?? null,
    })),
  });
}

function cleanLine(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || /[\u0000-\u001f\u007f<>]/.test(value)) return null;
  const text = value.trim().replace(/\s+/g, " ");
  return Array.from(text).length <= max ? text : null;
}

async function createInvite(env: Env, ctx: FirestoreContext, actor: string, superAdmin: boolean, body: Record<string, unknown>, now: Date): Promise<Response> {
  const role = body.role;
  if (role !== "admin" && role !== "volunteer") return fail("INVALID_INVITE", 400);
  if (role === "admin" && !superAdmin) return fail("INVITE_ADMIN_SUPER_ONLY", 403);
  const hours = body.hours ?? 72;
  if (typeof hours !== "number" || !(INVITE_HOURS as readonly number[]).includes(hours)) return fail("INVALID_INVITE", 400);
  const note = cleanLine(body.note, NOTE_MAX);
  const title = role === "admin" ? cleanLine(body.title, TITLE_MAX) : "";
  if (note === null || title === null) return fail("INVALID_INVITE", 400);
  const token = await newToken(env);
  const hash = await inviteHash(token);
  const expiresAt = new Date(now.getTime() + hours * 3600_000);
  const values = { role, title, note, status: "active", createdBy: actor, createdAt: now, expiresAt };
  await commit(ctx, [
    { update: { name: docName(ctx, "invites/" + hash), fields: toFields(values) }, currentDocument: { exists: false } },
    audit(ctx, actor, "invite_create", hash, roleText({ role, title }) + (note ? "：" + note : ""), now),
  ]);
  // the token is returned this once; only its hash is kept
  return json({ id: hash, token, role, title, note, expiresAt: expiresAt.toISOString() }, 201);
}

async function revokeInvite(ctx: FirestoreContext, actor: string, superAdmin: boolean, hash: string, now: Date): Promise<Response> {
  const doc = await getDocument(ctx, "invites/" + hash);
  if (!doc.exists) return fail("NOT_FOUND", 404);
  const values = fromFields(doc.fields);
  if (roleOf(values) === "admin" && !superAdmin) return fail("INVITE_ADMIN_SUPER_ONLY", 403);
  const state = inviteState(values, now);
  if (state !== "active" && state !== "bound") return fail("INVITE_NOT_ACTIVE", 409);
  try {
    await commit(ctx, [
      {
        update: { name: docName(ctx, "invites/" + hash), fields: toFields({ status: "revoked", revokedBy: actor, revokedAt: now }) },
        updateMask: { fieldPaths: ["status", "revokedBy", "revokedAt"] },
        currentDocument: precondition(doc),
      },
      audit(ctx, actor, "invite_revoke", hash, roleText(values) + (str(values.note) ? "：" + str(values.note) : ""), now),
    ]);
  } catch (error) {
    if (isConflict(error)) return fail("INVITE_CHANGED", 409);
    throw error;
  }
  return json({ ok: true });
}

/** Public: what an invitation link is for, without using it. Never says who made it or for whom. */
async function checkInvite(env: Env, body: Record<string, unknown>, now: Date): Promise<Response> {
  const token = body.token;
  // R36: a made-up code is answered without reading the database
  if (typeof token !== "string" || !(await inviteTokenValid(env, token))) return json({ status: "invalid" });
  const ctx = await getFirestoreContext(env);
  const doc = await getDocument(ctx, "invites/" + (await inviteHash(token)));
  if (!doc.exists) return json({ status: "invalid" });
  const values = fromFields(doc.fields);
  const state = inviteState(values, now);
  return json({
    status: state === "active" ? "valid" : state,
    role: roleOf(values),
    expiresAt: state === "active" ? values.expiresAt ?? null : null,
  });
}

export async function handleInviteRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/invites/check") {
    if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
    if (request.headers.get("Origin") !== url.origin) return fail("ORIGIN_MISMATCH", 403);
    // R36: works without logging in, so the number of checks is limited (rateLimit.ts)
    if (!allowAnonymous(request, "invite")) return fail("TOO_MANY_REQUESTS", 429);
    try {
      const body = await readJson(request, ANONYMOUS_BODY_LIMIT);
      if (!body) return fail("INVALID_JSON", 400);
      return await checkInvite(env, body, new Date());
    } catch {
      return fail("INVITE_INTERNAL_ERROR", 500);
    }
  }
  if (path !== "/api/admin/invites" && !path.startsWith("/api/admin/invites/")) return null;
  const revokeMatch = path.match(/^\/api\/admin\/invites\/([^/]+)\/revoke$/);
  if (path !== "/api/admin/invites" && (!revokeMatch || !HASH_ID.test(revokeMatch[1]))) return fail("NOT_FOUND", 404);
  const isList = path === "/api/admin/invites";
  if (revokeMatch ? request.method !== "POST" : request.method !== "GET" && request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    const superAdmin = caller.adminRole === "super_admin";
    const now = new Date();
    if (isList && request.method === "GET") return await listInvites(ctx, superAdmin, now);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    if (revokeMatch) return await revokeInvite(ctx, caller.userSub, superAdmin, revokeMatch[1], now);
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    return await createInvite(env, ctx, caller.userSub, superAdmin, body, now);
  } catch {
    return fail("INVITE_INTERNAL_ERROR", 500);
  }
}
