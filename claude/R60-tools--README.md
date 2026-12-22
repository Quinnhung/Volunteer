# tools/：不經網站、在 Google 或個人電腦上執行的東西

網站本體（`src/`、`worker/`、`public/` 等）在 repo 根目錄，Cloudflare 會自動建置部署。**這個資料夾裡的東西都不會被 Cloudflare 發布**，而是在別的地方執行：

| 位置 | 是什麼 | 在哪裡執行 | 說明 |
|---|---|---|---|
| `gas/photo-watermark/` | 照片加浮水印（裁切、右下角日期、月份整理） | Google Apps Script（網頁應用程式＋每晚排程） | [gas/README.md](gas/README.md) |
| `gas/health-check/` | 網站健康檢查（連不上時寄 Email） | Google Apps Script（每小時排程） | [gas/README.md](gas/README.md) 二 |
| `gas/RepoSync.gs`、`gas/sync-manifest.json` | 讓上面兩個 Apps Script 專案從這裡更新自己 | Google Apps Script | [gas/README.md](gas/README.md) 三 |
| `local-watermark-tool.html` | 本機照片裁切與日期浮水印工具 | 個人電腦的 Chrome／Edge | 本頁下方 |
| `local-watermark-tool-src/` | 本機工具的原始檔（維護用，**使用者不需要下載**） | 維護的人執行一次產生上面的 html | [local-watermark-tool-src/README.md](local-watermark-tool-src/README.md) |

（R60 起才是這個結構：Apps Script 原本在根目錄的 `gas/`，過渡期間那裡還有一份相同的副本，之後會刪除。）

---

## 本機照片裁切與日期浮水印工具（`local-watermark-tool.html`，R58，D-099）

一個單一網頁檔，在 Windows 電腦上用 **Chrome 或 Edge** 雙擊開啟就能用。照片只在這台電腦處理，**不會上傳**。做的事和線上「照片加浮水印」相同：

- 依日期資料夾名稱，把照片中央裁成 4:3（橫）或 3:4（直），短邊夠大時輸出 2048×1536／1536×2048，不夠大時不放大。
- 在**右下角**畫上日期（和線上同一套向量字型，樣子一樣），存到每個日期資料夾裡的「已加水印_WM」，檔名加「_wm」。
- 把根目錄的日期資料夾歸入月份資料夾（同名不合併、不刪除）。
- HEIC／HEIF 批次轉 JPG，依拍攝日期放進日期子資料夾。

只需要下載 `local-watermark-tool.html` 這一個檔案（離線轉 HEIC 時再加 `heic2any.min.js`）。工具會讀 `gas/photo-watermark/VFS_Jpgwm_Config.gs` 的規格，並在有新版時提示一鍵更新。

### 使用步驟

1. 下載：GitHub → `tools/local-watermark-tool.html` → 右上「Download raw file」（下載圖示）。存在固定的地方，例如「文件\照片工具\」。
2. 雙擊打開（用 Chrome 或 Edge）→ 按「選擇照片根資料夾」→ 選放照片的資料夾 → 瀏覽器問「要讓這個網站編輯檔案嗎？」→「編輯檔案」。
3. 有 iPhone 的 HEIC 照片：先到「② HEIC 批次轉 JPG」→「開始轉檔」→ 轉完按「前往裁切與日期加水印」。
4. 「① 裁切與日期加水印」→ 選範圍 →「開始處理」。可以暫停、中止；已經有 `_wm` 的照片下次會自動跳過。
5. 有新版時畫面上方會出現橘色提示，按「一鍵更新本機檔案」→ 選原本那個 html 檔覆蓋（或存到下載資料夾再自己取代）。

完整說明與常見問題：`docs/OPERATIONS.md` 第 35 節。

### 完全沒有網路時也要轉 HEIC

轉 HEIC 用開源套件 heic2any（MIT 授權）。工具會先找**和 html 放在同一個資料夾**的 `heic2any.min.js`，找不到才從網路（jsDelivr）載入。要離線使用：

1. 有網路時打開 https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js → 按 Ctrl＋S，檔名 `heic2any.min.js`，存到和 `local-watermark-tool.html` **同一個資料夾**。
2. 之後沒有網路也能轉檔（畫面會寫「heic2any（本機檔案 heic2any.min.js）」）。

沒有網路時，規格用「上一次同步的規格」（存在這台電腦的瀏覽器），第一次就沒網路則用內建預設值；裁切與加水印照常可用。

完整說明與常見問題：`docs/OPERATIONS.md` 第 35 節。
