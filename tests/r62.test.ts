// R62 (2026-12-27, D-103): the site can be installed (輕量 PWA): manifest from 網站設定, icons, the iPhone home screen's
// second way to log in. No service worker and nothing kept offline.
import "./quiet-logs";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import worker from "../worker/index";
import { manifestOf } from "../worker/appManifest";
import { defaultSettings, mergeSettings } from "../src/siteConfig";
import { iosHomeScreen, isIos, withoutAutoLogin } from "../src/installed";

const root = process.env.VFS_ROOT ?? process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info)?.slice(0, 700))); if (!c) failures++; };

const ORIGIN = "https://vfs.example";
globalThis.fetch = (async () => { throw new Error("no network in this test"); }) as typeof fetch;
let stored: unknown = null;
const env: any = {
  LINE_LOGIN_CHANNEL_ID: "1234567890", LINE_LOGIN_CHANNEL_SECRET: "s".repeat(32), LINE_OAUTH_STATE_SECRET: "o".repeat(40),
  LINE_LOGIN_CALLBACK_URL: ORIGIN + "/api/auth/line/callback",
  VFS_CACHE: { get: async (key: string) => (key === "public:site:v1" && stored ? JSON.stringify(stored) : null), put: async () => {}, delete: async () => {} },
};
const call = (path: string, init: RequestInit = {}) => (worker as any).fetch(new Request(ORIGIN + path, init), env, { waitUntil() {}, passThroughOnException() {} }) as Promise<Response>;

// ================================================================ 1. the manifest
let r = await call("/api/public/manifest");
let m: any = await r.json();
check("database and KV unavailable: still a manifest, with the default name", r.status === 200 && m.name === defaultSettings().siteName, m);
stored = mergeSettings({ siteName: "新店志工隊", subtitle: "新店廠" });
r = await call("/api/public/manifest");
m = await r.json();
check("the name follows 網站設定; no login needed, no cookie", r.status === 200 && m.name === "新店志工隊" && m.short_name === "新店志工隊" && m.description === "新店廠" && !r.headers.get("Set-Cookie"), m);
check("content type and a short cache", (r.headers.get("Content-Type") ?? "").startsWith("application/manifest+json") && r.headers.get("Cache-Control") === "public, max-age=300");
check("opens the home page in its own window", m.display === "standalone" && m.start_url === "/" && m.scope === "/" && m.id === "/");
check("nothing else from the settings (contact, member gate)", Object.keys(m).sort().join() === "background_color,description,display,icons,id,lang,name,scope,short_name,start_url,theme_color");
check("an empty subtitle: no description", !("description" in manifestOf(mergeSettings({ subtitle: "" }))));
check("only GET", (await call("/api/public/manifest", { method: "POST", headers: { Origin: ORIGIN }, body: "{}" })).status === 405);

// ================================================================ 2. the icons
const size = (p: string) => { const b = readFileSync(join(root, p)); return b.subarray(1, 4).toString() === "PNG" ? b.readUInt32BE(16) + "x" + b.readUInt32BE(20) : "?"; };
check("every icon exists as a PNG of the size given; 192 and 512 are there", m.icons.every((i: any) => existsSync(join(root, "public" + i.src)) && size("public" + i.src) === i.sizes) &&
  ["192x192", "512x512"].every((s) => m.icons.some((i: any) => i.sizes === s && i.purpose === "any")) && m.icons.some((i: any) => i.purpose === "maskable"));
const html = read("index.html");
check("index.html: manifest and icons (iPhone: 180x180)", html.includes('<link rel="manifest" href="/api/public/manifest" />') && html.includes('rel="apple-touch-icon" href="/icons/apple-touch-icon.png"') && size("public/icons/apple-touch-icon.png") === "180x180");
check("no service worker: nothing is kept for offline use", !readdirSync(join(root, "src")).some((f) => read("src/" + f).includes("serviceWorker")) && !html.includes("serviceWorker"));

// ================================================================ 3. logging in from the iPhone home screen
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
check("iPhone, iPad (says Mac, has touch); not a Mac, not Android", isIos({ userAgent: IPHONE }) && isIos({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 5 }) &&
  !isIos({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 0 }) && !isIos({ userAgent: ANDROID, maxTouchPoints: 5 }));
check("the second way to log in shows only from the iPhone home screen icon", iosHomeScreen({ userAgent: IPHONE, standalone: true }, false) && iosHomeScreen({ userAgent: IPHONE }, true) &&
  !iosHomeScreen({ userAgent: IPHONE, standalone: false }, false) && !iosHomeScreen({ userAgent: ANDROID }, true) && !iosHomeScreen(undefined, true));
check("its address, also with an invitation", withoutAutoLogin("/api/auth/line/start") === "/api/auth/line/start?auto=off" && withoutAutoLogin("/api/auth/line/start?invite=x") === "/api/auth/line/start?invite=x&auto=off");
const start = async (q: string) => { const s = await call("/api/auth/line/start" + q); return { status: s.status, url: new URL(s.headers.get("Location")!), cookie: s.headers.get("Set-Cookie") ?? "" }; };
const plain = await start(""), off = await start("?auto=off"), odd = await start("?auto=on");
check("the usual login is unchanged", plain.status === 302 && !plain.url.searchParams.has("disable_auto_login") && !odd.url.searchParams.has("disable_auto_login"));
check("auto=off: LINE's automatic login is switched off; state, nonce and PKCE as always", off.url.searchParams.get("disable_auto_login") === "true" && off.url.origin === "https://access.line.me" &&
  ["state", "nonce", "code_challenge"].every((k) => !!off.url.searchParams.get(k)) && off.cookie.includes("HttpOnly") && off.cookie.includes("SameSite=Lax"));
const lost = await call("/api/auth/line/callback?code=c&state=" + off.url.searchParams.get("state"));
const lostText = await lost.text();
check("back in another browser (no state cookie): still refused, and the page says what to do", lost.status === 400 && lostText.includes("登入驗證失敗") && lostText.includes("請改用現在這個瀏覽器開啟網站"));
check("the login page uses it", read("src/App.tsx").includes("{iosHomeScreen() ? (") && read("src/App.tsx").includes("href={withoutAutoLogin(inviteLogin)}"));

// ================================================================ 4. docs
check("docs: D-103, OPERATIONS 第 39 節, TEST_RECORD §44, SECURITY", read("docs/DECISIONS.md").includes("| D-103 |") && read("docs/DECISIONS.md").includes("## D-103：") &&
  read("docs/OPERATIONS.md").includes("## 39.") && read("docs/TEST_RECORD.md").includes("## 44. R62") && read("docs/SECURITY.md").includes("GET /api/public/manifest"));

console.log(failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED");
if (failures) process.exit(1);
