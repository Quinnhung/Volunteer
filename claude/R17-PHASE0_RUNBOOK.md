# Phase 0 開發與驗證手冊

- 版本：0.2.0
- 日期：2026-12-03
- 目標：建立純網頁 + Cloudflare Worker 骨架，完成 LINE Login 身分驗證 POC，並記錄實際部署及驗證結果。

## 1. 本機需求

- Node.js 22.12.0 以上
- npm 10 以上
- Git
- LINE Developers Console 的 LINE Login Channel
- Cloudflare 帳號（部署時需要）

## 2. 本機安裝與啟動

在 Repository 根目錄執行：

```bash
npm install
cp .env.example .dev.vars
```

Windows PowerShell：

```powershell
Copy-Item .env.example .dev.vars
```

編輯 .dev.vars，填入 LINE Login Channel 設定。不要將真實值提交到 Git。

產生隨機 state secret：

```bash
openssl rand -base64 32
```

啟動：

```bash
npm run dev
```

預設 Vite 位址為 http://localhost:5173。

## 3. LINE Developers Console 設定

1. LINE Login Channel 建立於既有 Messaging API Channel 所屬的同一 Provider。
2. LINE Login Channel 啟用 Web App。
3. Cloudflare 測試 Callback URL：

   `https://volunteer-flow-sync.q-7e3.workers.dev/api/auth/line/callback`

4. 本機 Callback URL（若要本機測試）：

   `http://localhost:5173/api/auth/line/callback`

   LINE Login Channel 可依測試環境需要登記多個 Callback URL；請以 LINE Developers Console 實際接受的設定為準。
5. LINE Login scope：`openid profile`；目前不請求 email。
6. 本專案 V1 是一般網站，不需要 LIFF。

## 4. Cloudflare Worker 環境變數

Worker 名稱：`volunteer-flow-sync`

目前測試網址：

`https://volunteer-flow-sync.q-7e3.workers.dev`

請在 Cloudflare Worker 的 Production 環境設定：

| 名稱 | 類型 | 說明 |
|---|---|---|
| `LINE_LOGIN_CHANNEL_ID` | Text / Variable | LINE Login Channel ID |
| `LINE_LOGIN_CHANNEL_SECRET` | Secret | LINE Login Channel Secret |
| `LINE_LOGIN_CALLBACK_URL` | Text / Variable | 上述 HTTPS Callback URL |
| `LINE_OAUTH_STATE_SECRET` | Secret | 獨立隨機值，至少 32 字元；不可拿 Channel Secret 代替 |
| `SESSION_HASH_SECRET` | Secret | Session ID 雜湊及 CSRF token 衍生用獨立隨機值，至少 32 字元 |
| `GOOGLE_OAUTH_CLIENT_ID` | Text | Google Web OAuth Client ID |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Secret | Google OAuth Client Secret |
| `GOOGLE_OAUTH_CALLBACK_URL` | Text | Google OAuth Callback URL |
| `DRIVE_TOKEN_ENCRYPTION_KEY` | Secret | 32 bytes 隨機 AES-256-GCM 金鑰的 base64/base64url |
| `DRIVE_OWNER_EMAIL` | Text | 允許連線的專案擁有者 Workspace 帳號 |

注意：
- 以上名稱必須完全一致；舊名稱 `LINE_CHANNEL_ID`、`LINE_CHANNEL_SECRET` 不會被目前程式讀取。
- 不要把任何 Secret 貼到對話、GitHub、前端或 Log。
- `wrangler.jsonc` 已設定 `keep_vars: true`，用來保留 Dashboard Variables；仍須分別確認 Secret 設定正確。
- 若診斷結果不符，先檢查 Worker 的 Production 環境、名稱、類型及值是否為空，不要重建 LINE Channel。

## 5. API 自我檢查

健康檢查：

```text
GET /api/health
```

LINE 設定摘要：

```text
GET /api/auth/line/config
```

安全診斷（只回傳是否存在及長度檢查布林值，不回傳秘密值）：

```text
GET /api/auth/line/diagnostics
```

預期診斷結果：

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

正式上線前應檢查是否移除或限制 diagnostics endpoint，避免公開不必要的設定狀態資訊。

## 6. LINE Login POC 已實作的安全措施

