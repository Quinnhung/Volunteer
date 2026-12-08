import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, cleanText, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { htmlText, sanitizeHtml, textToHtml } from "./html";
import { kvGetJson, kvPutJson } from "./kv";

// R13 (2026-12-04): announcements. Admins create, edit, publish / unpublish, pin and delete;
// approved volunteers and admins read published announcements (pinned first, newest first).
// R17 (2026-12-04): audience "public" (also shown on the home page without login) or "volunteers";
// the body is HTML from the simple editor, cleaned by an allowlist sanitizer on save and on read.
// Announcements saved before R17 have plain-text bodies (no format field) and are converted on read.

const ID_PATTERN = /^[A-Za-z0-9]{20}$/;
const STATUSES = ["draft", "published"] as const;
const AUDIENCES = ["public", "volunteers"] as const;
const BODY_TEXT_MAX = 5000;
const BODY_HTML_MAX = 20000;
const PUBLIC_MAX = 10;

function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function ms(value: unknown): number { const t = typeof value === "string" ? Date.parse(value) : NaN; return Number.isNaN(t) ? 0 : t; }

type Input = { title?: string; body?: string; format?: string; status?: string; pinned?: boolean; audience?: string };

function parseInput(raw: Record<string, unknown>, partial: boolean): Input | Response {
  const out: Input = {};
  if (!partial || raw.title !== undefined) {
    const title = cleanText(raw.title, 60, true);
    if (title === null) return fail("INVALID_ANNOUNCEMENT_TITLE", 400);
    out.title = title;
  }
  if (!partial || raw.body !== undefined) {
    if (typeof raw.body !== "string" || raw.body.length > BODY_HTML_MAX * 2) return fail("INVALID_ANNOUNCEMENT_BODY", 400);
    const body = sanitizeHtml(raw.body);
    const text = htmlText(body);
    if (!text || Array.from(text).length > BODY_TEXT_MAX || body.length > BODY_HTML_MAX) return fail("INVALID_ANNOUNCEMENT_BODY", 400);
    out.body = body;
    out.format = "html";
  }
  if (raw.audience !== undefined || !partial) {
    const audience = raw.audience ?? "volunteers";
    if (typeof audience !== "string" || !(AUDIENCES as readonly string[]).includes(audience)) return fail("INVALID_AUDIENCE", 400);
    out.audience = audience;
  }
  if (raw.status !== undefined || !partial) {
    const status = raw.status ?? "draft";
    if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status)) return fail("INVALID_STATUS", 400);
    out.status = status;
  }
  if (raw.pinned !== undefined || !partial) {
    const pinned = raw.pinned ?? false;
    if (typeof pinned !== "boolean") return fail("INVALID_PINNED", 400);
    out.pinned = pinned;
  }
  return out;
}

function bodyHtml(v: ReturnType<typeof fromFields>): string {
  return v.format === "html" ? sanitizeHtml(str(v.body)) : textToHtml(str(v.body));
}
function audienceOf(v: ReturnType<typeof fromFields>): "public" | "volunteers" {
  return v.audience === "public" ? "public" : "volunteers";
}
function view(id: string, v: ReturnType<typeof fromFields>, admin: boolean) {
  const base = { id, title: str(v.title), body: bodyHtml(v), audience: audienceOf(v), pinned: v.pinned === true, publishedAt: v.publishedAt ?? null, updatedAt: v.updatedAt ?? null };
  return admin ? { ...base, status: str(v.status), createdAt: v.createdAt ?? null } : base;
}

function sortItems<T extends { pinned: boolean; publishedAt: unknown; updatedAt?: unknown }>(items: T[]): T[] {
  return items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || ms(b.publishedAt ?? b.updatedAt) - ms(a.publishedAt ?? a.updatedAt));
}

async function publishedItems(ctx: FirestoreContext, onlyPublic: boolean) {
  const docs = await runQuery(ctx, "announcements", { filters: [{ field: "status", op: "EQUAL", value: "published" }], limit: 200 });
  const items = sortItems(docs.map((doc) => view(doc.id, fromFields(doc.fields), false)))
    .filter((item) => !onlyPublic || item.audience === "public");
  return items.slice(0, onlyPublic ? PUBLIC_MAX : 50);
}

/** R28 (LINE 最新公告): the announcements a signed-in volunteer sees, in the same order, as plain text. */
export async function announcementsForLine(ctx: FirestoreContext, max: number): Promise<Array<{ title: string; text: string; pinned: boolean; publishedAt: string | null }>> {
  const items = await publishedItems(ctx, false);
  return items.slice(0, max).map((item) => ({
    title: item.title, text: htmlText(item.body), pinned: item.pinned,
    publishedAt: typeof item.publishedAt === "string" ? item.publishedAt : typeof item.updatedAt === "string" ? item.updatedAt : null,
  }));
}

async function listPublished(ctx: FirestoreContext, onlyPublic: boolean): Promise<Response> {
  return json({ items: await publishedItems(ctx, onlyPublic) });
}

