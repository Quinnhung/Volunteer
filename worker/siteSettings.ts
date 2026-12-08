import type { Env } from "./env";
import type { FirestoreContext } from "./firestore";
import { FirestoreError, batchGet, commit, fromFields, getDocument, runQuery, toFields } from "./firestore";
import { getFirestoreContext } from "./gcp";
import { auditWrite, checkWrite, docName, fail, getCaller, json, readJson } from "./access";
import { htmlText, sanitizeHtml } from "./html";
import { kvGetJson, kvPutJson } from "./kv";
import {
  DEFAULT_PRIVACY_HTML, DEFAULT_PRIVACY_SEQ, DEFAULT_PRIVACY_VERSION, DEFAULT_THEME, PRIVACY_HTML_MAX, PRIVACY_TEXT_MAX,
  PRIVACY_VERSION_PATTERN, TEXT_FIELDS, cleanField, isTheme, mergeSettings, privacyVersion,
} from "../src/siteConfig";
import type { SiteSettings } from "../src/siteConfig";

// R22 (2026-12-05): site settings ("網站設定").
// - GET /api/public/site: no login. Only the display texts and the colour set (defaults filled in), nothing else from
//   the settings document. R23: read from this Worker's memory (60 seconds), then Workers KV, then Firestore. Saving
//   writes the new settings to KV (kept until the next save); a KV miss fills it for an hour. A change reaches every
//   page within about a minute; "?fresh=1" skips memory and KV (used by the browser that just saved).
// - GET/POST /api/admin/site-settings: super admin. POST replaces all display texts and the colour set (empty or the
//   default = use the default), with Origin and CSRF checks, an updateTime precondition and an audit log entry.
// - POST /api/admin/site-settings/privacy: super admin. A changed privacy notice (HTML, cleaned by the announcement
//   sanitizer) becomes a new version; the full text of every version is kept in privacyNotices/{version}.
// - GET /api/admin/site-settings/privacy/{version}: full text of one version.
// - POST /api/admin/site-settings/member-gate: super admin (R32, D-073). {closed: true|false} closes or opens the door
//   for new members. Stored as memberGate in the same document and shown to everyone through /api/public/site (the
//   home page then says that only members can log in). The login itself always reads the document, not the copies.

export const SETTINGS_PATH = "system/siteSettings";
const KV_KEY = "public:site:v1";
const KV_FILL_SECONDS = 3600;
const CACHE_MS = 60_000;
const HISTORY_MAX = 100;
let cache: { at: number; settings: SiteSettings } | null = null;

type Doc = { exists: boolean; fields: Parameters<typeof fromFields>[0]; updateTime?: string };

function overridesOf(values: ReturnType<typeof fromFields>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of TEXT_FIELDS) if (typeof values[field.key] === "string") result[field.key] = values[field.key] as string;
  if (typeof values.theme === "string") result.theme = values.theme;
  return result;
}

/** R32: is the door closed for new members (only members and invited people may log in)? */
export function gateClosedOf(values: ReturnType<typeof fromFields>): boolean {
  return values.memberGate === "closed";
}

/** What everyone sees: the display texts and colour set, plus the member gate (R32). */
function publicOf(values: ReturnType<typeof fromFields>): SiteSettings {
  return mergeSettings({ ...overridesOf(values), memberGate: gateClosedOf(values) ? "closed" : "open" });
}

export type PrivacyNotice = { version: string; seq: number; html: string; isDefault: boolean };

/** Current privacy notice from the settings document, or the built-in one. */
export function privacyOf(values: ReturnType<typeof fromFields>): PrivacyNotice {
  const version = values.privacyVersion;
  const html = values.privacyHtml;
  const seq = values.privacySeq;
  if (typeof version === "string" && PRIVACY_VERSION_PATTERN.test(version) && typeof html === "string" && typeof seq === "number") {
    return { version, seq, html: sanitizeHtml(html), isDefault: false };
  }
  return { version: DEFAULT_PRIVACY_VERSION, seq: DEFAULT_PRIVACY_SEQ, html: DEFAULT_PRIVACY_HTML, isDefault: true };
}

