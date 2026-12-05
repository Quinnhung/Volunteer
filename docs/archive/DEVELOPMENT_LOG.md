> 封存文件（R21，2026-12-05）：內容停在封存當時，不再更新；現行規則與步驟請看 docs/ 下的其他文件。封存時已把 Email 改為角色描述。

# 開發歷程紀錄（DEVELOPMENT LOG）

- 專案：Volunteer Flow Sync
- 更新日期：2026-12-03
- 用途：保存重要需求決策、技術建置、除錯過程及驗收結果，供跨對話／跨開發階段交接。

## 1. 專案目標與已確認需求

Volunteer Flow Sync 是一套純網頁志工管理平台，約 20–30 位初期使用者。志工與管理員共用響應式網站，所有使用者使用 LINE Login。

已確認：
- 志工自行 LINE 登入並提交加入申請，狀態預設 pending，由管理員審核。
- 不採一次性邀請碼註冊。
- 管理員權限由既有管理員授予，不允許使用者自行提升權限。
- 出勤由管理員人工登記，V1 不做 QR Code 簽到。
- 班次報名採先搶先贏，必須防止超額及重複報名。
- Firestore 是唯一正式資料來源。
- Google Sheets 不是主資料庫；GAS 可作為後續報表同步工具。
- 活動照片使用專案管理者個人 Google One / My Drive，透過 Google OAuth 由後端操作；不使用 Service Account 作為個人 My Drive 檔案擁有者。
- V1 不開發 LINE Bot、Flex Message 或 LIFF；原有 Messaging API Channel 保留作為未來可能的推播整合。

## 2. 技術架構決策

- 前端：React + Vite + TypeScript。
- Hosting / API：Cloudflare Workers + Static Assets，同一 Worker 提供 SPA 與 `/api/*`。
- LINE Login：LINE Login v2.1 / OpenID Connect。
- Database：Firebase Cloud Firestore。
- Photo storage：Google Drive API v3 / 個人 My Drive。
- Source control：GitHub `Quinnhung/Volunteer`。
- GAS / Google Sheets：後續可選報表同步。

採單一 Worker 的原因：前後端同源，簡化 OAuth Callback、HttpOnly Cookie、CSRF 及 CORS；目前規模不需要拆成 Pages 與獨立 API Worker。

## 3. 重要 GitHub / Cloudflare 狀態

- Repository：`https://github.com/Quinnhung/Volunteer`
- Default branch：`main`
- 開發分支：`phase-0/scaffold`
- Phase 0 程式基準 Commit（加入 `keep_vars` 後）：`8d8103055a45fdb837686729e5ef197f7f1bce61`；本次交接文件更新後另有文件 commits，最新 HEAD 請以 GitHub branch 為準。
- Draft PR #1：`https://github.com/Quinnhung/Volunteer/pull/1`
- PR 標題：Phase 0：建立純網頁骨架與 LINE Login 驗證 POC
- PR #1 仍為 Open / Draft，尚未合併。應先完成後續程式碼檢查與測試，再決定是否合併。
- Cloudflare Worker：`volunteer-flow-sync`
- 測試網址：`https://volunteer-flow-sync.q-7e3.workers.dev`
- Cloudflare Git build branch 設為 `phase-0/scaffold`（PR #1 合併時改為 `main`）；Build command `npm run build`，Deploy command `npx wrangler deploy`，Root directory `/`。
- `wrangler.jsonc` 已加入 `keep_vars: true`，保留 Dashboard 明文 Variables。

注意：上述是 2026-12-03 交接時的已知狀態。繼續工作前應重新檢查 GitHub PR、分支 HEAD 與 Cloudflare 最新 Deployment，不可假設狀態未變。

## 4. Phase 0 已完成工作

### 程式骨架
- React + Vite + TypeScript。
- Cloudflare Vite Plugin。
- Worker health API。
- LINE Login config API。
- LINE OAuth start / callback。
- Phase 0 Runbook、PRD、Architecture、Data Model、Security、Roadmap、Decisions 等文件。

### LINE Login 技術流程
- Authorization Code Flow。
- PKCE S256。
- 每次登入產生 state、nonce、code_verifier。
- HMAC 簽章的 state Cookie。
- Secure、HttpOnly、SameSite=Lax、Path=/、五分鐘有效期限。
- Worker 後端使用 Channel Secret 交換 authorization code。
- 後端呼叫 LINE Verify ID Token API。
- 檢查 issuer、audience、nonce、subject、expiration。
- 不回傳或記錄 Access Token / ID Token。
- POC 成功後只顯示身分驗證成功頁，刻意不建立正式網站 Session。

### 真實環境驗證
2026-12-02 Cloudflare Build log 顯示依賴安裝、typecheck、Vite build 及 Worker deploy 成功。
2026-12-03 使用者實際以 LINE 帳號完成登入，看到：
「LINE 身分驗證成功。已成功驗證 LINE 帳號。這是 Phase 0 技術驗證；目前尚未建立網站登入 Session，也不代表已取得志工或管理員權限。」

因此 LINE Login POC 已完成端到端驗證。

## 5. LINE 設定問題與解決方式

### 問題
一開始在 Cloudflare 設定的變數名稱為：
- `LINE_CHANNEL_ID`
- `LINE_CHANNEL_SECRET`

但 Worker 程式實際讀取：
- `LINE_LOGIN_CHANNEL_ID`
- `LINE_LOGIN_CHANNEL_SECRET`
- `LINE_LOGIN_CALLBACK_URL`
- `LINE_OAUTH_STATE_SECRET`

改名後仍曾出現前三項變數讀不到的情況。

