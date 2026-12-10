# 操作手冊（OPERATIONS）

- 更新日期：2026-12-09（R36）
- 給專案擁有者（超級管理員）與接手的開發者。各輪測試結果見 [TEST_RECORD](TEST_RECORD.md)；舊的 Phase 0 手冊原文在 [archive/PHASE0_RUNBOOK.md](archive/PHASE0_RUNBOOK.md)。
- 截圖或貼到對話前，請先遮住所有 Secret、Token 與金鑰。

## 1. 系統一覽

| 項目 | 內容 |
|---|---|
| 網站 | https://volunteer-flow-sync.q-7e3.workers.dev |
| 原始碼 | GitHub `Quinnhung/Volunteer`，正式分支 `main` |
| 執行環境 | Cloudflare Worker `volunteer-flow-sync`（同一個 Worker 提供網頁與 `/api/*`） |
| 資料庫 | Firebase／Google Cloud 專案 `volunteer-flow-sync`，Firestore `(default)`，asia-east1 |
| 照片與報表 | 超級管理員的 Google 帳號 My Drive：資料夾「Volunteer Flow Sync 照片」，試算表「Volunteer Flow Sync 資料」在同一資料夾 |
| 登入 | LINE Login Channel（與既有 Messaging API Channel 同一個 Provider） |

## 2. 本機開發與測試

需求：Node.js 22.12.0 以上、npm 10 以上。

```bash
npm ci                     # 依 package-lock.json 安裝
cp .env.example .dev.vars  # 本機才需要，填入測試用值，不要提交
npm run dev                # http://localhost:5173
npm test                   # 模擬測試（不需網路與帳號），見 TEST_RECORD
npm run build              # typecheck + 建置
npx wrangler deploy --dry-run
```

修改依賴時，`package.json` 與 `package-lock.json` 必須在同一個 commit 更新（D-013）。

## 3. 部署

- Cloudflare Workers Builds 連接 GitHub，`main` 有新 commit 就自動部署：依 lockfile 安裝（npm ci）→ `npm run build` → `npx wrangler deploy`，Root directory 為 `/`。
- 合併 PR 後，到 Cloudflare 主控台 →「Workers 和 Pages」→ `volunteer-flow-sync` →「部署」確認最新一筆成功。
- 功能一律在功能分支開發，經 Draft PR 與 Claude 複查後，由專案擁有者以「Create a merge commit」合併並刪除分支；不直接 commit 到 `main`（唯一例外是專案擁有者上傳 `claude/` 的暫用檔）。
- `wrangler.jsonc` 設有 `keep_vars: true`，部署時保留主控台設定的變數（D-010）。

## 4. Cloudflare 變數

位置：Cloudflare 主控台 →「Workers 和 Pages」→ `volunteer-flow-sync` →「設定」→「變數和祕密」（英文介面為 Variables and Secrets）。名稱必須完全一致。

| 名稱 | 類型 | 用途 |
|---|---|---|
| `LINE_LOGIN_CHANNEL_ID` | 文字 | LINE Login Channel ID |
| `LINE_LOGIN_CHANNEL_SECRET` | 祕密 | LINE Login Channel Secret |
| `LINE_LOGIN_CALLBACK_URL` | 文字 | `https://<網站網址>/api/auth/line/callback` |
| `LINE_OAUTH_STATE_SECRET` | 祕密 | 登入 state Cookie 簽章，獨立隨機值至少 32 字元 |
| `SESSION_HASH_SECRET` | 祕密 | Session 雜湊與 CSRF Token，獨立隨機值至少 32 字元 |
| `GCP_SERVICE_ACCOUNT_JSON` | 祕密 | Worker 服務帳號的完整金鑰 JSON（只有 Firestore 權限） |
| `GOOGLE_OAUTH_CLIENT_ID` | 文字 | Google OAuth 用戶端 ID |
| `GOOGLE_OAUTH_CLIENT_SECRET` | 祕密 | Google OAuth 用戶端密鑰 |
| `GOOGLE_OAUTH_CALLBACK_URL` | 文字 | `https://<網站網址>/api/admin/drive/callback` |
| `DRIVE_TOKEN_ENCRYPTION_KEY` | 祕密 | 32 bytes 隨機值的 base64，用於加密 Refresh Token 與上傳工作階段 |
| `DRIVE_OWNER_EMAIL` | 文字 | 允許連線雲端硬碟的帳號（超級管理員的 Google 帳號） |
| `LINE_MESSAGING_CHANNEL_SECRET` | 祕密 | LINE 機器人（官方帳號 Messaging API）的 Channel secret；沒設定時機器人不啟用（第 17 節） |
| `LINE_MESSAGING_ACCESS_TOKEN` | 祕密 | LINE 機器人的 Channel access token（long-lived）（第 17 節） |

產生隨機值：`openssl rand -base64 32`。各 Secret 不可共用。檢查 LINE 登入設定：首頁的「使用 LINE 登入」按鈕可以按（沒設定好時按鈕會停用）。

R33 起測試端點已移除（D-074）：`DEV_ENDPOINTS_ENABLED`、`DEV_API_TOKEN` 不再使用，可以從 Cloudflare 刪除。更換任何祕密的步驟與影響見第 19 節。

## 5. 外部後台設定

### LINE Developers
- LINE Login Channel 啟用 Web App；Callback URL 登記網站的 `/api/auth/line/callback`（本機測試可另加 `http://localhost:5173/api/auth/line/callback`）。
- scope：`openid profile`。
- Channel 狀態必須是 **Published**；Developing 狀態只有 Channel 管理者與測試者能登入。

### Google Cloud（專案 volunteer-flow-sync）
- Firestore：Native mode、`(default)`、asia-east1；Security Rules 全部拒絕。
- 服務帳號：Worker 服務帳號，只有 `roles/datastore.user`；金鑰只放在 Cloudflare 的 `GCP_SERVICE_ACCOUNT_JSON`。
- 已啟用 API：Google Drive API、Google Sheets API。
- OAuth 同意畫面：Internal；Web 應用程式 OAuth 用戶端，已授權的重新導向 URI 為網站的 `/api/admin/drive/callback`。

