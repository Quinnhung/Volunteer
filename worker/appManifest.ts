import type { Env } from "./env";
import { publicSettings } from "./siteSettings";
import { defaultSettings } from "../src/siteConfig";
import type { SiteSettings } from "../src/siteConfig";

// R62 (2026-12-27, D-103): GET /api/public/manifest — lets a phone or computer install the site (its own icon and
// window). The name follows 網站設定; the icons are the four PNG files in public/icons/. There is no service worker:
// nothing is kept for offline use, so shifts are always current and updates work as before.

const COLOR = "#f4f7f4"; // the same as <meta name="theme-color"> in index.html

export function manifestOf(settings: SiteSettings): Record<string, unknown> {
  return {
    id: "/", start_url: "/", scope: "/", display: "standalone", lang: "zh-Hant-TW",
    name: settings.siteName, short_name: settings.siteName,
    ...(settings.subtitle ? { description: settings.subtitle } : {}),
    background_color: COLOR, theme_color: COLOR,
    icons: [
      { src: "/icons/app-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/app-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/app-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

export async function appManifest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  let settings = defaultSettings();
  try { settings = await publicSettings(env, false); } catch { /* the database is unavailable: the default name */ }
  return new Response(JSON.stringify(manifestOf(settings)), {
    headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
  });
}
