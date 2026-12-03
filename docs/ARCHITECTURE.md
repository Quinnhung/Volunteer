# 系統架構（ARCHITECTURE）

- 版本：V1.2 Phase 0 LINE Login POC verified
- 更新日期：2026-12-03
- 狀態：LINE Login POC 已完成真實帳號驗證；Firestore 與 Google Drive 待串接

## 1. 架構目標

採用純網頁架構，讓志工與管理員使用同一個網站及 LINE Login。前端不直接持有 LINE Channel Secret、Google OAuth Refresh Token 或 Firebase Service Account 機密。

## 2. 部署決策更新

原規劃為 Cloudflare Pages + 獨立 Workers API。Phase 0 改採 Cloudflare Workers + Static Assets，使用 Cloudflare Vite Plugin 將 React SPA 與 Worker API 整合為同一個部署單位。

採用原因：
- 前端和 /api/* 使用相同網域，簡化 HttpOnly Cookie、CSRF、CORS 及 OAuth Callback。
- Vite 開發環境可使用 Cloudflare Workers Runtime，讓本機與正式環境行為更接近。
- 前端靜態資產與 Worker API 同一版本部署，降低前後端版本錯配。
- 目前規模約 20–30 位志工，無須維護 Pages 與 Worker 兩套部署設定。

若未來有獨立 CDN、流量或團隊部署需求，再重新評估拆分 Pages 與 API Worker。

## 3. 技術組成

| 層次 | 技術 | 職責 |
|---|---|---|
| Web 前端 | React + Vite + TypeScript | 志工介面、管理介面、表單及照片上傳 |
| Hosting / API | Cloudflare Workers + Static Assets | 同一 Worker 提供靜態資產及 /api/* |
| 開發整合 | @cloudflare/vite-plugin | Vite 本機執行 Worker Runtime |
| CLI / 部署 | Wrangler | 本機模擬、設定及部署 |
| 身分 | LINE Login v2.1 / OpenID Connect | 驗證 LINE 帳號身分 |
| Database | Firebase Cloud Firestore | 使用者、申請、任務、班次、報名、出勤、公告、照片索引（待串接） |
| Photo Storage | Google Drive API v3 | 專案管理者個人 My Drive（待串接） |
| Scheduled reporting | Google Apps Script | 後續同步報表到 Google Sheets |
| Source control | GitHub | 程式碼、文件及版本管理 |

## 4. 高階資料流

```text
Browser (Volunteer / Admin)
        |
        | HTTPS - same origin
        v
Cloudflare Worker
   |                 |
   |                 +--> Static Assets (React SPA)
   |
   +--> LINE Login OAuth / OIDC
   |
   +--> Firestore (server-side access)
   |
   +--> Google Drive API (owner OAuth)

Firestore --(scheduled one-way export, optional)--> GAS --> Google Sheets
```

所有網站及 API 以同源 HTTPS 網址提供。Worker 處理 /api/*，其他路徑由 Static Assets 提供；SPA 未命中的前端路徑使用 single-page-application fallback。

## 5. LINE Login POC

本階段已建立最小化 LINE Login 驗證流程，但只完成身分驗證，不建立正式網站 Session。

流程：
1. 使用者點擊 LINE 登入測試連結。
2. Worker 產生 state、nonce 及 PKCE code_verifier。
3. Worker 將 state payload 以 HMAC 簽章後存入 Secure、HttpOnly、SameSite=Lax Cookie，五分鐘失效。
4. 瀏覽器導向 LINE Login v2.1 Authorization Code Flow，帶入 nonce、code_challenge 及 S256 方法。
5. LINE 導回 Worker Callback。
6. Worker 驗證 Cookie 簽章、state 及有效期限。
7. Worker 使用 Channel Secret 與 code_verifier 交換 Token。
8. Worker 呼叫 LINE Verify ID Token API，驗證 ID Token、Channel ID 及 nonce。
9. Worker 檢查 issuer、audience、nonce、subject 及 expiration。
10. 回傳 POC 成功頁；不保存、回傳或記錄 Access Token / ID Token，不建立登入 Session。

正式版本必須在此流程後加入 Firestore 身分查詢、志工申請／審核、角色授權及伺服器端 Session。不能把 POC 成功頁當成已登入應用程式。

## 6. Session 與 API（正式版本待實作）

- 使用伺服器管理的 Session，而非將 LINE ID Token 長期當作網站 Session。
- Cookie 設定 HttpOnly、Secure、SameSite=Lax 及合理有效期限。
- Session ID 使用高熵隨機值；後端只保存其雜湊值及到期時間。
- 登出時撤銷 Session。
- 所有受保護 API 都必須在 Worker 端檢查 Session 及使用者狀態。
- 寫入型請求檢查 Origin / CSRF Token。
- 前端路由隱藏不等於權限控管；後端每個 API 都必須獨立授權。

## 7. 志工申請與角色判斷

- LINE Login 完成只代表身分已驗證。
- 新使用者提交申請後建立 volunteerApplications/{lineSub}，狀態為 pending。
- 管理員審核通過後，後端建立或啟用 volunteers/{lineSub}。
- 角色由 admins 與 volunteers 的伺服器端資料決定，不採信瀏覽器傳來的 role。
- 待審、拒絕、停用帳號不得存取志工專屬資料。

## 8. Firestore 存取策略（待 Phase 0 POC）

Firestore 是唯一正式資料來源。排班及報名等交易由 Worker 後端執行。

V1 不讓瀏覽器直接讀寫 Firestore；由 Worker 集中存取並統一執行權限檢查。Firestore Security Rules 對未授權 Client 預設拒絕；後端服務憑證則透過 IAM 控管。

需驗證 Cloudflare Workers 對 Firestore REST API 的安全存取方式；不要假設 Node.js Firebase Admin SDK 在 Worker Runtime 一定可直接運作。

## 9. Google Drive 個人帳號整合（待後續 POC）

照片儲存空間為專案管理者的 Google One 個人帳號 My Drive。

- 由管理者以 Google OAuth Server-side Web Flow 授權。
- Refresh Token 只能由 Worker 使用，並需加密保存。
- 優先評估 drive.file scope。
- 上傳使用 Google Drive Resumable Upload。
- Firestore 保存 Drive File ID 及照片中繼資料。
- 必須驗證手機瀏覽器、分段上傳、斷線續傳、逾時及工作階段過期處理。
- 不使用 Service Account 作為個人 My Drive 檔案擁有者。

## 10. 環境變數

目前 LINE Login POC 需要：

- LINE_LOGIN_CHANNEL_ID
- LINE_LOGIN_CHANNEL_SECRET
- LINE_LOGIN_CALLBACK_URL
- LINE_OAUTH_STATE_SECRET

這些值應放入本機 .dev.vars 或 Cloudflare Worker Variables / Secrets，不可提交 Git。

正式階段可能再增加 Firebase Project / Service Account、Google OAuth Client ID / Secret、Drive Token 加密金鑰及 Session 相關 Secrets。實際變數名稱以實作時的設定文件為準。
