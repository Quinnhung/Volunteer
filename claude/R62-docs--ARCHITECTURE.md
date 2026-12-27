# 系統架構（ARCHITECTURE）

- 更新日期：2026-12-11（R46）

## 1. 架構

純網頁架構：志工與管理員使用同一個網站與 LINE Login。單一 Cloudflare Worker 同時提供 React 前端（Static Assets）與 `/api/*`；前端不持有任何 Secret，也不直接存取 Firestore 或 Google API。

```text
Browser (志工／管理員，手機或電腦)
        |
        | HTTPS，同源
        v
Cloudflare Worker  volunteer-flow-sync
   |-- Static Assets：React SPA（/api 以外的路徑；找不到的路徑回 index.html）
   |-- /api/*：Worker 程式
          |-- LINE Login（OAuth 2.0 / OIDC）
          |-- Firestore REST API（服務帳號 JWT）
          |-- Google Drive API／Sheets API（超級管理員的 OAuth 授權）
          '-- Workers Logs（每個 API 請求一行，不含個資）
```

同源部署讓 HttpOnly Cookie、CSRF 與 OAuth callback 都簡單，前後端同一版本部署，不需要 CORS（D-008）。

## 2. 技術組成

| 層次 | 技術 | 位置 |
|---|---|---|
| 前端 | React 19 + Vite + TypeScript | `src/` |
| API | Cloudflare Workers（TypeScript） | `worker/` |
| 本機整合 | @cloudflare/vite-plugin、Wrangler | `vite.config.ts`、`wrangler.jsonc` |
| 登入 | LINE Login v2.1 / OpenID Connect | `worker/index.ts`、`worker/session.ts` |
| 資料庫 | Firebase Cloud Firestore（REST，不用 firebase-admin） | `worker/firestore.ts`、`worker/gcp.ts`、`worker/google-auth.ts` |
| 照片 | Google Drive API v3，Resumable Upload | `worker/drive.ts`、`worker/photos.ts` |
| 報表 | Google Sheets API | `worker/sheets.ts`、`worker/dutyRecord.ts`（志工執勤紀錄表，R47） |
| 系統紀錄與備份 | Google Drive API、Google Sheets API、Cloudflare Cron Triggers（每週日 03:00～03:58 每 2 分鐘，R37）、Workers KV 暫存片段 | `worker/backup.ts`、`worker/batchJobs.ts` |
| LINE 機器人 | LINE Messaging API（webhook＋Reply API）、Flex Message | `worker/line-bot.ts` |
| 靜態安全標頭 | Cloudflare `_headers` | `public/_headers` |
| 測試 | Node + esbuild 模擬測試；GitHub Actions 在 PR、main 與每週自動執行（R42） | `tests/`、`.github/workflows/ci.yml` |

## 3. Worker 模組

