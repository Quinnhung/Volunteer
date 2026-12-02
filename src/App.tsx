import { useEffect, useState } from "react";

type ApiHealth = {
  status: string;
  service: string;
};

type LineLoginConfig = {
  configured: boolean;
};

type ConnectionState = "checking" | "online" | "offline";

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>("checking");
  const [lineConfigured, setLineConfigured] = useState(false);

  useEffect(() => {
    let active = true;

    async function checkServices() {
      try {
        const [healthResponse, configResponse] = await Promise.all([
          fetch("/api/health", { credentials: "same-origin" }),
          fetch("/api/auth/line/config", { credentials: "same-origin" }),
        ]);

        if (!healthResponse.ok || !configResponse.ok) {
          throw new Error("API unavailable");
        }

        const health = (await healthResponse.json()) as ApiHealth;
        const config = (await configResponse.json()) as LineLoginConfig;

        if (!active) return;
        setConnection(health.status === "ok" ? "online" : "offline");
        setLineConfigured(config.configured);
      } catch {
        if (!active) return;
        setConnection("offline");
        setLineConfigured(false);
      }
    }

    void checkServices();
    return () => {
      active = false;
    };
  }, []);

  const connectionLabel =
    connection === "checking"
      ? "檢查系統連線中"
      : connection === "online"
        ? "系統 API 已連線"
        : "目前無法連線至 API";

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
          <h2>歡迎使用志工平台</h2>
          <p className="panel-description">
            使用 LINE 帳號登入，開始管理或參與志工服務。
          </p>

          {lineConfigured ? (
            <a className="line-button" href="/api/auth/line/start">
              <span className="line-icon" aria-hidden="true">LINE</span>
              <span>開始 LINE 登入測試</span>
              <span className="button-arrow" aria-hidden="true">→</span>
            </a>
          ) : (
            <button className="line-button line-button-disabled" disabled>
              <span className="line-icon" aria-hidden="true">LINE</span>
              <span>LINE 登入尚待設定</span>
              <span className="button-arrow" aria-hidden="true">→</span>
            </button>
          )}

          <div className={`setup-note ${lineConfigured ? "setup-note-ready" : ""}`}>
            <span className="note-indicator" />
            <span>
              {lineConfigured
                ? "LINE Login 環境變數已設定，可進行身分驗證測試。"
                : "目前為 Phase 0 開發環境，需先設定 LINE Login Channel 才能測試登入。"}
            </span>
          </div>

          <div className="panel-divider" />
          <p className="privacy-note">
            登入只用於驗證 LINE 身分。志工資格及管理員權限仍由系統審核與授權。
          </p>
        </aside>
      </section>

      <footer className="site-footer">
        <span>© Volunteer Flow Sync</span>
        <span>V1 · Phase 0 技術驗證</span>
      </footer>
    </main>
  );
}