export async function readPrivacy(ctx: FirestoreContext): Promise<PrivacyNotice> {
  const doc = await getDocument(ctx, SETTINGS_PATH);
  return privacyOf(fromFields(doc.fields));
}

/** Site settings as everyone sees them (memory → KV → Firestore). R26: also used by the LINE bot. */
export async function publicSettings(env: Env, fresh: boolean): Promise<SiteSettings> {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.settings;
  if (!fresh) {
    const stored = await kvGetJson<Record<string, unknown>>(env, KV_KEY);
    if (stored && typeof stored === "object") {
      const settings = mergeSettings(stored); // checked again: a bad value falls back to the default
      cache = { at: Date.now(), settings };
      return settings;
    }
  }
  const doc = await getDocument(await getFirestoreContext(env), SETTINGS_PATH);
  const settings = publicOf(fromFields(doc.fields));
  cache = { at: Date.now(), settings };
  if (!fresh) await kvPutJson(env, KV_KEY, settings, KV_FILL_SECONDS);
  return settings;
}

async function namesOf(ctx: FirestoreContext, subs: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(subs.filter(sub => sub !== "built-in" && /^[A-Za-z0-9_-]{1,128}$/.test(sub)))];
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  const docs = await batchGet(ctx, unique.map(sub => "users/" + sub));
  for (const sub of unique) {
    const name = fromFields(docs.get("users/" + sub)?.fields).displayName;
    if (typeof name === "string" && name) names.set(sub, name);
  }
  return names;
}

async function adminView(ctx: FirestoreContext): Promise<Response> {
  const [doc, history] = await Promise.all([
    getDocument(ctx, SETTINGS_PATH),
    runQuery(ctx, "privacyNotices", { limit: HISTORY_MAX, select: ["version", "seq", "createdAt", "createdBy", "builtIn"] }),
  ]);
  const values = fromFields(doc.fields);
  const privacy = privacyOf(values);
  const items = history.map(item => fromFields(item.fields))
    .filter(item => typeof item.version === "string")
    .sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0));
  const names = await namesOf(ctx, [values.updatedBy, values.privacyUpdatedBy, ...items.map(item => item.createdBy)].filter((s): s is string => typeof s === "string"));
  const nameOf = (sub: unknown) => (typeof sub === "string" ? names.get(sub) ?? "" : "");
  return json({
    overrides: overridesOf(values),
    updatedAt: values.updatedAt ?? null,
    updatedByName: nameOf(values.updatedBy),
    privacy: { ...privacy, updatedAt: values.privacyUpdatedAt ?? null, updatedByName: nameOf(values.privacyUpdatedBy) },
    history: items.map(item => ({
      version: item.version, createdAt: item.createdAt ?? null, builtIn: item.builtIn === true, createdByName: nameOf(item.createdBy),
    })),
  });
}

function isConflict(error: unknown): boolean {
  return error instanceof FirestoreError && (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS" || error.status === 409);
}
const precondition = (doc: Doc) => (doc.exists && doc.updateTime ? { updateTime: doc.updateTime } : { exists: false });

async function saveSettings(env: Env, ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  const values = body.values;
  if (!values || typeof values !== "object" || Array.isArray(values)) return fail("INVALID_SITE_SETTINGS", 400);
  const input = values as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!TEXT_FIELDS.some(field => field.key === key)) return fail("INVALID_SITE_FIELD", 400, { field: key });
  const fields: Record<string, string | Date> = {};
  for (const field of TEXT_FIELDS) {
    const raw = input[field.key];
    if (raw === undefined || raw === null) continue;
    const text = cleanField(field, raw);
    if (text === null) return fail("INVALID_SITE_FIELD", 400, { field: field.key });
    // only what differs from the default is stored; "" is stored only for fields that may be hidden
    if (text === field.def || (text === "" && !field.blankable)) continue;
    fields[field.key] = text;
  }
  const theme = body.theme ?? DEFAULT_THEME;
  if (!isTheme(theme)) return fail("INVALID_THEME", 400);
  if (theme !== DEFAULT_THEME) fields.theme = theme;
  const now = new Date();
  fields.updatedAt = now;
  fields.updatedBy = actor;
  const doc = await getDocument(ctx, SETTINGS_PATH);
  try {
    await commit(ctx, [
      {
        update: { name: docName(ctx, SETTINGS_PATH), fields: toFields(fields) },
        // every display field is in the mask, so the ones left out (= default) are removed from the document
        updateMask: { fieldPaths: [...TEXT_FIELDS.map(field => field.key), "theme", "updatedAt", "updatedBy"] },
        currentDocument: precondition(doc),
      },
      auditWrite(ctx, actor, "site_settings_update", SETTINGS_PATH, now),
    ]);
  } catch (error) {
    if (isConflict(error)) return fail("SITE_SETTINGS_CHANGED", 409);
    throw error;
  }
  // R32: the member gate is not part of this form; keep it as it is
  const settings = mergeSettings({ ...fields, memberGate: gateClosedOf(fromFields(doc.fields)) ? "closed" : "open" });
  cache = { at: Date.now(), settings };
  await kvPutJson(env, KV_KEY, settings); // R23: kept until the next save
  return json({ ok: true, settings });
}