- Authorization Code Flow。
- 每次登入產生獨立 state、nonce 及 PKCE code_verifier。
- 使用 PKCE S256 code_challenge。
- state / nonce / verifier / expiry 放在有 HMAC 簽章的 HttpOnly Cookie。
- Cookie 使用 Secure、HttpOnly、SameSite=Lax、Path=/ 及五分鐘有效期限。
- 後端交換 authorization code，不將 Channel Secret 暴露前端。
- 後端呼叫 LINE Verify ID Token API，提供預期 Channel ID 與 nonce。
- 驗證 issuer、audience、nonce、subject 及 token expiration。
- 不將 Access Token 或 ID Token 傳回瀏覽器、不記錄 Token。
- Callback 完成或失敗後清除 OAuth state Cookie。

## 7. 正式 Session 與超級管理員（2026-12-03 實測通過）

R04 已完成正式 Session 與角色查詢實作，並於 2026-12-03 在 Cloudflare Production 實測：

- LINE 登入後回到首頁，顯示登入者名稱及「尚未申請成為志工」：通過。
- 重新整理首頁後仍維持登入：通過。
- 登出與重新登入：通過（專案擁有者確認）。
- Claude 以模擬 LINE／Firestore 執行 31 項 Session 測試，全部通過，涵蓋登入、Cookie 屬性、Session ID 雜湊儲存、/api/me 不外洩 sub、CSRF、Origin、登出、閒置與絕對期限，以及 Firestore 故障時不發 Cookie。
- `POST /api/dev/bootstrap-super-admin` 實測回 404，測試端點開關／Token 設定未生效；因此改由專案擁有者在 Firebase 主控台手動初始化第一位 super_admin，完成後首頁顯示「超級管理員」：通過。
- 初始化測試後，`DEV_ENDPOINTS_ENABLED` 已設為 `false`，`DEV_API_TOKEN` 已更換；R05 已移除初始化端點。

### 超級管理員手動初始化程序

1. 專案擁有者先以 LINE 登入一次，讓 `users` 集合產生自己的文件。
2. 在 Firebase 主控台最左欄 `(default)` 下選擇「新增集合」，集合 ID 輸入 `admins`。注意結尾有 s，且必須建立在根層，不能建在 `users` 文件底下。
3. 文件 ID 使用 `users` 中專案擁有者自己的文件 ID。建立以下欄位：
   - `lineSub`：string，值為專案擁有者的 LINE sub。
   - `role`：string，值為 `super_admin`。
   - `status`：string，值為 `active`。
   - `grantedAt`：timestamp，填入建立時間。
   - `grantedBy`：string，值為 `manual-console`。
   - Firebase 主控台欄位值依型別輸入，不要在值外加引號。
4. 在根層建立 `system` 集合，文件 ID 為 `bootstrap`，欄位如下：
   - `completedAt`：timestamp，填入初始化完成時間。
   - `completedBySub`：string，值為專案擁有者的 LINE sub。
5. 回到網站重新整理，確認首頁顯示「超級管理員」。

之後新增或撤銷管理員，改由已登入的 super_admin 在網站內操作並寫入 Audit Log（Phase 1 實作）。

## 8. 後續待實作項目

正式 Session、角色查詢及第一位 super_admin 初始化已實測完成。志工申請及管理員日常授權流程仍未完成。

後續待實作：
- 志工申請及管理員審核。
- 管理員日常授權、角色變更及停權流程（由 super_admin 在網站內操作並寫入 Audit Log）。
- 其他業務 API 的完整權限中介層。
- 所有寫入型業務 API 的 CSRF / Origin 檢查（登入速率限制暫不實作，見 D-023）。
- 正式網域 Callback URL 及正式環境 Secrets 管理。

## 9. Cloudflare 部署

登入 Cloudflare：

```bash
npx wrangler login
```

部署：

```bash
npm run deploy
```

目前 Cloudflare Git 部署設定：
- Repository：`Quinnhung/Volunteer`
- Branch：`main`（2026-12-03 起）
- 依賴安裝：依 `package-lock.json`（npm ci）
- Build command：`npm run build`
- Deploy command：`npx wrangler deploy`
- Root directory：`/`

Cloudflare 2026-12-02 Build 已完成 Bun install、typecheck、Vite build 及 Worker deploy。正式部署仍應以最新 Cloudflare Deployments 記錄為準。

## 10. Phase 0 實際驗證紀錄

驗證日期：2026-12-03
環境：Cloudflare Worker Production（workers.dev 測試網址）
測試帳號：實際 LINE 帳號；不記錄 LINE UID、Token 或個人識別資訊。

