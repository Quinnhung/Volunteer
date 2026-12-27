# 安全與權限規範（SECURITY）

- 更新日期：2026-12-11（R46）
- 本文件寫的是目前實作的安全規則。新功能必須符合本文件；要改規則時先在 [DECISIONS](DECISIONS.md) 記錄。

## 1. 原則

- 身分驗證與業務授權分開：LINE Login 只證明 LINE 身分，志工資格與管理員角色由 Firestore 資料決定。
- 前端只負責呈現；所有授權在 Cloudflare Worker 執行，每個請求重新確認 Session、角色與資源存取權。
- 預設拒絕。
- 不把任何 Secret、Token、私鑰、LINE UID 或個人資料放進 GitHub、前端程式或記錄。
- 重要管理行為與權限變更寫入 auditLogs。

## 2. LINE Login

- LINE Login v2.1 / OpenID Connect，Authorization Code Flow 加 PKCE S256。
- 每次登入產生獨立的 state、nonce 與 code_verifier，放在 HMAC 簽章、HttpOnly、Secure、SameSite=Lax、5 分鐘有效的 Cookie；callback 完成或失敗後清除。
- 後端以 Channel Secret 交換 authorization code，呼叫 LINE Verify ID Token API，檢查 issuer、audience（Channel ID）、nonce、subject 與期限。
- Access Token 與 ID Token 不回傳瀏覽器、不保存、不記錄。
- 以 OIDC `sub` 作為身分鍵；不信任瀏覽器傳來的 LINE UID、顯示名稱、角色或申請狀態。
- scope 只有 `openid profile`。
- LINE Login Channel 必須是 Published，否則只有 Channel 管理者與測試者能登入。
- 登入沒有密碼可猜，callback 必須同時通過簽章 Cookie、PKCE 與 ID Token 驗證才寫入資料庫，因此不另做登入速率限制（D-023）。
- 新成員門禁（R32，D-073）：關閉時，ID Token 驗證完成後、寫入任何資料前，從 Firestore 讀取門禁與此人的管理員、志工、申請文件（不用快取）；不是成員又沒有可用邀請的人導回 `/?login=closed`，不建立 Session、不寫 users 或任何紀錄。
- 邀請連結隨機碼從 `/api/auth/line/start?invite=` 帶入，與 state、nonce 一起放在上述簽章 Cookie 裡經過 LINE，callback 時才算出雜湊查邀請；格式不符的隨機碼直接忽略（當成一般登入）。R36：格式正確但簽章不符的邀請碼不查資料庫，直接告訴首頁「無效」（D-077）。

## 3. 角色與權限

| 角色 | 可以做 | 不能做 |
|---|---|---|
| 未登入 | 首頁、對外公開公告、送出問題回報 | 其他所有 API |
| 已登入、非志工 | 送出與查看自己的申請（門禁關閉時，沒有綁定邀請的人不能送出，R32） | 志工功能、志工限定公告、上傳 |
| 已核准志工（active） | 登記、取消、修改自己的登記；看自己的班表與出席（含自己的歷年服務紀錄，R40）；讀志工限定公告；上傳並看自己的上傳清單 | 看別人的登記、出席、上傳；任何管理 API |
| 管理員（admin） | 任務、班次、登記、出席、志工名冊（含個別志工的班次與出席）、申請審核、公告、報表、全部上傳紀錄、產生與撤銷志工邀請連結；補登開啟時整批補登服務紀錄（R39）；看已封存年度的摘要與個別志工的歷年服務紀錄（R40） | 管理員設定、雲端硬碟連線、問題回報清單、網站設定、新成員門禁、管理員邀請連結、補登開關、年度封存、從備份補回資料；變更超級管理員 |
| 超級管理員（super_admin） | 管理員的全部，加上指定／停用管理員與職稱、管理員邀請連結、新成員門禁開關、補登服務紀錄開關、年度封存（R40）、從備份補回資料（R44）、雲端硬碟連線、問題回報、網站設定與個資告知、額滿時超額代排 | 在網站變更自己或其他超級管理員的管理員身分 |

補充：
- 舊的停權志工（suspended）與被註銷志工資格的人（volunteers 文件已刪除）不能登記、讀志工限定公告或上傳；已有的登記不自動取消。
- 管理員停用（disabled）後立即失去權限。
- 註銷志工資格：任何管理員可註銷一般志工；任何人可取消自己的志工資格；不能註銷其他超級管理員（403 CANNOT_CHANGE_SUPER_ADMIN）。
- 職稱只影響顯示，不作為權限判斷。
- 第一位超級管理員只能在 Firebase 主控台建立；沒有任何公開 API 可以建立超級管理員或重新初始化。

## 4. Session 與 Cookie

