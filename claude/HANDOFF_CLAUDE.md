# Claude 交接：Volunteer Flow Sync 技術審查（2026-12-05 更新：R18、R19 已合併並測試通過；R20（彈性時段、8 小時上限、我的班表清單）已發出，待小G開 PR）

給下一個 Claude 對話：開始時先讀本文件，再到 GitHub 確認最新狀態（不要假設本文件之後狀態未變）。

## 1. 分工與工作方式（使用者已確認）

- 使用者（Quinn，專案擁有者，tamee.org 網域管理員）：決策、各平台後台操作、轉貼 prompt、按 PR 合併。偏好繁體中文、逐步且有明確選單路徑的操作說明。
- 小G（ChatGPT）：透過 GitHub API 寫入程式與文件、開 PR、在 PR 留言回報。**無法 clone、無法執行 npm / typecheck / build。**
- Claude：技術審查與技術指示。repo 是公開的，直接 clone 檢查，不需使用者貼程式碼。
- 每次給小G的工作：在對話中提供**完整 prompt**（用 4 個反引號的 text 區塊，內含所有步驟、限制、完成條件），編號 R01、R02…；同一份工作的補充用 R05-1 這種編號。
- **每份 prompt 同時存到本專案 `claude/prompts/<編號>.md`。** 過往對話的搜尋索引會落後，新對話可能查不到剛發出的 prompt 原文（R05 原文就查不到，只能從 PR 內容反推）。
- 每個 prompt 的「回報」段落必須要求小G另外整理最多 5 行的【轉貼給 Claude】核心回報（Rxx 完成｜PR #｜分支｜最新 commit；typecheck/build；未完成或偏離；待確認問題）。使用者只轉貼這段。
- prompt 內若有要使用者先填的占位字樣，發出前要明確提醒使用者替換（R05 的「【登出結果】」就是漏填，造成 R05-1）。
- 使用者只會把檔案上傳到 main 的 `claude/`；需要搬到其他位置時由小G做。大檔（如 lockfile）一律用 Git Data API 引用既有 blob SHA 複製，並比對 SHA，禁止重打內容。
- 規則：不直接 commit 到 main；功能分支 → Draft PR → Claude 複查 → 使用者以 Create a merge commit 合併並刪除分支。Cloudflare production branch = main。
- **自 R09 起分工改變（使用者 2026-12-04 同意，希望進度加快）**：程式由 Claude 在 `/home/claude/quinnhung/volunteer` 撰寫、build、dry-run、跑全部模擬測試（必要時本機 vite preview＋headless Chrome，wrangler.jsonc 相容日期暫時改 2026-11-30 才能跑，跑完還原）；把檔案以 `R09-xxx` 命名交給使用者上傳到 main 的 claude/；小G用 Git Data API 以 blob SHA 放到分支（不得改寫內容）並更新文件、開 PR。複查時只需確認 SHA 與文件。
- 使用者截圖曾露出 DEV_API_TOKEN，已更換；提醒截圖前遮住密碼。

## 2. 審查方法（每個 PR）

1. `git clone https://github.com/Quinnhung/volunteer` 到 `/home/claude/quinnhung/volunteer`（公開；已存在就 fetch），checkout PR 分支，確認 HEAD 與回報的 SHA 相同。
2. 用 Cloudflare 建置環境同版 npm：`npx -y npm@10.9.2 ci` → `npm run build`（含 typecheck）→ `npx wrangler deploy --dry-run`。
3. 讀 worker/ 與 src/ 的 diff，對照 docs/SECURITY.md；文件變更逐條對照該輪 prompt（`claude/prompts/`）。
4. 跑模擬測試：本專案文件 `claude/tests/poc.test.ts`（23 項：Firestore REST、JWT 簽章、race 交易含隨機衝突、子請求數、bootstrap 應回 404）、`claude/tests/admins.test.ts`（50 項，R09 起、R12 加職稱：帳號列表權限與內容、指定／停用、不能改自己與 super_admin、停用後立即失權、重新指定、並發只成功一次、audit）、`claude/tests/applications.test.ts`（43 項，R08 起：申請同意／姓名驗證、重複送出、被拒重送保留次數與 lastRejectedAt 為 timestamp、非管理員與停用管理員 403、admin 可審核、兩人同時核准只成功一次、核准後 /api/me 為 volunteer、不洩漏 LINE sub）、`claude/tests/photos.test.ts`（91 項，R15 加清單搜尋／篩選／分頁；R14 加志工上傳／識別碼檔名／清單；R07 起：分段上傳全模擬，含權限、格式／大小／日期驗證、同日期併發建資料夾、offset、檔頭、Drive 只收部分、最後回應遺失、過期、取消、空間滿、不外洩 Session URI）、`claude/tests/drive.test.ts`（49 項，R06 起：Google OAuth／Drive 全模擬，含 state Cookie 竄改／過期／跨 Session、帳號不符、scope 缺、PKCE、加密保存、資料夾沿用、refresh、invalid_grant、不外洩 token）、`claude/tests/scheduling.test.ts`（124 項，R13 加出勤／服務紀錄／刪除；R10 起、R11／R12 擴充：權限、任務／班次驗證、草稿隱藏、5 人搶 2 名額、9 人併發＋30% 注入衝突、候補、24h 取消期限、遞補、代排、改名額、報名時間窗、取消班次可見性、timestamp 型別不被寫成字串、子請求數；R11：開始時間整點／半點、時間長度與區間、登記時間整點、舊班次相容、複製任務）、`claude/tests/r13.test.ts`（53 項，R13 起：志工名冊（R14 加志工編號）、公告、Google 試算表同步（R14 加照片上傳分頁），mock Drive／Sheets API，用 worker/drive 的 encrypt 建連線文件）、`claude/tests/r17.test.ts`（57 項，R17 起：HTML 清理攻擊樣本＋隨機組合、公告對象與 HTML、首頁公開清單、舊內容轉換、問題回報驗證／誘捕欄位／次數限制／權限）、`claude/tests/r18.test.ts`（36 項，R18 起：批次建立班次、註銷志工資格、刪除問題回報、LINE 宣傳文字與批次日期的純函式；會 bundle src/promoText.ts 與 src/BatchShiftForm.tsx，esbuild 要加 `--jsx=automatic`）與 `claude/tests/session.test.ts`（37 項：LINE callback、Session、CSRF、登出與重新登入、閒置／絕對期限、bootstrap 應回 404、主控台手動初始化後的角色、Session 文件讀取後被刪除時不建立殘缺文件）。放在 `/home/claude/tests/`，用 repo 的 `node_modules/.bin/esbuild x.test.ts --bundle --platform=node --format=esm --outfile=x.test.mjs && node x.test.mjs`。
   - 要確認新檢查真的有效：`git checkout origin/main -- worker/` 後再跑一次（應失敗），跑完 `git checkout <PR 分支> -- worker/` 還原。