/** R32: close or open the door for new members (super admin). */
async function saveMemberGate(env: Env, ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  if (typeof body.closed !== "boolean") return fail("INVALID_REQUEST", 400);
  const doc = await getDocument(ctx, SETTINGS_PATH);
  const values = fromFields(doc.fields);
  if (gateClosedOf(values) === body.closed) return json({ ok: true, changed: false, settings: publicOf(values) });
  const now = new Date();
  try {
    await commit(ctx, [
      {
        update: {
          name: docName(ctx, SETTINGS_PATH),
          fields: toFields({ memberGate: body.closed ? "closed" : "open", memberGateUpdatedAt: now, memberGateUpdatedBy: actor }),
        },
        updateMask: { fieldPaths: ["memberGate", "memberGateUpdatedAt", "memberGateUpdatedBy"] },
        currentDocument: precondition(doc),
      },
      auditWrite(ctx, actor, body.closed ? "member_gate_close" : "member_gate_open", SETTINGS_PATH, now),
    ]);
  } catch (error) {
    if (isConflict(error)) return fail("SITE_SETTINGS_CHANGED", 409);
    throw error;
  }
  const settings = publicOf({ ...values, memberGate: body.closed ? "closed" : "open" });
  cache = { at: Date.now(), settings };
  await kvPutJson(env, KV_KEY, settings);
  return json({ ok: true, changed: true, settings });
}

async function savePrivacy(ctx: FirestoreContext, actor: string, body: Record<string, unknown>): Promise<Response> {
  if (typeof body.html !== "string" || body.html.length > PRIVACY_HTML_MAX * 2) return fail("INVALID_PRIVACY_NOTICE", 400);
  const html = sanitizeHtml(body.html);
  const text = htmlText(html);
  if (!text || Array.from(text).length > PRIVACY_TEXT_MAX || html.length > PRIVACY_HTML_MAX) return fail("INVALID_PRIVACY_NOTICE", 400);
  const doc = await getDocument(ctx, SETTINGS_PATH);
  const current = privacyOf(fromFields(doc.fields));
  if (html === current.html) return json({ ok: true, changed: false, version: current.version });
  const now = new Date();
  const seq = current.seq + 1;
  const version = privacyVersion(seq, now);
  const writes: Array<Record<string, unknown>> = [
    {
      update: {
        name: docName(ctx, SETTINGS_PATH),
        fields: toFields({ privacyVersion: version, privacySeq: seq, privacyHtml: html, privacyUpdatedAt: now, privacyUpdatedBy: actor }),
      },
      updateMask: { fieldPaths: ["privacyVersion", "privacySeq", "privacyHtml", "privacyUpdatedAt", "privacyUpdatedBy"] },
      currentDocument: precondition(doc),
    },
    {
      update: { name: docName(ctx, "privacyNotices/" + version), fields: toFields({ version, seq, html, createdAt: now, createdBy: actor, builtIn: false }) },
      currentDocument: { exists: false },
    },
    auditWrite(ctx, actor, "privacy_notice_update", "privacyNotices/" + version, now),
  ];
  // the first change also keeps the built-in text, so every version applicants agreed to can be looked up
  if (current.isDefault) {
    const baseline = await getDocument(ctx, "privacyNotices/" + DEFAULT_PRIVACY_VERSION);
    if (!baseline.exists) {
      writes.push({
        update: {
          name: docName(ctx, "privacyNotices/" + DEFAULT_PRIVACY_VERSION),
          fields: toFields({ version: DEFAULT_PRIVACY_VERSION, seq: DEFAULT_PRIVACY_SEQ, html: DEFAULT_PRIVACY_HTML, createdAt: new Date("2026-12-05T00:00:00+08:00"), createdBy: "built-in", builtIn: true }),
        },
        currentDocument: { exists: false },
      });
    }
  }
  try {
    await commit(ctx, writes);
  } catch (error) {
    if (isConflict(error)) return fail("SITE_SETTINGS_CHANGED", 409);
    throw error;
  }
  return json({ ok: true, changed: true, version });
}

