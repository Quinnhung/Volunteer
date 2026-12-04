# 安全與權限規範（SECURITY）

- 版本：V1.0 規劃
- 更新日期：2026-12-04（R15）
- 狀態：開發前規範；需隨實作及測試更新

## 1. 安全原則

- 身分驗證與業務授權分離。
- 所有使用者均以 LINE Login 登入，但登入不代表取得志工或管理員資格。
- 前端只負責呈現，所有敏感授權在 Cloudflare Worker 後端執行。
- 預設拒絕（deny by default）。
- 不把任何 Secret、Token、私鑰或完整 OAuth Credential 放進 GitHub。
- 重要管理行為及權限變更必須留存 Audit Log。

## 2. LINE Login 安全要求

使用 LINE Login v2.1 / OpenID Connect：

- 採 Authorization Code Flow。
- 產生並驗證不可預測的 `state`，避免 CSRF。
- 產生並驗證 `nonce`，避免 ID Token 重放。
- 後端使用 Channel Secret 交換 authorization code。
- 後端驗證 ID Token 的簽章、Issuer、Audience（Channel ID）、Nonce、Issued At 及 Expiration。
- 使用 OIDC `sub` 作為 LINE 身分鍵。
- 不信任瀏覽器傳來的 LINE UID、顯示名稱、角色或申請狀態。
- V1 只要求必要的 `openid` 及 `profile` scope；如未來要 Email，需先確認 LINE 權限申請及實際業務必要性。

若未來連接既有 Messaging API，LINE Login Channel 與 Messaging API Channel 應先確認屬於同一 Provider。LINE User ID 是 Provider 範圍的識別值，不可將跨 Provider 的 ID 視為同一人。

## 3. 角色與申請權限

### 志工申請者
- 可提交及查看自己的申請。
- 只能讀取自己的申請資料。
- 不可讀取完整志工名冊、任務內部管理資訊、排班名單、出勤資料、照片資料或公告管理 API。

### 已核准志工
- 可讀取公開給已核准志工的任務、班次及已發布公告。
- 只能讀取自己的報名、班表、出勤及個人資料。
- 可上傳照片與影片（R14），只能讀取自己上傳的清單；清單不含 Drive 檔案連結或任何 LINE 帳號識別碼。
- 已停權志工（suspended，R13～R17 的舊資料）與被註銷志工資格的人（R18，volunteers 文件已刪除）不能登記班次、讀志工限定公告或上傳；既有登記不自動取消。
- 不得修改自己的審核狀態或管理員角色。

### 管理員
- `admins` 文件由可信任的初始化程序或已授權管理員維護。
- 任何建立／撤銷管理員權限的行為均須驗證操作者角色並寫入 Audit Log。
- 不能因為使用者是第一位登入者、申請者或具有特定 LINE 名稱而自動成為管理員。
- 志工名冊、公告管理、報表同步、全部上傳紀錄等管理 API 限 admin 或 super_admin；所有 POST 需 Session、Origin 與 CSRF。
- 全部上傳紀錄顯示上傳者姓名與識別碼，不回傳 LINE 帳號識別碼（uploadedBy）。

### 超級管理員初始化
- 第一位 super_admin 於 2026-12-03 由專案擁有者透過 Firebase 主控台手動建立。
- 原規劃的一次性受保護初始化端點已於 R05 移除。
- 不允許未受保護的公開 API 建立第一位管理員。

## 3.1 志工申請

- 所有申請查詢、送出及審核 API 均先驗證有效網站 Session。
- 申請送出、核准及拒絕等 POST 操作另檢查 Origin 與 CSRF Token；管理員審核端點只允許有效的 `super_admin` 或 `admin`。
- 審核更新以 Firestore `updateTime` 作為前置條件，避免同一筆待審申請被重複審核或覆寫。
- LINE sub 與真實姓名只提供給有權限的管理員介面；不寫入應用程式 Log 或錯誤訊息。Audit Log 僅依功能規格記錄必要的 actorSub 與 targetSub，不記錄真實姓名。

## 4. Session / Cookie

