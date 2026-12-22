# 網站健康檢查（Apps Script 專案，SYNC_PROJECT＝`VFS_Health`）

| 檔案 | 用途 | Apps Script 專案裡的名稱 |
|---|---|---|
| `HealthCheck.gs` | 每小時檢查網站，連續 2 次不正常寄 Email、恢復時再寄（網址與收件人放指令碼屬性） | `HealthCheck` |
| `appsscript.json` | 專案設定與權限（讀網址、寄信、觸發條件） | `appsscript.json` |
| `../RepoSync.gs` | 從 repo 更新（共用） | `RepoSync` |

設定步驟：[../README.md](../README.md)「二、網站健康檢查」。
