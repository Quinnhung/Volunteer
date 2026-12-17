import { useCallback, useEffect, useRef, useState } from "react";
import AdminAccounts from "./AdminAccounts";
import AdminTasks from "./AdminTasks";
import Announcements from "./Announcements";
import { AnnouncementBoard, PublicNews, SimpleBoard } from "./AnnouncementViews";
import { IssueReportDialog, IssueReportList } from "./IssueReport";
import DrivePanel from "./DrivePanel";
import LineBotPanel from "./LineBotPanel";
import { BackfillSwitch } from "./BackfillPanel";
import PhotoUpload from "./PhotoUpload";
import { Feedback, useFeedback } from "./Feedback";
import Reports, { type SuperNotes } from "./Reports";
import Fold from "./Fold";
import VolunteerRoster from "./VolunteerRoster";
import VolunteerShifts from "./VolunteerShifts";
import SimpleShifts from "./SimpleShifts";
import { leaveSimpleUi, readFont, saveFont, simpleUi, takeNewPath, type FontSize } from "./simpleUi";
import SiteSettingsPage from "./SiteSettings";
import { InvitePanel, MemberGatePanel } from "./MemberAccess";
import { BrandMark, LandingCard, SiteFooter } from "./SiteViews";
import { RichBody } from "./AnnouncementViews";
import { errorOf, errorText, formatDateTime } from "./scheduleFormat";
import { GATE_CLOSED_TEXT, NOT_MEMBER_TEXT, mergeSettings } from "./siteConfig";
import { shareOf, spaceWarn, type DriveSpace } from "./driveSpace";
import type { GroupKey, SiteSettings, TabKey } from "./siteConfig";
import { applySite, currentSite, groupName, markSiteSaved, siteUrl, tabName } from "./siteState";
import { clearData, prefetchData, useData, wakeScreens } from "./dataCache";

type ApiHealth = {
  status: string;
  service: string;
};

type LineLoginConfig = {
  configured: boolean;
};

type ConnectionState = "checking" | "online" | "offline";
type MeState = "checking" | "ready" | "error" | "quota";

type ApplicationMe = {
  status: "none" | "pending" | "approved" | "rejected" | "revoked";
  realName: string | null;
  appliedAt: string | null;
  rejectedCount: number;
  lastRejectedAt: string | null;
  /** R22: the privacy notice to show and its version */
  consent?: { version: string; html: string };
  /** R32: the door for new members is closed (only invited people may send the form) */
  gateClosed?: boolean;
  /** R32: logged in with a volunteer invitation: sending the form approves at once */
  invited?: boolean;
};

/** R32: what /api/invites/check says about an invitation link (it never uses the link up). */
type InviteInfo = { status: "valid" | "bound" | "used" | "revoked" | "expired" | "invalid"; role?: "admin" | "volunteer"; expiresAt?: string | null };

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

/** R34: how old the task list behind the 任務管理 badge may get before it is loaded again (see useData) */
const BADGE_MAX_AGE_MS = 5 * 60_000;

// R22: menu names come from 網站設定 (tabName / groupName, defaults in src/siteConfig.ts)
// R16: application review moved into the roster; admin accounts and Drive merged into one super-admin tab.
// Old links (#review, #accounts, #drive) still open the right tab.
// R34: "#gaps" (the LINE buttons) opens 任務清單 on 有名額 (R45; was 有缺額; VolunteerShifts reads the hash)
const TAB_ALIAS: Record<string, TabKey> = { review: "roster", accounts: "system", drive: "system", gaps: "open" };