async function privacyVersionView(ctx: FirestoreContext, version: string): Promise<Response> {
  const doc = await getDocument(ctx, "privacyNotices/" + version);
  if (!doc.exists) {
    if (version === DEFAULT_PRIVACY_VERSION) return json({ version, html: DEFAULT_PRIVACY_HTML, createdAt: null, builtIn: true, createdByName: "" });
    return fail("NOT_FOUND", 404);
  }
  const values = fromFields(doc.fields);
  const names = await namesOf(ctx, typeof values.createdBy === "string" ? [values.createdBy] : []);
  return json({
    version, html: sanitizeHtml(typeof values.html === "string" ? values.html : ""), createdAt: values.createdAt ?? null,
    builtIn: values.builtIn === true, createdByName: typeof values.createdBy === "string" ? names.get(values.createdBy) ?? "" : "",
  });
}

export async function handleSiteSettingsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/public/site") {
    if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
    try {
      return json({ settings: await publicSettings(env, url.searchParams.get("fresh") === "1") });
    } catch {
      return fail("SITE_INTERNAL_ERROR", 500);
    }
  }
  if (path !== "/api/admin/site-settings" && !path.startsWith("/api/admin/site-settings/")) return null;
  const versionMatch = path.match(/^\/api\/admin\/site-settings\/privacy\/([^/]+)$/);
  const isPrivacy = path === "/api/admin/site-settings/privacy";
  const isGate = path === "/api/admin/site-settings/member-gate";
  const isMain = path === "/api/admin/site-settings";
  if (!isMain && !isPrivacy && !isGate && !versionMatch) return fail("NOT_FOUND", 404);
  if (versionMatch && !PRIVACY_VERSION_PATTERN.test(versionMatch[1])) return fail("NOT_FOUND", 404);
  const method = request.method;
  if (((isPrivacy || isGate) && method !== "POST") || (versionMatch && method !== "GET") || (isMain && method !== "GET" && method !== "POST")) {
    return fail("METHOD_NOT_ALLOWED", 405);
  }
  try {
    const ctx = await getFirestoreContext(env);
    const caller = await getCaller(request, env, ctx);
    if (!caller) return fail("LOGIN_REQUIRED", 401);
    if (caller.adminRole !== "super_admin") return fail("FORBIDDEN", 403);
    if (method === "GET") return versionMatch ? await privacyVersionView(ctx, versionMatch[1]) : await adminView(ctx);
    const blocked = await checkWrite(request, env, url, caller);
    if (blocked) return blocked;
    const body = await readJson(request);
    if (!body) return fail("INVALID_JSON", 400);
    if (isGate) return await saveMemberGate(env, ctx, caller.userSub, body);
    return isPrivacy ? await savePrivacy(ctx, caller.userSub, body) : await saveSettings(env, ctx, caller.userSub, body);
  } catch {
    return fail("SITE_INTERNAL_ERROR", 500);
  }
}

/** Test hook: forget the 60-second copy. */
export function clearSiteCache(): void {
  cache = null;
}
