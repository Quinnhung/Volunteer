# Volunteer Flow Sync

純網頁志工管理平台：所有使用者以 LINE Login 登入，集中管理志工申請、任務排班、登記、出勤、公告、活動照片與報表。

> **目前狀態**：V1 功能完成並經實測（至 R20）。R21 封測準備已合併；R22 加入「網站設定」（一個單位一套部署，名稱、配色、首頁、選單名稱與個資告知在後台修改）。R23 改善速度：網頁記住看過的資料、操作後只更新那一筆、Cloudflare Workers KV 快取存取權杖與公開資料。R24 加入系統紀錄試算表與資料庫備份（每週日自動備份成 JSON，超級管理員限定），雲端硬碟整理成照片、報表、系統紀錄與備份三個資料夾。R25 依外部審查做封測前小修（照片選完自動上傳、名單顯示目前姓名等）。R26 加入只回覆的 LINE 機器人：群組查本週／下週班表、志工一對一查自己的班表。R27 志工名冊可展開個別志工的排班與出勤並取消登記，系統設定的管理員清單改為緊湊排列。R28 擴充 LINE 機器人指令：群組查今日／明日／缺額班次，志工查可登記班次、時數、公告與照片識別碼，管理員私訊查待辦與個別志工；R28-1 修正手機畫面比螢幕寬。R31 額滿時超級管理員可以超額代排（確認後加入，班次標「超 N」、彈性任務標「合計超 N」，超額期間不能遞補，寫入操作紀錄，報表加超額人數）。R30 任務管理最上方加「待處理」區塊（待確認出勤、今天的班次、近期缺人），可在原地標出勤，選單顯示待確認出勤班次數。R29 改善照片上傳：電腦可拖放、同時上傳 3 個、整批進度、切回自動續傳、清單依日期分組、24 小時內可刪除誤傳的檔案（管理員隨時）。R32 加入新成員門禁與一次性邀請連結：全隊加入後超級管理員可以關門，之後新成員用管理員給的連結加入（受邀志工送出申請直接核准；超級管理員也可以邀請管理員）。目前約 5 位志工封測中，之後依檢核表決定正式上線。

## 功能

- **志工**：LINE 登入、志工申請；可登記班次（卡片／清單、日期篩選）、先登記優先與候補、彈性時段自選開始時間；我的班表與出勤時數；上傳照片與影片；公告。
- **管理員**：任務與班次（固定班次、彈性時段、批次建立、複製、封存）、名單遞補與代排、出勤；志工名冊與申請審核、志工邀請連結；公告管理；LINE 宣傳文；同步到 Google 試算表。
- **超級管理員**：管理員指定與職稱、新成員門禁開關與管理員邀請連結、雲端硬碟連線、問題回報；網站設定（品牌、5 組配色、首頁文字與聯絡方式、功能表名稱、個資告知與歷史版本）；系統紀錄試算表、資料庫備份（每週自動與手動）；LINE 機器人狀態與群組綁定。

## 技術

| 層次 | 技術 |
|---|---|
| 前端 | React + Vite + TypeScript |
| 網站與 API | 單一 Cloudflare Worker（Static Assets + `/api/*`） |
| 登入 | LINE Login v2.1 / OpenID Connect |
| 資料庫 | Firebase Cloud Firestore（Worker 以 REST 存取）；Cloudflare Workers KV 只作快取 |
| 照片與報表 | Google Drive API、Google Sheets API（超級管理員的 OAuth 授權） |
| 原始碼與部署 | GitHub → Cloudflare Workers Builds（`main`） |

## 文件導覽

| 文件 | 內容 |
|---|---|
| [docs/PRD.md](docs/PRD.md) | 產品需求與現行規則：角色、功能、排班、出勤、照片、公告 |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | 操作手冊：部署、Cloudflare 變數、外部後台設定、Worker 記錄與耗時量測、封測流程與檢核表、上線前清空、上線檢查、網站設定、新單位建置、Workers KV、系統紀錄與備份（含還原原則）、LINE 機器人設定 |
| [docs/TEST_RECORD.md](docs/TEST_RECORD.md) | 測試紀錄：模擬測試、各輪實測總表、待實測項目 |
| [docs/DECISIONS.md](docs/DECISIONS.md) | 決策紀錄（開頭有索引與取代關係） |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | Firestore 集合與欄位 |
| [docs/SECURITY.md](docs/SECURITY.md) | 安全與權限規範 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 系統架構與程式模組 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 接下來的工作與已完成階段 |
| [docs/HANDOFF_PROMPT.md](docs/HANDOFF_PROMPT.md) | 給新對話的交接說明 |
| [docs/archive/](docs/archive/) | 已封存的舊文件（Phase 0 手冊、開發歷程、Firestore POC） |

## 本機開發

需求：Node.js 22.12.0 以上。

```bash
npm ci
cp .env.example .dev.vars   # 填入本機測試用值，不要提交
npm run dev                 # http://localhost:5173
npm test                    # 模擬測試，不需網路與帳號
npm run build               # typecheck + 建置
```

未設定 LINE Login 變數時，登入按鈕會停用。變數清單見 [OPERATIONS](docs/OPERATIONS.md) 第 4 節。

## 開發方式

- `main` 是正式部署分支；功能在獨立分支開發，經 Draft PR 與 Claude 複查後合併。
- 程式與文件由 Claude 撰寫並測試；專案擁有者把檔案上傳到 `claude/`，小G依 blob SHA 搬到功能分支並開 PR（見 [claude/README.md](claude/README.md)）。
- 不提交任何真實 Token、Secret、金鑰、LINE UID 或 Email。

## License

尚未指定。正式公開或供他人使用前，請由專案擁有者決定授權條款。
