import type { Env } from "./env";
import { handleDriveRequest } from "./drive";
import { handlePhotoRequest } from "./photos";
import { handleApplicationRequest } from "./applications";
import { handleAdminAccountsRequest } from "./admins";
import { handleSchedulingRequest } from "./scheduling";
import { handleRosterRequest } from "./roster";
import { handleAnnouncementRequest } from "./announcements";
import { handleIssueRequest } from "./issues";
import { handleSheetsRequest } from "./sheets";
import { handleDutyRecordRequest } from "./dutyRecord";
import { handleWatermarkRequest } from "./watermark";
import { handleBackupRequest, runAutoBackupStep } from "./backup";
import { handleBackfillRequest } from "./backfill";
import { handleArchiveRequest } from "./archive";
import { handleRestoreRequest } from "./restore";
import { appManifest } from "./appManifest";
import { handleSiteSettingsRequest } from "./siteSettings";
import { handleLineBotRequest } from "./line-bot";
import { INVITE_TOKEN, decideLogin, handleInviteRequest, inviteHash, inviteTokenValid, loginPaths } from "./invites";
import { handleLogout, handleMe } from "./auth-api";
import { getFirestoreContext } from "./gcp";
import { FirestoreError, QUOTA_TEXT, batchGet, commit, firestoreQuotaHits, nextQuotaReset, toFields } from "./firestore";
import { createSessionWrites, isSessionConfigured, removeEndedSessions, sessionCookie } from "./session";
import { errorCodeOf, logEntry } from "./requestLog";
import { bodyLimitFor, declaredTooLarge } from "./body";

interface OAuthState {
  state: string;
  nonce: string;
  codeVerifier: string;
  expiresAt: number;
  /** R32: invitation token from "/?invite=", carried through LINE inside this signed, HttpOnly cookie */
  invite?: string;
}

interface LineTokenResponse {
  id_token?: string;
}

interface LineIdTokenClaims {
  iss?: string;
  sub?: string;
  aud?: string;
  exp?: number;
  nonce?: string;
  name?: string;
  picture?: string;
}

const STATE_COOKIE = "__Host-vfs_line_oauth";
const STATE_TTL_SECONDS = 300;
const LINE_AUTHORIZE_URL = "https://access.line.me/oauth2/v2.1/authorize";
const LINE_TOKEN_URL = "https://api.line.me/oauth2/v2.1/token";
const LINE_VERIFY_URL = "https://api.line.me/oauth2/v2.1/verify";

const encoder = new TextEncoder();

function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers });
}

function isLineConfigured(env: Env): boolean {
  return Boolean(
    env.LINE_LOGIN_CHANNEL_ID &&
      env.LINE_LOGIN_CHANNEL_SECRET &&
      env.LINE_LOGIN_CALLBACK_URL &&
      env.LINE_OAUTH_STATE_SECRET &&
      env.LINE_OAUTH_STATE_SECRET.length >= 32,
  );
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function createPkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

async function importStateKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signOAuthState(payload: OAuthState, secret: string): Promise<string> {
  const encodedPayload = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const key = await importStateKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(encodedPayload));
  return encodedPayload + "." + base64UrlEncode(new Uint8Array(signature));
}