### 雲端硬碟連線
1. 用超級管理員帳號登入網站 →「系統設定」→ 雲端硬碟區塊 →「連線」。
2. 在 Google 畫面選 `DRIVE_OWNER_EMAIL` 指定的帳號並同意。
3. 回到「系統設定」顯示已連線與資料夾名稱即完成；之後照片、報表與備份都用這個連線。
4. 狀態變成「需要重新連線」時，重做第 1～3 步，會沿用原本的資料夾。
5. 資料夾結構（R24，D-063）：主資料夾底下有「照片」（每天的日期資料夾）、「報表」（報表試算表）、「系統紀錄與備份」（系統紀錄試算表與 JSON 備份檔）。子資料夾第一次用到時由網站建立；被刪除時下次會自動重建。資料夾可以改名，網站用識別碼找，不受影響。
6. 誤傳刪除的檔案（R29，D-070）：網站上按「刪除」的照片或影片會移到超級管理員雲端硬碟的「垃圾桶」，30 天後由 Google 自動永久刪除。要救回：雲端硬碟左側「垃圾桶」→ 對檔案按右鍵 →「還原」，檔案回到原本的日期資料夾；但網站的上傳清單不會再出現這筆（紀錄已刪），需要時在系統紀錄試算表「操作紀錄」查刪除的檔名與時間。

## 6. 超級管理員手動初始化（只在重建時需要）

第一位超級管理員已於 2026-12-03 建立。只有在重建資料庫時才需要：

1. 專案擁有者先用 LINE 登入一次，讓 `users` 產生自己的文件。
2. Firebase 主控台 →「Firestore Database」→「資料」→ 根層「新增集合」，集合 ID `admins`（根層，不是在 users 底下）。
3. 文件 ID 用 `users` 裡自己的文件 ID，欄位：`lineSub`（string，同文件 ID）、`role`（string，`super_admin`）、`status`（string，`active`）、`grantedAt`（timestamp）、`grantedBy`（string，`manual-console`）。值不要加引號。
4. 根層建立 `system` 集合，文件 ID `bootstrap`，欄位 `completedAt`（timestamp）、`completedBySub`（string，自己的文件 ID）。
5. 回網站重新整理，身分顯示「超級管理員」。

## 7. Worker 記錄

封測期間用來查錯誤（D-056）。

- 位置：Cloudflare 主控台 →「Workers 和 Pages」→ `volunteer-flow-sync` → 上方「Observability」分頁（中文介面可能顯示為「可觀察性」）→ 事件／記錄。保留 7 天。
- 每個 API 請求一行，例如：`{"method":"POST","path":"/api/shifts/:id/register","status":409,"error":"SHIFT_FULL","ms":85}`。
- 常見代碼：`DB_QUOTA_EXCEEDED`（R36：Firestore 今天的免費額度用完，status 503，台灣下午 3～4 點自動恢復；見第 20 節）、`TOO_MANY_REQUESTS`／`TOO_MANY_REPORTS`（不用登入的入口次數太多，正常）、`SHIFT_FULL`／`TASK_FULL`（額滿，正常）、`SIGNUP_NOT_OPEN`、`SIGNUP_CLOSED`、`CANCEL_DEADLINE_PASSED`（時間限制，正常）、`BUSY_TRY_AGAIN`（同時太多人，重試即可；常出現再回報）、`LOGIN_REQUIRED`（未登入或登入過期）、`FORBIDDEN`（沒有權限）、`CONSENT_VERSION_CHANGED`（申請者填寫時個資告知剛改過，重新勾選即可）、`MEMBER_GATE_CLOSED`（R32：門禁關閉時沒有邀請的人想送出申請，正常）。被門禁擋下的登入不是 API 錯誤，記錄裡是 `/api/auth/line/callback` 回 302。
- 每週自動備份另寫記錄：`{"method":"CRON","path":"/cron/backup","status":200,"ms":…}`；失敗時 status 為 500 並附代碼（R24）。R37 起自動備份分批進行，週日 03:00～03:58 每 2 分鐘一行；同一天做完後其餘的排程不寫記錄。`status` 503 附 `BACKUP_TEMP_MISSING` 是「暫存片段還沒同步到這個機房」，下一次會再試，不用處理。
- 要處理的：status 500 以上，或代碼是 `UNCAUGHT`、結尾是 `_INTERNAL_ERROR`、`_FAILED`、`FIRESTORE_ERROR`、`DRIVE_STORAGE_FULL`、`DRIVE_REAUTH_REQUIRED`。把那一行（時間、path、status、error）貼給 Claude 即可，不需要截整個畫面。
- 抽查內容（每週一次）：隨機看幾行，`path` 只應有英文單字與 `:id`；不應出現 U 開頭的長串英數字（LINE sub）、`code=`、`state=`、姓名或 Email。發現就停止截圖並告訴 Claude。
- 記錄不含是誰操作；要追查人時在 Firebase 主控台看 `auditLogs`。
- **量測各 API 的耗時**（R23）：Cloudflare 主控台 →「Workers 和 Pages」→「Observability」（帳號層級的可觀察性頁面）→ Query Builder（查詢建立器）：
  1. 「Visualization」加 **Average**（平均）選欄位 `ms`，再加 **Count**（筆數）；
  2. 「Filter」加 `$metadata.service`（或 Worker 名稱）等於 `volunteer-flow-sync`，以及 `path` 存在；
  3. 「Group by」選 `path`；「Order by」選平均 `ms` 由大到小；
  4. 右上角時間範圍選改善前或改善後的時段，按「Run」。把表格的 path、平均、筆數抄進 [TEST_RECORD](TEST_RECORD.md) 第 5 節即可（不用截整個畫面）。欄位名稱以畫面顯示為準，找不到 `ms`、`path` 時，在欄位搜尋框輸入這兩個字。

## 8. 封測流程

約 5 位志工、約一週；管理員只有專案擁有者（D-054）。

### 8.1 開始前
1. 確認 R21～R25 已合併並部署成功、[TEST_RECORD](TEST_RECORD.md) 第 5～7 節實測通過；LINE Login Channel 為 Published（受邀志工不在 LINE 測試者名單內也要能登入）；在「網站設定」確認網站名稱、首頁文字、聯絡方式與個資告知是要給志工看的內容（第 13 節），之後封測期間不再修改，以免畫面變動影響測試判斷。
2. 「公告管理」新增置頂、志工限定公告，說明封測資料會在正式上線前清除，以及照片只上傳不含人物或個資的內容。範例：
   > 【封測說明】這一週是網站封測，登記、時數、上傳的照片都是測試資料，正式上線前會全部清除（志工資格會保留）。上傳照片請用風景等不含人物或個資的內容。遇到問題請按頁面最下方的「問題回報」，或在群組告訴我。
