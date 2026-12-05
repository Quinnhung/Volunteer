> 封存文件（R21，2026-12-05）：內容停在封存當時，不再更新；現行規則與步驟請看 docs/ 下的其他文件。封存時已把 Email 改為角色描述。

# Firestore POC

- 更新日期：2026-12-03
- 狀態：Firestore 連線與交易 POC 已完成實測（2026-12-03）；測試端點已關閉。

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
| Service Account | Worker 服務帳號（僅 `roles/datastore.user`） |
| IAM role | 僅 `roles/datastore.user` |
| Service Account key | 已建立；只存在 Cloudflare Secret，不在 repo 保存 |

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
- 每筆報名以 Firestore transaction 讀取班次與個人報名文件，再以交易寫入報名文件及更新名額計數；每筆報名最多嘗試 4 次（含第一次）。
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
| 服務帳號 JWT 換取 access token | 通過 | 2026-12-03 | health 成功即證明換取成功 |
| Firestore health 讀寫 | 通過 | 2026-12-03 | wroteAt 與 readBackAt 相同 |
| Race transaction 併發搶名額 | 通過 | 2026-12-03 | capacity 2、attempts 5；3 筆發生交易衝突並自動重試；registeredCount=2=報名文件數 |
| 重複報名防護 | 通過 | 2026-12-03 | 第二筆 v1 判定 duplicate |
| Race 測試資料清除 | 通過 | 2026-12-03 | deleted=3；重複執行時計數問題已於 R03 修正 |
| 測試端點關閉 | 通過 | 2026-12-03 | DEV_ENDPOINTS_ENABLED=false 後回 404 |
| Claude 本機模擬測試 | 通過 | 2026-12-03 | 60 輪含 30%/60% 隨機交易衝突，一致性全部成立；最多 36 個子請求 |

## 重新測試方式

1. 在 Cloudflare Worker 設定中，將 `DEV_ENDPOINTS_ENABLED` 改為 `true`，並部署。
2. 使用 curl 呼叫受保護端點，並在 Authorization header 帶入 `Bearer <DEV_API_TOKEN>`；不得將 token 寫入 repo、文件或 Log。
3. 可依序測試 health、race 與刪除 race 測試資料端點。
4. 測試完成後，立即將 `DEV_ENDPOINTS_ENABLED` 改回 `false` 並部署，確認端點回傳 404。
## 安全注意

- 測試端點預設關閉（`DEV_ENDPOINTS_ENABLED=false`）。
- 測試完成後立即將 `DEV_ENDPOINTS_ENABLED` 改回 `false`。
- 不要將服務帳號 JSON、私鑰、access token 或 Authorization header 寫入 GitHub、瀏覽器回應或 Log。
- 測試資料只能寫入 `_poc_` 開頭的 collection。
- 正式上線前移除測試端點，或確認其持續保持關閉。
