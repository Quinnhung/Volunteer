import { useCallback, useEffect, useRef, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, errorText, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { tabName } from "./siteState";

// R17 (2026-12-04): "問題回報" from the footer (logged in or not). Reports are saved on the site and listed for the
// super admin in 系統設定 (no e-mail for now). The hidden "website" field catches bots.
const CATEGORIES: Array<[string, string]> = [["login", "登入問題"], ["shift", "班次登記"], ["photo", "照片上傳"], ["ui", "畫面或操作"], ["other", "其他"]];
const categoryLabel = (value: string) => CATEGORIES.find(([key]) => key === value)?.[1] ?? value;

export function IssueReportDialog({ onClose, loggedIn }: { onClose: () => void; loggedIn: boolean }) {
  const [category, setCategory] = useState("");
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [website, setWebsite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const first = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    first.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/issue-reports", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category, message, contact, website, page: window.location.pathname + window.location.hash }),
      });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "REQUEST_FAILED");
      setSent(true);
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED"));
    } finally {
      setBusy(false);
    }
  }

  const ready = category !== "" && Array.from(message.trim()).length >= 5;
  return (
    <div className="dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="issue-title">
        <div className="card-head">
          <strong id="issue-title" className="card-title-lg">問題回報</strong>
          <button className="btn btn-small" type="button" onClick={onClose} aria-label="關閉">關閉</button>
        </div>
        {sent ? (
          <>
            <p className="feedback feedback-ok" role="status">已收到你的回報，謝謝！管理員會盡快處理。</p>
            <div className="actions"><button className="btn btn-primary" type="button" onClick={onClose}>完成</button></div>
          </>
        ) : (
          <>
            <p className="hint">遇到問題或有建議都可以告訴我們。送出時會一併附上目前的頁面與瀏覽器資訊，方便查問題。</p>
            <label className="field">問題類型
              <select ref={first} className="input" value={category} onChange={event => setCategory(event.target.value)}>
                <option value="">請選擇</option>
                {CATEGORIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="field">發生了什麼事？（至少 5 個字）
              <textarea className="input" rows={5} maxLength={2000} value={message} onChange={event => setMessage(event.target.value)}
                placeholder={`例如：在「${tabName("open")}」按登記後一直轉圈圈`} />
            </label>
            <label className="field">聯絡方式（選填）
              <input className="input" maxLength={100} value={contact} onChange={event => setContact(event.target.value)}
                placeholder={loggedIn ? "需要另外聯絡你時使用，例如電話或 Email" : "如需回覆，請留下 Email 或電話"} />
            </label>
            <label className="hp-field" aria-hidden="true">網站
              <input tabIndex={-1} autoComplete="off" value={website} onChange={event => setWebsite(event.target.value)} />
            </label>
            {error ? <p className="feedback feedback-error" role="alert">{error}</p> : null}
            <div className="actions">
              <button className="btn btn-primary" type="button" disabled={busy || !ready} onClick={() => void submit()}>{busy ? "送出中…" : "送出"}</button>
              <button className="btn" type="button" onClick={onClose}>取消</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

type Report = { id: string; category: string; message: string; contact: string; page: string; userAgent: string; status: "new" | "done"; createdAt: string | null; handledAt: string | null; reporterName: string; loggedIn: boolean };
type Filter = "new" | "done" | "all";

/** Super admin's list in 系統設定. `onChanged` refreshes the count on the menu. */
export function IssueReportList({ csrfToken, onChanged }: { csrfToken: string; onChanged: () => void }) {
  const [filter, setFilter] = useState<Filter>("new");
  const [items, setItems] = useState<Report[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const fb = useFeedback();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems((await getJson<{ items: Report[] }>("/api/admin/issue-reports?status=" + filter)).items);
    } catch (caught) {
      fb.error("list", errorOf(caught));
    } finally {
      setLoading(false);
    }
    // reload when the filter changes; fb only sets a message
  }, [filter]);

  useEffect(() => { void load(); }, [load]);

  async function mark(item: Report, status: "new" | "done") {
    setBusy(true);
    fb.clear();
    try {
      await postJson(`/api/admin/issue-reports/${item.id}`, csrfToken, { status });
      await load();
      onChanged();
      fb.ok("list", status === "done" ? "已標記為已處理" : "已改回未處理");
    } catch (caught) {
      fb.error(item.id, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  // R18: delete for good, after one more confirmation (the button turns into "確定刪除" + "取消")
  async function remove(item: Report) {
    setBusy(true);
    fb.clear();
    try {
      await postJson(`/api/admin/issue-reports/${item.id}/delete`, csrfToken);
      setConfirming(null);
      await load();
      onChanged();
      fb.ok("list", "已刪除這筆回報");
    } catch (caught) {
      fb.error(item.id, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <p className="section-intro">使用者從頁尾「問題回報」送出的內容。處理完請按「標記已處理」，選單上的數字就會減少；不需要保留的可以刪除（刪除後無法復原）。</p>
      <div className="filter-row" role="group" aria-label="回報狀態">
        {([["new", "未處理"], ["done", "已處理"], ["all", "全部"]] as Array<[Filter, string]>).map(([value, label]) => (
          <button key={value} className={"btn btn-small" + (filter === value ? " btn-selected" : "")} type="button" onClick={() => setFilter(value)}>{label}</button>
        ))}
      </div>
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入中…</p> : items.length === 0 ? <p className="empty">{filter === "new" ? "沒有未處理的回報" : "沒有資料"}</p> : items.map(item => (
        <article className={"card" + (item.status === "done" ? " card-muted" : "")} key={item.id}>
          <div className="card-head">
            <strong>{categoryLabel(item.category)}</strong>
            {item.status === "new" ? <StatusChip tone="amber">未處理</StatusChip> : <StatusChip tone="green">已處理</StatusChip>}
          </div>
          <p className="announcement-body">{item.message}</p>
          <dl className="facts">
            <dt>時間</dt><dd>{formatDateTime(item.createdAt)}</dd>
            <dt>回報者</dt><dd>{item.loggedIn ? (item.reporterName || "已登入使用者") : "未登入"}</dd>
            {item.contact ? <><dt>聯絡方式</dt><dd>{item.contact}</dd></> : null}
            {item.page ? <><dt>頁面</dt><dd>{item.page}</dd></> : null}
            {item.userAgent ? <><dt>瀏覽器</dt><dd className="hint">{item.userAgent}</dd></> : null}
            {item.handledAt ? <><dt>處理時間</dt><dd>{formatDateTime(item.handledAt)}</dd></> : null}
          </dl>
          <div className="actions">
            {item.status === "new"
              ? <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => void mark(item, "done")}>標記已處理</button>
              : <button className="btn btn-small" type="button" disabled={busy} onClick={() => void mark(item, "new")}>改回未處理</button>}
            <span className="actions-spacer" />
            {confirming === item.id ? (
              <span className="confirm-inline" role="group" aria-label="確認刪除">
                <span>刪除後無法復原，確定？</span>
                <button className="btn btn-small btn-danger-solid" type="button" disabled={busy} onClick={() => void remove(item)}>確定刪除</button>
                <button className="btn btn-small" type="button" disabled={busy} onClick={() => setConfirming(null)}>取消</button>
              </span>
            ) : <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => { fb.clear(); setConfirming(item.id); }}>刪除</button>}
          </div>
          <Feedback state={fb.feedback} at={item.id} />
        </article>
      ))}
    </div>
  );
}
