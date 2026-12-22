import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { commit, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { checkWrite, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { kvGetJson, kvPutJson } from "./kv";
import { take, type Limit } from "./rateLimit";

// R50 (2026-12-17, D-092): 資料報表 → 照片加浮水印. The cropping and date watermark are done by the super admin's Google
// Apps Script (repo folder tools/gas/photo-watermark/, deployed as a Web App that runs as the owner of the Drive). This Worker only calls it:
// the Web App address and its secret stay in Cloudflare (GAS_WATERMARK_URL, GAS_WATERMARK_WEBHOOK_TOKEN), the page never
// sees them. Every admin may use it.
//   GET  /api/admin/watermark/folders          the date folders (from the script, read only)
//   POST /api/admin/watermark/run  {folderId}  one date folder (or a month folder), at most WEB_SECONDS per call
//   POST /api/admin/watermark/scan             new photos everywhere (same as the nightly run), at most WEB_SECONDS
// The page calls run / scan again until `done` (the script remembers what it has done: it skips photos that already
// have a _wm file). One Apps Script run may take up to 6 minutes, so each call asks for at most WEB_SECONDS.

export const WEB_SECONDS = 60;
/** waiting for the script: its WEB_SECONDS plus start-up and the redirect */
export const GAS_TIMEOUT_MS = 110_000;
export const WATERMARK_LIMIT: Limit = { limit: 60, windowMs: 10 * 60_000 };
export const FOLDERS_KEY = "watermark:folders:v1";
export const FOLDERS_TTL = 600;
const GAS_URL = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,200}\/exec$/;
const FOLDER_ID = /^[A-Za-z0-9_-]{10,100}$/;
const LIST_MAX = 2000;

export type WatermarkFolder = { id: string; name: string; path: string };
export type WatermarkResult = {
  done: boolean; processed: number; skippedAlreadyDone: number; skippedHeic: number; removedOrphans: number;
  remaining: number; moreFolders: boolean; errorCount: number; errors: string[]; archiveConflicts: string[]; seconds: number;
};

class GasError extends Error {
  constructor(readonly code: string, readonly status: number, readonly detail = "") { super(code); }
}

/** the Web App address when both settings are there and the address is an Apps Script /exec address; otherwise null */
export function gasConfig(env: Env): { url: string; token: string } | null {
  const url = (env.GAS_WATERMARK_URL ?? "").trim();
  const token = (env.GAS_WATERMARK_WEBHOOK_TOKEN ?? "").trim();
  if (!url || !token || !GAS_URL.test(url)) return null;
  return { url, token };
}

/** Calls the script (POST JSON, the secret in the body, never in the address) and returns its answer. */
export async function callGas(env: Env, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const config = gasConfig(env);
  if (!config) throw new GasError("WATERMARK_NOT_CONFIGURED", 409);
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: "POST", redirect: "follow",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, token: config.token }),
      signal: AbortSignal.timeout(GAS_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new GasError(name === "TimeoutError" || name === "AbortError" ? "WATERMARK_TIMEOUT" : "WATERMARK_UNREACHABLE", 504);
  }
  if (!response.ok) throw new GasError("WATERMARK_FAILED", 502);
  // Apps Script answers errors of its own (quota, deployment, permissions) as an HTML page with status 200
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await response.text()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    data = parsed as Record<string, unknown>;
  } catch { throw new GasError("WATERMARK_BAD_RESPONSE", 502); }
  if (data.status === "busy") throw new GasError("WATERMARK_BUSY", 409);
  if (data.status !== "ok") {
    const code = String(data.code ?? ""), message = String(data.message ?? "").slice(0, 200);
    if (code === "TOKEN_INVALID" || code === "TOKEN_NOT_SET") throw new GasError("WATERMARK_TOKEN_INVALID", 502);
    if (message.includes("找不到指定的資料夾")) throw new GasError("WATERMARK_FOLDER_NOT_FOUND", 404);
    throw new GasError("WATERMARK_FAILED", 502, message);
  }
  return data;
}

const text = (value: unknown, max = 200) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** the script's folder list, checked and newest first */
export function foldersFrom(data: Record<string, unknown>): WatermarkFolder[] {
  const list = Array.isArray(data.folders) ? data.folders : [];
  const out: WatermarkFolder[] = [];
  for (const item of list.slice(0, LIST_MAX)) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    const id = String(v.id ?? "");
    if (!FOLDER_ID.test(id)) continue;
    out.push({ id, name: text(v.name, 100), path: text(v.displayPath || v.name, 200) });
  }
  return out.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/** the script's run result, only the counts and names the page shows */