- Cookie `__Host-vfs_session`：HttpOnly、Secure、SameSite=Lax、Path=/，不設 Domain。
- Session ID 為 32 bytes 密碼學安全亂數；Firestore 只存 HMAC 雜湊，不存原始值。
- R36（D-077）：Cookie 值為「Session ID＋.＋簽章」，簽章為 `HMAC-SHA256(SESSION_HASH_SECRET, "session-cookie:"+ID)` 前 16 bytes（以雜湊後比較，不洩漏比對時間）。沒有簽章或簽章不符的 Cookie 當作未登入，不讀資料庫；R36 以前的 Cookie 一律失效。
- 絕對期限 30 天、閒置 14 天；登出以 revokedAt 撤銷。
- 角色不存在 Session，每次請求重新查 Firestore。
- 所有寫入型 API 檢查 Origin 與 CSRF Token；CSRF Token 由 `SESSION_HASH_SECRET` 以不同用途標籤衍生。
- 網站與 API 同源部署，不開放 CORS。

## 5. API 與資料

- 前端不直接讀寫 Firestore；Security Rules 全部拒絕（內容記在 repo 根目錄的 `firestore.rules`，在 Firebase 主控台手動設定；2026-12-10 從外部確認未登入時讀寫都被拒絕，未啟用 Firebase Authentication，D-083）。Worker 服務帳號只有 `roles/datastore.user`，金鑰只在 Cloudflare Secret。
- 不接受前端指定的 role、isAdmin、approved、registeredCount 等敏感值。
- ID 與查詢參數以格式白名單檢查，不合格的值直接忽略或拒絕；列表 API 有筆數上限（上傳清單每次讀一個日期，最多 1,000 筆；日期格式不符回 400 INVALID_DATE）。
- 錯誤回應只回大寫錯誤代碼（例如 SHIFT_FULL），不回資料庫路徑、Token 或內部設定；未預期的例外回 `500 INTERNAL_ERROR`。Firestore 每日免費額度用完時回 `503 DB_QUOTA_EXCEEDED`（只附重置時間，R36）。
- 名額相關寫入一律在 transaction 中完成；管理員修改以 Firestore `updateTime` 作為前置條件。
- 先檢查別的文件、再寫入的地方，用一份「版本」文件保護同時修改（R42，D-083）：改志工編號一起寫 `system/volunteerCodeLock`；新增班次、彈性時段或改開始時間一起寫任務的 `shiftsChangedAt`；所有改變時段登記的操作都寫時段文件，管理員改時段時間時比對時段的更新時間。版本不同就重讀重做，最多 3 次（之後回 `VOLUNTEER_CHANGED`／`TASK_CHANGED`／`SHIFT_CHANGED`）。
- 請求內容大小（R42，D-083）：`/api/` 的請求先看 Content-Length，超過上限回 413 `PAYLOAD_TOO_LARGE`，在讀資料庫與檢查登入之前；沒有 Content-Length 的讀到上限就停（`worker/body.ts`）。上限：不用登入的問題回報與邀請檢查 16 KB、LINE webhook 1 MB、照片影片分段 8 MiB、其他 JSON 256 KB。
- LINE sub 與真實姓名只提供給有權限的管理員介面；問題回報者與照片上傳者的 LINE sub 不回傳前端。
- 不需登入的 API 只有五個：
  - `GET /api/public/announcements`：只回已發布且對外公開的公告（最多 10 則，不含管理欄位）。
  - `GET /api/public/site`：只回網站設定中顯示用的文字與配色（預設值已補上），以及新成員門禁是否關閉（R32，首頁要顯示對應文字），不含修改人、時間、個資告知或任何其他設定值。聯絡方式本來就是公開資料，設定頁提醒只填可以公開的內容（D-058）。
  - `GET /api/public/manifest`（R62，D-103）：安裝到手機或電腦用的名稱、說明與圖示位置（來自網站設定的網站名稱與副標），沒有其他內容。
  - `POST /api/invites/check`（R32）：檢查 Origin；只回邀請連結的狀態（可用、已綁定、已使用、已撤銷、已過期、無效）、角色與到期時間，不回對象、產生者或 LINE 識別碼，也不會用掉連結。R36（D-077）：邀請碼加簽章，假的不讀資料庫直接回「無效」；同一網路位址 10 分鐘最多 30 次、每份 Worker 全部 300 次，超過回 429 TOO_MANY_REQUESTS（記憶體計數，不存網路位址）。
  - `POST /api/issue-reports`：檢查 Origin、隱藏誘捕欄位、長度與類型白名單；同一網路位址每小時最多 5 筆、全站每天最多 200 筆；網路位址只以 HMAC 雜湊存在計數文件。R36：讀計數文件前先在記憶體擋下灌量（同一位址 10 分鐘 10 次、每份 Worker 全部 60 次），不存網路位址（D-077）。
