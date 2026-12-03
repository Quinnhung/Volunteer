# R01：PR #1 審查結果與合併前修正

- 日期：2026-12-03
- 審查：Claude
- 對象：PR #1「Phase 0：建立純網頁骨架與 LINE Login 驗證 POC」（`phase-0/scaffold` → `main`），HEAD `b98e9e8`
- 前一份：無（第一份）
- 結論：**程式碼通過審查，可以合併。** 合併前請小G完成第 3 節的文件修正；lockfile 由專案擁有者上傳。Claude 複查後，由專案擁有者依第 5 節合併。

## 1. Claude 已實際驗證

| 項目 | 結果 |
|---|---|
| GitHub 狀態 | PR #1 Open／Draft，20 commits，HEAD `b98e9e8`，與交接文件一致 |
| 與 `main` 試合併 | 無衝突 |
| `npm install` → `npm run typecheck` → `npm run build` | 通過（Node 22、npm 10） |
| `wrangler deploy --dry-run` | 通過 |
| 線上 `GET /api/health` | `{"status":"ok",...}` |
| 線上 `GET /api/auth/line/diagnostics` | 六項皆為 `true` |
| 線上 `GET /api/auth/line/start` | 302 導向 LINE，帶 `code_challenge_method=S256`、state、nonce；`__Host-` Cookie 具 HttpOnly、Secure、SameSite=Lax、Max-Age=300 |
| 線上 SPA 深層路徑 | 回傳 200 與 index.html（fallback 正常） |

`worker/index.ts` 的 LINE Login 流程（HMAC 簽章 state Cookie、PKCE S256、nonce、Verify ID Token API、claims 檢查、Token 不回傳也不記錄）符合 `docs/SECURITY.md`，本次不需要修改程式碼。

無法從外部確認的部分：Cloudflare 後台各變數的類型（Text／Secret）與 LINE Developers 後台設定。diagnostics 只能證明值存在。

## 2. 發現的問題

### 合併前處理

**A. 沒有 `package-lock.json`**

每次 Cloudflare 建置都會重新解析 `^` 版本範圍，同一個 commit 隔天建置可能裝到不同版本。另外，直接用 `npm install` 產生的 lockfile 會讓 `npm ci` 失敗：`vite` 8 的 optional peer `@types/node`（`^20.19.0 || >=22.12.0`）和 `wrangler` → `cloudflare` SDK 帶進來的 `@types/node@18` 衝突。

處理方式（Claude 已完成並驗證）：

- `package.json` 的 devDependencies 新增 `"@types/node": "^22.20.7"`，其他內容不變。
- 產生 `package-lock.json`，並在乾淨目錄用 npm 10.9.2（Cloudflare 建置環境預設版本）執行 `npm ci` → typecheck → build，全部通過，打包結果與原本相同。
- 由專案擁有者直接上傳到 `phase-0/scaffold` 分支根目錄。**小G 不要編輯或重新產生這兩個檔案。**

**B. 文件不一致**：見第 3 節 T1–T4。

### 記錄到 ROADMAP，之後處理

- **C.** 靜態頁面沒有安全標頭（CSP、frame-ancestors、Referrer-Policy 等）。Phase 1 以 `public/_headers` 處理。
- **D.** `src/styles.css` 用 `@import` 載入 Google Fonts（含 Noto Sans TC），會拖慢手機第一次顯示，之後設定 CSP 也要放行 Google 網域。Phase 1 做 UI 時再評估。
- **E.** Cloudflare 正式部署分支目前是 `phase-0/scaffold`。PR #1 合併時改為 `main`，之後新功能一律從 `main` 開分支、走 PR。
- **F.** `/api/auth/line/diagnostics` 目前公開，只回傳布林值，風險低，先維持。測試／診斷端點的開關規範會在 R02 一起定義。

## 3. 小G 任務

- 分支：`phase-0/scaffold`（PR #1）
- 這一輪只改文件。每次 push 都會觸發正式部署，請盡量合成一到兩個 commit，訊息以 `docs:` 開頭。

### T1　README.md

- 刪除「文件索引」中重複的兩行（「開發歷程紀錄」與「新對話交接 Prompt」各留一行）。
- 完成條件：文件索引共 9 行，沒有重複。

### T2　docs/ARCHITECTURE.md

- 第一行標題改為 `# 系統架構（ARCHITECTURE）`（刪掉多出的 `.3`）。
- 檔頭改為：版本 `V1.2 Phase 0 LINE Login POC verified`、更新日期 `2026-12-03`、狀態「LINE Login POC 已完成真實帳號驗證；Firestore 與 Google Drive 待串接」。
- 完成條件：標題與檔頭三行如上，其他段落不動。

### T3　同步決策與流程文件

**1. `docs/DECISIONS.md`**：在 D-011 之後新增以下內容（照抄）：

