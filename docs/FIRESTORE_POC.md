# Firestore POC

- 更新日期：2026-12-03
- 狀態：Worker REST API 與交易 POC 實作中，尚待 Cloudflare Secret 設定及實際連線測試。

## Firebase / Google Cloud 專案資訊

| 項目 | 設定 |
|---|---|
| Project ID | `volunteer-flow-sync` |
| 組織 | `tamee.org` |
| Firestore edition | Standard edition |
| Mode | Native mode |
| Database | `(default)` |
| Location | `asia-east1` |
| Security Rules | 全部拒絕 Client read/write（`allow read, write: if false`） |
| Service Account | `vfs-worker@volunteer-flow-sync.iam.gserviceaccount.com` |
| IAM role | 僅 `roles/datastore.user` |
| Service Account key | 尚未建立；不在此文件保存任何金鑰內容 |

## 存取方式

Cloudflare Worker 使用服務帳號私鑰，在 Worker Runtime 以 Web Crypto 簽署 RS256 JWT，向 Google OAuth 2.0 Token Endpoint 換取短效 access token，再透過 Firestore REST API 讀寫資料。

本專案不使用 `firebase-admin`：該套件的伺服器端實作依賴 gRPC，而 Cloudflare Workers Runtime 不支援一般 Node.js gRPC 使用方式。採 REST API 與 Workers 內建 `fetch`、`crypto.subtle` 可避免引入 Node API 或額外 npm 套件。

## Cloudflare 設定清單

| 名稱 | 類型 | 說明 |
|---|---|---|
| `GCP_SERVICE_ACCOUNT_JSON` | Secret | 整份服務帳號金鑰 JSON |
| `DEV_API_TOKEN` | Secret | 測試端點用隨機值，至少 32 字元 |
| `DEV_ENDPOINTS_ENABLED` | Text | 測試時設為 `true`，測完改回 `false` |

## 受保護測試端點

所有 `/api/dev/*` 請求都必須同時符合 `DEV_ENDPOINTS_ENABLED=true`、`DEV_API_TOKEN` 至少 32 字元，以及正確的 `Authorization: Bearer <token>`。驗證失敗時回傳一般 404，不透露測試端點存在。

### 1. Firestore health

- 方法／路徑：`GET /api/dev/firestore/health`
- 寫入 `_poc_ping/ping`，欄位包含 `note: "ping"` 與 `updatedAt`。
- 讀回文件，回傳 Project ID、寫入時間與讀回時間。

### 2. Race transaction

- 方法／路徑：`POST /api/dev/firestore/race`
- Body 可省略；預設 `capacity=2`、`attempts=5`。
- 限制：`1 ≤ capacity ≤ 3`、`capacity + 1 ≤ attempts ≤ 5`。
- 建立 `_poc_shifts/{shiftId}`，同時送出不同志工報名與一筆 v1 重複報名。
- 每筆報名以 Firestore transaction 讀取班次與個人報名文件，再以交易寫入報名文件及更新名額計數；交易衝突最多重試 4 次。
- 回傳結果及以下驗收項目：

| checks | 通過標準 |
|---|---|
| `noError` | 所有結果都沒有 `outcome: "error"` |
| `countMatchesDocs` | registeredCount、實際報名文件數、成功 registered 結果數三者相等 |
| `filledToCapacity` | registeredCount 等於 capacity |
| `noDoubleRegistration` | 同一 volunteerId 最多只有一筆成功 registered |

`pass` 只有在以上四項全部為 true 時才為 true。

### 3. 清除 Race 測試資料

- 方法／路徑：`DELETE /api/dev/firestore/race/{shiftId}`
- shiftId 必須符合 `^race-[0-9]+-[a-z0-9]{4}$`。
- 刪除該 shift 下所有報名文件及 shift 文件，回傳刪除數量。

## 測試結果

| 項目 | 結果 | 日期 | 備註 |
|---|---|---|---|
| 服務帳號 JWT 換取 access token | 待測試 | 待測試 | 尚未建立金鑰及 Cloudflare Secret |
| Firestore health 讀寫 | 待測試 | 待測試 |  |
| Race transaction 併發搶名額 | 待測試 | 待測試 |  |
| 重複報名防護 | 待測試 | 待測試 |  |
| Race 測試資料清除 | 待測試 | 待測試 |  |

## 安全注意

- 測試端點預設關閉（`DEV_ENDPOINTS_ENABLED=false`）。
- 測試完成後立即將 `DEV_ENDPOINTS_ENABLED` 改回 `false`。
- 不要將服務帳號 JSON、私鑰、access token 或 Authorization header 寫入 GitHub、瀏覽器回應或 Log。
- 測試資料只能寫入 `_poc_` 開頭的 collection。
- 正式上線前移除測試端點，或確認其持續保持關閉。
