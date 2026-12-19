# gas/：Google Apps Script 程式副本

這個資料夾放兩個**各自獨立**的 Apps Script 專案的程式副本，放在 repo 方便追蹤修改。**網站本身不會執行這裡的檔案**；改了這裡之後，要自己貼回 Apps Script 編輯器。

| Apps Script 專案 | repo 的檔案 | 專案裡的檔案 |
|---|---|---|
| 照片加浮水印（R50，D-092） | `gas/Config.gs`、`gas/Code.gs` | `Config.gs`、`程式碼.gs` |
| 網站健康檢查（R57，D-098） | `gas/HealthCheck.gs` | `程式碼.gs`（或改名 `HealthCheck.gs`） |

兩個專案不要混在一起：健康檢查不碰照片，也不需要任何密鑰。

---

# 一、照片加浮水印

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

---

# 二、網站健康檢查（`gas/HealthCheck.gs`）

每小時讀一次網站的 `/api/health` 與首頁。**連續 2 次**不正常才寄 Email（一次網路不穩不會通知）；一直沒恢復時每 12 小時再提醒一次；恢復時寄一封「已恢復」。信由這個 Google 帳號直接寄出，不經過網站；只讀網站、不讀資料庫，不占 Firestore 與 KV 額度。

## 設定步驟（第一次，約 10 分鐘）

1. 用要負責寄信的 Google 帳號（建議用 tamee.org 的管理員帳號）打開 https://script.google.com →「新專案」。左上角專案名稱改成「志工網站健康檢查」。
2. 把左邊 `程式碼.gs` 的內容全部刪掉，貼上 repo 的 `gas/HealthCheck.gs` 全部內容 → 按「儲存」（磁片圖示）。
3. 左邊「專案設定」（齒輪）→ 往下到「指令碼屬性」→「新增指令碼屬性」，加兩個：
   - `HEALTH_SITE_URL`：網站網址，例如 `https://volunteer.example.org`（https 開頭，**最後不要斜線**）。
   - `HEALTH_MAIL_TO`：收件人 Email，多位用半形逗號 `,` 分開。
   
   按「儲存指令碼屬性」。（repo 是公開的，所以網址與 Email 不寫在程式裡。）
4. 回到「編輯器」（`< >` 圖示）→ 上方函式選單選 `testHealthCheckMail` →「執行」。
   - 第一次會跳出「需要授權」→「審查權限」→ 選帳號 → 若出現「Google 尚未驗證這個應用程式」，按「進階」→「前往『志工網站健康檢查』（不安全）」→「允許」。這是自己寫的程式，要的權限只有「連到外部網址」與「以你的名義寄信」。
   - 收件人應該收到「【志工網站】健康檢查測試信」，內容寫「這次檢查：正常」。
5. 建立每小時的觸發條件（兩種方法擇一）：
   - 函式選單選 `setupHealthCheckTrigger` →「執行」；或
   - 左邊「觸發條件」（鬧鐘圖示）→ 右下「新增觸發條件」→ 函式 `checkSiteHealth`、部署作業保持預設（Head）、活動來源「時間驅動」、類型「小時計時器」、間隔「每小時」→「儲存」。
6. 完成。左邊「執行項目」可以看到每小時一次的紀錄（正常會寫「正常：網址」）。

## 常見問題

- **想確認寄信真的會動**：「專案設定 → 指令碼屬性」暫時把 `HEALTH_SITE_URL` 改成一個不存在的網址（例如 `https://example.invalid`），在編輯器執行 `checkSiteHealth` 兩次 → 第二次會寄「連不上或不正常」。改回正確網址再執行一次 → 會寄「已恢復」。
- **收件人要換**：改 `HEALTH_MAIL_TO` 即可，不用改程式。
- **網站網址換了**：改 `HEALTH_SITE_URL`。
- **觸發條件失敗通知**：Google 預設會在觸發條件執行失敗時寄信給專案擁有者（例如指令碼屬性沒設好）；可在觸發條件的「失敗通知設定」改成「立即通知」。
- **寄信額度**：Google 帳號每天可寄的信有上限（一般帳號約 100 封、Workspace 約 1,500 封），這個程式最多每 12 小時寄 1 封提醒，不會用完。
- **停用**：「觸發條件」頁刪掉 `checkSiteHealth` 那一列即可。

程式裡不要放任何密鑰；截圖給別人看時，請遮住指令碼屬性的值。
