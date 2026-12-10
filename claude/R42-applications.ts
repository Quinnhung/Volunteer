import type { Env } from "./env";
import { getFirestoreContext } from "./gcp";
import { FirestoreError, commit, fromFields, getDocument, listDocuments, toFields } from "./firestore";
import { readSession, verifyCsrf } from "./session";
import { SETTINGS_PATH, gateClosedOf, privacyOf } from "./siteSettings";
import { boundInvite, useBoundInvite } from "./invites";
import { DEFAULT_PRIVACY_VERSION } from "../src/siteConfig";
import { JSON_BODY_LIMIT, readLimitedText } from "./body";

// R22: the privacy notice is edited in 網站設定 and every change gets a new version (worker/siteSettings.ts).
// CONSENT_VERSION is the built-in version (the R21 text), used until the notice is first changed.
export const CONSENT_VERSION = DEFAULT_PRIVACY_VERSION;
export const REAL_NAME_MAX = 30;

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function documentName(ctx: { projectId: string }, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}

function validRealName(value: unknown): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f<>]/.test(value)) return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  const length = Array.from(normalized).length;
  return length >= 1 && length <= REAL_NAME_MAX ? normalized : null;
}

function randomId(length = 20): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

function isConflict(error: unknown): boolean {
  return error instanceof FirestoreError &&
    (error.grpcStatus === "ALREADY_EXISTS" || error.grpcStatus === "FAILED_PRECONDITION");
}

async function requireReviewer(
  ctx: { projectId: string; token: string },
  userSub: string,
): Promise<boolean> {
  const admin = await getDocument(ctx, "admins/" + userSub);
  if (!admin.exists) return false;
  const values = fromFields(admin.fields);
  return values.status === "active" &&
    (values.role === "super_admin" || values.role === "admin");
}

async function checkPost(
  request: Request,
  env: Env,
  url: URL,
  sessionHash: string,
): Promise<Response | null> {
  if (request.headers.get("Origin") !== url.origin) return json({ error: "ORIGIN_MISMATCH" }, 403);
  if (!(await verifyCsrf(env, sessionHash, request.headers.get("X-CSRF-Token")))) {
    return json({ error: "CSRF_INVALID" }, 403);
  }
  return null;
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  // R42: at most JSON_BODY_LIMIT bytes are read (worker/body.ts)
  const raw = await readLimitedText(request, JSON_BODY_LIMIT);
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function applicationFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  return fields ?? {};
}

async function getMyApplication(
  ctx: { projectId: string; token: string },
  userSub: string,
): Promise<Response> {
  const [doc, settings, invite] = await Promise.all([
    getDocument(ctx, "volunteerApplications/" + userSub),
    getDocument(ctx, SETTINGS_PATH),
    boundInvite(ctx, userSub),
  ]);
  // R22: the notice to show on the form, with its version (sent back when the applicant agrees)
  const settingValues = fromFields(settings.fields);
  const notice = privacyOf(settingValues);
  const consent = { version: notice.version, html: notice.html };
  // R32: whether the form can be sent (gate closed and no invitation: no) and whether it is approved at once
  const access = { gateClosed: gateClosedOf(settingValues), invited: invite !== null };
  if (!doc.exists) {
    return json({ status: "none", realName: null, appliedAt: null, rejectedCount: 0, lastRejectedAt: null, consent, ...access });
  }
  const values = fromFields(doc.fields);
  return json({
    status: values.status ?? "none",
    realName: values.realName ?? null,
    appliedAt: values.appliedAt ?? null,
    rejectedCount: typeof values.rejectedCount === "number" ? values.rejectedCount : 0,
    lastRejectedAt: values.lastRejectedAt ?? null,
    consent,
    ...access,
  });
}

