import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "./scheduleFormat";

// R23 (2026-12-05): data the page has already loaded, kept in memory while this page is open.
// - Going back to a tab shows the last data at once ("更新中…" while newer data is fetched in the background).
// - Several screens using the same address share one copy (我的班表 and 任務清單 both use /api/shifts).
// - Only in this page's memory: nothing is written to the phone (no localStorage); reloading or closing the page
//   forgets it. App clears it when the user logs out, another account logs in or the roles change.
// - Fetches started before a clear are thrown away, so one person's data never shows up for the next.

type Entry = { data: unknown; at: number };
const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
const listeners = new Map<string, Set<() => void>>();
const wakeups = new Set<() => void>();
let generation = 0;

function notify(url: string) {
  for (const listener of listeners.get(url) ?? []) listener();
}

export function peekData<T>(url: string): { data: T; at: number } | undefined {
  return entries.get(url) as { data: T; at: number } | undefined;
}

export function putData<T>(url: string, data: T): void {
  entries.set(url, { data, at: Date.now() });
  notify(url);
}

/** Changes the kept copy in place (e.g. one shift after signing up). Nothing happens when nothing is kept. */
export function updateData<T>(url: string, change: (old: T) => T): void {
  const entry = entries.get(url);
  if (!entry) return;
  entries.set(url, { data: change(entry.data as T), at: entry.at });
  notify(url);
}

/** Loads the address (one request at a time per address) and keeps the result. */
export function fetchData<T>(url: string): Promise<T> {
  const running = inflight.get(url);
  if (running) return running as Promise<T>;
  const started = generation;
  const promise = getJson<T>(url)
    .then((data) => {
      if (started === generation) putData(url, data);
      return data;
    })
    .finally(() => {
      if (inflight.get(url) === promise) inflight.delete(url);
    });
  inflight.set(url, promise);
  return promise;
}

/** Starts loading in the background (errors are ignored; the screen shows them when it loads itself). */
export function prefetchData(urls: string[]): void {
  for (const url of urls) if (!entries.has(url)) fetchData(url).catch(() => undefined);
}

/** Forgets everything (log out, another account, roles changed). */
export function clearData(): void {
  generation += 1;
  entries.clear();
  inflight.clear();
  for (const url of [...listeners.keys()]) notify(url);
  wakeScreens(); // screens still on the page load again for the new person
}

/**
 * R34: coming back to the page (e.g. from LINE) reloads a screen's data only when the kept copy is older than the
 * screen's own age limit, and never sooner than this. It used to reload anything older than 5 seconds, so switching
 * between LINE and the site many times a day read the whole task list or shift list each time.
 */
export const WAKE_MIN_AGE_MS = 60_000;

/** Asks every screen on the page to refresh (the page came back from the background, e.g. from LINE). */
export function wakeScreens(): void {
  for (const wake of wakeups) wake();
}

/**
 * One address for a screen. Shows the kept copy at once; loads again when there is none or it is older than
 * `maxAgeMs`, and when the page comes back from the background and the copy is older than `maxAgeMs` (at least
 * WAKE_MIN_AGE_MS).
 */
export function useData<T>(url: string | null, maxAgeMs = 30_000) {
  const [, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const reload = useCallback(async (): Promise<T | undefined> => {
    if (!url) return undefined;
    setRefreshing(true);
    try {
      const data = await fetchData<T>(url);
      if (live.current) setError("");
      return data;
    } catch (caught) {
      if (live.current) setError(caught instanceof Error ? caught.message : "REQUEST_FAILED");
      return undefined;
    } finally {
      if (live.current) setRefreshing(false);
    }
  }, [url]);

  useEffect(() => {
    if (!url) return;
    const listener = () => setTick((tick) => tick + 1);
    const set = listeners.get(url) ?? new Set();
    set.add(listener);
    listeners.set(url, set);
    const entry = entries.get(url);
    if (!entry || Date.now() - entry.at > maxAgeMs) void reload();
    const wake = () => { const kept = entries.get(url); if (!kept || Date.now() - kept.at > Math.max(maxAgeMs, WAKE_MIN_AGE_MS)) void reload(); };
    wakeups.add(wake);
    return () => { set.delete(listener); wakeups.delete(wake); };
  }, [url, maxAgeMs, reload]);

  const entry = url ? entries.get(url) : undefined;
  return {
    data: entry?.data as T | undefined,
    /** nothing to show yet */
    loading: !entry && !error,
    /** showing kept data while newer data is loading */
    refreshing: refreshing && Boolean(entry),
    error,
    reload,
  };
}