5. GitHub API：`gh api` 對這個 repo 沒有權限（公開 repo 只開放 git 讀取，不需要為此要求 push 權限）。PR 描述與留言用 WebFetch 讀 PR 頁；同站連續抓會被限流，一次抓一頁。部署結果以使用者看 Cloudflare「部署」頁為準。

## 3. 目前系統狀態

- Repo：Quinnhung/Volunteer；PR #6（R06）以 merge commit db3d551 合併，之後 main 只有使用者上傳 claude/ 檔案的 commit。repo 的 claude/ 有使用者上傳的交接、測試、prompt 副本，以本專案文件為準。
- **Phase 0 全部完成（2026-12-03）**：PR #7（R07＋R07-1）以 merge commit 2449c35 合併；使用者手機實測 Runbook 第 14 節主要項目全部通過：照片＋短影片上傳完成並出現在「Volunteer Flow Sync 照片/2026-12-03」、畫質為原檔、飛航模式中斷後續傳、關閉分頁後重選同檔續傳。8 MiB 分段在 Workers 免費方案下未遇到 CPU 問題。線上 POST /api/photos/uploads 未登入回 401。
  - Phase 0 實測結果已由 R08 階段 3 記入 Runbook 第 14 節、D-019、ROADMAP。
- **R06 正式環境實測全部通過（使用者 2026-12-03 確認）**：設定顯示已完成、以 q@tamee.org 連線、上傳測試檔成功且出現在「Volunteer Flow Sync 照片」資料夾、重新連線仍只有一個資料夾。Cloudflare 已設定 Google OAuth 5 個變數；Google Auth Platform 為 Internal。線上 /api/admin/drive/status 未登入回 401。
- PR #5 合併後 Cloudflare 正式部署成功（使用者確認）；線上 /api/health 200、/api/me 未登入回 authenticated:false、POST /api/dev/bootstrap-super-admin 回 404。合併後的正式環境登出／重新登入複測：通過（使用者手機確認）。
- Cloudflare 預覽建置（非 main 分支）曾顯示 Failed，原因未查；不影響正式部署，之後 PR 若再出現可請使用者貼建置記錄。
- Cloudflare Worker `volunteer-flow-sync`，網址 https://volunteer-flow-sync.q-7e3.workers.dev ，`keep_vars: true`。
- Cloudflare 設定：LINE_LOGIN_CHANNEL_ID / LINE_LOGIN_CALLBACK_URL（Text）、LINE_LOGIN_CHANNEL_SECRET / LINE_OAUTH_STATE_SECRET（Secret）、GCP_SERVICE_ACCOUNT_JSON（Secret）、DEV_API_TOKEN（Secret，已更換）、DEV_ENDPOINTS_ENABLED（Text，平時 false）、SESSION_HASH_SECRET（Secret）。
- Firebase / GCP：專案 `volunteer-flow-sync`（tamee.org 組織下；組織 2024 年前建立，服務帳號金鑰未被禁止）；Firestore Standard、Native、(default)、asia-east1；Rules 全部拒絕；服務帳號 vfs-worker（僅 roles/datastore.user），金鑰只在 Cloudflare Secret。
- Firestore 集合：users、sessions、admins（使用者本人 super_admin，2026-12-03 於主控台手動建立）、system/bootstrap（手動建立）、_poc_ping。
- 已完成並實測：Google Drive OAuth 連線（R06）、Phase 0 骨架、LINE Login、Firestore REST + transaction POC、正式 Session（30 天絕對／14 天閒置、HMAC 雜湊、CSRF、Origin 檢查）、/api/me 角色判斷、前端登入／登出、登出與重新登入（使用者確認）、第一位 super_admin。
- 技術限制備忘：不能新增 npm 套件（小G無法產生 lockfile；如需新增，由 Claude 產生 package.json + lockfile 交使用者上傳 claude/，小G以 blob SHA 搬移）；Workers 免費方案每請求 50 個子請求、6 個同時連線；不用 firebase-admin（gRPC）。race 測試端點在 60% 隨機衝突下觀察到最多 37 個子請求，只影響測試端點；正式報名 API 應以每個請求只處理一人為原則。

## 4. 下一步

1. **R08 已合併並實測通過**（PR #8 merge 6f08f7e）：使用者以第二個 LINE 帳號完成 Runbook 第 15 節 1～9 步。第二帳號起初無法登入，因 LINE Login Channel 為 Developing；改 Published 後解決。決策細節見 `claude/prompts/R08.md`。
2. **R09 已發出**（`claude/prompts/R09.md`，分支 phase-1/admin-security）：Claude 撰寫並測試的 5 個檔案（worker/admins.ts、worker/index.ts、src/App.tsx、src/AdminAccounts.tsx、public/_headers），使用者上傳為 claude/R09-*，小G以 blob SHA 搬移＋更新文件＋記錄 R08 實測。
   - 使用者決策：一般管理員從「所有登入過的帳號」中選（不限志工）。
   - API：GET /api/admin/accounts（super_admin；列 users＋admins＋volunteers）、POST /api/admin/accounts/{id}/grant-admin|revoke-admin（Origin＋CSRF；不能改自己與 super_admin；停用設 status disabled；updateTime／exists:false 前置條件；audit admin_grant／admin_revoke）。
   - CSP：default-src 'self'; script-src 'self'; style-src 'self' fonts.googleapis.com; font-src 'self' fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none' 等；Cloudflare 文件確認 _headers 只作用於靜態資源。本機 headless Chrome 確認無 CSP 違規、字型正常。
   - 登入速率限制：決定不做（D-023：無密碼、callback 需 state＋PKCE＋LINE 驗證才寫入）。
   - blob SHA：admins 75b835f…、index e42cc40…、App 49e0684…、AdminAccounts 6805413…、_headers cdd0d92…（完整值見 R09.md）。以 main 6f08f7e 為基準。
   - **已合併（merge commit 3fbd9f4）**。使用者實測 Runbook 第 16 節：步驟 1（看到管理員設定與帳號清單）、2（設為管理員）、4（停用）、6（頁面字型正常）通過；B 帳號端（看到管理員身分、停用後失權）暫時無法操作，未實測，由 admins.test 模擬涵蓋。Claude curl 正式站確認 / 與深層路徑皆有 6 個安全標頭，/api/admin/accounts 未登入回 401。下一輪 R 請小G記錄：Runbook 第 16 節對應結果、D-021／D-022 改實測通過、ROADMAP Phase 1 兩項打勾、README 更新。
   - PR #9（@ e45ebfe）複查通過：5 個檔案 blob SHA 全部相符、其他程式未動、文件正確、build／dry-run 過、與 main 試合併無衝突。已請使用者合併並測 Runbook 第 16 節；合併後 Claude 可自行 curl -I 正式站確認安全標頭。
   - （原步驟）小G回報後：確認分支 5 個檔案 SHA 相符、其他程式未動、文件正確；build＋6 組測試；合併後請使用者測 Runbook 第 16 節（需第二帳號登入過，設為管理員再停用），並用瀏覽器開發者工具或 curl -I 確認正式站回應有 Content-Security-Policy。