async function submitApplication(
  request: Request,
  env: Env,
  ctx: { projectId: string; token: string },
  userSub: string,
): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json({ error: "INVALID_REQUEST" }, 400);
  if (body.consent !== true) return json({ error: "CONSENT_REQUIRED" }, 400);
  const realName = validRealName(body.realName);
  if (!realName) return json({ error: "INVALID_REAL_NAME" }, 400);
  if (body.consentVersion !== undefined && typeof body.consentVersion !== "string") return json({ error: "INVALID_REQUEST" }, 400);

  // R22: the applicant agrees to the version shown on their form. A page opened before R22 sends no version; it
  // showed the built-in text. If the notice changed in between, they are asked to read the new one first.
  const [settings, user] = await Promise.all([getDocument(ctx, SETTINGS_PATH), getDocument(ctx, "users/" + userSub)]);
  const invite = await boundInvite(ctx, userSub, user.fields ?? {});
  const settingValues = fromFields(settings.fields);
  const notice = privacyOf(settingValues);
  const agreedTo = typeof body.consentVersion === "string" ? body.consentVersion : DEFAULT_PRIVACY_VERSION;
  if (agreedTo !== notice.version) return json({ error: "CONSENT_VERSION_CHANGED", consentVersion: notice.version }, 409);
  // R32 (D-073): while the gate is closed only invited people may apply
  if (gateClosedOf(settingValues) && !invite) return json({ error: "MEMBER_GATE_CLOSED" }, 403);

  const volunteer = await getDocument(ctx, "volunteers/" + userSub);
  if (volunteer.exists) {
    const volunteerValues = fromFields(volunteer.fields);
    if (volunteerValues.status === "active" || volunteerValues.status === "suspended") {
      return json({ error: "ALREADY_VOLUNTEER" }, 409);
    }
  }

  const application = await getDocument(ctx, "volunteerApplications/" + userSub);
  const oldValues = fromFields(application.fields);
  if (application.exists && oldValues.status === "pending") return json({ error: "ALREADY_PENDING" }, 409);
  if (application.exists && oldValues.status === "approved") return json({ error: "ALREADY_VOLUNTEER" }, 409);
  // R18: a revoked volunteer ("註銷志工資格") may apply again, like a rejected applicant
  if (application.exists && oldValues.status !== "rejected" && oldValues.status !== "revoked") return json({ error: "APPLICATION_CHANGED" }, 409);

  const userValues = fromFields(user.fields);
  const now = new Date();
  const rejectedCount = application.exists && typeof oldValues.rejectedCount === "number"
    ? oldValues.rejectedCount
    : 0;
  // R18: after "註銷志工資格" the old review was an approval, so keep the previous rejection date instead
  const lastRejectedAt = !application.exists ? null
    : oldValues.status === "revoked"
      ? (typeof oldValues.lastRejectedAt === "string" ? new Date(oldValues.lastRejectedAt) : null)
      : (typeof oldValues.reviewedAt === "string" ? new Date(oldValues.reviewedAt) : null);
  const displayName = typeof userValues.displayName === "string" ? userValues.displayName : "";
  // R32: an invited person is approved at once; the invitation is used up in the same commit
  const inviteWrites = invite ? useBoundInvite(ctx, userSub, invite, now) : null;
  const approvedBy = inviteWrites && invite && typeof invite.values.createdBy === "string" ? invite.values.createdBy : "";
  const writes: Array<Record<string, unknown>> = [
    {
      update: {
        name: documentName(ctx, "volunteerApplications/" + userSub),
        fields: toFields({
          lineSub: userSub,
          displayName,
          realName,
          status: inviteWrites ? "approved" : "pending",
          appliedAt: now,
          consentVersion: notice.version,
          consentedAt: now,
          rejectedCount,
          lastRejectedAt,
          ...(inviteWrites ? { reviewedAt: now, reviewedBy: approvedBy, reviewNote: "邀請連結", viaInvite: true } : {}),
        }),
      },
      currentDocument: application.exists
        ? { updateTime: application.updateTime }
        : { exists: false },
    },
    {
      update: {
        name: documentName(ctx, "auditLogs/" + randomId()),
        fields: toFields({
          action: "application_submit",
          actorSub: userSub,
          targetSub: userSub,
          createdAt: now,
        }),
      },
      currentDocument: { exists: false },
    },
  ];

  if (inviteWrites) {
    writes.push(
      {
        update: {
          name: documentName(ctx, "volunteers/" + userSub),
          fields: toFields({
            lineSub: userSub, realName, displayName, status: "active",
            approvedAt: now, approvedBy, viaInvite: true, updatedAt: now,
          }),
        },
        // an old suspended record (R13～R17) was rejected above as ALREADY_VOLUNTEER; anything else is replaced
        currentDocument: volunteer.exists && volunteer.updateTime ? { updateTime: volunteer.updateTime } : volunteer.exists ? { exists: true } : { exists: false },
      },
      ...inviteWrites,
    );
  }

  try {
    await commit(ctx, writes);
    return json({ status: inviteWrites ? "approved" : "pending" }, 201);
  } catch (error) {
    if (isConflict(error)) return json({ error: "APPLICATION_CHANGED" }, 409);
    throw error;
  }
}

async function listApplications(
  ctx: { projectId: string; token: string },
  url: URL,
): Promise<Response> {
  const status = url.searchParams.get("status") ?? "pending";
  if (!["pending", "approved", "rejected", "all"].includes(status)) {
    return json({ error: "INVALID_STATUS" }, 400);
  }
  const documents = await listDocuments(ctx, "volunteerApplications");
  const items = documents.map((document) => {
    const values = fromFields(document.fields);
    return {
      id: document.id,
      realName: values.realName ?? "",
      displayName: values.displayName ?? "",
      status: values.status ?? "",
      appliedAt: values.appliedAt ?? null,
      reviewedAt: values.reviewedAt ?? null,
      reviewNote: values.reviewNote ?? "",
      rejectedCount: typeof values.rejectedCount === "number" ? values.rejectedCount : 0,
      lastRejectedAt: values.lastRejectedAt ?? null,
    };
  }).filter((item) => status === "all" || item.status === status);
  items.sort((left, right) => {
    const leftTime = typeof left.appliedAt === "string" ? Date.parse(left.appliedAt) : 0;
    const rightTime = typeof right.appliedAt === "string" ? Date.parse(right.appliedAt) : 0;
    return rightTime - leftTime;
  });
  return json({ items });
}

