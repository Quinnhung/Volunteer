# gas/：照片加浮水印的 Google Apps Script

這個資料夾是超級管理員 Google 帳號裡「照片加浮水印」Apps Script 專案的程式副本（R50，D-092），放在 repo 方便追蹤修改。**網站本身不會執行這裡的檔案**；改了這裡之後，要自己貼回 Apps Script 編輯器並重新部署。

| repo 的檔案 | Apps Script 專案裡的檔案 |
|---|---|
| `gas/Config.gs` | `Config.gs` |
| `gas/Code.gs` | `程式碼.gs` |

## 不寫在檔案裡的兩個值

這個 repo 是公開的，所以資料夾 ID 與密鑰**一律設在 Apps Script 的「指令碼屬性」**，不寫進 `Config.gs`：

1. Apps Script 編輯器左側「專案設定」（齒輪）→ 最下面「指令碼屬性」→「新增指令碼屬性」。
2. `ROOT_FOLDER_ID`：網站雲端硬碟主資料夾底下的「照片」子資料夾 ID（打開那個資料夾，網址 `folders/` 後面那一串）。
3. `GAS_WATERMARK_WEBHOOK_TOKEN`：一組新的隨機密鑰（至少 32 個字元，例如 `openssl rand -base64 32` 的結果），和 Cloudflare 的 Secret「GAS_WATERMARK_WEBHOOK_TOKEN」**完全相同**。
4. 按「儲存指令碼屬性」。

密鑰沒有設定時，網站的按鈕會一律被拒絕（半夜排程與在編輯器手動執行不受影響）。

## 更新程式的步驟

1. 打開 Apps Script 專案，把 `Config.gs`、`程式碼.gs` 的內容整個換成 repo 的 `gas/Config.gs`、`gas/Code.gs`（全選貼上），按「儲存」。
2. 「部署」→「管理部署作業」→ 選目前的網頁應用程式 → 鉛筆圖示 →「版本」選「新版本」→「部署」。網址不變（Cloudflare 的 `GAS_WATERMARK_URL` 不用改）。
3. 第一次部署時的設定：「執行身分」選「我」，「誰可以存取」選「所有人」（網站的 Worker 沒有 Google 登入，只靠密鑰保護；選「tamee.org 網域內」網站會連不到）。
4. 半夜排程：左側「觸發條件」→ 函式 `runWatermarkJob`、時間驅動、每天、半夜（例如凌晨 2～3 點）。

完整的設定與常見問題見 `docs/OPERATIONS.md` 第 32 節。

## 網頁呼叫的格式（給開發者）

只接受 POST，內容是 JSON：

| 動作 | 內容 | 回應 |
|---|---|---|
| 日期資料夾清單（只讀） | `{ "token": "…", "action": "listFolders" }` | `{ "status": "ok", "folders": [{ "id", "name", "displayPath", … }] }` |
| 處理一個資料夾 | `{ "token": "…", "action": "run", "targetFolderId": "…", "maxSeconds": 60 }` | `{ "status": "ok", "data": { "processed", "skippedAlreadyDone", "skippedHeic", "removedOrphans", "errors", "archiveConflicts", "remaining", "moreFolders", "done", … } }` |
| 巡檢新照片（同半夜排程） | `{ "token": "…", "action": "scan", "maxSeconds": 60 }` | 同上 |

另一個處理正在進行時回 `{ "status": "busy" }`；密鑰不符或其他錯誤回 `{ "status": "error", "code", "message" }`（不含程式細節）。`done` 為 false 時再呼叫一次會接著做，已經有 `_wm` 檔的照片不會重做。
