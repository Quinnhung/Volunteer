import { useCallback, useEffect, useState } from "react";
import AdminAccounts from "./AdminAccounts";
import AdminTasks from "./AdminTasks";
import Announcements from "./Announcements";
import ApplicationReview from "./ApplicationReview";
import DrivePanel from "./DrivePanel";
import PhotoUpload from "./PhotoUpload";
import { Feedback, useFeedback } from "./Feedback";
import Reports from "./Reports";
import VolunteerRoster from "./VolunteerRoster";
import VolunteerShifts from "./VolunteerShifts";
import { errorOf } from "./scheduleFormat";

type ApiHealth = {
  status: string;
  service: string;
};

type LineLoginConfig = {
  configured: boolean;
};

type ConnectionState = "checking" | "online" | "offline";
type MeState = "checking" | "ready" | "error";

type ApplicationMe = {
  status: "none" | "pending" | "approved" | "rejected";
  realName: string | null;
  appliedAt: string | null;
  rejectedCount: number;
  lastRejectedAt: string | null;
};

type MeResponse =
  | { authenticated: false }
  | {
      authenticated: true;
      displayName: string;
      adminTitle: string | null;
      roles: {
        admin: "super_admin" | "admin" | null;
        volunteer: "active" | "suspended" | null;
        application: "pending" | "approved" | "rejected" | null;
      };
      csrfToken: string;
    };
type SignedIn = Extract<MeResponse, { authenticated: true }>;

type TabKey = "mine" | "open" | "photos" | "news" | "apply" | "tasks" | "roster" | "review" | "reports" | "accounts" | "drive";
const TAB_LABEL: Record<TabKey, string> = {
  mine: "我的班表",
  open: "可登記班次",
  photos: "上傳照片",
  news: "公告",
  apply: "志工申請",
  tasks: "任務管理",
  roster: "志工名冊",
  review: "申請審核",
  reports: "報表",
  accounts: "管理員設定",
  drive: "雲端硬碟",
};

function identityLabel(account: SignedIn): string {
  const parts: string[] = [];
  if (account.roles.admin === "super_admin") parts.push("超級管理員");
  if (account.roles.admin === "admin") parts.push(account.adminTitle || "管理員");
  if (account.roles.volunteer === "active") parts.push("志工");
  if (account.roles.volunteer === "suspended") parts.push("志工（已停權）");
  if (parts.length) return parts.join("・");
  if (account.roles.application === "pending") return "志工申請審核中";
  if (account.roles.application === "rejected") return "志工申請未通過";
  return "尚未申請成為志工";
}

/** Tabs shown to this account, in display order. */
function tabsFor(account: SignedIn): TabKey[] {
  const tabs: TabKey[] = [];
  if (account.roles.volunteer === "active") tabs.push("mine", "open");
  if (account.roles.volunteer === "active" || account.roles.admin) tabs.push("photos", "news");
  if (account.roles.volunteer === null) tabs.push("apply");
  if (account.roles.admin) tabs.push("tasks", "roster", "review", "reports");
  if (account.roles.admin === "super_admin") tabs.push("accounts", "drive");
  return tabs;
}