3. 建立模擬任務（名稱都加「【測試】」）：
   - **固定班次任務**：
     - 班次 A：封測第 2～3 天開始，名額 5——讓大家先登記，時間過後標出席、看時數。
     - 班次 B：名額 1——測額滿、候補、遞補。
     - 班次 C：3～4 天後開始——測開始前 24 小時內不能自行取消。
   - **彈性時段任務**：上班日上午、下午兩個時段（例如 08:30～12:00、13:30～17:00），合計名額 3，每個時段上限 1——測合計名額、時段上限、修改開始時間。
4. 建立臨時 LINE 群組；在任務管理用「LINE 宣傳（多個任務）」勾選兩個測試任務，複製貼到群組。
5. 請志工用 LINE 開連結（LINE 內建瀏覽器可用）→ 登入 → 送出志工申請；在「志工名冊」核准並填志工編號。

### 8.2 期間每天
- 選單「志工名冊」旁的數字：有待審核就處理。
- 選單「系統設定」旁的數字：看問題回報，依第 9 節 D 分類。
- 遞補、代排、取消登記、改開始時間後，在群組告知當事人（系統不會通知）。
- 班次開始後在名單標出席；看名冊、我的班表、報表三邊的時數是否一致。
- Worker 記錄有沒有 500 或 UNCAUGHT（第 7 節）。

### 8.3 每週
- 週日早上看一次「資料報表」頁的「系統紀錄與備份」：上次自動備份是凌晨 3 點左右、結果「成功」。選單「資料報表」旁出現「!」表示自動備份失敗，按「立即備份」補一份，並把失敗原因告訴 Claude。
- 「資料報表」→「立即同步」一次報表試算表。
- 抽查 Worker 記錄內容（第 7 節）。

## 9. 封測檢核表

### A 志工端（每位志工都要能自己完成）
- [ ] 用 LINE 內建瀏覽器登入
- [ ] 送出申請，核准後看到志工功能
- [ ] 登記固定班次，並在開始前 24 小時以前取消
- [ ] 登記彈性時段、選開始時間，再修改開始時間
- [ ] 額滿時加入候補
- [ ] 上傳照片與短影片，並在清單看到（依活動日期分組）；24 小時內可刪除自己誤傳的檔案
- [ ] 看到公告
- [ ] 在「我的班表」看到出席與時數
- [ ] 送出問題回報

### B 管理端
- [ ] 審核並填志工編號
- [ ] 建立固定與彈性任務（含批次）
- [ ] LINE 宣傳文的連結可以登記
- [ ] 遞補、代排、改開始時間；超級管理員在額滿班次超額代排（確認後加入、標「超 N」、補加名額後消失）
- [ ] 從「待處理」標出席（預設取最高時數，可改），標完後該班消失、選單數字減少
- [ ] 同步報表，且與網站一致
- [ ] 關閉封存與一鍵封存
- [ ] 處理問題回報
- [ ] 修改網站設定，並確認首頁、選單、個資告知正確顯示

### C 資料正確性（任一項不通過就不上線）
- [ ] 名額不超收：彈性時段合計、時段上限、固定班次
- [ ] 時數與出席次數在志工名冊、我的班表、報表三邊一致
- [ ] 志工看不到他人的資料、他人的照片清單與管理功能
- [ ] 上傳不遺失，中斷後可續傳

### D 回饋處理
- [ ] 每則意見都分成「上線前必修／上線後再改／不改」
- [ ] 必修項目已修正並重測

### 判斷原則
- A、C 全部通過，且 D 的必修項目處理完，就可以上線。
- 教過一次就會的操作問題不擋上線，但要加強說明（例如寫進置頂公告）。
- 資料錯誤、權限問題、上傳遺失一律擋上線。
- 無法判斷時把情況整理給 Claude。

## 10. 上線前清空

封測資料不保留（D-054）。依下列順序做，先在網站刪、再到 Firebase 刪，網站操作留下的紀錄才會一起清掉。

1. **網站**：
   - 「公告管理」：刪除所有公告（包含封測置頂公告）。
   - 「系統設定」→ 問題回報：逐筆刪除。
2. **雲端硬碟**：打開主資料夾（本站為「Volunteer Flow Sync 照片」）：
   - 把所有日期資料夾（YYYY-MM-DD，在主資料夾或「照片」裡）移到垃圾桶；**保留**「照片」資料夾本身。
   - 打開「系統紀錄與備份」，把封測期間的 JSON 備份檔（`備份-自動-…`、`備份-手動-…`）與「系統紀錄」試算表移到垃圾桶（它們含封測資料與個資）；**保留**資料夾本身。
   - **保留**主資料夾、「報表」資料夾與試算表「Volunteer Flow Sync 資料」。
   - 最後清空垃圾桶（備份含個資，不要留在垃圾桶）。
3. **Firebase 主控台** →「Firestore Database」→「資料」：點集合名稱 → 該欄上方的「⋮」→「刪除集合」→ 輸入集合 ID 確認。刪除：
   - `tasks`、`shifts`、`registrations`
   - `photoUploads`、`driveFolders`（與第 2 步同一次做）
   - `photoStats`（照片摘要的狀態，只有一份文件；R35）。刪除後下一次打開照片清單會自動重新計算，並清掉封測期間的日期摘要。也可以直接一併刪除 `photoDays`、`photoUserDays`、`photoUsers`
   - `auditLogs`
   - 建議一併刪除：`driveUploadSessions`（封測的上傳工作階段）、`issueReportLimits`（問題回報次數計數）、`_poc_` 開頭的測試集合、`invites`（封測期間的邀請連結，R32）、`batchJobs`（備份與同步的工作進度，R37；刪除後下一次會自動建立）
   - `system` 集合裡的 `backupStatus` 文件（封測期間的備份紀錄；點文件 →「⋮」→「刪除文件」）。`system` 的其他文件保留
   - **不要刪**：`users`、`volunteers`、`volunteerApplications`、`admins`、`system`（含網站設定）、`systemIntegrations`、`privacyNotices`（個資告知各版本全文，申請紀錄的同意版本要對得上）（封測志工的志工資格沿用到正式上線）
   - 選擇：`sessions`（登入紀錄，過期的不會自動刪除）。刪除後所有人要重新登入一次；不刪也沒關係。
   - 選擇：不是成員的帳號（例如實測用的家人帳號、以前登入過但沒申請的人）：在 `users` 集合依 `displayName` 找到該文件刪除。門禁關閉時他們本來就無法再登入。
