import { useCallback, useEffect, useRef, useState } from "react";
import AdminAccounts from "./AdminAccounts";
import AdminTasks from "./AdminTasks";
import Announcements from "./Announcements";
import { AnnouncementBoard, PublicNews } from "./AnnouncementViews";
import { IssueReportDialog, IssueReportList } from "./IssueReport";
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
  status: "none" | "pending" | "approved" | "rejected" | "revoked";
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

type TabKey = "mine" | "open" | "photos" | "news" | "apply" | "tasks" | "roster" | "reports" | "system";
const TAB_LABEL: Record<TabKey, string> = {
  mine: "我的班表",
  open: "可登記班次",
  photos: "上傳照片",
  news: "公告管理",
  apply: "志工申請",
  tasks: "任務管理",
  roster: "志工名冊",
  reports: "報表",
  system: "系統設定",
};
// R16: application review moved into the roster; admin accounts and Drive merged into one super-admin tab.
// Old links (#review, #accounts, #drive) still open the right tab.
const TAB_ALIAS: Record<string, TabKey> = { review: "roster", accounts: "system", drive: "system" };

// R15: menu groups (side menu on desktop; one scrolling strip on mobile). R16: grouped by who can use them.
// R18: each group has its own colour (nav, panel background and heading), so it is clear which part of the
// page you are in, especially on phones where everything is one long page.
const TAB_GROUPS: { label: string; tone: "volunteer" | "admin" | "super"; keys: TabKey[] }[] = [
  { label: "志工操作", tone: "volunteer", keys: ["mine", "open", "photos", "apply"] },
  { label: "管理員", tone: "admin", keys: ["tasks", "roster", "news", "reports"] },
  { label: "超級管理員", tone: "super", keys: ["system"] },
];
const groupOf = (key: TabKey) => TAB_GROUPS.find(group => group.keys.includes(key)) ?? TAB_GROUPS[0];

// R18: the LINE promotion link points at "/#open". Logging in goes through LINE and comes back to "/", which loses
// the "#open", so remember it for this browser tab and go there after login.
const AFTER_LOGIN = "vfs-after-login";
function rememberTarget() {
  try { if (window.location.hash.length > 1) sessionStorage.setItem(AFTER_LOGIN, window.location.hash.slice(1)); } catch { /* storage unavailable */ }
}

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
  if (account.roles.volunteer === "active" || account.roles.admin) tabs.push("photos");
  if (account.roles.volunteer === null) tabs.push("apply");
  // R17: announcements are managed by admins; everyone reads them on the board at the top of each tab
  if (account.roles.admin) tabs.push("tasks", "roster", "news", "reports");
  if (account.roles.admin === "super_admin") tabs.push("system");
  return tabs;
}

