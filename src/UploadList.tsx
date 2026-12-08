import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { errorText, getJson } from "./scheduleFormat";

// R15 (2026-12-04): upload lists with search and filters (date or whole month, photo/video, uploader for admins).
// Filtering happens on the server so a search covers every upload; the list shows 30 at a time with "顯示更多".
// R29: grouped by activity date (count and size, the Drive folder for admins), each group can be folded; a wrong
// upload can be deleted (own files within 24 hours, admins any time).
export type UploadItem = {
  id: string; fileName: string; originalFileName: string; kind: string; sizeBytes: number; date: string; uploadedAt: string | null;
  uploaderName?: string; uploaderCode?: string; fileUrl?: string | null;
  canDelete?: boolean; deleteUntil?: string | null;
};
export type UploadGroup = { date: string; count: number; bytes: number; folderUrl?: string | null };
export type UploadListResponse = {
  items: UploadItem[]; total: number; all: number; groups?: UploadGroup[];
  dates: Array<{ date: string; count: number }>;
  uploaders?: Array<{ code: string; name: string; count: number }>;
  uploaderCode?: string; photoMaxBytes?: number; driveConnected?: boolean;
};

const PAGE = 30;
const mb = (bytes: number) => (bytes / 1048576).toFixed(bytes >= 104857600 ? 0 : 1) + " MB";
const when = (value: string | null) => value ? new Date(value).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const dayLabel = (date: string) => Number(date.slice(5, 7)) + "/" + Number(date.slice(8, 10));
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const groupLabel = (date: string) => date ? dayLabel(date) + "（週" + WEEK[new Date(date + "T00:00:00Z").getUTCDay()] + "）" : "沒有日期";

