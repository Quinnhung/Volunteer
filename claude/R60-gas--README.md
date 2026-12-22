# gas/：已搬到 tools/gas/（過渡用副本，請勿修改）

R60 起 Apps Script 的程式在 [tools/gas/](../tools/gas/)。這個資料夾暫時保留一份**完全相同**的副本，給還在用舊版同步程式（R59 的 RepoSync，只讀 `gas/`）的 Apps Script 專案與舊版本機工具：

1. 兩個 Apps Script 專案各執行一次 `checkRepoUpdate` → `applyRepoUpdate`，就會換上讀 `tools/gas/` 的新版同步程式。
2. 本機工具按「一鍵更新」到 v1.0.2，就改讀 `tools/gas/`。

兩者都完成後，下一輪會刪除整個 `gas/`。**要改程式請改 `tools/gas/`**；`tests/r60` 會檢查這裡和 `tools/gas/` 完全相同。