- `GET /api/health`、`/api/auth/line/config` 只回傳服務名稱與是否已設定，不含任何設定值。
- Phase 0 的測試端點 `/api/dev/*` 與設定檢查端點 `/api/auth/line/diagnostics` 已在 R33 移除（D-074），一律回一般 404。
- 公告與個資告知的 HTML 以白名單清理（只留基本排版標籤與 http／https／mailto 連結，移除其他屬性與 script、style、iframe 等），存檔與讀取時各清理一次（D-044、D-059）。
- 網站設定的文字一律以純文字顯示（React 自動跳脫），不會被當成 HTML；每個欄位有字數與格式檢查（電話、LINE 官方帳號只接受 @ID 或 lin.ee／line.me 網址、Email），不能有控制字元（D-058）。

## 6. 靜態頁面安全標頭

`public/_headers` 對所有靜態頁面加上 Content-Security-Policy（只允許本站程式、本站與 Google Fonts 的樣式與字型，不允許行內 script 與 style，禁止被嵌入框架）、X-Frame-Options、X-Content-Type-Options、Referrer-Policy、Permissions-Policy、Strict-Transport-Security。API 回應自行設定 `no-store` 與 `nosniff`（D-022）。

## 7. Google Drive 與試算表

- Google OAuth 採伺服器端 Web Application flow，同意畫面為 Internal；scope 為 `openid email drive.file`（只能存取本系統建立的檔案）。
- 只接受 `DRIVE_OWNER_EMAIL` 指定的帳號（超級管理員的 Google 帳號）完成連線；授權使用 HMAC 簽章 state Cookie（10 分鐘）與 PKCE S256，並綁定發起者的 Session。
- Refresh Token 以 AES-256-GCM 加密存在 Firestore，金鑰為 `DRIVE_TOKEN_ENCRYPTION_KEY`；Access Token 只在 Worker 記憶體使用。Refresh Token 失效時改為 reauth_required，停止上傳並提示重新連線。
- Drive 上傳工作階段網址以 AES-256-GCM 加密保存（與 Refresh Token 使用不同的 AAD），不傳給瀏覽器。
- 上傳前檢查檔案大小、類型與檔頭，不只相信瀏覽器提供的 MIME type；上傳工作階段只有建立者本人可續傳與取消。
- 刪除上傳的檔案（DELETE /api/photos/files/{id}，CSRF＋同源）：志工只能刪自己的、且在上傳後 7 天（168 小時）內（時間以伺服器記錄的上傳完成時間計算；R49 前為 24 小時，D-091）；別人的檔案對志工一律回 404，不透露是否存在。管理員可刪任何檔案。雲端檔案只移到垃圾桶不永久刪除，寫入 auditLogs（photo_delete）。建立日期資料夾（POST /api/photos/folders）的權限與上傳相同。
- 照片清單（R35）：`GET /api/photos/mine`（R49 起：我最近 7 天上傳的檔案，依活動日期分組）與 `/api/photos/mine/day?date=`（我某一天 7 天內上傳的檔案）限可上傳的人，只回自己的；`GET /api/admin/photos`（全部日期與上傳者）與 `/api/admin/photos/day?date=&uploader=` 限管理員。上傳者以 LINE sub 雜湊後的 16 碼代號（uploaderKey）表示，回應不含 LINE sub、Drive 資料夾 ID 或上傳工作階段網址。
- 超額代排（R31，D-072）：POST /api/admin/shifts/{id}/assign 帶 allowOverCapacity 時，後端檢查呼叫者為超級管理員，否則回 403 OVER_CAPACITY_SUPER_ONLY；名額檢查與計數更新都在同一個 Firestore 交易中，同時多筆超額代排不會算錯。超額期間遞補由後端拒絕（OVER_CAPACITY）。每次超額代排寫 auditLogs（registration_assign_over）。
- 跨裝置縮圖（R49，D-091）：`POST /api/photos/mine/thumbs`（CSRF＋同源，限可上傳的人）只收本人的 240 像素縮圖：日期格式、上傳紀錄編號 20 碼英數、`data:image/jpeg;base64,` 開頭且其後只有 base64 字元、每張最多 40,000 字元、每次最多 12 張、請求內容最多 256 KB；存在 KV 鍵 `thumbs:v1:{LINE sub 雜湊}:{日期}`（每人自己的鍵，別人讀不到），7 天到期、每人每天最多 200 張。`GET /api/photos/mine/thumbs?date=` 只讀自己的鍵。每人每 10 分鐘最多 120 次寫入（Worker 記憶體計數）。
- 雲端硬碟小預覽（R51，D-093）：`GET /api/photos/mine/drive-thumbs?date=&ids=`（限可上傳的人）一次最多 16 個上傳紀錄編號，只處理本人 7 天內的上傳（其他的忽略）；Worker 以超級管理員的 Drive 連線列出那個日期資料夾一次取得 `thumbnailLink`（沒記資料夾的才單獨讀），只對 `https://*.googleusercontent.com` 帶權杖抓 `=s240`、每張最多 200 KB、只收 JPEG／PNG／WebP，以 `data:` 回傳（不回雲端硬碟網址或 ID），JPEG 的另合併進本人的 KV 縮圖鍵；每人每 10 分鐘最多 60 次。
- 雲端硬碟預覽（R49）：`GET /api/photos/files/{id}/preview` 限本人 7 天內的上傳（管理員不限；別人的對志工回 404）；Worker 讀 `thumbnailLink`，只在網址為 `https://*.googleusercontent.com` 時才帶超級管理員的 Drive 權杖抓取（其他網址不抓，回 202），尺寸固定 `=s800`、最多 1.5 MB、只接受 JPEG／PNG／WebP，回應為圖片本身（`private, no-store`、`nosniff`），不含雲端硬碟網址或權杖；每人每 10 分鐘最多 120 次。
- Drive 檔名與檔案說明只寫姓名、識別碼與原始檔名，不寫 LINE sub。
- Apps Script 從 repo 更新（R59，D-100）：`tools/gas/RepoSync.gs` 在超級管理員自己的 Apps Script 專案裡執行，只「讀」GitHub 公開的檔案（commit API 與 raw），以自己的權杖呼叫 Apps Script API 改寫**自己這個專案**；沒有任何 Google 憑證放到 GitHub。只套用檢查時記下的 commit（內容雜湊不同就停止），更新前先建立版本備份，可用 `restoreLastBackup` 退回；清單路徑限 `tools/gas/` 底下（R59 版限 `gas/`）、檔名限英數。能合併到 main 的人提供的程式，會在擁有者按下 `applyRepoUpdate` 後以擁有者的權限執行，所以更新前請看記錄的差異。
- 照片加浮水印（R50，D-092）：裁切與加日期由超級管理員帳號的 Apps Script 網頁應用程式做（執行身分為擁有者、存取權「所有人」，所以**密鑰是唯一的保護**）。Worker 以 `GAS_WATERMARK_URL`（必須是 `https://script.google.com/macros/s/…/exec`）與 `GAS_WATERMARK_WEBHOOK_TOKEN`（Secret）呼叫：只用 POST、密鑰放在 JSON 內容（不放網址）、等待最多 110 秒；網頁只呼叫 `/api/admin/watermark/*`（所有管理員；POST 要 CSRF＋同源；每人每 10 分鐘 60 次），看不到網址與密鑰。指定資料夾只接受 Apps Script 剛列出的資料夾 ID（暫存在 KV `watermark:folders:v1` 10 分鐘）；Apps Script 也只處理「照片」資料夾底下兩層內的資料夾。Apps Script 端：密鑰設在指令碼屬性（repo 的 `tools/gas/photo-watermark/VFS_Jpgwm_Config.gs` 不含 ID 與密鑰），沒設定時拒絕所有網頁呼叫，以固定時間比對；不接受 GET 與網址參數；錯誤不回傳程式細節；回應不是 JSON 時 Worker 統一回 `WATERMARK_BAD_RESPONSE`，不轉傳內容。
- 試算表寫入使用 USER_ENTERED，以 `=`、`+`、`-`、`@` 開頭的文字前面加單引號，避免被當成公式。試算表在超級管理員的雲端硬碟，其他人需手動共用。

