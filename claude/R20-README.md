# Volunteer Flow Sync

純網頁志工管理平台：以 LINE Login 作為所有使用者的登入方式，集中管理志工申請、任務排班、報名、出勤、公告及活動照片。

> **目前狀態：Phase 0 已完成；LINE Login、正式網站 Session、Google Drive 原始照片／短影片上傳及中斷續傳均已完成實測；第一位 super_admin 已完成初始化。**  
> [x] 志工申請及管理員審核（2026-12-03 實測通過）

## V1 已確認決策

- **純網頁**：志工及管理員都使用同一個響應式網站；V1 不開發 LINE Bot、Flex Message 或 LIFF。
- **統一登入**：志工與管理員全部使用 LINE Login。
- **志工申請**：志工自行使用 LINE 登入並提交加入申請，預設為待審核；管理員核准後才能使用志工功能。
- **管理員權限**：由既有管理員授權，不允許使用者自行取得管理員角色。
- **出勤**：由管理員在網站後台人工登記。
- **排班**：採先搶先贏；必須以 Firestore transaction 防止名額超收及重複報名。
- **資料庫**：Firebase Cloud Firestore 為唯一正式資料來源。
- **照片**：使用專案管理者的個人 Google One / My Drive 空間，透過 Google OAuth 由後端授權上傳原始照片。
- **部署**：GitHub 管理原始碼，Cloudflare Workers 同時提供 API 與靜態網站資產。
- **報表**：Google Apps Script / Google Sheets 可作為後續報表同步管道，不作為主要資料庫。

## 文件索引

- [產品需求規格 PRD](docs/PRD.md)
- [系統架構 ARCHITECTURE](docs/ARCHITECTURE.md)
- [Firestore 資料模型 DATA_MODEL](docs/DATA_MODEL.md)
- [安全與權限 SECURITY](docs/SECURITY.md)
- [開發路線圖 ROADMAP](docs/ROADMAP.md)
- [決策紀錄 DECISIONS](docs/DECISIONS.md)
- [Phase 0 開發與驗證手冊](docs/PHASE0_RUNBOOK.md)
- [開發歷程紀錄](docs/DEVELOPMENT_LOG.md)
- [新對話交接 Prompt](docs/HANDOFF_PROMPT.md)

## 專案技術

| 層次 | 技術 |
|---|---|
| 前端 | React + Vite + TypeScript |
| Web / API Runtime | Cloudflare Workers |
| Static Assets | Cloudflare Workers Static Assets |
| Login | LINE Login v2.1 / OpenID Connect |
| Database | Firebase Cloud Firestore（待串接） |
| Photo Storage | Google Drive API v3 / 個人 My Drive（待串接） |
| Reporting | Google Apps Script + Google Sheets（後續階段） |
| Source Control | GitHub |

## 本機啟動

需求：Node.js 22.12.0 以上。

```bash
npm install
cp .env.example .dev.vars
npm run dev
```

Windows PowerShell：

```powershell
Copy-Item .env.example .dev.vars
npm install
npm run dev
```

LINE Login 相關環境變數請參閱 [.env.example](.env.example) 及 [Phase 0 手冊](docs/PHASE0_RUNBOOK.md)。未設定 Channel 時，登入按鈕會保持停用。

## 常用指令

```bash
npm run dev
npm run typecheck
npm run build
npm run preview
npm run deploy
```

部署前需先執行 wrangler login，並在 Cloudflare Worker 設定真正的 LINE Login 環境變數與 Secrets。

## 目前開發狀態

- [x] V1 產品及安全規格
- [x] Phase 0 React + Vite + Worker 專案骨架
- [x] Worker 健康檢查 API
- [x] LINE Login OAuth / PKCE / ID Token 驗證 POC
- [x] 實際 LINE Channel 設定與端到端身分驗證測試
- [x] 正式 Session 與角色驗證（2026-12-03 實測通過）
- [x] Firestore 連線與交易 POC（正式資料結構待 Phase 1）
- [x] 志工申請及管理員審核（2026-12-03 實測通過）
- [x] 管理員設定與安全標頭（2026-12-04 實測）
- [x] 任務、班次與排班（2026-12-04 實測通過）
- [x] 排班介面改版與時間規則（2026-12-04 實測通過）
- [x] 任務列表快速操作與管理員職稱（R12，2026-12-04 實測未遇到問題）
- [x] 出勤、志工名冊、公告、Google 試算表報表（R13，2026-12-04 實測未遇到問題）
- [x] Google Drive 原始照片／短影片上傳及中斷續傳（2026-12-03 實測通過）
- [x] 志工與管理員上傳照片、志工編號（R14，2026-12-04 實測未遇到問題）
- [x] 首頁與登入後版面改版、上傳清單搜尋與篩選（R15，2026-12-04 測試通過）
- [x] 選單分組、志工名冊與申請審核合併、系統設定分頁（R16，2026-12-04 測試通過）
- [x] 公告改版（對外公開、HTML 編輯器、登入後公告區）與問題回報（R17，2026-12-04 測試通過）
- [x] 註銷志工資格、批次建立與複製班次、LINE 宣傳文、區塊顏色、刪除問題回報（R18，2026-12-05 測試通過）
- [x] 可登記班次清單檢視、任務已結束與關閉封存、任務篩選（R19，2026-12-05 測試通過）
- [ ] 彈性時段任務、時數上限 8 小時、我的班表清單（R20 待實測）

## 開發原則

1. Firestore 是正式資料的唯一來源。
2. LINE Login 只負責驗證 LINE 身分；志工資格及管理員角色由後端資料決定。
3. 未核准申請者只能查看申請狀態及必要的個人資料。
4. 所有敏感操作在 Worker 後端重新驗證身分及權限。
5. 不提交任何真實 OAuth Token、Channel Secret 或 Service Account 金鑰。
6. 一個 Worker 同時服務前端資產及 /api/*，降低跨網域 Cookie 與 CORS 複雜度。

## License

尚未指定。正式公開或供他人使用前，請由專案擁有者決定授權條款。
