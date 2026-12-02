# 專案決策紀錄（DECISIONS）

- 更新日期：2026-12-02
- 專案：Volunteer Flow Sync

本文件記錄已確認決策、調整原因及已被新決策取代的舊方案。

## D-001：改採純網頁

- 狀態：Accepted
- 決策：V1 只開發一套響應式網站。
- 說明：志工與管理員共用網站，透過登入身分與角色呈現不同介面。
- V1 不開發 LINE Bot、Flex Message、LIFF。
- 原 Messaging API Channel 保留，未來若需要 LINE 推播再評估使用。

## D-002：所有使用者統一 LINE Login

- 狀態：Accepted
- 決策：志工與管理員都使用 LINE Login。
- 說明：不再採志工 LINE Login、管理員 Google Login 的雙重登入方式。
- LINE Login 只用來驗證身分；系統角色由後端資料庫授權。

## D-003：志工自行申請，管理員審核

- 狀態：Accepted
- 決策：志工首次 LINE 登入後自行提交加入申請，預設為 pending，經管理員核准後才能使用志工功能。
- 說明：不採一次性邀請碼作為 V1 的志工註冊入口。
- 待審核帳號只能查看自己的申請狀態及必要資料，不能使用志工業務功能。

## D-004：管理員人工登記出勤

- 狀態：Accepted
- 決策：V1 出勤由管理員透過網站後台人工登記。
- 不開發 QR Code 自助簽到。

## D-005：Google Drive 使用個人 My Drive

- 狀態：Accepted
- 決策：照片儲存使用專案管理者的 Google One 個人帳號空間。
- 技術方向：Google OAuth Server-side Web Flow，後端代表帳號操作 My Drive。
- 不使用 Service Account 作為照片檔案擁有者；不假設此個人空間是 Shared Drive。
- Refresh Token 需加密保存並有重新授權流程。

## D-006：Firestore 為唯一正式資料來源

- 狀態：Accepted
- 決策：使用 Firestore 管理志工、任務、班次、報名、出勤、公告及照片中繼資料。
- Google Sheets 不作為核心資料庫；GAS 可作為後續報表輸出工具。

## D-007：先搶先贏排班

- 狀態：Accepted
- 決策：志工自行報名採先搶先贏。
- 技術要求：Firestore transaction 防止超收及重複報名。
- 時間衝突、取消期限及候補規則仍待業務決策。

## D-008：Repository 與程式架構

- 狀態：Accepted
- Repository：`Quinnhung/Volunteer`
- 預設分支：`main`
- 初始 Repository 僅有基本 README，尚無網站程式碼。
- 建議前端 React + Vite + TypeScript，部署於 Cloudflare Pages。
- API 使用 Cloudflare Workers。
- 具體框架與 Firestore Worker 存取方式應於 Phase 0 完成 POC 後定案。

## 已被取代的舊方案

| 舊方案 | 新方案 |
|---|---|
| 志工透過 LINE Bot / Flex Message 操作 | 純網頁操作 |
| LIFF 上傳照片 | 一般手機網頁上傳 |
| 一次性綁定碼作為志工加入流程 | 自行申請、管理員審核 |
| 管理員 Google 帳號登入 | 管理員也使用 LINE Login |
| LINE Bot 發送排班及公告通知 | V1 網站內顯示任務、個人班表及公告 |
