# Phase 0 開發與驗證手冊

- 版本：0.2.0
- 日期：2026-12-03
- 目標：建立純網頁 + Cloudflare Worker 骨架，完成 LINE Login 身分驗證 POC，並記錄實際部署及驗證結果。

## 1. 本機需求

- Node.js 22.12.0 以上
- npm 10 以上
- Git
- LINE Developers Console 的 LINE Login Channel
- Cloudflare 帳號（部署時需要）

## 2. 本機安裝與啟動

在 Repository 根目錄執行：

```bash
npm install
cp .env.example .dev.vars
```

Windows PowerShell：

```powershell
Copy-Item .env.example .dev.vars
```

編輯 .dev.vars，填入 LINE Login Channel 設定。不要將真實值提交到 Git。

產生隨機 state secret：

```bash
openssl rand -base64 32
```

啟動：

```bash
npm run dev
```

預設 Vite 位址為 http://localhost:5173。

## 3. LINE Developers Console 設定

1. LINE Login Channel 建立於既有 Messaging API Channel 所屬的同一 Provider。
2. LINE Login Channel 啟用 Web App。
3. Cloudflare 測試 Callback URL：

   `https://volunteer-flow-sync.q-7e3.workers.dev/api/auth/line/callback`

4. 本機 Callback URL（若要本機測試）：

   `http://localhost:5173/api/auth/line/callback`

   LINE Login Channel 可依測試環境需要登記多個 Callback URL；請以 LINE Developers Console 實際接受的設定為準。
5. LINE Login scope：`openid profile`；目前不請求 email。
6. 本專案 V1 是一般網站，不需要 LIFF。

## 4. Cloudflare Worker 環境變數

Worker 名稱：`volunteer-flow-sync`

目前測試網址：

`https://volunteer-flow-sync.q-7e3.workers.dev`

請在 Cloudflare Worker 的 Production 環境設定：

| 名稱 | 類型 | 說明 |
|---|---|---|
| `LINE_LOGIN_CHANNEL_ID` | Text / Variable | LINE Login Channel ID |
| `LINE_LOGIN_CHANNEL_SECRET` | Secret | LINE Login Channel Secret |
| `LINE_LOGIN_CALLBACK_URL` | Text / Variable | 上述 HTTPS Callback URL |
| `LINE_OAUTH_STATE_SECRET` | Secret | 獨立隨機值，至少 32 字元；不可拿 Channel Secret 代替 |
| `SESSION_HASH_SECRET` | Secret | Session ID 雜湊及 CSRF token 衍生用獨立隨機值，至少 32 字元 |

注意：
- 以上名稱必須完全一致；舊名稱 `LINE_CHANNEL_ID`、`LINE_CHANNEL_SECRET` 不會被目前程式讀取。
- 不要把任何 Secret 貼到對話、GitHub、前端或 Log。
- `wrangler.jsonc` 已設定 `keep_vars: true`，用來保留 Dashboard Variables；仍須分別確認 Secret 設定正確。
- 若診斷結果不符，先檢查 Worker 的 Production 環境、名稱、類型及值是否為空，不要重建 LINE Channel。

## 5. API 自我檢查

健康檢查：

```text
GET /api/health
```

LINE 設定摘要：

```text
GET /api/auth/line/config
```

安全診斷（只回傳是否存在及長度檢查布林值，不回傳秘密值）：

```text
GET /api/auth/line/diagnostics
```

預期診斷結果：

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

正式上線前應檢查是否移除或限制 diagnostics endpoint，避免公開不必要的設定狀態資訊。

## 6. LINE Login POC 已實作的安全措施

- Authorization Code Flow。
- 每次登入產生獨立 state、nonce 及 PKCE code_verifier。
- 使用 PKCE S256 code_challenge。
- state / nonce / verifier / expiry 放在有 HMAC 簽章的 HttpOnly Cookie。
- Cookie 使用 Secure、HttpOnly、SameSite=Lax、Path=/ 及五分鐘有效期限。
- 後端交換 authorization code，不將 Channel Secret 暴露前端。
- 後端呼叫 LINE Verify ID Token API，提供預期 Channel ID 與 nonce。
- 驗證 issuer、audience、nonce、subject 及 token expiration。
- 不將 Access Token 或 ID Token 傳回瀏覽器、不記錄 Token。
- Callback 完成或失敗後清除 OAuth state Cookie。

## 7. R04 正式 Session 與超級管理員初始化（待實測）

R04 已實作以下功能，尚待 Cloudflare Production 環境實際驗證：

- LINE ID Token 驗證成功後，建立 Firestore 使用者資料及正式網站 Session。
- Session Cookie 為 HttpOnly、Secure、SameSite=Lax、Path=/；絕對期限 30 天，閒置期限 14 天。
- `GET /api/me` 從 Firestore 讀取使用者及角色，不信任前端角色資料。
- `POST /api/auth/logout` 檢查 Origin 與 CSRF token，並撤銷 Session。
- `POST /api/dev/bootstrap-super-admin` 受測試端點開關、Bearer Token、Origin 及有效 Session 保護，只能初始化一次。

尚待實作的項目包括志工申請及審核流程、其他業務 API 的完整權限中介層，以及登入速率限制。

## 8. 後續待實作項目

