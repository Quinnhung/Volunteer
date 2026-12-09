# 系統架構（ARCHITECTURE）

- 更新日期：2026-12-09（R36）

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
| 報表 | Google Sheets API | `worker/sheets.ts` |
| 系統紀錄與備份 | Google Drive API、Google Sheets API、Cloudflare Cron Triggers（每週） | `worker/backup.ts` |
| LINE 機器人 | LINE Messaging API（webhook＋Reply API）、Flex Message | `worker/line-bot.ts` |
| 靜態安全標頭 | Cloudflare `_headers` | `public/_headers` |
| 測試 | Node + esbuild 模擬測試 | `tests/` |

## 3. Worker 模組

| 檔案 | 負責 |
|---|---|
| `index.ts` | 路由、LINE 登入 start／callback（含新成員門禁判斷與邀請連結，R32）、請求記錄 |
| `session.ts`、`auth-api.ts` | Session 建立與驗證（R36 起 Cookie 與邀請碼加簽章，`signValue`／`verifySigned`）、`/api/me`、登出 |
| `access.ts` | 取得登入者角色、Origin／CSRF 檢查、共用 auditLogs 寫入 |
| `applications.ts` | 志工申請與審核 |
| `admins.ts` | 管理員指定、停用、職稱 |
| `roster.ts` | 志工名冊、志工編號、註銷志工資格 |
| `scheduling.ts` | 任務、班次、彈性時段、登記、候補、遞補、代排、出勤、封存 |
| `announcements.ts`、`html.ts` | 公告與 HTML 白名單清理 |
| `issues.ts` | 問題回報與次數限制 |
| `rateLimit.ts` | 不用登入的入口（問題回報、檢查邀請連結）在記憶體的大約次數限制（R36，D-077） |
| `drive.ts`、`photos.ts` | 雲端硬碟連線、照片上傳（先建日期資料夾）、清單（日期摘要＋點開才讀那一天，R35）、誤傳刪除 |
| `sheets.ts` | 試算表同步 |
| `line-bot.ts` | LINE 機器人 webhook、指令解析（中文與英文別名）、群組綁定、Flex Message 卡片、管理員 /待辦 與 /查志工、超級管理員狀態面板（R26、R28）；查詢沿用 `scheduling.ts`、`announcements.ts`、`backup.ts` 的同一套計算 |
| `backup.ts` | 系統紀錄試算表、JSON 備份（手動分批、每週排程）（R24） |
| `siteSettings.ts` | 網站設定（公開讀取、超級管理員修改）、個資告知版本、新成員門禁開關（R32） |
| `invites.ts` | 一次性邀請連結（產生、清單、撤銷、公開檢查）、登入時的門禁與邀請判斷、受邀志工送出申請時用掉邀請（R32，D-073） |
| `kv.ts` | Workers KV 讀寫與刪除（失敗時當作沒有快取；R36 加志工名冊時數暫存） |
| `requestLog.ts` | 不含個資的請求記錄 |

## 4. 主要流程

- **登入**：Worker 產生 state、nonce、PKCE，導向 LINE；callback 驗證後建立 Session（Firestore 只存雜湊），Cookie 為 `__Host-vfs_session`（R36 起為 Session ID＋簽章，沒有正確簽章的 Cookie 不讀資料庫）。角色每次請求重新從 Firestore 判斷。R32：邀請連結的隨機碼放在同一個簽章 Cookie 經過 LINE；callback 一次讀取門禁、此人的管理員／志工／申請文件與邀請，門禁關閉且不是成員又沒有可用邀請時不建立 Session；綁定或使用邀請與建立 Session 在同一次寫入（`invites.ts` 的 decideLogin）。
- **登記**：Firestore transaction 讀取班次、任務、登記與志工文件，檢查後一起寫入；衝突自動重試最多 4 次。彈性時段另讀取同任務所有時段檢查合計名額。
- **照片上傳**：瀏覽器以 8 MiB 分段送到 Worker，Worker 用超級管理員的 OAuth 轉送到 Drive Resumable Upload；上傳工作階段網址加密存在 Firestore，不給瀏覽器。中斷後瀏覽器以 localStorage 記住的 uploadId 續傳。
- **照片清單**（R35，D-076）：上傳完成與刪除時，同一個 commit 以遞增更新三種摘要（每個日期、每位上傳者每個日期、每位上傳者）；清單只讀摘要，點開日期才讀那一天的上傳紀錄。摘要狀態文件不存在時，下一次打開清單由 photoUploads 重建。
- **讀取量**（R36，D-077）：我的班表先讀還沒結束的班次，再只讀自己在這些班次的登記；任務管理預設不讀已封存任務；志工名冊的出席／時數暫存在 KV 10 分鐘；Firestore 每日額度用完時 `index.ts` 把該請求的 5xx 改成 503 `DB_QUOTA_EXCEEDED`（`firestore.ts` 記錄 429／RESOURCE_EXHAUSTED 的次數，請求前後比較）。
- **報表**：管理員按同步，Worker 讀取 Firestore，用同一個 Drive 授權寫入「報表」資料夾裡的試算表。
- **備份**（R24）：Cloudflare 每週日凌晨 3 點（台灣時間）呼叫 Worker 的 `scheduled`，讀取各集合並存一個 JSON 檔到「系統紀錄與備份」資料夾；手動備份由網頁一頁一頁請 Worker 讀取，最後一次存檔。雲端硬碟主資料夾底下有「照片」「報表」「系統紀錄與備份」三個子資料夾（D-063）。

## 5. 限制與設計考量

- Workers 免費方案：每個請求最多 50 個子請求、10 ms CPU。登記類 API 每次只處理一人；任務列表用 `taskId IN`（每次 30 個）批次查詢；封存的任務把期間存在任務上，不再查班次。
- Firestore 查詢只用單一欄位條件，不需要複合索引；篩選與排序在 Worker 內做。任務清單分開查未封存與已封存的任務（R33），已封存再多也不會擠掉進行中的任務。
- 會隨資料量變慢的地方（志工名冊算總時數、每週自動備份、報表與系統紀錄同步）與暫不處理的理由見 DECISIONS D-074、ROADMAP 第 2 節。
- 每週自動 JSON 備份（D-064）；資料量變大到一次排程超過 50 個子請求時改用手動備份，並評估付費方案。

細節見 [DATA_MODEL](DATA_MODEL.md)、[SECURITY](SECURITY.md)；後台設定與變數見 [OPERATIONS](OPERATIONS.md)。

任務管理最上方的「待處理」區塊是 `src/TaskAttention.tsx`，資料來自任務列表 API 回應的 attention 欄位（`worker/scheduling.ts` 的 attentionOf，與任務列表同一次讀取），選單的待確認出勤數也用同一份網頁暫存資料（R30，D-071）。

網站設定的欄位、字數上限、預設值與配色清單在 `src/siteConfig.ts`，網頁與 Worker 共用；網頁目前使用的設定在 `src/siteState.ts`（R22，D-058）。

效能（R23，D-061、D-062）：存取權杖與公開資料（網站設定、對外公告）經 Workers KV（綁定 `VFS_CACHE`）快取，讀取順序為 Worker 記憶體 → KV → Firestore／Google，KV 失敗時直接查原來源；權限、名額、班表不快取。網頁端 `src/dataCache.ts` 把看過的資料留在當下網頁的記憶體，回到分頁立即顯示並在背景更新，登出或換人時清除；頁面從背景切回時，資料超過該畫面時效（至少 60 秒）才重新載入，選單「任務管理」的待確認數字最多 5 分鐘重新載入一次（R34，D-075）。