| 測試項目 | 結果 | 備註 |
|---|---|---|
| Cloudflare 依賴安裝 | 通過 | Build log 顯示 Bun install 成功 |
| TypeScript typecheck | 通過 | Cloudflare Build 成功 |
| Vite build | 通過 | Cloudflare Build 成功 |
| Worker deploy | 通過 | Worker 與 Static Assets 部署成功 |
| `/api/health` | 通過 | 曾確認回傳健康狀態 |
| LINE config | 通過 | 最終 `configured: true` |
| LINE 設定診斷 | 通過 | 六項布林結果皆為 true |
| LINE OAuth redirect | 通過 | 實際導向 LINE 授權頁 |
| PKCE + state + nonce 流程 | 通過 | Callback 完成且身分驗證成功 |
| LINE Token 交換 | 通過 | 成功取得並在後端使用 ID Token |
| LINE ID Token Verify | 通過 | 顯示「LINE 身分驗證成功」 |
| 手機瀏覽器登入 | 通過 | 2026-12-03 專案擁有者以手機實測 |
| 正式網站 Session | 通過 | 2026-12-03 實測，見第 11 節 |
| Firestore | POC 通過 | Worker 連線及 transaction 已實測，見 docs/FIRESTORE_POC.md |

### 設定問題排除紀錄

- 初次設定使用了舊變數名稱 `LINE_CHANNEL_ID`、`LINE_CHANNEL_SECRET`，與程式實際讀取的名稱不一致。
- 改為 `LINE_LOGIN_CHANNEL_ID`、`LINE_LOGIN_CHANNEL_SECRET`、`LINE_LOGIN_CALLBACK_URL`、`LINE_OAUTH_STATE_SECRET` 後，前三項明文設定仍未進入 Worker 執行環境。
- 新增安全診斷 API 確認實際綁定狀態。
- 在 `wrangler.jsonc` 加入 `keep_vars: true` 並重新部署後，四項設定均成功讀取。
- 最終診斷：`channelIdPresent=true`、`channelSecretPresent=true`、`callbackUrlPresent=true`、`stateSecretPresent=true`、`stateSecretLengthValid=true`、`configured=true`。
- 未在紀錄中保存任何 Secret 值。

## 11. 正式 Session 與超級管理員實測結果

驗證日期：2026-12-03
環境：Cloudflare Worker Production（workers.dev 測試網址）
測試帳號：專案擁有者的實際 LINE 帳號；不記錄 LINE sub、Token 或個人識別資訊。

### Cloudflare 設定

- `SESSION_HASH_SECRET` 已設定為 Cloudflare Production Secret（至少 32 字元）。
- 測試完成後 `DEV_ENDPOINTS_ENABLED=false`，且 `DEV_API_TOKEN` 已更換。
- R05 已移除 `POST /api/dev/bootstrap-super-admin` 初始化端點。

### 專案擁有者實際測試

| 測試項目 | 結果 | 備註 |
|---|---|---|
| LINE 登入後首頁顯示名稱與身分 | 通過 | 顯示登入者名稱及「尚未申請成為志工」 |
| 重新整理首頁 | 通過 | 重新整理後維持登入 |
| 登出與重新登入 | 通過 | 專案擁有者確認通過 |
| bootstrap 初始化端點 | 404 | 測試端點開關／Token 設定未生效；後續改採 Firebase 主控台手動初始化 |
| Firebase 主控台手動初始化 | 通過 | 建立 admins 與 system/bootstrap 後，首頁顯示「超級管理員」 |
| 測試後關閉開發端點 | 通過 | `DEV_ENDPOINTS_ENABLED=false`，`DEV_API_TOKEN` 已更換 |

### Claude 模擬測試

Claude 以模擬 LINE／Firestore 執行 31 項 Session 測試，全部通過，涵蓋：
- 登入與 Cookie 屬性。
- Firestore 不保存原始 Session ID。
- `/api/me` 不外洩 sub。
- CSRF、Origin 與登出。
- 14 天閒置期限及 30 天絕對期限。
- Firestore 故障時不發出 Session Cookie。

### 超級管理員初始化方式

第一位 super_admin 已依第 7 節「超級管理員手動初始化程序」由專案擁有者在 Firebase 主控台建立。原規劃的初始化端點已於 R05 移除。

## 12. 下一步

正式 Session 與第一位 super_admin 初始化已於 2026-12-03 完成實測；後續依 Claude 最新指示執行。Firestore 連線與交易 POC 已完成；正式業務資料結構及志工流程仍依 `docs/ROADMAP.md` 規劃。

