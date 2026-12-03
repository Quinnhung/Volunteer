import type { Env } from "./env";
import {
  FirestoreError,
  batchGetInTransaction,
  commit,
  fromFields,
  getDocument,
  listDocuments,
  rollback,
  toFields,
} from "./firestore";
import { getFirestoreContext } from "./gcp";
import { isSessionConfigured, readSession } from "./session";

const encoder = new TextEncoder();
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const expected = env.DEV_API_TOKEN;
  if (env.DEV_ENDPOINTS_ENABLED !== "true" || !expected || expected.length < 32) return false;
  const supplied = request.headers.get("Authorization") ?? "";
  const [expectedHash, suppliedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode("Bearer " + expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const left = new Uint8Array(expectedHash);
  const right = new Uint8Array(suppliedHash);
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left[i] ^ right[i];
  return difference === 0;
}

function isConflict(error: unknown): boolean {
  return error instanceof FirestoreError &&
    (error.grpcStatus === "ABORTED" || error.status === 409);
}

function errorResponse(error: unknown): Response {
  if (error instanceof FirestoreError) {
    return json({
      error: "FIRESTORE_ERROR",
      stage: error.stage,
      status: error.status,
      grpcStatus: error.grpcStatus,
      message: error.message,
    }, 502);
  }
  if (error instanceof Error && error.message === "SERVICE_ACCOUNT_INVALID") {
    return json({ error: "SERVICE_ACCOUNT_INVALID" }, 500);
  }
  if (error instanceof Error && error.message.startsWith("TOKEN_EXCHANGE_FAILED:")) {
    const value = error.message.slice("TOKEN_EXCHANGE_FAILED:".length);
    return json({
      error: "TOKEN_EXCHANGE_FAILED",
      status: /^\d+$/.test(value) ? Number(value) : 0,
    }, 502);
  }
  return json({ error: "INTERNAL_ERROR" }, 500);
}

async function handleHealth(env: Env): Promise<Response> {
  const ctx = await getFirestoreContext(env);
  const wroteAt = new Date();
  await commit(ctx, [{
    update: {
      name: "projects/" + ctx.projectId +
        "/databases/(default)/documents/_poc_ping/ping",
      fields: toFields({ note: "ping", updatedAt: wroteAt }),
    },
  }]);
  const readBack = await getDocument(ctx, "_poc_ping/ping");
  const values = fromFields(readBack.fields);
  return json({
    ok: readBack.exists,
    projectId: ctx.projectId,
    wroteAt: wroteAt.toISOString(),
    readBackAt: typeof values.updatedAt === "string" ? values.updatedAt : null,
  });
}

type SignupOutcome = "registered" | "duplicate" | "full" | "error";
interface SignupResult {
  volunteerId: string;
  outcome: SignupOutcome;
  tries: number;
  detail?: string;
}

function randomSuffix(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

async function signup(
  ctx: { projectId: string; token: string },
  shiftId: string,
  volunteerId: string,
  capacity: number,
): Promise<SignupResult> {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let transaction: string | undefined;
    try {
      const read = await batchGetInTransaction(ctx, [
        "_poc_shifts/" + shiftId,
        "_poc_shifts/" + shiftId + "/registrations/" + volunteerId,
      ]);
      transaction = read.transaction;
      const shiftDoc = read.docs.get("_poc_shifts/" + shiftId);
      const registrationDoc = read.docs.get(
        "_poc_shifts/" + shiftId + "/registrations/" + volunteerId,
      );

      if (!shiftDoc?.exists) {
        await rollback(ctx, transaction);
        return { volunteerId, outcome: "error", tries: attempt, detail: "SHIFT_NOT_FOUND" };
      }
      if (registrationDoc?.exists) {
        await rollback(ctx, transaction);
        return { volunteerId, outcome: "duplicate", tries: attempt };
      }

      const shift = fromFields(shiftDoc.fields);
      const registeredCount = typeof shift.registeredCount === "number"
        ? shift.registeredCount : 0;
      if (registeredCount >= capacity) {
        await rollback(ctx, transaction);
        return { volunteerId, outcome: "full", tries: attempt };
      }

      const registeredAt = new Date();
      const shiftName = "projects/" + ctx.projectId +
        "/databases/(default)/documents/_poc_shifts/" + shiftId;
      const registrationName = shiftName + "/registrations/" + volunteerId;
      await commit(ctx, [
        {
          update: {
            name: registrationName,
            fields: toFields({ volunteerId, status: "active", registeredAt }),
          },
          currentDocument: { exists: false },
        },
        {
          update: {
            name: shiftName,
            fields: toFields({
              registeredCount: registeredCount + 1,
              updatedAt: registeredAt,
            }),
          },
          updateMask: { fieldPaths: ["registeredCount", "updatedAt"] },
        },
      ], transaction);
      return { volunteerId, outcome: "registered", tries: attempt };
    } catch (error) {
      if (transaction && !isConflict(error)) {
        try { await rollback(ctx, transaction); } catch {
          // Ignore rollback failures; preserve the original error.
        }
      }
      if (isConflict(error)) {
        if (attempt < 4) {
          const delay = (30 + Math.floor(Math.random() * 121)) * attempt;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          continue;
        }
        return {
          volunteerId, outcome: "error", tries: attempt, detail: "ABORTED_MAX_RETRIES",
        };
      }
      const detail = error instanceof FirestoreError
        ? (error.grpcStatus || error.name)
        : error instanceof Error ? error.name : "UNKNOWN_ERROR";
      return { volunteerId, outcome: "error", tries: attempt, detail };
    }
  }
  return { volunteerId, outcome: "error", tries: 4, detail: "ABORTED_MAX_RETRIES" };
}

async function handleRace(request: Request, env: Env): Promise<Response> {
  let input: { capacity?: unknown; attempts?: unknown } = {};
  try {
    const raw = await request.text();
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return json({ error: "INVALID_INPUT" }, 400);
      }
      input = parsed as { capacity?: unknown; attempts?: unknown };
    }
  } catch {
    return json({ error: "INVALID_INPUT" }, 400);
  }
  const capacity = input.capacity === undefined ? 2 : input.capacity;
  const attempts = input.attempts === undefined ? 5 : input.attempts;
  if (
    typeof capacity !== "number" || typeof attempts !== "number" ||
    !Number.isInteger(capacity) || !Number.isInteger(attempts) ||
    capacity < 1 || capacity > 3 ||
    attempts < capacity + 1 || attempts > 5
  ) return json({ error: "INVALID_INPUT" }, 400);

  const ctx = await getFirestoreContext(env);
  const shiftId = "race-" + Date.now() + "-" + randomSuffix();
  const createdAt = new Date();
  const shiftName = "projects/" + ctx.projectId +
    "/databases/(default)/documents/_poc_shifts/" + shiftId;
  await commit(ctx, [{
    update: {
      name: shiftName,
      fields: toFields({ capacity, registeredCount: 0, createdAt }),
    },
  }]);

  const volunteerIds = Array.from({ length: attempts - 1 }, (_, index) => "v" + (index + 1));
  volunteerIds.push("v1");
  const results = await Promise.all(
    volunteerIds.map((volunteerId) => signup(ctx, shiftId, volunteerId, capacity)),
  );

  const [shiftDoc, registrations] = await Promise.all([
    getDocument(ctx, "_poc_shifts/" + shiftId),
    listDocuments(ctx, "_poc_shifts/" + shiftId + "/registrations"),
  ]);
  const shift = fromFields(shiftDoc.fields);
  const registeredCount = typeof shift.registeredCount === "number" ? shift.registeredCount : 0;
  const registeredResults = results.filter((result) => result.outcome === "registered");
  const registeredIds = registeredResults.map((result) => result.volunteerId);
  const checks = {
    noError: results.every((result) => result.outcome !== "error"),
    countMatchesDocs:
      registeredCount === registrations.length &&
      registrations.length === registeredResults.length,
    filledToCapacity: registeredCount === capacity,
    noDoubleRegistration: new Set(registeredIds).size === registeredIds.length,
  };
  return json({
    shiftId, capacity, attempts, results,
    final: { registeredCount, registrationDocs: registrations.length },
    checks,
    pass: Object.values(checks).every(Boolean),
  });
}