4. **網站**：「資料報表」→「立即同步」一次，讓試算表也變成正式上線的起點；再到「系統紀錄與備份」按「立即備份」與「同步系統紀錄」，留下正式上線的第一份備份。
5. **檢查**：任務管理沒有任務；志工名冊的志工都在、出席與時數為 0；「我的班表」與上傳清單是空的；首頁沒有封測公告。

## 11. 上線檢查

- [ ] 第 9 節判斷可以上線，第 10 節清空完成。
- [ ] Cloudflare 上已刪除 `DEV_ENDPOINTS_ENABLED`、`DEV_API_TOKEN`（R33 起不再使用）；`https://<網站網址>/api/dev/firestore/health` 回 404。
- [ ] LINE Login Channel 為 Published。
- [ ] 「系統設定」的雲端硬碟顯示已連線。
- [ ] 「網站設定」：網站名稱、單位名稱、頁尾文字（例如拿掉「試營運」）、聯絡方式都是正式內容；個資告知為正式版本。
- [ ] Worker 記錄抽查沒有 LINE sub、登入參數或姓名（第 7 節）。
- [ ] [SECURITY](SECURITY.md) 第 12 節全部勾選。
- [ ] 全隊都已加入（志工名冊「啟用中」人數正確、沒有待審核的申請）後，照第 18 節關閉新成員門禁，並用一個不是成員的 LINE 帳號試登入，確認被擋下。
- [ ] 若改用正式網域：LINE Callback URL、Google OAuth 重新導向 URI、Cloudflare 的 `LINE_LOGIN_CALLBACK_URL` 與 `GOOGLE_OAUTH_CALLBACK_URL` 都要一起改，改完重測登入與雲端硬碟連線。
- [ ] （選擇）發一則正式上線公告。

## 12. 個人資料刪除要求

網站沒有刪除個人資料的功能（D-055）。收到志工要求時：

1. 先在網站處理：把他目前登記中或候補中的班次在名單上「取消登記」（直接刪資料庫的登記會讓班次人數不準）；在志工名冊「註銷志工資格」。
2. Firebase 主控台找出他的 LINE sub：`volunteerApplications` 依 `realName` 篩選，文件 ID 就是 LINE sub。
3. 刪除文件：`users/{sub}`、`volunteerApplications/{sub}`；`registrations`、`photoUploads`、`sessions`、`issueReports` 依 `volunteerSub`／`uploadedBy`／`userSub`／`reporterSub` 篩選後刪除。照片摘要（R35）：刪除 `photoUsers/{sub}`，以及 `photoUserDays` 裡 `sub` 等於他的文件；再刪除 `photoStats/summary`，下一次打開照片清單會重算日期的檔案數。
4. 雲端硬碟刪除檔名結尾是他識別碼的照片與影片。
5. 之後同步一次試算表與系統紀錄試算表，並按「立即備份」。舊的 JSON 備份檔仍含他的資料；自動、手動各只保留 4 份，最多約 4 週後全部被新的備份取代刪除。要立即刪除時，在「系統紀錄與備份」資料夾把舊的備份檔移到垃圾桶並清空（D-064）。

停止使用網站時，刪除整個 Firestore 資料庫、雲端硬碟主資料夾（含照片、試算表與備份）即可。

## 13. 網站設定

超級管理員選單的「網站設定」（D-058、D-059）。每個欄位下方顯示預設值；留空就用預設。

1. **品牌**：網站名稱（16 字）、副標或英文名稱（40 字，可勾「不顯示」）、單位名稱（30 字）、標誌字（1～2 字）。
2. **主題色**：點一組配色。森林綠是原本的配色。
3. **首頁**：導語、「第一次使用」說明、三個特色的標題與說明、頁尾文字、聯絡方式（電話、LINE 官方帳號、Email）。聯絡方式會**公開**顯示在首頁與每頁最下方，只填可以公開的內容。按「預覽首頁」可以先看效果（還沒儲存）。
4. **功能表名稱**：10 個分頁與 3 個群組的名稱（各 8 字）。分頁預設名稱一律 4 個字（R34 起「可登記班次」改為「任務清單」、「報表」改為「資料報表」，D-075）；之前在這裡改過的名稱不受影響。網站裡提到這些名稱的說明會跟著改，LINE 機器人的卡片、按鈕與快速回覆也會跟著改（R38，D-079；改過的我的班表、任務清單、上傳照片名稱也能在 LINE 當指令，預設名稱仍然有效）；本手冊與給志工的說明仍用預設名稱。
5. 前四區改好後按最下方的「**儲存網站設定**」。標紅色的欄位要先修正。儲存後你的畫面立即套用；其他人約 1 分鐘內更新（已開著的頁面重新整理後生效）。
6. **個資告知**：在編輯器修改後按「儲存並產生新版本」。每次儲存都會產生新版本（例如 `2026-12-06-v3`）並保留全文，可在下方「歷史版本」查看。已經同意的人不需要重新同意；但若要**增加蒐集的資料或改變用途**，可能需要請已同意的人重新同意，修改前先確認。「恢復預設文字」會把內建文字放回編輯器，儲存後同樣產生新版本。
7. 修改紀錄：頁面上方顯示最後修改的時間與人；每次儲存也寫入 auditLogs（`site_settings_update`、`privacy_notice_update`）。

注意：
- 瀏覽器分頁標題第一次開網站時會先顯示「Volunteer Flow Sync｜志工服務平台」，載入後換成設定的名稱；用 LINE 分享網址時的預覽標題目前固定是這個（之後再評估）。
- 本站的雲端硬碟主資料夾「Volunteer Flow Sync 照片」與試算表「Volunteer Flow Sync 資料」的名稱不跟著改；要改可以在雲端硬碟直接改名，不影響網站（D-063）。新單位第一次連線時建立的主資料夾用網站名稱命名。

## 14. 新單位建置（一個單位一套部署）

