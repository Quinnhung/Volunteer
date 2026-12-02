# 開發路線圖（ROADMAP）

- 版本：V1.1 Phase 0 scaffold
- 更新日期：2026-12-02
- 目前狀態：專案骨架已建立；外部服務端到端驗證待完成

## 開發原則

- 先做技術風險驗證，再大量開發 UI。
- 每個階段完成時，更新文件、測試結果及 Git commit。
- main 保持可部署狀態；功能開發使用獨立 branch / Pull Request。
- 不提交任何真實 OAuth Token、Channel Secret 或 Service Account 金鑰。
- V1 以純網頁為唯一使用介面；不開發 LINE Bot / LIFF。

## Phase 0 — 環境與關鍵技術驗證

### A. LINE Login
- [ ] 確認既有 Messaging API Channel 所屬 Provider。
- [ ] 在適當 Provider 建立 LINE Login Channel（若尚未存在）。
- [x] 建立 LINE Login Authorization Code / PKCE / state / nonce 程式骨架。
- [x] 建立後端 LINE Verify ID Token API 呼叫及 claims 基本檢查。
- [ ] 設定 Web App、Callback URL 及必要 scope。
- [ ] 完成實際 LINE 帳號端到端登入測試。
- [ ] 確認 Developing / Published 狀態及測試帳號可用性。

### B. Cloudflare 與網站
- [x] 建立 React + Vite + TypeScript 專案骨架。
- [x] 建立 Cloudflare Vite Plugin 與 Worker API。
- [x] 建立 /api/health 與 LINE Login 設定檢查 API。
- [ ] 安裝依賴並通過 typecheck / build。
- [ ] 確認 Cloudflare 帳號及可使用的網域。
- [ ] 連接 GitHub 到 Cloudflare Builds。
- [ ] 建立 Worker 測試部署。
- [ ] 驗證正式 HTTPS Cookie、Callback 及 API 路由。

### C. Firebase / Firestore
- [ ] 建立或確認 Firebase Project。
- [ ] 啟用 Firestore 並選定資料庫區域。
- [ ] 建立後端 Service Account / IAM 權限。
- [ ] 驗證 Cloudflare Workers 可安全存取 Firestore。
- [ ] 設定拒絕未授權 Client 存取的 Security Rules。
- [ ] 驗證 transaction 及併發搶名額 POC。

### D. Google Drive 個人帳號
- [ ] 建立或選定 Google Cloud Project。
- [ ] 啟用 Google Drive API。
- [ ] 設定 OAuth consent screen 及 Web OAuth Client。
- [ ] 由專案管理者個人 Google One 帳號完成 OAuth 授權。
- [ ] 取得並安全保存 Offline Refresh Token。
- [ ] 建立專案專用 My Drive 資料夾。
- [ ] 驗證 Drive Resumable Upload。
- [ ] 驗證手機瀏覽器分段上傳、進度、失敗重試及續傳。
- [ ] 確認 Refresh Token 在 OAuth Testing / In production 狀態下的有效性及必要驗證要求。

### Phase 0 驗收
- [ ] LINE 登入可以完成並由後端驗證。
- [ ] Worker 可建立及撤銷網站 Session。
- [ ] 管理員／志工身分只能由 Firestore 後端資料決定。
- [ ] Firestore transaction 能阻止最後一個名額被多人同時取得。
- [ ] 手機上傳的原始照片可保存至管理者個人 My Drive。
- [ ] 上傳中斷後可查詢狀態並續傳，或明確重新啟動失敗工作階段。
- [ ] Secret 不會暴露在前端、GitHub 或 Log。

## Phase 1 — 正式登入、申請與審核

- [ ] 實作正式 Session、登出及 Session 撤銷。
- [ ] 建立 users、volunteerApplications、volunteers、admins。
- [ ] 建立受控的第一位 super_admin 初始化程序。
- [ ] 志工自行提交申請，預設 pending。
- [ ] 管理員審核、核准及拒絕。
- [ ] 建立不同角色的首頁及 API 權限。
- [ ] 完成待審帳號越權測試。

## Phase 2 — 任務、班次與先搶先贏排班

- [ ] 建立任務管理。
- [ ] 建立班次及名額管理。
- [ ] 志工瀏覽開放班次。
- [ ] 實作報名 transaction。
- [ ] 實作取消報名及名額釋出。
- [ ] 實作管理員代排。
- [ ] 建立個人班表。
- [ ] 測試重複報名、併發搶位、取消重送及交易重試。
- [ ] 確認並實作時間衝突及取消期限規則（需先由專案擁有者決定）。

## Phase 3 — 出勤、公告與管理功能

- [ ] 管理員人工登記出勤。
- [ ] 志工查詢個人出勤紀錄。
- [ ] 管理員新增及發布公告。
- [ ] 志工瀏覽公告。
- [ ] 建立管理員儀表板。
- [ ] 建立 Audit Log。
- [ ] 完成管理員代排與出勤異動追蹤。

## Phase 4 — 照片上傳與活動照片庫

- [ ] 建立 Google Drive OAuth 連線管理。
- [ ] 建立照片上傳 API。
- [ ] 實作分段上傳及續傳。
- [ ] 實作照片中繼資料寫入 Firestore。
- [ ] 實作活動照片列表及權限檢查。
- [ ] 實作失敗重試、過期工作階段清理及管理員刪除。
- [ ] 測試大量照片及手機網路中斷情境。

## Phase 5 — 報表、整合測試及正式部署

- [ ] 建立排班及出勤查詢報表。
- [ ] 匯出 CSV / Excel（格式另定）。
- [ ] 評估 GAS 定時同步至 Google Sheets。
- [ ] 完成手機、平板及桌面 RWD 測試。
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
- GAS / Google Sheets 自動報表。