function tabFromHash(): string {
  const key = window.location.hash.replace(/^#/, "");
  return TAB_ALIAS[key] ?? key;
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
  const navRef = useRef<HTMLElement | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [issueCount, setIssueCount] = useState(0);
  const [issueOpen, setIssueOpen] = useState(false);
  const [newsKey, setNewsKey] = useState(0);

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

  // R16: number of applications waiting for review, shown on the 志工名冊 menu item (admins only)
  const isAdmin = account?.authenticated === true && account.roles.admin !== null;
  const refreshPending = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/applications?status=pending", { credentials: "same-origin" });
      if (!response.ok) return;
      const result = await response.json() as { items?: unknown[] };
      setPendingCount(Array.isArray(result.items) ? result.items.length : 0);
    } catch {
      // the badge is only a hint; ignore network errors
    }
  }, []);
  useEffect(() => { if (isAdmin) void refreshPending(); else setPendingCount(0); }, [isAdmin, refreshPending]);

  // R17: unhandled problem reports, shown on the 系統設定 menu item (super admin only)
  const isSuper = account?.authenticated === true && account.roles.admin === "super_admin";
  const refreshIssues = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/issue-reports?status=new", { credentials: "same-origin" });
      if (!response.ok) return;
      const result = await response.json() as { newCount?: number };
      setIssueCount(typeof result.newCount === "number" ? result.newCount : 0);
    } catch {
      // the badge is only a hint
    }
  }, []);
  useEffect(() => { if (isSuper) void refreshIssues(); else setIssueCount(0); }, [isSuper, refreshIssues]);
  const closeIssue = useCallback(() => { setIssueOpen(false); if (isSuper) void refreshIssues(); }, [isSuper, refreshIssues]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const drive = query.get("drive");
    if (drive === "connected") setDriveNotice("Google Drive 已連線");
    else if (drive === "error") setDriveNotice("Google Drive 連線失敗：" + (query.get("reason") ?? "unknown"));
    if (drive) {
      query.delete("drive");
      query.delete("reason");
      setTab("system");
      const nextUrl = window.location.pathname + (query.toString() ? "?" + query.toString() : "") + "#system";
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
      else if (result.status === "none" || result.status === "revoked") setApplicationName("");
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
    if (account?.authenticated !== true) return;
    let saved = "";
    try { saved = sessionStorage.getItem(AFTER_LOGIN) ?? ""; sessionStorage.removeItem(AFTER_LOGIN); } catch { /* storage unavailable */ }
    if (saved && !window.location.hash && /^[a-z]+$/.test(saved)) {
      setTab(TAB_ALIAS[saved] ?? saved);
      window.history.replaceState({}, "", window.location.pathname + window.location.search + "#" + saved);
    }
  }, [account?.authenticated]);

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

  // keep the active item visible in the mobile scrolling strip (horizontal only, never scrolls the page)
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollWidth <= nav.clientWidth) return;
    const item = nav.querySelector<HTMLElement>(".nav-item-active");
    if (!item) return;
    const left = item.offsetLeft - nav.offsetLeft;
    if (left < nav.scrollLeft || left + item.offsetWidth > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = Math.max(0, left - 16);
  }, [tab, meState]);

  function chooseTab(key: TabKey) {
    setTab(key);
    window.history.replaceState({}, "", window.location.pathname + window.location.search + "#" + key);
  }

  const offlineBanner = connection === "offline" ? (
    <p className="notice-bar" role="alert">目前無法連線到系統，部分功能可能無法使用，請稍後重新整理。</p>
  ) : null;

  const loginArea = meState === "checking" ? (
    <p className="login-placeholder" aria-live="polite">確認登入狀態中…</p>
  ) : lineConfigured ? (
    <a className="line-button" href="/api/auth/line/start" onClick={rememberTarget}>
      <span className="line-icon" aria-hidden="true">LINE</span>
      <span>使用 LINE 登入</span>
    </a>
  ) : (
    <>
      <button className="line-button line-button-disabled" type="button" disabled>
        <span className="line-icon" aria-hidden="true">LINE</span>
        <span>LINE 登入尚待設定</span>
      </button>
      <p className="hint">目前需先設定 LINE Login 才能登入。</p>
    </>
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
        {applicationInfo && (applicationInfo.status === "none" || applicationInfo.status === "rejected" || applicationInfo.status === "revoked") ? (
          <article className="card">
            <div className="card-head"><strong>申請成為志工</strong></div>
            {applicationInfo.status === "rejected" ? <p className="feedback feedback-error">您先前的申請未通過，可以修改後重新送出。</p> : null}
            <label className="field">真實姓名
              <input className="input" type="text" maxLength={30} value={applicationName} onChange={event => setApplicationName(event.target.value)} />
            </label>
            <p className="application-privacy">本平台蒐集您的真實姓名、LINE 顯示名稱與 LINE 帳號識別碼，以及您的班次登記、出勤與服務時數、上傳的照片與影片（檔名會加上您的志工編號），用於確認志工身分、排班聯繫、服務與活動紀錄，不會提供給第三方。資料保存在本平台使用的 Google 雲端資料庫，管理員可匯出到管理用的 Google 試算表與雲端硬碟。資料在本平台營運期間保存，停止使用本平台時將全部刪除；您可以隨時聯絡管理員查詢、更正或刪除您的資料。</p>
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
        {signedIn.roles.admin ? <p className="hint">您是管理員：送出後可以到「志工名冊」的「待審核」核准自己。</p> : null}
      </div>
    );
  }

  // ------------------------------------------------------------ signed in: compact header, side menu (desktop) or scrolling tabs (mobile)
  if (meState === "ready" && account?.authenticated) {
    const tabs = tabsFor(account);
    const active: TabKey | null = tabs.includes(tab as TabKey) ? tab as TabKey : tabs[0] ?? null;
    const groups = TAB_GROUPS.map(group => ({ ...group, keys: group.keys.filter(key => tabs.includes(key)) })).filter(group => group.keys.length > 0);
    return (
      <div className="app">
        <header className="app-header">
          <div className="app-header-inner">
            <a className="app-brand" href="/" aria-label="志工服務平台首頁">
              <span className="brand-mark" aria-hidden="true">V</span>
              <span className="app-brand-name">志工服務平台</span>
            </a>
            <div className="app-user">
              <span className="app-user-text">
                <strong>{account.displayName || "已登入"}</strong>
                <small>{identityLabel(account)}</small>
              </span>
              <button className="btn btn-small" type="button" onClick={logout}>登出</button>
            </div>
          </div>
        </header>
        {offlineBanner}
        {logoutError ? <p className="notice-bar" role="alert">{logoutError}</p> : null}
        <div className={"app-body" + (tabs.length > 1 ? "" : " app-body-single")}>
          {tabs.length > 1 ? (
            <nav className="app-nav" aria-label="功能選單" ref={navRef}>
              {groups.map(group => (
                <div className={"nav-group nav-group-" + group.tone} key={group.label}>
                  {groups.length > 1 ? <p className="nav-label">{group.label}</p> : null}
                  {group.keys.map(key => (
                    <button key={key} type="button" data-tab={key} aria-current={active === key ? "page" : undefined}
                      className={"nav-item" + (active === key ? " nav-item-active" : "")} onClick={() => chooseTab(key)}>
                      <span>{TAB_LABEL[key]}</span>
                      {key === "roster" && pendingCount > 0 ? <span className="nav-badge" aria-label={pendingCount + " 筆待審核"}>{pendingCount}</span> : null}
                      {key === "system" && issueCount > 0 ? <span className="nav-badge" aria-label={issueCount + " 筆未處理的問題回報"}>{issueCount}</span> : null}
                    </button>
                  ))}
                </div>
              ))}
            </nav>
          ) : null}
          <main className="app-main">
            {driveNotice ? <p className="feedback feedback-ok" role="status">{driveNotice}</p> : null}
            {account.roles.volunteer === "active" || account.roles.admin ? <AnnouncementBoard refreshKey={newsKey} /> : null}
            {active === null ? (
              <article className="card">
                <div className="card-head"><strong>志工資格已停權</strong></div>
                <p className="hint">目前無法登記班次，如有疑問請聯絡管理員。</p>
              </article>
            ) : (
              <section className={"tab-panel tab-panel-" + groupOf(active).tone} aria-labelledby="page-title">
                <div className="tab-panel-head">
                  {groups.length > 1 ? <span className="tab-panel-group">{groupOf(active).label}</span> : null}
                  <h1 className="page-title" id="page-title">{TAB_LABEL[active]}</h1>
                </div>
                {active === "mine" ? <VolunteerShifts key="mine" csrfToken={account.csrfToken} view="mine" /> : null}
                {active === "open" ? <VolunteerShifts key="open" csrfToken={account.csrfToken} view="open" /> : null}
                {active === "photos" ? <PhotoUpload csrfToken={account.csrfToken} isAdmin={account.roles.admin !== null} /> : null}
                {active === "news" ? <Announcements csrfToken={account.csrfToken} onChanged={() => setNewsKey(key => key + 1)} /> : null}
                {active === "apply" ? applicationTab(account) : null}
                {active === "roster" ? <VolunteerRoster csrfToken={account.csrfToken} onChanged={async () => { await refreshMe(); await refreshPending(); }} /> : null}
                {active === "reports" ? <Reports csrfToken={account.csrfToken} /> : null}
                {active === "tasks" ? <AdminTasks csrfToken={account.csrfToken} /> : null}
                {active === "system" ? (
                  <>
                    <section className="settings-section">
                      <h2 className="section-title">管理員</h2>
                      <AdminAccounts csrfToken={account.csrfToken} />
                    </section>
                    <section className="settings-section">
                      <h2 className="section-title">雲端硬碟（照片與報表）</h2>
                      <DrivePanel csrfToken={account.csrfToken} />
                    </section>
                    <section className="settings-section" id="issue-reports">
                      <h2 className="section-title">問題回報{issueCount > 0 ? `（${issueCount} 筆未處理）` : ""}</h2>
                      <IssueReportList csrfToken={account.csrfToken} onChanged={() => void refreshIssues()} />
                    </section>
                  </>
                ) : null}
              </section>
            )}
          </main>
        </div>
        <footer className="app-footer">
          <button className="footer-link" type="button" onClick={() => setIssueOpen(true)}>問題回報</button>
          <span>V1 · 試營運</span>
        </footer>
        {issueOpen ? <IssueReportDialog loggedIn onClose={closeIssue} /> : null}
      </div>
    );
  }

  // ------------------------------------------------------------ signed out / checking: one compact card with the login button
  return (
    <div className="landing">
      {offlineBanner}
      <main className="landing-card" aria-labelledby="landing-title">
        <div className="landing-brand">
          <span className="brand-mark" aria-hidden="true">V</span>
          <span>Volunteer Flow Sync</span>
        </div>
        <h1 id="landing-title">志工服務平台</h1>
        <p className="landing-lead">登記志工班次、查看公告與服務時數，也能上傳活動照片。</p>
        {meState === "error" ? <p className="hint">暫時無法確認登入狀態，可以直接登入或稍後重新整理。</p> : null}
        {loginArea}
        <p className="landing-first">第一次使用？用 LINE 登入後填寫真實姓名送出申請，管理員核准後就能登記班次。</p>
        <ul className="landing-features">
          <li>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4" /></svg>
            <span><strong>登記班次</strong><small>看可參加的活動，直接登記</small></span>
          </li>
          <li>
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></svg>
            <span><strong>服務紀錄</strong><small>出席與服務時數一目了然</small></span>
          </li>
          <li>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.8l1.4-2h4.6l1.4 2h1.8A2.5 2.5 0 0 1 20 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5z" /><circle cx="12" cy="13" r="3.5" /></svg>
            <span><strong>活動照片</strong><small>用手機上傳原始照片、影片</small></span>
          </li>
        </ul>
      </main>
      <PublicNews />
      <footer className="landing-footer">
        <button className="footer-link" type="button" onClick={() => setIssueOpen(true)}>問題回報</button>
        <span>V1 · 試營運</span>
      </footer>
      {issueOpen ? <IssueReportDialog loggedIn={false} onClose={closeIssue} /> : null}
    </div>
  );
}
