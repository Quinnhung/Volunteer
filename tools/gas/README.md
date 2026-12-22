# tools/gas/：Google Apps Script 程式（R60 前在 gas/）

這個資料夾是兩個**各自獨立**的 Apps Script 專案的程式。**網站本身不會執行這裡的檔案。** R59 起程式只在 repo 維護：Apps Script 專案用 `RepoSync.gs` 的 `checkRepoUpdate`（看差異）→ `applyRepoUpdate`（確認後更新）把 repo 的版本帶進去，不用再複製貼上（見「三、從 repo 更新」）。

| Apps Script 專案 | 指令碼屬性 SYNC_PROJECT | repo 的檔案 → 專案裡的檔案 |
|---|---|---|
| 照片加浮水印（R50，D-092） | `VFS_Jpgwm` | `tools/gas/photo-watermark/VFS_Jpgwm_Config.gs` → `VFS_Jpgwm_Config.gs`、`tools/gas/photo-watermark/VFS_Jpgwm_Code.gs` → `VFS_Jpgwm_Code.gs`、`tools/gas/RepoSync.gs` → `VFS_Jpgwm_RepoSync.gs`、`tools/gas/photo-watermark/appsscript.json` → `appsscript.json` |
| 網站健康檢查（R57，D-098） | `VFS_Health` | `tools/gas/health-check/HealthCheck.gs` → `HealthCheck.gs`、`tools/gas/RepoSync.gs` → `RepoSync.gs`、`tools/gas/health-check/appsscript.json` → `appsscript.json` |

對照表在 `tools/gas/sync-manifest.json`。R59 前照片加浮水印的檔案叫 `gas/Config.gs`、`gas/Code.gs`（專案裡是 `Config.gs`、`程式碼.gs`）；R60 起整個搬到 `tools/gas/`，每個專案一個資料夾，`appsscript.json` 跟程式放在一起。R60 這一輪 `gas/` 還留著一份相同的副本，給還沒更新的專案使用（見 docs/OPERATIONS.md 第 37 節）。

**日期浮水印的位置**：R60 起在**右下角**（`VFS_Jpgwm_Config.gs` 的 `WATERMARK.POSITION: 'BOTTOM_RIGHT'`，距右邊與底邊各為短邊的 3.2%）。改回正下方置中：把 `POSITION` 改成 `'BOTTOM_CENTER'`，合併後照常 `checkRepoUpdate` → `applyRepoUpdate`。已經做好的 `_wm` 檔不會重做；要重做某些照片，刪掉它們的 `_wm` 檔即可。

兩個專案不要混在一起：健康檢查不碰照片，也不需要任何密鑰。

---

# 一、照片加浮水印

## 不寫在檔案裡的兩個值

這個 repo 是公開的，所以資料夾 ID 與密鑰**一律設在 Apps Script 的「指令碼屬性」**，不寫進 `VFS_Jpgwm_Config.gs`：

1. Apps Script 編輯器左側「專案設定」（齒輪）→ 最下面「指令碼屬性」→「新增指令碼屬性」。
2. `ROOT_FOLDER_ID`：網站雲端硬碟主資料夾底下的「照片」子資料夾 ID（打開那個資料夾，網址 `folders/` 後面那一串）。
3. `GAS_WATERMARK_WEBHOOK_TOKEN`：一組新的隨機密鑰（至少 32 個字元，例如 `openssl rand -base64 32` 的結果），和 Cloudflare 的 Secret「GAS_WATERMARK_WEBHOOK_TOKEN」**完全相同**。
4. 按「儲存指令碼屬性」。

密鑰沒有設定時，網站的按鈕會一律被拒絕（半夜排程與在編輯器手動執行不受影響）。

## 更新程式的步驟

R59 起用「三、從 repo 更新」：`checkRepoUpdate` → `applyRepoUpdate`，網頁應用程式的部署會自動改用新版本（網址不變）。以下是第一次建立時的設定：

1. 第一次部署時的設定：「執行身分」選「我」，「誰可以存取」選「所有人」（網站的 Worker 沒有 Google 登入，只靠密鑰保護；選「tamee.org 網域內」網站會連不到）。
2. 半夜排程：左側「觸發條件」→ 函式 `runWatermarkJob`、時間驅動、每天、半夜（例如凌晨 2～3 點）。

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

# 二、網站健康檢查（`tools/gas/health-check/HealthCheck.gs`）

每小時讀一次網站的 `/api/health` 與首頁。**連續 2 次**不正常才寄 Email（一次網路不穩不會通知）；一直沒恢復時每 12 小時再提醒一次；恢復時寄一封「已恢復」。信由這個 Google 帳號直接寄出，不經過網站；只讀網站、不讀資料庫，不占 Firestore 與 KV 額度。

## 設定步驟（第一次，約 10 分鐘）

1. 用要負責寄信的 Google 帳號（建議用 tamee.org 的管理員帳號）打開 https://script.google.com →「新專案」。左上角專案名稱改成「志工網站健康檢查」。
2. 把左邊 `程式碼.gs` 的內容全部刪掉，貼上 repo 的 `tools/gas/health-check/HealthCheck.gs` 全部內容 → 按「儲存」（磁片圖示）。（R59 起之後的更新用「三、從 repo 更新」，第一次更新時檔名會改成 `HealthCheck.gs`。）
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

---

# 三、從 repo 更新（`tools/gas/RepoSync.gs`，R59，D-100）

程式只改 repo。Apps Script 自己去讀 GitHub 上公開的檔案，和專案裡的程式比對，**你看過差異、執行更新後才會改**。全程在你的 Google 帳號裡執行，不需要把任何 Google 權限交給 GitHub 或其他服務。