| 檔案 | 負責 |
|---|---|
| `index.ts` | 路由、LINE 登入 start／callback（含新成員門禁判斷與邀請連結，R32）、請求記錄 |
| `session.ts`、`auth-api.ts` | Session 建立與驗證（R36 起 Cookie 與邀請碼加簽章，`signValue`／`verifySigned`）、`/api/me`、登出；R46 起每週刪除到期超過 7 天的 Session（`removeEndedSessions`，由每週日 03:00 的排程呼叫） |
| `access.ts` | 取得登入者角色、Origin／CSRF 檢查、共用 auditLogs 寫入 |
| `applications.ts` | 志工申請與審核 |
| `admins.ts` | 管理員指定、停用、職稱 |
| `roster.ts` | 志工名冊、志工編號、註銷志工資格；出席／時數只算今年（R40，`taipeiYearRange`）；R41 依任務類型分開（執勤、增能課程、活動），暫存在 KV `roster-totals:v2`；R43 只查登記的 `presentYear`＝今年，R43 之前的出席由 `stampPresentYears` 補上（`system/rosterIndex`，D-084） |
| `scheduling.ts` | 任務、班次、彈性時段、登記、候補、遞補、代排、出席、封存；服務紀錄分今年與還沒封存的年份、歷年服務紀錄（serviceHistory）的讀取（R40） |
| `announcements.ts`、`html.ts` | 公告與 HTML 白名單清理；首頁公開公告與登入後的公告清單（R46）都存在 Workers KV，管理員修改時重建（先讀所有已發布公告的少數欄位，選出置頂與最新的，再讀那幾則全文） |
| `issues.ts` | 問題回報與次數限制 |
| `rateLimit.ts` | 不用登入的入口（問題回報、檢查邀請連結）在記憶體的大約次數限制（R36，D-077） |
| `drive.ts`、`photos.ts` | 雲端硬碟連線、照片上傳（先建日期資料夾）、清單（日期摘要＋點開才讀那一天，R35）、誤傳刪除；R46 起讀雲端硬碟空間（`driveSpace`，about.get，`drive.file` 權限即可） |
| `sheets.ts` | 資料報表試算表同步（R37 起分批：start、step）、試算表共用的建立分頁／寫表頭／附加列 |
| `watermark.ts` | 照片加浮水印（R50，D-092）：呼叫超級管理員帳號的 Apps Script 網頁應用程式（`GAS_WATERMARK_URL`＋`GAS_WATERMARK_WEBHOOK_TOKEN`）列出日期資料夾、處理一個資料夾或巡檢新照片；檢查回應、寫操作紀錄。Apps Script 程式本身在 repo 的 `tools/gas/photo-watermark/`（網站不執行；R60 前在 `gas/`，Apps Script 以 `RepoSync.gs` 從 repo 更新）。另有不經網站的本機版 `tools/local-watermark-tool.html`（R58，D-099：裁切與水印函式逐字複製 `gas/Code.gs`） |
| `dutyRecord.ts` | 志工月／年執勤紀錄表（R47，D-089）：分批讀執勤出席（start、step），算好每格的時數、人次與交通誤餐費，每一份表一個試算表（重畫「執勤紀錄表」分頁、版面與框線） |
| `line-bot.ts` | LINE 機器人 webhook、指令解析（中文與英文別名；R38 起改過的分頁名稱也可以）、群組綁定、Flex Message 卡片（R38 起標題與按鈕用網站設定的功能表名稱，`tabNameIn`）、管理員 /待辦 與 /查志工、超級管理員狀態面板（R26、R28）；R46 起群組指令用「任務」、「周」視同「週」、`/未來N天任務`（`scheduleRange`），群組裡不是指令的訊息在連線 Firestore 之前就略過；查詢沿用 `scheduling.ts`、`announcements.ts`、`backup.ts` 的同一套計算 |
| `backup.ts` | 系統紀錄試算表、JSON 備份（手動與每週排程；R24，R37 起全部分批） |
| `restore.ts` | 從備份補回資料（R44，D-085）：`POST /api/admin/restore/batch`（超級管理員）收一批文件，檢查類別、ID 與 Firestore 值，批次讀取後比對（相同／不同／缺少），補回模式只寫缺少的（exists:false），順帶刪除 `photoStats/summary`、必要時 `system/rosterIndex`，清 KV 暫存，寫操作紀錄 |
| `batchJobs.ts` | 分批工作的進度（Firestore `batchJobs`，以 updateTime 為前置條件存回；R37，D-078） |
| `archive.ts` | 年度封存（R40，D-081）：分兩段的分批工作（`batchJobs/annualArchive`）——讀那一年的資料、檢查、JSON 片段暫存 KV、上傳 JSON 與建立試算表到「年度封存」；確認後寫 archiveYears 與 serviceHistory，再分批刪除；年度摘要的讀取 |
| `backfill.ts` | 補登服務紀錄（R39，D-080）：開關、名冊對照、整批寫入任務／班次／出席；任務與班次 ID 由年份、名稱、日期、時間計算，重貼不重複；貼上內容的解析與分組在 `src/backfill.ts`（網頁與 Worker 共用） |
| `appManifest.ts` | 安裝到手機或電腦的設定（R62，D-103）：`/api/public/manifest`，名稱跟著網站設定，圖示在 `public/icons/`；沒有 service worker |
| `siteSettings.ts` | 網站設定（公開讀取、超級管理員修改）、個資告知版本、新成員門禁開關（R32） |
| `invites.ts` | 一次性邀請連結（產生、清單、撤銷、公開檢查）、登入時的門禁與邀請判斷、受邀志工送出申請時用掉邀請（R32，D-073） |
| `kv.ts` | Workers KV 讀寫與刪除（失敗時當作沒有快取；R36 加志工名冊時數暫存（R41 起 `roster-totals:v2`）；R37 加備份片段的位元組讀寫，R40 年度封存的片段也用） |
| `requestLog.ts` | 不含個資的請求記錄 |
| `body.ts` | 請求內容大小上限（R42，D-083）：依路徑的上限、Content-Length 檢查（`index.ts` 在最前面呼叫，超過回 413）、讀到上限就停的讀取 |

