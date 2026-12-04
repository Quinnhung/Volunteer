# 開發路線圖（ROADMAP）

- 版本：V1.3 試營運（R15）
- 更新日期：2026-12-04
- 目前狀態：V1 試營運。志工申請與審核、任務與排班、出勤與服務時數、公告、志工名冊、Google 試算表報表、志工與管理員照片上傳都已上線，R12～R14 於 2026-12-04 經專案擁有者實測未遇到問題；R15（首頁與版面改版、上傳清單搜尋篩選）待實測。

## 開發原則

- 先做技術風險驗證，再大量開發 UI。
- 每個階段完成時，更新文件、測試結果及 Git commit。
- main 保持可部署狀態；功能開發使用獨立 branch / Pull Request。
- 不提交任何真實 OAuth Token、Channel Secret、Service Account 金鑰或其他 Secret。
- V1 以純網頁為唯一使用介面；不開發 LINE Bot / LIFF。
- Firestore 是唯一正式資料來源；Google 試算表只作報表輸出（R13 起手動同步，D-037）。
- 每次交接先閱讀 README、DECISIONS、ROADMAP、DEVELOPMENT_LOG 及本文件的交接 Prompt。

## 目前里程碑

| 項目 | 狀態 | 說明 |
|---|---|---|
| React + Vite + TypeScript 專案骨架 | 完成 | 位於 `phase-0/scaffold` |
| Cloudflare Worker + Static Assets | 完成 | 同一 Worker 提供 SPA 與 `/api/*` |
| Cloudflare 建置與部署 | 完成 | Cloudflare Build 中 Bun install、typecheck、build、deploy 成功 |
| LINE Login 設定 | 完成 | LINE Login Channel、Web App、Callback URL 及 Worker Variables / Secrets 已設定 |
| LINE Login 端到端驗證 | 完成 | 真實 LINE 帳號登入；Callback、Token 交換及 ID Token Verify 成功 |
| 正式網站 Session | 完成並實測 | R04：LINE callback 建立 Session；/api/me 查詢登入者與角色；登出撤銷 Session（2026-12-03） |
| Firestore | POC 完成 | Worker 以服務帳號經 REST API 讀寫；transaction 併發與重複報名已實測通過 |
| 志工申請／審核 | 2026-12-03 實測通過 | Phase 1 |
| 任務、班次、登記 | 2026-12-04 實測通過（含 R12 任務列表與管理員職稱） | Phase 2 |
| 出勤、公告、志工名冊、報表 | R13 實作，2026-12-04 實測未遇到問題 | Phase 3 |
| Google Drive 照片上傳 | 志工與管理員上傳（R14）2026-12-04 實測未遇到問題；上傳清單搜尋篩選（R15）2026-12-04 測試通過 | Phase 4 |
| 首頁與登入後版面 | R15 改版、R16 選單分組與分頁合併（志工名冊含申請審核、系統設定），2026-12-04 測試通過；R18 三組顏色區分，待實測 | D-040、D-042、D-043、D-049 |
| 公告改版與問題回報 | R17：公告管理、對外公開、HTML 編輯器、登入後公告區；頁尾問題回報（存在網站），2026-12-04 測試通過；R18 可刪除回報，待實測 | D-044、D-045、D-050 |
| 註銷志工資格、批次班次、LINE 宣傳文 | R18：停權改為註銷志工資格（可重新申請、保護超級管理員）、批次建立與複製班次、任務的 LINE 宣傳訊息範本，2026-12-05 測試通過 | D-046、D-047、D-048 |
| 可登記班次清單、任務封存與篩選 | R19：可登記班次卡片／清單與日期篩選、任務期間、已結束、待確認出勤、關閉封存、一鍵封存、任務篩選，2026-12-05 測試通過 | D-051 |
| 彈性時段任務 | R20：合計名額、時段上限、志工自選與修改開始時間；時數上限 8 小時整數；我的班表清單，待實測 | D-052、D-053 |

## Phase 0 — 環境與關鍵技術驗證

### A. LINE Login

- [x] 確認既有 Messaging API Channel 所屬 Provider。
- [x] 在同一 Provider 底下建立 LINE Login Channel。
- [x] 建立 LINE Login Authorization Code / PKCE / state / nonce 程式骨架。
- [x] 建立後端 LINE Verify ID Token API 呼叫及 claims 基本檢查。
- [x] 設定 Web App、Callback URL 及必要 scope（openid、profile）。
- [x] 完成實際 LINE 帳號端到端登入測試。
- [x] 確認測試帳號可使用目前 Channel 狀態完成登入。
- [x] Cloudflare Worker 正確讀取四項 LINE 設定；診斷結果全部為 true。

### B. Cloudflare 與網站

