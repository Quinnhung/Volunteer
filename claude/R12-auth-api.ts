import type { Env } from "./env";
import { getFirestoreContext } from "./gcp";
import { batchGet, fromFields } from "./firestore";
import {
  clearSessionCookie,
  csrfTokenFor,
  isSessionConfigured,
  readSession,
  revokeSession,
  verifyCsrf,
} from "./session";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  for (const [key, value] of Object.entries(JSON_HEADERS)) headers.set(key, value);
  return new Response(JSON.stringify(data), { status, headers });
}

function hasSessionCookie(request: Request): boolean {
  return (request.headers.get("Cookie") ?? "")
    .split(";")
    .some((part) => part.trim().startsWith("__Host-vfs_session="));
}

export async function handleMe(request: Request, env: Env): Promise<Response> {
  if (!isSessionConfigured(env)) {
    return json({ error: "SESSION_NOT_CONFIGURED" }, 503);
  }

  try {
    const ctx = await getFirestoreContext(env);
    const session = await readSession(request, env, ctx);
    if (!session) {
      const headers = hasSessionCookie(request)
        ? { "Set-Cookie": clearSessionCookie() }
        : undefined;
      return json({ authenticated: false }, 200, headers);
    }

    const paths = [
      "users/" + session.userSub,
      "admins/" + session.userSub,
      "volunteers/" + session.userSub,
      "volunteerApplications/" + session.userSub,
    ];
    const docs = await batchGet(ctx, paths);
    const user = fromFields(docs.get(paths[0])?.fields);
    const admin = fromFields(docs.get(paths[1])?.fields);
    const volunteer = fromFields(docs.get(paths[2])?.fields);
    const application = fromFields(docs.get(paths[3])?.fields);

    const adminRole = docs.get(paths[1])?.exists &&
      admin.status === "active" &&
      (admin.role === "super_admin" || admin.role === "admin")
      ? admin.role
      : null;
    const volunteerStatus = docs.get(paths[2])?.exists &&
      (volunteer.status === "active" || volunteer.status === "suspended")
      ? volunteer.status
      : null;
    const applicationStatus = docs.get(paths[3])?.exists &&
      (application.status === "pending" ||
       application.status === "approved" ||
       application.status === "rejected")
      ? application.status
      : null;

    // R12: optional display-only title a super admin gave this general admin
    const adminTitle = adminRole === "admin" && typeof admin.title === "string" && admin.title !== "" ? admin.title : null;

    return json({
      authenticated: true,
      displayName: typeof user.displayName === "string" ? user.displayName : "",
      adminTitle,
      roles: {
        admin: adminRole,
        volunteer: volunteerStatus,
        application: applicationStatus,
      },
      csrfToken: await csrfTokenFor(env, session.sessionHash),
    });
  } catch {
    return json({ error: "SESSION_LOOKUP_FAILED" }, 502);
  }
}

export async function handleLogout(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (request.headers.get("Origin") !== url.origin) {
    return json({ error: "ORIGIN_MISMATCH" }, 403);
  }
  if (!isSessionConfigured(env)) {
    return json({ error: "SESSION_NOT_CONFIGURED" }, 503);
  }

  try {
    const ctx = await getFirestoreContext(env);
    const session = await readSession(request, env, ctx);
    if (!session) {
      return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
    }
    if (!(await verifyCsrf(env, session.sessionHash, request.headers.get("X-CSRF-Token")))) {
      return json({ error: "CSRF_INVALID" }, 403);
    }
    await revokeSession(ctx, session.sessionHash);
    return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
  } catch {
    return json({ error: "LOGOUT_FAILED" }, 502);
  }
}