## 4. 主要流程

- **登入**：Worker 產生 state、nonce、PKCE，導向 LINE；callback 驗證後建立 Session（Firestore 只存雜湊），Cookie 為 `__Host-vfs_session`（R36 起為 Session ID＋簽章，沒有正確簽章的 Cookie 不讀資料庫）。角色每次請求重新從 Firestore 判斷。R32：邀請連結的隨機碼放在同一個簽章 Cookie 經過 LINE；callback 一次讀取門禁、此人的管理員／志工／申請文件與邀請，門禁關閉且不是成員又沒有可用邀請時不建立 Session；綁定或使用邀請與建立 Session 在同一次寫入（`invites.ts` 的 decideLogin）。
- **登記**：Firestore transaction 讀取班次、任務、登記與志工文件，檢查後一起寫入；衝突自動重試最多 4 次。彈性時段另讀取同任務所有時段檢查合計名額。
- **照片上傳**：瀏覽器以 8 MiB 分段送到 Worker，Worker 用超級管理員的 OAuth 轉送到 Drive Resumable Upload；上傳工作階段網址加密存在 Firestore，不給瀏覽器。中斷後瀏覽器以 localStorage 記住的 uploadId 續傳。
- **照片清單**（R35，D-076）：上傳完成與刪除時，同一個 commit 以遞增更新三種摘要（每個日期、每位上傳者每個日期、每位上傳者）；清單只讀摘要，點開日期才讀那一天的上傳紀錄。摘要狀態文件不存在時，下一次打開清單由 photoUploads 重建。
- **讀取量**（R36，D-077）：我的班表先讀還沒結束的班次，再只讀自己在這些班次的登記；任務管理預設不讀已封存任務；志工名冊的出席／時數暫存在 KV 10 分鐘；Firestore 每日額度用完時 `index.ts` 把該請求的 5xx 改成 503 `DB_QUOTA_EXCEEDED`（`firestore.ts` 記錄 429／RESOURCE_EXHAUSTED 的次數，請求前後比較）。
- **分批工作**（R37，D-078）：網頁呼叫 `…/start` 取得工作代號，再一直呼叫 `…/step`（`src/steps.ts`：遇到 `BUSY_TRY_AGAIN`、`BACKUP_TEMP_MISSING`、`ARCHIVE_TEMP_MISSING` 稍等再問，最多 3 次）直到回答 done。每一步讀 `batchJobs` 的進度、用 `runQueryPage`（欄位＋`__name__` 排序與游標）讀一頁、寫出結果，再以 updateTime 為前置條件存回進度；同時送出的另一步回 409。
- **報表**：管理員按同步，Worker 分批讀取（60 個班次與它們的登記、500 筆照片上傳），用同一個 Drive 授權附加到「報表」資料夾裡的試算表（`values.append`），最後寫志工名冊與服務時數。
- **志工執勤紀錄表**（R47）：管理員選期間與選項，Worker 每一步讀 60 個執勤班次與它們標「出席」的登記，存在 `batchJobs/dutyRecord`；讀完後算好整張表（不用公式），一次 `batchUpdate` 在該表的試算表新增「執勤紀錄表」分頁、刪掉舊的、寫入數值與格式（字型 Noto Sans TC、合併儲存格、框線、凍結前 3 列）。一份表一個檔案，檔案編號記在 `systemIntegrations/dutyRecordFiles`。
- **備份**（R24，R37 分批）：每一步讀最多 2 頁（500 筆一頁），把檔案中間那一段文字存在 KV（2 小時）；最後一步依序接起來（不解析）上傳成一個 JSON 檔到「系統紀錄與備份」資料夾。自動備份由 Cloudflare 每週日 03:00～03:58（台灣時間）每 2 分鐘呼叫 `scheduled`（`runAutoBackupStep`）一次，每次一步；手動備份由網頁呼叫 step 與 finish。系統紀錄試算表同樣分批附加。雲端硬碟主資料夾底下有「照片」「報表」「系統紀錄與備份」三個子資料夾（D-063），R40 起第一次年度封存時再建「年度封存」。
- **從備份補回**（R44，D-085）：網頁（`src/RestorePanel.tsx`、`src/restore.ts`）在瀏覽器讀取超級管理員選的備份檔（檢查格式、版本、最後的筆數），每類資料分批（200 筆或 400 KB）送到 `restore.ts`；先「檢查」（不寫入）再「補回」勾選的類別。伺服器不存檔案、不經過 KV，請求內容上限 2 MiB（`body.ts`）。
- **年度封存**（R40，D-081）：第一段每一步讀那一年的一部分（班次依 startAt 範圍每頁 300 筆、任務批次讀取、跨年檢查用 taskId IN、登記用 shiftId IN、照片上傳依 date 範圍、操作紀錄依 createdAt 範圍），原始文件存成 KV 片段（8 小時），出席明細與待處理清單存在工作進度裡；有待處理事項就停下。之後一步把片段接成 JSON 上傳、一步建立試算表、一步寫服務紀錄與志工時數。確認後：先寫 `archiveYears/{年}`，每步 100 位志工合併到 `serviceHistory/{sub}`（同一年整年取代），再依登記、照片上傳、照片摘要、操作紀錄、班次、任務的順序每步刪除最多 450 筆，最後刪除 `photoStats/summary` 讓照片摘要重建。第二段不會過期，額度用完隔天繼續。
- **同時修改的保護**（R42，D-083）：先檢查別的文件再寫入的地方，先讀一份「版本」文件，寫入時一起寫它並以讀取時的更新時間為前置條件（或在交易裡比對），不同就整個重讀重做（最多 3 次）：志工編號用 `system/volunteerCodeLock`（`roster.ts`）；新增班次、彈性時段與改開始時間用任務文件的 `shiftsChangedAt`（`scheduling.ts` 的 TaskGuard、runAgainIfStale）；管理員改彈性時段的時間時用時段文件本身（所有登記操作都寫時段）。
- **出席年度**（R43，D-084）：標出席時在同一個交易寫登記的 `presentYear`（班次開始的台灣年度）與 `presentKind`（任務類型），並寫班次的 updatedAt；補登同樣寫入；班次改到別的年度時先讀班次、再讀出席登記，交易裡班次沒被改過才一起改登記的年度（標出席會寫班次，所以同時發生時會重讀）。志工名冊只查今年的出席，再確認「正式登記且出席」才計入。