## 13. Google Drive 連線測試（R06，2026-12-03 實測通過）

### 前置設定摘要

- 在 Google Cloud 啟用 Google Drive API。
- OAuth 同意畫面設為 Internal。
- 建立 Web 應用程式 OAuth Client，並設定 Callback URL。
- Cloudflare Worker 設定五個變數：`GOOGLE_OAUTH_CLIENT_ID`（Text）、`GOOGLE_OAUTH_CLIENT_SECRET`（Secret）、`GOOGLE_OAUTH_CALLBACK_URL`（Text）、`DRIVE_TOKEN_ENCRYPTION_KEY`（Secret，32 bytes 隨機值 base64/base64url）、`DRIVE_OWNER_EMAIL`（Text）。
- 由專案擁有者在 Google Cloud 與 Cloudflare 後台完成設定；真實 Secret 不可提交 repo 或貼入對話。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| super_admin 連線成功並顯示帳號與資料夾 | 顯示指定帳號及資料夾名稱 | 通過（2026-12-03） |
| Drive 出現「Volunteer Flow Sync 照片」資料夾 | 專用資料夾建立完成 | 通過（2026-12-03） |
| 上傳測試檔成功且檔案出現在資料夾 | 測試文字檔可在資料夾內檢視 | 通過（2026-12-03） |
| 非 super_admin 呼叫 status 回 403 | 回應 FORBIDDEN | Claude 模擬測試通過，未實測 |
| 以其他帳號授權被拒 | Callback reason 為 account_mismatch | Claude 模擬測試通過，未實測 |
| 重新連線沿用同一資料夾 | 使用既有 folderId，不重複建立 | 通過（2026-12-03） |


## 14. 照片與影片上傳測試（R07，2026-12-03 實測）

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 手機上傳 JPEG | 原始 JPEG 上傳完成 | 通過（2026-12-03） |
| iPhone 上傳 HEIC | 原始 HEIC 上傳完成 | 未個別實測 |
| 上傳 PNG | PNG 上傳完成 | 未個別實測 |
| 上傳 MP4 或 MOV 短影片 | 原始影片上傳完成 | 通過（2026-12-03） |
| 30 MiB 以上照片被拒 | 前端與 API 均拒絕 | Claude 模擬測試通過，未實測 |
| 不支援格式被拒 | 前端與 API 均拒絕 | Claude 模擬測試通過，未實測 |
| 上傳中切換飛航模式後恢復可續傳 | 查詢 Drive 進度並接續上傳 | 通過（2026-12-03） |
| 關閉頁面後重新選同一檔案可續傳 | 以 localStorage uploadId 接續 | 通過（2026-12-03） |
| 取消後重新上傳 | 取消工作階段後可建立新工作階段 | Claude 模擬測試通過，未實測 |
| 檔案出現在 Drive 對應日期資料夾 | 檔案位於 YYYY-MM-DD 子資料夾 | 通過（2026-12-03） |
| Firestore photoUploads 有對應紀錄 | 中繼資料寫入成功 | Claude 模擬測試通過，未實測 |
| 兩個檔案選同一日期只建立一個日期資料夾 | 共用同一 driveFolders/{date} 對照 | Claude 模擬測試通過，未實測 |


## 15. 志工申請與審核測試（R08，2026-12-03 實測）

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 一般帳號送出申請（未勾同意無法送出） | 未勾選個資告知同意時送出按鈕停用，API 亦拒絕 | 通過（2026-12-03） |
| 送出後顯示等待審核 | 申請者首頁顯示申請已送出及送出時間 | 通過（2026-12-03） |
| 重複送出被擋 | pending 申請不可重複送出 | 通過（2026-12-03） |
| 管理員看到待審核申請 | super_admin 與 admin 可查看申請列表 | 通過（2026-12-03） |
| 拒絕後申請者看到未通過並可重新送出 | 顯示未通過提示，表單預填上次姓名並允許重新申請 | 通過（2026-12-03） |
| 管理員看到曾被拒次數 | 列表顯示累計拒絕次數 | 通過（2026-12-03） |
| 核准後申請者首頁顯示「志工」 | 核准後建立 active volunteer，首頁角色更新 | 通過（2026-12-03） |
| 非管理員呼叫審核 API 被拒（403） | 非 admin / super_admin 回傳 FORBIDDEN | Claude 模擬測試通過，未實測 |

