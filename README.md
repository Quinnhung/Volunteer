# Volunteer Flow Sync

純網頁志工管理平台：以 LINE Login 作為所有使用者的登入方式，集中管理志工申請、任務排班、報名、出勤、公告及活動照片。

> **目前狀態：V1 規格整理中，尚未開始網站功能實作。**  
> Repository 目前以專案文件為主，請以 `docs/` 內的規格作為開發依據。

## V1 已確認決策

- **純網頁**：志工及管理員都使用同一個響應式網站；V1 不開發 LINE Bot、Flex Message 或 LIFF。
- **統一登入**：志工與管理員全部使用 LINE Login。
- **志工申請**：志工自行使用 LINE 登入並提交加入申請，預設為待審核；管理員核准後才能使用志工功能。
- **管理員權限**：由既有管理員授權，不允許使用者自行取得管理員角色。
- **出勤**：由管理員在網站後台人工登記。
- **排班**：採先搶先贏；必須以 Firestore transaction 防止名額超收及重複報名。
- **資料庫**：Firebase Cloud Firestore 為唯一正式資料來源。
- **照片**：使用專案管理者的個人 Google One / My Drive 空間，透過 Google OAuth 由後端授權上傳原始照片。
- **部署**：GitHub 管理原始碼，Cloudflare Pages 託管前端，Cloudflare Workers 提供後端 API。
- **報表**：Google Apps Script / Google Sheets 可作為後續報表同步管道，不作為主要資料庫。

## 文件索引

- [產品需求規格 PRD](docs/PRD.md)
- [系統架構 ARCHITECTURE](docs/ARCHITECTURE.md)
- [Firestore 資料模型 DATA_MODEL](docs/DATA_MODEL.md)
- [安全與權限 SECURITY](docs/SECURITY.md)
- [開發路線圖 ROADMAP](docs/ROADMAP.md)
- [決策紀錄 DECISIONS](docs/DECISIONS.md)

## V1 主要模組

### 志工端
- LINE Login 登入
- 自行申請加入、查看審核狀態
- 查看任務與可報名班次
- 先搶先贏報名、取消報名
- 查詢個人班表及出勤紀錄
- 查看公告
- 上傳及查看活動照片
- 維護個人資料

### 管理員端
- LINE Login 登入及管理員權限控管
- 審核志工申請、管理志工資料
- 建立任務、班次及名額
- 管理員代為安排志工
- 人工登記出勤
- 發布公告
- 管理活動照片
- 查看及匯出報表
- 檢視重要操作紀錄

## 建議技術堆疊

| 層次 | 技術 |
|---|---|
| 前端 | React + Vite + TypeScript（建議方案，Phase 0 驗證後定案） |
| 靜態網站 | Cloudflare Pages |
| API / OAuth Callback | Cloudflare Workers |
| 登入 | LINE Login v2.1 / OpenID Connect |
| 資料庫 | Firebase Cloud Firestore |
| 照片儲存 | Google Drive API v3（個人 My Drive） |
| 報表同步 | Google Apps Script + Google Sheets（後續階段） |
| 原始碼 | GitHub |

## 開發原則

1. Firestore 是正式資料的唯一來源，Google Sheets 不得與 Firestore 雙向任意修改。
2. LINE Login 只負責驗證 LINE 身分；志工資格及管理員角色由後端資料決定。
3. 未核准申請者只能查看申請狀態及必要的個人資料。
4. 所有敏感操作在 Worker 後端重新驗證身分及權限。
5. LINE Channel Secret、Google OAuth Token、Firebase Service Account 等機密不得提交至 Git。
6. 先完成登入、權限、排班併發及 Google Drive 上傳的技術驗證，再擴充完整功能。

## 開始開發

請先閱讀 [ROADMAP.md](docs/ROADMAP.md) 的 Phase 0。任何正式程式碼開始前，先完成 LINE Login Channel、Firestore 後端存取及 Google Drive OAuth 的概念驗證。

## License

尚未指定。正式公開或供他人使用前，請由專案擁有者決定授權條款。
