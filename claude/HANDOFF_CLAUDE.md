# Claude 交接：Volunteer Flow Sync 技術審查（2026-12-03）

給下一個 Claude 對話：開始時先讀本文件，再到 GitHub 確認最新狀態（不要假設本文件之後狀態未變）。

## 1. 分工與工作方式（使用者已確認）

- 使用者（Quinn，專案擁有者，tamee.org 網域管理員）：決策、各平台後台操作、轉貼 prompt、按 PR 合併。偏好繁體中文、逐步且有明確選單路徑的操作說明。
- 小G（ChatGPT）：透過 GitHub API 寫入程式與文件、開 PR、在 PR 留言回報。**無法 clone、無法執行 npm / typecheck / build。**
- Claude：技術審查與技術指示。repo 是公開的，直接 clone 檢查，不需使用者貼程式碼。
- 每次給小G的工作：在對話中提供**完整 prompt**（用 4 個反引號的 text 區塊，內含所有步驟、限制、完成條件），編號 R01、R02…。
- 每個 prompt 的「回報」段落必須要求小G另外整理最多 5 行的【轉貼給 Claude】核心回報（Rxx 完成｜PR #｜分支｜最新 commit；typecheck/build；未完成或偏離；待確認問題）。使用者只轉貼這段。
- 使用者只會把檔案上傳到 main 的 `claude/`；需要搬到其他位置時由小G做。大檔（如 lockfile）一律用 Git Data API 引用既有 blob SHA 複製，並比對 SHA，禁止重打內容。
- 規則：不直接 commit 到 main；功能分支 → Draft PR → Claude 複查 → 使用者以 Create a merge commit 合併並刪除分支。Cloudflare production branch = main。
- 使用者截圖曾露出 DEV_API_TOKEN，提醒截圖前遮住密碼；已建議更換。

## 2. 審查方法（每個 PR）

1. `git clone https://github.com/Quinnhung/volunteer`（公開），checkout PR 分支。
2. 用 Cloudflare 建置環境同版 npm：`npx -y npm@10.9.2 ci` → `npm run build`（含 typecheck）。
3. 讀 worker/ 與 src/ 的 diff，對照 docs/SECURITY.md。
4. 跑模擬測試：本專案文件 `claude/tests/poc.test.ts`（Firestore REST、JWT 簽章驗證、race 交易含隨機衝突、子請求數）與 `claude/tests/session.test.ts`（LINE callback、Session、CSRF、登出、過期/閒置）。放在 `/home/claude/tests/`，repo 在 `/home/claude/quinnhung/volunteer`，用 repo 的 `node_modules/.bin/esbuild x.test.ts --bundle --platform=node --format=esm --outfile=x.test.mjs && node x.test.mjs`。
   - R05 會移除 bootstrap 端點，session.test.ts 中 bootstrap 那段需刪除或改為「應回 404」。
5. GitHub PR 頁用 WebFetch 會有快取，部署結果請使用者看 Cloudflare「部署」頁。

## 3. 目前系統狀態

- Repo：Quinnhung/Volunteer；main 最新為 PR #4 合併（a6c3aaa）。R05（移除 bootstrap 端點、記錄 Session 實測）已發給小G，待複查。
- Cloudflare Worker `volunteer-flow-sync`，網址 https://volunteer-flow-sync.q-7e3.workers.dev ，`keep_vars: true`。
- Cloudflare 設定：LINE_LOGIN_CHANNEL_ID / LINE_LOGIN_CALLBACK_URL（Text）、LINE_LOGIN_CHANNEL_SECRET / LINE_OAUTH_STATE_SECRET（Secret）、GCP_SERVICE_ACCOUNT_JSON（Secret）、DEV_API_TOKEN（Secret）、DEV_ENDPOINTS_ENABLED（Text，平時 false）、SESSION_HASH_SECRET（Secret）。
- Firebase / GCP：專案 `volunteer-flow-sync`（tamee.org 組織下；組織 2024 年前建立，服務帳號金鑰未被禁止）；Firestore Standard、Native、(default)、asia-east1；Rules 全部拒絕；服務帳號 vfs-worker（僅 roles/datastore.user），金鑰只在 Cloudflare Secret。
- Firestore 集合：users、sessions、admins（使用者本人 super_admin，2026-12-03 於主控台手動建立）、system/bootstrap（手動建立，封住初始化）、_poc_ping。
- 已完成：Phase 0 骨架、LINE Login、Firestore REST + transaction POC（實測通過）、正式 Session（30 天絕對／14 天閒置、HMAC 雜湊、CSRF、Origin 檢查）、/api/me 角色判斷、前端登入／登出。
- 技術限制備忘：不能新增 npm 套件（小G無法產生 lockfile；如需新增，由 Claude 產生 package.json + lockfile 交使用者上傳 claude/，小G以 blob SHA 搬移）；Workers 免費方案每請求 50 個子請求、6 個同時連線；不用 firebase-admin（gRPC）。

## 4. 下一步建議

- R05 合併後：Phase 0 剩 Google Drive 照片上傳 POC（OAuth 7 天 refresh token 問題需處理：OAuth app 需發佈為 In production；drive.file 屬非敏感範圍）。
- Phase 1（志工申請／審核、管理員頁面）需先向使用者確認業務規則：申請表欄位、拒絕後可否重新申請等（見 docs/ROADMAP.md、docs/PRD.md）。
- 可考慮把模擬測試放進 repo（tests/），讓審查更可重現。