3. **R10 已發出**（`claude/prompts/R10.md`，分支 phase-2/scheduling，以 main 3fbd9f4 為基準）：Phase 2 任務、班次、先搶先贏排班。
   - 使用者決策（2026-12-04）：時間重疊不檢查；志工自行取消至開始前 24h（候補可到開始）；額滿可候補，管理員手動遞補（不自動）；每班次可設報名開放／截止時間。
   - 7 個檔案與 blob SHA：worker/scheduling.ts 3c3444e…（新增，約 670 行）、worker/firestore.ts a9f56b0…（加 runQuery）、worker/index.ts 46fbbf1…（加排班路由）、src/App.tsx 66e46e5…、src/AdminTasks.tsx 9a26ca9…、src/VolunteerShifts.tsx 5013034…、src/scheduleFormat.ts 7d20989…（完整值見 R10.md）。
   - API：GET /api/shifts；POST /api/shifts/{id}/register {allowWaitlist}、/cancel；admin：GET/POST /api/admin/tasks、POST /api/admin/tasks/{id}、GET/POST /api/admin/tasks/{id}/shifts、POST /api/admin/shifts/{id}、GET /api/admin/shifts/{id}/registrations、POST …/registrations/{sub}/promote|cancel、POST /api/admin/shifts/{id}/assign、GET /api/admin/volunteers。全部 transaction（inTransaction 重試 4 次 → 503 BUSY_TRY_AGAIN）；查詢都只用單欄位條件，不需複合索引。
   - 驗證：build／dry-run、7 組 305 項測試全過、headless Chrome 以 mock API 檢查兩個新畫面（無主控台錯誤、POST 內容正確、datetime-local 轉 +08:00）。
   - 小G回報後：確認 7 個 SHA、其他程式未動、文件（Runbook §17、D-024～D-027、DATA_MODEL、PRD、ROADMAP、DEV LOG §18、README）正確；build＋7 組測試；合併後請使用者照 Runbook §17 a～j 實測（自己帳號可先申請志工再自己核准）。
   - **PR #10（@ a6645be，分支 phase-2/scheduling，main 基準 5883cd7）複查通過**：7 個 blob SHA 全部相符、claude/ 未動、其他程式未動；9 個文件逐條對照 R10.md 正確；npm 10.9.2 ci／build／dry-run 過；7 組 305 項測試全過；與 main 試合併無衝突。已請使用者合併並照 Runbook §17 實測。下一輪 R 要請小G記錄 §17 結果、D-024 改實測通過、ROADMAP Phase 2 打勾、README。
   - （R10 時的小限制：prompt 輸入、名單按鈕過寬，已在 R11 改掉。）
4. **R10 已合併（PR #10，merge 70f0f7a）並實測通過**（使用者 2026-12-04「發布任務與測試目前都OK」；候補兩項需第二帳號，未實測）。
5. **R11 已發出**（`claude/prompts/R11.md`，分支 phase-2/scheduling-ui，以 main c37f327 為基準）：使用者 8 項修改——登入後上方分頁、錯誤訊息在按鈕下方、開始時間整點／半點、「報名」改「登記」／「先登記優先」、開始登記立即或自訂、複製任務、以時間長度（整數小時或區間）取代結束時間、登記開始／截止只整點並可不設截止。使用者選擇：維持兩層（任務→班次）、複製整個任務（選新日期整批位移）、時間長度只用整小時、上方分頁。
   - 11 個檔案：worker/scheduling.ts c3435a7…；src/App.tsx e2ea038…、AdminTasks.tsx 4dd88e2…、VolunteerShifts.tsx 089da82…、scheduleFormat.ts a6b341d…、AdminAccounts.tsx 6057564…、styles.css bf7e61c…；新增 ApplicationReview.tsx 8ef668a…、DrivePanel.tsx 16b6620…（照片上傳邏輯原封搬出 App.tsx）、Feedback.tsx 9fc5e90…、ShiftForm.tsx 54110c3…（完整值見 R11.md）。
   - 後端：shift 輸入改 startAt（UTC 分鐘 0/30、秒 0）＋durationHours（1～24 整數）＋durationMaxHours（null 或 > 下限）；endAt＝start＋最長；signupOpens/ClosesAt 必須整點；舊班次 durations() 由 endAt 換算；POST /api/admin/tasks/{id}/copy {title?, startDate}（不早於台灣今天，最多 100 班次，一次 commit，audit task_copy，copiedFrom）。不需複合索引。
   - 驗證：build／dry-run、7 組 338 項測試全過；headless Chrome 以 mock API 在 1280 與 390 寬度檢查所有分頁、錯誤訊息位於 .actions 之後、POST 內容正確。
   - **PR #11（@ 4d5d232，分支 phase-2/scheduling-ui，main 基準 a94b8f3）複查通過**：11 個 blob SHA 全部相符、claude/ 未動、其他程式未動；npm 10.9.2 ci／build／dry-run 過；7 組 338 項全過；與 main 試合併無衝突。文件只有一處錯：DATA_MODEL 把 durationHours／durationMaxHours 兩列加在 3.5 tasks，應在 3.6 shifts。決定先合併，**下一輪 R12 要請小G把這兩列移到 3.6**，並記錄 Runbook §18 實測結果、D-028～D-030 狀態、ROADMAP、README。
   - 小G回報後：確認 11 個 SHA、其他程式未動、文件（Runbook §17 結果與 §18、D-024/026/027 狀態、D-028～D-030、DATA_MODEL、PRD、SECURITY、ROADMAP、DEV LOG §19、HANDOFF_PROMPT、README）；build＋7 組測試；合併後請使用者照 Runbook §18 a～k 實測。