每個單位各自一套：網站（Cloudflare Worker）、資料庫（Firebase 專案）、LINE Login Channel、超級管理員的 Google 雲端硬碟。程式碼相同，不需要修改。

1. **原始碼**：把 GitHub repo 複製（fork 或匯入）到該單位的 GitHub 帳號。
2. **Firebase／Google Cloud**：建立新專案，照第 5 節建立 Firestore（Native、asia-east1、Rules 全部拒絕）、Worker 服務帳號與金鑰、啟用 Drive 與 Sheets API、OAuth 同意畫面與 OAuth 用戶端。
3. **LINE Developers**：建立 LINE Login Channel，Callback URL 為新網站的 `/api/auth/line/callback`，狀態改為 Published。
4. **Cloudflare**：照第 15 節建立該單位自己的 KV 命名空間，把 ID 換進 `wrangler.jsonc` 的 `kv_namespaces`（不要共用其他單位的 KV）。Workers 和 Pages → 建立 → 連接該單位的 GitHub repo，正式分支 `main`；Worker 名稱若不同，記得改 `wrangler.jsonc` 的 `name`。照第 4 節設定所有變數（Secret 全部重新產生，不要沿用其他單位的值）。
5. **第一位超級管理員**：照第 6 節在 Firebase 主控台建立。
6. **網站設定**：用超級管理員登入 →「網站設定」填網站名稱、單位名稱、標誌字、配色、首頁文字、聯絡方式；確認個資告知內容符合該單位（例如資料保存方式），儲存。
7. **雲端硬碟**：先完成第 6 步（主資料夾用網站名稱命名），再到「系統設定」→ 連線雲端硬碟（第 5 節）。主資料夾底下的「照片」「報表」「系統紀錄與備份」在第一次上傳、同步或備份時自動建立。到「報表」→「系統紀錄與備份」按一次「立即備份」，確認備份檔出現在雲端硬碟。
   - 每週自動備份的排程寫在 `wrangler.jsonc`（`triggers.crons`），部署後自動生效；在「Workers 和 Pages」→ Worker →「設定」→「觸發器」（Triggers）看得到 `*/2 19 * * 6`（R37 起，週日 03:00～03:58 台灣時間每 2 分鐘一次）。
8. （選用）LINE 機器人：照第 17 節在該單位的 LINE Login 同一個 provider 底下建立官方帳號，設定兩個祕密，邀進該單位的群組並綁定。
9. 新成員門禁預設開放（任何人可以登入申請）；成員都加入後照第 18 節關閉，之後用邀請連結加人。
10. 照 [TEST_RECORD](TEST_RECORD.md) 最新一節與第 11 節做一次上線檢查。

## 15. Workers KV（快取）

R23 起 Worker 用 KV 快取存取權杖與公開資料（D-062）。KV 只是快取：清空或故障都不會遺失資料，網站會自動改回直接查 Firestore，只是變慢。

**建立（每個單位一次）**
1. Cloudflare 主控台 →「儲存和資料庫」（Storage & databases）→「Workers KV」→「建立實例」（Create instance）。
2. 名稱填 `volunteer-flow-sync-cache`（其他單位可用自己的名稱），建立後複製清單中的「ID」。
3. 把 ID 寫進 `wrangler.jsonc` 的 `"kv_namespaces": [{ "binding": "VFS_CACHE", "id": "…" }]`（由 Claude 產生檔案、小G搬到分支）。ID 不是密碼。
4. 合併部署後，「Workers 和 Pages」→ `volunteer-flow-sync` →「設定」→「繫結」會看到 `VFS_CACHE`。**不要在主控台手動新增或刪除這個綁定**，從 GitHub 部署時會依 `wrangler.jsonc` 覆蓋。

本站目前的命名空間：`volunteer-flow-sync-cache`，ID `61f022f7c837467a8ebf0a1bfea73d03`（2026-12-05 建立）。

**免費額度**：每天讀取 10 萬次、寫入 1,000 次（另有清單與刪除次數），UTC 00:00（台灣早上 8 點）重置。本站寫入只發生在：權杖約每 50 分鐘一次、管理員修改網站設定或公告時、快取沒有資料時補一次；R36 起另有志工名冊的時數暫存（打開名冊每 10 分鐘最多 1 次，標出勤或取消登記每次 1 次刪除）；R37 起每份備份（自動或手動）分批暫存最多 30 次（鍵 `backup:v1:` 開頭，2 小時後自動刪除），仍遠低於額度。**備份需要 KV**：沒有 KV 或當天寫入額度用完時，備份會顯示「暫存空間（Workers KV）暫時無法使用」，隔天（台灣早上 8 點後）再備份即可。超過時 KV 操作會失敗，網站自動改回直接查 Firestore。用量在「Workers KV」→ 命名空間 →「指標」（Metrics）查看。

**需要時清除**：在命名空間的「KV 配對」（KV Pairs）刪除鍵即可，下次請求會重新取得。例如 Cloudflare 帳號成員異動後，可刪除 `gtoken:`、`drive-token:` 開頭的鍵。

**上線前清空（第 10 節）不用動 KV**；公告刪除時 KV 的對外公告清單會自動更新。

## 16. 系統紀錄與備份（R24、R37）

只有超級管理員看得到：選單「資料報表」→ 最下方「系統紀錄與備份」（D-064、D-078）。

**R37 起都是分批做**（D-078）：備份、「同步系統紀錄」與上方的「立即同步」（資料報表）都分成很多小步驟，避免單一請求超過免費方案的限制。工作進度存在 Firestore 的 `batchJobs` 集合（4 份文件），不要手動修改；備份的暫存片段放在 Workers KV（第 15 節），2 小時後自動刪除。