## 8. Audit Log

以下操作寫入 auditLogs（action 值）：

| 類別 | action |
|---|---|
| 志工申請 | application_submit、application_approve、application_reject |
| 管理員 | admin_grant、admin_revoke、admin_title |
| 志工名冊 | volunteer_rename、volunteer_code、volunteer_revoke、volunteer_suspend、volunteer_restore |
| 任務 | task_create、task_update、task_copy、task_delete、task_archive |
| 班次 | shift_create、shift_batch_create、shift_update、shift_delete |
| 登記與出席 | registration_assign、registration_assign_over（超額代排，只限超級管理員；記錄超額幾人）、registration_promote、registration_admin_cancel、registration_start_change、attendance_mark |
| 公告 | announcement_create、announcement_update、announcement_delete |
| 問題回報 | issue_report_status、issue_report_delete |
| 外部服務 | drive_connect、sheets_sync（匯出資料報表）、duty_record_export（匯出志工執勤紀錄表，R47） |
| 系統紀錄與備份 | system_log_sync、backup_manual（自動備份不寫 auditLogs，結果記在 system/backupStatus） |
| LINE 機器人 | line_group_bind（操作人為在群組傳指令的超級管理員）、line_group_unbind |
| 照片與影片 | photo_delete（記錄檔名與活動日期，因為上傳紀錄已刪除）、photo_watermark（照片加浮水印，R50：資料夾與加水印、移除、失敗的張數；沒有變動時不寫） |
| 網站設定 | site_settings_update、privacy_notice_update |
| 新成員門禁與邀請連結 | invite_create、invite_revoke、invite_use（操作人為加入的人；對象記角色與備註）、member_gate_close、member_gate_open |
| 補登服務紀錄 | backfill_open、backfill_close（只限超級管理員）、service_import（每次送出記一筆，對象記新增幾人次與時數） |
| 年度封存 | annual_archive_build、annual_archive_confirm、annual_archive_done、annual_archive_cancel（只限超級管理員；對象為 archiveYears/{年}） |
| 從備份補回 | restore_missing（只限超級管理員；每一批有寫入就記一筆，對象記資料類別、補回幾筆與備份時間，不記姓名） |

