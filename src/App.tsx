import { useCallback, useEffect, useState } from "react";
import AdminAccounts from "./AdminAccounts";
import AdminTasks from "./AdminTasks";
import VolunteerShifts from "./VolunteerShifts";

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
type PhotoTask = { file: File; key: string; date: string; id?: string; sent: number; state: string; error?: string };

type ApplicationMe = {
  status: "none" | "pending" | "approved" | "rejected";
  realName: string | null;
  appliedAt: string | null;
  rejectedCount: number;
  lastRejectedAt: string | null;
};
type AdminApplication = {
  id: string;
  realName: string;
  displayName: string;
  status: "pending" | "approved" | "rejected";
  appliedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string;
  rejectedCount: number;
  lastRejectedAt: string | null;
};
type AdminApplicationFilter = "pending" | "approved" | "rejected" | "all";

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
  const [driveStatusFailed, setDriveStatusFailed] = useState(false);
  const [photoDate, setPhotoDate] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date()));
  const [photoTasks, setPhotoTasks] = useState<PhotoTask[]>([]);
  const [photoErrors, setPhotoErrors] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [applicationInfo, setApplicationInfo] = useState<ApplicationMe | null>(null);
  const [applicationLoading, setApplicationLoading] = useState(false);
  const [applicationName, setApplicationName] = useState("");
  const [applicationConsent, setApplicationConsent] = useState(false);
  const [applicationSubmitting, setApplicationSubmitting] = useState(false);
  const [applicationError, setApplicationError] = useState("");
  const [adminFilter, setAdminFilter] = useState<AdminApplicationFilter>("pending");
  const [adminApplications, setAdminApplications] = useState<AdminApplication[]>([]);
  const [adminApplicationsLoading, setAdminApplicationsLoading] = useState(false);
  const [adminApplicationsError, setAdminApplicationsError] = useState("");
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState("");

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

  const refreshApplication = useCallback(async () => {
    setApplicationLoading(true);
    setApplicationError("");
    try {
      const response = await fetch("/api/applications/me", { credentials: "same-origin" });
      const result = await response.json() as ApplicationMe & { error?: string };
      if (!response.ok) throw new Error(result.error ?? "APPLICATION_STATUS_FAILED");
      setApplicationInfo(result);
      if (result.status === "rejected") setApplicationName(result.realName ?? "");
      else if (result.status === "none") setApplicationName("");
      setApplicationConsent(false);
    } catch (error) {
      setApplicationError(error instanceof Error ? error.message : "APPLICATION_STATUS_FAILED");
    } finally {
      setApplicationLoading(false);
    }
  }, []);

  const loadAdminApplications = useCallback(async () => {
    setAdminApplicationsLoading(true);
    setAdminApplicationsError("");
    try {
      const response = await fetch("/api/admin/applications?status=" + adminFilter, { credentials: "same-origin" });
      const result = await response.json() as { items?: AdminApplication[]; error?: string };
      if (!response.ok || !Array.isArray(result.items)) throw new Error(result.error ?? "APPLICATION_LIST_FAILED");
      setAdminApplications(result.items);
    } catch (error) {
      setAdminApplicationsError(error instanceof Error ? error.message : "APPLICATION_LIST_FAILED");
      setAdminApplications([]);
    } finally {
      setAdminApplicationsLoading(false);
    }
  }, [adminFilter]);

  useEffect(() => {
    if (!account?.authenticated || account.roles.volunteer !== null) {
      setApplicationInfo(null);
      return;
    }
    void refreshApplication();
  }, [account?.authenticated, account?.authenticated ? account.roles.volunteer : null, refreshApplication]);

  useEffect(() => {
    if (!account?.authenticated || !account.roles.admin) {
      setAdminApplications([]);
      return;
    }
    void loadAdminApplications();
  }, [account?.authenticated, account?.authenticated ? account.roles.admin : null, loadAdminApplications]);

  async function submitApplication() {
    if (!account?.authenticated || !applicationConsent || !applicationName.trim()) return;
    setApplicationSubmitting(true);
    setApplicationError("");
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
      setApplicationError(error instanceof Error ? error.message : "APPLICATION_SUBMIT_FAILED");
    } finally {
      setApplicationSubmitting(false);
    }
  }

  async function reviewApplication(id: string, decision: "approve" | "reject", note: string) {
    if (!account?.authenticated || reviewBusy) return;
    setReviewBusy(true);
    setReviewError("");
    try {
      const response = await fetch("/api/admin/applications/" + encodeURIComponent(id) + "/" + decision, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": account.csrfToken },
        credentials: "same-origin",
        body: JSON.stringify({ note }),
      });
      const result = await response.json() as { status?: string; error?: string };
      if (!response.ok) throw new Error(result.error ?? "APPLICATION_REVIEW_FAILED");
      await loadAdminApplications();
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : "APPLICATION_REVIEW_FAILED");
    } finally {
      setReviewBusy(false);
    }
  }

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
      .catch(() => { if (active) { setDriveStatus(null); setDriveStatusFailed(true); } });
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


  function changePhotoFiles(event: React.ChangeEvent<HTMLInputElement>) {
    const next: PhotoTask[] = [];
    const errors: string[] = [];
    for (const file of Array.from(event.target.files ?? [])) {
      const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".heic", ".heif", ".mp4", ".mov"].includes(ext)) { errors.push(file.name + "：不支援的格式"); continue; }
      if ([".jpg", ".jpeg", ".png", ".heic", ".heif"].includes(ext) && file.size > 31457280) { errors.push(file.name + "：照片超過 30 MiB"); continue; }
      const key = "vfs_upload:" + photoDate + "|" + file.name + "|" + file.size + "|" + file.lastModified;
      if (photoTasks.some(task => task.key === key && task.state !== "已取消") || next.some(task => task.key === key)) { errors.push(file.name + "：已在上傳清單中"); continue; }
      next.push({ file, key, date: photoDate, id: localStorage.getItem(key) ?? undefined, sent: 0, state: "待上傳" });
    }
    setPhotoErrors(errors); setPhotoTasks(old => [...old, ...next]); event.target.value = "";
  }
  function patchPhoto(key: string, fields: Partial<PhotoTask>) {
    setPhotoTasks(old => old.map(task => task.key === key ? { ...task, ...fields } : task));
  }
  async function runPhoto(task: PhotoTask) {
    if (!account?.authenticated || account.roles.admin !== "super_admin") return;
    let id = task.id ?? localStorage.getItem(task.key) ?? undefined;
    let sent = task.sent;
    patchPhoto(task.key, { state: "上傳中", error: undefined });
    async function status(idValue: string) {
      const res = await fetch("/api/photos/uploads/" + idValue, { credentials: "same-origin" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error((await res.json() as { error?: string }).error ?? "DRIVE_STATUS_FAILED");
      return await res.json() as { status: string; uploadedBytes?: number };
    }
    try {
      if (id) {
        const st = await status(id);
        if (!st || ["expired", "cancelled", "failed"].includes(st.status)) { localStorage.removeItem(task.key); id = undefined; sent = 0; }
        else if (st.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
        else sent = st.uploadedBytes ?? 0;
      }
      if (!id) {
        const res = await fetch("/api/photos/uploads", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-CSRF-Token": account.csrfToken }, body: JSON.stringify({ fileName: task.file.name, size: task.file.size, date: task.date }) });
        const data = await res.json() as { uploadId?: string; error?: string };
        if (!res.ok || !data.uploadId) throw new Error(data.error ?? "UPLOAD_CREATE_FAILED");
        id = data.uploadId; localStorage.setItem(task.key, id);
      }
      while (sent < task.file.size) {
        const part = task.file.slice(sent, Math.min(sent + 8388608, task.file.size));
        let ok = false;
        for (let retry = 0; retry < 5 && !ok; retry++) {
          try {
            const res = await fetch("/api/photos/uploads/" + id + "?offset=" + sent, { method: "PUT", credentials: "same-origin", headers: { "X-CSRF-Token": account.csrfToken }, body: part });
            const data = await res.json() as { status?: string; uploadedBytes?: number; error?: string };
            if (res.ok && data.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
            if (res.ok && data.status === "active") { sent = data.uploadedBytes ?? sent + part.size; ok = true; }
            else if (res.status === 409 && data.error === "OFFSET_MISMATCH") { sent = data.uploadedBytes ?? sent; ok = true; }
            else if (res.status >= 500 || data.error === "DRIVE_UPLOAD_FAILED") {
              const st = await status(id);
              if (st?.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
              if (st?.status === "active") sent = st.uploadedBytes ?? sent;
              else throw new Error(data.error ?? "UPLOAD_FAILED");
              await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 16000][retry]));
            } else throw new Error(data.error ?? "UPLOAD_FAILED");
          } catch (err) {
            if (retry === 4) { patchPhoto(task.key, { state: "已暫停", sent, id, error: err instanceof Error ? err.message : "NETWORK_ERROR" }); return; }
            await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 16000][retry]));
            const st = await status(id).catch(() => null);
            if (st?.status === "completed") { localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id }); return; }
            if (st?.status === "active") sent = st.uploadedBytes ?? sent;
          }
        }
        if (!ok) { patchPhoto(task.key, { state: "已暫停", sent, id }); return; }
        patchPhoto(task.key, { sent, id, state: "上傳中" });
      }
      localStorage.removeItem(task.key); patchPhoto(task.key, { state: "完成", sent: task.file.size, id });
    } catch (err) { patchPhoto(task.key, { state: "失敗", error: err instanceof Error ? err.message : "UPLOAD_FAILED", id, sent }); }
  }
  async function runPhotoSingle(task: PhotoTask) {
    if (photoBusy) return;
    setPhotoBusy(true);
    try { await runPhoto(task); }
    finally { setPhotoBusy(false); }
  }

  async function runPhotoQueue() {
    if (photoBusy) return;
    setPhotoBusy(true);
    try { for (const task of photoTasks.filter(t => ["待上傳", "已暫停", "失敗"].includes(t.state))) await runPhoto(task); }
    finally { setPhotoBusy(false); }
  }
  async function cancelPhoto(task: PhotoTask) {
    if (task.id) {
      const res = await fetch("/api/photos/uploads/" + task.id, { method: "DELETE", credentials: "same-origin", headers: { "X-CSRF-Token": account?.authenticated ? account.csrfToken : "" } });
      if (!res.ok && res.status !== 404) { patchPhoto(task.key, { error: (await res.json() as { error?: string }).error ?? "CANCEL_FAILED" }); return; }
    }
    localStorage.removeItem(task.key); patchPhoto(task.key, { state: "已取消" });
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
              {account.roles.volunteer === null ? (
                <section className="drive-panel application-panel" aria-label="志工申請">
                  <h3>志工申請</h3>
                  {applicationLoading ? <p className="drive-detail">正在載入申請狀態…</p> : null}
                  {applicationError ? <p className="logout-error" role="alert">{applicationError}</p> : null}
                  {applicationInfo?.status === "pending" ? (
                    <>
                      <p className="drive-detail">申請已送出，等待管理員審核。</p>
                      <p className="drive-detail">送出時間：{applicationInfo.appliedAt ? new Date(applicationInfo.appliedAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—"}</p>
                    </>
                  ) : null}
                  {applicationInfo && (applicationInfo.status === "none" || applicationInfo.status === "rejected") ? (
                    <>
                      {applicationInfo.status === "rejected" ? <p className="logout-error">您先前的申請未通過，可以修改後重新送出。</p> : null}
                      <label className="drive-detail application-field">真實姓名
                        <input className="application-input" type="text" maxLength={30} value={applicationName} onChange={event => setApplicationName(event.target.value)} />
                      </label>
                      <p className="application-privacy">本平台僅蒐集您的真實姓名與 LINE 顯示名稱、LINE 帳號識別碼，用於確認志工身分、排班聯繫及服務紀錄，不會提供給第三方。資料保存在本平台的雲端資料庫，您可以隨時聯絡管理員查詢、更正或刪除您的資料。</p>
                      <label className="application-consent">
                        <input type="checkbox" checked={applicationConsent} onChange={event => setApplicationConsent(event.target.checked)} />
                        <span>我已閱讀並同意上述個人資料蒐集說明</span>
                      </label>
                      <button className="drive-button" type="button" disabled={!applicationConsent || !applicationName.trim() || applicationSubmitting} onClick={submitApplication}>
                        {applicationSubmitting ? "送出中…" : "送出志工申請"}
                      </button>
                    </>
                  ) : null}
                </section>
              ) : null}
              {account.roles.volunteer === "active" ? <VolunteerShifts csrfToken={account.csrfToken} /> : null}
              {account.roles.admin === "super_admin" || account.roles.admin === "admin" ? <AdminTasks csrfToken={account.csrfToken} /> : null}
              {account.roles.admin === "super_admin" || account.roles.admin === "admin" ? (
                <section className="drive-panel application-review-panel" aria-label="志工申請審核">
                  <h3>志工申請審核</h3>
                  <p className="drive-detail">請對照您的志工名冊後再核准。</p>
                  <div className="application-filters">
                    {([
                      ["pending", "待審核"],
                      ["approved", "已核准"],
                      ["rejected", "未通過"],
                      ["all", "全部"],
                    ] as Array<[AdminApplicationFilter, string]>).map(([value, label]) => (
                      <button className={"drive-button" + (adminFilter === value ? " application-filter-active" : "")} type="button" key={value} onClick={() => { setAdminFilter(value); setReviewNotes({}); }}>{label}</button>
                    ))}
                  </div>
                  {adminApplicationsError ? <p className="logout-error" role="alert">{adminApplicationsError}</p> : null}
                  {reviewError ? <p className="logout-error" role="alert">{reviewError}</p> : null}
                  {adminApplicationsLoading ? <p className="drive-detail">載入申請清單中…</p> : adminApplications.length === 0 ? (
                    <p className="drive-detail">目前沒有資料</p>
                  ) : adminApplications.map((item, index) => (
                    <div className="application-review-item" key={item.id}>
                      <p className="application-person"><strong>{item.realName}</strong><span>{item.displayName || "未提供 LINE 顯示名稱"}</span></p>
                      <p className="drive-detail">申請時間：{item.appliedAt ? new Date(item.appliedAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—"}</p>
                      <p className="drive-detail">狀態：{item.status === "pending" ? "待審核" : item.status === "approved" ? "已核准" : "未通過"}</p>
                      {item.rejectedCount > 0 ? <p className="drive-detail">曾被拒絕 {item.rejectedCount} 次</p> : null}
                      {item.status !== "pending" ? (
                        <>
                          <p className="drive-detail">審核時間：{item.reviewedAt ? new Date(item.reviewedAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }) : "—"}</p>
                          <p className="drive-detail">審核備註：{item.reviewNote || "—"}</p>
                        </>
                      ) : (
                        <>
                          <label className="drive-detail application-field">審核備註（選填）
                            <input className="application-input" type="text" maxLength={200} value={reviewNotes[item.id] ?? ""} onChange={event => setReviewNotes(old => ({ ...old, [item.id]: event.target.value }))} />
                          </label>
                          <div className="application-review-actions">
                            <button className="drive-button" type="button" disabled={reviewBusy} onClick={() => void reviewApplication(item.id, "approve", reviewNotes[item.id] ?? "")}>核准</button>
                            <button className="drive-button application-reject-button" type="button" disabled={reviewBusy} onClick={() => void reviewApplication(item.id, "reject", reviewNotes[item.id] ?? "")}>拒絕</button>
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </section>
              ) : null}
              {account.roles.admin === "super_admin" ? (
                <>
                <AdminAccounts csrfToken={account.csrfToken} />
                <section className="drive-panel" aria-label="Google Drive 連線測試">
                  <h3>Google Drive 連線（測試）</h3>
                  <p className="drive-detail">設定：{driveStatusFailed ? "狀態讀取失敗" : driveStatus ? (driveStatus.configured ? "已完成" : "未完成") : "載入中"}</p>
                  <p className="drive-detail">連線狀態：{driveStatusFailed ? "狀態讀取失敗" : driveStatus ? (driveStatus.status === "connected" ? "已連線" : driveStatus.status === "reauth_required" ? "需要重新授權" : "未連線") : "載入中"}</p>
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
                {driveStatus?.connected ? (
                  <section className="drive-panel photo-upload-panel" aria-label="照片影片上傳測試">
                    <h3>照片／影片上傳（測試）</h3>
                    <label className="drive-detail">上傳日期<input className="photo-date-input" type="date" value={photoDate} onChange={event => setPhotoDate(event.target.value)} /></label>
                    <label className="drive-detail">選擇照片或影片<input className="photo-file-input" type="file" multiple accept="image/jpeg,image/png,image/heic,image/heif,video/mp4,video/quicktime,.jpg,.jpeg,.png,.heic,.heif,.mp4,.mov" onChange={changePhotoFiles} /></label>
                    <p className="photo-upload-help">上傳期間請保持此頁開啟；若中斷，重新選擇同一個檔案與同一日期即可從中斷處繼續。</p>
                    {photoErrors.map((error, i) => <p className="logout-error" key={i}>{error}</p>)}
                    {photoTasks.map(task => <div className="photo-upload-item" key={task.key}>
                      <div className="photo-upload-heading"><strong>{task.file.name}</strong><span>{task.state}</span></div>
                      <p className="drive-detail">{(task.sent / 1048576).toFixed(2)} / {(task.file.size / 1048576).toFixed(2)} MiB（{Math.floor(task.sent / Math.max(task.file.size, 1) * 100)}%）</p>
                      <progress className="photo-progress" max={task.file.size} value={task.sent} />
                      {task.error ? <p className="logout-error">{task.error}</p> : null}
                      {["已暫停", "失敗"].includes(task.state) ? <button className="drive-button" type="button" disabled={photoBusy} onClick={() => void runPhotoSingle(task)}>繼續</button> : null}
                      {!["完成", "已取消"].includes(task.state) ? <button className="drive-button" type="button" disabled={photoBusy} onClick={() => void cancelPhoto(task)}>取消</button> : null}
                    </div>)}
                    {photoTasks.some(task => ["待上傳", "已暫停", "失敗"].includes(task.state)) ? <button className="drive-button" type="button" disabled={photoBusy} onClick={() => void runPhotoQueue()}>{photoBusy ? "依序上傳中…" : "開始／繼續上傳"}</button> : null}
                  </section>
                ) : null}
                </>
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