async function readOAuthStateCookie(
  request: Request,
  secret: string,
): Promise<OAuthState | null> {
  const cookieHeader = request.headers.get("Cookie") ?? "";
  const cookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(STATE_COOKIE + "="));

  if (!cookie) return null;

  const value = cookie.slice(STATE_COOKIE.length + 1);
  const [encodedPayload, encodedSignature, extra] = value.split(".");
  if (!encodedPayload || !encodedSignature || extra !== undefined) return null;

  try {
    const key = await importStateKey(secret);
    // Copy into a fresh ArrayBuffer so Web Crypto receives BufferSource
    // with ArrayBuffer backing (not the broader ArrayBufferLike type).
    const signature = new Uint8Array(base64UrlDecode(encodedSignature)).buffer;
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      encoder.encode(encodedPayload),
    );
    if (!valid) return null;

    const payload = JSON.parse(
      new TextDecoder().decode(base64UrlDecode(encodedPayload)),
    ) as OAuthState;

    if (
      typeof payload.state !== "string" ||
      typeof payload.nonce !== "string" ||
      typeof payload.codeVerifier !== "string" ||
      typeof payload.expiresAt !== "number" ||
      (payload.invite !== undefined && (typeof payload.invite !== "string" || !INVITE_TOKEN.test(payload.invite)))
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function stateCookie(value: string, maxAge: number): string {
  return (
    STATE_COOKIE +
    "=" +
    value +
    "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" +
    maxAge
  );
}

function clearStateCookie(): string {
  return stateCookie("", 0);
}

function htmlPage(title: string, message: string, status = 200): Response {
  const safeTitle = title.replace(/[&<>"]/g, "");
  const safeMessage = message.replace(/[&<>"]/g, "");
  const body =
    "<!doctype html><html lang=\"zh-TW\"><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" +
    safeTitle +
    "</title><body style=\"font-family:system-ui,sans-serif;background:#f4f7f4;color:#203a2b;display:grid;min-height:100vh;place-items:center;margin:0;padding:24px\">" +
    "<main style=\"max-width:520px;background:white;border:1px solid #e2eae2;border-radius:18px;padding:32px;line-height:1.8\">" +
    "<h1>" +
    safeTitle +
    "</h1><p>" +
    safeMessage +
    "</p><p><a href=\"/\">返回首頁</a></p></main></body></html>";

  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": clearStateCookie(),
    },
  });
}

async function startLineLogin(request: Request, env: Env): Promise<Response> {
  if (!isLineConfigured(env)) {
    return json(
      {
        error: "LINE_LOGIN_NOT_CONFIGURED",
        message: "請先設定 LINE Login Channel 及 OAuth state secret。",
      },
      503,
    );
  }

  const state: OAuthState = {
    state: randomToken(),
    nonce: randomToken(),
    codeVerifier: randomToken(32),
    expiresAt: Date.now() + STATE_TTL_SECONDS * 1000,
  };
  // R32: an invitation link logs in with "?invite=<token>"; a malformed one is ignored (plain login)
  const invite = new URL(request.url).searchParams.get("invite");
  if (invite && INVITE_TOKEN.test(invite)) state.invite = invite;

  const challenge = await createPkceChallenge(state.codeVerifier);
  const signedState = await signOAuthState(state, env.LINE_OAUTH_STATE_SECRET!);

  const authorizeUrl = new URL(LINE_AUTHORIZE_URL);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", env.LINE_LOGIN_CHANNEL_ID!);
  authorizeUrl.searchParams.set("redirect_uri", env.LINE_LOGIN_CALLBACK_URL!);
  authorizeUrl.searchParams.set("state", state.state);
  authorizeUrl.searchParams.set("scope", "openid profile");
  authorizeUrl.searchParams.set("nonce", state.nonce);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  // R62 (D-103): the iPhone home screen icon's second way to log in — on LINE's web page, not through the LINE app
  if (new URL(request.url).searchParams.get("auto") === "off") authorizeUrl.searchParams.set("disable_auto_login", "true");

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizeUrl.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": stateCookie(signedState, STATE_TTL_SECONDS),
    },
  });
}