- [x] 建立 React + Vite + TypeScript 專案骨架。
- [x] 建立 Cloudflare Vite Plugin 與 Worker API。
- [x] 建立 /api/health、LINE Login config 與安全診斷 API。
- [x] Cloudflare Build 完成依賴安裝、typecheck、build。
- [x] 連接 GitHub 到 Cloudflare Builds。
- [x] 建立 Worker 測試部署。
- [x] 驗證 workers.dev HTTPS、Cookie、Callback 及 API 路由。
- [x] 在 wrangler.jsonc 設定 `keep_vars: true`，避免部署時覆蓋 Dashboard 設定的明文 Variables。
- [x] 加入 package-lock.json，Cloudflare 依 lockfile 安裝（R01）
- [x] PR #1 合併時將 Cloudflare production branch 改為 main
- [ ] 決定及設定正式自訂網域（目前使用 workers.dev 網址）。
- [ ] 正式上線前檢查是否移除或限制 `/api/auth/line/diagnostics`。

### C. Firebase / Firestore（POC 已完成）

- [x] 確認／建立 Firebase Project。
- [x] 決定資料庫區域（asia-east1）。
- [x] 啟用 Firestore Native mode。
- [x] 設計 Worker 認證方式（REST + 服務帳號 JWT）。
- [x] 建立最小權限服務帳號（roles/datastore.user）。
- [x] 設定 Security Rules 拒絕 Client 存取。
- [x] 將必要憑證以 Cloudflare Secret 安全保存，不提交 GitHub、不放前端。
- [x] 驗證 Worker 可讀寫測試文件。
- [x] 驗證 transaction 及併發搶名額 POC。
- [ ] 文件化備份、資料刪除及資料保存政策。

### D. Google Drive（專案擁有者 Workspace 帳號）

- [x] OAuth 連線、加密保存 Refresh Token、建立專用資料夾、測試上傳（2026-12-03 實測通過）。
- [ ] 建立或選定 Google Cloud Project（可評估與 Firebase 共用）。
- [x] 啟用 Google Drive API（2026-12-03）。
- [ ] 設定 OAuth consent screen 及 Web OAuth Client。
- [ ] 由專案擁有者的 tamee.org Google Workspace 帳號完成 OAuth 授權。
- [ ] 取得並安全保存 Offline Refresh Token。
- [x] 建立專案專用 My Drive 資料夾（2026-12-03）。
- [x] 驗證 Drive Resumable Upload（2026-12-03 實測通過）。
- [x] 驗證手機瀏覽器分段上傳、進度及中斷續傳（2026-12-03 實測通過）。
- [ ] 確認 Refresh Token 在 OAuth Testing / In production 狀態下的有效性及必要驗證要求。

### Phase 0 驗收

- [x] LINE 登入可以完成並由後端驗證。
- [x] Worker 可建立及撤銷正式網站 Session（2026-12-03 實測通過）。
- [x] 管理員／志工身分只能由 Firestore 後端資料決定（2026-12-03 實測通過）。
- [x] 第一位 super_admin 已由專案擁有者於 2026-12-03 在 Firebase 主控台手動初始化。
- [x] Firestore transaction 能阻止最後一個名額被多人同時取得。
- [x] 手機上傳的原始照片可保存至管理者個人 My Drive（2026-12-03 實測通過）。
- [x] 上傳中斷後可查詢狀態並續傳（2026-12-03 實測通過）。
- [ ] Secret 不會暴露在前端、GitHub 或 Log，並完成安全檢查。

## Phase 1 — 正式登入、申請與審核

- [x] 實作正式 Session、登出及 Session 撤銷（2026-12-03 實測通過）。
- [x] 建立 users、volunteerApplications、volunteers、admins。
- [x] 完成第一位 super_admin 初始化（Firebase 主控台手動程序，2026-12-03）。
- [x] 志工自行提交申請，預設 pending（2026-12-03 實測通過）。
- [x] 管理員審核、核准及拒絕（2026-12-03 實測通過）。
- [ ] 建立不同角色的首頁及 API 權限。
- [x] 完成待審帳號越權測試（Claude 模擬測試通過，2026-12-03）。
- [x] 完成 CSRF / Origin 檢查及 Session 安全測試（登入速率限制暫不實作，見 D-023）。
- [x] 靜態資產安全標頭（public/_headers：CSP、frame-ancestors、Referrer-Policy 等）（2026-12-04 實測通過）
- [x] super_admin 指定與停用一般管理員（2026-12-04 super_admin 端實測通過，第二帳號端由 Claude 模擬測試）。
- [ ] 評估字型載入方式（目前 styles.css 以 @import 載入 Google Fonts）

## Phase 2 — 任務、班次與先搶先贏排班

- [x] 建立任務管理（2026-12-04 實測通過）。
- [x] 建立班次及名額管理（2026-12-04 實測通過）。
- [x] 志工瀏覽開放班次（2026-12-04 實測通過）。
- [x] 實作報名 transaction（2026-12-04 實測通過）。
- [x] 實作取消報名及名額釋出（2026-12-04 實測通過）。
- [x] 實作管理員代排（2026-12-04 實測通過）。
- [x] 建立個人班表（2026-12-04 實測通過）。
- [x] 測試重複報名、併發搶位、取消重送及交易重試（Claude 模擬測試通過，2026-12-04）。
- [x] 確認並實作時間衝突及取消期限規則（2026-12-04 確認：不檢查重疊、開始前 24 小時；2026-12-04 實測通過）。
- [x] 候補與管理員手動遞補（Claude 模擬測試通過；第二帳號待實測）。
- [x] 每個班次的報名開放與截止時間（2026-12-04 實測通過）。
- [x] 班次時間以整點／半點開始、以時間長度取代結束時間（2026-12-04 實測通過）。
- [x] 複製任務（2026-12-04 實測通過）。
- [x] 登入後分頁版面、錯誤訊息位置與「登記」用語（2026-12-04 實測通過）。
- [x] 任務列表快速操作與展開班次（R12 實作、R13 移除細部管理；2026-12-04 專案擁有者回報實測未遇到問題）。
- [x] 管理員職稱（R12 實作；2026-12-04 專案擁有者回報實測未遇到問題）。

