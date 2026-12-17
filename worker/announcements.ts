import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, cleanText, docName, fail, getCaller, json, randomId, readJson } from "./access";
import { htmlText, sanitizeHtml, textToHtml } from "./html";
import { kvDelete, kvGetJson, kvPutJson } from "./kv";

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
/** what signed-in volunteers and admins (and LINE 最新公告) see: the newest published, pinned first */
const MEMBERS_MAX = 50;
/** R46: published announcements considered when building the lists (only a few small fields are read for each) */
const PUBLISHED_SCAN_MAX = 1000;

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

type NewsItem = ReturnType<typeof view>;
type NewsLists = { members: NewsItem[]; public: NewsItem[] };

/**
 * R46 (D-088): both lists from Firestore. Before, every signed-in page load read every published announcement (up to
 * 200, in no particular order, so with more than 200 the newest could be missing). Now a few small fields of all
 * published announcements are read, the newest are chosen, and only those are read in full — and the result is kept in
 * Workers KV until the next change (membersNews, publicNews).
 */
async function loadLists(ctx: FirestoreContext): Promise<NewsLists> {
  const light = await runQuery(ctx, "announcements", {
    filters: [{ field: "status", op: "EQUAL", value: "published" }], select: ["pinned", "publishedAt", "updatedAt", "audience", "status"], limit: PUBLISHED_SCAN_MAX,
  });
  const order = sortItems(light.map((doc) => {
    const v = fromFields(doc.fields);
    return { id: doc.id, pinned: v.pinned === true, publishedAt: v.publishedAt ?? null, updatedAt: v.updatedAt ?? null, audience: audienceOf(v), status: str(v.status) };
  }).filter((item) => ID_PATTERN.test(item.id) && item.status === "published"));
  const memberIds = order.slice(0, MEMBERS_MAX).map((item) => item.id);
  const publicIds = order.filter((item) => item.audience === "public").slice(0, PUBLIC_MAX).map((item) => item.id);
  const ids = [...new Set([...memberIds, ...publicIds])];
  const docs = ids.length ? await batchGet(ctx, ids.map((id) => "announcements/" + id)) : new Map();
  const full = (id: string) => {
    const doc = docs.get("announcements/" + id);
    if (!doc?.exists) return null;
    const v = fromFields(doc.fields);
    return v.status === "published" ? view(id, v, false) : null; // changed between the two reads: left out
  };
  const pick = (list: string[]) => list.map(full).filter((item): item is NewsItem => item !== null);
  return { members: pick(memberIds), public: pick(publicIds).filter((item) => item.audience === "public") };
}

/** R28 (LINE 最新公告): the announcements a signed-in volunteer sees, in the same order, as plain text. */
export async function announcementsForLine(env: Env, ctx: FirestoreContext, max: number): Promise<Array<{ title: string; text: string; pinned: boolean; publishedAt: string | null }>> {
  const items = await membersNews(env, ctx);
  return items.slice(0, max).map((item) => ({
    title: item.title, text: htmlText(item.body), pinned: item.pinned,
    publishedAt: typeof item.publishedAt === "string" ? item.publishedAt : typeof item.updatedAt === "string" ? item.updatedAt : null,
  }));
}



// R23: the public list (home page, no login) is read from this Worker's memory (60 s), then Workers KV, then Firestore.
// Every change by an admin writes the new public list to KV (kept until the next change); a KV miss fills it for an
// hour. R46 (D-088): the list for signed-in volunteers and admins (and LINE 最新公告) is kept the same way, so a page
// load reads no announcements from Firestore (before: every published announcement, on every load).
const NEWS_KEY = "public:news:v1";
export const MEMBERS_NEWS_KEY = "members:news:v1";
let membersMemory: { at: number; items: NewsItem[] } | null = null;
const NEWS_MEMORY_MS = 60_000;
let newsMemory: { at: number; items: unknown[] } | null = null;

async function publicNews(env: Env): Promise<unknown[]> {
  if (newsMemory && Date.now() - newsMemory.at < NEWS_MEMORY_MS) return newsMemory.items;
  const stored = await kvGetJson<{ items?: unknown }>(env, NEWS_KEY);
  if (stored && Array.isArray(stored.items)) {
    newsMemory = { at: Date.now(), items: stored.items };
    return stored.items;
  }
  return (await storeLists(env, await getFirestoreContext(env), 3600)).public;
}

/** After a change: rebuild both lists from Firestore and keep them in KV until the next change. */
async function refreshPublicNews(env: Env, ctx: FirestoreContext): Promise<void> {
  try {
    await storeLists(env, ctx);
  } catch {
    // the next visit reads Firestore again (an old list must not stay in KV until the next change)
    newsMemory = null;
    membersMemory = null;
    await kvDelete(env, NEWS_KEY);
    await kvDelete(env, MEMBERS_NEWS_KEY);
  }
}