async function completeLineLogin(request: Request, env: Env): Promise<Response> {
  if (!isLineConfigured(env)) {
    return htmlPage("尚未設定 LINE Login", "目前缺少必要的環境設定。", 503);
  }

  const url = new URL(request.url);
  const stateParam = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const lineError = url.searchParams.get("error");

  if (lineError) {
    return htmlPage("LINE 登入未完成", "使用者取消授權，或 LINE 未完成登入程序。", 400);
  }

  if (!stateParam || !code) {
    return htmlPage("登入驗證失敗", "Callback 缺少必要的授權參數。", 400);
  }

  const savedState = await readOAuthStateCookie(
    request,
    env.LINE_OAUTH_STATE_SECRET!,
  );

  if (
    !savedState ||
    savedState.state !== stateParam ||
    savedState.expiresAt < Date.now()
  ) {
    return htmlPage("登入驗證失敗", "登入狀態不符或已逾時，請按「返回首頁」再登入一次。如果是從手機主畫面的圖示登入，之後請改用現在這個瀏覽器開啟網站。", 400);
  }

  try {
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: env.LINE_LOGIN_CALLBACK_URL!,
      client_id: env.LINE_LOGIN_CHANNEL_ID!,
      client_secret: env.LINE_LOGIN_CHANNEL_SECRET!,
      code_verifier: savedState.codeVerifier,
    });

    const tokenResponse = await fetch(LINE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody,
    });

    if (!tokenResponse.ok) {
      return htmlPage("LINE Token 交換失敗", "授權碼交換未成功，請重新登入。", 502);
    }

    const tokenData = (await tokenResponse.json()) as LineTokenResponse;
    if (!tokenData.id_token) {
      return htmlPage("LINE Token 驗證失敗", "LINE 未回傳 ID Token。", 502);
    }

    const verifyBody = new URLSearchParams({
      id_token: tokenData.id_token,
      client_id: env.LINE_LOGIN_CHANNEL_ID!,
      nonce: savedState.nonce,
    });

    const verifyResponse = await fetch(LINE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: verifyBody,
    });

    if (!verifyResponse.ok) {
      return htmlPage("LINE 身分驗證失敗", "ID Token 未通過 LINE 官方驗證。", 401);
    }

    const claims = (await verifyResponse.json()) as LineIdTokenClaims;
    const claimsValid =
      claims.iss === "https://access.line.me" &&
      claims.aud === env.LINE_LOGIN_CHANNEL_ID &&
      claims.nonce === savedState.nonce &&
      typeof claims.sub === "string" &&
      typeof claims.exp === "number" &&
      claims.exp > Math.floor(Date.now() / 1000);

    if (!claimsValid) {
      return htmlPage("LINE 身分驗證失敗", "ID Token 欄位檢查未通過。", 401);
    }

    if (!isSessionConfigured(env)) {
      return htmlPage("登入服務尚未設定完成", "網站登入設定尚未完成，請聯絡管理員。", 503);
    }

    try {
      const ctx = await getFirestoreContext(env);
      const userSub = claims.sub!;
      const displayName = typeof claims.name === "string"
        ? Array.from(claims.name.trim()).slice(0, 100).join("")
        : "";
      const pictureUrl = typeof claims.picture === "string" &&
        claims.picture.startsWith("https://")
        ? claims.picture
        : "";
      const userPath = "users/" + userSub;
      // R36: an invitation code without a valid signature is "invalid" at once (its document is not read)
      const inviteOk = savedState.invite ? await inviteTokenValid(env, savedState.invite) : false;
      const hash = inviteOk ? await inviteHash(savedState.invite!) : null;
      // R32 (D-073): member gate and invitation. A second try re-reads everything when another login used the same
      // invitation (or changed this person's records) at the same moment.
      for (let attempt = 0; ; attempt += 1) {
        const userDocs = await batchGet(ctx, [userPath, ...loginPaths(userSub, hash)]);
        const existingUser = userDocs.get(userPath);
        const now = new Date();
        const decision = decideLogin(ctx, userDocs, userSub, hash, now);
        if (savedState.invite && !inviteOk && decision.joined === null) decision.joined = "invalid";
        if (!decision.allowed) {
          // the gate is closed and this LINE account is not a member and has no usable invitation: nothing is stored
          return new Response(null, {
            status: 302,
            headers: { Location: "/?login=closed", "Cache-Control": "no-store", "Set-Cookie": clearStateCookie() },
          });
        }

        const userWrite: Record<string, unknown> = existingUser?.exists
          ? {
              update: {
                name: "projects/" + ctx.projectId +
                  "/databases/(default)/documents/" + userPath,
                fields: toFields({ displayName, pictureUrl, lastLoginAt: now, ...decision.userFields }),
              },
              updateMask: { fieldPaths: ["displayName", "pictureUrl", "lastLoginAt", ...Object.keys(decision.userFields)] },
            }
          : {
              update: {
                name: "projects/" + ctx.projectId +
                  "/databases/(default)/documents/" + userPath,
                fields: toFields({
                  lineSub: userSub,
                  displayName,
                  pictureUrl,
                  createdAt: now,
                  lastLoginAt: now,
                  ...decision.userFields,
                }),
              },
              currentDocument: { exists: false },
            };

        const session = await createSessionWrites(env, ctx, userSub);
        try {
          await commit(ctx, [userWrite, session.write, ...decision.writes]);
        } catch (error) {
          const conflict = error instanceof FirestoreError &&
            (error.grpcStatus === "FAILED_PRECONDITION" || error.grpcStatus === "ALREADY_EXISTS" || error.grpcStatus === "NOT_FOUND");
          if (conflict && attempt === 0) continue;
          throw error;
        }

        const headers = new Headers({
          Location: "/" + (decision.joined ? "?joined=" + decision.joined : ""),
          "Cache-Control": "no-store",
        });
        headers.append("Set-Cookie", sessionCookie(session.cookieValue));
        headers.append("Set-Cookie", clearStateCookie());
        return new Response(null, { status: 302, headers });
      }
    } catch {
      return htmlPage("登入服務暫時無法使用", "連線處理發生錯誤，請稍後重新嘗試。", 502);
    }
  } catch {
    return htmlPage("登入服務暫時無法使用", "連線處理發生錯誤，請稍後重新嘗試。", 502);
  }
}