async function reviewApplication(
  request: Request,
  ctx: { projectId: string; token: string },
  reviewerSub: string,
  applicationId: string,
  decision: "approve" | "reject",
): Promise<Response> {
  const body = await readBody(request);
  if (!body) return json({ error: "INVALID_REQUEST" }, 400);
  let note = "";
  if (body.note !== undefined) {
    if (typeof body.note !== "string") return json({ error: "INVALID_NOTE" }, 400);
    note = body.note.trim();
  }
  if (Array.from(note).length > 200) return json({ error: "INVALID_NOTE" }, 400);

  const application = await getDocument(ctx, "volunteerApplications/" + applicationId);
  if (!application.exists) return json({ error: "NOT_FOUND" }, 404);
  const values = fromFields(application.fields);
  if (values.status !== "pending") return json({ error: "NOT_PENDING" }, 409);
  if (!application.updateTime) return json({ error: "APPLICATION_CHANGED" }, 409);

  const now = new Date();
  const auditId = randomId();
  const writes: Array<Record<string, unknown>> = [
    {
      update: {
        name: documentName(ctx, "volunteerApplications/" + applicationId),
        fields: toFields({
          status: decision === "approve" ? "approved" : "rejected",
          reviewedAt: now,
          reviewedBy: reviewerSub,
          reviewNote: note,
          ...(decision === "reject"
            ? { rejectedCount: (typeof values.rejectedCount === "number" ? values.rejectedCount : 0) + 1 }
            : {}),
        }),
      },
      updateMask: {
        fieldPaths: decision === "approve"
          ? ["status", "reviewedAt", "reviewedBy", "reviewNote"]
          : ["status", "reviewedAt", "reviewedBy", "reviewNote", "rejectedCount"],
      },
      currentDocument: { updateTime: application.updateTime },
    },
  ];

  if (decision === "approve") {
    const volunteer = await getDocument(ctx, "volunteers/" + applicationId);
    if (volunteer.exists) return json({ error: "ALREADY_VOLUNTEER" }, 409);
    writes.push({
      update: {
        name: documentName(ctx, "volunteers/" + applicationId),
        fields: toFields({
          lineSub: applicationId,
          realName: typeof values.realName === "string" ? values.realName : "",
          displayName: typeof values.displayName === "string" ? values.displayName : "",
          status: "active",
          approvedAt: now,
          approvedBy: reviewerSub,
          updatedAt: now,
        }),
      },
      currentDocument: { exists: false },
    });
  }

  writes.push({
    update: {
      name: documentName(ctx, "auditLogs/" + auditId),
      fields: toFields({
        action: decision === "approve" ? "application_approve" : "application_reject",
        actorSub: reviewerSub,
        targetSub: applicationId,
        createdAt: now,
      }),
    },
    currentDocument: { exists: false },
  });

  try {
    await commit(ctx, writes);
    return json({ status: decision === "approve" ? "approved" : "rejected" });
  } catch (error) {
    if (error instanceof FirestoreError && error.grpcStatus === "ALREADY_EXISTS" && decision === "approve") {
      return json({ error: "ALREADY_VOLUNTEER" }, 409);
    }
    if (isConflict(error)) return json({ error: "APPLICATION_CHANGED" }, 409);
    throw error;
  }
}

export async function handleApplicationRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  const isMyApplication = path === "/api/applications/me";
  const isSubmit = path === "/api/applications";
  const isAdminList = path === "/api/admin/applications";
  const reviewMatch = path.match(/^\/api\/admin\/applications\/([A-Za-z0-9_-]{1,128})\/(approve|reject)$/);
  const isInvalidReviewPath = path.startsWith("/api/admin/applications/") && !reviewMatch;
  if (!isMyApplication && !isSubmit && !isAdminList && !reviewMatch && !isInvalidReviewPath) return null;

  try {
    const ctx = await getFirestoreContext(env);
    const session = await readSession(request, env, ctx);
    if (!session) return json({ error: "LOGIN_REQUIRED" }, 401);

    if (isMyApplication) {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      return await getMyApplication(ctx, session.userSub);
    }

    if (isSubmit) {
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      const postError = await checkPost(request, env, url, session.sessionHash);
      if (postError) return postError;
      return await submitApplication(request, env, ctx, session.userSub);
    }

    if (isAdminList) {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      if (!(await requireReviewer(ctx, session.userSub))) return json({ error: "FORBIDDEN" }, 403);
      return await listApplications(ctx, url);
    }

    if (isInvalidReviewPath) return json({ error: "NOT_FOUND" }, 404);
    if (reviewMatch) {
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      const postError = await checkPost(request, env, url, session.sessionHash);
      if (postError) return postError;
      if (!(await requireReviewer(ctx, session.userSub))) return json({ error: "FORBIDDEN" }, 403);
      return await reviewApplication(request, ctx, session.userSub, reviewMatch[1], reviewMatch[2] as "approve" | "reject");
    }
    return null;
  } catch (error) {
    if (isConflict(error)) return json({ error: "APPLICATION_CHANGED" }, 409);
    return json({ error: "APPLICATION_INTERNAL_ERROR" }, 500);
  }
}
