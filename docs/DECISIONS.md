# 專案決策紀錄（DECISIONS）

- 更新日期：2026-12-03
- 專案：Volunteer Flow Sync

本文件記錄已確認決策、調整原因及已被新決策取代的舊方案。

## D-001：改採純網頁

- 狀態：Accepted
- 決策：V1 只開發一套響應式網站。
- 說明：志工與管理員共用網站，透過登入身分與角色呈現不同介面。
- V1 不開發 LINE Bot、Flex Message、LIFF。
- 原 Messaging API Channel 保留，未來若需要 LINE 推播再評估使用。

## D-002：所有使用者統一 LINE Login

- 狀態：Accepted
- 決策：志工與管理員都使用 LINE Login。
- 說明：不再採志工 LINE Login、管理員 Google Login 的雙重登入方式。
- LINE Login 只用來驗證身分；系統角色由後端資料庫授權。

## D-003：志工自行申請，管理員審核

- 狀態：Accepted
- 決策：志工首次 LINE 登入後自行提交加入申請，預設為 pending，經管理員核准後才能使用志工功能。
- 說明：不採一次性邀請碼作為 V1 的志工註冊入口。
- 待審核帳號只能查看自己的申請狀態及必要資料，不能使用志工業務功能。

## D-004：管理員人工登記出勤

- 狀態：Accepted
- 決策：V1 出勤由管理員透過網站後台人工登記。
- 不開發 QR Code 自助簽到。

## D-005：Google Drive 使用專案擁有者的 My Drive

- 狀態：Accepted
- 決策：照片儲存在專案擁有者的 tamee.org Google Workspace 帳號 My Drive（2026-12-03 改定，原為 Google One 個人帳號）。
- 技術方向：Google OAuth Server-side Web Flow，後端代表帳號操作 My Drive。
- 不使用 Service Account 作為照片檔案擁有者；不假設此個人空間是 Shared Drive。
- Refresh Token 需加密保存並有重新授權流程。

## D-006：Firestore 為唯一正式資料來源

- 狀態：Accepted
- 決策：使用 Firestore 管理志工、任務、班次、報名、出勤、公告及照片中繼資料。
- Google Sheets 不作為核心資料庫；GAS 可作為後續報表輸出工具。

## D-007：先搶先贏排班

- 狀態：Accepted
- 決策：志工自行報名採先搶先贏。
- 技術要求：Firestore transaction 防止超收及重複報名。
- 時間衝突、取消期限及候補規則仍待業務決策。

## D-008：Repository 與程式架構