/** R36 (D-077): Firestore's daily free limit is used up. 503 with Retry-After = seconds until the limits start again. */
function quotaResponse(url: URL): Response {
  const now = new Date();
  const reset = nextQuotaReset(now);
  const retryAfter = String(Math.max(60, Math.ceil((reset.getTime() - now.getTime()) / 1000)));
  if (url.pathname === "/api/auth/line/callback") {
    const page = htmlPage("登入服務暫時無法使用", QUOTA_TEXT, 503);
    page.headers.set("Retry-After", retryAfter);
    return page;
  }
  return json({ error: "DB_QUOTA_EXCEEDED", retryAt: reset.toISOString() }, 503, { "Retry-After": retryAfter });
}

/** R46: one query and one commit; logged like the backup runs */
async function cleanSessions(env: Env): Promise<void> {
  const started = Date.now();
  try {
    const removed = await removeEndedSessions(await getFirestoreContext(env));
    console.log(JSON.stringify({ ...logEntry("CRON", "/cron/sessions", 200, Date.now() - started), removed }));
  } catch {
    console.error(JSON.stringify(logEntry("CRON", "/cron/sessions", 500, Date.now() - started, "SESSION_CLEAN_FAILED")));
  }
}

/** R24: the part of Cloudflare's scheduled-event context this Worker uses. */
interface ScheduledContext { waitUntil(promise: Promise<unknown>): void }