**自動備份**
- 每週日凌晨 3～4 點（台灣時間）分批自動備份一次：Cloudflare 排程 `*/2 19 * * 6`＝每週六 19:00～19:58 UTC 每 2 分鐘一次＝週日 03:00～03:58 台灣時間。每次讀一批暫存起來，讀完的下一次存成檔案（目前的資料量約 15 分鐘完成，03:14 左右）。
- 在「Workers 和 Pages」→ `volunteer-flow-sync` →「設定」→「觸發器」（Triggers）→「Cron 觸發器」看得到這個排程，下次執行時間以 UTC 顯示。不要在主控台手動修改，部署時會依 `wrangler.jsonc` 覆蓋。
- 進行中時「上次自動備份」旁顯示「本週的自動備份進行中」；結果顯示在「上次自動備份」。失敗時選單「資料報表」旁出現「!」，畫面顯示原因；按「立即備份」手動補一份後「!」消失。常見原因：
  - 雲端硬碟需要重新連線（到「系統設定」重新連線）、雲端硬碟空間已滿。
  - 暫存空間（Workers KV）暫時無法使用：KV 當天寫入額度用完（台灣早上 8 點重置），之後手動補一份。
  - 排程時間內沒有完成（`BACKUP_INCOMPLETE`）：Cloudflare 略過了部分排程，手動補一份即可；常發生再告訴 Claude。
  - 資料量超過分批備份的上限（`BACKUP_TOO_LARGE`，約 2 萬筆，或 1 小時內讀不完）：先手動備份，並告訴 Claude（處理方式是 R39 年度封存把舊資料移出，或評估付費方案）。

**手動備份**
- 按「立即備份」：網頁一步一步請伺服器讀下一批（畫面顯示讀到哪一類資料、已讀幾筆），最後存成一個檔案。備份中不要關閉頁面；中斷了重新按一次即可（不會留下不完整的檔案，暫存片段 2 小時後自動刪除）。
- 同時在兩個分頁按、或網路重送時，伺服器只算一次（畫面會自動再試）。

**同步系統紀錄、資料報表同步**
- 按鈕按下後，畫面顯示正在寫入哪一部分；完成前不要關閉頁面。中途關閉的話試算表會是一半的內容，再按一次就會清空網站的分頁重新寫入。
- 「系統紀錄」各資料分頁裡，較晚讀到的資料才有的欄位加在最右邊；第一列是完整的表頭。
- 「資料報表」的「登記紀錄」依班次開始時間排列、「照片上傳」依上傳時間排列（以前依文件 ID）。

**檔案**
- 位置：雲端硬碟主資料夾 →「系統紀錄與備份」。畫面上「開啟『系統紀錄與備份』資料夾」可直接打開。
- JSON 備份檔：`備份-自動-YYYY-MM-DD-HHMM.json`、`備份-手動-YYYY-MM-DD-HHMM.json`（台灣時間）。自動、手動各保留最近 4 份，更舊的自動永久刪除。
- 「系統紀錄」試算表：按「同步系統紀錄」才更新，每次整個覆寫（自己新增的分頁不動）。只供查看。
- 兩者都含所有人的個人資料，不要共用給別人。

**還原原則**（這輪沒有還原工具，需要還原時請 Claude 協助）
1. 還原一律以 JSON 備份檔為準；試算表的數字、時間已轉成方便閱讀的格式，不能用來還原。
2. 先決定要用哪一份備份（看檔名的日期時間），從雲端硬碟下載，**不要修改檔案內容**。
3. 檔案裡 `collections` 的每一筆是 `{ "id": 文件 ID, "fields": Firestore 原始欄位 }`，還原時寫回同名集合的同一個文件 ID；備份時間之後新增的文件不在檔案裡，要先決定保留或刪除。
4. 備份不含 sessions（所有人需要重新登入）、systemIntegrations（雲端硬碟要重新連線）、issueReportLimits、driveUploadSessions、batchJobs（工作進度，R37），也不含照片摘要（photoDays、photoUserDays、photoUsers、photoStats，R35）：還原 photoUploads 後刪除 `photoStats/summary`，下一次打開照片清單會重建。
5. R37 起的備份檔是分批讀取的：讀取期間（自動備份約 15 分鐘以上）有人操作時，前後讀到的資料可能差幾分鐘；`counts`（各類筆數）放在檔案最後。
6. 還原前先再手動備份一次目前的資料，以免還原錯了無法回頭。
7. 還原後檢查：志工名冊、任務與班次的名額、我的班表、報表同步。

## 17. LINE 機器人（R26、R28）

機器人只回覆、不主動發訊息（D-066）。設定一次即可；你的 Channel secret 與 access token 只貼到 Cloudflare，不要貼給任何人或截圖。

**A. 建立官方帳號（LINE Official Account Manager）**
1. 到 LINE Official Account Manager（manager.line.biz）→「建立帳號」，名稱例如「新店廠志工小幫手」。
2. 帳號建好後：「設定」→「Messaging API」→「啟用 Messaging API」→ 選擇 provider 時**一定要選 LINE 登入用的那個 provider（本站為 1654472396）**。這一步選了就不能改；選錯的話機器人認不出志工。
3. 「設定」→「帳號設定」→「功能切換」→「加入群組或多人聊天室」改為「接受邀請」。
4. 「設定」→「回應設定」：「聊天」關閉、「Webhook」開啟、「自動回應訊息」關閉、「加入好友的歡迎訊息」關閉（避免官方帳號自己亂回覆）。

**B. 取得兩個值並設定到 Cloudflare（LINE Developers）**
1. 到 LINE Developers（developers.line.biz）→ provider 1654472396 → 剛建立的 Messaging API channel。
2. 「Basic settings」→ 複製「Channel secret」。
3. 「Messaging API」分頁 → 最下方「Channel access token (long-lived)」→「Issue」→ 複製。
4. Cloudflare →「Workers 和 Pages」→ `volunteer-flow-sync` →「設定」→「變數和祕密」→「新增」：類型選「祕密」，名稱 `LINE_MESSAGING_CHANNEL_SECRET` 貼 Channel secret；再新增 `LINE_MESSAGING_ACCESS_TOKEN` 貼 access token → 部署。

**C. 設定 Webhook**
1. 網站「系統設定 → LINE 機器人」→「複製網址」（`https://<網站網址>/api/line/webhook`）。
2. LINE Developers → 該 channel →「Messaging API」分頁 →「Webhook settings」→「Webhook URL」貼上 →「Update」→「Verify」應顯示 Success；開啟「Use webhook」。
3. 回到網站按「重新檢查」，狀態應為「運作中」。

**D. 綁定群組**
1. 用手機 LINE 把官方帳號邀請進志工群組（一個群組同時只能有一個官方帳號；群組裡已經有其他官方帳號時要先移出）。
2. 超級管理員在群組傳 `/綁定群組`，機器人回覆「已綁定這個群組」。網站「系統設定 → LINE 機器人」會顯示群組名稱。
3. 管理員在群組傳 `/群組指令` 確認有回覆，卡片會列出所有群組指令。

