# Claude 交接：Volunteer Flow Sync 技術審查（2026-12-03 更新：R05 複查後）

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
4. 跑模擬測試：本專案文件 `claude/tests/poc.test.ts`（23 項：Firestore REST、JWT 簽章、race 交易含隨機衝突、子請求數、bootstrap 應回 404）與 `claude/tests/session.test.ts`（37 項：LINE callback、Session、CSRF、登出與重新登入、閒置／絕對期限、bootstrap 應回 404、主控台手動初始化後的角色、Session 文件讀取後被刪除時不建立殘缺文件）。放在 `/home/claude/tests/`，用 repo 的 `node_modules/.bin/esbuild x.test.ts --bundle --platform=node --format=esm --outfile=x.test.mjs && node x.test.mjs`。
   - 要確認新檢查真的有效：`git checkout origin/main -- worker/` 後再跑一次（應失敗），跑完 `git checkout <PR 分支> -- worker/` 還原。
5. GitHub API：`gh api` 對這個 repo 沒有權限（公開 repo 只開放 git 讀取，不需要為此要求 push 權限）。PR 描述與留言用 WebFetch 讀 PR 頁；同站連續抓會被限流，一次抓一頁。部署結果以使用者看 Cloudflare「部署」頁為準。

## 3. 目前系統狀態

- Repo：Quinnhung/Volunteer；main 最新 4e45b1a（使用者上傳 claude/ 下的交接與測試檔，那是舊版，以本專案文件為準）；最近一次程式合併為 PR #4（a6c3aaa）。
- **PR #5（R05，Draft，phase-0/session-followup @ 16f4d96）已複查：**
  - 程式正確：bootstrap 端點、randomAuditId 與不再使用的 import 已移除（worker/、src/ 搜尋 bootstrap 為 0）；isAuthorized、health、race、DELETE race 未變；session.ts 的 lastSeenAt 更新與 revokeSession 都加了 `currentDocument: { exists: true }`。
  - 本機 npm ci／typecheck／build／wrangler deploy 與 versions upload 的 dry-run 全過；兩組模擬測試全過，新檢查在 main 上會失敗（確認有效）。
  - 已知行為：Session 文件若在讀取後、撤銷前被刪除，登出回 502 且不清 Cookie。目前沒有任何程式會刪 Session 文件，可接受。
  - 文件需補正 → 已發 **R05-1**（`claude/prompts/R05-1.md`）：登出與重新登入改記「通過」（使用者 2026-12-03 確認）、Runbook 第 10 節「待測試」、HANDOFF_PROMPT「尚待實測」、恢復 PR #3 merge commit `e7398ae…`、DATA_MODEL 3.15 搬回第 3 節並更新說明、session.ts 一行縮排、DEVELOPMENT_LOG 記錄 Claude 複查。
  - Cloudflare：PR 頁的機器人留言顯示 16f4d96 預覽建置 Failed（Not deployed）。本機同版建置通過，PR #4 當時也有「1 check failed」，合併後正式部署正常，推測不是程式問題。已請使用者看建置記錄；R05-1 的新 commit 會再觸發一次預覽建置。
- Cloudflare Worker `volunteer-flow-sync`，網址 https://volunteer-flow-sync.q-7e3.workers.dev ，`keep_vars: true`。
- Cloudflare 設定：LINE_LOGIN_CHANNEL_ID / LINE_LOGIN_CALLBACK_URL（Text）、LINE_LOGIN_CHANNEL_SECRET / LINE_OAUTH_STATE_SECRET（Secret）、GCP_SERVICE_ACCOUNT_JSON（Secret）、DEV_API_TOKEN（Secret，已更換）、DEV_ENDPOINTS_ENABLED（Text，平時 false）、SESSION_HASH_SECRET（Secret）。
- Firebase / GCP：專案 `volunteer-flow-sync`（tamee.org 組織下；組織 2024 年前建立，服務帳號金鑰未被禁止）；Firestore Standard、Native、(default)、asia-east1；Rules 全部拒絕；服務帳號 vfs-worker（僅 roles/datastore.user），金鑰只在 Cloudflare Secret。
- Firestore 集合：users、sessions、admins（使用者本人 super_admin，2026-12-03 於主控台手動建立）、system/bootstrap（手動建立）、_poc_ping。
- 已完成並實測：Phase 0 骨架、LINE Login、Firestore REST + transaction POC、正式 Session（30 天絕對／14 天閒置、HMAC 雜湊、CSRF、Origin 檢查）、/api/me 角色判斷、前端登入／登出、登出與重新登入（使用者確認）、第一位 super_admin。
- 技術限制備忘：不能新增 npm 套件（小G無法產生 lockfile；如需新增，由 Claude 產生 package.json + lockfile 交使用者上傳 claude/，小G以 blob SHA 搬移）；Workers 免費方案每請求 50 個子請求、6 個同時連線；不用 firebase-admin（gRPC）。race 測試端點在 60% 隨機衝突下觀察到最多 37 個子請求，只影響測試端點；正式報名 API 應以每個請求只處理一人為原則。

## 4. 下一步

1. 小G回報 R05-1 後複查：
   - 只改了 R05-1 允許的 5 個檔案；session.ts 與 16f4d96 相比只差一行行首空白。
   - docs/ 與 README.md 搜尋「登出結果」「待測試」「尚待 Cloudflare Production 實測」皆 0 筆；DATA_MODEL「3.15」只出現 1 次且在「## 4.」之前；HANDOFF_PROMPT 有 `e7398ae02284e37ac1ce6879cf5de5faa6e235d6`；DEVELOPMENT_LOG 結尾有「### Claude 複查（R05）」。
   - 重跑 build 與兩組測試；確認新 commit 的 Cloudflare 預覽建置結果，或看使用者貼的錯誤記錄。
2. 通過後帶使用者合併 PR #5（Ready for review → Create a merge commit → Delete branch），確認 main 部署「就緒」。合併後建議再測一次登出（確認新版撤銷寫入在正式環境正常）。
3. R06：Google Drive 照片上傳 POC。注意 OAuth 測試模式 refresh token 7 天失效；GCP 專案在 tamee.org 組織下，若上傳目的地是 tamee.org 帳號的 My Drive，可評估同意畫面設為 Internal（待查證），否則需 External 並發佈為 In production；drive.file 屬非敏感範圍。R06 新增 Google OAuth 變數時，一併同步 docs/SECURITY.md 第 7 節環境變數清單（目前列 FIREBASE_*，缺 LINE_OAUTH_STATE_SECRET、GCP_SERVICE_ACCOUNT_JSON、DEV_*）。
4. Phase 1（志工申請／審核、管理員頁面）需先向使用者確認業務規則：申請表欄位、拒絕後可否重新申請等（見 docs/ROADMAP.md、docs/PRD.md）。
5. 可考慮把模擬測試放進 repo（tests/），讓審查更可重現。