6. **R11 已合併（PR #11，merge 0061eb4）並實測全部通過**（使用者 2026-12-04）。
7. **R12 已發出**（`claude/prompts/R12.md`，分支 phase-2/task-list-titles，以 main 0061eb4 為基準）。使用者決定：任務列表卡片顯示摘要＋4 個快速按鈕（發布／改回草稿、＋新增班次、複製任務、關閉任務），可「展開班次」在同頁看名單／遞補／代排／停止登記（管理多在電腦），細部編輯進「細部管理」，已關閉預設隱藏；管理員職稱由 super_admin 指定時選填、之後可改，本人不能改，只影響顯示、權限不分。
   - 8 個檔案：worker/admins.ts 8c6f5fc…（grant-admin 可帶 {title}、新增 admin-title 端點、列表 adminTitle、audit admin_title）、worker/auth-api.ts 0367416…（/api/me 加 adminTitle）、worker/scheduling.ts d6028df…（listTasks 加 nextShiftAt／registeredTotal／capacityTotal／waitlistTotal）、src/App.tsx 095e96b…、src/AdminTasks.tsx aba6e89…、src/AdminAccounts.tsx f0c3e13…、src/styles.css d145eaf…、新增 src/AdminShiftCard.tsx 70e6185…（完整值見 R12.md）。
   - R12 文件同時修正 R11 的 DATA_MODEL 欄位位置錯誤（durationHours／durationMaxHours 移到 3.6 shifts）。
   - 驗證：build／dry-run、7 組 358 項全過；headless Chrome（mock API）檢查列表摘要、展開、遞補、新增／複製表單位置、顯示已關閉、細部管理、職稱表單與職稱身分欄（手機寬度）。
   - **PR #12（@ fb4c934，分支 phase-2/task-list-titles，main 基準 2f3c3b6）複查通過**：8 個 blob SHA 全部相符、claude/ 未動、其他程式未動；文件逐條對照 R12.md 正確（含 DATA_MODEL 欄位位置修正、Runbook §18 全部通過、§19 新增）；npm 10.9.2 ci／build／dry-run 過；7 組 358 項全過；與 main 試合併無衝突。已請使用者合併並照 Runbook §19 實測。
   - 小G回報後：確認 8 個 SHA、其他程式未動、文件（Runbook §18 結果與 §19、D-021/028/029/030、D-031、D-032、DATA_MODEL 修正、PRD、SECURITY、ROADMAP、DEV LOG §20、HANDOFF_PROMPT、README）；build＋7 組測試；合併後請使用者照 Runbook §19 a～j 實測（職稱需第二帳號看身分欄，可先只測設定與名單顯示）。
8. **R12 已合併（PR #12，merge 47d538b）**。使用者試用後回饋「細部管理多餘」，並要求盡快有可試營運的站點、報表直接進 Google 試算表。
9. **R13 已發出**（`claude/prompts/R13.md`，分支 phase-3/pilot-basics，以 main 47d538b 為基準）。使用者決定（2026-12-04）：補出勤確認、公告、志工名冊、刪除測試資料；報表＝班次登記名單＋志工名冊＋服務時數，直接同步到 Google 試算表、報表在試算表內自做；服務時數「標出席才算」，預設＝時間長度（區間取下限），可逐人改。
   - 16 個檔案（完整 SHA 見 R13.md）：worker/firestore.ts（doubleValue）、scheduling.ts（attendance 端點、/api/shifts/records、tasks/{id}/delete、shifts/{id}/delete、regValues 離開 active 清出勤、名單回 shift.started/defaultHours）、index.ts、新增 access.ts（getCaller/checkWrite/readJson/cleanText/auditWrite）、roster.ts（/api/admin/volunteer-roster 列表＋suspend/restore/rename）、announcements.ts（/api/announcements、/api/admin/announcements CRUD）、sheets.ts（/api/admin/reports/sheets、/sync：Drive files.create spreadsheet in folder → Sheets get/batchUpdate(addSheet fixed ids 101–105, delete default, freeze)/batchClear/values.batchUpdate USER_ENTERED，safeText 防公式注入，月份以 ' 前綴文字，doc systemIntegrations/googleSheetsExport）；src/App.tsx（分頁：我的班表、可登記班次、公告、志工申請、任務管理、志工名冊、申請審核、報表、管理員設定、雲端硬碟）、AdminTasks.tsx（無細部管理；7 天內結束班次留在展開清單）、AdminShiftCard.tsx（出勤、全部標出席、刪除班次）、VolunteerShifts.tsx（服務紀錄）、scheduleFormat.ts、styles.css、新增 VolunteerRoster.tsx、Announcements.tsx、Reports.tsx。
   - 使用者要做：GCP 專案 volunteer-flow-sync 啟用 Google Sheets API（drive.file 已涵蓋 Sheets API，不需重新授權）。
   - 驗證：build／dry-run、8 組 427 項全過；headless Chrome（mock API）檢查各分頁。
   - 小G回報後：確認 16 個 SHA、其他程式未動、文件（Runbook §19 細部管理列、§20、D-032 補充、D-033～D-037、DATA_MODEL、PRD、SECURITY、ROADMAP、DEV LOG §21、HANDOFF_PROMPT、README）；build＋8 組測試；合併後請使用者照 Runbook §20 實測，通過即可試營運。
   - Runbook §19（R12）除「細部管理」外尚未記錄實測結果；使用者回報後再一起記。
