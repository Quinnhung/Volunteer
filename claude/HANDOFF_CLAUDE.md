# Claude 交接：Volunteer Flow Sync 技術審查（2026-12-03 更新：Phase 0 完成；R08 複查中）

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
4. 跑模擬測試：本專案文件 `claude/tests/poc.test.ts`（23 項：Firestore REST、JWT 簽章、race 交易含隨機衝突、子請求數、bootstrap 應回 404）、`claude/tests/applications.test.ts`（43 項，R08 起：申請同意／姓名驗證、重複送出、被拒重送保留次數與 lastRejectedAt 為 timestamp、非管理員與停用管理員 403、admin 可審核、兩人同時核准只成功一次、核准後 /api/me 為 volunteer、不洩漏 LINE sub）、`claude/tests/photos.test.ts`（55 項，R07 起：分段上傳全模擬，含權限、格式／大小／日期驗證、同日期併發建資料夾、offset、檔頭、Drive 只收部分、最後回應遺失、過期、取消、空間滿、不外洩 Session URI）、`claude/tests/drive.test.ts`（49 項，R06 起：Google OAuth／Drive 全模擬，含 state Cookie 竄改／過期／跨 Session、帳號不符、scope 缺、PKCE、加密保存、資料夾沿用、refresh、invalid_grant、不外洩 token）與 `claude/tests/session.test.ts`（37 項：LINE callback、Session、CSRF、登出與重新登入、閒置／絕對期限、bootstrap 應回 404、主控台手動初始化後的角色、Session 文件讀取後被刪除時不建立殘缺文件）。放在 `/home/claude/tests/`，用 repo 的 `node_modules/.bin/esbuild x.test.ts --bundle --platform=node --format=esm --outfile=x.test.mjs && node x.test.mjs`。
   - 要確認新檢查真的有效：`git checkout origin/main -- worker/` 後再跑一次（應失敗），跑完 `git checkout <PR 分支> -- worker/` 還原。
5. GitHub API：`gh api` 對這個 repo 沒有權限（公開 repo 只開放 git 讀取，不需要為此要求 push 權限）。PR 描述與留言用 WebFetch 讀 PR 頁；同站連續抓會被限流，一次抓一頁。部署結果以使用者看 Cloudflare「部署」頁為準。

## 3. 目前系統狀態

- Repo：Quinnhung/Volunteer；PR #6（R06）以 merge commit db3d551 合併，之後 main 只有使用者上傳 claude/ 檔案的 commit。repo 的 claude/ 有使用者上傳的交接、測試、prompt 副本，以本專案文件為準。
- **Phase 0 全部完成（2026-12-03）**：PR #7（R07＋R07-1）以 merge commit 2449c35 合併；使用者手機實測 Runbook 第 14 節主要項目全部通過：照片＋短影片上傳完成並出現在「Volunteer Flow Sync 照片/2026-12-03」、畫質為原檔、飛航模式中斷後續傳、關閉分頁後重選同檔續傳。8 MiB 分段在 Workers 免費方案下未遇到 CPU 問題。線上 POST /api/photos/uploads 未登入回 401。
  - 待下一輪 R 請小G記錄：Runbook 第 14 節已實測項（JPEG/HEIC 依實際、短影片、飛航模式續傳、關頁續傳、Drive 日期資料夾）改「通過（2026-12-03）」，其餘（30 MiB 拒絕、不支援格式、取消後重傳、Firestore 紀錄、同日期單一資料夾）標「Claude 模擬測試通過」；D-019 改實測通過；ROADMAP Phase 0 驗收兩項 Drive 打勾、里程碑 Google Drive 改完成。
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

1. **R08 已發出**（`claude/prompts/R08.md`，3 階段，分支 phase-1/applications）：Phase 1 志工申請與審核。使用者決策（2026-12-03）：
   - 志工名冊約 21 位，在使用者自己的 Excel，**不放上網站、不匯入**；網站只記「真實姓名 ↔ LINE 帳號」。
   - 申請只填真實姓名（不收手機），必勾個資告知同意（版本 2026-12-03-v1，告知文字由 Claude 草擬，使用者可再改）。
   - 管理員對照 Excel 人工核准；super_admin 與 admin 都能審核；被拒可隨時重新申請，保留 rejectedCount；結果只在網站顯示。
   - 設計：worker/applications.ts；GET /api/applications/me、POST /api/applications、GET /api/admin/applications?status=、POST /api/admin/applications/{id}/approve|reject；審核以 getDocument 的 updateTime 作 currentDocument 前置條件；核准建立 volunteers/{sub}（exists:false）；所有動作寫 auditLogs。R08 也請小G補記 Phase 0 實測結果。
   - **PR #8（@ cbf9761）複查：建置失敗**（App.tsx 兩個 useEffect 相依陣列寫 account?.roles…，TS2339）。另有：lastRejectedAt 存成字串而非 timestamp；審核備註以列表 index 記錄。已發 R08-1（`claude/prompts/R08-1.md`），修正已在副本驗證：build 過，applications 43／photos 55／drive 49／session 37／poc 23 全過。後端其餘邏輯正確（updateTime 前置條件、並發核准只成功一次）。
   - R08-1 回來後：確認只改 App.tsx、applications.ts，重跑 build 與五組測試，合併後帶使用者做 Runbook 第 15 節實測（需第二個 LINE 帳號當申請者）。
   - （已完成）複查要寫 applications.test.ts：未勾同意、姓名驗證、重複送出、被拒重送保留次數、非管理員 403、admin 可審核、並發審核只成功一次、核准後 /api/me 顯示 volunteer active、不回傳 reviewedBy／LINE sub 給一般使用者。
   - Phase 1 後續：public/_headers 安全標頭、登入速率限制、super_admin 新增／停用 admin 的介面。
2. 歷史紀錄：R05～R07 細節見 `claude/prompts/`；PR #5（c75d2c7）、#6（db3d551）、#7（2449c35）皆已合併。殘留小問題：上傳清單取消後重選同檔會有重複 React key（Phase 4 處理）。
3. 可考慮把模擬測試放進 repo（tests/），讓審查更可重現。