實測備註：LINE Login Channel 必須設為 Published。Developing 狀態下只有 Channel 管理者與測試者能登入，其他帳號會登入失敗（2026-12-03 第二個測試帳號因此無法登入，改為 Published 後解決）。

## 16. 管理員設定與安全標頭測試（R09，2026-12-04 實測）

| 項目 | 預期結果 | 結果 |
|---|---|---|
| super_admin 看到「管理員設定」並列出登入過的帳號 | 可查看所有登入過網站的帳號清單 | 通過（2026-12-04） |
| 設為管理員後對方首頁顯示「管理員」並可審核志工申請 | 被授權帳號顯示 admin 角色並具審核權限 | super_admin 端設定通過（2026-12-04）；對方畫面由 Claude 模擬測試，未以第二帳號實測 |
| 一般管理員看不到「管理員設定」與 Google Drive 區塊 | admin 不顯示管理員設定及 Google Drive 區塊 | Claude 模擬測試通過，未以第二帳號實測 |
| 停用後對方立即失去審核權限 | disabled 管理員不能再執行審核 API | super_admin 端停用通過（2026-12-04）；對方失去權限由 Claude 模擬測試，未以第二帳號實測 |
| 不能變更自己與其他 super_admin | super_admin 無法對自己或其他 super_admin 指定／停用管理員 | Claude 模擬測試通過 |
| 網站回應包含 Content-Security-Policy 等安全標頭 | 靜態頁面回應含指定安全標頭 | 通過（2026-12-04，Claude 以 curl 檢查正式站） |
| 套用安全標頭後頁面與字型顯示正常 | 頁面、字型正常且無 CSP 違規 | 通過（2026-12-04） |

## 17. 任務、班次與排班測試（R10，2026-12-04 實測）

若自己的帳號還不是志工，可先在首頁「志工申請」送出，再到「志工申請審核」核准自己，重新整理後就會出現「我的班表」。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 管理員建立任務（草稿），志工端看不到 | 草稿任務不出現在「可報名班次」 | 通過（2026-12-04） |
| 新增班次並發布任務 | 志工端出現班次，顯示時間、地點、名額與剩餘數 | 通過（2026-12-04） |
| 志工報名 3 天後的班次，再取消 | 報名成功顯示「已報名」；取消後名額釋出 | 通過（2026-12-04） |
| 志工報名 24 小時內開始的班次 | 顯示「開始前 24 小時內無法自行取消」，沒有取消按鈕 | 通過（2026-12-04） |
| 名額已滿時 | 按鈕變成「名額已滿，加入候補」，加入後顯示「候補中」 | Claude 模擬測試通過，未以第二帳號實測 |
| 管理員在「名單與代排」遞補候補志工 | 候補變成已報名；名額滿時無法遞補 | Claude 模擬測試通過，未以第二帳號實測 |
| 管理員代排志工 | 從已核准志工清單選人後出現在名單，標示「管理員代排」；名額滿時顯示錯誤 | 通過（2026-12-04） |
| 管理員把名額改成少於已報名人數 | 顯示「名額不能少於目前已報名人數」 | 通過（2026-12-04） |
| 設定開放報名時間在未來 | 志工端顯示「報名將於…開放」，不能報名 | 通過（2026-12-04） |
| 管理員取消班次 | 已報名的志工在「我的班表」看到「此班次已取消」，其他志工看不到 | 通過（2026-12-04） |
| 多人同時搶最後名額、交易衝突重試 | Claude 模擬測試通過，不需實測 | Claude 模擬測試通過，不需實測 |

## 18. 排班介面改版與時間規則測試（R11，2026-12-04 實測）

