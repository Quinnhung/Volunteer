// R62 (D-103): is this page running from the home screen icon of an iPhone or iPad? There, LINE Login may open the
// LINE app and come back in Safari instead of this window, so the login page offers a second way that stays here.
type Nav = { userAgent: string; platform?: string; maxTouchPoints?: number; standalone?: boolean };

export function isIos(nav: Nav): boolean {
  // iPadOS says it is a Mac; only it has a touch screen
  return /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
}
export function iosHomeScreen(nav: Nav | undefined = typeof navigator === "undefined" ? undefined : navigator as Nav,
  standaloneWindow = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches): boolean {
  return nav !== undefined && isIos(nav) && (nav.standalone === true || standaloneWindow);
}
/** the login address with LINE's automatic login (through the LINE app) switched off */
export const withoutAutoLogin = (href: string) => href + (href.includes("?") ? "&" : "?") + "auto=off";