- Session ID 使用密碼學安全亂數產生。
- Firestore 儲存 Session ID 雜湊值，不儲存原始值。
- Cookie 使用 `__Host-vfs_session`，設定 `HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/`，不設定 Domain。
- 絕對期限 30 天、閒置期限 14 天（D-016）。
- 登出、停用帳號、重要角色變更時撤銷相關 Session。
- 寫入型 API 驗證 Origin 及 CSRF Token。
- 同一網站與 API 優先採同源部署，避免寬鬆 CORS。

## 5. Firestore 與 API

- V1 前端不直接讀寫 Firestore。
- Worker 對每個請求重新確認 Session、使用者狀態及資源存取權。
- Firestore Security Rules 對未授權 Client 預設拒絕。
- Worker 的 Service Account 權限採最小權限；伺服器端 Admin / REST 存取不能依賴 Client Security Rules 保護。
- 不接受前端指定的 `role`、`isAdmin`、`approved`、`registeredCount` 等敏感值。
- 限制查詢筆數、分頁大小及 API Rate Limit。
- 避免錯誤訊息洩露帳號是否存在、資料庫路徑、Token 或內部設定。
- 列表 API 的查詢參數（如上傳清單的 q、date、kind、uploader、limit）以格式白名單檢查，不合格的值直接忽略；每次最多回傳 500 筆（R15）。
- 不需登入的 API 只有兩個（R17）：`GET /api/public/announcements` 只回傳已發布且對外公開的公告（最多 10 則，不含管理欄位）；`POST /api/issue-reports` 問題回報，檢查 Origin、隱藏誘捕欄位、長度與類型白名單，同一網路位址每小時最多 5 筆、全站每天最多 200 筆，網路位址只以 HMAC 雜湊保存在計數文件。
- 公告內容的 HTML 以白名單清理（只留基本排版標籤與 http／https／mailto 連結，移除所有其他標籤屬性與 script、style、iframe 等內容），存檔與讀取時各清理一次；前端只顯示清理後的 HTML。靜態頁的 CSP 不允許行內 script 與 style，作為第二層防護（D-044）。
- 問題回報清單與狀態變更只限 `super_admin`；回報者的 LINE sub 不回傳給前端（D-045）。
- 排班 API（`/api/shifts`、`/api/admin/tasks`、`/api/admin/shifts`、`/api/admin/volunteers`、`/api/admin/tasks/{id}/copy`）：志工端只限 active 志工報名或取消本人的報名；管理端限 admin 或 super_admin；所有 POST 需 Session、Origin 與 CSRF；ID 以格式白名單檢查；名額相關寫入一律在 transaction 中完成。

## 6. Google Drive OAuth

- Google OAuth 採 Server-side Web Application flow；同意畫面設為 Internal。
- 只接受 `DRIVE_OWNER_EMAIL` 指定帳號；授權使用 state Cookie（HMAC 簽章、10 分鐘）與 PKCE S256，並綁定發起者的 Session。
- ID Token 只用來確認帳號，不保存。
- OAuth Client Secret、Refresh Token 加密金鑰僅存 Cloudflare Secrets。
- Refresh Token 儲存在加密後端資料，不存瀏覽器 Local Storage、Session Storage 或公開設定檔。
- Access Token 僅在 Worker 記憶體內短暫使用。
- 盡可能使用最小 scope（優先評估 `drive.file`）。
- Google Drive OAuth 授權撤銷或 Refresh Token 失效時，停止上傳並提示管理者重新授權。
- 不把 Google Drive Resumable Session URI 傳給使用者瀏覽器。
- 不記錄 Authorization Header、Token、完整 Session URI 或照片二進位內容。
- 上傳前檢查檔案大小、MIME type、副檔名及所屬活動權限；不能只相信瀏覽器提供的 MIME type。
- R07 上傳以檔頭檢查實際格式；上傳工作階段只有建立者本人可存取。
- Drive Session URI 以 AES-256-GCM 加密保存，並與 Refresh Token 使用不同的 Additional Authenticated Data（AAD）。
- R14 起已核准志工與所有管理員可上傳，Worker 以超級管理員的 Drive 授權代為上傳；Drive 權杖只在 Worker 使用，前端不會取得。檔名加上傳者識別碼，Drive 檔案說明記錄上傳者姓名、識別碼與原始檔名，不寫 LINE 帳號識別碼。
- R13 起同一個 Drive 連線也用於 Google Sheets API（`drive.file` 只能存取本系統建立的檔案）。寫入試算表使用 USER_ENTERED，以 `=`、`+`、`-`、`@` 開頭的文字前面加單引號，避免被當成公式執行。試算表放在超級管理員的雲端硬碟，其他人需由超級管理員手動共用。