## Phase 3 — 出勤、公告與管理功能

- [x] 管理員人工登記出勤與服務時數（R13，2026-12-04 實測未遇到問題）。
- [x] 志工查詢個人出勤紀錄與累計時數（R13，2026-12-04 實測未遇到問題）。
- [x] 管理員新增、發布、置頂、下架、刪除公告（R13，2026-12-04 實測未遇到問題）。
- [x] 志工瀏覽公告（R13，2026-12-04 實測未遇到問題）。
- [x] 志工名冊：累計時數、改姓名、停權／恢復、志工編號（R13／R14，2026-12-04 實測未遇到問題）。
- [x] 註銷志工資格取代停權，被註銷者可重新申請（R18，2026-12-05 測試通過）。
- [x] 批次建立與複製班次（R18，2026-12-05 測試通過）。
- [x] 任務的 LINE 宣傳訊息範本（R18，2026-12-05 測試通過）。
- [x] 刪除問題回報（R18，2026-12-05 測試通過）。
- [x] 可登記班次清單檢視與日期篩選（R19，2026-12-05 測試通過）。
- [x] 任務已結束、待確認出勤、關閉封存、一鍵封存與任務篩選（R19，2026-12-05 測試通過）。
- [ ] 彈性時段任務：合計名額、時段上限、志工自選與修改開始時間（R20 實作，待實測）。
- [ ] 時數上限 8 小時整數、我的班表清單檢視（R20 實作，待實測）。
- [x] 刪除沒有人登記的測試任務與班次（R13，2026-12-04 實測未遇到問題）。
- [ ] 建立管理員儀表板。
- [x] 建立 Audit Log（寫入已完成；查閱介面尚未做）。
- [x] 完成管理員代排與出勤異動追蹤（auditLogs）。
- [ ] Audit Log 查閱介面。

## Phase 4 — 照片上傳與活動照片庫

- [x] 建立 Google Drive OAuth 連線管理（R06，2026-12-03 實測通過）。
- [x] 建立照片上傳 API（R07，2026-12-03 實測通過）。
- [x] 實作分段上傳及續傳（R07，2026-12-03 實測通過）。
- [x] 實作照片中繼資料寫入 Firestore（R07，2026-12-03 實測通過）。
- [x] 開放已核准志工與管理員上傳，檔名加識別碼、志工編號（R14，2026-12-04 實測未遇到問題）。
- [x] 上傳清單與權限檢查：志工看自己、管理員看全部（R14，2026-12-04 實測未遇到問題）。
- [x] 上傳清單搜尋與篩選（R15，2026-12-04 測試通過）。
- [ ] 活動照片相簿瀏覽。
- [ ] 實作失敗重試、過期工作階段清理及管理員刪除。
- [ ] 測試大量照片及手機網路中斷情境。

## Phase 5 — 報表、整合測試及正式部署

- [x] 排班、出勤、志工名冊、照片上傳資料同步到 Google 試算表，報表在試算表內自製（R13／R14，2026-12-04 實測未遇到問題；取代原本的 CSV 匯出與 GAS 定時同步規劃）。
- [ ] 完成手機、平板及桌面 RWD 測試（R15～R19 手機與電腦測試通過；平板未測）。
- [ ] 完成權限、併發、檔案上傳及錯誤情境測試。
- [ ] 完成資料備份、還原及操作說明。
- [ ] 完成正式網域及 Cloudflare 部署。
- [ ] 完成 LINE Login Channel 發布檢查。
- [ ] 完成 Google OAuth 正式使用狀態及必要驗證檢查。

## V1 完成定義

- 志工可自行使用 LINE 登入並申請加入。
- 管理員可審核並管理志工。
- 志工可瀏覽任務及先搶先贏報名。
- 排班名額不超收、不重複報名。
- 管理員可人工登記出勤。
- 管理員可發布公告。
- 志工可從手機網頁上傳及查看有權限的原始活動照片。
- 重要資料與管理操作可追蹤。
- 正式環境已完成基本安全、備份及部署驗收。

## 尚未排入 V1 的可能擴充

- LINE Messaging API 推播與通知。
- PWA 安裝及離線能力。
- 候補與自動遞補。
- QR Code 簽到。
- 多單位或多組織管理。
- Google 試算表定時自動同步（目前為手動同步）。
- 問題回報寄 Email 通知（可用已連線的 Google 帳號透過 Gmail API）。
- 公告定時發布與到期自動下架、類型標籤。
