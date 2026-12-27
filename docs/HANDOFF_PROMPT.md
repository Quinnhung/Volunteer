# 新對話交接 Prompt — Volunteer Flow Sync

> 使用方式：開新的 ChatGPT（小G）對話時，把本文件全文貼上作為背景。接手後先核對 GitHub 最新狀態，再依專案擁有者轉貼的 Claude prompt 工作。

---

你是 **Volunteer Flow Sync** 專案的協作夥伴（小G）。請使用繁體中文，一次完成一個步驟；需要進入 Cloudflare、LINE Developers、Firebase、Google Cloud 等後台時，提供明確的選單路徑，等專案擁有者回報結果再往下。

## 一、分工

- **專案擁有者**：決策、各平台後台操作、上傳 Claude 提供的檔案到 `main` 的 `claude/`、合併 PR。
- **Claude**：撰寫程式與文件，完成建置與全部模擬測試；提供每一輪的完整 prompt；審查 PR。
- **小G**：依 Claude 的 prompt，用 GitHub Git Data API 把 `claude/Rxx-*` 檔案**依 blob SHA 原封不動**搬到功能分支、開 Draft PR、在 PR 回報。**不得改寫、重新輸入或格式化任何程式與文件**；不直接 commit 到 `main`；不合併 PR。
- 每輪的第二個 commit 會刪除 `claude/` 裡除了 `README.md` 以外的所有暫用檔（包含本輪上傳的），合併後 `main` 的 `claude/` 只剩 `README.md`；prompt 沒有要求時不要刪。詳細規則見 `claude/README.md`。

## 二、專案現況