// R15: menu groups (side menu on desktop; one scrolling strip on mobile). R16: grouped by who can use them.
// R18: each group has its own colour (nav, panel background and heading), so it is clear which part of the
// page you are in, especially on phones where everything is one long page.
const TAB_GROUPS: { tone: GroupKey; keys: TabKey[] }[] = [
  { tone: "volunteer", keys: ["mine", "open", "photos", "apply"] },
  { tone: "admin", keys: ["tasks", "roster", "news", "reports"] },
  // R22: 網站設定 next to 系統設定
  { tone: "super", keys: ["system", "site"] },
];
const groupOf = (key: TabKey) => TAB_GROUPS.find(group => group.keys.includes(key)) ?? TAB_GROUPS[0];

// R18: the LINE promotion link points at "/#open". Logging in goes through LINE and comes back to "/", which loses
// the "#open", so remember it for this browser tab and go there after login.
const AFTER_LOGIN = "vfs-after-login";
function rememberTarget() {
  try { if (window.location.hash.length > 1) sessionStorage.setItem(AFTER_LOGIN, window.location.hash.slice(1)); } catch { /* storage unavailable */ }
}

// R32 (D-073): an invitation link opens "/?invite=<token>". The token is taken out of the address bar at once (so it is
// not left in the history or shared by accident) and kept for this browser tab until the LINE login uses it.
const INVITE_KEY = "vfs-invite";
// R36: same form as worker/invites.ts (32 characters + "." + 22-character signature); older links are shown as invalid
const INVITE_TOKEN = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{22}$/;
function forgetInvite() {
  try { sessionStorage.removeItem(INVITE_KEY); } catch { /* storage unavailable */ }
}
/** Message after a login with an invitation ("?joined=" from the server). */
const JOINED_TEXT: Record<string, string> = {
  admin: "已透過邀請連結成為管理員。",
  volunteer: "已透過邀請連結登入。請在下方填寫真實姓名並送出，送出後直接成為志工，不用等審核。",
  already: "您已經是本隊成員（或已送出申請），這次沒有用到邀請連結。",
  invalid: "邀請連結已失效（已使用、已過期或已撤銷），這次以一般方式登入。",
};
function inviteText(info: InviteInfo, button = "使用 LINE 登入"): string {
  const until = info.expiresAt ? "連結有效到 " + formatDateTime(info.expiresAt) + "，只能使用一次。" : "";
  switch (info.status) {
    case "valid": return info.role === "admin"
      ? `您收到成為管理員的邀請。請按「${button}」，登入後就會成為管理員。` + until
      : `您收到加入志工的邀請。請按「${button}」，登入後填寫真實姓名送出，就會直接成為志工，不用等審核。` + until;
    case "bound": return "這個邀請連結已經有人用來登入。如果是您本人，請直接用 LINE 登入，繼續填寫申請。";
    case "used": return "這個邀請連結已經使用過了。如果您已經加入，直接用 LINE 登入即可。";
    default: return "這個邀請連結已失效（已過期或已撤銷），請向管理員索取新的連結。";
  }
}