10. **R14 已發出**（`claude/prompts/R14.md`）：使用者要求志工與管理員自己上傳照片、標記上傳者，以超級管理員 Drive 代理上傳、檔名加識別碼。使用者選擇：識別碼＝志工編號（管理員在志工名冊填），沒填用 LINE sub 末 4 碼大寫；資料夾只依日期；志工只看自己的清單、管理員看全部；影片不限大小。
   - **R13 尚未被小G執行**（小G 2026-12-04 誤回 R12 狀態；main 上 claude/R13-* 16 檔 SHA 已核對正確）。R14 設計成接在 R13 後、**同一分支 phase-3/pilot-basics、同一個 PR**，小G先做 R13 再做 R14（R14.md 開頭有前置檢查）。
   - 12 個檔案（以 R13 為基礎，完整 SHA 見 R14.md）：worker/access.ts（Caller 加 realName/displayName/volunteerCode、uploaderCode()，batchGet 多讀 users）、photos.ts（auth 改 getCaller：admin 或 active 志工；taggedFileName；Drive description；session/photoUploads 存 originalFileName/uploaderCode/uploaderName；GET /api/photos/mine、/api/admin/photos?date=）、index.ts（/api/admin/photos 導到 photos）、roster.ts（volunteerCode/autoCode、POST …/{sub}/code，大寫、[A-Z0-9-]{1,12}、不可重複、audit volunteer_code）、sheets.ts（志工名冊加識別碼欄、新分頁「照片上傳」sheetId 106、counts.photos）、src/App.tsx（分頁「上傳照片」給 active 志工與管理員）、DrivePanel.tsx（只剩連線）、新增 PhotoUpload.tsx（上傳邏輯原封從 DrivePanel 搬來＋我的清單＋管理員全部紀錄）、VolunteerRoster.tsx（志工編號欄）、scheduleFormat.ts、Reports.tsx、styles.css。
   - 本機：/home/claude/quinnhung/volunteer 分支 local-r13（R13 commit）→ local-r14（R14 commit），都沒推。
   - 驗證：build／dry-run、8 組 449 項全過；headless 檢查上傳分頁（手機）、管理員紀錄、志工編號編輯。
   - 小G回報後：確認 R13 16 個＋R14 12 個 SHA（R14 沒取代的 7 個維持 R13 值）、文件（R13 部分＋R14：Runbook §21、D-019/D-037 補充、D-038、D-039、DATA_MODEL、PRD 5.5/8、SECURITY、ROADMAP Phase 4、DEV LOG §22、HANDOFF_PROMPT、README）；build＋8 組測試；合併前提醒使用者啟用 Google Sheets API；合併後照 Runbook §20＋§21 實測。
   - **PR #13（@ efe408c，分支 phase-3/pilot-basics，main 基準 3b6114f）程式複查通過**：19 個程式檔 blob SHA 全部相符（R13 中間 commit 5dee568 的 16 檔也相符）、claude/ 未動；npm 10.9.2 ci／build／dry-run 過；8 組 449 項全過；與 main 無衝突（已是最新）。已請使用者合併並照 Runbook §20＋§21 實測。
   - **文件未照指示改寫（小G自承），決定先合併、下一輪由 Claude 直接產出修正後的文件檔（小G 只用 SHA 搬）**，同時記錄 §19～§21 實測結果。待修：(1) D-019 仍寫「POC 僅 super_admin 可上傳」，要補 R14 已開放（D-038）；(2) D-032 仍寫「細部管理」，要補 R13 已移除；(3) D-033～D-037 標題格式改成「## D-0xx：標題」＋條列狀態，與前面一致；(4) DATA_MODEL：補充段落併入 3.3 volunteers、3.7 registrations、3.9 announcements、3.10 photoUploads、3.12 driveUploadSessions、新增 googleSheetsExport；§2 概覽與 3.8 attendance 標「不建立（出勤存在 registrations）」；§4 索引刪 attendance、photoUploads 改為 uploadedBy／date 單欄位查詢；刪檔尾兩段補充；(5) PRD 5.4 出勤規則、5.5 照片、§8 待確認刪已決定項目（照片可見範圍／檔案限制、Sheets 報表與同步方式），併入檔尾補充；(6) SECURITY 角色段加志工可上傳照片與看自己的上傳清單，併入補充；(7) ROADMAP 總表「出勤 未開始」、Phase 3／4 勾選項、遠期「GAS / Google Sheets 自動報表」改為 R13 手動同步；(8) README 的 R14 行在 License 後面，要移到功能清單；(9) Runbook §19「細部管理」結果欄改「R13 已移除，不需測試」，§20 報表列「五分頁」改六個；(10) HANDOFF_PROMPT 第六節狀態（仍寫 R12 待實測）整合檔尾兩段。
   - **PR #13 已合併（merge fd9c477）**；使用者 2026-12-04 回報測試未遇到問題、已啟用 Sheets API（R12 §19 也一併記為未遇到問題，已在回覆中請使用者指出沒實際測的項目）。
11. **R15 已發出**（`claude/prompts/R15.md`，新分支 phase-3/pilot-ui，以 main 226b9f0 為基準；本機 /home/claude/quinnhung/volunteer 分支 local-r15 commit 8bb5721，未推）。使用者要求：手機首頁精簡、一進來看到登入按鈕；電腦版減少非功能區；上傳清單加篩選與搜尋。
   - 15 個檔案（6 程式＋9 文件，**R15 起文件也由 Claude 寫，小G 只依 SHA 搬**；完整 SHA 見 R15.md）：worker/firestore.ts（runQuery 加 select 投影）、worker/photos.ts（parseListQuery／filterUploads：q、date＝YYYY-MM-DD 或 YYYY-MM、kind、uploader、limit 預設 30 最多 500；回 items/total/all/dates，管理員另回 uploaders；志工掃 2,000 筆、管理員 5,000 筆）、src/App.tsx（首頁單卡片；登入後細標題列；≥900px 左側分組選單 TAB_GROUPS，手機可滑動分頁列；離線才顯示提示列；頁尾移除）、src/PhotoUpload.tsx（上傳邏輯未動，清單改用 UploadList）、新增 src/UploadList.tsx（搜尋 300ms 延遲、日期依月份分組、類型、上傳者、顯示更多）、src/styles.css（刪除舊 hero／login／workspace／tab 樣式）、README、docs 8 份（PR #13 待修 10 項全部改寫入原章節、§19～§21 記結果、新增 §22、D-040、D-041、DEV LOG §23）。
   - 驗證：npm 10.9.2 ci／build／dry-run；8 組 470 項（photos 70→91，舊程式跑新檢查會失敗）；headless Chrome 390×844、375×667、1366×768：手機登入按鈕底部 271px，內容從 105px 開始（原約 300），電腦內容從 81px；側欄捲動固定；篩選參數正確。腳本 /home/claude/scripts/ui_r15_shell.py、ui_r15_photos.py（需 wrangler 相容日期暫改 2026-11-30，vite preview 重建後要重啟）。
   - 小G回報後：確認 15 個 SHA、main 基準 14 檔維持 R14 值、claude/ 未動；build＋8 組測試；試合併；合併後請使用者照 Runbook §22 實測（手機＋電腦）。
   - **PR #14（@ 330ec15，分支 phase-3/pilot-ui，main 基準 08c913c）複查通過**：除 claude/ 外與本機 local-r15 完全相同、claude/ 未動。已請使用者合併（R15 尚未實測，與 R16 一起測）。