R11 之前建立的測試班次沒有「時間長度」欄位，畫面會用原本的開始與結束時間換算；編輯這些舊班次時，開始時間會調成整點或半點、登記時間會調成整點。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 登入後的版面 | 上方出現分頁，依身分顯示；點分頁只顯示該功能；重新整理後停在同一分頁 | 通過（2026-12-04）|
| 志工畫面用語 | 按鈕與說明使用「登記」「取消登記」「先登記優先」，不再出現「報名」「先報先贏」 | 通過（2026-12-04）|
| 錯誤訊息位置 | 操作失敗時，訊息出現在剛按下的按鈕正下方 | 通過（2026-12-04）|
| 新增班次的開始時間 | 只能選整點或半點（例如 09:00、09:30） | 通過（2026-12-04）|
| 時間長度 | 可選單一時數（例如 3 小時）或勾選區間（例如 2～3 小時）；志工端顯示「09:00–12:00（3 小時）」或「09:00 開始，約 2～3 小時」 | 通過（2026-12-04）|
| 開始登記 | 可選「立即開始」或「自訂時間開始」，自訂時間只能選整點 | 通過（2026-12-04）|
| 登記截止 | 可選「不設截止時間」或「自訂截止時間」，自訂時間只能選整點 | 通過（2026-12-04）|
| 編輯班次 | 按「編輯」出現同樣的表單並帶入原本的值，可直接修改時間、時間長度、名額、登記時間 | 通過（2026-12-04）|
| 編輯任務資料 | 可修改任務名稱、說明、地點 | 通過（2026-12-04）|
| 複製任務 | 選新日期後產生新的草稿任務，班次依原本的間隔與時段搬到新日期，名額與說明相同、登記名單是空的；已取消的班次不複製 | 通過（2026-12-04）|
| 其他分頁 | 申請審核、管理員設定、雲端硬碟（連線狀態、照片上傳）功能與改版前相同 | 通過（2026-12-04）|

## 19. 任務列表快速操作與管理員職稱測試（R12）

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 任務列表摘要 | 每張任務卡顯示地點、最近班次、之後的班次數、合計已登記／名額，有候補時顯示候補人數 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 列表上的快速操作 | 卡片上可直接「發布／改回草稿」「＋ 新增班次」「複製任務」「關閉任務」，表單在該卡片下方展開，結果訊息出現在按鈕下方 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 展開班次 | 按「展開班次」在同一頁列出即將到來的班次，可開「名單與代排」遞補、取消登記、代排，以及「停止登記／重新開放」 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 細部管理 | R13 已移除，功能併入展開班次（見第 20 節） | 不需測試 |
| 已關閉的任務 | 預設不顯示；勾「顯示已關閉」才出現 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 設為管理員並填職稱 | 在「管理員設定」按「設為管理員」，填職稱（例如「活動組長」）後確定；名單上顯示該職稱 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 職稱顯示 | 對方登入後上方身分欄顯示職稱；沒填職稱的顯示「管理員」 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 修改或清除職稱 | 超級管理員按「修改職稱」可修改；清空後顯示「管理員」 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 權限不變 | 有職稱的管理員可做的事與一般管理員相同（任務管理、申請審核），看不到「管理員設定」與「雲端硬碟」 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 管理員本人不能改職稱 | 管理員畫面沒有修改職稱的功能（後端也會拒絕，Claude 模擬測試通過） | 未遇到問題（2026-12-04 專案擁有者回報） |

## 20. 試營運基本功能測試（R13）

一次性設定（2026-12-04 已完成）：使用 q@tamee.org 開啟 https://console.cloud.google.com/ ，專案選 volunteer-flow-sync →「API 和服務」→「程式庫」→ 搜尋 Google Sheets API →「啟用」。不需重新連線 Drive 或新增 Cloudflare 變數。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 任務管理按鈕 | 沒有「細部管理」；卡片有發布／改回草稿、新增班次、複製、編輯、關閉、展開班次；展開後每個班次有名單、編輯、停止／重新開放登記、取消 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 較早的班次 | 7 天內結束的班次仍列在展開清單；更早與已取消的收在「顯示較早」 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 出勤與服務紀錄 | 班次開始後可標出席／缺席、調整時數（0.5 小時為單位）、未確認者全部標出席；志工在「我的班表」看到個人累計，只有出席才計時數 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 刪除班次／任務 | 班次沒有登記中或候補中的人才能刪；任務要先改回草稿，且所有班次都沒有登記中或候補中的人才能刪 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 志工名冊 | 列出已核准志工與累計出席、時數；可搜尋、篩選、改姓名、停權、恢復；不能停權自己 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 公告 | 管理員可新增草稿或發布、編輯、置頂、下架、刪除；志工只看到已發布的，置頂在前 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 報表同步／再次同步 | 第一次同步建立試算表，產生 6 個分頁（R14 起含「照片上傳」）；再次同步更新資料，自己新增的分頁不受影響 | 未遇到問題（2026-12-04 專案擁有者回報） |
| Sheets API 未啟用 | 顯示「Google 試算表 API 尚未啟用」的提示（Claude 模擬測試通過；API 已啟用，不需實測） | 不需測試 |