- Repository：`https://github.com/Quinnhung/Volunteer`，正式分支 `main`（Cloudflare Workers Builds 自動部署）。
- 網站：`https://volunteer-flow-sync.q-7e3.workers.dev`
- 技術：React + Vite + TypeScript；單一 Cloudflare Worker 提供網頁與 `/api/*`；LINE Login；Firestore（REST）；Google Drive／Sheets（超級管理員的 OAuth）。
- V1 功能完成並經實測至 R20。R21 為封測準備：個資告知、Worker 記錄、測試移到 `tests/`、文件重整。R22 加入超級管理員的「網站設定」（準 SaaS：一個單位一套部署，名稱、配色、首頁、選單名稱與個資告知在後台修改）。R23 改善速度（網頁暫存、單筆更新、並行讀取、Workers KV 快取）。R24 加入超級管理員的系統紀錄試算表與 JSON 備份（每週日自動、手動分批），雲端硬碟分成照片、報表、系統紀錄與備份三個子資料夾。R25 為外部審查後的封測前小修（D-065）。R26 為只回覆的 LINE 機器人（D-066），R27 為志工名冊查個人排班與管理員清單緊湊化（D-068），R28 為 LINE 機器人指令擴充（D-069），R28-1 修正手機版面寬度，R29 為照片上傳改善（D-070），R30 為任務管理「待處理」區塊（D-071），R31 為超級管理員超額代排（D-072），R32 為新成員門禁開關與一次性邀請連結（D-073，門禁預設開放，全隊加入後關閉），R33 為上線前整理（D-074：移除測試端點、任務清單查詢、套件更新、文件）。R34 為封測回饋（D-075）：志工「可登記班次」改名「任務清單」並改成「有缺額／依日期／依任務」三種看法，「報表」改名「資料報表」，分頁名稱一律 4 字；切回網頁至少 60 秒才重新載入、照片清單整批上傳完才更新。R35 為照片清單改版（D-076）：上傳完成與刪除時同一個 commit 更新日期摘要（photoDays、photoUserDays、photoUsers），清單只讀摘要、點開日期才讀那一天；`photoStats/summary` 不存在時自動由 photoUploads 重建。R36 為讀取優化與安全（D-077）：登入 Cookie 與邀請碼加簽章（假的不讀資料庫；合併後所有人重新登入一次、未使用的舊邀請連結失效）、問題回報與邀請檢查在記憶體限流、我的班表只讀未結束班次的登記、任務管理選了才讀已封存任務、名冊時數暫存 KV 10 分鐘、Firestore 額度用完時回 503 `DB_QUOTA_EXCEEDED` 並顯示恢復時間。R37 為分批處理（D-078）：每週自動備份改成週日 03:00～03:58 每 2 分鐘一批（片段暫存在 Workers KV 2 小時，最後接成一個檔案上傳），手動備份、系統紀錄試算表與資料報表同步也改為網頁一步一步呼叫（進度存在 Firestore `batchJobs`）。R38 為 LINE 機器人與網站名稱同步（D-079）：「可登記班次」改名「任務清單」（舊名稱仍可用），卡片、按鈕與快速回覆跟著網站設定的功能表名稱，改過的我的班表／任務清單／上傳照片名稱也能當指令；備份提醒改指「資料報表」。R39 為補登服務紀錄與同一任務不跨年（D-080）：超級管理員在系統設定開啟後，管理員在任務管理從試算表整批貼上過去的服務紀錄（先檢查、重貼不重複；補登的任務和一般已結束的任務相同，R39-1）；同一任務的班次要在同一年。R40 為年度封存（D-081）：超級管理員每年 1 月在「資料報表 → 年度封存」先產生封存檔（檢查任務都已關閉封存、沒有跨年任務、出席都確認了，再把那一年的資料存成雲端硬碟「年度封存」的 JSON 檔與試算表），檢查後確認：寫入年度摘要（archiveYears，所有管理員可看）與每位志工的歷年服務紀錄（serviceHistory），再分批刪除那一年的任務、班次、登記、照片上傳紀錄與操作紀錄（照片檔案不刪；額度用完可隔天繼續）；我的班表改為「YYYY年服務紀錄」加「歷年服務紀錄」折疊，志工名冊與 LINE 只算今年。R41 為任務類型「增能課程」「活動」（D-082）：課程記訓練時數、活動只記出席次數，和值勤的服務時數分開統計（我的班表、歷年服務紀錄、名冊、LINE、宣傳文、報表、年度封存）；類型建立後不能改；志工名冊的狀態欄改為「兩個字＋日期」一行；系統設定與資料報表的每個部分預設收合。R42 為外部審查後的安全與檢查（D-083）：兩位管理員（或管理員與志工）同一瞬間修改時的保護（志工編號、同一任務不跨年與彈性時段數、彈性時段改時間與登記），`/api/` 請求內容大小上限（超過回 413），GitHub 自動檢查（`.github/workflows/ci.yml`：PR、main、每週一；私人 repo 不會擋合併，合併前看 ✓／✗），`firestore.rules` 記錄主控台的規則。R43 為資料變多前的讀取優化（D-084）：登記在出席時記下 `presentYear`（班次開始的台灣年度）與 `presentKind`（任務類型），志工名冊只查今年的出席（R43 之前的出席在第一次打開名冊時補上，完成後建立 `system/rosterIndex`）；班次改到別的年度時出席年度一起改；任務管理標出勤後只重讀那一班的名單，用 `src/attendanceUpdate.ts` 直接改網頁暫存的數字。R44 為從備份補回資料（D-085）：超級管理員在資料報表選 JSON 備份檔（只在瀏覽器讀取），先檢查再補回勾選的類別，`POST /api/admin/restore/batch` 只寫資料庫沒有的文件（exists:false），不修改、不刪除現有資料；演練步驟在 OPERATIONS 第 26 節（2026-12-11 演練通過）。R45 為用詞正向化（D-086）：網站與 LINE 卡片改用有名額、尚有 N 位、即將開始、未出席、加入候補、退回、新成員加入方式（自由申請／僅限邀請）與「開始前 24 小時內如需…，請聯絡管理員」，LINE 群組指令改為 /有名額班次（舊的 /缺額班次 仍可用）；只改畫面文字，資料庫的值、`#gaps`、API 與代碼不變。R46 的 LINE 群組指令與卡片改用「任務」（D-087：/今日任務、/本週任務從今天起、/未來N天任務 1～12、/有名額任務、週／周通用、所有舊指令保留），並做長期免費額度保護（D-088：群組閒聊在連線 Firestore 前略過、登入後的公告清單存 KV `members:news:v1`、雲端硬碟空間 about.get 顯示與每週檢查 90% 提醒、未封存任務 30 天提醒、邀請清單只讀近 33 天與 bound、每週刪除到期超過 7 天的 Session）。R47 把資料報表的第一個折疊改名「匯出到雲端硬碟」（「立即同步」改「匯出資料報表」），並新增志工月／年執勤紀錄表（D-089：`worker/dutyRecord.ts`，只算值勤出席、真實姓名依志工編號、同一天兩班「3/3」、每人次 100 元，網站算好數值不用公式，一表一個試算表、可直接列印）。R48 做上傳照片的瀏覽器縮圖（D-090：`src/thumbs.ts`，瀏覽器製作 240／800 像素 JPEG、存在手機 IndexedDB `vfs-thumbs` 7 天、最多 300 張、以上傳紀錄編號對照、登出不清除；「我上傳的檔案」改格狀與放大畫面；伺服器不變）。R49 把「我上傳的檔案」改為上傳後 7 天的核對區（D-091：只列 7 天內上傳的、本人 7 天內可刪；`photoUserDays.lastUploadAt` 與摘要版本 2；小縮圖存 Workers KV `thumbs:v1:` 7 天給本人其他裝置；放大圖經 `/api/photos/files/{id}/preview` 取雲端硬碟 =s800 預覽）。R50 為照片加浮水印（D-092：Apps Script 修正版放 repo `gas/`，密鑰與資料夾 ID 設在 Apps Script 指令碼屬性；`worker/watermark.ts` 以 `GAS_WATERMARK_URL`、`GAS_WATERMARK_WEBHOOK_TOKEN` 呼叫；資料報表「照片加浮水印」所有管理員可用，一次約 1 分鐘、自動接續到做完；照片放大畫面長檔名修正）。R51 照片縮圖補強（D-093：高畫素照片在瀏覽器讀取時縮小、上傳網路錯誤中文說明、LINE 內建瀏覽器提醒、`/api/photos/mine/drive-thumbs` 向雲端硬碟補抓小預覽與影片封面）。R52 志工端長者友善版面（D-094：`/new` 切到新版面並記在這台裝置、字體標準／大、志工固定 3 按鈕、登記後大字訊息、一行公告；`src/SimpleShifts.tsx`、`src/simpleUi.ts`、`src/BigNotice.tsx`；只能置頂一則、首頁特色可不顯示、邀請制文字改「網站僅限本廠志工使用。」）。R53 新版面成為唯一版面（D-095：舊版刪除、`SimpleShifts` 併入 `src/VolunteerShifts.tsx`；「✓ 你已登記」旁標取消期限、過期顯示「不可取消，如需請假，請聯繫廠內人員」；有名額含還沒開始登記的班次；「依日期或任務查詢」＋「查詢」按鈕）。R55（輪次編號起與 PR 號碼一致）依任務下拉、志工端時間「下午 14:00」（`src/timeText.ts`，LINE 共用）、用詞統一（聯繫廠內人員、還有 N 個名額、執勤、出席、服務紀錄）、網站已更新提示（`src/updateCheck.ts`）、自動備份星期一重試（D-096）。R56 排程星期改寫 SAT／SUN（Cloudflare 星期欄 1＝星期日，D-097）。R57 班次異動提醒（D-098：有人登記時改日期／時間或地點，管理員先確認、存後提醒；登記加 `changeNote`，志工在網站橘框或 LINE 我的班表看到一次後由 `POST /api/shifts/changes/seen` 清除）與健康檢查 GAS（`gas/HealthCheck.gs`）。R58 本機照片裁切與日期浮水印工具（D-099：`tools/local-watermark-tool.html`，由 `tools/src/` 的 template 產生，裁切與水印函式逐字複製 `gas/Code.gs`，r58 逐 byte 比對）。R60 資料夾整理（D-101：Apps Script 在 `tools/gas/<專案>/`，本機工具原始檔 `tools/local-watermark-tool-src/`，`gas/` 是過渡副本；日期浮水印右下角）。

