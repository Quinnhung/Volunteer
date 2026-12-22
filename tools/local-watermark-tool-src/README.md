# tools/local-watermark-tool-src/：本機工具的原始檔（維護用）

**使用工具的人不需要這個資料夾。** 這裡是產生 `tools/local-watermark-tool.html` 用的原始檔（R58 建立，R60 前叫 `tools/src/`）：

| 檔案 | 用途 |
|---|---|
| `local-watermark-tool.template.html` | 工具的畫面與本機功能（改這裡，不要直接改產生出來的 html） |
| `gasCopy.mjs` | 要從 `tools/gas/photo-watermark/VFS_Jpgwm_Code.gs` 逐字複製哪些函式（裁切、日期水印、資料夾判斷） |
| `build-local-watermark-tool.mjs` | 把上面兩者合成 `tools/local-watermark-tool.html` |

## 修改步驟

- **不要直接改 `local-watermark-tool.html`。** 畫面與本機功能改 `tools/local-watermark-tool-src/local-watermark-tool.template.html`；裁切、日期水印、資料夾判斷的函式是從 `tools/gas/photo-watermark/VFS_Jpgwm_Code.gs` **逐字複製**的（清單在 `tools/local-watermark-tool-src/gasCopy.mjs`）。改完執行：

  ```
  node tools/local-watermark-tool-src/build-local-watermark-tool.mjs
  ```

  `tests/r58` 會檢查 html 裡的這些函式和 `tools/gas/photo-watermark/VFS_Jpgwm_Code.gs` 完全相同、html 是最新產生的，並在 Node 裡讓兩邊處理同一批像素，確認每個 byte 都一樣。
- **發布新版**：把 template 裡的 `TOOL_VERSION` 加大（例如 1.0.0 → 1.0.1）再產生；合併到 main 後，大家打開工具就會看到更新提示。
- 線上規格讀的是 main 的 `tools/gas/photo-watermark/VFS_Jpgwm_Config.gs`（公開，不含資料夾 ID 與密鑰）。只讀裡面 `CONFIG` 的值，不執行任何程式；不合理的值（含路徑字元的名稱、超出範圍的數字）會改用預設值。也接受同欄位的 JSON。