```markdown
## D-012：main 為正式部署分支

- 狀態：Accepted（PR #1 合併時生效）
- 決策：PR #1 合併後，Cloudflare Workers Builds 的 production branch 由 `phase-0/scaffold` 改為 `main`。
- 新功能一律從 `main` 建立功能分支（例如 `phase-0/firestore-poc`），經 Pull Request 與 Claude 審查後合併。
- 不直接 commit 到 `main`；唯一例外是專案擁有者上傳 `claude/` 內的審查指示文件。

## D-013：鎖定依賴版本

- 狀態：Accepted
- 決策：提交 `package-lock.json`，Cloudflare 建置依 lockfile 安裝（npm ci）。
- `@types/node` 明列為 devDependency（`^22.20.7`），解決 vite optional peer 與 wrangler 相依套件的版本衝突，否則 `npm ci` 會失敗。
- 修改依賴時，`package.json` 與 `package-lock.json` 必須在同一個 commit 一起更新。
```

**2. `docs/ROADMAP.md`**

- 檔頭更新日期 2026-12-03。
- 「B. Cloudflare 與網站」新增兩項：
  - `[x] 加入 package-lock.json，Cloudflare 依 lockfile 安裝（R01）`：先確認分支上已有 `package-lock.json`，還沒有就標 `[ ]`，並在回報說明。
  - `[ ] PR #1 合併時將 Cloudflare production branch 改為 main`
- 「Phase 1」新增兩項：
  - `[ ] 靜態資產安全標頭（public/_headers：CSP、frame-ancestors、Referrer-Policy 等）`
  - `[ ] 評估字型載入方式（目前 styles.css 以 @import 載入 Google Fonts）`

**3. `docs/PHASE0_RUNBOOK.md`** 第 8 節「目前 Cloudflare Git 部署設定」：

- Branch 改寫為：`phase-0/scaffold`（PR #1 合併時改為 `main`）
- 新增一行：依賴安裝：依 `package-lock.json`（npm ci）

**4. `docs/DEVELOPMENT_LOG.md`**：新增「## 9. 2026-12-03 Claude 技術審查 R01」，條列：

- 審查對象與結論（程式碼通過，可合併）。
- 第 1 節驗證結果摘要。
- lockfile 問題與處理方式（第 2 節 A）。
- 分支策略調整（D-012）。

**5. `docs/HANDOFF_PROMPT.md`**

- 在「一、專案目標」之前新增一節（照抄）：

```markdown
## 協作方式（2026-12-03 起）

- 技術審查與技術指示：Claude。指示文件放在 `main` 分支的 `claude/` 資料夾，依 R01、R02… 編號。
- 開始工作前，先讀 `claude/README.md` 和編號最大的 R 文件，依指示執行。
- 小G 負責修改程式與文件、commit 及 PR；完成後在對應 PR 留言回報，不在 `claude/` 內新增或修改檔案。
- 專案擁有者負責決策、後台操作、上傳 Claude 提供的檔案及合併 PR。
```

- 「三、目前 GitHub 狀態」補上：PR #1 已通過 Claude 審查（R01）；合併後 production branch 改為 `main`，之後的開發分支從 `main` 建立。
- 「七、現在請開始」改為：先讀 `claude/` 最新的 R 文件並依指示執行。Firebase／Firestore 的決策與後台操作，由專案擁有者與 Claude 確認後再以 R 文件交辦。

T3 完成條件：五個檔案都已更新；`docs/` 內凡提到 Cloudflare build branch 為 `phase-0/scaffold` 的地方，都註明「PR #1 合併時改為 main」。

### T4　PR #1 描述

- 勾選已完成項目：npm install／typecheck／build（Cloudflare 建置與 Claude 驗證）、真實 LINE Channel 端到端測試（2026-12-03）、Cloudflare Worker 部署。
- 新增一行：「Claude 審查（R01）：程式碼通過，合併前修正見 `claude/R01_pr1-review.md`」。
- 保持 Draft。
- 完成後依 `claude/README.md` 的格式在 PR 留言回報。

## 4. 這一輪不要做

- 不要修改 `worker/`、`src/`、`package.json`、`package-lock.json`、`wrangler.jsonc`。
- 不要合併 PR，也不要取消 Draft。
- 不要開始 Firestore 相關程式，也不要請使用者建立 Firebase 專案或 Service Account 金鑰；等 R02。

## 5. 合併流程（Claude 複查通過後，由專案擁有者執行）

1. Cloudflare 後台：`volunteer-flow-sync` → Settings → Build → Branch control，把 production branch 改為 `main` 並儲存。
2. 接著到 GitHub PR #1：按「Ready for review」，再按「Merge pull request」，方式選 **Create a merge commit**（保留文件中引用的 commit SHA）。
3. 合併會觸發 `main` 的正式部署。確認 Cloudflare 建置成功後，打開 `/api/health` 與 `/api/auth/line/diagnostics` 檢查，並**用手機**走一次 LINE 登入（同時補上 Runbook 的「手機瀏覽器登入」測試）。
4. 在 PR 頁面按「Delete branch」刪除 `phase-0/scaffold`。

第 1、2 步之間不要有其他 push 到 `main`。

## 6. 下一份：R02 Firestore POC

等專案擁有者確認 Firebase／Google Cloud 專案與 Firestore 區域後發出。R02 會定義：Worker 存取 Firestore 的方式、IAM 與 Secret 名稱、測試端點的開關規範、併發搶名額的驗收方式。R02 發出前不要開始相關工作。