### 診斷
新增 `GET /api/auth/line/diagnostics`，只回傳設定是否存在與 State Secret 長度檢查結果，不回傳任何 Secret 值。

### 修正
在 `wrangler.jsonc` 加入：
```json
"keep_vars": true
```

重新部署後診斷結果：
```json
{
  "channelIdPresent": true,
  "channelSecretPresent": true,
  "callbackUrlPresent": true,
  "stateSecretPresent": true,
  "stateSecretLengthValid": true,
  "configured": true
}
```

這個診斷結果已由使用者實際回報。正式上線前需檢查是否移除或限制 diagnostics endpoint。

## 6. 目前尚未完成

- 正式網站 Session、Cookie、登出及撤銷。
- Firestore Project、資料庫區域、Worker 認證及讀寫。
- users / volunteerApplications / volunteers / admins 實際資料操作。
- super_admin 初始化程序。
- 志工申請、管理員審核及角色權限。
- 任務、班次、交易式報名、取消及個人班表。
- 人工出勤、公告、Audit Log。
- Google Drive OAuth、原始照片分段上傳及續傳。
- 手機瀏覽器端到端測試。
- 正式自訂網域及 LINE Login 發布檢查。

## 7. 建議接續順序

1. 確認是否已有可用 Firebase / Google Cloud Project。
2. 若無，建立 Project；在建立 Firestore 前先決定資料庫區域。
3. 設計 Cloudflare Worker 安全存取 Firestore 的 POC。比較 REST API + OAuth 服務帳號 JWT 與 Worker Runtime 可用方案，不要先假定 Firebase Admin SDK 相容。
4. 以測試 Collection 驗證 Worker 讀寫及 IAM 最小權限。
5. 完成 Firestore Security Rules / 後端存取邊界。
6. 再實作正式網站 Session 與使用者資料查詢。
7. 再做志工申請及管理員審核。

## 8. 安全提醒

- 不要要求使用者把 Channel Secret、OAuth Token、Service Account JSON 或私鑰貼在對話中。
- 不要將任何憑證寫入 GitHub、前端程式碼或一般 Log。
- 只記錄 Secret 名稱及設定狀態，不記錄值。
- LINE Login 成功不等於網站登入，也不代表角色授權。
- Firestore 角色判斷必須在 Worker 後端執行，不能信任前端傳入的 role。
- 每次更改部署設定後，重新確認實際 Worker 診斷與最新 Deployment。


## 9. 2026-12-03 Claude 技術審查 R01

- 審查對象：PR #1（HEAD `b98e9e8`）；結論：程式碼通過，可合併。
- Claude 驗證：`npm install`／typecheck／build、`wrangler deploy --dry-run` 通過；線上 `/api/health`、diagnostics、LINE 登入導向（PKCE S256、`__Host-` Cookie）正常；與 main 試合併無衝突。
- lockfile：原本沒有 lockfile；直接產生的 lockfile 會因 vite optional peer `@types/node` 與 wrangler→cloudflare SDK 的 `@types/node@18` 衝突導致 `npm ci` 失敗；以明列 `@types/node ^22.20.7` 解決，並以 npm 10.9.2 驗證 `npm ci` 與 build 通過。
- 分支策略：見 D-012；PR #1 合併時 Cloudflare production branch 由 `phase-0/scaffold` 改為 `main`，後續功能分支從 `main` 建立。


## 10. 2026-12-03 PR #1 合併與 Firestore 準備

- PR #1 已以 merge commit `7d2d79ba3f109e3540a66d56a5c5912d49a585fa` 合併至 `main`。
- Cloudflare Workers Builds production branch 已由 `phase-0/scaffold` 改為 `main`。
- 專案擁有者於 2026-12-03 以手機瀏覽器實測 LINE Login，通過。
- Firebase / Google Cloud Project：`volunteer-flow-sync`，位於 `tamee.org` 組織下。
- Firestore：Standard edition、Native mode、`(default)` 資料庫、位置 `asia-east1`；Security Rules 全部拒絕 Client 存取。
- 已建立 Worker 服務帳號，僅授予 `roles/datastore.user`；尚未建立金鑰。
- R02 開始實作 Worker 服務帳號 JWT、Firestore REST API 讀寫與交易併發 POC；金鑰只會透過 Cloudflare Secret 設定，不進入 GitHub 或對話。

## 11. 2026-12-03 Firestore POC 實測與 R03 修正

### 實際 Cloudflare / Firestore 測試

- 專案擁有者已建立服務帳號金鑰，並將 `GCP_SERVICE_ACCOUNT_JSON`、`DEV_API_TOKEN` 設為 Cloudflare Secret，`DEV_ENDPOINTS_ENABLED` 設為 Text。
- Firestore health：`ok=true`，`wroteAt` 與 `readBackAt` 相同（2026-12-03T02:23:41.727Z），證明 JWT 換取 access token 及 Firestore 讀寫成功。
- Race transaction（capacity=2、attempts=5）：`pass=true`；v1、v3 registered（tries 1），v2、v4 full（tries 2），第二筆 v1 duplicate（tries 2）；v2、v4 與重複 v1 各遇到一次真實 Firestore transaction conflict，重試後結果正確。最終 registeredCount=2、registrationDocs=2，四項 checks 全部 true。
- Race 資料清除：首次刪除回傳 `deleted=3`；重複執行回傳 `deleted=1`，發現 shift 不存在仍被計入的計數問題，於 R03 修正。Firebase Console 確認 `_poc_shifts` 無殘留，只剩 `_poc_ping/ping`。
- 測試後已將 `DEV_ENDPOINTS_ENABLED` 設為 `false`，health 端點回傳一般 404（`NOT_FOUND`），確認測試端點關閉。

### Claude 本機模擬驗證