async function handleDeleteRace(env: Env, shiftId: string): Promise<Response> {
  if (!/^race-[0-9]+-[a-z0-9]{4}$/.test(shiftId)) {
    return json({ error: "INVALID_INPUT" }, 400);
  }
  const ctx = await getFirestoreContext(env);
  const registrations = await listDocuments(ctx, "_poc_shifts/" + shiftId + "/registrations");
  const shiftPath = "_poc_shifts/" + shiftId;
  const shiftDoc = await getDocument(ctx, shiftPath);
  const shiftName = "projects/" + ctx.projectId +
    "/databases/(default)/documents/" + shiftPath;
  const writes: Array<Record<string, unknown>> = registrations.map((registration) => ({
    delete: shiftName + "/registrations/" + registration.id,
  }));
  if (shiftDoc.exists) writes.push({ delete: shiftName });
  if (writes.length > 0) await commit(ctx, writes);
  return json({ deleted: registrations.length + (shiftDoc.exists ? 1 : 0) });
}


function randomAuditId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

async function handleBootstrapSuperAdmin(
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

  const ctx = await getFirestoreContext(env);
  const session = await readSession(request, env, ctx);
  if (!session) return json({ error: "LOGIN_REQUIRED" }, 401);

  const admins = await listDocuments(ctx, "admins");
  if (admins.length > 0) return json({ error: "ALREADY_BOOTSTRAPPED" }, 409);

  const userDoc = await getDocument(ctx, "users/" + session.userSub);
  const user = fromFields(userDoc.fields);
  const displayName = typeof user.displayName === "string" ? user.displayName : "";
  const now = new Date();
  const auditId = randomAuditId();
  const documentName = (path: string) =>
    "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;

  try {
    await commit(ctx, [
      {
        update: {
          name: documentName("system/bootstrap"),
          fields: toFields({ completedAt: now, completedBySub: session.userSub }),
        },
        currentDocument: { exists: false },
      },
      {
        update: {
          name: documentName("admins/" + session.userSub),
          fields: toFields({
            lineSub: session.userSub,
            role: "super_admin",
            status: "active",
            grantedAt: now,
            grantedBy: "bootstrap",
          }),
        },
        currentDocument: { exists: false },
      },
      {
        update: {
          name: documentName("auditLogs/" + auditId),
          fields: toFields({
            action: "bootstrap_super_admin",
            actorSub: session.userSub,
            targetSub: session.userSub,
            createdAt: now,
          }),
        },
        currentDocument: { exists: false },
      },
    ]);
  } catch (error) {
    if (error instanceof FirestoreError &&
        (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS")) {
      return json({ error: "ALREADY_BOOTSTRAPPED" }, 409);
    }
    throw error;
  }

  return json({ ok: true, role: "super_admin", displayName });
}

export async function handleDevRequest(
  request: Request, env: Env, url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/dev/")) return null;
  if (!(await isAuthorized(request, env))) return null;
  try {
    if (url.pathname === "/api/dev/bootstrap-super-admin" && request.method === "POST") {
      return await handleBootstrapSuperAdmin(request, env, url);
    }
    if (url.pathname === "/api/dev/firestore/health" && request.method === "GET") {
      return await handleHealth(env);
    }
    if (url.pathname === "/api/dev/firestore/race" && request.method === "POST") {
      return await handleRace(request, env);
    }
    const match = url.pathname.match(/^\/api\/dev\/firestore\/race\/([^/]+)$/);
    if (match && request.method === "DELETE") return await handleDeleteRace(env, match[1]);
    return json({ error: "NOT_FOUND" }, 404);
  } catch (error) {
    return errorResponse(error);
  }
}