## 5. 限制與設計考量

- Workers 免費方案：每個請求最多 50 個子請求、10 ms CPU。登記類 API 每次只處理一人；任務列表用 `taskId IN`（每次 30 個）批次查詢；封存的任務把期間存在任務上，不再查班次。
- Firestore 查詢只用單一欄位條件，不需要複合索引；篩選與排序在 Worker 內做。任務清單分開查未封存與已封存的任務（R33），已封存再多也不會擠掉進行中的任務。
- 會隨資料量變慢的地方（志工名冊算總時數、我的時數）與暫不處理的理由見 DECISIONS D-074、ROADMAP 第 2 節。
- 備份、報表與系統紀錄同步 R37 起分批（D-078）：每一步的讀取量固定，資料再多也不會超過單一請求的限制；一份備份最多 30 段（約 2 萬筆），自動備份要在週日 03:58 前讀完，超過時改用手動備份並由 R40 年度封存移出舊資料。

細節見 [DATA_MODEL](DATA_MODEL.md)、[SECURITY](SECURITY.md)；後台設定與變數見 [OPERATIONS](OPERATIONS.md)。

任務管理最上方的「待處理」區塊是 `src/TaskAttention.tsx`，資料來自任務列表 API 回應的 attention 欄位（`worker/scheduling.ts` 的 attentionOf，與任務列表同一次讀取），選單的待確認出席數也用同一份網頁暫存資料（R30，D-071）。R43 起標出席後只重讀那一班的名單，再由 `src/attendanceUpdate.ts` 改網頁暫存的任務清單、待處理與任務的班次清單（`dataCache.ts` 的 updateData，保留資料的時間不變）；需要伺服器組新的一列時才重讀整份清單（D-084）。