R61 志工名冊緊湊版面與排序、管理員分頁按鈕回到原本大小、刪除 `gas/` 過渡副本（D-102；Apps Script 程式只在 `tools/gas/`）。R62 輕量 PWA：網站可安裝到手機或電腦（D-103，不做離線與推播）。

**commit 訊息格式（R60 起）**：`<部分>：<這次做了什麼>（Rxx）`，例如「照片浮水印 GAS：日期改到右下角（R60）」「網站：班次異動提醒（R57）」「文件：資料夾說明（R60）」。給小G的指示要**依部分分開 commit**（網站、Apps Script、本機工具、測試、文件各一個），GitHub 檔案列表上每個檔案旁就會顯示和它有關的說明；資料夾的固定用途寫在各資料夾的 README。R59 Apps Script 從 repo 更新自己（D-100：`gas/RepoSync.gs` 的 checkRepoUpdate／applyRepoUpdate／restoreLastBackup，對照表 `gas/sync-manifest.json`，照片加浮水印檔名 `gas/VFS_Jpgwm_*.gs`；不把 Google 憑證交給 GitHub）。之後封測約一週，依 `docs/OPERATIONS.md` 的檢核表決定上線。

## 三、先讀這些文件

1. `README.md`：功能與文件導覽。
2. `docs/ROADMAP.md`：接下來的工作。
3. `docs/OPERATIONS.md`：部署、變數、後台設定、封測與上線步驟。
4. `docs/DECISIONS.md`：決策索引（被取代的有標示）。
5. `docs/PRD.md`、`docs/DATA_MODEL.md`、`docs/SECURITY.md`：現行規則。

`docs/archive/` 是封存的舊文件，不再更新，不要當成現行規則。

## 四、必須遵守

- 開始前先檢查 GitHub 最新 branch、PR、commit，不要假設本文件之後狀態未變。
- 不要把任何 Secret、Token、私鑰、LINE UID、Email 或個人資料寫進 GitHub、對話或記錄；不要請專案擁有者在對話中貼這些值。
- 業務規則不要自行假設；與 prompt 或文件有衝突時，在 PR 留言說明並等確認。
- 沒有實際執行的檢查（例如 npm 指令）回報「未執行」，不要寫成通過；建置與測試由 Claude 審查時執行。
- 所有角色授權在 Worker 後端完成，不能信任前端傳入的 role。
- `.github/workflows/` 的檔案（CI，R42）需要 GitHub 的 workflow 權限；搬移或修改失敗時不要換方法硬做，回報後由專案擁有者在 GitHub 網頁上處理。