**E. 一對一與個資**
- 志工加官方帳號好友後，傳「我的班表」「任務清單」「我的時數」「最新公告」「上傳照片」或「說明」，或點回覆下方的按鈕。非本隊成員只會收到「成員專用」的說明。
- R38 起「可登記班次」改名「任務清單」（內容不變：未來 14 天還能登記或候補的班次，D-079）。舊的「可登記班次」仍然有效，已經設定的圖文選單可以不改；要改的話照 G 把那一格的文字改成「任務清單」。
- 卡片標題、按鈕與回覆下方的按鈕，用「網站設定 → 功能表名稱」目前的分頁名稱。在網站設定改了我的班表、任務清單、上傳照片的名稱後，志工也可以傳新名稱；預設名稱永遠有效。
- 卡片上的「到網站登記」「找有缺額的班次」按鈕會開到網站「任務清單」的「有缺額」（網址 `/#gaps`，D-075）。
- 管理員私訊機器人傳 `/待辦` 看待處理數量、`/查志工 姓名或編號` 查某位志工。這兩個指令在群組裡不會回覆。
- 群組回覆會顯示已登記志工的姓名：建議到「網站設定 → 個資告知」補一句「排班資訊（含姓名）會在志工聯繫群組中由管理員查詢顯示」，儲存後會產生新版本。

**F. 異常**
- 狀態「需要設定 Webhook」：照 C 重新貼網址並開啟 Use webhook。
- 狀態「無法連線」：access token 錯誤或已重新發行，照 B 重新設定祕密。
- 機器人被移出群組：狀態顯示「已離開群組」，重新邀請後再傳一次 `/綁定群組`。
- 要換群組：先在網站按「解除綁定」，再到新群組傳 `/綁定群組`。
- Worker 記錄裡 `/api/line/webhook` 回 401 表示簽章不符（Channel secret 設錯，或有人偽造請求）。

**G. 指令一覽與圖文選單（R28，選用）**

| 在哪裡 | 誰 | 指令 |
|---|---|---|
| 綁定的群組 | 管理員 | `/今日班表` `/明日班表` `/本週班表` `/下週班表` `/缺額班次` `/群組指令`；超級管理員 `/綁定群組`（英文：`/today` `/tomorrow` `/weekList` `/nextWeek` `/open` `/adminHelp` `/bind`） |
| 一對一 | 志工與管理員 | 我的班表、任務清單（舊名稱「可登記班次」也可以）、我的時數、最新公告、上傳照片、功能選單（英文：`/my` `/shifts` `/hours` `/news` `/photo` `/help`）；網站設定改過的我的班表、任務清單、上傳照片名稱也可以 |
| 一對一 | 管理員 | `/待辦`（`/管理`、`/status`）、`/查志工 姓名或編號`（`/查 …`），以及上面的群組班表指令 |

圖文選單讓志工不用打字（不用改程式）：
1. LINE Official Account Manager →「聊天室相關」→「圖文選單」→「建立」。
2. 版型選 6 格（2 列 × 3 格），顯示期間設長一點，「選單列顯示文字」填「功能選單」，預設顯示選「顯示」。
3. 每一格的「動作」選「文字」，依序填：我的班表、任務清單、我的時數、最新公告、上傳照片、功能選單（文字要一字不差）。請用這些**預設名稱**：日後在網站設定改了分頁名稱也不用重設圖文選單（R38 以前設定的「可登記班次」仍然有效）。底圖上的字可以配合網站設定的名稱。
4. 上傳底圖（可在 Canva 用「LINE 圖文選單」範本做，2500 × 1686）→「儲存」。
5. 用手機打開官方帳號聊天室，點每一格確認都有回覆。

## 18. 新成員門禁與邀請連結（R32）

D-073。門禁預設**開放**：任何人用 LINE 登入都可以送出志工申請，由管理員審核（和以前一樣）。全隊加入後關閉門禁，之後新成員一律用一次性邀請連結加入。

**A. 關閉或重新開放門禁（超級管理員）**
1. 確認全隊都已加入：「志工名冊」→「啟用中」人數正確、「待審核」是 0；管理員都在「系統設定 → 管理員」裡。
2. 「系統設定」→「新成員門禁與邀請連結」→ 按「關閉新成員門禁」→ 確認。
3. 關閉後：首頁「第一次使用」改成「目前僅限本隊成員登入，新成員請向管理員索取邀請連結。」（網站設定裡原本的文字保留，重新開放後恢復）；只有管理員、志工、審核中的申請人和拿到邀請連結的人能登入。其他人登入會回到首頁看到「這個 LINE 帳號還不是本隊成員」，網站不會留下他的資料。
4. 用一個不是成員的 LINE 帳號（例如家人的）試登入，確認被擋下。
5. 要重新開放：同一處按「重新開放新成員申請」。

**B. 邀請新志工（管理員或超級管理員）**
1. 「志工名冊」最上方按「邀請新志工（一次性邀請連結）」展開（超級管理員也可以在「系統設定」做）。
2. 有效時間選 24、48 或 72 小時；「對象」填對方姓名（方便之後辨認，選填）→「產生志工邀請連結」。
3. 畫面出現連結和一段訊息，按「複製訊息」後貼到和對方的 LINE 一對一聊天傳給他。**連結只顯示這一次**，關閉後就看不到；沒複製到的話，在下方清單撤銷後重新產生即可。
4. 對方點連結 → 首頁顯示「您收到加入志工的邀請」→ 按「使用 LINE 登入」→ 在「申請成為志工」填真實姓名、勾選同意 → 按「送出並加入」，直接成為志工，不用審核（核准人會記成產生連結的管理員）。
5. 記得幫他填志工編號（志工名冊點一下就能改）。
6. 清單狀態：「未使用」（顯示到期時間）、「已登入，待送出申請」（對方已用連結登入，還沒送出申請；這時連結已綁定他，別人不能用）、「已使用」、「已撤銷」、「已過期」。未使用和待送出申請的可以按「撤銷」。