- 以測試金鑰驗證 JWT 簽章與 claims。
- 以模擬 Firestore 執行 60 輪 race，包含 30% 與 60% 隨機交易衝突；不超收、不重複、計數與文件數一致性全部成立。
- 單次 race 最多 36 個子請求。

### R03 程式修正

- T1：`signup()` catch 僅在 transaction 存在且錯誤不是 transaction conflict 時 rollback；ABORTED / 409 衝突不再額外消耗 rollback 子請求。重試次數、等待時間與結果格式不變。
- T2：刪除 race 前查詢 shift 文件；僅在 shift 存在時加入 delete，writes 為空時不呼叫 commit，回傳實際刪除文件數。
- T3：JWT claims 的 scope 改用既有常數 `TOKEN_SCOPE`，行為不變。

## 12. 2026-12-03 R04 正式 Session 實作

### 設計與安全措施

- LINE Login 原有 Authorization Code、state、PKCE、nonce 及 ID Token 驗證流程保留；驗證成功後才建立網站 Session。
- Session ID 使用 32 bytes 密碼學亂數，只存放於 `__Host-vfs_session` HttpOnly / Secure / SameSite=Lax Cookie；Firestore 文件 ID 使用 `HMAC-SHA256(SESSION_HASH_SECRET, "session:"+sessionId)`，不保存原始 ID。
- Session 絕對期限 30 天、閒置期限 14 天；`lastSeenAt` 每小時最多更新一次；登出以 `revokedAt` 撤銷。
- CSRF token 由 `SESSION_HASH_SECRET` 以 `csrf:` 標籤衍生；登出及初始化端點檢查 Origin，登出另驗證 CSRF token。
- 每次 `/api/me` 由 Worker 重新查詢 users、admins、volunteers、volunteerApplications 判斷身分及角色；角色不寫入 Session，也不信任前端傳入值。
- 第一位 super_admin 透過受 DEV endpoint 開關、Bearer Token、Origin 及有效 Session 保護的一次性端點初始化；以 `system/bootstrap` 不存在前置條件保證一次性，並同時寫入 admins 與 auditLogs。

### R04 程式與文件

- 新增 `worker/gcp.ts` 共用 Firestore context。
- 新增非交易式 `batchGet()`；未修改 Firestore 既有函式。
- 新增 `worker/session.ts`、`worker/auth-api.ts`。
- 更新 `worker/dev-poc.ts`，新增 bootstrap-super-admin 路由。
- 更新 `worker/index.ts`，LINE callback 建立 Session 並註冊 /api/me、logout 路由。
- 更新 `src/App.tsx` 與 `src/styles.css`，首頁顯示登入者與角色、提供登出。
- 更新 DECISIONS、SECURITY、DATA_MODEL、PHASE0_RUNBOOK、ROADMAP、HANDOFF_PROMPT 及 `.env.example`。
- 本次尚未執行 typecheck、build 或 Cloudflare Production 實測；需由 Claude 審查及專案擁有者完成實際環境驗證。

## 13. 2026-12-03 Session 實測與 R05

### 專案擁有者 Cloudflare Production 實測

- LINE 登入後回到首頁，顯示登入者名稱與「尚未申請成為志工」：通過。
- 重新整理首頁後維持登入：通過。
- 登出與重新登入：通過（原始回報漏填結果，經專案擁有者確認後於 R05-1 補記）。
- `POST /api/dev/bootstrap-super-admin` 實測回 404，測試端點開關／Token 設定未生效。
- 因初始化端點無法使用，專案擁有者改在 Firebase 主控台手動建立 admins 文件及根層 system/bootstrap；完成後首頁顯示「超級管理員」：通過。
- 測試後 `DEV_ENDPOINTS_ENABLED` 已改回 `false`，`DEV_API_TOKEN` 已更換。

### Claude Session 模擬測試

Claude 以模擬 LINE／Firestore 執行 31 項 Session 測試，全部通過，涵蓋登入、Cookie 屬性、不保存原始 Session ID、`/api/me` 不外洩 sub、CSRF、Origin、登出、14 天閒置期限、30 天絕對期限，以及 Firestore 故障時不發 Cookie。

### R05 程式與文件變更

- T1：從 `worker/dev-poc.ts` 移除 `handleBootstrapSuperAdmin()`、`randomAuditId()` 及 `/api/dev/bootstrap-super-admin` 路由；health、race、DELETE race 與 `isAuthorized()` 保持不變。
- T2：`worker/session.ts` 的 `readSession()` 更新 `lastSeenAt` 與 `revokeSession()` 寫入均加入 `currentDocument: { exists: true }`，避免文件遭刪除後意外建立殘缺文件。
- T3：更新 D-016／D-017、Runbook、Roadmap、Security、Development Log、Handoff Prompt 及 README，記錄實測結果、手動初始化程序及 Phase 0 驗收完成狀態。
- 第一位 super_admin 已由 Firebase 主控台建立；新增或撤銷管理員改由 Phase 1 網站功能處理，並寫入 Audit Log。

### Claude 複查（R05）

- worker/ 變更正確；以 npm 10.9.2 執行 npm ci、typecheck、build、wrangler deploy --dry-run 皆通過。
- 模擬測試全部通過：Firestore／JWT／交易 23 項、Session 37 項（含初始化端點回 404、Session 文件讀取後被刪除時不建立殘缺文件）。
- R05-1：補記登出實測，並修正 Runbook、Handoff Prompt、Data Model 中的過時文字。

## 14. 2026-12-03 R06 Google Drive OAuth 連線