type Props = { admin: boolean; refreshKey: number; onLoaded?: (data: UploadListResponse) => void; csrfToken?: string; onDeleted?: () => void };
export default function UploadList({ admin, refreshKey, onLoaded, csrfToken, onDeleted }: Props) {
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [date, setDate] = useState("");
  const [kind, setKind] = useState("");
  const [uploader, setUploader] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [data, setData] = useState<UploadListResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [reload, setReload] = useState(0);
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;

  // search waits until typing pauses; any filter change starts again from the first page
  useEffect(() => {
    const timer = setTimeout(() => { if (search.trim() !== q) { setQ(search.trim()); setLimit(PAGE); } }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let live = true;
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (date) params.set("date", date);
    if (kind) params.set("kind", kind);
    if (admin && uploader) params.set("uploader", uploader);
    params.set("limit", String(limit));
    setLoading(true);
    getJson<UploadListResponse>((admin ? "/api/admin/photos?" : "/api/photos/mine?") + params.toString())
      .then(result => { if (!live) return; setData(result); setError(""); loaded.current?.(result); })
      .catch(caught => { if (live) setError(errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED")); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [admin, q, date, kind, uploader, limit, refreshKey, reload]);

  // the shown items in date groups, in the server's order (newest activity date first)
  const sections = useMemo(() => {
    const out: Array<{ date: string; items: UploadItem[]; info?: UploadGroup }> = [];
    for (const item of data?.items ?? []) {
      let section = out[out.length - 1];
      if (!section || section.date !== item.date) { section = { date: item.date, items: [], info: data?.groups?.find(g => g.date === item.date) }; out.push(section); }
      section.items.push(item);
    }
    return out;
  }, [data]);
  function toggle(date: string) {
    setFolded(old => { const next = new Set(old); if (next.has(date)) next.delete(date); else next.add(date); return next; });
  }
  async function remove(item: UploadItem) {
    if (!csrfToken) return;
    if (!window.confirm("確定刪除「" + item.fileName + "」？\n檔案會移到雲端硬碟的垃圾桶（超級管理員 30 天內可以還原）。")) return;
    setDeleting(item.id); setDeleteError("");
    try {
      const res = await fetch("/api/photos/files/" + encodeURIComponent(item.id), { method: "DELETE", credentials: "same-origin", headers: { "X-CSRF-Token": csrfToken } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})) as { error?: string }).error ?? "REQUEST_FAILED");
      setReload(n => n + 1); onDeleted?.();
    } catch (caught) {
      setDeleteError(item.fileName + "：" + errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED"));
    } finally { setDeleting(""); }
  }
  const head = (section: { date: string; items: UploadItem[]; info?: UploadGroup }) => {
    const open = !folded.has(section.date);
    const count = section.info?.count ?? section.items.length;
    return (
      <div className="upload-group-head">
        <button className="upload-group-toggle" type="button" aria-expanded={open} onClick={() => toggle(section.date)}>
          <span aria-hidden="true">{open ? "▾" : "▸"}</span> <strong>{groupLabel(section.date)}</strong>
          <span className="hint">{count} 個{section.info ? "・" + mb(section.info.bytes) : ""}{count > section.items.length ? `（已顯示 ${section.items.length}）` : ""}</span>
        </button>
        {admin && section.info?.folderUrl ? <a className="upload-group-link" href={section.info.folderUrl} target="_blank" rel="noopener noreferrer">開啟雲端資料夾</a> : null}
      </div>
    );
  };
  const deleteButton = (item: UploadItem) => item.canDelete && csrfToken ? (
    <button className="btn btn-small btn-danger" type="button" disabled={deleting === item.id} onClick={() => void remove(item)}>{deleting === item.id ? "刪除中…" : "刪除"}</button>
  ) : null;

  const months = useMemo(() => {
    const groups: Array<{ month: string; count: number; days: Array<{ date: string; count: number }> }> = [];
    for (const entry of data?.dates ?? []) {
      const month = entry.date.slice(0, 7);
      let group = groups.find(g => g.month === month);
      if (!group) { group = { month, count: 0, days: [] }; groups.push(group); }
      group.count += entry.count;
      group.days.push(entry);
    }
    return groups;
  }, [data?.dates]);

  const filtered = Boolean(q || date || kind || (admin && uploader));
  function pick(setter: (value: string) => void, value: string) { setter(value); setLimit(PAGE); }
  function clearAll() { setSearch(""); setQ(""); setDate(""); setKind(""); setUploader(""); setLimit(PAGE); }

  const knownDate = !date || months.some(m => m.month === date || m.days.some(d => d.date === date));
  const knownUploader = !uploader || (data?.uploaders ?? []).some(u => u.code === uploader);

  return (
    <div className="stack">
      <div className="filter-bar" role="search">
        <input className="input filter-search" type="search" maxLength={50} value={search} onChange={event => setSearch(event.target.value)}
          placeholder={admin ? "搜尋檔名、上傳者或識別碼" : "搜尋檔名"} aria-label="搜尋" />
        <select className="input" value={date} onChange={event => pick(setDate, event.target.value)} aria-label="活動日期">
          <option value="">全部日期</option>
          {!knownDate ? <option value={date}>{date}</option> : null}
          {months.map(m => (
            <optgroup key={m.month} label={Number(m.month.slice(0, 4)) + " 年 " + Number(m.month.slice(5, 7)) + " 月"}>
              <option value={m.month}>{Number(m.month.slice(5, 7))} 月整月（{m.count}）</option>
              {m.days.map(d => <option key={d.date} value={d.date}>{dayLabel(d.date)}（{d.count}）</option>)}
            </optgroup>
          ))}
        </select>
        <select className="input" value={kind} onChange={event => pick(setKind, event.target.value)} aria-label="類型">
          <option value="">照片和影片</option>
          <option value="photo">只看照片</option>
          <option value="video">只看影片</option>
        </select>
        {admin ? (
          <select className="input" value={uploader} onChange={event => pick(setUploader, event.target.value)} aria-label="上傳者">
            <option value="">全部上傳者</option>
            {!knownUploader ? <option value={uploader}>{uploader}</option> : null}
            {(data?.uploaders ?? []).map(u => <option key={u.code} value={u.code}>{(u.name || "未填姓名") + "（" + u.code + "）・" + u.count}</option>)}
          </select>
        ) : null}
        {filtered ? <button className="btn btn-small" type="button" onClick={clearAll}>清除篩選</button> : null}
      </div>

      {error ? <p className="feedback feedback-error" role="alert">{error}</p> : null}
      {deleteError ? <p className="feedback feedback-error" role="alert">{deleteError}</p> : null}
      {!data ? <p className="hint">載入中…</p> : (
        <>
          <p className="hint list-count" aria-live="polite">
            {filtered ? `符合 ${data.total} 筆（共 ${data.all} 筆）` : `共 ${data.all} 筆`}
            {loading ? "・更新中…" : ""}
          </p>
          {data.all === 0 ? <p className="empty">{admin ? "還沒有任何上傳紀錄" : "還沒有上傳過檔案"}</p>
            : data.total === 0 ? <p className="empty">沒有符合條件的檔案，可以換個關鍵字或清除篩選。</p>
            : admin ? (
              <div className="table-wrap">
                <table className="data-table">
                  <thead><tr><th>檔名</th><th>上傳者</th><th>識別碼</th><th>類型</th><th className="num">大小</th><th>上傳時間</th><th>操作</th></tr></thead>
                  <tbody>
                    {sections.map(section => (
                      <Fragment key={section.date}>
                        <tr className="upload-group-row"><th colSpan={7}>{head(section)}</th></tr>
                        {folded.has(section.date) ? null : section.items.map(item => (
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
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="stack-tight">
                {sections.map(section => (
                  <div className="upload-group" key={section.date}>
                    {head(section)}
                    {folded.has(section.date) ? null : (
                      <div className="record-list">
                        {section.items.map(item => (
                          <div className="record-row" key={item.id}>
                            <span className="record-main">
                              <strong className="file-name">{item.fileName}</strong>
                              <span className="hint">{item.kind === "video" ? "影片" : "照片"}・{mb(item.sizeBytes)}・{when(item.uploadedAt)} 上傳{item.canDelete && item.deleteUntil ? "・" + when(item.deleteUntil) + " 前可刪除" : ""}</span>
                            </span>
                            {deleteButton(item)}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          {data.items.length < data.total && limit >= 500 ? <p className="hint">最多顯示 500 筆，請用日期或搜尋縮小範圍。</p> : null}
          {data.items.length < data.total && limit < 500 ? (
            <div className="actions">
              <button className="btn" type="button" disabled={loading} onClick={() => setLimit(value => value + PAGE)}>
                {loading ? "載入中…" : `顯示更多（還有 ${data.total - data.items.length} 筆）`}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
