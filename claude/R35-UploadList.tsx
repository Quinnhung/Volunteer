import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { errorText, getJson } from "./scheduleFormat";

// R15 (2026-12-04): upload lists with search and filters. R29: grouped by activity date (count and size, the Drive
// folder for admins), each group can be folded; a wrong upload can be deleted (own files within 24 hours, admins any
// time).
// R35 (2026-12, D-076): the list reads only small summaries first — one row per activity date with the number of
// files and their size — and the files of a date are read when the date is opened (the newest date opens by itself,
// and after an upload the dates that got new files open). Reading every upload record each time would use up the
// free database reads once photos add up. The photo/video choice and the search work on the dates that are open;
// admins can pick one uploader.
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

type Props = { admin: boolean; refreshKey: number; onLoaded?: (data: UploadListResponse) => void; csrfToken?: string; onDeleted?: () => void };
export default function UploadList({ admin, refreshKey, onLoaded, csrfToken, onDeleted }: Props) {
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
    if (opening && !days[date]?.items && !days[date]?.loading) loadDay(date);
  }
  async function remove(item: UploadItem) {
    if (!csrfToken) return;
    if (!window.confirm("確定刪除「" + item.fileName + "」？\n檔案會移到雲端硬碟的垃圾桶（超級管理員 30 天內可以還原）。")) return;
    setDeleting(item.id); setDeleteError("");
    try {
      const res = await fetch("/api/photos/files/" + encodeURIComponent(item.id), { method: "DELETE", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})) as { error?: string }).error ?? "REQUEST_FAILED");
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
  const visible = listed.slice(0, shown);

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
            共 {data.all} 個檔案・{mb(data.bytes)}・{data.days.length} 個日期{text ? "（搜尋只找展開的日期）" : ""}
            {loading ? "・更新中…" : ""}
          </p>
          {data.all === 0 ? <p className="empty">{admin ? (uploader ? "這位上傳者沒有檔案" : "還沒有任何上傳紀錄") : "還沒有上傳過檔案"}</p>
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
                      <div className="record-list">
                        {items.map(item => (
                          <div className="record-row" key={item.id}>
                            <span className="record-main">
                              <strong className="file-name">{item.fileName}</strong>
                              <span className="hint">{item.kind === "video" ? "影片" : "照片"}・{mb(item.sizeBytes)}・{when(item.uploadedAt)} 上傳{item.canDelete && item.deleteUntil ? "・" + when(item.deleteUntil) + " 前可刪除" : ""}</span>
                            </span>
                            {deleteButton(item)}
                          </div>
                        ))}
                      </div>
                    )) : null}
                  </div>
                ))}
              </div>
            )}
          {listed.length > shown ? (
            <div className="actions">
              <button className="btn" type="button" onClick={() => setShown(value => value + DAYS_SHOWN)}>顯示更早的日期（還有 {listed.length - shown} 個）</button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
