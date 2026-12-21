# tools/：本機照片裁切與日期浮水印工具（R58，D-099）

`local-watermark-tool.html` 是一個單一網頁檔，在 Windows 電腦上用 **Chrome 或 Edge** 雙擊開啟就能用。照片只在這台電腦處理，**不會上傳**。做的事和線上「照片加浮水印」（`gas/`）相同：

- 依日期資料夾名稱，把照片中央裁成 4:3（橫）或 3:4（直），短邊夠大時輸出 2048×1536／1536×2048，不夠大時不放大。
- 在正下方畫上日期（和線上同一套向量字型，樣子一樣），存到每個日期資料夾裡的「已加水印_WM」，檔名加「_wm」。
- 把根目錄的日期資料夾歸入月份資料夾（同名不合併、不刪除）。
- HEIC／HEIF 批次轉 JPG，依拍攝日期放進日期子資料夾。

網站不會執行這個檔案，Cloudflare 也不會發布它；它只放在 repo 讓大家下載、比對版本與一鍵更新。

## 給使用的人

1. 下載：GitHub → `tools/local-watermark-tool.html` → 右上「Download raw file」（下載圖示）。存在固定的地方，例如「文件\照片工具\」。
2. 雙擊打開（用 Chrome 或 Edge）→ 按「選擇照片根資料夾」→ 選放照片的資料夾 → 瀏覽器問「要讓這個網站編輯檔案嗎？」→「編輯檔案」。
3. 有 iPhone 的 HEIC 照片：先到「② HEIC 批次轉 JPG」→「開始轉檔」→ 轉完按「前往裁切與日期加水印」。
4. 「① 裁切與日期加水印」→ 選範圍 →「開始處理」。可以暫停、中止；已經有 `_wm` 的照片下次會自動跳過。
5. 有新版時畫面上方會出現橘色提示，按「一鍵更新本機檔案」→ 選原本那個 html 檔覆蓋（或存到下載資料夾再自己取代）。

完整說明與常見問題：`docs/OPERATIONS.md` 第 35 節。

## 完全沒有網路時也要轉 HEIC

轉 HEIC 用開源套件 heic2any（MIT 授權）。工具會先找**和 html 放在同一個資料夾**的 `heic2any.min.js`，找不到才從網路（jsDelivr）載入。要離線使用：

1. 有網路時打開 https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js → 按 Ctrl＋S，檔名 `heic2any.min.js`，存到和 `local-watermark-tool.html` **同一個資料夾**。
2. 之後沒有網路也能轉檔（畫面會寫「heic2any（本機檔案 heic2any.min.js）」）。

沒有網路時，規格用「上一次同步的規格」（存在這台電腦的瀏覽器），第一次就沒網路則用內建預設值；裁切與加水印照常可用。

## 給維護的人

- **不要直接改 `local-watermark-tool.html`。** 畫面與本機功能改 `tools/src/local-watermark-tool.template.html`；裁切、日期水印、資料夾判斷的函式是從 `gas/VFS_Jpgwm_Code.gs` **逐字複製**的（清單在 `tools/src/gasCopy.mjs`）。改完執行：

  ```
  node tools/src/build-local-watermark-tool.mjs
  ```

  `tests/r58` 會檢查 html 裡的這些函式和 `gas/VFS_Jpgwm_Code.gs` 完全相同、html 是最新產生的，並在 Node 裡讓兩邊處理同一批像素，確認每個 byte 都一樣。
- **發布新版**：把 template 裡的 `TOOL_VERSION` 加大（例如 1.0.0 → 1.0.1）再產生；合併到 main 後，大家打開工具就會看到更新提示。
- 線上規格讀的是 main 的 `gas/VFS_Jpgwm_Config.gs`（公開，不含資料夾 ID 與密鑰）。只讀裡面 `CONFIG` 的值，不執行任何程式；不合理的值（含路徑字元的名稱、超出範圍的數字）會改用預設值。也接受同欄位的 JSON。