12. **R16 已發出**（`claude/prompts/R16.md`，新分支 phase-3/menu-roster，**前提：PR #14 先合併**；本機 local-r16 commit cf92948 以 PR #14 330ec15 為基準，未推）。使用者要求：選單依「志工操作／管理員／超級管理員」分隔；志工名冊與申請審核合併、點一下修改（志工編號模式）、不能修改的用另一色粗體；超級管理員功能集中一個分頁。
   - 只改前端（後端不動，測試仍 470 項）：12 個檔案（src/App.tsx、VolunteerRoster.tsx、styles.css、scheduleFormat.ts、Reports.tsx＋7 份文件）並刪除 src/ApplicationReview.tsx（Git Data API tree sha:null）。完整 SHA 見 R16.md。
   - App.tsx：TabKey 去掉 review/accounts/drive、新增 system（「系統設定」= AdminAccounts＋DrivePanel 兩個 .settings-section）；TAB_GROUPS 志工操作／管理員／超級管理員；TAB_ALIAS review→roster、accounts/drive→system；Drive OAuth 回來改 #system；管理員載入 /api/admin/applications?status=pending 顯示 .nav-badge。
   - VolunteerRoster.tsx：同時讀 /api/admin/volunteer-roster 與 /api/admin/applications?status=all，列出 pending（最前）→志工→rejected；篩選 待審核／啟用中／已停權／未通過／全部（有待審核時預設待審核）；核准、拒絕（填原因再確定）；姓名／志工編號 .cell-edit 點一下就地編輯（Enter 存、Esc 取消）；系統資料 .cell-fixed（#2a4a6e 粗體）；手機 ≤640px 每人一張卡片（td data-label）；onChanged→refreshMe＋refreshPending。
   - 文件：D-020／D-021／D-035／D-040 補充、新增 D-042、D-043；PRD 5.2；Runbook §22 選單列更新、新增 §23；DEV LOG §24；ROADMAP、README、HANDOFF_PROMPT。
   - 驗證：ci／build／dry-run；8 組 470 項；headless（ui_r16.py）1366×768＋390×844：分組、徽章 2→1→0、核准／拒絕 POST 內容、Enter 改名、Esc、重複編號錯誤、手機按鈕在畫面內（scrollWidth 390）、#review／#drive 導向、志工只看到 4 個項目且無組名。
   - 小G回報後：確認 12 個 SHA、ApplicationReview.tsx 已刪、其他檔案與 main 相同；build＋8 組測試；試合併；合併後請使用者照 Runbook §22＋§23 實測。
   - PR #14 已合併（merge 596acb3）。**PR #15（@ 746d5e6，分支 phase-3/menu-roster，main 基準 58f2901）複查通過**：除 claude/ 外與本機 local-r16 完全相同（含刪除 ApplicationReview.tsx）、claude/ 未動、main 之後沒有新 commit。已請使用者合併並照 Runbook §22＋§23（手機＋電腦）實測；下一輪記錄結果。
13. **R17 已發出**（`claude/prompts/R17.md`，新分支 phase-3/news-feedback，以 main a0a940f（PR #15 merge）為基準；本機 local-r17，未推）。使用者要求：公告改為管理員功能、志工登入後上方看公告（置頂完整顯示）、新增「對外公開」顯示在未登入首頁、簡易 HTML 編輯器、依常見做法規劃；頁尾「問題回報」。使用者選擇（AskUserQuestion）：問題回報**先只存在網站**（不寄信；評估過 Cloudflare Email Service 需付費方案且網域信箱在 Google，Gmail API 用 gmail.send scope 可行但需啟用 Gmail API 並重新連線）；公告只分對象 public／volunteers；不做定時上下架；公告區每個分頁都顯示。
   - 20 個檔案（11 程式＋9 文件，完整 SHA 見 R17.md）：新增 worker/html.ts（白名單 sanitizer：p/div/br/strong/b/em/i/u/s/h3/h4/ul/ol/li/a/blockquote；a 只留 http/https/mailto href＋target/rel；script/style/iframe/svg 等連內容刪；開 block 時先關 p、刪空 p；存檔與讀取各清一次；textToHtml 轉舊純文字）、worker/issues.ts（POST /api/issue-reports：Origin 檢查、honeypot website、類別 login/shift/photo/ui/other、訊息 5～2000、聯絡 ≤100、每 IP（HMAC 雜湊）每小時 5 筆＋全站每日 200 筆，計數文件 issueReportLimits，windowStart 存 ISO 文字；GET/POST /api/admin/issue-reports 限 super_admin，回 newCount，audit issue_report_status）、worker/announcements.ts（audience、format html、文字 ≤5000／HTML ≤20000、GET /api/public/announcements 不需登入最多 10 則）、worker/index.ts；src/App.tsx（公告管理移到管理員組；AnnouncementBoard 放 app-main 上方；首頁 PublicNews；頁尾問題回報；系統設定加問題回報區與徽章）、Announcements.tsx（管理員專用、篩選、摘要、編輯器）、新增 AnnouncementViews.tsx（公告區：置頂可收合記在 localStorage vfs_board_folded，依 updatedAt 重新展開；其他列 3 則＋全部公告；NEW 7 天）、RichTextEditor.tsx（contentEditable＋execCommand，貼上純文字，連結用行內輸入、無選取時以 DOM 插入 a，避免 CSP inline style 錯誤）、IssueReport.tsx（對話框＋清單）、scheduleFormat.ts（錯誤文字）、styles.css。
   - 測試：新增 claude/tests/r17.test.ts（57 項，含 2000 次 sanitizer 隨機組合）；r13 公告字數上限檢查 2001→5001。9 組 527 項全過；舊程式跑 r17 會失敗。headless（ui_r17.py）390×844、1366×900 全部流程無主控台錯誤（含 CSP）。
   - 小G回報後：確認 20 個 SHA、5 個新檔、其他檔案與 main 相同；build＋9 組測試；試合併；合併後請使用者照 Runbook §24（可與 §22、§23 一起）實測。
   - **PR #16（@ dbab8ab，分支 phase-3/news-feedback，main 基準 06f44d7）複查通過**：除 claude/ 外與本機 local-r17（含手機公告列表寬度修正）完全相同、5 個新檔都在、claude/ 未動、main 之後沒有新 commit。已請使用者合併並照 Runbook §22～§24 實測；下一輪記錄結果。之後如要寄信：Gmail API（scope gmail.send 加到 drive.ts SCOPES、使用者啟用 Gmail API 並在系統設定重新連線）。