function tabFromHash(): string {
  return window.location.hash.replace(/^#/, "");
}

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>("checking");
  const [lineConfigured, setLineConfigured] = useState(false);
  const [meState, setMeState] = useState<MeState>("checking");
  const [account, setAccount] = useState<MeResponse | null>(null);
  const [logoutError, setLogoutError] = useState("");
  const [driveNotice, setDriveNotice] = useState("");
  const [tab, setTab] = useState<string>(() => tabFromHash());
  const [applicationInfo, setApplicationInfo] = useState<ApplicationMe | null>(null);
  const [applicationLoading, setApplicationLoading] = useState(false);
  const [applicationName, setApplicationName] = useState("");
  const [applicationConsent, setApplicationConsent] = useState(false);
  const [applicationSubmitting, setApplicationSubmitting] = useState(false);
  const fb = useFeedback();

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
      setTab("drive");
      const nextUrl = window.location.pathname + (query.toString() ? "?" + query.toString() : "") + "#drive";
      window.history.replaceState({}, "", nextUrl);
    }
  }, []);

  const refreshApplication = useCallback(async () => {
    setApplicationLoading(true);
    try {
      const response = await fetch("/api/applications/me", { credentials: "same-origin" });
      const result = await response.json() as ApplicationMe & { error?: string };
      if (!response.ok) throw new Error(result.error ?? "APPLICATION_STATUS_FAILED");
      setApplicationInfo(result);
      if (result.status === "rejected") setApplicationName(result.realName ?? "");
      else if (result.status === "none") setApplicationName("");
      setApplicationConsent(false);
    } catch (error) {
      fb.error("apply-load", errorOf(error, "APPLICATION_STATUS_FAILED"));
    } finally {
      setApplicationLoading(false);
    }
    // load on demand; fb only sets a message
  }, []);

  useEffect(() => {
    if (!account?.authenticated || account.roles.volunteer !== null) {
      setApplicationInfo(null);
      return;
    }
    void refreshApplication();
  }, [account?.authenticated, account?.authenticated ? account.roles.volunteer : null, refreshApplication]);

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

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  async function submitApplication() {
    if (!account?.authenticated || !applicationConsent || !applicationName.trim()) return;
    setApplicationSubmitting(true);
    fb.clear();
    try {
      const response = await fetch("/api/applications", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": account.csrfToken },
        credentials: "same-origin",
        body: JSON.stringify({ realName: applicationName, consent: applicationConsent }),
      });
      const result = await response.json() as { status?: string; error?: string };
      if (!response.ok) throw new Error(result.error ?? "APPLICATION_SUBMIT_FAILED");
      await refreshMe();
      await refreshApplication();
    } catch (error) {
      fb.error("apply", errorOf(error, "APPLICATION_SUBMIT_FAILED"));
    } finally {
      setApplicationSubmitting(false);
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

  function chooseTab(key: TabKey) {
    setTab(key);
    window.history.replaceState({}, "", window.location.pathname + window.location.search + "#" + key);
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

  const header = (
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
  );

  const footer = (
    <footer className="site-footer">
      <span>© Volunteer Flow Sync</span>
      <span>V1 · 試營運</span>
    </footer>
  );

  function applicationTab(signedIn: SignedIn) {
    return (
      <div className="stack">
        {applicationLoading ? <p className="hint">正在載入申請狀態…</p> : null}
        <Feedback state={fb.feedback} at="apply-load" />
        {applicationInfo?.status === "pending" ? (
          <article className="card">
            <div className="card-head"><strong>申請已送出</strong></div>
            <p className="hint">等待管理員審核，核准後這裡會出現「我的班表」與「可登記班次」。</p>
            <p className="hint">送出時間：{applicationInfo.appliedAt ? new Date(applicationInfo.appliedAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—"}</p>
          </article>
        ) : null}
        {applicationInfo && (applicationInfo.status === "none" || applicationInfo.status === "rejected") ? (
          <article className="card">
            <div className="card-head"><strong>申請成為志工</strong></div>
            {applicationInfo.status === "rejected" ? <p className="feedback feedback-error">您先前的申請未通過，可以修改後重新送出。</p> : null}
            <label className="field">真實姓名
              <input className="input" type="text" maxLength={30} value={applicationName} onChange={event => setApplicationName(event.target.value)} />
            </label>
            <p className="application-privacy">本平台僅蒐集您的真實姓名與 LINE 顯示名稱、LINE 帳號識別碼，用於確認志工身分、排班聯繫及服務紀錄，不會提供給第三方。資料保存在本平台的雲端資料庫，您可以隨時聯絡管理員查詢、更正或刪除您的資料。</p>
            <label className="check">
              <input type="checkbox" checked={applicationConsent} onChange={event => setApplicationConsent(event.target.checked)} />
              <span>我已閱讀並同意上述個人資料蒐集說明</span>
            </label>
            <div className="actions">
              <button className="btn btn-primary" type="button" disabled={!applicationConsent || !applicationName.trim() || applicationSubmitting} onClick={submitApplication}>
                {applicationSubmitting ? "送出中…" : "送出志工申請"}
              </button>
            </div>
            <Feedback state={fb.feedback} at="apply" />
          </article>
        ) : null}
        {signedIn.roles.admin ? <p className="hint">您是管理員：送出後可以到「申請審核」核准自己。</p> : null}
      </div>
    );
  }

  // ------------------------------------------------------------ signed in: workspace with tabs
  if (meState === "ready" && account?.authenticated) {
    const tabs = tabsFor(account);
    const active: TabKey | null = tabs.includes(tab as TabKey) ? tab as TabKey : tabs[0] ?? null;
    return (
      <main className="page-shell">
        {header}
        <section className="workspace">
          <div className="workspace-bar">
            <div>
              <p className="panel-kicker">WELCOME</p>
              <h1 className="workspace-title">{account.displayName ? account.displayName + "，你好" : "你好"}</h1>
              <p className="panel-description">{identityLabel(account)}</p>
            </div>
            <div className="workspace-user">
              <button className="btn btn-small" type="button" onClick={logout}>登出</button>
              {logoutError ? <p className="feedback feedback-error" role="alert">{logoutError}</p> : null}
            </div>
          </div>
          {driveNotice ? <p className="feedback feedback-ok" role="status">{driveNotice}</p> : null}

          {tabs.length > 1 ? (
            <nav className="tab-bar" role="tablist" aria-label="功能">
              {tabs.map(key => (
                <button key={key} type="button" role="tab" aria-selected={active === key}
                  className={"tab" + (active === key ? " tab-active" : "")} onClick={() => chooseTab(key)}>
                  {TAB_LABEL[key]}
                </button>
              ))}
            </nav>
          ) : null}

          <div className="tab-panel" role="tabpanel">
            {active === null ? (
              <article className="card">
                <div className="card-head"><strong>志工資格已停權</strong></div>
                <p className="hint">目前無法登記班次，如有疑問請聯絡管理員。</p>
              </article>
            ) : (
              <>
                <h2 className="tab-title">{TAB_LABEL[active]}</h2>
                {active === "mine" ? <VolunteerShifts key="mine" csrfToken={account.csrfToken} view="mine" /> : null}
                {active === "open" ? <VolunteerShifts key="open" csrfToken={account.csrfToken} view="open" /> : null}
                {active === "photos" ? <PhotoUpload csrfToken={account.csrfToken} isAdmin={account.roles.admin !== null} /> : null}
                {active === "news" ? <Announcements csrfToken={account.csrfToken} isAdmin={account.roles.admin !== null} /> : null}
                {active === "apply" ? applicationTab(account) : null}
                {active === "roster" ? <VolunteerRoster csrfToken={account.csrfToken} /> : null}
                {active === "reports" ? <Reports csrfToken={account.csrfToken} /> : null}
                {active === "tasks" ? <AdminTasks csrfToken={account.csrfToken} /> : null}
                {active === "review" ? <ApplicationReview csrfToken={account.csrfToken} onReviewed={refreshMe} /> : null}
                {active === "accounts" ? <AdminAccounts csrfToken={account.csrfToken} /> : null}
                {active === "drive" ? <DrivePanel csrfToken={account.csrfToken} /> : null}
              </>
            )}
          </div>
        </section>
        {footer}
      </main>
    );
  }

  // ------------------------------------------------------------ signed out / checking
  return (
    <main className="page-shell">
      {header}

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
                <small>清楚掌握活動資訊及可登記名額</small>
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
          ) : (
            <>
              <h2>歡迎使用志工平台</h2>
              <p className="panel-description">
                使用 LINE 帳號登入，開始管理或參與志工服務。
              </p>
              {showLoginButton()}
            </>
          )}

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

      {footer}
    </main>
  );
}