export default {
  // R24: weekly automatic backup (wrangler.jsonc crons, Sunday Taiwan time)
  async scheduled(event: { scheduledTime?: number } | undefined, env: Env, ctx: ScheduledContext): Promise<void> {
    // R37: one step of the weekly backup per run (cron "*/2 19 * * SAT": Sunday 03:00～03:58 Taiwan time).
    // R55 (D-096): "*/2 19 * * SUN" (Monday 03:00 Taiwan) runs the same step; it only does work when Sunday's backup did
    // not succeed. R56 (D-097): weekday names, as Cloudflare counts 1 = Sunday.
    const at = typeof event?.scheduledTime === "number" ? new Date(event.scheduledTime) : new Date();
    ctx.waitUntil(runAutoBackupStep(env, at));
    // R46 (D-088): the first run of Sunday's window also removes sessions that ended more than a week ago
    const sunday = new Date(at.getTime() + 8 * 3600_000).getUTCDay() === 0;
    if (at.getUTCMinutes() === 0 && sunday) ctx.waitUntil(cleanSessions(env));
  },
  // R26: ctx is optional so the tests can call fetch(request, env); the LINE webhook uses ctx.waitUntil when present
  async fetch(request: Request, env: Env, ctx?: ScheduledContext): Promise<Response> {
    const url = new URL(request.url);
    const started = Date.now();
    const quotaBefore = firestoreQuotaHits();
    try {
      let response = await route(request, env, url, ctx);
      // R36: a server error caused by Firestore's daily free limit gets its own answer
      if (response.status >= 500 && firestoreQuotaHits() !== quotaBefore) response = quotaResponse(url);
      if (url.pathname.startsWith("/api/")) {
        const error = await errorCodeOf(response);
        console.log(JSON.stringify(logEntry(request.method, url.pathname, response.status, Date.now() - started, error)));
      }
      return response;
    } catch {
      // The error itself is not logged: its message can contain Firestore paths with LINE sub values.
      if (firestoreQuotaHits() !== quotaBefore) {
        console.error(JSON.stringify(logEntry(request.method, url.pathname, 503, Date.now() - started, "DB_QUOTA_EXCEEDED")));
        return quotaResponse(url);
      }
      console.error(JSON.stringify(logEntry(request.method, url.pathname, 500, Date.now() - started, "UNCAUGHT")));
      return json({ error: "INTERNAL_ERROR" }, 500);
    }
  },
};