14. **PR #16 已合併並部署；使用者 2026-12-04 回報 Runbook §22～§24（R15～R17）測試通過。**
15. **R18 已發出**（`claude/prompts/R18.md`，新分支 phase-3/roster-batch-promo，以 main a3846a0 為基準；本機 local-r18，未推）。使用者 7 項要求：區塊顏色（尤其手機）；管理員不該看到超級管理員的停權按鈕；被停權者不顯示、「停權」改「註銷志工資格」、超級管理員可取消自己的；班次可複製＋批次建立；任務 LINE 宣傳文（附 /#open，格式依使用者給的 12 月、11 月範例）；問題回報可刪除（確認一次）；§22～§24 通過。
   - 24 個檔案（15 程式＋9 文件，完整 SHA 見 R18.md）：
     - worker/roster.ts：POST …/volunteer-roster/{sub}/revoke（刪 volunteers 文件 updateTime 前置；volunteerApplications 存在則 status revoked＋revokedAt/revokedBy；不能註銷別的 super_admin（只看 role，與 admins.ts 一致）→ 403 CANNOT_CHANGE_SUPER_ADMIN；可註銷自己；audit volunteer_revoke）；列表 batchGet 多讀 admins/{sub} 回 isSuperAdmin。suspend/restore API 保留。
     - worker/applications.ts：revoked 可重新申請（lastRejectedAt 沿用舊值）。
     - worker/scheduling.ts：POST /api/admin/tasks/{id}/shifts/batch {startAts[], durationHours, durationMaxHours, capacity, location, note, signupOpensAt}；最多 60、不可重複、每個都跑 checkTimes；一律 open、不設截止；一次 commit；audit shift_batch_create。
     - worker/issues.ts：POST /api/admin/issue-reports/{id}/delete（super_admin、updateTime 前置、audit issue_report_delete）。
     - 前端：VolunteerRoster（註銷志工資格／取消我的志工資格、super admin 列只顯示文字、已停權（舊）篩選只在有資料時出現、註銷後 onChanged 刷新角色）；新增 BatchShiftForm（日期範圍≤92 天、星期、最多 6 個開始時間、預覽日期可點掉、超過 60 停用）；ShiftForm 抽出 DurationFields；AdminTasks（＋新增班次分「一個班次／批次」、LINE 宣傳文、LINE 宣傳（多個任務）、任務卡片 task-{status} 色條）；AdminShiftCard（複製，需 taskId prop）；新增 promoText.ts（純函式：上班日合併、上午8:30起／14:00～17:00、名額與尚餘、月份標題）與 LinePromo.tsx（可編輯、clipboard 失敗時選取文字）；App（TAB_GROUPS 加 tone、tab-panel 外框、sessionStorage vfs-after-login 讓 /#open 登入後回來）；IssueReport（刪除＋行內確認）；styles（綠／藍／紫 --accent 變數）。檔名注意：promoText.ts 與 LinePromo.tsx 故意不同名，避免大小寫不分的檔案系統衝突。
   - 文件：D-035／D-042 補充、D-040～D-045 改為測試通過、新增 D-046～D-050；Runbook §22～§24 結果改「通過」、新增 §25；DEV LOG §26；DATA_MODEL（applications revoked、revokedAt/By；volunteers 註銷刪文件；issueReports 可刪除）、PRD、SECURITY、ROADMAP、README、HANDOFF_PROMPT。
   - 驗證：npm 10.9.2 ci／build／dry-run；10 組 563 項全過；headless（/home/claude/scripts/ui_r18.py）1366×900、390×844：批次預覽與 POST 內容、上限停用、複製帶入值、LINE 文字（單一／多任務、剪貼簿）、名冊按鈕與確認、刪除回報與取消、#open 登入後回來、無主控台錯誤。
   - 小G回報後：確認 24 個 SHA、3 個新檔、其他檔案與 main 相同；`git diff local-r18 origin/phase-3/roster-batch-promo -- . ':!claude'` 應為空；build＋10 組測試；合併後請使用者照 Runbook §25 實測。
   - **PR #17（@ 0f4463e，分支 phase-3/roster-batch-promo，main 基準 5b253bc）複查通過**：5b253bc 是 a3846a0 之後使用者上傳 claude/ 的 commit（只有 claude/ 變動）；分支除 claude/ 外與本機 local-r18 完全相同、claude/ 未動；npm 10.9.2 ci／build／dry-run 過；10 組 563 項全過；舊後端跑 r18 有 19 項失敗（新檢查有效）。已請使用者合併並照 Runbook §25 實測；下一輪記錄結果。
16. **PR #17 已合併（merge a86ace3）**；R18 Runbook §25 尚未回報實測結果。
17. **構想討論對話**（同專案另一個對話，只討論不改檔；專案文件 `claude/PRODUCT_BRIEF.md` 是給它的濃縮簡介）：結論以【討論結論】格式貼回開發對話，由 Claude 實作。2026-12-05 第一份結論：可登記班次清單檢視、任務類型（固定班次／彈性時段）、任務管理列表整理，分兩輪；第二輪（彈性時段）記在 docs D-052（Proposed，含已確認細節、待確認事項與風險），開始前要再跟使用者確認待確認事項。
18. **R19 已發出**（`claude/prompts/R19.md`，新分支 phase-3/task-archive-list，以 main a86ace3 為基準；本機 local-r19，未推）＝構想討論第一輪。
   - 15 個檔案（6 程式＋9 文件，完整 SHA 見 R19.md）：
     - worker/firestore.ts：QueryFilter 加 op "IN"（value string[] → arrayValue），單欄位、每次最多 30 個值。
     - worker/scheduling.ts：listTasks 改寫——未封存任務用 `taskId IN`（30 個一批，select 欄位）即時算 firstShiftAt／lastShiftEndAt／shiftCount（不含 cancelled）、ended、upcoming 摘要（同舊邏輯），再用 registrations `taskId IN` 算 pendingAttendance（active、attendance 非 present/absent、班次已開始且未取消）；closed 任務用存在任務上的 firstShiftAt／lastShiftEndAt／shiftCount／periodStoredAt（關閉封存時寫；R19 前已關閉的第一次列出時補存，一個 commit，失敗略過）；封存任務 upcoming 一律 0、pendingAttendance null。updateTask status closed 時一起寫期間。新增 POST /api/admin/tasks/archive {taskIds ≤50}（伺服器重查 NOT_FOUND／ALREADY_ARCHIVED／NOT_ENDED／ATTENDANCE_PENDING，回 archived＋skipped；audit task_archive；路由放在 tasks/{id} 前）。defaultServiceHours＝durationMaxHours ?? durationHours（markAttendance 與名單 defaultHours）。
     - worker/sheets.ts：TASK_STATUS closed →「已關閉封存」。
     - src/VolunteerShifts.tsx：可登記班次「卡片（依任務）／清單（依日期）」（localStorage vfs-open-layout）、日期區間篩選；清單 .day-group／.shift-row。
     - src/AdminTasks.tsx：狀態篩選 未封存（預設）／進行中／已結束／已關閉封存／全部（含筆數）、日期區間（與期間重疊）、名稱搜尋、清除篩選；期間文字；「已結束」「待確認出勤 N 人」標籤；關閉任務→關閉封存（確認文字提醒之後班次的登記人數與未確認出勤，成功訊息放在清單上方）；「一鍵封存已完成的任務（N）」；移除「顯示已關閉」勾選。任務類型篩選等第二輪。
   - 文件：D-033 改為區間取上限、新增 D-051（本輪）與 D-052（第二輪 Proposed）；DATA_MODEL 3.5 tasks 新欄位與 §4 IN 查詢；PRD 5.1／5.2／5.3／5.4；SECURITY audit task_archive；Runbook §26；DEV LOG §27；ROADMAP、README、HANDOFF_PROMPT。
   - 測試：新增 `claude/tests/r19.test.ts`（19 項）；r18.test.ts 的 mock matches 加 IN。**本機 /home/claude/tests/scheduling.test.ts 也改了但專案副本沒更新**：(1) mock `matches` 第一行後加 `if (f.op === "IN") return f.value.arrayValue.values.some((x: any) => x.stringValue === left.stringValue);`（關閉任務會用 IN 查詢）；(2)「present with default hours」改為預期 4（3～4 小時取上限）、「roster shows attendance…」的 serviceHours 與 defaultHours 也改 4。其他測試的 mock 若會呼叫任務列表或關閉任務，也要加同一行。11 組 582 項全過；舊後端跑 r19 有 14 項失敗。
   - headless：/home/claude/scripts/ui_r19.py（1366×900、390×844，無主控台錯誤、手機無橫向捲動）。
   - 小G回報後：確認 15 個 SHA、其他檔案與 main 相同；`git diff local-r19 origin/phase-3/task-archive-list -- . ':!claude'` 應為空；build＋11 組測試；合併後請使用者照 Runbook §26（可與 §25 一起）實測。
   - **PR #18（@ f7e61b4，分支 phase-3/task-archive-list，main 基準 e470381）複查通過**：e470381 是 a86ace3 之後使用者上傳 claude/ 的 commit（只有 claude/ 變動）；分支除 claude/ 外與本機 local-r19 完全相同、claude/ 未動；npm 10.9.2 ci／build／dry-run 過；11 組 582 項全過。已請使用者合併並照 Runbook §25＋§26 實測；下一輪記錄結果。