網站設定的欄位、字數上限、預設值與配色清單在 `src/siteConfig.ts`，網頁與 Worker 共用；網頁目前使用的設定在 `src/siteState.ts`（R22，D-058）。

任務類型（R41，D-082）在 `src/taskKinds.ts`，網頁與 Worker 共用：四種類型與中文名稱、`kindOf`（沒有或不認得的值視為固定班次）、依類型加總出席（`addPresent`：執勤次數與服務時數、增能課程次數與訓練時數、活動次數）與一行文字（`totalsLine`）。出席 API 標出席時在同一個交易讀任務，活動的時數存 null；我的班表、名冊、LINE、報表同步與年度封存都用同一套加總。

上傳照片的縮圖（R48，D-090）在 `src/thumbs.ts`，只在瀏覽器：選好檔案後一次一張用 `createImageBitmap` 解碼（解碼前讀 JPEG／PNG 檔頭，超過 5,000 萬畫素不做；瀏覽器沒有轉正時依 EXIF 方向在 canvas 轉正），畫成長邊 240 與 800 像素的 JPEG `data:` 文字；上傳完成後以上傳紀錄編號存進 IndexedDB `vfs-thumbs`（7 天、300 張）。`src/UploadList.tsx` 的「我上傳的檔案」以本人清單的編號讀出，格狀顯示並有放大畫面。R49（D-091）起「我上傳的檔案」只列 7 天內上傳的（`GET /api/photos/mine` 依 `photoUserDays.lastUploadAt` 選日期、連同檔案回傳）；小縮圖另由 `createThumbSync` 分批送到 `POST /api/photos/mine/thumbs`，存 Workers KV `thumbs:v1:{雜湊}:{日期}` 7 天，別台裝置缺縮圖時讀 `GET /api/photos/mine/thumbs?date=` 並存回自己的 IndexedDB；放大畫面缺放大圖時讀 `GET /api/photos/files/{id}/preview`（Worker 以 Drive 的 `thumbnailLink` 取 `=s800` 圖片後回傳，網頁轉成 `data:`）。三層的讀圖順序見下面「照片縮圖的三層快取」。

系統設定與資料報表的每個部分用 `src/Fold.tsx` 折疊（R41）：收合時不畫出內容，所以那一部分的資料要打開才讀；標題旁的提示（新成員加入方式、未處理問題回報、雲端硬碟要重新連線、備份需要處理、年度封存未完成）來自頁面本來就讀的網站設定、問題回報筆數與 `GET /api/admin/backup/status`（R41 加 driveStatus、archive）。

效能（R23，D-061、D-062）：存取權杖與公開資料（網站設定、對外公告）經 Workers KV（綁定 `VFS_CACHE`）快取，讀取順序為 Worker 記憶體 → KV → Firestore／Google，KV 失敗時直接查原來源；權限、名額、班表不快取。網頁端 `src/dataCache.ts` 把看過的資料留在當下網頁的記憶體，回到分頁立即顯示並在背景更新，登出或換人時清除；頁面從背景切回時，資料超過該畫面時效（至少 60 秒）才重新載入，選單「任務管理」的待確認數字最多 5 分鐘重新載入一次（R34，D-075）。

## 6. 照片縮圖的三層快取（R48、R49、R51；D-090、D-091、D-093）

