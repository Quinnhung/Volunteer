# 系統架構（ARCHITECTURE）

- 版本：V1.0 規劃
- 更新日期：2026-12-02
- 狀態：待 Phase 0 技術驗證

## 1. 架構目標

採用純網頁架構，讓志工與管理員使用同一個網站及 LINE Login。前端不直接持有 LINE Channel Secret、Google OAuth Refresh Token 或 Firebase Service Account 機密。

## 2. 建議技術組成

| 層次 | 建議技術 | 職責 |
|---|---|---|
| Web 前端 | React + Vite + TypeScript | 志工介面、管理介面、表單及照片上傳 |
| Hosting | Cloudflare Pages | 提供前端靜態資源 |
| API / Callback | Cloudflare Workers | LINE OAuth Callback、Session、API、Drive 上傳轉接 |
| 身分 | LINE Login v2.1 / OpenID Connect | 驗證 LINE 帳號身分 |
| Database | Firebase Cloud Firestore | 使用者、申請、任務、班次、報名、出勤、公告、照片索引 |
| Photo Storage | Google Drive API v3 | 專案管理者個人 My Drive |
| Scheduled reporting | Google Apps Script | 後續同步報表到 Google Sheets |
| Source control | GitHub | 程式碼、文件及版本管理 |

前端框架是建議方案，應在專案初始化時確認；不應為了選框架延後 Phase 0 的登入及資料存取驗證。

## 3. 高階資料流

```text
Browser (Volunteer / Admin)
        |
        | HTTPS
        v
Cloudflare Pages (React Web App)
        |
        | same-origin /api/*
        v
Cloudflare Workers
   |          |              |
   |          |              +--> Google Drive API
   |          |                   (owner OAuth)
   |          |
   |          +------------------> LINE Login
   |                               (OAuth / OIDC)
   |
   +-----------------------------> Firestore
                                   (server-side access)

Firestore --(scheduled one-way export, optional)--> GAS --> Google Sheets
```

建議讓網站和 API 使用同一個 HTTPS 網域，將 `/api/*` 路由至 Worker，其他路徑提供 Pages 靜態網站。這可簡化 Cookie、CORS 與 CSRF 控制。若實際部署必須使用不同網域，需重新設計 Cookie Domain、SameSite 及 CORS credentials 設定。

## 4. LINE Login 流程

1. 前端要求 Worker 建立登入流程。
2. Worker 產生不可預測的 `state`、`nonce`，並保存短效驗證狀態。
3. 瀏覽器導向 LINE Login v2.1 授權端點，採 OAuth 2.0 Authorization Code Flow / OpenID Connect。
4. LINE 導回 Worker Callback，帶回 authorization code 與 state。
5. Worker 比對 state，使用 Channel ID / Secret 交換 Token。
6. Worker 驗證 ID Token 的簽章、Issuer、Audience、Nonce、到期時間等欄位。
7. 以 ID Token 的 `sub` 作為此 Provider 範圍內的 LINE 身分識別鍵。
8. Worker 查詢 Firestore：
   - 存在於 `admins`：依管理員權限進入管理介面。
   - 存在於已核准 `volunteers`：進入志工介面。
   - 有待審申請：進入待審核頁。
   - 無申請：顯示加入申請表。
9. Worker 建立伺服器端 Session，以 HttpOnly Cookie 回傳瀏覽器。

LINE Login Channel 應先在 LINE Developers Console 確認 Provider。若未來要與既有 Messaging API Channel 使用同一個 LINE user ID，兩個 Channel 必須建立在同一 Provider；Channel 建立後不能任意搬移到其他 Provider。

V1 不使用 LINE Messaging API 或 LIFF。既有 Messaging API Channel 保留，但不列入本版本必要依賴。

## 5. Session 與 API

- 使用伺服器管理的 Session，而非將 LINE ID Token 長期當作網站 Session。
- Cookie 建議設定 `HttpOnly`、`Secure`、`SameSite=Lax` 及合理有效期限。
- Session ID 應使用高熵隨機值；資料庫只保存其雜湊值及到期時間。
- 登出時撤銷 Session。
- 所有受保護 API 都必須在 Worker 端檢查 Session 及使用者狀態。
- 寫入型請求檢查 Origin / CSRF Token，並採用嚴格 CORS 白名單。
- 前端路由隱藏不等於權限控管；後端每個 API 都必須獨立授權。

## 6. 志工申請與角色判斷

- LINE Login 完成只代表身分已驗證。
- 新使用者提交申請後建立 `volunteerApplications/{lineSub}`，狀態為 `pending`。
- 管理員審核通過後，後端建立或啟用 `volunteers/{lineSub}`。
- 角色由 `admins` 與 `volunteers` 的伺服器端資料決定，不採信瀏覽器傳來的 `role`。
- 待審、拒絕、停用帳號不得存取志工專屬資料。