19. **PR #18 已合併（merge 66b8e3e）**；使用者 2026-12-05 回報 Runbook §25（R18）與 §26（R19）測試通過。
20. **R20 已發出**（`claude/prompts/R20.md`，新分支 phase-3/flexible-slots，以 main 66b8e3e 為基準；本機 local-r20，未推）。使用者要求：出席時數最多 8 小時、不要 0.5；班次時間長度也最多 8 小時（AskUserQuestion 確認）；開始第二輪彈性時段（D-052 待確認事項全部照 Claude 建議）；我的班表也加卡片／清單與日期篩選。
   - 19 個檔案（10 程式＋9 文件，完整 SHA 見 R20.md）：
     - worker/scheduling.ts：MAX_DURATION_HOURS 8（舊班次換算用 LEGACY_MAX_HOURS 24）、MAX_SERVICE_HOURS 8 且整數；REG_TIME_KEYS 加 startAt。彈性時段：tasks.kind（fixed／flexible，建立後 KIND_LOCKED）、totalCapacity（≤5000）、minHours／maxHours（flexTaskInput）；shifts.flexible=true、startAt＝最早可到、endAt＝結束、capacity null＝不限、durationHours／durationMaxHours＝任務時數（任務改時數時寫到每個時段，檢查 SLOT_TOO_SHORT／REGISTRATIONS_OUT_OF_RANGE；合計不能低於已登記 TOTAL_BELOW_REGISTERED）；flexSlotInput／checkSlot（長度 ≥ 最少時數、≤12 小時）、createShift／createSlotBatch（body.slots）／updateSlot（窗格改變時先查登記的 startAt）／copyTask 保留類型與 null 上限；每個彈性任務最多 300 個時段（slotRoom）。登記：register／promote／assign 先查該任務所有時段的路徑（taskShiftPaths），在交易內 batchGet 全部時段加總 registeredCount（taskActiveTotal）＝合計人次，不另存計數；chosenStart 驗證開始時間（半點、介於最早可到與 latestStartMs＝結束－最少時數）。SHIFT_FULL 回 taskFull；遞補／代排滿時 TASK_FULL。changeStart（POST /api/shifts/{id}/start、/api/admin/shifts/{id}/registrations/{sub}/start；志工新舊都要 >24h、管理員不限；audit registration_start_change）。cancelOwn 期限用 reg.startAt。defaultServiceHours(shift, reg)＝min(上限, floor(自己開始到結束), 8)。shiftView 加 kind、taskCapacity、taskRemaining、latestStartAt、myStartAt、remaining 可為 null；listVolunteerShifts 用 flexibleTotals（taskId IN）；listTasks 加 kind／totalCapacity／minHours／maxHours／activeTotal。
     - worker/sheets.ts：登記紀錄最後加「任務類型」「志工選的開始時間」，任務班次最後加「任務類型」「結束時間」「任務合計名額」（彈性不限上限顯示「不限」）。
     - 前端：scheduleFormat（shiftTimeText 支援 flexible、startChoices、hoursText、錯誤文字）；ShiftForm／BatchShiftForm 的 flexible 模式（slots、選填上限）；AdminTasks（建立時選類型、FlexibleFields、類型篩選、「時段」用語、摘要）；AdminShiftCard（flexible prop、名單改開始時間、每人 defaultHours、1～8 小時選單保留舊小數值）；VolunteerShifts 重寫（選開始時間登記、我的班表修改開始時間、我的班表卡片／清單與日期篩選，localStorage vfs-mine-layout）；promoText（彈性：合計名額用任務、可自行安排到場時間、值勤至少 N 小時）。
   - 文件：D-028／D-033 補充、D-046～D-051 狀態改測試通過、D-052 改 Accepted（實作細節與已知限制）、新增 D-053；DATA_MODEL tasks／shifts／registrations；PRD、SECURITY（registration_start_change）、Runbook §25、§26 通過與新增 §27、DEV LOG §28、ROADMAP、README、HANDOFF_PROMPT。
   - 測試：新增 `claude/tests/r20.test.ts`（41 項，含 10 人在 20% 交易衝突下跨時段搶 4 個合計名額不超賣）；r19 的「explicit hours」改 2；**本機 scheduling.test.ts 另有兩處改動未同步到專案副本**：除了 R19 註記的 IN mock 與預設時數 4，還有「present with 1.5 hours」改為 hours 2（integerValue "2"）、無效時數加 1.5 與 9，以及名單與服務紀錄的 1.5 改為 2。12 組 623 項全過；舊後端跑 r20 會中斷。
   - headless：/home/claude/scripts/ui_r20.py（1366×900、390×844，無主控台錯誤、手機無橫向捲動）。
   - 小G回報後：確認 19 個 SHA；`git diff local-r20 origin/phase-3/flexible-slots -- . ':!claude'` 應為空；build＋12 組測試；合併後請使用者照 Runbook §27 實測。
21. 試營運後：視回饋調整；未做的有相簿瀏覽、Audit Log 查閱介面、LINE 推播（非 V1）。出勤、公告與管理功能。開始前要問使用者出勤狀態與統計口徑（PRD 第 8 節）。
22. 歷史紀錄：R05～R07 細節見 `claude/prompts/`；PR #5（c75d2c7）、#6（db3d551）、#7（2449c35）皆已合併。殘留小問題：上傳清單取消後重選同檔會有重複 React key（Phase 4 處理）。
23. 可考慮把模擬測試放進 repo（tests/），讓審查更可重現。
