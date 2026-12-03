import { useCallback, useEffect, useState } from "react";

type ApiHealth = {
  status: string;
  service: string;
};

type LineLoginConfig = {
  configured: boolean;
};

type ConnectionState = "checking" | "online" | "offline";
type MeState = "checking" | "ready" | "error";
type DriveStatus = { configured: boolean; connected: boolean; status: string; connectedEmail: string | null; folderName: string | null; folderId: string | null; connectedAt: string | null };

type MeResponse =
  | { authenticated: false }
  | {
      authenticated: true;
      displayName: string;
      roles: {
        admin: "super_admin" | "admin" | null;
        volunteer: "active" | "suspended" | null;
        application: "pending" | "approved" | "rejected" | null;
      };
      csrfToken: string;
    };

function identityLabel(account: Extract<MeResponse, { authenticated: true }>): string {
  if (account.roles.admin === "super_admin") return "超級管理員";
  if (account.roles.admin === "admin") return "管理員";
  if (account.roles.volunteer === "active") return "志工";
  if (account.roles.volunteer === "suspended") return "志工（已停權）";
  if (account.roles.application === "pending") return "志工申請審核中";
  if (account.roles.application === "rejected") return "志工申請未通過";
  return "尚未申請成為志工";
}

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>("checking");
  const [lineConfigured, setLineConfigured] = useState(false);
  const [meState, setMeState] = useState<MeState>("checking");
  const [account, setAccount] = useState<MeResponse | null>(null);
  const [logoutError, setLogoutError] = useState("");
  const [driveStatus, setDriveStatus] = useState<DriveStatus | null>(null);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveUploadError, setDriveUploadError] = useState("");
  const [driveUploadName, setDriveUploadName] = useState("");
  const [driveNotice, setDriveNotice] = useState("");

  const refreshMe = useCallback(async () => {
    try {
      const response = await fetch("/api/me", { credentials: "same-origin" });
      if (!response.ok) throw new Error("Unable to read session");
      const result = (await response.json()) as MeResponse;
      setAccount(result);
      setMeState("ready");
    } catch {
      setAccount(null);
      setMeState("error");
    }
  }, []);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const drive = query.get("drive");
    if (drive === "connected") setDriveNotice("Google Drive 已連線");
    else if (drive === "error") setDriveNotice("Google Drive 連線失敗：" + (query.get("reason") ?? "unknown"));
    if (drive) {
      query.delete("drive");
      query.delete("reason");
      const nextUrl = window.location.pathname + (query.toString() ? "?" + query.toString() : "") + window.location.hash;
      window.history.replaceState({}, "", nextUrl);
    }
  }, []);

  useEffect(() => {
    if (!account?.authenticated || account.roles.admin !== "super_admin") {
      setDriveStatus(null);
      return;
    }
    let active = true;
    fetch("/api/admin/drive/status", { credentials: "same-origin" })
      .then(async response => {
        if (!response.ok) throw new Error("DRIVE_STATUS_FAILED");
        return await response.json() as DriveStatus;
      })
      .then(result => { if (active) setDriveStatus(result); })
      .catch(() => { if (active) setDriveStatus(null); });
    return () => { active = false; };
  }, [account]);

  useEffect(() => {
    let active = true;

    async function checkServices() {
      const [healthResult, configResult] = await Promise.allSettled([
        fetch("/api/health", { credentials: "same-origin" }),
        fetch("/api/auth/line/config", { credentials: "same-origin" }),
      ]);

      if (!active) return;

      if (healthResult.status === "fulfilled" && healthResult.value.ok) {
        try {
          const health = (await healthResult.value.json()) as ApiHealth;
          setConnection(health.status === "ok" ? "online" : "offline");
        } catch {
          setConnection("offline");
        }
      } else {
        setConnection("offline");
      }

      if (configResult.status === "fulfilled" && configResult.value.ok) {
        try {
          const config = (await configResult.value.json()) as LineLoginConfig;
          setLineConfigured(config.configured);
        } catch {
          setLineConfigured(false);
        }
      } else {
        setLineConfigured(false);
      }
    }

    void checkServices();
    void refreshMe();
    return () => {
      active = false;
    };
  }, [refreshMe]);

  async function testDriveUpload() {
    if (!account?.authenticated || account.roles.admin !== "super_admin") return;
    setDriveLoading(true);
    setDriveUploadError("");
    setDriveUploadName("");
    try {
      const response = await fetch("/api/admin/drive/test-upload", {
        method: "POST",
        headers: { "X-CSRF-Token": account.csrfToken },
        credentials: "same-origin",
      });
      const result = await response.json() as { ok?: boolean; name?: string; error?: string };
      if (!response.ok || !result.ok || !result.name) throw new Error(result.error ?? "DRIVE_UPLOAD_FAILED");
      setDriveUploadName(result.name);
    } catch (error) {
      setDriveUploadError(error instanceof Error ? error.message : "DRIVE_UPLOAD_FAILED");
    } finally {
      setDriveLoading(false);
    }
  }

  async function logout() {
    if (!account?.authenticated) return;
    setLogoutError("");
    try {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "X-CSRF-Token": account.csrfToken },
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("Logout failed");
      await refreshMe();
    } catch {
      setLogoutError("登出失敗，請重新整理後再試");
    }
  }

  const connectionLabel =
    connection === "checking"
      ? "檢查系統連線中"
      : connection === "online"
        ? "系統 API 已連線"
        : "目前無法連線至 API";

  const showLoginButton = () => (
    lineConfigured ? (
      <a className="line-button" href="/api/auth/line/start">
        <span className="line-icon" aria-hidden="true">LINE</span>
        <span>使用 LINE 登入</span>
        <span className="button-arrow" aria-hidden="true">→</span>
      </a>
    ) : (
      <button className="line-button line-button-disabled" disabled>
        <span className="line-icon" aria-hidden="true">LINE</span>
        <span>LINE 登入尚待設定</span>
        <span className="button-arrow" aria-hidden="true">→</span>
      </button>
    )
  );

  return (
    <main className="page-shell">
      <header className="site-header">
        <a className="brand" href="/" aria-label="Volunteer Flow Sync 首頁">
          <span className="brand-mark" aria-hidden="true">V</span>
          <span className="brand-copy">
            <strong>Volunteer Flow Sync</strong>
            <small>志工服務與管理平台</small>
          </span>
        </a>
        <div className="header-status" aria-live="polite">
          <span className={`status-dot status-${connection}`} />
          {connectionLabel}
        </div>
      </header>

      <section className="hero-grid">
        <div className="hero-copy">
          <p className="eyebrow">VOLUNTEER SERVICE PLATFORM</p>
          <h1>
            讓每一次
            <br />
            志願服務，都更有條理。
          </h1>
          <p className="hero-description">
            集中管理志工申請、活動任務、排班與出勤紀錄。
            志工與管理員使用同一個網站，以 LINE 帳號安全登入。
          </p>

          <div className="feature-list">
            <div className="feature-item">
              <span className="feature-icon" aria-hidden="true">01</span>
              <span>
                <strong>申請與審核</strong>
                <small>志工自行申請，管理員核准後啟用</small>
              </span>
            </div>
            <div className="feature-item">
              <span className="feature-icon" aria-hidden="true">02</span>
              <span>
                <strong>任務與排班</strong>
                <small>清楚掌握活動資訊及可報名名額</small>
              </span>
            </div>
            <div className="feature-item">
              <span className="feature-icon" aria-hidden="true">03</span>
              <span>
                <strong>出勤與活動紀錄</strong>
                <small>統一保存服務紀錄及活動照片</small>
              </span>
            </div>
          </div>
        </div>

        <aside className="login-panel">
          <div className="panel-symbol" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <p className="panel-kicker">WELCOME</p>

          {meState === "checking" ? (
            <>
              <h2>確認登入狀態中…</h2>
              <p className="panel-description">正在確認目前的網站登入狀態。</p>
            </>
          ) : meState === "error" ? (
            <>
              <h2>暫時無法確認登入狀態</h2>
              <p className="panel-description">請稍後重新整理頁面。</p>
              {showLoginButton()}
            </>
          ) : account?.authenticated ? (
            <>
              <h2>{account.displayName ? account.displayName + "，你好" : "你好"}</h2>
              <p className="panel-description">{identityLabel(account)}</p>
              <button className="logout-button" type="button" onClick={logout}>
                登出
              </button>
              {logoutError ? <p className="logout-error" role="alert">{logoutError}</p> : null}
              {account.roles.admin === "super_admin" ? (
                <section className="drive-panel" aria-label="Google Drive 連線測試">
                  <h3>Google Drive 連線（測試）</h3>
                  <p className="drive-detail">設定：{driveStatus ? (driveStatus.configured ? "已完成" : "未完成") : "載入中"}</p>
                  <p className="drive-detail">連線狀態：{driveStatus ? (driveStatus.status === "connected" ? "已連線" : driveStatus.status === "reauth_required" ? "需要重新授權" : "未連線") : "載入中"}</p>
                  <p className="drive-detail">連線帳號：{driveStatus?.connectedEmail ?? "—"}</p>
                  <p className="drive-detail">資料夾名稱：{driveStatus?.folderName ?? "—"}</p>
                  <button className="drive-button" type="button" onClick={() => { window.location.href = "/api/admin/drive/connect"; }}>
                    {driveStatus?.connected ? "重新連線" : "連線 Google Drive"}
                  </button>
                  {driveStatus?.connected ? (
                    <button className="drive-button" type="button" disabled={driveLoading} onClick={testDriveUpload}>
                      {driveLoading ? "上傳中…" : "上傳測試檔"}
                    </button>
                  ) : null}
                  {driveUploadName ? <p className="drive-success" role="status">已上傳：{driveUploadName}</p> : null}
                  {driveUploadError ? <p className="logout-error" role="alert">{driveUploadError}</p> : null}
                </section>
              ) : null}

            </>
          ) : (
            <>
              <h2>歡迎使用志工平台</h2>
              <p className="panel-description">
                使用 LINE 帳號登入，開始管理或參與志工服務。
              </p>
              {showLoginButton()}
            </>
          )}

          {driveNotice ? <p className="drive-notice" role="status">{driveNotice}</p> : null}

          <div className={`setup-note ${lineConfigured ? "setup-note-ready" : ""}`}>
            <span className="note-indicator" />
            <span>
              {lineConfigured
                ? "LINE 登入已啟用。"
                : "目前需先設定 LINE Login Channel 才能登入。"}
            </span>
          </div>

          <div className="panel-divider" />
          <p className="privacy-note">
            系統依後端資料判斷志工資格及管理員權限。
          </p>
        </aside>
      </section>

      <footer className="site-footer">
        <span>© Volunteer Flow Sync</span>
        <span>V1 · Phase 0</span>
      </footer>
    </main>
  );
}
