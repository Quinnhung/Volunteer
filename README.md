# Volunteer Flow Sync

純網頁志工管理平台：所有使用者以 LINE Login 登入，集中管理志工申請、任務排班、登記、出席、公告、活動照片與報表。

> **目前狀態**（2026-12-19）：V1 功能完成，約 5 位志工封測中，之後依操作手冊的檢核表決定正式上線。封測期間加入了網站設定（一個單位一套部署）、效能快取、系統紀錄與每週備份、只回覆的 LINE 機器人、照片上傳改善、任務管理「待處理」區塊、超級管理員超額代排、新成員門禁與一次性邀請連結；R33 做上線前整理；R34 依封測回饋調整任務清單與分頁名稱，並減少重複讀取資料庫；R35 照片清單改為日期摘要、點開日期才讀；R36 讀取優化與安全（登入與邀請連結加簽章）；R37 備份、系統紀錄試算表與資料報表同步改為分批；R38 LINE 機器人的「可登記班次」改名「任務清單」，卡片跟著網站設定的功能表名稱；R39 補登服務紀錄（從試算表整批貼上，平常關閉）與同一任務不跨年；R40 年度封存（每年 1 月把前一年的紀錄存到雲端硬碟後移出網站）、歷年服務紀錄，名冊與 LINE 只算當年度；R41 任務類型加上增能課程（訓練時數）與活動（出席次數），和執勤的服務時數分開統計，系統設定與資料報表改為折疊；R42 依外部審查加上同時修改的保護、請求大小上限與 GitHub 自動檢查；R43 在補登今年紀錄前減少讀取（志工名冊只查今年的出席、標出席後不重讀任務清單）；R44 加上「從備份補回資料」（用 JSON 備份檔補回資料庫沒有的資料，只新增不修改）。R45 把網站與 LINE 卡片的用詞改成正向、邀請的語氣（有名額、尚有 N 位、未出席、僅限邀請等，只改畫面文字）。R46 的 LINE 群組指令改用「任務」（/本週任務從今天起、新增 /未來5天任務，舊指令都可用），並讓網站長期留在免費額度內（公告清單放 KV、群組閒聊不連資料庫、雲端硬碟空間提醒）。R47 在資料報表新增「匯出志工月執勤紀錄表」「匯出志工年執勤紀錄表」，取代每月手寫的 Excel（原本的同步改名「匯出資料報表」）。R48 讓志工上傳照片後在自己的手機看到縮圖（只存在手機 7 天，不經過伺服器），「我上傳的檔案」改成格子。R49 把「我上傳的檔案」改成上傳後 7 天的核對區（只列 7 天內上傳的、7 天內可自己刪除），小縮圖暫存在網站 7 天，用自己的另一台手機或電腦也看得到。R50 在資料報表新增「照片加浮水印」：呼叫超級管理員帳號的 Apps Script（程式在 `gas/`），把照片裁成 4:3 並加上日期，另存到每個日期資料夾的「已加水印_WM」。R51 讓高畫素照片也有縮圖、別台沒有縮圖時改向雲端硬碟補抓（影片顯示封面），並在 LINE 內建瀏覽器提醒改用一般瀏覽器上傳。R52 做志工端長者友善版面（大字、簡化的志工畫面），公告只能置頂一則；R53 起新版面成為唯一版面，並標示可自行取消的期限、加上日期查詢按鈕。R55 依任務查詢改下拉清單、時間與用詞全站統一（網站與 LINE），網站更新後會提示重新整理，自動備份失敗時隔天再試。R57 在管理員改了已有人登記的班次時間或地點時先確認並提醒通知，志工在網站或 LINE 我的班表會看到一次「本班次日期／時間已更新」；另附網站健康檢查的 Apps Script（`gas/HealthCheck.gs`，出問題時由 Google 寄信）。R58 新增本機照片裁切與日期浮水印工具（`tools/local-watermark-tool.html`，用 Chrome／Edge 開啟，照片不上傳，日期水印和線上相同，另可 HEIC 轉 JPG），說明見 [tools/README](tools/README.md)。R59 起 Apps Script 程式只改 repo 的 `gas/`，Apps Script 專案用 `RepoSync.gs` 檢查差異、確認後自己更新（不需要把 Google 權限交給 GitHub），說明見 [tools/gas/README](tools/gas/README.md)「三」。R60 整理資料夾：不經網站的東西都放 `tools/`（Apps Script 搬到 `tools/gas/`，每個專案一個資料夾），照片日期浮水印改在右下角。各輪內容見 [DECISIONS](docs/DECISIONS.md)，待實測項目見 [TEST_RECORD](docs/TEST_RECORD.md)，之後的排程與已知限制見 [ROADMAP](docs/ROADMAP.md)。

