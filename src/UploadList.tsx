import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { errorText, getJson } from "./scheduleFormat";
import { clockText, fillThumbs, forgetThumbs, loadDriveThumbs, loadKvThumbs, loadPreview, thumbsFor, type ThumbRecord } from "./thumbs";

// R15 (2026-12-04): upload lists with search and filters. R29: grouped by activity date (count and size, the Drive
// folder for admins), each group can be folded; a wrong upload can be deleted (own files within 24 hours, admins any
// time).
// R35 (2026-12, D-076): the list reads only small summaries first — one row per activity date with the number of
// files and their size — and the files of a date are read when the date is opened (the newest date opens by itself,
// and after an upload the dates that got new files open). Reading every upload record each time would use up the
// free database reads once photos add up. The photo/video choice and the search work on the dates that are open;
// admins can pick one uploader.
// R48 (2026-12-11, D-090): "我上傳的檔案" is a grid of the photos' thumbnails kept on this phone (src/thumbs.ts; an
// icon where there is none: videos, other devices, over 7 days). File names moved to the enlarged view, which also
// has the delete button (not on the grid, against mistaken taps). The admins' list of everyone's uploads is unchanged
// (no thumbnails: admins open the Drive folder).
// R49 (2026-12-17, D-091): "我上傳的檔案" lists only the files uploaded in the last 7 days (grouped by activity date) and
// they come with the list, so opening a date reads nothing more. A file without a thumbnail on this device (uploaded on
// another one) gets it from the server once per date; the enlarged view fetches Drive's preview when this device has
// no larger picture. No "顯示更早的日期" there any more.
export type UploadItem = {
  id: string; fileName: string; originalFileName: string; kind: string; sizeBytes: number; date: string; uploadedAt: string | null;
  uploaderName?: string; uploaderCode?: string; fileUrl?: string | null;
  canDelete?: boolean; deleteUntil?: string | null;
};
export type DaySummary = { date: string; count: number; bytes: number; videos: number; folderUrl?: string | null };
export type UploadListResponse = {
  days: DaySummary[]; all: number; bytes: number;
  uploaders?: Array<{ key: string; name: string; code: string; count: number }>;
  uploaderCode?: string; photoMaxBytes?: number; driveConnected?: boolean;
  /** R49, own list: the files of each date (last 7 days) */
  files?: Record<string, UploadItem[]>; windowDays?: number;
};
type DayState = { items?: UploadItem[]; loading: boolean; error: string };

/** dates shown at first; "顯示更早的日期" adds this many more */
const DAYS_SHOWN = 30;
const mb = (bytes: number) => (bytes / 1048576).toFixed(bytes >= 104857600 ? 0 : 1) + " MB";
const when = (value: string | null) => value ? new Date(value).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const dayLabel = (date: string) => Number(date.slice(5, 7)) + "/" + Number(date.slice(8, 10));
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const groupLabel = (date: string) => (date.slice(0, 4) !== String(new Date().getFullYear()) ? date.slice(0, 4) + "/" : "") + dayLabel(date) + "（週" + WEEK[new Date(date + "T00:00:00Z").getUTCDay()] + "）";
const kindCount = (day: DaySummary, kind: string) => kind === "video" ? day.videos : kind === "photo" ? day.count - day.videos : day.count;

/**
 * R35: which dates to open after the summaries were read again — the open ones that still have files, plus (after an
 * upload) the dates that got more files; on the first read the newest date.
 */
export function datesToOpen(days: DaySummary[], open: Set<string>, before: Map<string, number> | null): Set<string> {
  const counts = new Map(days.map(day => [day.date, day.count]));
  if (!before) return new Set(days.length ? [days[0].date] : []);
  const next = new Set([...open].filter(date => counts.has(date)));
  for (const day of days) if (day.count > (before.get(day.date) ?? 0)) next.add(day.date);
  return next;
}

/** R49 / R51: IDs listed with no picture here (photos and videos) that were not asked for yet this time */
export function missingThumbs(items: UploadItem[], have: Map<string, ThumbRecord>, asked: Set<string>): string[] {
  return items.filter(item => !(have.get(item.id)?.thumb || have.get(item.id)?.large) && !asked.has(item.id)).map(item => item.id);
}
const uploadedMs = (item: UploadItem) => Date.parse(item.uploadedAt ?? "") || Date.now();

/** R48: photo or video icon for a grid cell or picture without a thumbnail */
export function FileIcon({ kind }: { kind: string }) {
  return kind === "video" ? (
    <svg className="file-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="6" width="13" height="12" rx="2" /><path d="M16 10.5 21 7.5v9l-5-3z" /></svg>
  ) : (
    <svg className="file-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.8" /><path d="m4 18 5.5-5.5 3.5 3.5 2.5-2.5L20 18" /></svg>
  );
}