- 決策摘要：照片儲存改為專案擁有者的 tamee.org Google Workspace 帳號 My Drive；OAuth 同意畫面 Internal，scope 為 openid、email、drive.file，且僅接受 DRIVE_OWNER_EMAIL 指定帳號。
- T1：worker/env.ts 新增五個 Google Drive OAuth 環境變數。
- T2：新增 worker/drive.ts，實作 super_admin 授權檢查、HMAC state Cookie、PKCE S256、Refresh Token AES-256-GCM 加密、OAuth Callback、Drive 資料夾建立／沿用、Firestore 整合設定與 auditLogs 寫入、狀態查詢、Access Token refresh 快取及測試檔上傳。
- T3：worker/index.ts 僅新增 drive handler import 與路由分派。
- T4：src/App.tsx 與必要樣式加入 super_admin Drive 連線狀態、連線／重新連線、測試檔上傳及 OAuth 回跳訊息。
- T5：更新 .env.example、DECISIONS、DATA_MODEL、SECURITY、PHASE0_RUNBOOK、ROADMAP、HANDOFF_PROMPT。
- 尚未執行 typecheck、build 與 Google Drive 實測；Cloudflare／Google Cloud 設定由專案擁有者另行完成。


## 15. 2026-12-03 R07 照片與影片分段上傳

- R06 正式環境實測：super_admin 以專案擁有者 Workspace 帳號連線 Drive、上傳測試檔至「Volunteer Flow Sync 照片」資料夾、重新連線仍沿用同一資料夾，均通過。
- 使用者決策：照片 JPEG／PNG／HEIC／HEIF 上限 30 MiB；影片 MP4／MOV 不設 App 大小上限；使用者選擇上傳日期並歸入 YYYY-MM-DD 子資料夾；保留原始檔不壓縮；POC 只開放 super_admin。
- 階段 1 T1：修正 Drive Access Token refresh Promise 清理、資料夾 GET 失敗處理；匯出 Drive 模組指定函式／常數／型別並支援自訂 AAD。
- 階段 2 T2／T3：新增 worker/photos.ts，實作日期資料夾映射、Resumable Upload session、8 MiB 分段、檔頭驗證、進度查詢／續傳／取消及 photoUploads 中繼資料寫入；worker/index.ts 加入 photo handler 路由。
- 階段 3 T4：加入 super_admin 手機照片／影片上傳介面、日期選擇、前端格式與大小檢查、進度、續傳、暫停及取消。
- 階段 4 T5：更新 DECISIONS、DATA_MODEL、SECURITY、PHASE0_RUNBOOK、ROADMAP、HANDOFF_PROMPT。
- 尚未執行 typecheck、build 與實際照片／影片上傳實測；需由 Claude 審查與專案擁有者完成實測。


## 16. 2026-12-03 Phase 0 完成與 R08 志工申請

### Phase 0 照片／影片上傳實測

- 專案擁有者以手機完成照片與短影片上傳；檔案出現在 Google Drive「Volunteer Flow Sync 照片/2026-12-03」日期資料夾，且保留原檔畫質。
- 上傳中開啟飛航模式後恢復網路，可接續上傳。
- 關閉分頁後重新選擇同一檔案，可接續上傳。
- JPEG、MP4／MOV、Drive 日期資料夾及兩種中斷續傳情境已依專案擁有者回報記錄；HEIC、PNG 未個別實測，其餘指定項目依 Claude 模擬測試結果記錄於 Runbook。

### 志工申請流程決策

- 志工名冊（約 21 位）保存在專案擁有者自己的 Excel，不匯入網站。
- 網站只記錄真實姓名與 LINE 帳號的對應；申請時只填真實姓名，LINE 顯示名稱自動帶入，不收手機或其他個資。
- 申請必須勾選個人資料蒐集告知同意，版本為 `2026-12-03-v1`。
- super_admin 與 admin 均可審核；管理員對照自己的 Excel 名冊後人工核准或拒絕。
- 被拒者可隨時重新申請，保留被拒次數與最近拒絕時間；審核結果只在網站顯示，不發 LINE 通知。

### R08 程式與文件變更

- T1：新增 `worker/applications.ts`，實作申請查詢、送出／重新申請、管理員列表、核准／拒絕 API、Session／Origin／CSRF／角色驗證、Firestore updateTime 前置條件及 auditLogs。
- T2：`worker/index.ts` 新增申請 API handler import 與路由分派。
- T3：`src/App.tsx` 與 `src/styles.css` 新增志工申請及管理員審核介面；保留既有 identityLabel 與 Drive 功能。
- T4：更新 Phase 0 實測紀錄、D-019／D-020、資料模型、PRD、安全規範、Roadmap、交接文件及 README；建立 Draft PR。
- typecheck、build 與 R08 實際申請／審核測試尚未執行，待 Claude 審查及專案擁有者實測。


## 17. 2026-12-03 R08 實測與 R09 管理員設定、安全標頭

### R08 實測結果

- 2026-12-03 以第二個 LINE 帳號實測志工申請流程：申請、未勾同意無法送出、等待審核、重複送出被擋、管理員看到申請、拒絕、重新申請、曾被拒 1 次、核准後顯示「志工」、已核准篩選，全部通過。
- 測試帳號初始無法登入，原因是 LINE Login Channel 尚為 `Developing`，只有 Channel 管理者與測試者可登入；改為 `Published` 後解決。

### R09 分工與內容

