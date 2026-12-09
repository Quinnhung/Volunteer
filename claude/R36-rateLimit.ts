// R36 (2026-12-09, D-077): request limits for the entry points that work without logging in (問題回報, checking an
// invitation link). They are kept in the Worker's memory only: nothing is written anywhere and the network address is
// never stored or logged. Cloudflare runs several copies of the Worker, each with its own counts, so the limits are
// approximate ("at most about N per copy"); they are there to stop a flood before it costs database reads, not to
// count exactly. The exact per-hour and per-day limits of 問題回報 (issueReportLimits in Firestore, R17) still apply.
//
// Cloudflare's Rate Limiting binding ("ratelimits" in wrangler.jsonc) would share the counts between copies, but its
// documentation does not say whether the Workers Free plan includes it, so it is not used (OPERATIONS.md).

type Bucket = { start: number; count: number };
const buckets = new Map<string, Bucket>();
const MAX_KEYS = 5000;

export type Limit = { limit: number; windowMs: number };

export const LIMITS = {
  /** 問題回報: one address / every address, per copy of the Worker */
  issueSource: { limit: 10, windowMs: 10 * 60_000 },
  issueAll: { limit: 60, windowMs: 10 * 60_000 },
  /** checking an invitation link */
  inviteSource: { limit: 30, windowMs: 10 * 60_000 },
  inviteAll: { limit: 300, windowMs: 10 * 60_000 },
} satisfies Record<string, Limit>;

function prune(now: number): void {
  for (const [key, bucket] of buckets) {
    if (now - bucket.start >= 60 * 60_000) buckets.delete(key);
  }
  // still too many (a flood from many addresses): start over rather than grow without end
  if (buckets.size >= MAX_KEYS) buckets.clear();
}

/** Counts one request; false = over the limit (the request is not counted then). */
export function take(key: string, rule: Limit, now = Date.now()): boolean {
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= rule.windowMs) {
    if (!bucket && buckets.size >= MAX_KEYS) prune(now);
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
  }
  if (bucket.count >= rule.limit) return false;
  bucket.count += 1;
  return true;
}

/** One address and the total of one kind of request; both must have room. */
export function allowAnonymous(request: Request, kind: "issue" | "invite", now = Date.now()): boolean {
  const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const [source, all] = kind === "issue" ? [LIMITS.issueSource, LIMITS.issueAll] : [LIMITS.inviteSource, LIMITS.inviteAll];
  if (!take(kind + ":all", all, now)) return false;
  return take(kind + ":" + address, source, now);
}

/** For the tests: forget every count. */
export function resetLimits(): void {
  buckets.clear();
}