## 功能

- **志工**：LINE 登入、志工申請；任務清單（有名額／依日期／依任務、日期篩選）、先登記優先與候補、彈性時段自選開始時間；我的班表與出席時數；上傳照片與影片；公告。
- **管理員**：任務與班次（固定班次、彈性時段、批次建立、複製、封存）、名單遞補與代排、出席；志工名冊與申請審核、志工邀請連結；公告管理；LINE 宣傳文；同步到 Google 試算表。
- **超級管理員**：管理員指定與職稱、新成員加入方式（自由申請／僅限邀請）與管理員邀請連結、雲端硬碟連線、問題回報；網站設定（品牌、5 組配色、首頁文字與聯絡方式、功能表名稱、個資告知與歷史版本）；系統紀錄試算表、資料庫備份（每週自動與手動，分批進行）；補登服務紀錄開關；LINE 機器人狀態與群組綁定。

## 技術

| 層次 | 技術 |
|---|---|
| 前端 | React + Vite + TypeScript |
| 網站與 API | 單一 Cloudflare Worker（Static Assets + `/api/*`） |
| 登入 | LINE Login v2.1 / OpenID Connect |
| 資料庫 | Firebase Cloud Firestore（Worker 以 REST 存取）；Cloudflare Workers KV 只作快取 |
| 照片與報表 | Google Drive API、Google Sheets API（超級管理員的 OAuth 授權） |
| 原始碼與部署 | GitHub → Cloudflare Workers Builds（`main`） |

## 資料夾

| 位置 | 是什麼 |
|---|---|
| `src/` | 網站畫面（志工、管理員看到的頁面） |
| `worker/` | 網站後端（登入、班次、照片、LINE 機器人、備份） |
| `public/` | 網站的安全標頭設定 |
| `index.html`、`package.json`、`vite.config.ts`、`wrangler.jsonc` 等 | 網站建置與部署設定 |
| `tests/` | 自動檢查（網站、Apps Script 與本機工具的測試都在這裡，GitHub 每次 PR 自動執行） |
| `docs/` | 文件（見下方「文件導覽」） |
| `tools/` | **不經網站**、在 Google 或個人電腦上執行的東西，見 [tools/README](tools/README.md) |
| `tools/gas/` | Google Apps Script：`photo-watermark/`（照片加浮水印）、`health-check/`（網站健康檢查）、`RepoSync.gs`（從 repo 更新） |
| `tools/local-watermark-tool.html` | 本機照片裁切與日期浮水印工具（下載這一個檔案即可） |
| `tools/local-watermark-tool-src/` | 本機工具的原始檔（維護用） |
| `claude/` | 每輪交接的暫存區（平時只有 README） |
| `gas/` | R60 過渡用副本（已搬到 `tools/gas/`，之後刪除） |

上面 `src/` 到 `wrangler.jsonc` 這些網站本體在根目錄，Cloudflare 合併後自動部署；`tools/` 裡的東西 Cloudflare 不會發布。

## 文件導覽

| 文件 | 內容 |
|---|---|
| [docs/PRD.md](docs/PRD.md) | 產品需求與現行規則：角色、功能、排班、出席、照片、公告 |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | 操作手冊：部署、Cloudflare 變數、外部後台設定、Worker 記錄與耗時量測、封測流程與檢核表、上線前清空、上線檢查、網站設定、新單位建置、Workers KV、系統紀錄與備份（含還原原則）、LINE 機器人設定、新成員門禁與邀請連結、更換金鑰 |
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
- GitHub 自動檢查（`.github/workflows/ci.yml`）在 PR、main 與每週一執行建置、部署預演、全部模擬測試與套件弱點掃描；合併前看 PR 上的 ✓／✗（[OPERATIONS](docs/OPERATIONS.md) 第 24 節）。
- `firestore.rules` 是 Firebase 主控台裡 Firestore 規則的紀錄（全部拒絕；在主控台手動設定，不會自動部署）。
- 程式與文件由 Claude 撰寫並測試；專案擁有者把檔案上傳到 `claude/`，小G依 blob SHA 搬到功能分支並開 PR（見 [claude/README.md](claude/README.md)）。
- 不提交任何真實 Token、Secret、金鑰、LINE UID 或 Email。

## License

尚未指定。正式公開或供他人使用前，請由專案擁有者決定授權條款。