LINE Login POC 已完成身分驗證；R04 已實作網站 Session 與角色查詢，尚待第 11 節實測。志工申請及管理員日常授權流程仍未完成。

後續待實作：
- 志工申請及管理員審核。
- 管理員日常授權、角色變更及停權流程（R04 僅完成第一位 super_admin 初始化）。
- 其他業務 API 的完整權限中介層。
- 所有寫入型業務 API 的 CSRF / Origin 檢查及登入速率限制。
- 正式網域 Callback URL 及正式環境 Secrets 管理。

完成第 11 節實測前，不要將 R04 程式視為正式登入已通過線上驗收。

## 9. Cloudflare 部署

登入 Cloudflare：

```bash
npx wrangler login
```

部署：

```bash
npm run deploy
```

目前 Cloudflare Git 部署設定：
- Repository：`Quinnhung/Volunteer`
- Branch：`main`（2026-12-03 起）
- 依賴安裝：依 `package-lock.json`（npm ci）
- Build command：`npm run build`
- Deploy command：`npx wrangler deploy`
- Root directory：`/`

Cloudflare 2026-12-02 Build 已完成 Bun install、typecheck、Vite build 及 Worker deploy。正式部署仍應以最新 Cloudflare Deployments 記錄為準。

## 10. Phase 0 實際驗證紀錄

驗證日期：2026-12-03
環境：Cloudflare Worker Production（workers.dev 測試網址）
測試帳號：實際 LINE 帳號；不記錄 LINE UID、Token 或個人識別資訊。

| 測試項目 | 結果 | 備註 |
|---|---|---|
| Cloudflare 依賴安裝 | 通過 | Build log 顯示 Bun install 成功 |
| TypeScript typecheck | 通過 | Cloudflare Build 成功 |
| Vite build | 通過 | Cloudflare Build 成功 |
| Worker deploy | 通過 | Worker 與 Static Assets 部署成功 |
| `/api/health` | 通過 | 曾確認回傳健康狀態 |
| LINE config | 通過 | 最終 `configured: true` |
| LINE 設定診斷 | 通過 | 六項布林結果皆為 true |
| LINE OAuth redirect | 通過 | 實際導向 LINE 授權頁 |
| PKCE + state + nonce 流程 | 通過 | Callback 完成且身分驗證成功 |
| LINE Token 交換 | 通過 | 成功取得並在後端使用 ID Token |
| LINE ID Token Verify | 通過 | 顯示「LINE 身分驗證成功」 |
| 手機瀏覽器登入 | 通過 | 2026-12-03 專案擁有者以手機實測 |
| 正式網站 Session | 待測試 | R04 已實作，實測項目見第 11 節 |
| Firestore | POC 通過 | Worker 連線及 transaction 已實測，見 docs/FIRESTORE_POC.md |

### 設定問題排除紀錄

- 初次設定使用了舊變數名稱 `LINE_CHANNEL_ID`、`LINE_CHANNEL_SECRET`，與程式實際讀取的名稱不一致。
- 改為 `LINE_LOGIN_CHANNEL_ID`、`LINE_LOGIN_CHANNEL_SECRET`、`LINE_LOGIN_CALLBACK_URL`、`LINE_OAUTH_STATE_SECRET` 後，前三項明文設定仍未進入 Worker 執行環境。
- 新增安全診斷 API 確認實際綁定狀態。
- 在 `wrangler.jsonc` 加入 `keep_vars: true` 並重新部署後，四項設定均成功讀取。
- 最終診斷：`channelIdPresent=true`、`channelSecretPresent=true`、`callbackUrlPresent=true`、`stateSecretPresent=true`、`stateSecretLengthValid=true`、`configured=true`。
- 未在紀錄中保存任何 Secret 值。

## 11. 正式 Session 測試

### Cloudflare 設定

新增以下 Production Secret：

- `SESSION_HASH_SECRET`：Secret，至少 32 字元，使用獨立隨機值；不得與 LINE OAuth State Secret 共用，也不可寫入 repo 或 Log。

超級管理員初始化測試期間，需暫時將既有 `DEV_ENDPOINTS_ENABLED` 設為 `true`，完成後立即改回 `false` 並重新部署。初始化端點仍須提供正確 Bearer Token、同源 Origin 與有效 Session。

### 測試項目

| 測試項目 | 預期結果 | 結果 |
|---|---|---|
| LINE 登入後首頁顯示名稱與身分 | 顯示登入者名稱及 Firestore 判定角色 | 待測試 |
| 重新整理首頁 | 仍維持登入狀態 | 待測試 |
| 登出 | Session 撤銷並回到未登入狀態 | 待測試 |
| 超級管理員初始化 | 第一次成功，回傳角色 super_admin | 待測試 |
| 第二次初始化 | 回傳 `ALREADY_BOOTSTRAPPED` | 待測試 |
| 測試完成後關閉端點 | `DEV_ENDPOINTS_ENABLED=false`，端點回 404 | 待測試 |

## 12. 下一步

先依本手冊第 11 節完成正式 Session 與第一位 super_admin 初始化的 Cloudflare Production 實測，再由 Claude 指派後續工作。Firestore 連線與交易 POC 已完成；正式業務資料結構及志工流程仍依 `docs/ROADMAP.md` 規劃。