## 7. Firestore 存取策略

Firestore 是唯一正式資料來源。排班及報名等交易由 Worker 後端執行。

建議 V1 不讓瀏覽器直接讀寫 Firestore；由 Worker 集中存取並統一執行權限檢查。Firestore Security Rules 仍應設定為拒絕未授權的 client 存取，後端 Service Account 則透過 IAM 控管。

Firestore 實作需在 Phase 0 驗證 Cloudflare Workers 可穩定使用的存取方式。可先以 Firestore REST API + 後端服務憑證概念驗證，再封裝為資料存取層；不要假設 Node.js Firebase Admin SDK 在 Worker Runtime 一定可直接運作。

## 8. 排班交易

報名 API 的交易至少應：
1. 驗證 Session、志工狀態及班次可報名狀態。
2. 讀取班次及名額。
3. 讀取相同志工／班次的既有報名紀錄。
4. 確認未重複報名且仍有名額。
5. 在同一 transaction 寫入報名紀錄並增加已報名人數。
6. 對 transaction conflict 執行適當重試及回傳明確結果。

取消報名亦須在同一 transaction 更新報名狀態及釋出名額，避免計數不一致。

## 9. Google Drive 個人帳號整合

使用者已確認照片儲存空間為 Google One 個人帳號的 My Drive，而非 Workspace Shared Drive。

建議流程：

1. 專案管理者以自己的 Google 帳號進行一次 OAuth 授權。
2. 後端以 Google OAuth Web Server Flow 取得 Access Token 及 Offline Refresh Token。
3. 只請求 V1 必要的 Drive 權限，優先評估 `drive.file`；如果管理功能必須讀取應用程式以外的既有檔案，才重新評估更廣的 scope。
4. Refresh Token 只能由 Worker 取得及使用，不能回傳前端、寫入前端設定或記錄到 Log。
5. Refresh Token 需加密保存；加密金鑰及 OAuth Client Secret 存於 Cloudflare Secret。
6. 上傳由 Worker 代表已授權的個人 Google 帳號操作，確保檔案位於該帳號的 My Drive。
7. Firestore 儲存 Drive File ID 及業務中繼資料，不儲存可公開繞過權限的照片 URL。

Google Drive 使用 Resumable Upload。V1 建議先採瀏覽器分段上傳至 Worker，再由 Worker 逐段轉送至 Google Drive，避免將完整大檔案載入 Worker 記憶體。分段大小可先以 4 MiB 作為測試起點（符合 256 KiB 倍數要求），最後一段可較小。上傳工作階段 URI 僅保存在後端，不回傳給瀏覽器。

上傳設計必須先完成 POC：驗證 CORS、手機瀏覽器、Content-Range、斷線續傳、Google 308 Resume Incomplete、逾時及 Session URI 過期重建。

### Google OAuth 注意事項

- 使用 `access_type=offline` 取得可在管理者不在線時更新 Access Token 的 Refresh Token。
- Google OAuth External 專案若仍處於 Testing，使用 Drive 等非基本身分 scope 時，Refresh Token 可能 7 天後失效；正式使用前須規劃 In production 狀態及適用的驗證要求。
- Google OAuth Refresh Token 可能因使用者撤銷授權或其他政策原因失效，系統須提供重新授權流程。
- 個人 Google One 儲存空間可用容量仍取決於帳號方案及帳號當下狀態，正式上線前須確認。

## 10. Cloudflare Worker 上傳限制與設計

目前 Cloudflare 官方文件列出的限制包括：Worker isolate 記憶體 128 MB；Workers Free CPU 時間 10 ms；Free / Pro zone 的單一進站 HTTP Request Body 上限 100 MB（依網站 zone plan，而非 Workers 計費方案）。網路等待時間不計入 CPU time。

因此：
- 不把整個相片檔案轉成 Base64 或一次讀入 Buffer。
- 使用小段、可重試的請求。
- 限制單一 chunk 大小並檢查 Content-Range。
- 設定上傳逾時、重試次數及清理未完成工作階段。
- 以真實手機照片做效能及記憶體測試。

## 11. GAS / Google Sheets 報表同步

- Firestore 為唯一資料來源。
- GAS 只負責定時讀取或接收後端整理的報表資料，輸出至 Google Sheets。
- V1 不允許試算表資料反向覆蓋核心志工、排班及出勤資料。
- 同步失敗需可重試並留下紀錄。
- 同步欄位及頻率在 V1 核心功能完成後定義。

## 12. 主要外部依賴

- LINE Login Channel 及 Provider 設定。
- Cloudflare Pages / Workers。
- Firebase / Firestore。
- Google Cloud Project、Drive API、Google OAuth。
- 專案管理者可使用的個人 Google One / My Drive 帳號。