## 21. 志工與管理員上傳照片測試（R14）

照片仍上傳到超級管理員連線的雲端硬碟，依活動日期分資料夾；檔名自動加上上傳者識別碼（志工編號，沒填則用 LINE 帳號識別碼末 4 碼）。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 上傳照片分頁 | 已核准志工與管理員有「上傳照片」分頁，顯示自己的識別碼與檔名範例；待審核、未申請的人沒有這個分頁 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 志工上傳 | 手機選日期與照片上傳；日期資料夾裡的檔名是「原檔名_識別碼」，Drive 檔案說明有上傳者姓名與識別碼 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 志工編號 | 管理員在志工名冊設定編號（例如 V012），檔名改用這個編號；同一個編號不能給兩個人 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 自動識別碼 | 沒有志工編號的人，檔名使用 4 碼英數識別碼 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 大小限制 | 照片超過 30 MB 被擋；影片不限 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 個人清單 | 志工只看到自己上傳的清單 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 管理員清單 | 可看全部檔案、上傳者與識別碼，可依日期篩選；超級管理員點檔名可開啟 Drive 檔案 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 中斷續傳 | 中斷後重新選同一個檔案與日期，可從中斷處繼續 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 報表 | 試算表多「照片上傳」分頁，「志工名冊」多識別碼欄 | 未遇到問題（2026-12-04 專案擁有者回報） |
| 雲端硬碟分頁 | 只剩連線狀態與測試上傳，照片上傳移到「上傳照片」分頁 | 未遇到問題（2026-12-04 專案擁有者回報） |

## 22. 首頁、版面與上傳清單測試（R15，待實測）

手機與電腦都請測一次。手機可以用平常的瀏覽器；電腦請把視窗拉寬（900px 以上才會出現左側選單）。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 手機首頁 | 未登入打開網站，不用往下滑就看到「使用 LINE 登入」按鈕；上面有網站名稱與一句說明，下面有第一次使用的申請說明與 3 個功能重點 | 待測試 |
| 電腦首頁 | 畫面中間一張卡片，內容同手機，登入按鈕在卡片中段 | 待測試 |
| 登入 | 按「使用 LINE 登入」後正常登入，回到網站 | 待測試 |
| 登入後的上方 | 只有一條細的標題列：網站名稱、你的名字與身分、「登出」；原本的大歡迎卡片已拿掉 | 待測試 |
| 電腦版選單 | 左側選單分組（R16 起為「志工操作／管理員／超級管理員」，見第 23 節；只有志工身分時不分組）；點選切換功能，右邊上方顯示功能名稱；往下捲時左側選單固定不動 | 待測試 |
| 手機版分頁 | 標題列下方一列分頁，可左右滑動，各組之間有細分隔線；目前分頁是綠底白字；往下捲時分頁固定在最上方 | 待測試 |
| 分頁記憶 | 重新整理後停在同一個分頁；手機打開後面的分頁（例如報表）時，該分頁會自動捲到看得到的位置 | 待測試 |
| 登出 | 按「登出」回到首頁 | 待測試 |
| 我上傳的檔案 | 一次顯示 30 筆，下方有「顯示更多（還有 N 筆）」；上方顯示「共 N 筆」 | 待測試 |
| 搜尋 | 在搜尋框輸入檔名的一部分（例如 IMG_12），停下來約半秒後清單只剩符合的檔案，顯示「符合 N 筆（共 M 筆）」 | 待測試 |
| 日期篩選 | 日期選單依月份分組，可選整個月或某一天，括號內是該日期的檔案數 | 待測試 |
| 類型篩選 | 可選「只看照片」或「只看影片」；「清除篩選」回到全部 | 待測試 |
| 全部上傳紀錄（管理員） | 按「顯示全部上傳紀錄」後，可搜尋檔名、上傳者姓名或識別碼，也可選上傳者（顯示姓名、識別碼與筆數）、日期與類型 | 待測試 |
| 上傳後更新 | 上傳完成後，「我上傳的檔案」自動出現新檔案 | 待測試 |
| 其他分頁 | 任務管理、志工名冊、公告、報表等功能與改版前相同 | 待測試 |

## 23. 功能分組、志工名冊合併與系統設定測試（R16，待實測）