**C. 邀請管理員（超級管理員）**
1. 「系統設定」→「新成員門禁與邀請連結」→「邀請成為」選「管理員」，可填職稱 →「產生管理員邀請連結」。
2. 對方點連結用 LINE 登入後就是管理員（職稱照填的顯示）。他若也要當志工，另外給他一個志工連結，或請他自己申請（門禁開放時）。
3. 不用連結也可以：對方先用 LINE 登入一次（門禁關閉時要先給他連結），再在「系統設定 → 管理員」把他設為管理員（和以前一樣）。

**D. 注意**
- 連結只能給一個人用；請對方不要轉傳。給錯人或傳錯群組時，馬上撤銷。
- 打開連結、LINE 的連結預覽都不會用掉連結；完成 LINE 登入才算。已經是志工或管理員的人點連結，不會用掉它。
- 網站只存連結的雜湊，**看不到也找不回原本的連結**；這是設計如此，遺失就撤銷重發。
- 測試時請用另一個 LINE 帳號：管理員自己點志工連結，會把連結綁到自己（管理員可以用志工連結成為志工）。
- 邀請連結不放進 JSON 備份；上線前清空時 `invites` 集合可以一併刪除（第 10 節）。
- 每次產生、撤銷、使用與門禁開關都寫入操作紀錄（`invite_create`、`invite_revoke`、`invite_use`、`member_gate_close`、`member_gate_open`），系統紀錄試算表會顯示中文。

## 19. 更換金鑰與祕密（R33）

有人員異動、祕密可能外流（例如截圖沒遮），或每年一次時更換。Cloudflare 的祕密：「Workers 和 Pages」→ `volunteer-flow-sync` →「設定」→「變數和祕密」→ 該項目 →「編輯」→ 貼上新值 →「部署」。新值不要貼到任何對話或文件。

| 祕密 | 更換後的影響 | 步驟 |
|---|---|---|
| `GCP_SERVICE_ACCOUNT_JSON`（服務帳號金鑰） | 無感 | Google Cloud 主控台 →「IAM 與管理」→「服務帳戶」→ Worker 服務帳號 →「金鑰」→「新增金鑰」→ JSON，下載後把整個檔案內容貼到 Cloudflare 祕密並部署；確認網站正常後，回到同一頁把**舊金鑰刪除**，再刪除電腦裡下載的檔案 |
| `SESSION_HASH_SECRET` | 所有人被登出要重新登入；進行中的手動備份要重來；R36 起還沒用掉的邀請連結全部失效（要重新產生） | 產生新隨機值貼上 |
| `LINE_OAUTH_STATE_SECRET` | 當下正在登入（5 分鐘內）的人要重按一次登入 | 產生新隨機值貼上 |
| `LINE_LOGIN_CHANNEL_SECRET` | 無感 | LINE Developers → LINE Login channel →「Basic settings」→ Channel secret「Issue」，再貼到 Cloudflare |
| `LINE_MESSAGING_CHANNEL_SECRET`、`LINE_MESSAGING_ACCESS_TOKEN` | 更換期間機器人可能不回覆 | LINE Developers → Messaging API channel 重新發行，兩個都更新 |
| `GOOGLE_OAUTH_CLIENT_SECRET` | 換完要到「系統設定」重新連線雲端硬碟 | Google Cloud 主控台 →「API 和服務」→「憑證」→ OAuth 用戶端 → 新增密鑰，貼上後停用舊密鑰 |
| `DRIVE_TOKEN_ENCRYPTION_KEY` | 換完要重新連線雲端硬碟；上傳到一半的檔案要重新上傳 | 產生 32 bytes 隨機值的 base64 貼上，再到「系統設定」重新連線 |

每次更換後：登入網站、打開任務管理，確認正常；有用 LINE 機器人的話傳一次「我的班表」。

## 20. 讀取量與額度用完（R36）

D-077。Firestore 免費方案每天 5 萬次讀取、2 萬次寫入，太平洋時間午夜重置（台灣下午 4 點；美國夏令時間 3 月～11 月為下午 3 點）。

**A. R36 合併後會發生的事**
1. **所有人要重新登入一次**：登入 Cookie 改成有簽章的格式，舊的不再接受。打開網站會看到登入按鈕，按「使用 LINE 登入」即可。建議合併前在封測群組先說一聲。
2. **還沒用掉的邀請連結失效**：R36 以前產生、狀態還是「未使用」的邀請連結，對方打開會看到「這個邀請連結已失效」。到「志工名冊」或「系統設定」的邀請清單把它們撤銷，再重新產生、重新傳給對方。「已登入，待送出申請」「已使用」的不受影響。
3. 任務管理的「已關閉封存」「全部」按鈕在第一次按之前不顯示數字（按了才讀已封存任務）。
4. 志工名冊的出席次數與時數最多晚 10 分鐘更新（標出勤後立即清除暫存，通常打開就是新的）；志工「我的班表」的服務紀錄最多晚 10 分鐘，重新整理網頁會立即更新。

**B. 額度用完時**
- 網頁顯示「今天的資料庫使用量已達免費方案上限，暫時無法讀取資料，約台灣時間下午 3～4 點後恢復。」；LINE 一對一聊天回同樣的提示；Worker 記錄出現 `DB_QUOTA_EXCEEDED`（status 503）。
- 不用做任何事，時間到自動恢復。恢復後到 Firebase 主控台 →「Firestore Database」→「用量」（Usage）看是哪個時段讀取暴增，把時段和 Worker 記錄裡那段時間最多的 path 告訴 Claude。
- 若常常發生（例如活動前大家一直查班表），先把時段與 path 告訴 Claude 找原因；也可以考慮升級 Firebase 的 Blaze（用量計費）方案，超過免費額度的部分才計費（價格以 Firebase 官網為準），升級時一併設定預算提醒。

**C. 次數限制**
- 問題回報：同一網路位址每小時 5 筆、全站每天 200 筆（存在 Firestore）；另外每份 Worker 在記憶體擋下 10 分鐘內同一位址第 11 次、全部第 61 次（不讀資料庫）。
- 檢查邀請連結：同一位址 10 分鐘 30 次、全部 300 次（記憶體）。假的邀請碼與假的登入 Cookie 不讀資料庫。
- Cloudflare 的 Rate Limiting binding（`ratelimits`）沒有使用：官方文件沒寫免費方案能不能用，設定錯誤會讓部署失敗。之後若要用，先在 Cloudflare 主控台確認可用，再請 Claude 評估。

