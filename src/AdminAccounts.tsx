import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";

type Account = {
  id: string;
  displayName: string;
  realName: string | null;
  volunteerStatus: string | null;
  lastLoginAt: string | null;
  adminRole: "super_admin" | "admin" | null;
  adminStatus: string | null;
  adminTitle: string | null;
  isSelf: boolean;
};

const ERROR_TEXT: Record<string, string> = {
  CANNOT_CHANGE_SELF: "不能變更自己的權限",
  CANNOT_CHANGE_SUPER_ADMIN: "超級管理員只能在 Firebase 主控台變更",
  ALREADY_ADMIN: "對方已經是管理員",
  NOT_ADMIN: "對方目前不是管理員",
  ADMIN_CHANGED: "資料已被其他人變更，請重新整理",
  INVALID_ADMIN_TITLE: "職稱最多 20 字，不能包含換行",
  INVALID_JSON: "資料格式錯誤，請重新整理後再試",
};

const MAX_TITLE = 20;

function roleLabel(account: Account): string {
  if (account.adminRole === "super_admin") return "超級管理員";
  if (account.adminRole === "admin" && account.adminStatus === "active") return account.adminTitle || "管理員";
  if (account.adminRole === "admin") return "管理員（已停用）";
  if (account.volunteerStatus === "active") return "志工";
  if (account.volunteerStatus === "suspended") return "志工（已停權）";
  return "一般帳號";
}

function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—";
}

export default function AdminAccounts({ csrfToken }: { csrfToken: string }) {
  const [items, setItems] = useState<Account[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState("");
  const [form, setForm] = useState<{ id: string; kind: "grant" | "title"; title: string } | null>(null);
  const fb = useFeedback();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/accounts", { credentials: "same-origin" });
      const result = await response.json() as { items?: Account[]; error?: string };
      if (!response.ok || !Array.isArray(result.items)) throw new Error(result.error ?? "ACCOUNT_LIST_FAILED");
      setItems(result.items);
    } catch (caught) {
      fb.error("list", caught instanceof Error ? caught.message : "ACCOUNT_LIST_FAILED");
      setItems([]);
    } finally {
      setLoading(false);
    }
    // load once; fb only sets a message
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function change(account: Account, action: "grant-admin" | "revoke-admin" | "admin-title", title = "") {
    const name = account.realName ?? account.displayName ?? "此帳號";
    if (action === "revoke-admin" && !window.confirm(`確定要停用「${name}」的管理員權限？`)) return;
    setBusyId(account.id);
    fb.clear();
    try {
      const response = await fetch("/api/admin/accounts/" + encodeURIComponent(account.id) + "/" + action, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: JSON.stringify(action === "revoke-admin" ? {} : { title }),
      });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "ADMIN_CHANGE_FAILED");
      await load();
      setForm(null);
      fb.ok(account.id, action === "grant-admin" ? `已將「${name}」設為${title ? "「" + title + "」" : "管理員"}`
        : action === "admin-title" ? (title ? `職稱已改為「${title}」` : "已清除職稱，顯示為「管理員」")
        : `已停用「${name}」的管理員權限`);
    } catch (caught) {
      const code = caught instanceof Error ? caught.message : "ADMIN_CHANGE_FAILED";
      fb.error(form ? "form-" + account.id : account.id, ERROR_TEXT[code] ?? code);
    } finally {
      setBusyId("");
    }
  }

  const keyword = query.trim().toLowerCase();
  const shown = keyword
    ? items.filter(item => (item.displayName + " " + (item.realName ?? "")).toLowerCase().includes(keyword))
    : items;

  return (
    <div className="stack">
      <p className="section-intro">列出所有登入過網站的帳號。對方必須先用 LINE 登入一次，才會出現在這裡。</p>
      <label className="field">搜尋姓名或 LINE 名稱
        <input className="input" type="search" maxLength={30} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入帳號清單中…</p> : shown.length === 0 ? (
        <p className="empty">目前沒有資料</p>
      ) : shown.map(item => (
        <article className="card" key={item.id}>
          <div className="card-head">
            <strong>{item.realName ?? (item.displayName || "未提供 LINE 顯示名稱")}{item.isSelf ? "（您本人）" : ""}</strong>
            <StatusChip tone={item.adminRole === "super_admin" ? "blue" : item.adminRole === "admin" && item.adminStatus === "active" ? "green" : "gray"}>{roleLabel(item)}</StatusChip>
          </div>
          <dl className="facts">
            {item.adminRole === "admin" && item.adminStatus === "active" && item.adminTitle ? <><dt>權限</dt><dd>管理員（職稱只影響顯示，權限相同）</dd></> : null}
            {item.realName ? <><dt>LINE 名稱</dt><dd>{item.displayName}</dd></> : null}
            <dt>最近登入</dt><dd>{formatTime(item.lastLoginAt)}</dd>
          </dl>
          {item.isSelf || item.adminRole === "super_admin" ? null : (
            <div className="actions">
              {item.adminRole === "admin" && item.adminStatus === "active" ? (
                <>
                  <button className="btn" type="button" disabled={busyId !== ""} onClick={() => { fb.clear(); setForm(form?.id === item.id ? null : { id: item.id, kind: "title", title: item.adminTitle ?? "" }); }}>修改職稱</button>
                  <button className="btn btn-danger" type="button" disabled={busyId !== ""} onClick={() => void change(item, "revoke-admin")}>停用管理員</button>
                </>
              ) : (
                <button className="btn" type="button" disabled={busyId !== ""} onClick={() => { fb.clear(); setForm(form?.id === item.id ? null : { id: item.id, kind: "grant", title: "" }); }}>設為管理員</button>
              )}
            </div>
          )}
          <Feedback state={fb.feedback} at={item.id} />
          {form?.id === item.id ? (
            <div className="form-card">
              <p className="hint">{form.kind === "grant"
                ? "設為管理員後，對方可以審核志工申請、管理任務與班次。職稱可不填，不填就顯示「管理員」；職稱只影響顯示，權限都一樣。"
                : "職稱只影響顯示，權限不變。清空就顯示「管理員」。管理員本人不能修改。"}</p>
              <label className="field">職稱（選填，20 字以內，例如「活動組長」）
                <input className="input" maxLength={MAX_TITLE} value={form.title} onChange={event => setForm({ ...form, title: event.target.value })} />
              </label>
              <div className="actions">
                <button className="btn btn-primary" type="button" disabled={busyId !== ""}
                  onClick={() => void change(item, form.kind === "grant" ? "grant-admin" : "admin-title", form.title.trim())}>
                  {form.kind === "grant" ? "確定設為管理員" : "儲存職稱"}
                </button>
                <button className="btn" type="button" disabled={busyId !== ""} onClick={() => setForm(null)}>取消</button>
              </div>
              <Feedback state={fb.feedback} at={"form-" + item.id} />
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}