- 自 R09 起，程式由 Claude 撰寫並完成建置與測試；專案擁有者將檔案上傳至 `claude/`，小G以 blob SHA 原封不動搬入功能分支，禁止改寫程式檔。
- R09：新增 super_admin 指定／停用一般管理員功能，以及 `public/_headers` 靜態頁面安全標頭；登入速率限制暫不實作，理由見 D-023。
- Claude 驗證：npm 10.9.2 typecheck／build 與 `wrangler deploy --dry-run` 通過；模擬測試 6 組 239 項全部通過（管理員設定 32、志工申請 43、照片上傳 55、Drive 49、Session 37、Firestore 23）；本機 Chrome 確認安全標頭生效，頁面與字型正常、沒有 CSP 違規。
- R09 管理員設定與安全標頭尚待專案擁有者實際驗收，項目記錄於 Runbook 第 16 節。


## 18. 2026-12-04 R09 實測與 R10 排班

### R09 實測結果

- 專案擁有者實測 Runbook 第 16 節：看到管理員設定與帳號清單、把第二帳號設為管理員、停用管理員、套用安全標頭後頁面與字型正常，皆通過。
- 第二帳號首頁顯示管理員、一般管理員看不到管理員設定、停用後立即失去權限因暫時無法操作第二帳號而未實測；Claude 模擬測試涵蓋。
- Claude 以 curl 確認正式站首頁與深層路徑都有 6 個安全標頭。

### 專案擁有者確認的排班規則（2026-12-04）

- 同一志工可以報名時間重疊的班次，系統不檢查。
- 志工可自行取消正式報名，期限為班次開始前 24 小時；之後只能由管理員取消。候補可自行取消到班次開始。
- 名額滿時可加入候補；有空位時不自動遞補，由管理員手動遞補。
- 每個班次可各自設定開放報名時間與報名截止時間，都可留空。

### R10 功能與 Claude 驗證

- R10 實作任務管理、班次與名額管理、志工報名／候補／取消、我的班表、管理員名單、遞補、代排及取消班次。
- Claude 驗證：npm 10.9.2 typecheck／build 與 `wrangler deploy --dry-run` 通過；模擬測試 7 組 305 項全部通過（新增排班 66 項，含 5 人同時搶 2 個名額、9 人同時報名並隨機注入 30% 交易衝突、候補、24 小時取消期限、代排、遞補、名額下修檢查；其餘 6 組 239 項不變）。
- 本機 Chrome 載入新畫面，志工與管理員操作送出的 API 內容正確，沒有主控台錯誤。
- R10 功能待專案擁有者依 Runbook 第 17 節實測。

## 19. 2026-12-04 R10 實測與 R11 排班介面改版

### R10 實測結果

- 專案擁有者依 Runbook 第 17 節實測：建立草稿任務、新增班次並發布、登記與取消、24 小時內不能自行取消、代排與名額已滿提示、名額下修檢查、未來開放時間、取消班次，皆通過。
- 候補加入與遞補兩項需要第二個帳號操作，未實測，由 Claude 模擬測試涵蓋。

### 專案擁有者確認的 R11 修改（2026-12-04）

- 登入後改為依身分顯示的上方分頁；錯誤訊息置於操作按鈕下方；開始時間只允許整點或半點。
- 畫面用語由「報名」改為「登記」，「先報先贏」改為「先登記優先」。
- 開始登記可選「立即開始」或「自訂時間」；任務可整體複製（含未取消班次）至新日期並成為草稿，班次依原間隔搬移。
- 結束時間改為整數小時時間長度或區間；開始登記與截止登記只允許整點，截止可選不設截止；任務與班次仍為兩層。

### R11 功能與 Claude 驗證

- 後端：開始時間整點／半點、時間長度與區間、登記時間整點、複製任務 API、舊班次相容。
- 前端：分頁版面、錯誤訊息在按鈕下方、登記用語、班次表單、編輯任務與班次、複製任務；申請審核、照片上傳、管理員設定程式只搬到獨立檔案與調整版面，功能不變。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 7 組 338 項全部通過（排班 99 項，新增整點／半點、時間長度與區間、舊班次相容、複製任務等檢查；其餘 6 組 239 項不變）。
- 本機 Chrome 在電腦與手機寬度檢查所有分頁，送出的資料正確、錯誤訊息出現在按鈕下方、沒有主控台錯誤。
- R11 功能待專案擁有者依 Runbook 第 18 節實測。

## 20. 2026-12-04 R11 實測與 R12 任務列表、管理員職稱

### R11 實測結果

- 專案擁有者實測 Runbook 第 18 節，全部 11 項通過。
- R11 的 DATA_MODEL.md 欄位位置錯誤（durationHours、durationMaxHours 誤列於 3.5 tasks），已於本次修正移至 3.6 shifts。

### 專案擁有者確認的 R12 修改

- 任務管理在列表即可做常用操作：卡片顯示地點、最近班次、之後班次數、合計已登記／名額與候補；直接發布／改回草稿、新增班次、複製、關閉；可展開班次看名單、遞補、取消登記、代排及停止登記／重新開放；細部編輯才進任務頁，已關閉任務預設隱藏。
- super_admin 可在指定管理員時選填職稱，後續可修改或清除；職稱只影響顯示、權限相同，管理員本人不能改。

### R12 功能與 Claude 驗證

- 後端：任務列表摘要欄位、管理員職稱設定 API、/api/me 回傳 adminTitle。
- 前端：任務卡摘要與快速操作、展開班次、細部管理、顯示已關閉、管理員設定職稱表單、身分欄顯示職稱。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 7 組 358 項全部通過（管理員設定 32→50 項，排班 99→101 項，其餘 5 組 207 項不變）。
- 本機 Chrome 電腦與手機寬度檢查任務列表、展開班次、名單操作、複製、細部管理、管理員設定與職稱顯示；送出的資料正確，沒有主控台錯誤。
- R12 功能待專案擁有者依 Runbook 第 19 節實測。

## 21. 2026-12-04 R13 試營運基本功能

### 專案擁有者確認的 R13 修改