「上傳照片」頁的「我上傳的檔案」只列本人最近 7 天上傳的檔案。格子裡的小圖與點開後的大圖都**不讀原檔**，依下面三層由近到遠找，找到就停。管理員的「全部上傳紀錄」不使用這三層（沒有縮圖，直接開雲端硬碟）。

### 6.1 兩種圖

| 圖 | 用在哪裡 | 大小 | 格式 |
|---|---|---|---|
| 小縮圖 | 格子 | 長邊 240 像素，約 10～20 KB | JPEG，以 `data:` 文字保存 |
| 放大圖 | 點開後的放大畫面 | 長邊 800 像素，約 80～120 KB | JPEG（L3 也可能是 PNG／WebP），以 `data:` 文字保存 |

網站的內容安全政策只允許 `img-src 'self' data:`，所以所有圖片都以 `data:` 文字顯示，不連到雲端硬碟的網址。

### 6.2 三層

| 層 | 在哪裡 | 放什麼 | 誰放進去 | 保存多久 | 讀一次的成本 |
|---|---|---|---|---|---|
| **L1 這台瀏覽器** | IndexedDB `vfs-thumbs`（`src/thumbs.ts`），鍵是上傳紀錄編號 | 小縮圖、放大圖（可能只有其中一種） | 上傳的那台瀏覽器自己做；別台從 L2、L3 拿回來後也存進來 | 上傳後 7 天，最多 300 張（超過刪最舊的） | 0（不連網路） |
| **L2 網站暫存** | Workers KV，鍵 `thumbs:v1:{LINE sub 雜湊}:{活動日期}`（`worker/photos.ts`） | **只有小縮圖**（JPEG） | 上傳的那台瀏覽器上傳完成後送出；R51 起雲端硬碟補抓到的（含影片封面）也順便存進來 | 最後一次加入後 7 天，每人每天最多 200 張 | 每個活動日期 1 次請求 |
| **L2b 雲端硬碟小預覽**（R51） | 雲端硬碟替每個檔案產生的預覽，取 `=s240`（`GET /api/photos/mine/drive-thumbs?date=&ids=`） | 小縮圖（照片與影片封面） | 雲端硬碟自己產生 | 跟著檔案 | 每個日期每 16 個檔案 1 次請求，只在 L1、L2 都沒有時 |
| **L3 雲端硬碟預覽** | 雲端硬碟替每個檔案自動產生的預覽（`thumbnailLink`，取 `=s800`） | 放大圖（含影片封面，有的話） | 雲端硬碟自己產生（剛上傳要等幾分鐘） | 跟著檔案 | 每張 1 次請求，之後存進 L1 |

### 6.3 各條路徑

**① 上傳的那台瀏覽器（寫入）**

1. 選好檔案 → 瀏覽器一次一張製作小縮圖與放大圖（上傳不等它）。R51 起瀏覽器在**讀取時就直接縮到 800 像素**（`createImageBitmap` 的 `resizeWidth`），不用把整張高畫素照片放進記憶體，所以 2.5 億畫素以內都做得出來；不支援這種讀法的瀏覽器維持 5,000 萬畫素上限。上傳的仍是原檔，不受影響。
2. 上傳**完成**後 → 兩張圖存進 **L1**。
3. 同時把小縮圖排進送出佇列 → 湊滿 10 張、或最後一張完成後停 4 秒、或頁面被切走／關閉時立刻送出（`POST /api/photos/mine/thumbs`）→ 存進 **L2**。
4. 上傳失敗或取消：什麼都不存。

**② 格子裡的小縮圖（讀取）**

1. 打開「我上傳的檔案」：清單與 7 天內的檔案一次拿回來（`GET /api/photos/mine`），最新的日期自動展開。
2. 每一格先看 **L1** 有沒有小縮圖 → 有就顯示。
3. 展開的日期裡有檔案在 L1 找不到圖 → 這個日期向 **L2** 讀一次整包（`GET /api/photos/mine/thumbs?date=`）→ 有的顯示並存進 L1。
4. R51：L2 也沒有的（照片與影片）→ 向 **L2b** 要雲端硬碟的小預覽（`GET /api/photos/mine/drive-thumbs`，一次最多 16 個；Worker 確認是本人 7 天內的檔案，對那個日期資料夾列一次清單取得預覽網址，只向 `*.googleusercontent.com` 帶權杖抓 `=s240` 的圖）→ 有的顯示、存進 L1，JPEG 的也存進 L2 給下一台。雲端硬碟還沒產生預覽的先略過。
5. 還是沒有：L1 有放大圖就用放大圖顯示；否則顯示照片或影片圖示。同一個檔案在同一次打開頁面只問一次（L2、L2b 都是）。