R15 與 R16 一起測：先照第 22 節，再測本節。手機與電腦都請看一次。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 選單分組 | 超級管理員登入後，電腦版左側依序為「志工操作」「管理員」「超級管理員」三組，組與組之間有分隔線；手機版分頁列在組與組之間有直線分隔 | 待測試 |
| 分頁合併 | 沒有「申請審核」「管理員設定」「雲端硬碟」分頁；管理員組只有任務管理、志工名冊、報表；超級管理員組只有「系統設定」 | 待測試 |
| 待審核筆數 | 有人申請時，選單「志工名冊」旁出現紅色數字；審核完數字消失 | 待測試 |
| 志工名冊預設 | 有待審核時預設顯示「待審核」，否則顯示「啟用中」；上方狀態按鈕可切換待審核／啟用中／已停權／未通過／全部，括號內是筆數 | 待測試 |
| 核准 | 待審核那一列按「核准」，訊息顯示已核准，該人移到「啟用中」 | 待測試 |
| 拒絕 | 按「拒絕」出現原因欄（可不填），按「確定拒絕」後該人移到「未通過」，備註顯示原因 | 待測試 |
| 點一下修改 | 姓名、志工編號有綠色虛線底線與鉛筆符號，點一下變成輸入框，按 Enter 儲存、Esc 取消；編號重複時在該列顯示錯誤 | 待測試 |
| 不能修改的欄位 | LINE 名稱、日期、最近登入、出席、時數以深藍色粗體顯示，點了沒有反應 | 待測試 |
| 停權／恢復 | 「停權」「恢復」按鈕仍需確認；自己那一列沒有「停權」 | 待測試 |
| 手機名冊 | 手機上每位志工是一張卡片，核准、拒絕、停權按鈕都在畫面內，不用左右滑 | 待測試 |
| 系統設定 | 「系統設定」上半部是管理員（指定、停用、職稱），下半部是雲端硬碟連線，功能與原本兩個分頁相同 | 待測試 |
| 舊連結 | 網址最後輸入 #review 會開「志工名冊」，#drive 或 #accounts 會開「系統設定」 | 待測試 |
| 一般管理員 | 一般管理員看到「志工操作」（若也是志工）與「管理員」兩組，沒有「超級管理員」組 | 待測試 |

## 24. 公告改版與問題回報測試（R17，待實測）

不需要任何後台設定。請用手機與電腦各測一次；第 22、23 節（R15、R16）若還沒測，可以一起測。

| 項目 | 預期結果 | 結果 |
|---|---|---|
| 公告管理位置 | 管理員的選單「管理員」組有「公告管理」；一般志工的選單沒有公告分頁 | 待測試 |
| 編輯器 | 新增公告時，內容區上方有 B、I、U、小標題、內文、清單、連結、清除格式按鈕；選取文字按 B 會變粗體；按「連結」輸入 https:// 網址後加入 | 待測試 |
| 貼上 | 從 Word 或 LINE 複製文字貼上，只會貼純文字，不會帶入奇怪的格式 | 待測試 |
| 志工限定公告 | 選「志工限定」發布後，志工登入看得到，登出後的首頁看不到 | 待測試 |
| 對外公開公告 | 選「對外公開」發布後，登出（或用無痕視窗）打開首頁，登入卡片下方「最新消息」出現該公告，點標題展開內容 | 待測試 |
| 置頂公告 | 置頂的公告在登入後每個分頁上方完整顯示標題與內容 | 待測試 |
| 收合 | 按置頂公告的「收合」變成一行；重新整理後仍是收合；管理員修改該公告後會再展開 | 待測試 |
| 其他公告 | 非置頂公告只列標題與日期，最新 3 則，7 天內有 NEW；點標題展開內容；超過 3 則有「全部公告（N）」 | 待測試 |
| 舊公告 | R17 之前建立的公告照常顯示（原本的換行保留），歸類為志工限定 | 待測試 |
| 問題回報（未登入） | 首頁最下方「問題回報」打開表單；選類型、填內容（至少 5 字）後送出，顯示「已收到你的回報」 | 待測試 |
| 問題回報（已登入） | 登入後頁尾也有「問題回報」，送出後在清單中顯示回報者姓名 | 待測試 |
| 回報清單 | 超級管理員的選單「系統設定」旁出現未處理筆數；「系統設定」最下方「問題回報」列出內容、時間、頁面、瀏覽器；按「標記已處理」後筆數減少 | 待測試 |
| 次數限制 | 同一個網路（例如同一支手機的行動網路）一小時內送第 6 筆會顯示「送出次數太多，請過一段時間再試」（可不測，Claude 模擬測試通過） | 待測試 |