只記操作者、操作類型、對象與時間；不記真實姓名、Token 或個人資料內容。系統紀錄試算表把這些代碼對應成中文（D-064）。

## 9. Worker 記錄（Cloudflare Workers Logs）

- `wrangler.jsonc` 開啟 Workers Logs，但關閉 Cloudflare 的 invocation log 與 traces，並開啟 `redact_query_string`（D-056）。原因：invocation log 會記錄完整網址與標頭，而管理員 API 的網址含 LINE sub、登入回傳網址含一次性授權碼；traces 會記錄對 Firestore 與 Google Drive 的請求網址。
- Worker 對每個 `/api/` 請求只寫一行：method、path（ID 一律換成 `:id`）、status、錯誤代碼、ms（`worker/requestLog.ts`）。不寫查詢字串、標頭、Cookie、請求內容、姓名或 LINE sub。
- 未預期的例外只記錄為 UNCAUGHT，不記錯誤訊息。
- 程式中不得另外使用 console 輸出個人資料、Token、Session、Drive 網址或錯誤物件；新增記錄時須符合本節。

## 9a. Workers KV 快取

- KV（綁定 `VFS_CACHE`）只放：Firestore 與 Google Drive 的存取權杖（比實際到期早約 10 分鐘失效）、公開的網站設定與對外公告（D-062），以及志工名冊的出席次數與時數（10 分鐘，以 LINE sub 的 SHA-256 前 16 碼對應，R36，D-077；R41 起鍵 `roster-totals:v2`，每人 5 個數字：執勤次數與服務時數、增能課程次數與訓練時數、活動次數，仍不含 LINE sub 與姓名，D-082）。R46 起另放登入後看到的公告清單（鍵 `members:news:v1`，置頂與最新的 50 則已發布公告，含「志工限定」的公告內容；不含 LINE sub，D-088）：只有登入的志工與管理員的 API 會讀它，管理員修改公告時更新。R49 起另放上傳者自己照片的 240 像素小縮圖（鍵 `thumbs:v1:{LINE sub 雜湊}:{日期}`，7 天到期，D-091）：只有本人的 API 會讀它；Cloudflare 帳號成員在 KV 頁面看得到這些縮圖（照片內容），和備份片段一樣要求帳號成員少。不放 refresh token、Session、權限、名額或班表。
- **例外：分批備份的暫存片段**（R37，D-078，鍵 `backup:v1:` 開頭）是備份檔的一段，**含個人資料**（姓名、LINE sub、登記、出席、問題回報內容等，和備份檔相同），2 小時後自動刪除；備份完成後不再讀取。年度封存的暫存片段（R40，D-081，鍵 `archive:v1:` 開頭）同樣含個人資料，8 小時後自動刪除。Cloudflare 帳號成員在 KV 頁面看得到這些片段，所以 Cloudflare 帳號成員要和超級管理員一樣少。片段不出現在 API 回應或記錄；鍵名只有工作代號、序號與亂數。
- 權杖存在 KV，Cloudflare 帳號的成員看得到；權杖 1 小時內失效。Cloudflare 帳號成員要盡量少，成員異動時可在 KV 刪除 `gtoken:`、`drive-token:` 開頭的鍵（下次請求會重新取得）。
- 權杖不出現在 API 回應、Worker 記錄或錯誤訊息（r23 模擬測試檢查）。
- KV 讀寫失敗時改回直接查 Firestore 或向 Google 取得，不影響權限檢查。
- 權限不快取：管理員停用、志工註銷、登出在下一個請求立即生效。
- 網頁端的資料暫存只在當下網頁的記憶體，不寫到手機；登出、換帳號、角色改變時清除（D-061）。
- 例外（D-090）：上傳者自己照片的縮圖與放大圖（長邊 240／800 像素的 JPEG）存在手機瀏覽器的 IndexedDB `vfs-thumbs`，鍵是上傳紀錄編號，最多 7 天、300 張，由瀏覽器製作、不經過伺服器。只在「我上傳的檔案」以本人清單的編號對照顯示，別人在同一支手機登入對不到；登出不清除（專案擁有者決定）。個資告知寫明「縮圖暫存在您的手機，最多 7 天」。上傳續傳的編號（localStorage `vfs_upload:`，R33）照舊。