function identityLabel(account: SignedIn): string {
  const parts: string[] = [];
  if (account.roles.admin === "super_admin") parts.push("超級管理員");
  if (account.roles.admin === "admin") parts.push(account.adminTitle || "管理員");
  if (account.roles.volunteer === "active") parts.push("志工");
  if (account.roles.volunteer === "suspended") parts.push("志工（已停權）");
  if (parts.length) return parts.join("・");
  if (account.roles.application === "pending") return "志工申請審核中";
  if (account.roles.application === "rejected") return "志工申請已退回";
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
  if (account.roles.admin === "super_admin") tabs.push("system", "site");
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
  // R52 (D-094): the new volunteer screens, opened from "/new" and remembered on this device
  const [simple, setSimple] = useState(() => { takeNewPath(); return simpleUi(); });
  const [font, setFont] = useState<FontSize>(() => readFont());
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
  // R32: invitation link, what the server said about it, the result of the login, and a refused login
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [inviteInfo, setInviteInfo] = useState<InviteInfo | null>(null);
  const [joinedNotice, setJoinedNotice] = useState("");
  const [loginClosed, setLoginClosed] = useState(false);
  // R23: data kept in this page's memory (dataCache.ts) belongs to one person with one set of roles. When that changes
  // (log in, log out, another account, roles changed) it is cleared, then the main lists are loaded in the background.
  const identity = account?.authenticated ? account.csrfToken + "|" + JSON.stringify(account.roles) + "|" + (account.adminTitle ?? "") : "";
  const lastIdentity = useRef("");
  useEffect(() => {
    // nothing is kept before the first sign-in; clearing then would only throw away the lists the tab just started loading
    if (lastIdentity.current !== "" && lastIdentity.current !== identity) clearData();
    lastIdentity.current = identity;
    if (!account?.authenticated) return;
    const urls: string[] = [];
    if (account.roles.volunteer === "active" || account.roles.admin) urls.push("/api/announcements");
    if (account.roles.volunteer === "active") urls.push("/api/shifts");
    if (account.roles.admin) urls.push("/api/admin/tasks");
    prefetchData(urls);
    // identity covers everything used here
  }, [identity]);
  // R23: coming back to the page (e.g. from LINE) refreshes what is on screen
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") wakeScreens(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // R22: site settings (last ones from this browser first, then the server's)
  const [site, setSite] = useState<SiteSettings>(() => { applySite(currentSite()); return currentSite(); });
  const showSettings = useCallback((settings: SiteSettings) => { applySite(settings); setSite(settings); }, []);
  useEffect(() => {
    let live = true;
    fetch(siteUrl(), { credentials: "same-origin" })
      .then(response => (response.ok ? response.json() : null))
      .then((result: { settings?: unknown } | null) => { if (live && result?.settings) showSettings(mergeSettings(result.settings)); })
      .catch(() => { /* keep the settings already shown */ });
    return () => { live = false; };
  }, [showSettings]);

  const refreshMe = useCallback(async () => {
    try {
      const response = await fetch("/api/me", { credentials: "same-origin" });
      // R36: Firestore's daily free limit is used up (worker/index.ts quotaResponse)
      if (response.status === 503) {
        const problem = await response.json().catch(() => null) as { error?: unknown } | null;
        if (problem?.error === "DB_QUOTA_EXCEEDED") {
          setAccount(null);
          setMeState("quota");
          return;
        }
      }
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
  // R30: shifts whose attendance still needs marking, shown on the 任務管理 menu item; the same kept copy of the task
  // list as the 任務管理 screen (loaded after sign-in), so marking attendance there changes this number too.
  // R34: this stays on every page, so on its own it reloads the task list only when the kept copy is over 5 minutes
  // old (coming back from LINE used to reload it every time; the 任務管理 screen itself still uses its own age)
  const tasksSummary = useData<{ attention?: { pendingShifts?: number } }>(isAdmin ? "/api/admin/tasks" : null, BADGE_MAX_AGE_MS);
  const attendanceCount = isAdmin ? tasksSummary.data?.attention?.pendingShifts ?? 0 : 0;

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

  // R24: reminder on the 報表 menu item when the weekly automatic backup failed (super admin only)
  const [backupAlert, setBackupAlert] = useState(false);
  // R41: the same request also says whether Drive must be connected again and whether an annual archive is waiting,
  // shown on the folded sections of 系統設定 and 資料報表
  const [superNotes, setSuperNotes] = useState<SuperNotes>({ driveStatus: "", archive: null });
  const refreshBackup = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/backup/status", { credentials: "same-origin" });
      if (!response.ok) return;
      const result = await response.json() as { attention?: boolean; driveStatus?: string; archive?: SuperNotes["archive"]; driveSpace?: DriveSpace | null };
      setBackupAlert(result.attention === true);
      setSuperNotes({ driveStatus: result.driveStatus ?? "", archive: result.archive ?? null, driveSpace: result.driveSpace ?? null });
    } catch {
      // the reminder is only a hint
    }
  }, []);
  useEffect(() => { if (isSuper) void refreshBackup(); else { setBackupAlert(false); setSuperNotes({ driveStatus: "", archive: null }); } }, [isSuper, refreshBackup]);
  // R46 (D-088): a nearly full Drive (checked after each saved backup) is shown like a failed backup
  const spaceShare = shareOf(superNotes.driveSpace);
  const driveFull = spaceWarn(superNotes.driveSpace);
  const driveNote = superNotes.driveStatus === "reauth_required" ? "需要重新連線" : superNotes.driveStatus === "not_connected" ? "尚未連線"
    : driveFull && spaceShare !== null ? `空間已用 ${Math.floor(spaceShare * 100)}%` : "";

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

  // R32: "?invite=" (an invitation link), "?joined=" (after logging in with one), "?login=closed" (refused at the gate)
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    let token: string | null = null;
    const fromLink = query.get("invite");
    if (fromLink !== null) {
      query.delete("invite");
      if (INVITE_TOKEN.test(fromLink)) {
        token = fromLink;
        try { sessionStorage.setItem(INVITE_KEY, fromLink); } catch { /* storage unavailable */ }
      } else {
        // R36: a broken or pre-R36 link says so (nothing is asked from the server)
        setInviteInfo({ status: "invalid" });
      }
    } else {
      try { token = sessionStorage.getItem(INVITE_KEY); } catch { /* storage unavailable */ }
      if (token && !INVITE_TOKEN.test(token)) token = null;
    }
    const joined = query.get("joined");
    if (joined !== null) {
      query.delete("joined");
      if (JOINED_TEXT[joined]) setJoinedNotice(JOINED_TEXT[joined]);
      if (joined === "volunteer") setTab("apply");
      forgetInvite();
      token = null;
    }
    if (query.get("login") !== null) {
      if (query.get("login") === "closed") setLoginClosed(true);
      query.delete("login");
    }
    if (fromLink !== null || joined !== null || window.location.search !== (query.toString() ? "?" + query.toString() : "")) {
      window.history.replaceState({}, "", window.location.pathname + (query.toString() ? "?" + query.toString() : "") + window.location.hash);
    }
    if (!token) return;
    setInviteToken(token);
    fetch("/api/invites/check", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
    })
      .then(response => (response.ok ? response.json() : null))
      .then((result: InviteInfo | null) => { if (result?.status) setInviteInfo(result); })
      .catch(() => { /* the plain login button still works */ });
  }, []);
  const inviteLogin = inviteToken && inviteInfo && (inviteInfo.status === "valid" || inviteInfo.status === "bound")
    ? "/api/auth/line/start?invite=" + encodeURIComponent(inviteToken) : "/api/auth/line/start";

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
        body: JSON.stringify({ realName: applicationName, consent: applicationConsent, consentVersion: applicationInfo?.consent?.version }),
      });
      const result = await response.json() as { status?: string; error?: string };
      if (!response.ok) throw new Error(result.error ?? "APPLICATION_SUBMIT_FAILED");
      // R32: sent with an invitation: approved at once
      if (result.status === "approved") { setJoinedNotice("已成為志工，可以開始登記班次了。"); setTab("mine"); }
      await refreshMe();
      await refreshApplication();
    } catch (error) {
      // R22: the notice changed while the form was open: show the new one (the name stays, the box is unticked)
      if (error instanceof Error && error.message === "CONSENT_VERSION_CHANGED") {
        const name = applicationName;
        await refreshApplication();
        setApplicationName(name);
      }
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
      clearData(); // R23: nothing of this person stays in the page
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
    <a className="line-button" href={inviteLogin} onClick={rememberTarget}>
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
            <p className="hint">等待管理員審核，核准後這裡會出現「{tabName("mine")}」與「{tabName("open")}」。</p>
            <p className="hint">送出時間：{applicationInfo.appliedAt ? new Date(applicationInfo.appliedAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—"}</p>
          </article>
        ) : null}
        {applicationInfo && applicationInfo.gateClosed && !applicationInfo.invited && (applicationInfo.status === "none" || applicationInfo.status === "rejected" || applicationInfo.status === "revoked") ? (
          <article className="card">
            <div className="card-head"><strong>申請成為志工</strong></div>
            <p className="hint">{GATE_CLOSED_TEXT}拿到邀請連結後，點連結重新用 LINE 登入，就可以送出申請。</p>
          </article>
        ) : applicationInfo && (applicationInfo.status === "none" || applicationInfo.status === "rejected" || applicationInfo.status === "revoked") ? (
          <article className="card">
            <div className="card-head"><strong>申請成為志工</strong></div>
            {applicationInfo.invited ? <p className="feedback feedback-ok">您是透過邀請連結加入的：送出後直接成為志工，不用等審核。</p>
              : applicationInfo.status === "rejected" ? <p className="feedback feedback-warn">您先前的申請已退回，可以修改後重新送出。</p> : null}
            <label className="field">真實姓名
              <input className="input" type="text" maxLength={30} value={applicationName} onChange={event => setApplicationName(event.target.value)} />
            </label>
            {/* R22: the notice is edited in 網站設定 (HTML cleaned by the server) */}
            {applicationInfo.consent ? <div className="application-privacy"><RichBody html={applicationInfo.consent.html} /></div> : null}
            <label className="check">
              <input type="checkbox" checked={applicationConsent} onChange={event => setApplicationConsent(event.target.checked)} />
              <span>我已閱讀並同意上述個人資料蒐集說明</span>
            </label>
            <div className="actions">
              <button className="btn btn-primary" type="button" disabled={!applicationConsent || !applicationName.trim() || applicationSubmitting || !applicationInfo.consent} onClick={submitApplication}>
                {applicationSubmitting ? "送出中…" : applicationInfo.invited ? "送出並加入" : "送出志工申請"}
              </button>
            </div>
            <Feedback state={fb.feedback} at="apply" />
          </article>
        ) : null}
        {signedIn.roles.admin ? <p className="hint">您是管理員：送出後可以到「{tabName("roster")}」的「待審核」核准自己。</p> : null}
      </div>
    );
  }

  function adminPanel(active: TabKey) {
    if (!account?.authenticated) return null;
    const tabs = tabsFor(account);
    const groups = TAB_GROUPS.map(group => ({ ...group, keys: group.keys.filter(key => tabs.includes(key)) })).filter(group => group.keys.length > 0);
    return (
              <section className={"tab-panel tab-panel-" + groupOf(active).tone} aria-labelledby="page-title">
                <div className="tab-panel-head">
                  {groups.length > 1 ? <span className="tab-panel-group">{groupName(groupOf(active).tone)}</span> : null}
                  <h1 className="page-title" id="page-title">{tabName(active)}</h1>
                </div>
                {active === "mine" ? <VolunteerShifts key="mine" csrfToken={account.csrfToken} view="mine" /> : null}
                {active === "open" ? <VolunteerShifts key="open" csrfToken={account.csrfToken} view="open" /> : null}
                {active === "photos" ? <PhotoUpload csrfToken={account.csrfToken} isAdmin={account.roles.admin !== null} /> : null}
                {active === "news" ? <Announcements csrfToken={account.csrfToken} onChanged={() => setNewsKey(key => key + 1)} /> : null}
                {active === "apply" ? applicationTab(account) : null}
                {active === "roster" ? (
                  <>
                    <InvitePanel csrfToken={account.csrfToken} scope="volunteer" />
                    <VolunteerRoster csrfToken={account.csrfToken} onChanged={async () => { await refreshMe(); await refreshPending(); }} />
                  </>
                ) : null}
                {active === "reports" ? <Reports csrfToken={account.csrfToken} superAdmin={isSuper} backupAlert={backupAlert} notes={superNotes} onBackupChanged={() => void refreshBackup()} /> : null}
                {active === "tasks" ? <AdminTasks csrfToken={account.csrfToken} superAdmin={isSuper} /> : null}
                {active === "system" ? (
                  <>
                    {/* R41: every part is folded; a part is drawn (and its data read) only when opened */}
                    <Fold title="管理員">
                      <AdminAccounts csrfToken={account.csrfToken} />
                    </Fold>
                    <Fold id="member-access" title="新成員加入方式與邀請連結" note={site.memberGate === "closed" ? "僅限邀請" : "自由申請"}>
                      <MemberGatePanel csrfToken={account.csrfToken} settings={site} onChanged={settings => { markSiteSaved(); showSettings(settings); }} />
                      <InvitePanel key={site.memberGate} csrfToken={account.csrfToken} scope="all" />
                    </Fold>
                    <Fold title="雲端硬碟（照片與報表）" note={driveNote || undefined} tone="red" openWhen={driveNote !== ""}>
                      <DrivePanel csrfToken={account.csrfToken} />
                    </Fold>
                    <Fold title="LINE 機器人">
                      <LineBotPanel csrfToken={account.csrfToken} />
                    </Fold>
                    <Fold id="backfill" title="補登服務紀錄">
                      <BackfillSwitch csrfToken={account.csrfToken} />
                    </Fold>
                    <Fold id="issue-reports" title="問題回報" note={issueCount > 0 ? `${issueCount} 筆未處理` : undefined} tone="amber">
                      <IssueReportList csrfToken={account.csrfToken} onChanged={() => void refreshIssues()} />
                    </Fold>
                  </>
                ) : null}
                {active === "site" ? <SiteSettingsPage csrfToken={account.csrfToken} onSaved={showSettings} /> : null}
              </section>
    );
  }

  // ------------------------------------------------------------ signed in: compact header, side menu (desktop) or scrolling tabs (mobile)
  if (meState === "ready" && account?.authenticated) {
    const tabs = tabsFor(account);
    const active: TabKey | null = tabs.includes(tab as TabKey) ? tab as TabKey : tabs[0] ?? null;
    const groups = TAB_GROUPS.map(group => ({ ...group, keys: group.keys.filter(key => tabs.includes(key)) })).filter(group => group.keys.length > 0);
    // R52: a volunteer (not an admin) gets fixed buttons under the header instead of the scrolling menu
    const fixedNav = simple && groups.length === 1 && tabs.length > 1;
    const volunteerTab = active !== null && groupOf(active).tone === "volunteer";
    const chooseFont = (size: FontSize) => { setFont(size); saveFont(size); };
    if (simple) {
      return (
        <div className={"app app-simple" + (font === "large" ? " font-large" : "")}>
          <header className="simple-header">
            <div className="simple-header-row">
              <a className="app-brand" href="/" aria-label={site.siteName + "首頁"}>
                <BrandMark mark={site.mark} />
                <span className="app-brand-name">{site.siteName}</span>
              </a>
              <button className="btn btn-outline simple-logout" type="button" onClick={logout}>登出</button>
            </div>
            <div className="simple-header-row">
              <span className="simple-who">{account.displayName || "已登入"}</span>
              <span className="simple-font" role="group" aria-label="字體大小">
                <span>字體：</span>
                <button type="button" aria-pressed={font === "normal"} onClick={() => chooseFont("normal")}>標準</button>
                <button type="button" aria-pressed={font === "large"} onClick={() => chooseFont("large")}>大</button>
              </span>
            </div>
          </header>
          {offlineBanner}
          {logoutError ? <p className="notice-bar" role="alert">{logoutError}</p> : null}
          {fixedNav ? (
            <nav className="simple-nav" aria-label="功能選單">
              {tabs.map(key => (
                <button key={key} type="button" data-tab={key} aria-current={active === key ? "page" : undefined}
                  className={active === key ? "simple-nav-on" : undefined} onClick={() => chooseTab(key)}>{tabName(key)}</button>
              ))}
            </nav>
          ) : null}
          <div className={"app-body" + (tabs.length > 1 && !fixedNav ? "" : " app-body-single")}>
            {tabs.length > 1 && !fixedNav ? (
              <nav className="app-nav" aria-label="功能選單" ref={navRef}>
                {groups.map(group => (
                  <div className={"nav-group nav-group-" + group.tone} key={group.tone}>
                    {groups.length > 1 ? <p className="nav-label">{groupName(group.tone)}</p> : null}
                    {group.keys.map(key => (
                      <button key={key} type="button" data-tab={key} aria-current={active === key ? "page" : undefined}
                        className={"nav-item" + (active === key ? " nav-item-active" : "")} onClick={() => chooseTab(key)}>
                        <span>{tabName(key)}</span>
                        {key === "tasks" && attendanceCount > 0 ? <span className="nav-badge" aria-label={attendanceCount + " 班待確認出勤"}>{attendanceCount}</span> : null}
                        {key === "roster" && pendingCount > 0 ? <span className="nav-badge" aria-label={pendingCount + " 筆待審核"}>{pendingCount}</span> : null}
                        {key === "reports" && (backupAlert || driveFull) ? <span className="nav-badge" aria-label={backupAlert ? "自動備份失敗" : "雲端硬碟空間快滿了"}>!</span> : null}
                        {key === "system" && issueCount > 0 ? <span className="nav-badge" aria-label={issueCount + " 筆未處理的問題回報"}>{issueCount}</span> : null}
                      </button>
                    ))}
                  </div>
                ))}
              </nav>
            ) : null}
            <main className="app-main">
              {driveNotice ? <p className="feedback feedback-ok" role="status">{driveNotice}</p> : null}
              {joinedNotice ? <p className="feedback feedback-ok" role="status">{joinedNotice}</p> : null}
              {account.roles.volunteer === "active" || account.roles.admin ? <SimpleBoard refreshKey={newsKey} /> : null}
              {active === null ? (
                <article className="simple-card"><p className="simple-task">志工資格已停權</p><p className="simple-detail">目前無法登記班次，如有疑問請聯絡管理員。</p></article>
              ) : volunteerTab ? (
                <section className="simple-panel" aria-labelledby="page-title">
                  <h1 className="simple-title" id="page-title">{tabName(active)}</h1>
                  {active === "mine" ? <SimpleShifts key="mine" csrfToken={account.csrfToken} view="mine" onGoOpen={() => chooseTab("open")} /> : null}
                  {active === "open" ? <SimpleShifts key="open" csrfToken={account.csrfToken} view="open" /> : null}
                  {active === "photos" ? <PhotoUpload csrfToken={account.csrfToken} isAdmin={account.roles.admin !== null} simple /> : null}
                  {active === "apply" ? applicationTab(account) : null}
                </section>
              ) : adminPanel(active)}
            </main>
          </div>
          <SiteFooter settings={site} className="app-footer" onIssue={() => setIssueOpen(true)} contact />
          <p className="simple-old"><button className="link-button" type="button" onClick={() => { leaveSimpleUi(); setSimple(false); }}>回到舊版畫面</button></p>
          {issueOpen ? <IssueReportDialog loggedIn onClose={closeIssue} /> : null}
        </div>
      );
    }
    return (
      <div className="app">
        <header className="app-header">
          <div className="app-header-inner">
            <a className="app-brand" href="/" aria-label={site.siteName + "首頁"}>
              <BrandMark mark={site.mark} />
              <span className="app-brand-name">{site.siteName}</span>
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
                <div className={"nav-group nav-group-" + group.tone} key={group.tone}>
                  {groups.length > 1 ? <p className="nav-label">{groupName(group.tone)}</p> : null}
                  {group.keys.map(key => (
                    <button key={key} type="button" data-tab={key} aria-current={active === key ? "page" : undefined}
                      className={"nav-item" + (active === key ? " nav-item-active" : "")} onClick={() => chooseTab(key)}>
                      <span>{tabName(key)}</span>
                      {key === "tasks" && attendanceCount > 0 ? <span className="nav-badge" aria-label={attendanceCount + " 班待確認出勤"} title={attendanceCount + " 班待確認出勤"}>{attendanceCount}</span> : null}
                      {key === "roster" && pendingCount > 0 ? <span className="nav-badge" aria-label={pendingCount + " 筆待審核"}>{pendingCount}</span> : null}
                      {key === "reports" && (backupAlert || driveFull) ? <span className="nav-badge" aria-label={backupAlert ? "自動備份失敗" : "雲端硬碟空間快滿了"} title={backupAlert ? "自動備份失敗" : "雲端硬碟空間快滿了"}>!</span> : null}
                      {key === "system" && issueCount > 0 ? <span className="nav-badge" aria-label={issueCount + " 筆未處理的問題回報"}>{issueCount}</span> : null}
                    </button>
                  ))}
                </div>
              ))}
            </nav>
          ) : null}
          <main className="app-main">
            {driveNotice ? <p className="feedback feedback-ok" role="status">{driveNotice}</p> : null}
            {joinedNotice ? <p className="feedback feedback-ok" role="status">{joinedNotice}</p> : null}
            {inviteInfo?.status === "valid" && inviteToken ? (
              <article className="card invite-signed-in">
                <p className="hint">{inviteText(inviteInfo, "接受邀請")}</p>
                <div className="actions">
                  <a className="btn btn-primary" href={inviteLogin}>接受邀請</a>
                  <button className="btn" type="button" onClick={() => { forgetInvite(); setInviteToken(null); setInviteInfo(null); }}>略過</button>
                </div>
              </article>
            ) : null}
            {account.roles.volunteer === "active" || account.roles.admin ? <AnnouncementBoard refreshKey={newsKey} /> : null}
            {active === null ? (
              <article className="card">
                <div className="card-head"><strong>志工資格已停權</strong></div>
                <p className="hint">目前無法登記班次，如有疑問請聯絡管理員。</p>
              </article>
            ) : (
              adminPanel(active)
            )}
          </main>
        </div>
        <SiteFooter settings={site} className="app-footer" onIssue={() => setIssueOpen(true)} contact />
        {issueOpen ? <IssueReportDialog loggedIn onClose={closeIssue} /> : null}
      </div>
    );
  }

  // ------------------------------------------------------------ signed out / checking: one compact card with the login button
  return (
    <div className={"landing" + (simple ? " landing-simple" : "")}>
      {offlineBanner}
      {/* R32: while the gate is closed the 「第一次使用」 text says that new members join by invitation (R45: 邀請制) */}
      <LandingCard settings={site.memberGate === "closed" ? { ...site, firstUse: GATE_CLOSED_TEXT } : site} login={loginArea}
        status={
          <>
            {meState === "error" ? <p className="hint">暫時無法確認登入狀態，可以直接登入或稍後重新整理。</p> : null}
            {meState === "quota" ? <p className="feedback feedback-error" role="status">{errorText("DB_QUOTA_EXCEEDED")}</p> : null}
            {loginClosed ? <p className="feedback feedback-warn" role="status">{NOT_MEMBER_TEXT}{GATE_CLOSED_TEXT}</p> : null}
            {inviteInfo ? <p className={"feedback " + (inviteInfo.status === "valid" || inviteInfo.status === "bound" ? "feedback-ok invite-landing" : "feedback-error")} role="status">{inviteText(inviteInfo)}</p> : null}
          </>
        } />
      <PublicNews />
      <SiteFooter settings={site} className="landing-footer" onIssue={() => setIssueOpen(true)} />
      {issueOpen ? <IssueReportDialog loggedIn={false} onClose={closeIssue} /> : null}
    </div>
  );
}