export function resultFrom(data: Record<string, unknown>): WatermarkResult {
  const d = (data.data && typeof data.data === "object" ? data.data : {}) as Record<string, unknown>;
  const errors = Array.isArray(d.errors) ? d.errors : [];
  const conflicts = Array.isArray(d.archiveConflicts) ? d.archiveConflicts : [];
  return {
    done: d.done === true || (d.done === undefined && d.timeLimitReached === false),
    processed: count(d.processed), skippedAlreadyDone: count(d.skippedAlreadyDone), skippedHeic: count(d.skippedHeic),
    removedOrphans: count(d.removedOrphans), remaining: count(d.remaining), moreFolders: d.moreFolders === true,
    errorCount: errors.length,
    errors: errors.slice(0, 20).map(e => text(e && typeof e === "object" ? (e as Record<string, unknown>).file : e, 150)),
    archiveConflicts: conflicts.slice(0, 20).map(c => text(c, 100)),
    seconds: typeof d.elapsedSeconds === "number" ? Math.round(d.elapsedSeconds) : 0,
  };
}

// the folders the page was last given (so /run only accepts one of them); Worker memory first, then KV
let lastFolders: { at: number; list: WatermarkFolder[] } | null = null;
async function knownFolders(env: Env, refresh: boolean): Promise<WatermarkFolder[]> {
  if (!refresh) {
    if (lastFolders && Date.now() - lastFolders.at < FOLDERS_TTL * 1000) return lastFolders.list;
    const kept = await kvGetJson<WatermarkFolder[]>(env, FOLDERS_KEY);
    if (Array.isArray(kept)) { lastFolders = { at: Date.now(), list: kept }; return kept; }
  }
  const list = foldersFrom(await callGas(env, { action: "listFolders" }));
  lastFolders = { at: Date.now(), list };
  await kvPutJson(env, FOLDERS_KEY, list, FOLDERS_TTL);
  return list;
}
/** for the tests */
export function forgetWatermarkFolders(): void { lastFolders = null; }

async function audit(ctx: FirestoreContext, actor: string, target: string, name: string, result: WatermarkResult): Promise<void> {
  if (result.processed + result.removedOrphans + result.errorCount === 0) return;
  const parts = [`加水印 ${result.processed} 張`];
  if (result.removedOrphans) parts.push(`移除 ${result.removedOrphans} 個原檔已刪除的水印檔`);
  if (result.errorCount) parts.push(`失敗 ${result.errorCount} 張`);
  await commit(ctx, [{ update: { name: docName(ctx, "auditLogs/" + randomId()), fields: toFields({ action: "photo_watermark", actorSub: actor,
    target, targetName: name + "（" + parts.join("、") + "）", createdAt: new Date() }) }, currentDocument: { exists: false } }]);
}

export async function handleWatermarkRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const routes: Record<string, "GET" | "POST"> = {
    "/api/admin/watermark/folders": "GET",
    "/api/admin/watermark/run": "POST",
    "/api/admin/watermark/scan": "POST",
  };
  const method = routes[url.pathname];
  if (!method) return url.pathname === "/api/admin/watermark" || url.pathname.startsWith("/api/admin/watermark/") ? fail("NOT_FOUND", 404) : null;
  if (request.method !== method) return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (method === "GET") {
      if (!gasConfig(env)) return json({ configured: false, folders: [] });
      if (!take("watermark:" + caller.userSub, WATERMARK_LIMIT)) return fail("TOO_MANY_REQUESTS", 429);
      return json({ configured: true, folders: await knownFolders(env, true), seconds: WEB_SECONDS });
    }
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (!gasConfig(env)) return fail("WATERMARK_NOT_CONFIGURED", 409);
    if (!take("watermark:" + caller.userSub, WATERMARK_LIMIT)) return fail("TOO_MANY_REQUESTS", 429);
    if (url.pathname.endsWith("/scan")) {
      const result = resultFrom(await callGas(env, { action: "scan", maxSeconds: WEB_SECONDS }));
      await audit(ctx, caller.userSub, "watermark:scan", "巡檢新照片", result);
      return json(result);
    }
    const folderId = typeof body.folderId === "string" ? body.folderId : "";
    if (!FOLDER_ID.test(folderId)) return fail("FOLDER_INVALID", 400);
    let folder = (await knownFolders(env, false)).find(f => f.id === folderId);
    if (!folder) folder = (await knownFolders(env, true)).find(f => f.id === folderId);
    if (!folder) return fail("WATERMARK_FOLDER_NOT_FOUND", 404);
    const result = resultFrom(await callGas(env, { action: "run", targetFolderId: folderId, maxSeconds: WEB_SECONDS }));
    await audit(ctx, caller.userSub, "watermark:" + folderId, folder.path, result);
    return json(result);
  } catch (error) {
    if (error instanceof GasError) return fail(error.code, error.status, error.detail ? { detail: error.detail } : {});
    return fail("WATERMARK_FAILED", 500);
  }
}