- R12 試用後反映「細部管理」多餘，所有操作改在展開班次後完成。
- 盡快能試營運：補出勤確認、公告、志工名冊、刪除測試資料。
- 報表＝班次登記名單、志工名冊、服務時數，直接同步到 Google 試算表，報表在試算表內自行製作。
- 服務時數只計「出席」，預設為班次時間長度（區間取下限），可逐人修改。

### R13 功能與 Claude 驗證

- 後端：出勤標記與個人服務紀錄 API、刪除任務與班次、志工名冊與公告 API、Google 試算表同步、共用的 access.ts、Firestore 小數（doubleValue）支援。
- 前端：任務卡與班次名單整合（含出勤）、我的班表的服務紀錄、志工名冊、公告、報表分頁。
- 需由專案擁有者在 GCP 啟用 Google Sheets API（drive.file 權限已足夠，不需重新授權）。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 8 組 427 項全部通過；本機 Chrome 電腦與手機寬度檢查，沒有主控台錯誤。

## 22. 2026-12-04 R14 志工與管理員上傳照片

### 專案擁有者確認的 R14 修改

- 一般志工與管理員都要能自己上傳照片，並標記上傳者；以超級管理員的雲端硬碟代為上傳，檔名加識別碼。
- 識別碼用志工編號（管理員在名冊填），沒填則用自動碼；資料夾只依日期；志工只看自己的清單；影片不限大小。

### R14 功能與 Claude 驗證

- 後端：上傳權限改為已核准志工與管理員、檔名加識別碼、Drive 檔案說明、上傳者紀錄、GET /api/photos/mine、GET /api/admin/photos、志工編號 API、試算表新增「照片上傳」分頁與識別碼欄。
- 前端：新的「上傳照片」分頁（上傳程式原封從雲端硬碟分頁搬出）、我的上傳清單、管理員全部紀錄、志工名冊的編號欄；雲端硬碟分頁只留連線管理。
- R13 與 R14 放在同一個 PR（#13，分支 phase-3/pilot-basics），一次審查、一次合併。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 8 組 449 項全部通過；本機 Chrome 手機與電腦寬度檢查上傳分頁、管理員紀錄、志工編號編輯。
- PR #13 於 2026-12-04 合併（merge commit fd9c477）。合併時文件多以檔尾補充段落加入，R15 已改寫到各文件原本的章節。

## 23. 2026-12-04 R12～R14 實測與 R15 首頁、版面、上傳清單

### R12～R14 實測結果

- 專案擁有者 2026-12-04 回報 R13、R14 合併後測試未遇到問題；已啟用 Google Sheets API。Runbook 第 19～21 節依此記錄（「細部管理」與「Sheets API 未啟用」兩項不需測試）。

### 專案擁有者要求的 R15 修改

- 手機首頁上方太多內容，要精簡，志工一進來就知道網站做什麼，並直接看到登入按鈕。
- 電腦版一起重新規劃，減少非功能區占用的空間。
- 上傳清單加篩選（日期或其他）與搜尋，避免一長串，也方便找特定照片。

### R15 功能與 Claude 驗證

- 首頁：一張精簡卡片（名稱、一句說明、LINE 登入、第一次使用說明、3 個功能重點）；連線狀態只在連不上時提示（D-040）。
- 登入後：精簡標題列；電腦版左側分組選單、手機版可左右滑動的分頁列（D-040）。
- 上傳清單：搜尋、日期（單日或整月）、類型、上傳者（管理員）篩選，每次 30 筆加「顯示更多」；篩選在伺服器端處理，Firestore 查詢只讀列表需要的欄位（runQuery 新增 select），仍不需複合索引（D-041）。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 8 組 470 項全部通過（照片 70→91 項，新增搜尋、日期、月份、類型、上傳者、分頁上限、不合格參數、不回傳 LINE 識別碼、查詢只用單欄位等檢查；其餘 7 組 379 項不變）。
- 本機 Chrome 在 390×844、375×667、1366×768 檢查首頁與登入後版面：手機登入按鈕底部約在畫面 271px 處，內容從 105px 開始（原本約 300px）；電腦版內容從 81px 開始，左側選單捲動時固定；篩選與搜尋送出的參數正確，搜尋停止輸入後才送出一次；沒有主控台錯誤。
- R15 功能待專案擁有者依 Runbook 第 22 節實測。

## 24. 2026-12-04 R16 功能分組、志工名冊合併、系統設定

### PR #14（R15）複查

- 程式與文件 15 個檔案與 Claude 交付版本完全相同，claude/ 未變動，分支以 main 08c913c 為基準；Claude 複查通過，待合併與實測（Runbook 第 22 節）。

### 專案擁有者要求的 R16 修改

- 功能區做簡易分隔，依志工操作、管理員、超級管理員的順序。
- 合併部分分頁：志工名冊與申請審核合併，直接在名冊中編輯，採志工編號的方式點一下修改；不能修改的欄位以另一個顏色粗體標示。
- 超級管理員獨有的功能集中在一個分頁。

### R16 功能與 Claude 驗證

- 前端：選單分組改為「志工操作／管理員／超級管理員」並加分隔線；志工名冊整合待審核與未通過的申請（核准、拒絕、篩選、搜尋、待審核筆數標示），姓名與志工編號點一下修改，系統資料以深藍粗體標示，手機改為卡片；「管理員設定」與「雲端硬碟」合併為「系統設定」；舊網址 #review、#accounts、#drive 導向新分頁；刪除 src/ApplicationReview.tsx（D-042、D-043）。
- 後端與資料結構未變更，沿用既有 API 與權限。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 8 組 470 項全部通過（後端未改，數量不變）；本機 Chrome 以模擬資料在 1366×768 與 390×844 檢查選單分組、待審核筆數、核准與拒絕送出的資料、Enter 儲存與 Esc 取消、重複編號錯誤、手機卡片按鈕都在畫面內、系統設定兩個區塊與舊網址導向；除刻意測試的重複編號 409 外沒有主控台錯誤。
- R15＋R16 待專案擁有者依 Runbook 第 22、23 節實測。