## 7. 環境變數與機密

以下只列變數名稱，實際值必須由 Cloudflare Secrets 或安全部署設定注入：

- `LINE_LOGIN_CHANNEL_ID`
- `LINE_LOGIN_CHANNEL_SECRET`
- `LINE_LOGIN_CALLBACK_URL`
- `LINE_OAUTH_STATE_SECRET`
- `SESSION_HASH_SECRET`（CSRF token 由此以不同標籤衍生）
- `GCP_SERVICE_ACCOUNT_JSON`
- `DEV_ENDPOINTS_ENABLED`
- `DEV_API_TOKEN`
- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_CALLBACK_URL`
- `DRIVE_TOKEN_ENCRYPTION_KEY`
- `DRIVE_OWNER_EMAIL`

各 Secret 使用獨立隨機值，不得共用。GitHub 只保存 `.env.example` 的空值範本，不得保存真實值。

## 8. 審核與 Audit Log

以下動作必須留存紀錄：
- 志工申請核准、拒絕、停用及恢復。
- 管理員權限新增、變更及撤銷。
- 管理員指定、停用與職稱設定只限 `super_admin`，需 Session、Origin 與 CSRF；不能變更自己或其他 `super_admin`；寫入 `admin_grant`／`admin_revoke`／`admin_title`。職稱只影響顯示，不作為權限判斷依據。
- 任務及班次建立、修改、取消。
- 管理員代排、取消或修改志工報名。
- 出勤標記（`attendance_mark`）。
- 公告新增、修改、刪除（`announcement_create`、`announcement_update`、`announcement_delete`）。
- 刪除任務與班次（`task_delete`、`shift_delete`）。
- 志工名冊改姓名、停權、恢復、設定志工編號、註銷志工資格（`volunteer_rename`、`volunteer_suspend`、`volunteer_restore`、`volunteer_code`、`volunteer_revoke`）。註銷只限管理員，任何人可註銷自己，不能註銷其他超級管理員（R18）。
- 報表同步到 Google 試算表（`sheets_sync`）。
- 問題回報標記已處理／改回未處理（`issue_report_status`，R17）與刪除（`issue_report_delete`，R18，只限超級管理員）。
- 照片刪除或權限變更（目前沒有這兩個功能）。
- Google Drive 授權、重新授權及撤銷。
- 任務、班次建立與修改、複製任務，以及遞補、代排、管理員取消報名，寫入 `auditLogs`（`task_create`、`task_update`、`task_archive`（R19 一鍵封存，一次最多 50 個，伺服器重新檢查已結束與出勤）、`registration_start_change`（R20 彈性時段修改開始時間；志工只能改自己的、限開始前 24 小時以前，管理員不限）、`shift_create`、`shift_batch_create`（R18 批次建立與複製班次，一次最多 60 個）、`shift_update`、`task_copy`、`registration_promote`、`registration_assign`、`registration_admin_cancel`）。

## 9. 隱私與資料生命週期

上線前必須補齊：
- 隱私權告知及資料用途。
- 申請表個資欄位的必要性。
- 資料保存期限與刪除流程。
- 志工退出／帳號停用流程。
- 照片可見範圍、下載權限及刪除機制。
- 管理員可查看的個資範圍。
- 備份保護及還原演練。

## 10. 上線前安全驗收

- [ ] 未核准帳號無法呼叫志工專屬 API。
- [ ] 志工無法讀取或修改他人的個人資料。
- [ ] 志工無法竄改自己的申請狀態。
- [ ] 一般管理員不能建立超級管理員。
- [ ] 登出後 Session 即刻失效。
- [ ] 過期、錯誤或重放的 LINE OAuth callback 無法建立 Session。
- [ ] Google OAuth Token 不會出現在前端或 Log。
- [ ] 越權下載照片會被拒絕。
- [ ] 管理員敏感操作可追蹤。
- [ ] Repository 無任何真實 Secret 或私鑰。
- [ ] 靜態頁面安全標頭（`public/_headers`，R09）。
- [ ] 登入速率限制：暫不實作，理由見 D-023。