## 9b. 系統紀錄與備份（R24）

- 備份檔與系統紀錄試算表包含所有人的個人資料（姓名、LINE 名稱、登記、出席、問題回報內容），只存在超級管理員的雲端硬碟「系統紀錄與備份」資料夾，**不要共用給其他人**。
- 只有超級管理員能看到與操作：API `/api/admin/backup/*` 對一般管理員、志工、未登入一律 403／401；POST 需要 CSRF 與同源。
- 不備份、不匯出授權相關資料：sessions、systemIntegrations（加密的 Refresh Token）、issueReportLimits（網路位址雜湊）、driveUploadSessions（加密的上傳網址）。r24 測試檢查備份檔不含權杖與加密授權。
- R37 起備份、系統紀錄試算表、資料報表同步都分批進行（D-078）：讀到的資料只在伺服器（KV 片段、Firestore `batchJobs` 進度），不經過瀏覽器，瀏覽器只送工作代號；工作一小時內有效、只限開始的那位管理員（備份與系統紀錄限超級管理員）。進度以 Firestore updateTime 為前置條件更新，同時送出的步驟只有一個算數。取代 R24 手動備份「每頁簽章後送回瀏覽器」的做法。
- `batchJobs` 的進度文件可能含同步需要的名稱對照（姓名、志工編號、任務名稱）：系統紀錄與報表同步完成或出錯時刪除，中途關閉頁面的留到下一次同步時被取代。不備份、不匯出。
- 排程的記錄只寫一行（`{"method":"CRON","path":"/cron/backup","status":…,"error":…}`），不含姓名、LINE sub 或檔案內容。
- 舊備份自動刪除是永久刪除；收到刪除個人資料要求時，最多約 4 週後所有含該資料的備份都會被取代刪除。

## 9c. LINE 機器人（R26）

- `/api/line/webhook` 是公開入口：每個請求都驗證 `X-Line-Signature`（以 Channel secret 計算的 HMAC-SHA256，固定時間比對）；沒有簽章或不符回 401，不處理內容。兩個祕密沒有設定時回 503。
- 機器人只回覆（Reply API），不主動推播；回覆前在 Firestore 確認發言者：群組只認已綁定的群組＋啟用中的管理員，一對一只認啟用中的志工或管理員；其他人只收到歡迎卡片（說明此帳號提供本隊成員使用，R45 起的用詞，D-086），不會看到任何班表或姓名。群組裡不是群組指令的訊息（聊天、貼圖、照片）在讀資料庫或 KV 之前就略過（R46，D-088）。
- 綁定群組限超級管理員在群組裡傳指令；解除綁定限網站的超級管理員（CSRF＋同源）。都寫入 auditLogs。
- Channel secret 與 Channel access token 只存在 Cloudflare 祕密，不寫入 Firestore、回應或記錄。請求記錄只有路徑與狀態，不含使用者 ID、群組 ID、訊息內容或 reply token。
- 群組回覆會顯示已登記志工的姓名；群組成員由管理員在 LINE 管理，網站管不到。
- R28（D-069）：`/待辦` 與 `/查志工` 只在一對一聊天回覆啟用中的管理員；在群組裡一律不回，志工傳這兩個指令只收到功能選單。`/待辦` 裡的問題回報與備份狀態只給超級管理員。機器人的數字沿用網站的同一套計算（我的時數＝我的服務紀錄、查志工的累計＝志工名冊）。記錄不含查詢的姓名或編號。

## 9e. 補登服務紀錄（R39）

- 開關在 `system/serviceImport`，平常關閉；只有超級管理員能開關（POST /api/admin/backfill/switch，Origin 與 CSRF 檢查，寫操作紀錄）。關閉時名冊對照與補登 API 一律 403 `BACKFILL_DISABLED`，每次送出都在伺服器重讀開關。
- 補登只限管理員（POST /api/admin/backfill/rows，Origin 與 CSRF）。貼上的內容只在瀏覽器解析與對照，送到伺服器的是 LINE sub、日期、時間、活動名稱、地點與時數；伺服器重新檢查格式、範圍（時數 1～8、已開始、每次最多 40 個班次與 150 人次）與志工是否在名冊，只新增不覆蓋（已有的登記略過）。
- 名冊對照 API（GET /api/admin/backfill/people）回傳志工的 LINE sub、姓名、編號與狀態，只限管理員且補登開啟時；資料和志工名冊相同。
- 不寫 Worker 記錄以外的內容；操作紀錄只記新增幾人次與時數，不記姓名。