## 25. 2026-12-04 R17 公告改版與問題回報

### PR #15（R16）複查與合併

- PR #15 與 Claude 交付版本完全相同、claude/ 未變動，複查通過後合併（merge a0a940f）。R15、R16 待依 Runbook 第 22、23 節實測。

### 專案擁有者要求與選擇

- 公告屬於管理員功能；志工登入後在上方看到公告標題，以及置頂公告的標題與內容；新增「對外公開」類別，顯示在未登入首頁；內容加簡易 HTML 編輯器；並請 Claude 依常見做法重新規劃公告的呈現與管理。
- 頁尾加「問題回報」，未登入與登入都有，原希望寄到超級管理員的信箱。
- Claude 說明寄信做法後，專案擁有者選擇：問題回報先只存在網站；公告只分對象（對外公開／志工限定），不加類型標籤；不做定時發布與到期下架；公告區在每個分頁上方都顯示。

### R17 功能與 Claude 驗證

- 後端：新增 worker/html.ts（白名單 HTML 清理）；公告加 audience、format，存檔與讀取時清理 HTML，舊純文字內容讀取時轉換，新增不需登入的 GET /api/public/announcements；新增 worker/issues.ts（POST /api/issue-reports 與超級管理員的 /api/admin/issue-reports，含 Origin 檢查、誘捕欄位、次數限制）；worker/index.ts 加路由（D-044、D-045）。
- 前端：「公告管理」移到管理員組並改用簡易 HTML 編輯器（src/RichTextEditor.tsx）與篩選；登入後每個分頁上方的公告區、首頁「最新消息」（src/AnnouncementViews.tsx）；頁尾「問題回報」表單與「系統設定」的問題回報清單（src/IssueReport.tsx），選單顯示未處理筆數。
- Claude 驗證：npm 10.9.2 typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 9 組 527 項全部通過（新增 r17 57 項：HTML 清理的攻擊樣本與 2000 次隨機組合、公告對象與 HTML、首頁公開清單、舊內容轉換、問題回報驗證、誘捕欄位、次數限制、權限與狀態；r13 的公告字數上限檢查改為 5000 字）；用舊程式跑新檢查會失敗。本機 Chrome 在 390×844 與 1366×900 檢查首頁最新消息、問題回報表單、公告區收合與記憶、編輯器（粗體、清單、連結、貼上純文字）、發布後公告區更新、系統設定的回報清單與筆數；沒有主控台錯誤（包含 CSP）。
- R17 待專案擁有者依 Runbook 第 24 節實測。

## 26. 2026-12-04 R18 註銷志工資格、批次班次、LINE 宣傳文、區塊顏色、刪除問題回報

### PR #16（R17）合併與 R15～R17 實測

- PR #16 合併並確認部署完成。
- 專案擁有者回報 Runbook 第 22～24 節（R15 首頁與版面、R16 功能分組與志工名冊、R17 公告與問題回報）測試通過。

### 專案擁有者要求的 R18 修改

1. 不同區塊加一點顏色區分，尤其手機一長條往下拉時。
2. 管理員不應看到超級管理員的「停權」按鈕。
3. 被停權、沒有志工身分的人不要出現在志工名冊；「停權」改為「註銷志工資格」；超級管理員也要能取消自己的志工資格。
4. （Runbook 第 22～24 節通過，見上。）
5. 任務下的班次要能複製；同任務常有只差日期的班次，希望更直覺，詢問批次建立是否可行。
6. 每個任務可產生 LINE 宣傳訊息範本，附登記連結（/#open），格式參考提供的 12 月、11 月範例。
7. 問題回報加「刪除」，確認一次後從資料庫刪除。

### R18 功能與 Claude 驗證

- 後端：worker/roster.ts 新增 revoke（刪除 volunteers 文件、申請改為 revoked、不能註銷其他超級管理員、可註銷自己），名冊回傳 isSuperAdmin；worker/applications.ts 允許 revoked 的人重新申請；worker/scheduling.ts 新增 POST /api/admin/tasks/{id}/shifts/batch（最多 60 個、全部成功或全部不建立）；worker/issues.ts 新增 POST /api/admin/issue-reports/{id}/delete（D-046、D-047、D-050）。
- 前端：志工名冊改為「註銷志工資格」／「取消我的志工資格」，超級管理員列不顯示按鈕；新增 src/BatchShiftForm.tsx（批次與複製班次）、src/promoText.ts 與 src/LinePromo.tsx（LINE 宣傳文）；ShiftForm 的時間長度欄位抽成 DurationFields 共用；App 加三組顏色的內容外框與選單顏色、登入後回到 #open；問題回報加刪除與確認（D-048、D-049）。
- Claude 驗證：typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 10 組 563 項全部通過（新增 r18 36 項：批次建立的欄位、上限、重複時間、半點檢查、共用開始登記時間、全部或全不建立、權限與 CSRF；註銷的權限、超級管理員保護、自己註銷、重新申請、無申請紀錄；刪除回報的權限、CSRF、404、405；LINE 文字的日期合併（含 11 月範例的兩段）、時段、名額、尚餘、說明與連結；批次日期清單）；其他 9 組不變仍全部通過。本機 Chrome 以模擬資料在 1366×900 與 390×844 檢查區塊顏色、批次表單（預覽、排除日期、超過上限停用、送出內容）、複製班次帶入的值、LINE 宣傳文（單一與多個任務、複製到剪貼簿）、名冊按鈕與確認、問題回報刪除與取消、未登入點 #open 登入後回到可登記班次；沒有主控台錯誤。
- R18 待專案擁有者依 Runbook 第 25 節實測。