**③ 點開放大（讀取）**

1. **L1** 有放大圖 → 直接顯示。
2. 沒有 → 先顯示小縮圖（有的話），同時向 **L3** 要預覽（`GET /api/photos/files/{id}/preview`，Worker 確認是本人 7 天內的檔案後向雲端硬碟抓 `=s800` 圖片回傳）。
   - 成功 → 換成清楚的放大圖，並存進 L1（這台下次點開不再要）。
   - 雲端硬碟還沒產生（回 202）→ 顯示「雲端硬碟還在產生預覽，稍後再打開看看」，下次點開會再試。
   - 其他錯誤 → 顯示「預覽暫時載入不了」。

**④ 刪除**

本人在放大畫面刪除（或管理員刪除）→ 雲端硬碟的原檔移到垃圾桶 → 這台的 L1 立刻刪除 → 伺服器同時從 L2 移除那一張 → 其他裝置 L1 裡的那張因為清單已經沒有這個檔案，不會再顯示，7 天後自動清掉。

### 6.4 各情況會看到什麼

| 情況 | 格子 | 點開 |
|---|---|---|
| 在這台上傳的照片 | L1 小縮圖 | L1 放大圖 |
| 在別台上傳的照片（R49 起、縮圖有送出） | L2 小縮圖（第一次展開時讀） | 先小縮圖，再 L3 放大圖 |
| 在別台上傳、L2 沒有（R49 部署前上傳、送出失敗、舊分頁上傳） | R51 起 L2b 小預覽（雲端硬碟剛上傳還沒產生時先顯示圖示） | L3 放大圖 |
| 影片 | R51 起 L2b 封面（雲端硬碟有的話），否則圖示 | L3 封面或圖示 |
| 高畫素照片（5,000 萬～2.5 億畫素） | R51 起 L1 小縮圖（瀏覽器讀取時縮小）；不支援的瀏覽器走 L2b | L1 放大圖 |
| 瀏覽器做不出縮圖（Android 的 HEIC、超過 2.5 億畫素） | L2b 小預覽或圖示 | L3 放大圖 |
| 無痕視窗或不讓網站存資料的瀏覽器 | L1 存不住，每次打開都從 L2 讀 | 每次點開都從 L3 讀 |

**注意**：網站更新後，**部署前就開著的分頁跑的是舊程式**，舊程式（R48）不會把小縮圖送到 L2，別台就看不到。更新後請重新載入頁面（LINE 內建瀏覽器請關掉重開）。2026-12-17 實測就是因此在別台看不到小縮圖，重新開啟後正常。

### 6.5 對額度的影響

- L1：不連網路。
- L2：每次請求只為確認登入讀 Firestore（約 4 次），不讀照片資料；寫入約每 10 張一次。KV 每天免費寫入 1,000 次、讀取 10 萬次，本隊遠低於此；KV 失敗或額度用完時只是不存，不影響上傳。
- L2b（R51）：每次請求確認登入（約 4 次）＋讀那個日期本人的上傳紀錄（1 次查詢），雲端硬碟列一次資料夾＋每張 1 次抓圖；只在 L1、L2 都沒有時發生，抓到的存進 L1 與 L2，同一台不會再問；每人每 10 分鐘最多 60 次。
- L3：每張約 5 次 Firestore 讀取（確認登入＋讀那筆上傳紀錄）與 2 次雲端硬碟呼叫，同一台只在第一次點開時發生；每人每 10 分鐘最多 120 次。
- 清單本身：本人的日期摘要 1 次查詢＋最近 7 天有上傳的日期各 1 次查詢（最多 10 個），展開日期不再讀 Firestore。
