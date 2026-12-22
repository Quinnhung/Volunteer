# 照片加浮水印（Apps Script 專案，SYNC_PROJECT＝`VFS_Jpgwm`）

| 檔案 | 用途 | Apps Script 專案裡的名稱 |
|---|---|---|
| `VFS_Jpgwm_Config.gs` | 設定：輸出尺寸、浮水印樣式與位置（R60 起右下角）、月份資料夾名稱。不含資料夾 ID 與密鑰（放指令碼屬性） | `VFS_Jpgwm_Config` |
| `VFS_Jpgwm_Code.gs` | 主程式：網站呼叫（網頁應用程式）、每晚排程、裁切、日期水印、月份整理 | `VFS_Jpgwm_Code` |
| `appsscript.json` | 專案設定與權限（Drive 進階服務、網頁應用程式） | `appsscript.json` |
| `../RepoSync.gs` | 從 repo 更新（共用） | `VFS_Jpgwm_RepoSync` |

設定與更新步驟：[../README.md](../README.md)。本機工具（`tools/local-watermark-tool.html`）的裁切與水印函式是從這裡的 `VFS_Jpgwm_Code.gs` 逐字複製的，改了這裡要重新產生工具（見 `tools/local-watermark-tool-src/README.md`）。