## 27. 2026-12-05 R19 可登記班次清單檢視、任務已結束與關閉封存

### PR #17（R18）

- PR #17 與 Claude 交付版本相同、claude/ 未動，複查通過後合併（merge a86ace3）。R18 待依 Runbook 第 25 節實測。

### 構想討論結論（專案擁有者在另一個對話與 Claude 討論後貼回）

- 主題：志工「可登記班次」的清單檢視、任務類型（固定班次／彈性時段）、任務管理列表整理。
- 決定分兩輪：第一輪（本次 R19，不改名額規則）做清單檢視與日期篩選、任務已結束與待確認出勤、「關閉任務」改名「關閉封存」、一鍵封存、任務篩選、區間時數的出席預設取上限；第二輪做彈性時段任務（D-052，規劃中）。
- 不做日曆；/api/shifts 一次 300 個班次的上限不改。

### R19 功能與 Claude 驗證

- 後端：worker/firestore.ts 的 runQuery 支援 IN 條件；worker/scheduling.ts 任務列表回傳任務期間、班次數、是否已結束、待確認出勤人數（未封存任務即時計算，封存時把期間存在任務上），新增 POST /api/admin/tasks/archive（一鍵封存），「關閉封存」時存期間，出席預設時數改取上限；worker/sheets.ts 任務狀態改為「已關閉封存」（D-051）。
- 前端：src/VolunteerShifts.tsx 可登記班次加卡片／清單切換與日期篩選；src/AdminTasks.tsx 加篩選、期間、已結束與待確認出勤標籤、關閉封存提醒、一鍵封存；styles。
- Claude 驗證：typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 11 組 582 項全部通過（新增 r19 19 項：任務期間與已取消班次、已結束判斷、待確認出勤只算已開始且未取消班次的有效登記、封存存期間與舊資料補存、重新發布後即時計算、一鍵封存的驗證／權限／CSRF／略過原因／audit、35 個任務分兩批 IN 查詢且子請求不超過 12、出席預設時數；scheduling 的兩項預設時數檢查改為取上限）；用舊程式跑 r19 有 14 項失敗。本機 Chrome 以模擬資料在 1366×900 與 390×844 檢查任務篩選與筆數、標籤、封存確認文字與送出內容、一鍵封存、清單檢視（日期標頭、額滿列、登記送出）、日期篩選、重新整理後記住清單；手機沒有橫向捲動，沒有主控台錯誤。
- R19 待專案擁有者依 Runbook 第 26 節實測。

## 28. 2026-12-05 R20 彈性時段任務、時數上限 8 小時、我的班表清單

### PR #18（R19）與實測

- PR #18 與 Claude 交付版本相同、claude/ 未動，複查通過後合併（merge 66b8e3e）。
- 專案擁有者回報 Runbook 第 25 節（R18）與第 26 節（R19）測試都通過，未遇到問題。

### 專案擁有者要求與選擇

- 出席的時數最多 8 小時、不要 0.5 小時；班次的時間長度也最多 8 小時（AskUserQuestion 確認）。
- 開始做第二輪「彈性時段任務」，構想討論留下的待確認事項全部照 Claude 建議（可選開始時間範圍與 30 分鐘一格、24 小時期限用自己選的開始時間、候補沿用並在遞補時檢查兩層、全部標出席每人用自己的預設、宣傳文的最少時數）。
- 「我的班表」也要加卡片／清單與日期篩選。

### R20 功能與 Claude 驗證

- 後端（worker/scheduling.ts）：時數上限 8 小時與整數；任務 kind／totalCapacity／minHours／maxHours；彈性時段的建立（單一與批次 slots）、編輯（檢查已選開始時間）、複製；登記、遞補、代排在交易中讀取該任務所有時段檢查合計名額與時段上限；POST /api/shifts/{id}/start 與 /api/admin/shifts/{id}/registrations/{sub}/start 修改開始時間；取消期限用自己的開始時間；預設時數依各人開始時間；任務列表、名單、志工清單回傳彈性時段資訊。worker/sheets.ts 報表最後加欄位（D-052、D-053）。
- 前端：ShiftForm／BatchShiftForm 的彈性時段模式；AdminTasks 任務類型、合計名額與時數、類型篩選；AdminShiftCard 名單上修改開始時間、每人預設時數、1～8 小時選單；VolunteerShifts 選開始時間、修改開始時間、我的班表卡片／清單與日期篩選；promoText 彈性時段宣傳文。
- Claude 驗證：typecheck／build 與 wrangler deploy --dry-run 通過；模擬測試 12 組 623 項全部通過（新增 r20 41 項：8 小時與整數上限、任務與時段驗證、批次時段、登記選開始時間、合計名額與時段上限與候補、遞補與代排兩層檢查、志工與管理員修改開始時間與 24 小時期限、取消期限、每人預設時數、時段與任務修改的檢查、複製、10 人在 20% 交易衝突下同時搶 4 個合計名額不超賣且計數一致、子請求數；scheduling 的 1.5 小時檢查改為整數）；舊後端跑 r20 會中斷。本機 Chrome 以模擬資料在 1366×900 與 390×844 檢查建立彈性時段任務、批次時段送出內容、名單修改開始時間、宣傳文、志工選開始時間登記、我的班表修改與清單；手機沒有橫向捲動，沒有主控台錯誤。
- R20 待專案擁有者依 Runbook 第 27 節實測。
