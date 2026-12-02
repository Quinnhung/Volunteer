# Phase 0 開發與驗證手冊

- 版本：0.1.0
- 日期：2026-12-02
- 目標：建立可本機執行的純網頁 + Cloudflare Worker 骨架，並完成 LINE Login 最小身分驗證 POC。

## 1. 本機需求

- Node.js 22.12.0 以上
- npm 10 以上
- Git
- LINE Developers Console 的 LINE Login Channel（測試時需可使用的 LINE 帳號）
- Cloudflare 帳號（只有部署預覽時需要）

## 2. 安裝與啟動

在 Repository 根目錄執行：

```bash
npm install
cp .env.example .dev.vars
```

Windows PowerShell 可使用：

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

1. 確認既有 Messaging API Channel 所屬 Provider。
2. 確認或建立同一 Provider 底下的 LINE Login Channel。
3. 啟用 Web App Login。
4. 將本機 Callback URL 加入 LINE Login Channel 的 Callback URL 清單：

   http://localhost:5173/api/auth/line/callback

   LINE Login 安全檢查清單建議使用 HTTPS。若 Developers Console 不接受 localhost 的 HTTP Callback，請先部署 Cloudflare Workers 預覽網址或使用 HTTPS 開發通道，再把該 HTTPS Callback URL 登記到 Channel。

5. 將 Channel ID、Channel Secret 填入 .dev.vars。
6. LINE Login V1 目前只請求 openid、profile scope；不請求 email。
7. 本機登入成功後，確認頁面顯示「LINE 身分驗證成功」。

LINE Login Channel 不需要在這個階段加入 LIFF；本專案 V1 是一般網站。

## 4. API 自我檢查

健康檢查：

```bash
curl http://localhost:5173/api/health
```

LINE 設定狀態：

```bash
curl http://localhost:5173/api/auth/line/config
```

未設定 Channel 時，LINE Login 按鈕應維持停用狀態，/api/auth/line/config 回傳 configured=false，登入啟動 API 回傳 503，而不是建立一個假登入結果。

## 5. 這個 POC 已實作的安全措施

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

## 6. POC 尚未完成的部分

這個 POC 只證明 LINE 身分驗證可通過，不會建立正式網站 Session，也不會授予志工或管理員角色。

下一個開發階段必須實作：

- Firestore 使用者查詢及首次申請紀錄。
- 志工申請及管理員審核。
- 後端 Session 儲存、Cookie 發送、登出及撤銷。
- 管理員權限初始化與角色授權。
- API 層級的權限中介層。
- CSRF / Origin 檢查與登入速率限制。
- 正式網域 Callback URL 及 Cloudflare Secrets。

不要將 POC 驗證成功畫面當作正式登入成功。

## 7. Cloudflare 部署預覽

先登入 Cloudflare：

```bash
npx wrangler login
```

部署：

```bash
npm run deploy
```

在 Cloudflare Worker 設定以下 Secrets / Variables：

- LINE_LOGIN_CHANNEL_ID
- LINE_LOGIN_CHANNEL_SECRET（Secret）
- LINE_LOGIN_CALLBACK_URL
- LINE_OAUTH_STATE_SECRET（Secret）

正式網域啟用後，將該 Worker URL 的 /api/auth/line/callback 加入 LINE Login Channel Callback URL 清單，並將環境變數更新成正式 URL。

## 8. Phase 0 驗收紀錄

開發者完成測試後，請在此更新日期、環境、測試帳號（不要記錄 LINE UID 或 Token）及結果：

| 測試項目 | 結果 | 備註 |
|---|---|---|
| npm install | 待執行 | |
| npm run typecheck | 待執行 | |
| npm run build | 待執行 | |
| /api/health | 待執行 | |
| LINE OAuth redirect | 待執行 | |
| PKCE + state + nonce | 待執行 | |
| LINE ID Token verify | 待執行 | |
| 手機瀏覽器登入 | 待執行 | |