- 狀態：Accepted
- Repository：`Quinnhung/Volunteer`
- 預設分支：`main`
- 前端採 React + Vite + TypeScript。
- 部署採 Cloudflare Workers Static Assets：同一 Worker 提供 SPA 靜態資產及 /api/*。
- 使用 Cloudflare Vite Plugin 在本機以 Worker Runtime 執行 API。
- 此決策取代原本 Pages + 獨立 API Worker 的拆分部署，減少同源 Cookie、CORS 與部署設定複雜度。
- Firestore Worker 存取方式仍須於 POC 後定案。

## D-009：Phase 0 開發分支與程式骨架

- 狀態：Accepted
- 開發分支：phase-0/scaffold
- 本分支建立 React + Vite + TypeScript 前端、Cloudflare Worker API、LINE Login PKCE 驗證 POC、環境範本及 Phase 0 Runbook。
- POC 只確認 LINE 身分，尚未建立正式網站 Session，也未連接 Firestore 或授予志工／管理員角色。
- 完成檢查後再以 Pull Request 合併至 main。

## D-010：Cloudflare Worker Variables 保留

- 狀態：Accepted
- 決策：`wrangler.jsonc` 設定 `keep_vars: true`。
- 原因：LINE Login 設定曾在 Cloudflare Dashboard 建立，但部署後 Worker 未讀到前三項明文變數；加入設定後，重新部署時保留 Dashboard Variables。
- Secret 仍需以 Worker Secret 正確建立；`keep_vars` 不會代替 Secret 建立或驗證。
- 部署後仍須以診斷 API 確認執行環境實際讀到的值。

## D-011：LINE Login POC 已通過真實帳號端到端測試

- 狀態：Verified
- 日期：2026-12-03
- 決策／驗證結果：使用 Cloudflare workers.dev HTTPS 網址，實際完成 LINE 授權、Callback、Authorization Code 交換及 LINE Verify ID Token 驗證。
- 成功頁只表示 LINE 身分已驗證；不得視為網站正式 Session，也不代表志工或管理員角色已授予。
- 正式 Session、Firestore 使用者查詢及角色授權仍待開發。

## D-012：main 為正式部署分支

- 狀態：Accepted（2026-12-03 已生效）
- 決策：PR #1 合併後，Cloudflare Workers Builds 的 production branch 由 `phase-0/scaffold` 改為 `main`。
- 新功能一律從 `main` 建立功能分支（例如 `phase-0/firestore-poc`），經 Pull Request 與 Claude 審查後合併。
- 不直接 commit 到 `main`；唯一例外是專案擁有者上傳 `claude/` 內的審查指示文件。

## D-013：鎖定依賴版本

- 狀態：Accepted
- 決策：提交 `package-lock.json`，Cloudflare 建置依 lockfile 安裝（npm ci）。
- `@types/node` 明列為 devDependency（`^22.20.7`），解決 vite optional peer 與 wrangler 相依套件的版本衝突，否則 `npm ci` 會失敗。
- 修改依賴時，`package.json` 與 `package-lock.json` 必須在同一個 commit 一起更新。

## 已被取代的舊方案

| 舊方案 | 新方案 |
|---|---|
| 志工透過 LINE Bot / Flex Message 操作 | 純網頁操作 |
| LIFF 上傳照片 | 一般手機網頁上傳 |
| 一次性綁定碼作為志工加入流程 | 自行申請、管理員審核 |
| 管理員 Google 帳號登入 | 管理員也使用 LINE Login |
| LINE Bot 發送排班及公告通知 | V1 網站內顯示任務、個人班表及公告 |

## D-014：Firestore 專案與存取方式

- 狀態：Accepted
- Firebase / Google Cloud Project：`volunteer-flow-sync`（位於 `tamee.org` 組織下）。
- Firestore：Standard edition、Native mode、資料庫 `(default)`、位置 `asia-east1`。
- Security Rules 全部拒絕 Client 存取；後端存取權限由 IAM 控制。
- Worker 使用專用服務帳號 `vfs-worker@volunteer-flow-sync.iam.gserviceaccount.com`，僅授予 `roles/datastore.user`，透過 Firestore REST API 存取。
- 不使用 `firebase-admin`；服務帳號金鑰只存在 Cloudflare Secret。
- 2026-12-03 實測：服務帳號換取 token、讀寫及 transaction 併發驗證通過（見 docs/FIRESTORE_POC.md）。

## D-015：測試端點規範

- 狀態：Accepted
- `/api/dev/*` 必須同時符合 `DEV_ENDPOINTS_ENABLED=true` 與 `Authorization: Bearer DEV_API_TOKEN`，否則回傳一般 404，不透露端點存在。
- 測試資料只能寫入 `_poc_` 開頭的 collection。
- 測試端點平時保持關閉，測試完成立即關閉；正式上線前移除或保持關閉。

## D-016：網站 Session

- 狀態：Accepted（2026-12-03 實測通過）
- Cookie：使用 `__Host-vfs_session`，設定 HttpOnly、Secure、SameSite=Lax、Path=/，不設定 Domain。
- Session ID 使用 32 bytes 密碼學安全亂數；原始值只放在瀏覽器 HttpOnly Cookie。
- Firestore 以 `sessions/{HMAC-SHA256(SESSION_HASH_SECRET, "session:"+id)}` 保存 Session，不儲存原始 Session ID。
- 絕對期限 30 天；閒置 14 天未使用即失效。
- `lastSeenAt` 每小時最多更新一次；更新失敗不影響當次有效 Session。
- 登出以 `revokedAt` 撤銷 Session。
- 寫入型 API 檢查 Origin 與 CSRF token；CSRF token 為 `HMAC(SESSION_HASH_SECRET, "csrf:"+sessionHash)`。使用用途標籤區隔，不另設 `CSRF_SECRET`。
- 角色不儲存在 Session；每次 API 請求均由 Worker 重新查詢 Firestore 判斷。

## D-017：第一位超級管理員初始化

- 狀態：Accepted（2026-12-03 完成）
- 第一位 `super_admin` 由專案擁有者於 2026-12-03 在 Firebase 主控台手動建立 `admins/{專案擁有者的 LINE sub}` 與 `system/bootstrap`。
- 原規劃的 `/api/dev/bootstrap-super-admin` 端點已於 R05 移除。
- 之後新增或撤銷管理員，須由已登入的 `super_admin` 在網站內操作並寫入 `auditLogs`（Phase 1 實作）。

## D-018：Google Drive OAuth 連線

- 狀態：Accepted（2026-12-03 實測通過）
- OAuth 同意畫面設定為 Internal；scope 為 `openid`、`email`、`https://www.googleapis.com/auth/drive.file`。
- 只接受 `DRIVE_OWNER_EMAIL` 指定帳號完成連線。
- Refresh Token 以 AES-256-GCM 加密保存在 `systemIntegrations/googleDrive`，金鑰為 `DRIVE_TOKEN_ENCRYPTION_KEY`。
- Access Token 只在 Worker 記憶體快取。
- 只有 super_admin 可連線與測試；Refresh Token 失效時狀態改為 `reauth_required`，需重新連線。
- App 建立專用資料夾「Volunteer Flow Sync 照片」。


## D-019：照片與影片上傳 POC

- 狀態：Accepted（2026-12-03 實測通過）
- 格式與大小上限：照片 JPEG／PNG／HEIC／HEIF，單檔 30 MiB；影片 MP4／MOV，不設 App 大小上限。
- 上傳者選擇日期，檔案存至主資料夾下以 YYYY-MM-DD 命名的子資料夾。
- 以 8 MiB 分段經 Worker 轉送至 Drive Resumable Upload；Session URI 加密保存且不提供瀏覽器。
- 上傳時檢查檔頭驗證實際格式，不只依副檔名判斷。
- 上傳工作階段 6 天後視為過期。
- POC 僅 super_admin 可上傳；R14 起開放已核准志工與所有管理員上傳（見 D-038）。
- 保留原始檔，不在前端壓縮或轉檔。


## D-020：志工申請與審核

- 狀態：Accepted（2026-12-03 實測通過）
- 志工名冊保存在專案擁有者自己的 Excel，不匯入網站。
- 網站只記錄真實姓名與 LINE 帳號的對應；申請時只填真實姓名，LINE 顯示名稱由登入資料帶入。
- 申請者必須勾選個人資料蒐集告知同意，版本為 `2026-12-03-v1`。
- `super_admin` 與 `admin` 均可審核；管理員對照外部名冊後人工核准。
- 被拒絕者可隨時重新申請，並保留先前被拒次數及最近拒絕時間供管理員參考。
- 審核結果只在網站顯示，不發送 LINE 通知。
- R16 起審核改在「志工名冊」的「待審核」進行，不再有獨立的「申請審核」分頁（見 D-042）。
- 申請送出、核准及拒絕均寫入 `auditLogs`。


## D-021：管理員設定

- 狀態：Accepted（2026-12-04 實測：super_admin 端指定與停用通過；第二帳號畫面由 Claude 模擬測試驗證）
- 只有 `super_admin` 可以指定或停用一般管理員（`admin`）。候選人為所有登入過網站的帳號，不限志工。
- 操作者不能變更自己，也不能在網站變更任何 `super_admin`；`super_admin` 只能在 Firebase 主控台調整。
- 停用時將 `admins` 文件 `status` 改為 `disabled`，並記錄 `revokedAt`／`revokedBy`，不刪除文件；停用後立即失去權限。
- 以 Firestore `updateTime` 前置條件避免同時操作；指定與停用均寫入 `auditLogs`（`admin_grant`／`admin_revoke`）。
- R16 起「管理員設定」與「雲端硬碟」合併為超級管理員專用的「系統設定」分頁（見 D-043）。
- R12 起，super_admin 指定管理員時可選填職稱，之後也可修改；詳見 D-031。

## D-022：靜態頁面安全標頭

- 狀態：Accepted（2026-12-04 實測通過）
- 以 `public/_headers` 對所有靜態頁面加上 `Content-Security-Policy`（只允許本站程式、本站與 Google Fonts 樣式字型，禁止被嵌入框架）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`Permissions-Policy`、`Strict-Transport-Security`。
- `_headers` 只作用於靜態資源，Worker 產生的 API 回應不受影響（API 已自行設定 `no-store` 與 `nosniff`）。
- 之後若改為自架字型，可把 Google Fonts 從 CSP 移除。

## D-023：登入速率限制暫不實作

- 狀態：Accepted
- 登入完全透過 LINE OAuth，網站沒有密碼可被暴力猜測；callback 必須同時通過簽章 state Cookie、PKCE 與 LINE 的 ID Token 驗證，才會寫入資料庫；Cloudflare 本身提供 DDoS 防護。
- 若日後出現大量異常登入或改為自訂網域，再評估 Cloudflare Rate Limiting 規則。


## D-024：先搶先贏報名與名額交易

- 狀態：Accepted（2026-12-04 實測通過；併發與交易重試由 Claude 模擬測試）
- 報名、取消、遞補、代排、改名額都在同一個 Firestore transaction 內讀取班次、任務、報名與志工文件後寫入；班次的 `registeredCount`／`waitlistCount` 與報名文件一起更新。
- 報名文件 ID 固定為 `{shiftId}__{lineSub}`，同一人同一班次只有一份；交易衝突自動重試最多 4 次，仍失敗回傳 `503 BUSY_TRY_AGAIN` 請使用者再試。
- 只有 status 為 `active` 的志工可以報名；任務須為 `published`、班次須為 `open` 且尚未開始。

## D-025：時間重疊與取消期限

- 狀態：Accepted（2026-12-04 專案擁有者確認）
- 同一志工可報名時間重疊的班次，系統不檢查。
- 志工可自行取消正式報名到班次開始前 24 小時，候補可自行取消到班次開始；之後只能由管理員取消。管理員可隨時取消任何報名。

## D-026：候補與手動遞補

- 狀態：Accepted（2026-12-04 專案擁有者確認；代排已實測，候補與遞補由 Claude 模擬測試）
- 名額滿時志工可選擇加入候補（status `waitlisted`）；有人取消時不自動遞補，由管理員在「名單與代排」手動遞補，遞補仍須有空位。
- 管理員也可從所有已核准志工中代為報名（source `admin`），名額滿時同樣被擋；代排、遞補、管理員取消都寫入 `auditLogs`。

## D-027：班次報名時間

- 狀態：Accepted（2026-12-04 專案擁有者確認）
- 每個班次可各自設定 `signupOpensAt` 與 `signupClosesAt`（都可留空）；留空代表任務發布後就開放、截止到班次開始。
- 兩者都必須早於班次開始，且開放早於截止；後台輸入以台灣時間（+08:00）為準；班次長度最長 7 天，名額 1～500。
- R11 起（2026-12-04 專案擁有者確認）：開始登記與登記截止只能設在整點；畫面上開始登記可選「立即開始」或「自訂時間開始」，登記截止可選「不設截止時間」或「自訂截止時間」。

## D-028：班次時間與時間長度

- 狀態：Accepted（2026-12-04 實測通過）
- 班次開始時間只能是整點或半點；不再填結束時間，改填時間長度，為 1～24 的整數小時，可以是單一值（durationHours）或區間（durationHours～durationMaxHours，上限必須大於下限）。
- 後端仍保存 endAt＝開始時間＋最長時間長度，用於列表與篩選；R11 之前建立的班次沒有時間長度欄位，由開始與結束時間換算。
- 原本「班次最長 7 天」的限制改為時間長度最長 24 小時。任務與班次維持兩層（一個任務可有多個班次）。

## D-029：複製任務

- 狀態：Accepted（2026-12-04 實測通過）
- 管理員可複製整個任務成新草稿（POST /api/admin/tasks/{id}/copy，可改新任務名稱）；複製所有未取消的班次，整批位移，使最早的班次落在指定的新日期，其他班次保持原本的日期間隔與時段，登記開放與截止時間一起位移。
- 名額、時間長度、地點、說明照舊，登記人數歸零、登記名單不複製；新日期不能早於今天（台灣時間）；一次最多複製 100 個班次；新任務記錄 copiedFrom，並寫入 auditLogs（task_copy）。

## D-030：登入後的版面與用語

- 狀態：Accepted（2026-12-04 實測通過）
- 登入後改為分頁（R15 起電腦版改為左側選單、手機版為可左右滑動的一列分頁，見 D-040），依身分顯示（已核准志工：我的班表、可登記班次；尚未成為志工：志工申請；管理員：任務管理、申請審核；超級管理員另有管理員設定、雲端硬碟），目前分頁記在網址 # 後面，重新整理會停在同一頁。
- 操作結果與錯誤訊息顯示在按下的按鈕下方；畫面用語「報名」改為「登記」、「先報先贏」改為「先登記優先」（程式內部的 API 路徑與錯誤代碼不變）；管理員編輯名額與登記時間改用表單，不再使用瀏覽器跳出的輸入框。

## D-031：管理員職稱

- 狀態：Accepted（2026-12-04 專案擁有者確認，R12 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- super_admin 在「管理員設定」把帳號設為管理員時可選填職稱（最多 20 字，不可含換行等控制字元），之後也可由 super_admin 修改或清除（POST /api/admin/accounts/{id}/admin-title）；管理員本人不能修改。
- 職稱只影響顯示（登入後的身分欄與管理員設定名單），沒填則顯示「管理員」；所有一般管理員權限相同，暫不依職稱區分權限，日後如需分權再另行決策。
- 設定職稱寫入 auditLogs（admin_title）；停用後重新指定時，職稱以重新指定時填寫的為準。

## D-032：任務列表快速操作

- 狀態：Accepted（2026-12-04 專案擁有者確認，R12 實作，R13 調整；2026-12-04 專案擁有者回報實測未遇到問題）
- 管理多半在電腦上操作，任務列表即可完成常用工作；每張任務卡顯示地點、最近班次、之後的班次數、合計已登記／名額與候補（由 GET /api/admin/tasks 一併回傳 nextShiftAt、registeredTotal、capacityTotal、waitlistTotal）。
- 卡片上可發布／改回草稿、新增班次、複製任務、編輯任務（編輯區內可刪除任務，見 D-034）、關閉任務、展開班次；展開後每個班次可看名單、遞補、取消登記、代排、標出席（D-033）、編輯班次、停止登記／重新開放、取消班次；已關閉任務預設隱藏。
- R13 起移除「細部管理」頁（R12 原本放編輯任務、編輯班次、取消班次），所有操作都在展開後完成；7 天內結束的班次仍列在展開清單，更早與已取消的班次收在「顯示較早」。

## D-033：出勤與服務時數

- 狀態：Accepted（2026-12-04 專案擁有者確認，R13 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- 班次開始後，管理員在班次名單逐人標「出席」或「缺席」，可改回未確認；也可一次把未確認者全部標出席。
- 服務時數只計「出席」：預設為班次時間長度（區間取下限），可逐人改為 0.5～24 小時，以 0.5 小時為單位；缺席或未確認不計時數。
- 出勤存在 registrations 文件（attendance、serviceHours、attendanceBy、attendanceAt），不另建 attendance 集合；登記被取消或改為候補時清除出勤；寫入 auditLogs（attendance_mark）。
- 志工在「我的班表」看到已開始班次的出勤結果與累計出席次數、時數（GET /api/shifts/records）。

## D-034：刪除測試資料

- 狀態：Accepted（2026-12-04 專案擁有者確認，R13 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- 班次：沒有登記中或候補中的人才能刪除；任務：必須不是「已發布」，且所有班次都沒有登記中或候補中的人才能刪除（錯誤 UNPUBLISH_BEFORE_DELETE、HAS_REGISTRATIONS）。
- 刪除時一併刪掉已取消的登記紀錄；在同一個 transaction 內重新檢查人數，避免刪除時剛好有人登記；寫入 auditLogs（task_delete、shift_delete）。

## D-035：志工名冊

- 狀態：Accepted（2026-12-04 專案擁有者確認，R13 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- 管理員可查看已核准志工（姓名、LINE 名稱、狀態、核准日、最近登入、累計出席次數與時數），可搜尋與依狀態篩選，可修改姓名、停權、恢復。
- 停權的志工不能登記班次、不能讀公告，但已有的登記不會自動取消；管理員不能停權自己；修改使用 updateTime 前置條件；寫入 auditLogs（volunteer_rename、volunteer_suspend、volunteer_restore）。
- R16 起志工申請也列在志工名冊裡，姓名與志工編號改為點一下直接修改（見 D-042）。
- R18 起「停權」改為「註銷志工資格」：被註銷的人不再列在名冊，可重新申請（見 D-046）。

## D-036：公告

- 狀態：Accepted（2026-12-04 專案擁有者確認，R13 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- 管理員可新增草稿或直接發布、編輯、置頂、下架、刪除；標題最多 60 字，內容最多 2000 字且可換行。
- 已核准志工與管理員可讀已發布公告，置頂在前、其餘最新在前，最多 50 則；待審核與停權者不能讀。
- 寫入 auditLogs（announcement_create、announcement_update、announcement_delete）；V1 不做 LINE 推播。
- R17 起改為管理員的「公告管理」，新增對象（對外公開／志工限定）與簡易 HTML 編輯器，志工改在每個分頁上方的公告區閱讀（見 D-044）。

## D-037：Google 試算表報表

- 狀態：Accepted（2026-12-04 專案擁有者確認，R13 實作，R14 擴充；2026-12-04 專案擁有者回報實測未遇到問題）
- 不做排程同步：管理員在「報表」按「立即同步」，透過超級管理員已連線的 Drive（drive.file 權限）在連線資料夾建立或更新一份試算表「Volunteer Flow Sync 資料」。
- 每次同步覆寫系統管理的 6 個分頁：說明、志工名冊（R14 起含識別碼欄）、登記紀錄、服務時數、任務班次、照片上傳（R14 新增）；使用者自己新增的分頁不受影響。報表由使用者在試算表內用公式或樞紐分析表自行製作。
- GCP 專案需啟用 Google Sheets API（已於 2026-12-04 啟用）；試算表被移到垃圾桶會重新建立；寫入使用 USER_ENTERED，以 = + - @ 開頭的文字前面加單引號避免被當成公式；時間以台灣時間顯示。
- 試算表在超級管理員的雲端硬碟，其他管理員要開啟需手動共用；狀態存在 systemIntegrations/googleSheetsExport；寫入 auditLogs（sheets_sync）。

## D-038：志工與管理員上傳照片

- 狀態：Accepted（2026-12-04 專案擁有者確認，R14 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- 已核准志工與所有管理員可上傳照片與影片；待審核、未申請、已停權者不可。Worker 以超級管理員的 Drive OAuth 代為上傳，依活動日期分資料夾（不依任務分）。
- 檔名自動改為「原檔名_識別碼.副檔名」（原檔名太長時截短，整個檔名最多 200 字）；識別碼為志工編號（D-039），沒填時用 LINE 帳號識別碼末 4 碼（大寫）。
- Drive 檔案說明記錄上傳者姓名、識別碼、原始檔名（不寫 LINE 帳號識別碼）；Firestore photoUploads 記錄上傳者 LINE sub、姓名、識別碼、原始檔名。
- 照片每張 30 MiB 以內，影片不限大小；續傳與取消只限建立該上傳的人。
- 志工只看自己上傳的清單；管理員可看全部上傳紀錄（R15 起可搜尋與篩選，見 D-041）；相簿瀏覽之後再做。

## D-039：志工編號

- 狀態：Accepted（2026-12-04 專案擁有者確認，R14 實作；2026-12-04 專案擁有者回報實測未遇到問題）
- 管理員在「志工名冊」設定 volunteerCode：英文大寫、數字與減號，最多 12 字，輸入時自動轉大寫，可清空，不能和其他志工重複（VOLUNTEER_CODE_TAKEN）。
- 用於照片檔名與報表；寫入 auditLogs（volunteer_code）。

## D-040：首頁與登入後版面（R15）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R15 實作；2026-12-04 專案擁有者回報 Runbook 第 22 節測試通過）
- 未登入首頁只留一張精簡卡片：網站名稱、一句說明、LINE 登入按鈕、第一次使用的申請流程說明與 3 個功能重點；手機上登入按鈕在第一個畫面內（含 375×667 小螢幕）。
- 系統連線狀態不再常駐顯示，只有連不上時顯示提示列。
- 登入後的上方改為一條精簡標題列（網站名稱、使用者名稱與身分、登出），取消原本的歡迎卡片；電腦版（寬度 900px 以上）改為左側選單，依使用者分組，選單捲動時固定（R16 起分組為「志工操作／管理員／超級管理員」，見 D-043）；手機版為一列可左右滑動的分頁，目前分頁自動捲到看得到的位置。
- 取代 D-030 的「上方分頁」部分；分頁內容、網址 # 記錄目前分頁的方式不變。

## D-041：上傳清單搜尋與篩選（R15）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R15 實作；2026-12-04 專案擁有者回報 Runbook 第 22 節測試通過）
- 「我上傳的檔案」可搜尋檔名、依活動日期（單日或整個月）、類型（照片／影片）篩選；「全部上傳紀錄（管理員）」另可搜尋上傳者姓名或識別碼、依上傳者篩選。
- 篩選在伺服器端處理（GET /api/photos/mine 與 /api/admin/photos 的 q、date、kind、uploader、limit 參數），搜尋涵蓋全部紀錄而不只目前頁；每次顯示 30 筆，按「顯示更多」再加 30 筆，最多 500 筆。
- 日期與上傳者選項附帶筆數，從全部紀錄計算；仍只用單欄位查詢（志工：uploadedBy；管理員：不加條件），不需複合索引，並只讀取列表需要的欄位。
- 已知限制：志工清單最多讀 2,000 筆、管理員最多讀 5,000 筆；資料量接近時再改為依月份分段查詢。

## D-042：志工名冊與申請審核合併（R16）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R16 實作；2026-12-04 專案擁有者回報 Runbook 第 23 節測試通過）
- 「申請審核」分頁併入「志工名冊」：同一張表列出待審核申請、啟用中與已停權的志工、未通過的申請，可依狀態篩選（待審核／啟用中／已停權／未通過／全部），也可搜尋姓名、LINE 名稱或志工編號。有待審核時預設顯示「待審核」。
- 待審核的列直接按「核准」，或按「拒絕」後填選填原因再「確定拒絕」；核准後立即出現在啟用中的志工。左側選單「志工名冊」旁顯示待審核筆數。
- 採志工編號的編輯方式：可修改的欄位（已核准志工的姓名、志工編號）以綠色虛線底線標示，點一下就地修改，按 Enter 或「儲存」送出、Esc 或「取消」放棄；不能修改的系統資料（LINE 名稱、日期、最近登入、出席、時數，以及申請中的姓名）以深藍色粗體顯示。停權、恢復仍用按鈕並需確認。R18 起「停權」改為「註銷志工資格」，「已停權」篩選只在有舊資料時出現（見 D-046）。
- 手機上每位志工顯示為一張卡片，避免表格太寬讓按鈕跑出畫面。
- 只改畫面，沿用既有 API（/api/admin/volunteer-roster、/api/admin/applications），權限與 auditLogs 不變。

## D-043：功能分組與超級管理員分頁（R16）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R16 實作；2026-12-04 專案擁有者回報 Runbook 第 23 節測試通過）
- 選單依可操作的人分成三組並以分隔線隔開，順序為：志工操作（我的班表、可登記班次、上傳照片、公告、志工申請）、管理員（任務管理、志工名冊、報表）、超級管理員（系統設定）。只有一組時不顯示組名。R17 起「公告」改為管理員組的「公告管理」，志工組不再有公告分頁（見 D-044）。
- 超級管理員獨有的功能集中在「系統設定」一個分頁：上半部為管理員（指定、停用、職稱），下半部為雲端硬碟連線（照片與報表共用）；R17 起再加「問題回報」清單（見 D-045）。
- 舊網址 #review 會開「志工名冊」，#accounts、#drive 會開「系統設定」；Google Drive 連線完成後回到「系統設定」。

## D-044：公告改版（R17）

- 狀態：Accepted（2026-12-04 專案擁有者要求與確認，R17 實作；2026-12-04 專案擁有者回報 Runbook 第 24 節測試通過）
- 公告屬於管理員功能：選單「管理員」組的「公告管理」負責新增、編輯、發布、下架、置頂、刪除；志工不再有公告分頁。
- 對象分兩種（專案擁有者選擇只分對象、不加類型標籤）：「志工限定」只有登入的已核准志工與管理員看得到；「對外公開」另外顯示在未登入首頁的「最新消息」（最多 10 則，GET /api/public/announcements，不需登入）。舊公告視為志工限定。
- 登入後每個分頁上方都有公告區（專案擁有者選擇）：置頂公告完整顯示標題與內容，看過可「收合」成一行（記在這台裝置；公告被修改後會再展開）；其他公告只列標題與日期，最新 3 則，7 天內的標 NEW，點標題展開內容，「全部公告」看其餘。
- 內容改用簡易 HTML 編輯器：粗體、斜體、底線、小標題、內文、項目清單、編號清單、連結、清除格式；貼上時只貼純文字。內容最多 5000 字（HTML 最多 20000 字元）。
- 安全：伺服器以白名單清理 HTML（只留 p、div、br、strong、b、em、i、u、s、h3、h4、ul、ol、li、a、blockquote；連結只允許 http、https、mailto，並加 target="_blank" rel="noopener noreferrer nofollow"；script、style、iframe 等連內容一起移除；其他屬性全部移除），存檔時與讀取時各清理一次。R17 之前的純文字內容在讀取時轉成 HTML（跳脫特殊字元、保留換行）。網站的 CSP 不允許行內 script 與 style，是第二層防護。
- 不做定時發布與到期自動下架（專案擁有者選擇先不要）。

## D-045：問題回報（R17）

- 狀態：Accepted（2026-12-04 專案擁有者要求與確認，R17 實作；2026-12-04 專案擁有者回報 Runbook 第 24 節測試通過）
- 未登入首頁與登入後的頁尾都有「問題回報」連結，開啟表單：問題類型（登入問題、班次登記、照片上傳、畫面或操作、其他）、內容（5～2000 字）、聯絡方式（選填，100 字以內）；自動附上目前頁面與瀏覽器資訊；已登入時記錄回報者。
- 原本希望直接寄到 q@tamee.org。評估：Cloudflare 的寄信服務需付費方案，且網域信箱在 Google Workspace；另一個做法是透過已連線的 Google 帳號以 Gmail API 寄信（需啟用 Gmail API 並重新連線授權）。專案擁有者選擇**先只存在網站裡**，之後再加寄信。
- 回報存在 Firestore issueReports，超級管理員在「系統設定」的「問題回報」查看，可篩選未處理／已處理，「標記已處理」或「改回未處理」（auditLogs issue_report_status）；選單「系統設定」旁顯示未處理筆數。
- 防濫用：只接受本站送出（Origin 檢查）、隱藏的誘捕欄位（機器人填了就假裝成功但不儲存）、同一網路位址每小時最多 5 筆、全站每天最多 200 筆；網路位址只以 HMAC 雜湊保存在計數文件，回報內容不記錄位址。

## D-046：註銷志工資格取代停權（R18）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R18 實作，待實測）
- 志工名冊的「停權」改為「註銷志工資格」。註銷後刪除 volunteers 文件，該人不再出現在志工名冊（不留「已停權」資料），也不能登記班次、讀志工限定公告或上傳；申請文件（volunteerApplications）改為 revoked，記錄 revokedAt、revokedBy。之後他可以重新送出志工申請，再由管理員審核（重新核准後志工編號需重新設定）。
- 只取消志工資格，不影響管理員身分；已登記的班次不會自動取消，需要時由管理員在班次名單處理。出席紀錄留在 registrations，報表照常可查。
- 任何管理員可以註銷一般志工；任何人（包含超級管理員）可以取消自己的志工資格（按鈕顯示「取消我的志工資格」）；不能註銷其他超級管理員的志工資格，該列不顯示按鈕（API 回 CANNOT_CHANGE_SUPER_ADMIN 403）。志工名冊 API 多回傳 isSuperAdmin 供畫面判斷。
- 寫入使用 updateTime 前置條件，auditLogs 記錄 volunteer_revoke。
- R13～R17 留下的「已停權」資料仍可「恢復」或「註銷志工資格」；「已停權（舊）」篩選只在還有這類資料時出現。停權 API（suspend）保留但畫面不再使用。

## D-047：批次建立與複製班次（R18）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R18 實作，待實測）
- 同一任務常有多個只差日期的班次。「＋新增班次」分成「一個班次」與「多個日期／時段（批次）」：選日期範圍、星期（預設週一～週五，可一鍵改為週末或每天）、一個或多個開始時間（最多 6 個），以及共用的時間長度、名額、地點、說明與開始登記時間；預覽列出所有日期，點一下可排除（例如國定假日），按鈕顯示將建立的班次數。
- 每個班次卡片加「複製」：開啟同一個批次表單，帶入該班次的開始時間、時間長度、名額、地點、說明，日期預設從隔天起兩週的週一～週五。
- 新 API：POST /api/admin/tasks/{taskId}/shifts/batch（管理員、Session、Origin、CSRF），一次最多 60 個班次，日期範圍最多 92 天；每個開始時間都要在整點或半點、不可重複；沿用單一班次的檢查；一次 commit，全部成功或全部不建立；auditLogs 記錄一筆 shift_batch_create。
- 批次建立的班次一律「開放登記」、不設登記截止；開始登記時間可選「立即」或所有班次同一個時間。需要不同設定時之後個別編輯。

## D-048：LINE 宣傳訊息範本（R18）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R18 實作，待實測）
- 每個任務卡片有「LINE 宣傳文」，任務管理上方有「LINE 宣傳（多個任務）」（列出已發布且有即將到來班次的任務，可勾選要放進訊息的任務，自動編號）。
- 依目前開放登記、尚未開始且未截止的班次產生文字，格式參考專案擁有者提供的 12 月、11 月範例：「📢【N月份新增值勤任務】」、「📌 任務名稱」、「📅 日期」（連續的上班日合併成「12/02～12/11，上班日開放」，週末不中斷；只有一天時寫星期）、「🕣 值勤時段」（時間不固定的班次寫「上午8:30起」，固定的寫「14:00～17:00」）、「👥 名額」（有人登記時加註尚餘）、「⏰ 班次說明與時間長度」、「📍 地點」、「服務內容」，最後附登記連結（本站網址加 /#open）。
- 文字在框內可以直接修改，按「複製訊息」複製到剪貼簿再貼到 LINE；舊版內建瀏覽器無法自動複製時會選取文字讓使用者手動複製。不會自動發送到 LINE。
- 未登入的人點連結會先看到首頁；按 LINE 登入回來後自動開「可登記班次」（登入前把目標分頁記在這個瀏覽器分頁的 sessionStorage）。

## D-049：介面區塊顏色（R18）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R18 實作，待實測）
- 三個功能組各有一個顏色：志工操作綠色、管理員藍色、超級管理員紫色。選單的組名、手機分頁按鈕、目前分頁，以及頁面內容外框（上緣色條、淡色底、左上角組名標籤與頁面標題）使用同一個顏色，公告區維持黃色，頁尾改為灰底，手機長頁面也能看出公告結束、內容開始與目前在哪一組。
- 任務卡片左側色條表示狀態：已發布綠色、草稿灰色、已關閉紅色；系統設定的各區塊標題加色條。

## D-050：刪除問題回報（R18）

- 狀態：Accepted（2026-12-04 專案擁有者要求，R18 實作，待實測）
- 問題回報除了「標記已處理」，每筆都有「刪除」：按下後同一處出現「刪除後無法復原，確定？」與「確定刪除」「取消」，確認一次後從 Firestore 刪除。
- 新 API：POST /api/admin/issue-reports/{id}/delete（超級管理員、Session、Origin、CSRF），使用 updateTime 前置條件，auditLogs 記錄 issue_report_delete。
