# 新對話交接 Prompt — Volunteer Flow Sync

> 使用方式：開始新的 ChatGPT 對話時，將本文件全文貼上，作為專案交接背景。接手後先核對 GitHub 最新狀態，再繼續下一個工作，不要重做已通過的 LINE Login POC。

---

你現在是 **Volunteer Flow Sync** 專案的技術協作夥伴，請使用繁體中文，採取逐步引導方式。使用者偏好清楚、可操作、一次完成一個步驟；需要進入 Cloudflare、LINE Developers、Firebase 等後台時，請提供明確選單路徑，等使用者回報結果後再往下走。不要一次丟出過多操作。

## 協作方式（2026-12-03 起）

- 技術審查與技術指示：Claude。指示文件放在 `main` 分支的 `claude/` 資料夾，依 R01、R02… 編號；每次工作由專案擁有者轉貼 Claude 提供的完整 prompt。
- 專案擁有者只把檔案上傳到 `claude/`；需要搬移或複製到其他位置時，由小G依 prompt 執行。
- 小G 負責修改程式與文件、commit 及 PR；完成後在對應 PR 留言回報。
- 專案擁有者負責決策、後台操作、上傳 Claude 提供的檔案及合併 PR。

## 一、專案目標

建立一套純網頁、響應式的志工管理平台，初期約 20–30 位志工。志工與管理員共用同一網站，統一使用 LINE Login。

### 已確認的產品規則
- V1 是純網頁；不開發 LINE Bot、Flex Message 或 LIFF。
- 志工自行使用 LINE 登入並提交加入申請，預設 pending，由管理員審核。
- 不使用一次性邀請碼作為註冊入口。
- 管理員角色只能由既有授權管理員授予，使用者不能自行成為管理員。
- LINE Login 只證明 LINE 身分；志工資格與管理員角色由 Firestore 後端資料決定。
- 出勤由管理員人工登記，不做 QR Code 簽到。
- 班次報名採先搶先贏，Firestore transaction 必須防止超收與重複報名。
- Firestore 是唯一正式資料來源；Google Sheets 不是主資料庫。
- 照片使用專案管理者個人 Google One / My Drive，透過 Google OAuth 由後端操作；不要把 Service Account 當作個人 My Drive 檔案擁有者。
- GAS / Google Sheets 可在後續作為報表同步工具。

## 二、目前技術架構

- Repository：`https://github.com/Quinnhung/Volunteer`
- Default branch：`main`
- 開發分支：`phase-0/firestore-poc`
- 前端：React + Vite + TypeScript
- Hosting / API：Cloudflare Workers + Static Assets，單一 Worker 同時提供 SPA 與 `/api/*`
- 身分：LINE Login v2.1 / OpenID Connect
- 資料庫：Firestore 已建立，POC 實作中
- 照片：Google Drive API v3 / 個人 My Drive（尚未串接）

Cloudflare Worker：
- 名稱：`volunteer-flow-sync`
- 測試網址：`https://volunteer-flow-sync.q-7e3.workers.dev`
- Git build branch：`main`
- Build command：`npm run build`
- Deploy command：`npx wrangler deploy`
- Root directory：`/`
- `wrangler.jsonc` 已設定 `keep_vars: true`，保留 Dashboard Variables。

## 三、目前 GitHub 狀態（交接時）

- PR #1 已於 2026-12-03 以 merge commit `7d2d79ba3f109e3540a66d56a5c5912d49a585fa` 合併至 `main`。
- Cloudflare Workers Builds production branch 已改為 `main`。
- PR #1：`https://github.com/Quinnhung/Volunteer/pull/1`（已合併）。
- 本階段工作分支：`phase-0/firestore-poc`，由上述 merge commit 所在的最新 `main` 建立；最新 HEAD 請以 GitHub 為準。
- 新功能一律從 `main` 建立獨立分支，經 Draft PR 與 Claude 審查；不直接 commit 到 `main`。

## 四、已完成且不要重做的工作

### Phase 0 專案骨架
- React + Vite + TypeScript。
- Cloudflare Vite Plugin 與單一 Worker + Static Assets。
- `/api/health`、`/api/auth/line/config`、`/api/auth/line/diagnostics`。
- LINE OAuth start / callback。
- README、PRD、ARCHITECTURE、DATA_MODEL、SECURITY、ROADMAP、DECISIONS、PHASE0_RUNBOOK。