## 9f. 年度封存（R40）

- 封存（POST /api/admin/archive/start、step、confirm、cancel）只限超級管理員，Origin 與 CSRF 檢查。第一段只有開始的人能繼續；第二段（確認後的寫入與刪除）任何超級管理員都能繼續，不能取消。
- 確認之前不改動網站資料；確認時伺服器再檢查工作仍是「封存檔已完成」且在 24 小時內（`ARCHIVE_EXPIRED`），並以 batchJobs 的 updateTime 前置條件避免兩個請求同時做同一步。
- 年度摘要（GET /api/admin/archive、/api/admin/archive/years/{年}）只限管理員；內容有出席者姓名與時數，不含 LINE sub。志工的歷年服務紀錄（GET /api/shifts/history）只回自己的一份；R57 的「已看過異動提示」（POST /api/shifts/changes/seen）需要 CSRF 與 Origin，只能清自己的登記（文件 ID 由登入者的 LINE sub 組成，送別人的班次 ID 只會找不到），一次最多 50 個、每人 10 分鐘 30 次；管理員看個別志工的（GET /api/admin/volunteers/{sub}/history）。
- 封存檔（JSON 與試算表）在超級管理員的雲端硬碟「年度封存」資料夾，含個人資料（含 LINE sub），和備份檔一樣不要共用；試算表的文字以 `'` 開頭避免公式。照片檔案不刪除。
- KV 暫存片段見第 9a 節；`batchJobs/annualArchive` 進行中時有姓名與出席明細，只在伺服器使用，API 只回筆數與待處理清單（任務名稱、日期，不含姓名）。
- R41：`GET /api/admin/backup/status`（只限超級管理員）多回 driveStatus（雲端硬碟連線狀態的代碼）與 archive（等待中的年度封存：年份與「未完成／待確認」），只用來在折疊的標題旁提示；不含帳號、資料夾 ID 或姓名（D-082）。

## 9g. 從備份補回資料（R44）

- 只限超級管理員（`POST /api/admin/restore/batch`，Origin 與 CSRF 檢查）；一般管理員、志工 403，未登入 401（D-085）。
- 備份檔由超級管理員在自己的電腦選擇，**只在瀏覽器裡讀取**；送到伺服器的是一批一批的文件（每批最多 300 筆、2 MiB），伺服器不儲存檔案、不放 KV、不寫記錄。
- 只接受備份的 16 類資料（sessions、systemIntegrations 等不在備份裡的一律拒絕），`system/backupStatus` 與 `system/rosterIndex` 不寫入；文件 ID 與每個欄位值都檢查（Firestore 的值類型、reference 只能指向本專案），不符就整批拒絕。
- 只新增目前沒有的文件（`currentDocument.exists=false`），**不修改、不刪除**任何現有文件；同時送出的兩批只有一批寫入。補回的志工、管理員文件會恢復原本的資格，頁面在確認前提醒。
- 回應只有文件 ID 與筆數，不含欄位內容。

## 9d. 新成員門禁與邀請連結（R32）

- 門禁開關只限超級管理員（`POST /api/admin/site-settings/member-gate`，CSRF＋同源）；登入判斷見第 2 節。關門前已登入的非成員，Session 仍有效到期滿，但送出申請會被擋（MEMBER_GATE_CLOSED）。
- 邀請連結隨機碼為 32 位元組密碼學安全亂數，只在產生的那次回應給產生者；Firestore 只存 SHA-256（作為文件 ID），請求記錄只有路徑（不含查詢字串），所以資料庫與記錄都看不到隨機碼。首頁讀到連結後立即從網址列移除，存在該分頁的 sessionStorage 直到登入。
- 產生、撤銷：志工邀請限管理員與超級管理員，管理員邀請限超級管理員（後端檢查，非超級管理員回 403 INVITE_ADMIN_SUPER_ONLY）；都要 CSRF＋同源，寫入 auditLogs。
- 使用：只有完成 LINE 登入才算使用；打開連結、首頁檢查、LINE 連結預覽都不會用掉。綁定、使用、授予管理員與建立 Session 在同一次寫入，邀請以 `updateTime` 為前置條件，同一連結只會有一人成功。志工連結綁定後只有該 LINE 帳號能用；撤銷後立即失效（已綁定的人送出申請改回需要審核，門禁關閉時則被擋）。
- 清單 API 回傳對象備註、狀態、產生者與使用者姓名，不回傳隨機碼或 LINE 識別碼；一般管理員只看得到志工邀請。

## 10. 環境變數與機密

只列名稱，實際值由 Cloudflare 設定，清單與類型見 [操作手冊](OPERATIONS.md)：