// R23: the public list (home page, no login) is read from this Worker's memory (60 s), then Workers KV, then Firestore.
// Every change by an admin writes the new public list to KV (kept until the next change); a KV miss fills it for an
// hour. The list for signed-in volunteers is always read from Firestore.
const NEWS_KEY = "public:news:v1";
const NEWS_MEMORY_MS = 60_000;
let newsMemory: { at: number; items: unknown[] } | null = null;

async function publicNews(env: Env): Promise<unknown[]> {
  if (newsMemory && Date.now() - newsMemory.at < NEWS_MEMORY_MS) return newsMemory.items;
  const stored = await kvGetJson<{ items?: unknown }>(env, NEWS_KEY);
  if (stored && Array.isArray(stored.items)) {
    newsMemory = { at: Date.now(), items: stored.items };
    return stored.items;
  }
  const items = await publishedItems(await getFirestoreContext(env), true);
  newsMemory = { at: Date.now(), items };
  await kvPutJson(env, NEWS_KEY, { items }, 3600);
  return items;
}

/** After a change: rebuild the public list from Firestore and keep it in KV until the next change. */
async function refreshPublicNews(env: Env, ctx: FirestoreContext): Promise<void> {
  try {
    const items = await publishedItems(ctx, true);
    newsMemory = { at: Date.now(), items };
    await kvPutJson(env, NEWS_KEY, { items });
  } catch {
    newsMemory = null; // the next home page visit reads Firestore
  }
}

/** Test hook: forget the 60-second copy. */
export function clearNewsMemory(): void {
  newsMemory = null;
}

async function listAll(ctx: FirestoreContext): Promise<Response> {
  const docs = await runQuery(ctx, "announcements", { limit: 500 });
  return json({ items: sortItems(docs.map((doc) => view(doc.id, fromFields(doc.fields), true))) });
}

async function create(ctx: FirestoreContext, actor: string, raw: Record<string, unknown>): Promise<Response> {
  const input = parseInput(raw, false);
  if (input instanceof Response) return input;
  const id = randomId();
  const now = new Date();
  const path = "announcements/" + id;
  await commit(ctx, [
    {
      update: {
        name: docName(ctx, path),
        fields: toFields({
          title: input.title!, body: input.body!, format: "html", audience: input.audience!, status: input.status!, pinned: input.pinned!,
          createdBy: actor, createdAt: now, updatedAt: now, publishedAt: input.status === "published" ? now : null,
        }),
      },
      currentDocument: { exists: false },
    },
    auditWrite(ctx, actor, "announcement_create", path, now),
  ]);
  return json({ id }, 201);
}

async function update(ctx: FirestoreContext, actor: string, id: string, raw: Record<string, unknown>, remove: boolean): Promise<Response> {
  const path = "announcements/" + id;
  const doc = await getDocument(ctx, path);
  if (!doc.exists || !doc.updateTime) return fail("NOT_FOUND", 404);
  const now = new Date();
  let write: Record<string, unknown>;
  if (remove) {
    write = { delete: docName(ctx, path), currentDocument: { updateTime: doc.updateTime } };
  } else {
    const input = parseInput(raw, true);
    if (input instanceof Response) return input;
    if (Object.keys(input).length === 0) return fail("NOTHING_TO_UPDATE", 400);
    const current = fromFields(doc.fields);
    const fields: Record<string, string | boolean | Date | null> = { ...input, updatedAt: now };
    if (input.status === "published" && current.status !== "published") fields.publishedAt = now;
    write = {
      update: { name: docName(ctx, path), fields: toFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) },
      currentDocument: { updateTime: doc.updateTime },
    };
  }
  try {
    await commit(ctx, [write, auditWrite(ctx, actor, remove ? "announcement_delete" : "announcement_update", path, now)]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("ANNOUNCEMENT_CHANGED", 409);
    throw error;
  }
  return json({ ok: true });
}

export async function handleAnnouncementRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const isPublic = path === "/api/announcements";
  // R17: published announcements marked "public", for the home page (no login needed)
  if (path === "/api/public/announcements") {
    if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
    try {
      return json({ items: await publicNews(env) });
    } catch {
      return fail("ANNOUNCEMENT_INTERNAL_ERROR", 500);
    }
  }
  const isAdminList = path === "/api/admin/announcements";
  const match = path.match(/^\/api\/admin\/announcements\/([^/]+)(\/delete)?$/);
  if (!isPublic && !isAdminList && !match && !path.startsWith("/api/admin/announcements/")) return null;
  if (!isPublic && !isAdminList && !match) return fail("NOT_FOUND", 404);
  if (match && !ID_PATTERN.test(match[1])) return fail("NOT_FOUND", 404);
  const method = request.method;
  if (isPublic && method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
  if (match && method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  if (isAdminList && method !== "GET" && method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (isPublic) {
      if (caller.volunteerStatus !== "active" && !caller.adminRole) return fail("FORBIDDEN", 403);
      return await listPublished(ctx, false);
    }
    if (!caller.adminRole) return fail("FORBIDDEN", 403);
    if (method === "GET") return await listAll(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    const result = isAdminList ? await create(ctx, caller.userSub, body) : await update(ctx, caller.userSub, match![1], body, Boolean(match![2]));
    if (result.ok) await refreshPublicNews(env, ctx);
    return result;
  } catch {
    return fail("ANNOUNCEMENT_INTERNAL_ERROR", 500);
  }
}
