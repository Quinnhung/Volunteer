# Claude 交接：Volunteer Flow Sync 技術審查（2026-12-03 更新：PR #7 R07 複查通過，待合併與實測）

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
- 使用者截圖曾露出 DEV_API_TOKEN，已更換；提醒截圖前遮住密碼。

## 2. 審查方法（每個 PR）

1. `git clone https://github.com/Quinnhung/volunteer` 到 `/home/claude/quinnhung/volunteer`（公開；已存在就 fetch），checkout PR 分支，確認 HEAD 與回報的 SHA 相同。
2. 用 Cloudflare 建置環境同版 npm：`npx -y npm@10.9.2 ci` → `npm run build`（含 typecheck）→ `npx wrangler deploy --dry-run`。
3. 讀 worker/ 與 src/ 的 diff，對照 docs/SECURITY.md；文件變更逐條對照該輪 prompt（`claude/prompts/`）。
4. 跑模擬測試：本專案文件 `claude/tests/poc.test.ts`（23 項：Firestore REST、JWT 簽章、race 交易含隨機衝突、子請求數、bootstrap 應回 404）、`claude/tests/photos.test.ts`（55 項，R07 起：分段上傳全模擬，含權限、格式／大小／日期驗證、同日期併發建資料夾、offset、檔頭、Drive 只收部分、最後回應遺失、過期、取消、空間滿、不外洩 Session URI）、`claude/tests/drive.test.ts`（49 項，R06 起：Google OAuth／Drive 全模擬，含 state Cookie 竄改／過期／跨 Session、帳號不符、scope 缺、PKCE、加密保存、資料夾沿用、refresh、invalid_grant、不外洩 token）與 `claude/tests/session.test.ts`（37 項：LINE callback、Session、CSRF、登出與重新登入、閒置／絕對期限、bootstrap 應回 404、主控台手動初始化後的角色、Session 文件讀取後被刪除時不建立殘缺文件）。放在 `/home/claude/tests/`，用 repo 的 `node_modules/.bin/esbuild x.test.ts --bundle --platform=node --format=esm --outfile=x.test.mjs && node x.test.mjs`。
   - 要確認新檢查真的有效：`git checkout origin/main -- worker/` 後再跑一次（應失敗），跑完 `git checkout <PR 分支> -- worker/` 還原。
5. GitHub API：`gh api` 對這個 repo 沒有權限（公開 repo 只開放 git 讀取，不需要為此要求 push 權限）。PR 描述與留言用 WebFetch 讀 PR 頁；同站連續抓會被限流，一次抓一頁。部署結果以使用者看 Cloudflare「部署」頁為準。

## 3. 目前系統狀態

- Repo：Quinnhung/Volunteer；PR #6（R06）以 merge commit db3d551 合併，之後 main 只有使用者上傳 claude/ 檔案的 commit。repo 的 claude/ 有使用者上傳的交接、測試、prompt 副本，以本專案文件為準。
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

1. **PR #6（R06，phase-0/drive-oauth @ eb46429）已複查通過**：小G第一次未動工，改用 `claude/prompts/R06-continue.md` 分三階段完成。build 通過；poc 23、session 37、drive 48 項中 47 過。唯一失敗是邊界情況：Google 若回傳 expires_in ≤ 300 秒，getDriveAccessToken 的 refreshPromise 不會清除，之後一直回傳舊 token（Google 實際給 3599 秒，不影響）。與 main 試合併無衝突（main 多了使用者上傳的 claude/R06*.md）。
   - 留給 R07 一併修：(a) getDriveAccessToken 的 finally 一律 `refreshPromise = null`；(b) callback 檢查舊資料夾時只有 404 或 trashed 才建新資料夾，其他錯誤回 drive_failed，避免暫時錯誤產生重複資料夾；(c) 前端 status 讀取失敗時顯示錯誤而非一直「載入中」。
   - 已合併並實測通過。R07 要請小G把 Runbook 第 13 節測試表前 3 項與第 6 項改為「通過（2026-12-03）」；「非 super_admin 回 403」「其他帳號被拒」兩項未實測，標「Claude 模擬測試通過」；D-018 狀態改為實測通過。
2. **R07 已發出**（`claude/prompts/R07.md`，分 4 階段）：使用者決策：照片 JPEG／PNG／HEIC／HEIF 上限 30 MiB；影片 MP4／MOV 不設上限（以 Drive 空間為限）；上傳時由使用者選日期，存到主資料夾下 YYYY-MM-DD 子資料夾；POC 只開放 super_admin。設計：8 MiB 分段經 Worker 轉送 Drive resumable upload（Session URI AES-GCM 加密存 driveUploadSessions，AAD 與 Refresh Token 不同）、offset 必須等於 uploadedBytes、首段檢查檔頭、GET 查詢進度（bytes */total）、DELETE 取消、driveFolders/{date} 以 exists:false 防重複建資料夾、完成寫 photoUploads。也包含 R06 三個小修正與 Runbook 第 13 節實測結果。
   - 進度：小G每次只完成一個階段。階段 1（phase-0/photo-upload @ 4b9f764）已複查通過：三項修正與匯出正確，build 過，drive 49／poc 23／session 37 全過（含新增「檢查資料夾遇 Drive 500 → drive_failed 不新建」）。已請使用者讓小G繼續階段 2～4。
   - **PR #7（@ 8e6b337）複查：建置失敗**（App.tsx super_admin 分支兩個 section 未用 Fragment 包；photos.ts 的 Meta 型別缺 Date，12 處 TS2322）。本機補上後 typecheck／build 過，photos 55／drive 49／session 37／poc 23 全過。另有：photos.ts 兩個未使用函式（driveError 含錯誤型別轉換、checkActive）、前端同一檔案可重複加入清單、DATA_MODEL 概覽表一行含字面 \n。已發 R07-1（`claude/prompts/R07-1.md`）一次修正；指示已在副本上模擬驗證可通過 typecheck。
   - **R07-1（PR #7 @ 01a98e7）已複查通過**：只改 App.tsx、photos.ts、DATA_MODEL.md；build／dry-run 過；photos 55／drive 49／session 37／poc 23 全過；與 main 試合併無衝突。殘留小問題（不阻擋）：取消後重選同一檔案會產生相同 React key 的第二筆，之後 Phase 4 正式上傳介面再處理。已請使用者合併並做 Runbook 第 14 節手機實測（重點：8 MiB 分段是否超過 Workers 免費方案 CPU 限制，若 1102／暫停頻繁就把 CHUNK_SIZE 降為 4 MiB）。
   - 原複查重點（已完成）：需新寫 photos.test.ts（模擬 Drive resumable：308 Range、200 完成、404 過期、檔頭、offset 不符、非本人 404、同日期併發建資料夾）；注意 Workers 免費方案單請求 10 ms CPU，8 MiB arrayBuffer 是否會超時需實測，必要時降為 4 MiB。
3. Phase 1（志工申請／審核、管理員頁面）需先向使用者確認業務規則：申請表欄位、拒絕後可否重新申請等（見 docs/ROADMAP.md、docs/PRD.md）。
4. 可考慮把模擬測試放進 repo（tests/），讓審查更可重現。