async function route(request: Request, env: Env, url: URL, exec?: ScheduledContext): Promise<Response> {
  // R42 (D-083): a body larger than the limit for this path is refused before anything is read (worker/body.ts)
  if (url.pathname.startsWith("/api/")) {
    const limit = bodyLimitFor(request.method, url.pathname);
    if (limit !== null && declaredTooLarge(request, limit)) return json({ error: "PAYLOAD_TOO_LARGE" }, 413);
  }
  // R26: LINE bot webhook and its super admin panel
  if (url.pathname === "/api/line/webhook" || url.pathname.startsWith("/api/admin/line-bot/")) {
    const lineResponse = await handleLineBotRequest(request, env, url, exec ? (promise) => exec.waitUntil(promise) : undefined);
    if (lineResponse) return lineResponse;
  }
  if (url.pathname === "/api/health" && request.method === "GET") {
    return json({ status: "ok", service: "volunteer-flow-sync-api" });
  }

  if (url.pathname === "/api/auth/line/config" && request.method === "GET") {
    return json({ configured: isLineConfigured(env) });
  }

  if (url.pathname === "/api/auth/line/start" && request.method === "GET") {
    return startLineLogin(request, env);
  }

  if (url.pathname === "/api/auth/line/callback" && request.method === "GET") {
    return completeLineLogin(request, env);
  }

  if (url.pathname === "/api/me" && request.method === "GET") {
    return handleMe(request, env);
  }

  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    return handleLogout(request, env, url);
  }

  if (url.pathname.startsWith("/api/shifts") || url.pathname.startsWith("/api/admin/tasks") ||
    url.pathname.startsWith("/api/admin/shifts/") || url.pathname === "/api/admin/volunteers" ||
    url.pathname.startsWith("/api/admin/volunteers/")) {
    const schedulingResponse = await handleSchedulingRequest(request, env, url);
    if (schedulingResponse) return schedulingResponse;
  }

  // R13: volunteer roster, announcements, Google Sheets export
  if (url.pathname.startsWith("/api/admin/volunteer-roster")) {
    const rosterResponse = await handleRosterRequest(request, env, url);
    if (rosterResponse) return rosterResponse;
  }
  if (url.pathname === "/api/announcements" || url.pathname === "/api/public/announcements" || url.pathname.startsWith("/api/admin/announcements")) {
    const announcementResponse = await handleAnnouncementRequest(request, env, url);
    if (announcementResponse) return announcementResponse;
  }
  // R17: problem reports from the page footer (public form) and the super admin's list
  if (url.pathname === "/api/issue-reports" || url.pathname.startsWith("/api/admin/issue-reports")) {
    const issueResponse = await handleIssueRequest(request, env, url);
    if (issueResponse) return issueResponse;
  }
  // R22: site settings (public display texts, super admin editing)
  // R62 (D-103): name and icons for installing the site on a phone or computer
  if (url.pathname === "/api/public/manifest") return appManifest(request, env);
  if (url.pathname === "/api/public/site" || url.pathname.startsWith("/api/admin/site-settings")) {
    const siteResponse = await handleSiteSettingsRequest(request, env, url);
    if (siteResponse) return siteResponse;
  }
  // R24: system log spreadsheet and JSON backups (super admin)
  if (url.pathname.startsWith("/api/admin/backup/")) {
    const backupResponse = await handleBackupRequest(request, env, url);
    if (backupResponse) return backupResponse;
  }
  if (url.pathname.startsWith("/api/admin/reports/")) {
    // R47 (D-089): 志工月／年執勤紀錄表
    const dutyResponse = await handleDutyRecordRequest(request, env, url);
    if (dutyResponse) return dutyResponse;
    const sheetsResponse = await handleSheetsRequest(request, env, url);
    if (sheetsResponse) return sheetsResponse;
  }
  // R50 (D-092): 照片加浮水印 (calls the watermark Apps Script)
  if (url.pathname === "/api/admin/watermark" || url.pathname.startsWith("/api/admin/watermark/")) {
    const watermarkResponse = await handleWatermarkRequest(request, env, url);
    if (watermarkResponse) return watermarkResponse;
  }
  // R39: 補登服務紀錄 (pasted from a spreadsheet; off unless a super admin turns it on)
  if (url.pathname === "/api/admin/backfill" || url.pathname.startsWith("/api/admin/backfill/")) {
    const backfillResponse = await handleBackfillRequest(request, env, url);
    if (backfillResponse) return backfillResponse;
  }

  // R40: 年度封存 (super admin) and the archived years' summaries (admins)
  if (url.pathname === "/api/admin/archive" || url.pathname.startsWith("/api/admin/archive/")) {
    const archiveResponse = await handleArchiveRequest(request, env, url);
    if (archiveResponse) return archiveResponse;
  }

  // R44: 從備份補回 (super admin; the page sends the documents of a backup file in batches)
  if (url.pathname.startsWith("/api/admin/restore/")) {
    const restoreResponse = await handleRestoreRequest(request, env, url);
    if (restoreResponse) return restoreResponse;
  }

  // R32: invitation links (admins) and checking a link (public)
  if (url.pathname === "/api/invites/check" || url.pathname === "/api/admin/invites" || url.pathname.startsWith("/api/admin/invites/")) {
    const inviteResponse = await handleInviteRequest(request, env, url);
    if (inviteResponse) return inviteResponse;
  }

  if (url.pathname.startsWith("/api/admin/accounts")) {
    const accountsResponse = await handleAdminAccountsRequest(request, env, url);
    if (accountsResponse) return accountsResponse;
  }

  if (url.pathname.startsWith("/api/applications") || url.pathname.startsWith("/api/admin/applications")) {
    const applicationResponse = await handleApplicationRequest(request, env, url);
    if (applicationResponse) return applicationResponse;
  }

  if (url.pathname.startsWith("/api/admin/drive/")) {
    const driveResponse = await handleDriveRequest(request, env, url);
    if (driveResponse) return driveResponse;
  }

  if (url.pathname.startsWith("/api/photos/") || url.pathname === "/api/admin/photos" || url.pathname.startsWith("/api/admin/photos/")) {
    const photoResponse = await handlePhotoRequest(request, env, url);
    if (photoResponse) return photoResponse;
  }

  // R33 (D-074): the Phase 0 test endpoints (/api/dev/*) and /api/auth/line/diagnostics were removed before launch;
  // they now fall through to this 404 like any unknown API path.
  if (url.pathname.startsWith("/api/")) {
    return json({ error: "NOT_FOUND" }, 404);
  }

  return new Response("Not Found", { status: 404 });
}