type Props = { admin: boolean; refreshKey: number; onLoaded?: (data: UploadListResponse) => void; csrfToken?: string; onDeleted?: () => void; thumbVersion?: number };
export default function UploadList({ admin, refreshKey, onLoaded, csrfToken, onDeleted, thumbVersion = 0 }: Props) {
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("");
  const [uploader, setUploader] = useState("");
  const [data, setData] = useState<UploadListResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [days, setDays] = useState<Record<string, DayState>>({});
  const [shown, setShown] = useState(DAYS_SHOWN);
  const [deleting, setDeleting] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [reload, setReload] = useState(0);
  // R48: the thumbnails kept on this phone for the files of the open dates (own list only), and the enlarged file
  const [thumbs, setThumbs] = useState<Map<string, ThumbRecord>>(new Map());
  // R49: pictures from the server this time (also shown when this browser does not keep them), the IDs already asked
  // for, and the list of thumbnails read from this device (the server is asked only after that)
  const fetched = useRef(new Map<string, ThumbRecord>());
  const asked = useRef(new Set<string>());
  const [thumbsReadFor, setThumbsReadFor] = useState<string | null>(null);
  const [viewing, setViewing] = useState<UploadItem | null>(null);
  const closeViewer = useCallback(() => setViewing(null), []);
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  const openRef = useRef(open);
  openRef.current = open;
  // counts per date from the last read (null = nothing read yet for this uploader choice)
  const before = useRef<Map<string, number> | null>(null);
  // answers for an earlier uploader choice are thrown away
  const generation = useRef(0);

  const loadDay = useCallback((date: string) => {
    const started = generation.current;
    setDays(old => ({ ...old, [date]: { ...old[date], loading: true, error: "" } }));
    const params = new URLSearchParams({ date });
    if (admin && uploader) params.set("uploader", uploader);
    getJson<{ items: UploadItem[] }>((admin ? "/api/admin/photos/day?" : "/api/photos/mine/day?") + params.toString())
      .then(result => { if (started === generation.current) setDays(old => ({ ...old, [date]: { items: result.items, loading: false, error: "" } })); })
      .catch(caught => {
        if (started === generation.current) setDays(old => ({ ...old, [date]: { ...old[date], loading: false, error: errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED") } }));
      });
  }, [admin, uploader]);

  useEffect(() => {
    let live = true;
    const started = generation.current;
    setLoading(true);
    getJson<UploadListResponse>((admin ? "/api/admin/photos" : "/api/photos/mine") + (admin && uploader ? "?uploader=" + encodeURIComponent(uploader) : ""))
      .then(result => {
        if (!live || started !== generation.current) return;
        setData(result); setError(""); loaded.current?.(result);
        const next = datesToOpen(result.days, openRef.current, before.current);
        before.current = new Map(result.days.map(day => [day.date, day.count]));
        setOpen(next);
        if (!admin) {
          // R49: my files of the last 7 days came with the list
          setDays(Object.fromEntries(result.days.map(day => [day.date, { items: result.files?.[day.date] ?? [], loading: false, error: "" }])));
          return;
        }
        // files of closed dates are forgotten (read again when opened); open dates are read again
        setDays(old => Object.fromEntries(Object.entries(old).filter(([date]) => next.has(date))));
        for (const date of next) loadDay(date);
      })
      .catch(caught => { if (live) setError(errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED")); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [admin, uploader, refreshKey, reload, loadDay]);

  function chooseUploader(value: string) {
    generation.current += 1;
    before.current = null;
    setOpen(new Set()); setDays({}); setShown(DAYS_SHOWN); setUploader(value);
  }
  function toggle(date: string) {
    const opening = !open.has(date);
    setOpen(old => { const next = new Set(old); if (opening) next.add(date); else next.delete(date); return next; });
    if (admin && opening && !days[date]?.items && !days[date]?.loading) loadDay(date);
  }
  // R48: thumbnails are read from this phone for the files that are listed (nothing is asked from the server)
  // R49: videos too (their enlarged view may have Drive's preview kept here)
  const loadedIds = useMemo(() => admin ? "" : Object.values(days).flatMap(day => day.items ?? []).map(item => item.id).sort().join("|"), [admin, days]);
  useEffect(() => {
    if (admin) return;
    let live = true;
    void thumbsFor(loadedIds ? loadedIds.split("|") : []).then(found => {
      if (!live) return;
      for (const [id, record] of fetched.current) {
        const here = found.get(id);
        found.set(id, { ...record, thumb: here?.thumb || record.thumb, large: here?.large || record.large });
      }
      setThumbs(found);
      setThumbsReadFor(loadedIds + "#" + thumbVersion);
    });
    return () => { live = false; };
  }, [admin, loadedIds, thumbVersion]);
  /** R49: pictures from the server — kept on this device and shown now */
  const addFetched = useCallback((records: ThumbRecord[]) => {
    if (!records.length) return;
    for (const record of records) {
      const old = fetched.current.get(record.id);
      fetched.current.set(record.id, { ...record, thumb: record.thumb || old?.thumb || "", large: record.large || old?.large || "" });
    }
    setThumbs(old => {
      const next = new Map(old);
      for (const record of records) {
        const here = next.get(record.id);
        next.set(record.id, { id: record.id, at: here?.at ?? record.at, thumb: here?.thumb || record.thumb, large: here?.large || record.large });
      }
      return next;
    });
  }, []);
  // R49: an open date with files that have no picture here: ask KV once for that date's thumbnails;
  // R51: what KV does not have is asked from Drive's own previews (photos and video covers), once
  useEffect(() => {
    if (admin || thumbsReadFor !== loadedIds + "#" + thumbVersion) return;
    for (const date of open) {
      const items = days[date]?.items ?? [];
      const missing = missingThumbs(items, thumbs, asked.current);
      if (!missing.length) continue;
      for (const id of missing) asked.current.add(id);
      void (async () => {
        const found = await loadKvThumbs(date);
        const rest = missing.filter(id => !found[id]);
        if (rest.length) Object.assign(found, await loadDriveThumbs(date, rest));
        const records = items.filter(item => missing.includes(item.id) && found[item.id]).map(item => ({ id: item.id, thumb: found[item.id], large: "", at: uploadedMs(item) }));
        if (!records.length) return;
        addFetched(await fillThumbs(records).then(kept => kept.length ? kept : records));
      })();
    }
  }, [admin, open, days, thumbs, thumbsReadFor, loadedIds, thumbVersion, addFetched]);
  const onPreview = useCallback((item: UploadItem, large: string) => {
    const record = { id: item.id, thumb: "", large, at: uploadedMs(item) };
    addFetched([record]);
    void fillThumbs([record]);
  }, [addFetched]);

  async function remove(item: UploadItem) {
    if (!csrfToken) return;
    if (!window.confirm("確定刪除「" + item.fileName + "」？\n檔案會移到雲端硬碟的垃圾桶（超級管理員 30 天內可以還原）。")) return;
    setDeleting(item.id); setDeleteError("");
    try {
      const res = await fetch("/api/photos/files/" + encodeURIComponent(item.id), { method: "DELETE", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})) as { error?: string }).error ?? "REQUEST_FAILED");
      // R48: its pictures on this phone go too
      await forgetThumbs([item.id]);
      fetched.current.delete(item.id);
      setViewing(current => current?.id === item.id ? null : current);
      // the page refreshes both lists through refreshKey; on its own the list reads itself again
      if (onDeleted) onDeleted(); else setReload(n => n + 1);
    } catch (caught) {
      setDeleteError(item.fileName + "：" + errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED"));
    } finally { setDeleting(""); }
  }

  const text = search.trim().toLowerCase();
  const matches = (item: UploadItem) => (!kind || item.kind === kind) && (!text || [item.fileName, item.originalFileName, ...(admin ? [item.uploaderName, item.uploaderCode] : [])]
    .some(value => String(value ?? "").toLowerCase().includes(text)));
  const listed = useMemo(() => (data?.days ?? []).filter(day => kindCount(day, kind) > 0), [data, kind]);
  const filtered = Boolean(text || kind || (admin && uploader));
  function clearAll() { setSearch(""); setKind(""); if (uploader) chooseUploader(""); }
  const knownUploader = !uploader || (data?.uploaders ?? []).some(u => u.key === uploader);

  const head = (day: DaySummary) => {
    const isOpen = open.has(day.date);
    const state = days[day.date];
    const shownItems = state?.items?.filter(matches).length;
    const count = kindCount(day, kind);
    return (
      <div className="upload-group-head">
        <button className="upload-group-toggle" type="button" aria-expanded={isOpen} onClick={() => toggle(day.date)}>
          <span aria-hidden="true">{isOpen ? "▾" : "▸"}</span> <strong>{groupLabel(day.date)}</strong>
          <span className="hint">
            {count} 個{kind ? "" : "・" + mb(day.bytes)}{!kind && day.videos > 0 ? `（影片 ${day.videos}）` : ""}
            {isOpen && text && shownItems !== undefined ? `・符合 ${shownItems}` : ""}
          </span>
        </button>
        {admin && day.folderUrl ? <a className="upload-group-link" href={day.folderUrl} target="_blank" rel="noopener noreferrer">開啟雲端資料夾</a> : null}
      </div>
    );
  };
  const deleteButton = (item: UploadItem) => item.canDelete && csrfToken ? (
    <button className="btn btn-small btn-danger" type="button" disabled={deleting === item.id} onClick={() => void remove(item)}>{deleting === item.id ? "刪除中…" : "刪除"}</button>
  ) : null;
  /** the open date's files, or why they are not shown yet (in the admin table the note is a table row) */
  function body(day: DaySummary, render: (items: UploadItem[]) => ReactNode) {
    const state = days[day.date];
    const note = (content: ReactNode) => admin
      ? <tr className="upload-day-row"><td colSpan={7}><div className="upload-day-note">{content}</div></td></tr>
      : <div className="upload-day-note">{content}</div>;
    if (state?.error) return note(<><span className="feedback feedback-error">{state.error}</span><button className="btn btn-small" type="button" onClick={() => loadDay(day.date)}>重新載入</button></>);
    if (!state?.items) return note(<span className="hint">載入中…</span>);
    const items = state.items.filter(matches);
    if (items.length === 0) return note(<span className="hint">{text || kind ? "這一天沒有符合的檔案" : "這一天沒有檔案"}</span>);
    return render(items);
  }
  // R49: the own list is at most 7 days, so all its dates are shown
  const visible = admin ? listed.slice(0, shown) : listed;

  return (
    <div className="stack">
      <div className="filter-bar" role="search">
        <input className="input filter-search" type="search" maxLength={50} value={search} onChange={event => setSearch(event.target.value)}
          placeholder={admin ? "在展開的日期中搜尋檔名、上傳者" : "在展開的日期中搜尋檔名"} aria-label="搜尋" />
        <select className="input" value={kind} onChange={event => setKind(event.target.value)} aria-label="類型">
          <option value="">照片和影片</option>
          <option value="photo">只看照片</option>
          <option value="video">只看影片</option>
        </select>
        {admin ? (
          <select className="input" value={uploader} onChange={event => chooseUploader(event.target.value)} aria-label="上傳者">
            <option value="">全部上傳者</option>
            {!knownUploader ? <option value={uploader}>（已選的上傳者）</option> : null}
            {(data?.uploaders ?? []).map(u => <option key={u.key} value={u.key}>{(u.name || "未填姓名") + (u.code ? "（" + u.code + "）" : "") + "・" + u.count}</option>)}
          </select>
        ) : null}
        {filtered ? <button className="btn btn-small" type="button" onClick={clearAll}>清除篩選</button> : null}
      </div>

      {error ? <p className="feedback feedback-error" role="alert">{error}</p> : null}
      {deleteError ? <p className="feedback feedback-error" role="alert">{deleteError}</p> : null}
      {!data ? <p className="hint">載入中…</p> : (
        <>
          <p className="hint list-count" aria-live="polite">
            {admin ? "共" : "最近 " + (data.windowDays ?? 7) + " 天上傳"} {data.all} 個檔案・{mb(data.bytes)}・{data.days.length} 個日期{text ? "（搜尋只找展開的日期）" : ""}
            {loading ? "・更新中…" : ""}
          </p>
          {data.all === 0 ? <p className="empty">{admin ? (uploader ? "這位上傳者沒有檔案" : "還沒有任何上傳紀錄") : "最近 " + (data.windowDays ?? 7) + " 天沒有上傳的檔案"}</p>
            : listed.length === 0 ? <p className="empty">沒有符合條件的檔案，可以清除篩選。</p>
            : admin ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead><tr><th>檔名</th><th>上傳者</th><th>識別碼</th><th>類型</th><th className="num">大小</th><th>上傳時間</th><th>操作</th></tr></thead>
                  <tbody>
                    {visible.map(day => (
                      <Fragment key={day.date}>
                        <tr className="upload-group-row"><th colSpan={7}>{head(day)}</th></tr>
                        {open.has(day.date) ? body(day, items => (
                          <>
                            {items.map(item => (
                              <tr key={item.id}>
                                <td>{item.fileUrl ? <a href={item.fileUrl} target="_blank" rel="noopener noreferrer">{item.fileName}</a> : item.fileName}</td>
                                <td>{item.uploaderName || "—"}</td>
                                <td>{item.uploaderCode || "—"}</td>
                                <td>{item.kind === "video" ? "影片" : "照片"}</td>
                                <td className="num">{mb(item.sizeBytes)}</td>
                                <td>{when(item.uploadedAt)}</td>
                                <td>{deleteButton(item)}</td>
                              </tr>
                            ))}
                          </>
                        )) : null}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="stack-tight">
                {visible.map(day => (
                  <div className="upload-group" key={day.date}>
                    {head(day)}
                    {open.has(day.date) ? body(day, items => (
                      <div className="thumb-grid">
                        {items.map(item => {
                          const picture = thumbs.get(item.id)?.thumb || thumbs.get(item.id)?.large || "";
                          return (
                            <button className={"thumb-cell" + (picture ? "" : " thumb-cell-icon")} type="button" key={item.id} onClick={() => setViewing(item)}
                              aria-label={item.fileName + "，" + when(item.uploadedAt) + " 上傳" + (item.kind === "video" ? "（影片）" : "")}>
                              {picture ? <img src={picture} alt="" loading="lazy" decoding="async" /> : <FileIcon kind={item.kind} />}
                              <span className="thumb-time">{clockText(item.uploadedAt)}</span>
                            </button>
                          );
                        })}
                      </div>
                    )) : null}
                  </div>
                ))}
              </div>
            )}
          {admin && listed.length > shown ? (
            <div className="actions">
              <button className="btn" type="button" onClick={() => setShown(value => value + DAYS_SHOWN)}>顯示更早的日期（還有 {listed.length - shown} 個）</button>
            </div>
          ) : null}
        </>
      )}
      {viewing ? <PhotoViewer key={viewing.id} item={viewing} picture={thumbs.get(viewing.id)?.large || null} small={thumbs.get(viewing.id)?.thumb || null}
        code={data?.uploaderCode ?? ""} deleteButton={deleteButton(viewing)} onClose={closeViewer} onPreview={onPreview} /> : null}
    </div>
  );
}

/**
 * R48: the enlarged picture (from this phone) with the file's details; the delete button lives only here.
 * R49: without a larger picture here, Drive's preview is fetched once (the thumbnail is shown meanwhile).
 */
function PhotoViewer({ item, picture, small, code, deleteButton, onClose, onPreview }: { item: UploadItem; picture: string | null; small: string | null; code: string;
  deleteButton: ReactNode; onClose: () => void; onPreview: (item: UploadItem, large: string) => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<"idle" | "loading" | "not_ready" | "failed">("idle");
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); before?.focus?.(); };
  }, [onClose]);
  useEffect(() => {
    if (picture) return;
    let live = true;
    setPreview("loading");
    void loadPreview(item.id).then(result => {
      if (!live) return;
      if (result === "not_ready") setPreview("not_ready");
      else if (!result) setPreview("failed");
      else { setPreview("idle"); onPreview(item, result); }
    });
    return () => { live = false; };
    // asked once each time the view opens (the view is keyed by the file)
  }, []);
  const shown = picture || small;
  const note = preview === "loading" ? "正在載入預覽…" : preview === "not_ready" ? "雲端硬碟還在產生預覽，稍後再打開看看"
    : preview === "failed" ? "預覽暫時載入不了" : "";
  return (
    <div className="photo-viewer-backdrop" onClick={onClose}>
      <div className="photo-viewer" role="dialog" aria-modal="true" aria-label={item.fileName} onClick={event => event.stopPropagation()}>
        <div className="photo-viewer-picture">
          {shown ? <img src={shown} alt={item.fileName} /> : (
            <div className="photo-viewer-none"><FileIcon kind={item.kind} /><span className="hint">{note || (item.kind === "video" ? "這部影片沒有預覽" : "沒有這張照片的預覽")}</span></div>
          )}
        </div>
        {shown && note ? <p className="hint photo-viewer-note" role="status">{note}</p> : null}
        <dl className="facts photo-viewer-facts">
          <div><dt>檔名</dt><dd className="file-name">{item.fileName}</dd></div>
          <div><dt>上傳時間</dt><dd>{when(item.uploadedAt)}</dd></div>
          <div><dt>大小</dt><dd>{item.kind === "video" ? "影片" : "照片"}・{mb(item.sizeBytes)}</dd></div>
          {code ? <div><dt>識別碼</dt><dd>{code}</dd></div> : null}
          {item.canDelete && item.deleteUntil ? <div><dt>可刪除</dt><dd>{when(item.deleteUntil)} 前</dd></div> : null}
        </dl>
        <div className="actions">
          {deleteButton}
          <button className="btn" type="button" ref={closeRef} onClick={onClose}>關閉</button>
        </div>
      </div>
    </div>
  );
}
