import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, listDocuments, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { verifyCsrf } from "./session";
import { requireSuperAdmin } from "./drive";

// Super admin manages general admins (role "admin") chosen from any account that has logged in.
// Super admin records themselves are never changed here (only via the Firebase console).

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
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

function isConflict(error: unknown): boolean {
  return error instanceof FirestoreError &&
    (error.grpcStatus === "ALREADY_EXISTS" || error.grpcStatus === "FAILED_PRECONDITION");
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

async function listAccounts(ctx: FirestoreContext, selfSub: string): Promise<Response> {
  const [users, admins, volunteers] = await Promise.all([
    listDocuments(ctx, "users"),
    listDocuments(ctx, "admins"),
    listDocuments(ctx, "volunteers"),
  ]);
  const adminById = new Map(admins.map((doc) => [doc.id, fromFields(doc.fields)]));
  const volunteerById = new Map(volunteers.map((doc) => [doc.id, fromFields(doc.fields)]));
  const items = users.map((doc) => {
    const user = fromFields(doc.fields);
    const admin = adminById.get(doc.id);
    const volunteer = volunteerById.get(doc.id);
    const adminRole = admin && (admin.role === "super_admin" || admin.role === "admin") ? admin.role : null;
    return {
      id: doc.id,
      displayName: text(user.displayName) ?? "",
      realName: volunteer ? text(volunteer.realName) : null,
      volunteerStatus: volunteer ? text(volunteer.status) : null,
      lastLoginAt: text(user.lastLoginAt),
      adminRole,
      adminStatus: adminRole && admin ? text(admin.status) : null,
      isSelf: doc.id === selfSub,
    };
  });
  items.sort((a, b) => (Date.parse(b.lastLoginAt ?? "") || 0) - (Date.parse(a.lastLoginAt ?? "") || 0));
  return json({ items });
}

async function changeAdmin(
  ctx: FirestoreContext,
  actorSub: string,
  targetSub: string,
  action: "grant" | "revoke",
): Promise<Response> {
  if (targetSub === actorSub) return json({ error: "CANNOT_CHANGE_SELF" }, 409);
  const [user, admin] = await Promise.all([
    getDocument(ctx, "users/" + targetSub),
    getDocument(ctx, "admins/" + targetSub),
  ]);
  if (!user.exists) return json({ error: "NOT_FOUND" }, 404);
  const current = fromFields(admin.fields);
  if (admin.exists && current.role === "super_admin") return json({ error: "CANNOT_CHANGE_SUPER_ADMIN" }, 409);
  const isActiveAdmin = admin.exists && current.role === "admin" && current.status === "active";
  if (action === "grant" && isActiveAdmin) return json({ error: "ALREADY_ADMIN" }, 409);
  if (action === "revoke" && !isActiveAdmin) return json({ error: "NOT_ADMIN" }, 409);
  if (admin.exists && !admin.updateTime) return json({ error: "ADMIN_CHANGED" }, 409);

  const now = new Date();
  const precondition = admin.exists ? { updateTime: admin.updateTime } : { exists: false };
  const adminWrite = action === "grant"
    ? {
        update: {
          name: docName(ctx, "admins/" + targetSub),
          fields: toFields({
            lineSub: targetSub,
            role: "admin",
            status: "active",
            grantedAt: now,
            grantedBy: actorSub,
            updatedAt: now,
          }),
        },
        currentDocument: precondition,
      }
    : {
        update: {
          name: docName(ctx, "admins/" + targetSub),
          fields: toFields({ status: "disabled", revokedAt: now, revokedBy: actorSub, updatedAt: now }),
        },
        updateMask: { fieldPaths: ["status", "revokedAt", "revokedBy", "updatedAt"] },
        currentDocument: precondition,
      };
  const auditWrite = {
    update: {
      name: docName(ctx, "auditLogs/" + randomId()),
      fields: toFields({
        action: action === "grant" ? "admin_grant" : "admin_revoke",
        actorSub,
        targetSub,
        createdAt: now,
      }),
    },
    currentDocument: { exists: false },
  };
  try {
    await commit(ctx, [adminWrite, auditWrite]);
  } catch (error) {
    if (isConflict(error)) return json({ error: "ADMIN_CHANGED" }, 409);
    throw error;
  }
  return json({ adminRole: "admin", adminStatus: action === "grant" ? "active" : "disabled" });
}

export async function handleAdminAccountsRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const path = url.pathname;
  const isList = path === "/api/admin/accounts";
  const match = path.match(/^\/api\/admin\/accounts\/([^/]+)\/(grant-admin|revoke-admin)$/);
  if (!isList && !match && !path.startsWith("/api/admin/accounts/")) return null;

  try {
    if (isList) {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    } else {
      if (!match || !ID_PATTERN.test(match[1])) return json({ error: "NOT_FOUND" }, 404);
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      if (request.headers.get("Origin") !== url.origin) return json({ error: "ORIGIN_MISMATCH" }, 403);
    }
    const ctx = await getFirestoreContext(env);
    const access = await requireSuperAdmin(request, env, ctx);
    if ("error" in access) return json({ error: access.error }, access.status);
    if (isList) return await listAccounts(ctx, access.userSub);
    if (!(await verifyCsrf(env, access.sessionHash, request.headers.get("X-CSRF-Token")))) {
      return json({ error: "CSRF_INVALID" }, 403);
    }
    return await changeAdmin(ctx, access.userSub, match![1], match![2] === "grant-admin" ? "grant" : "revoke");
  } catch {
    return json({ error: "ADMIN_INTERNAL_ERROR" }, 500);
  }
}