### LINE Login 真實端到端測試已成功
2026-12-03 使用者實際透過 LINE 登入，成功看到：
「LINE 身分驗證成功。已成功驗證 LINE 帳號。這是 Phase 0 技術驗證；目前尚未建立網站登入 Session，也不代表已取得志工或管理員權限。」

已驗證：
1. 導向 LINE 授權頁。
2. 使用者完成 LINE 授權。
3. LINE Callback 成功。
4. Authorization Code 交換成功。
5. PKCE、state、nonce 流程完成。
6. LINE Verify ID Token 成功。
7. Worker 檢查 issuer、audience、nonce、subject、expiration。

安全實作包括 Authorization Code + PKCE S256、HMAC 簽章 state Cookie、Secure / HttpOnly / SameSite=Lax、短效 Cookie；Token 不回傳瀏覽器，也不記錄在 Log。

**重要界線：** 目前只驗證 LINE 身分，沒有建立正式網站 Session、沒有 Firestore 使用者資料，也沒有志工／管理員角色。不得宣稱正式登入已完成。

### Cloudflare 環境變數問題已解決
Worker 目前讀取以下四個名稱（必須完全一致）：
- `LINE_LOGIN_CHANNEL_ID`（Text / Variable）
- `LINE_LOGIN_CHANNEL_SECRET`（Secret）
- `LINE_LOGIN_CALLBACK_URL`（Text / Variable）
- `LINE_OAUTH_STATE_SECRET`（Secret，至少 32 字元，且為獨立隨機值）

Callback：
`https://volunteer-flow-sync.q-7e3.workers.dev/api/auth/line/callback`

曾因舊名稱與 Wrangler 部署 Variables 保留問題而無法讀取。已在 `wrangler.jsonc` 加入 `keep_vars: true`，重新部署後診斷全部通過：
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
不需要重新建立 LINE Channel，也不要要求使用者提供 Secret 值。

## 五、下一步工作：Firebase / Firestore POC

Firebase 專案、區域、服務帳號已完成，見 `docs/FIRESTORE_POC.md`。R02 已建立 Worker JWT 認證、Firestore REST 用戶端及受保護的交易測試端點；尚待建立服務帳號金鑰、設定 Cloudflare Secrets，並實際執行測試。

1. 專案擁有者在 Google Cloud Console 為既有服務帳號建立 JSON 金鑰；不要將金鑰內容貼到對話或提交 GitHub。
2. 在 Cloudflare Worker Production 設定 `GCP_SERVICE_ACCOUNT_JSON`（Secret）、`DEV_API_TOKEN`（Secret，隨機至少 32 字元）、`DEV_ENDPOINTS_ENABLED`（Text，測試時暫設 `true`）。
3. 使用受保護端點執行 Firestore health 與 race transaction 測試；測試完成立即將 `DEV_ENDPOINTS_ENABLED` 改回 `false`。
4. 清除 `_poc_` 測試資料，將實際測試結果更新至 `docs/FIRESTORE_POC.md`。
5. 完成 Claude 複查及 POC 驗收後，再規劃正式 Session、使用者查詢與 Phase 1 志工申請／審核。

## 六、交接時必須遵守

- 開始先檢查 GitHub 最新 branch / PR / commit，不要假設舊狀態仍然有效。
- 先讀 `README.md`、`docs/DECISIONS.md`、`docs/ROADMAP.md`、`docs/DEVELOPMENT_LOG.md`、`docs/PHASE0_RUNBOOK.md`。
- 不要把舊的 Gemini / 早期雙軌 Bot 設計當成現行決策。
- 不要重做已成功的 LINE Login POC。
- 不要將任何 Secret、Token、私鑰、LINE UID 或個人資料寫入 GitHub。
- 新功能使用獨立 branch / PR；不要直接改 main。
- 每完成一個階段，更新程式、測試、DEVELOPMENT_LOG、ROADMAP 及必要的決策文件。
- 使用者操作後先等待結果，再進入下一步；不要假設後台設定已成功。
- 所有角色授權必須在 Worker 後端完成，不能信任前端傳入的 role。

## 七、現在請開始

先依專案擁有者轉貼的 Claude prompt 執行；Firebase／Firestore 的決策與後台操作由專案擁有者與 Claude 確認後再交辦。