| 函式（編輯器上方選單） | 做什麼 |
|---|---|
| `checkRepoUpdate` | 讀 GitHub main 最新的 commit，逐檔比對，在「執行記錄」列出哪些檔案新增／修改／將移除、從第幾行起改了幾行與前幾行內容。**只讀，不改任何東西。** |
| `applyRepoUpdate` | 確認後執行：先把目前的程式存成一個「版本」（備份），再換成**剛才檢查的那個 commit** 的內容；照片加浮水印會讓原本的網頁應用程式部署改用新版本（網址不變）。檢查後 24 小時內有效。 |
| `restoreLastBackup` | 換回上一次更新前的備份（程式與網頁應用程式部署）。 |
| `updateWebAppDeployment` | 只更新網頁應用程式的部署（設好 `SYNC_DEPLOYMENT_ID` 之前更新過時補做）。 |

- 檢查之後 GitHub 又有新的修改：`applyRepoUpdate` 仍只套用你檢查過的那個 commit；再檢查一次才會看到新的。GitHub 暫時不給 commit 資訊時（查詢次數限制），改讀 main，這時如果檢查後又有修改，更新會停止並請你重新檢查。
- 專案裡不在 `tools/gas/sync-manifest.json` 清單上的檔案，更新時會移除（檢查時會列出「將移除」；備份版本裡仍有）。
- 指令碼屬性（密鑰、資料夾 ID、網址、收件人）與觸發條件**不受影響**。
- **以後不要直接在編輯器改程式**：直接改的內容會被列為「修改」，下次更新會被 repo 的版本蓋掉。

## 第一次設定（兩個專案各做一次，約 15 分鐘）

1. **開啟 Apps Script API**：打開 https://script.google.com/home/usersettings →「Google Apps Script API」設為**開啟**（每個帳號一次）。
2. **貼上同步程式**：打開專案 → 左邊「檔案」旁的「＋」→「指令碼」→ 名稱：
   - 照片加浮水印：`VFS_Jpgwm_RepoSync`
   - 健康檢查：`RepoSync`

   把裡面的內容全部刪掉，貼上 repo 的 `tools/gas/RepoSync.gs` 全部內容 → 儲存。
3. **換 appsscript.json（加上權限）**：「專案設定」（齒輪）→ 勾「在編輯器中顯示『appsscript.json』資訊清單檔案」→ 回編輯器打開 `appsscript.json` → 全部換成 repo 的
   - 照片加浮水印：`tools/gas/photo-watermark/appsscript.json`
   - 健康檢查：`tools/gas/health-check/appsscript.json`

   → 儲存。（只多了 `oauthScopes` 一段：原本自動偵測的權限，加上「管理 Apps Script 專案」與「管理部署作業」。）
4. **指令碼屬性**：「專案設定」→「指令碼屬性」→ 新增：
   - `SYNC_PROJECT`：照片加浮水印填 `VFS_Jpgwm`，健康檢查填 `VFS_Health`。
   - （只有照片加浮水印）`SYNC_DEPLOYMENT_ID`：「部署」→「管理部署作業」→ 點目前的網頁應用程式 → 複製「部署作業 ID」（AKfy 開頭）。不要寫進 repo，也不用給別人。
5. **檢查**：上方函式選單選 `checkRepoUpdate` →「執行」→ 出現「需要授權」→「審查權限」→ 選帳號 →（「Google 尚未驗證這個應用程式」→「進階」→「前往…」）→「允許」。看下方「執行記錄」：第一次會列出新檔名「新增」、舊的 `Config`／`程式碼`「將移除」。
6. **更新**：確認沒問題 → 選 `applyRepoUpdate` →「執行」。記錄最後寫「完成」就好了；照片加浮水印會寫「網頁應用程式已改用版本 N」。
7. 記錄若提醒「appsscript.json 有改」：再執行一次 `checkRepoUpdate`，有要求授權就按「允許」（照片加浮水印在授權前，網站的「照片加浮水印」按鈕可能失敗）。
8. **確認**：照片加浮水印 → 網站「資料報表 → 照片加浮水印」列得出資料夾；健康檢查 → 執行 `testHealthCheckMail` 收得到信。觸發條件（`runWatermarkJob`、`checkSiteHealth`）不用重設。

## 之後每次更新

repo 合併後 → 打開專案 → `checkRepoUpdate` → 看記錄 → `applyRepoUpdate`。有問題 → `restoreLastBackup`。

## 如果出現「尚未啟用 Apps Script API」

記錄寫「這個 Apps Script 專案的 Google Cloud 專案沒有啟用 Apps Script API」時（少數帳號的預設 Cloud 專案會這樣）：

1. 到 Google Cloud 主控台（https://console.cloud.google.com/ ）→ 上方選專案 `volunteer-flow-sync` →「API 和服務」→「程式庫」→ 搜尋「Apps Script API」→「啟用」。
2. 同一個專案：「API 和服務」→「OAuth 同意畫面」若尚未設定，選「內部」並填應用程式名稱與 Email 後儲存。
3. 首頁「專案資訊」記下**專案編號**（數字）。
4. 回 Apps Script →「專案設定」→「Google Cloud Platform (GCP) 專案」→「變更專案」→ 貼上專案編號 →「設定專案」。
5. 再執行一次 `checkRepoUpdate` 並授權。

## 截圖給別人看時

請遮住指令碼屬性的值（密鑰、資料夾 ID、部署作業 ID）。