`LINE_LOGIN_CHANNEL_ID`、`LINE_LOGIN_CHANNEL_SECRET`、`LINE_LOGIN_CALLBACK_URL`、`LINE_OAUTH_STATE_SECRET`、`SESSION_HASH_SECRET`、`GCP_SERVICE_ACCOUNT_JSON`、`GOOGLE_OAUTH_CLIENT_ID`、`GOOGLE_OAUTH_CLIENT_SECRET`、`GOOGLE_OAUTH_CALLBACK_URL`、`DRIVE_TOKEN_ENCRYPTION_KEY`、`DRIVE_OWNER_EMAIL`、`LINE_MESSAGING_CHANNEL_SECRET`、`LINE_MESSAGING_ACCESS_TOKEN`、`GAS_WATERMARK_URL`、`GAS_WATERMARK_WEBHOOK_TOKEN`（R50）

R33 起程式不再讀 `DEV_ENDPOINTS_ENABLED`、`DEV_API_TOKEN`，Cloudflare 上的這兩個變數可以刪除。更換金鑰的步驟與影響見操作手冊第 19 節。

各 Secret 使用獨立隨機值，不得共用。GitHub 只保存 `.env.example` 的空值範本。截圖或貼到對話前要遮住所有 Secret。

## 11. 個人資料

- 申請頁的個資告知說明蒐集的資料、用途、存放處、保存期限與查詢更正刪除方式；必須勾選同意，系統記錄同意版本與時間（D-055）。告知由超級管理員在網站設定修改，每次修改產生新版本並保留全文；申請者送出的版本和目前版本不同時要先看新版本（D-059）。
- 保存期限：網站營運期間保存，停止使用網站時全部刪除。
- 管理員可看到志工的真實姓名、LINE 名稱、登記、出席與上傳紀錄；志工只看得到自己的資料。
- 封測資料在正式上線前清空（D-054）。
- R24 起每週自動 JSON 備份，自動、手動各保留 4 份；備份含個資，只限超級管理員（第 9b 節、D-064）。
- R40 起每年 1 月年度封存：前一年的資料移到雲端硬碟「年度封存」（JSON＋試算表），網站只留歷年服務紀錄與年度摘要（D-081）；個資告知應說明這件事（操作手冊第 13 節），個資刪除要包含這些地方（操作手冊第 12 節）。上線前清空時一併刪除封測期間的備份檔與系統紀錄試算表。

## 12. 上線前安全檢查

- [x] 未核准帳號無法呼叫志工專屬 API（模擬測試與實測）。
- [x] 志工無法讀取或修改他人的資料（模擬測試）。
- [x] 志工無法修改自己的申請狀態或角色（模擬測試）。
- [x] 一般管理員不能建立或變更超級管理員（模擬測試）。
- [x] 登出後 Session 立即失效（實測）。
- [x] 過期、錯誤或重放的 LINE callback 無法建立 Session（模擬測試）。
- [x] 靜態頁面安全標頭（實測）。
- [x] 管理員敏感操作寫入 auditLogs。
- [ ] Google OAuth Token、LINE sub 不出現在前端或 Worker 記錄（封測期間在 Cloudflare 記錄頁抽查，見操作手冊）。
- [x] Repository 與整個 git 歷史無任何真實 Secret、私鑰、Email 或真實 LINE 識別碼（2026-12-09 全面審查掃描）。
- [x] 測試端點與設定檢查端點已移除（R33）；正式站 `/api/dev/*` 回 404。
- [x] Firestore 規則全部拒絕：未登入時 25 個集合讀寫都被拒絕（2026-12-10 外部實測），規則內容與 `firestore.rules` 相同，未啟用 Firebase Authentication（D-083）。
- [x] Cloudflare、Google、LINE Developers 帳號開兩步驟驗證、成員只有專案擁有者；GitHub repo 沒有其他協作者（2026-12-10 專案擁有者確認）。
- [ ] GitHub 帳號開兩步驟驗證；ChatGPT 的 GitHub 連線只開放這個 repo；Cloudflare 沒有不認得的 API 權杖；服務帳號只有一把金鑰（2026-12-10 待確認）。
- [x] GitHub 自動檢查（CI）與 Dependabot 警示（R42，D-083；CI 失敗不會擋合併，合併前看 PR 的 ✓／✗）。
- [ ] 從備份補回資料演練一次（R44，D-085；TEST_RECORD 第 27 節），在第一次正式年度封存之前。
- [ ] 封測檢核表 C（資料正確性）全部通過。
- [ ] 全隊都已登入並核准後，把新成員加入方式切換為「僅限邀請」（R32 的門禁，畫面用語見 D-086；見操作手冊第 18 節）；用一個非成員的 LINE 帳號確認無法登入。