/** Test hook: forget the 60-second copy. */
export function clearNewsMemory(): void {
  newsMemory = null;
  membersMemory = null;
}

/** Both lists from Firestore into KV: kept until the next change (`ttl` undefined) or for an hour (filling a miss). */
async function storeLists(env: Env, ctx: FirestoreContext, ttl?: number): Promise<NewsLists> {
  const lists = await loadLists(ctx);
  newsMemory = { at: Date.now(), items: lists.public };
  membersMemory = { at: Date.now(), items: lists.members };
  await kvPutJson(env, NEWS_KEY, { items: lists.public }, ttl);
  await kvPutJson(env, MEMBERS_NEWS_KEY, { items: lists.members }, ttl);
  return lists;
}

/** R46: the list signed-in volunteers and admins see (memory 60 s → KV → Firestore). */
async function membersNews(env: Env, ctx: FirestoreContext): Promise<NewsItem[]> {
  if (membersMemory && Date.now() - membersMemory.at < NEWS_MEMORY_MS) return membersMemory.items;
  const stored = await kvGetJson<{ items?: unknown }>(env, MEMBERS_NEWS_KEY);
  if (stored && Array.isArray(stored.items)) {
    membersMemory = { at: Date.now(), items: stored.items as NewsItem[] };
    return membersMemory.items;
  }
  return (await storeLists(env, ctx, 3600)).members;
}

async function listAll(ctx: FirestoreContext): Promise<Response> {
  const docs = await runQuery(ctx, "announcements", { limit: 500 });
  return json({ items: sortItems(docs.map((doc) => view(doc.id, fromFields(doc.fields), true))) });
}

// R52 (2026-12, D-094): only one announcement is pinned. Pinning one unpins the others in the same write (and the
// answer names them, so the page can say 「已取消『○○』的置頂」). Usually there is one other at most; the query reads
// only the title of pinned announcements (a single-field filter, no composite index).
const PINNED_SCAN_MAX = 20;
async function otherPinned(ctx: FirestoreContext, id: string): Promise<Array<{ id: string; title: string }>> {
  const docs = await runQuery(ctx, "announcements", { filters: [{ field: "pinned", op: "EQUAL", value: true }], select: ["title"], limit: PINNED_SCAN_MAX });
  return docs.filter((doc) => doc.id !== id).map((doc) => ({ id: doc.id, title: str(fromFields(doc.fields).title) }));
}
function unpinWrites(ctx: FirestoreContext, others: Array<{ id: string }>, now: Date): Array<Record<string, unknown>> {
  return others.map((other) => ({
    update: { name: docName(ctx, "announcements/" + other.id), fields: toFields({ pinned: false, updatedAt: now }) },
    updateMask: { fieldPaths: ["pinned", "updatedAt"] },
    currentDocument: { exists: true },
  }));
}

async function create(ctx: FirestoreContext, actor: string, raw: Record<string, unknown>): Promise<Response> {
  const input = parseInput(raw, false);
  if (input instanceof Response) return input;
  const id = randomId();
  const now = new Date();
  const path = "announcements/" + id;
  const others = input.pinned ? await otherPinned(ctx, id) : [];
  await commit(ctx, [
    ...unpinWrites(ctx, others, now),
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
  return json({ id, unpinned: others.map((other) => other.title) }, 201);
}

async function update(ctx: FirestoreContext, actor: string, id: string, raw: Record<string, unknown>, remove: boolean): Promise<Response> {
  const path = "announcements/" + id;
  const doc = await getDocument(ctx, path);
  if (!doc.exists || !doc.updateTime) return fail("NOT_FOUND", 404);
  const now = new Date();
  let write: Record<string, unknown>;
  let others: Array<{ id: string; title: string }> = [];
  if (remove) {
    write = { delete: docName(ctx, path), currentDocument: { updateTime: doc.updateTime } };
  } else {
    const input = parseInput(raw, true);
    if (input instanceof Response) return input;
    if (Object.keys(input).length === 0) return fail("NOTHING_TO_UPDATE", 400);
    const current = fromFields(doc.fields);
    const fields: Record<string, string | boolean | Date | null> = { ...input, updatedAt: now };
    if (input.status === "published" && current.status !== "published") fields.publishedAt = now;
    if (input.pinned === true) others = await otherPinned(ctx, id);
    write = {
      update: { name: docName(ctx, path), fields: toFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) },
      currentDocument: { updateTime: doc.updateTime },
    };
  }
  try {
    await commit(ctx, [write, ...unpinWrites(ctx, others, now), auditWrite(ctx, actor, remove ? "announcement_delete" : "announcement_update", path, now)]);
  } catch (error) {
    if (error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.status === 409)) return fail("ANNOUNCEMENT_CHANGED", 409);
    throw error;
  }
  return json({ ok: true, unpinned: others.map((other) => other.title) });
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
      return json({ items: await membersNews(env, ctx) });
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
