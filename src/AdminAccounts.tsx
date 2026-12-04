import { useCallback, useEffect, useState } from "react";

type Account = {
  id: string;
  displayName: string;
  realName: string | null;
  volunteerStatus: string | null;
  lastLoginAt: string | null;
  adminRole: "super_admin" | "admin" | null;
  adminStatus: string | null;
  isSelf: boolean;
};

const ERROR_TEXT: Record<string, string> = {
  CANNOT_CHANGE_SELF: "不能變更自己的權限",
  CANNOT_CHANGE_SUPER_ADMIN: "超級管理員只能在 Firebase 主控台變更",
  ALREADY_ADMIN: "對方已經是管理員",
  NOT_ADMIN: "對方目前不是管理員",
  ADMIN_CHANGED: "資料已被其他人變更，請重新整理",
};

function roleLabel(account: Account): string {
  if (account.adminRole === "super_admin") return "超級管理員";
  if (account.adminRole === "admin" && account.adminStatus === "active") return "管理員";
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
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/admin/accounts", { credentials: "same-origin" });
      const result = await response.json() as { items?: Account[]; error?: string };
      if (!response.ok || !Array.isArray(result.items)) throw new Error(result.error ?? "ACCOUNT_LIST_FAILED");
      setItems(result.items);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "ACCOUNT_LIST_FAILED");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function change(account: Account, action: "grant-admin" | "revoke-admin") {
    const name = account.realName ?? account.displayName ?? "此帳號";
    const question = action === "grant-admin"
      ? `確定要將「${name}」設為管理員？管理員可以審核志工申請。`
      : `確定要停用「${name}」的管理員權限？`;
    if (!window.confirm(question)) return;
    setBusyId(account.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/admin/accounts/" + encodeURIComponent(account.id) + "/" + action, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
        body: "{}",
      });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error ?? "ADMIN_CHANGE_FAILED");
      setNotice(action === "grant-admin" ? `已將「${name}」設為管理員` : `已停用「${name}」的管理員權限`);
      await load();
    } catch (caught) {
      const code = caught instanceof Error ? caught.message : "ADMIN_CHANGE_FAILED";
      setError(ERROR_TEXT[code] ?? code);
    } finally {
      setBusyId("");
    }
  }

  const keyword = query.trim().toLowerCase();
  const shown = keyword
    ? items.filter(item => (item.displayName + " " + (item.realName ?? "")).toLowerCase().includes(keyword))
    : items;

  return (
    <section className="drive-panel application-review-panel" aria-label="管理員設定">
      <h3>管理員設定</h3>
      <p className="drive-detail">列出所有登入過網站的帳號。對方必須先用 LINE 登入一次，才會出現在這裡。</p>
      <label className="drive-detail application-field">搜尋姓名或 LINE 名稱
        <input className="application-input" type="search" maxLength={30} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      {notice ? <p className="drive-detail" role="status">{notice}</p> : null}
      {error ? <p className="logout-error" role="alert">{error}</p> : null}
      {loading ? <p className="drive-detail">載入帳號清單中…</p> : shown.length === 0 ? (
        <p className="drive-detail">目前沒有資料</p>
      ) : shown.map(item => (
        <div className="application-review-item" key={item.id}>
          <p className="application-person">
            <strong>{item.realName ?? (item.displayName || "未提供 LINE 顯示名稱")}</strong>
            <span>{item.realName ? item.displayName : ""}</span>
          </p>
          <p className="drive-detail">身分：{roleLabel(item)}{item.isSelf ? "（您本人）" : ""}</p>
          <p className="drive-detail">最近登入：{formatTime(item.lastLoginAt)}</p>
          {item.isSelf || item.adminRole === "super_admin" ? null : (
            <div className="application-review-actions">
              {item.adminRole === "admin" && item.adminStatus === "active" ? (
                <button className="drive-button application-reject-button" type="button" disabled={busyId !== ""} onClick={() => void change(item, "revoke-admin")}>停用管理員</button>
              ) : (
                <button className="drive-button" type="button" disabled={busyId !== ""} onClick={() => void change(item, "grant-admin")}>設為管理員</button>
              )}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}
