/**
 * ====================================================================
 *   一、核心必填與平台串接參數（日常維護／部署只需修改這裡）
 * ====================================================================
 */
// R50（2026-12-17）：這份檔案放在公開的 GitHub repo（tools/gas/photo-watermark/VFS_Jpgwm_Config.gs；R59 前叫 gas/Config.gs，R60 前在 gas/），所以**不寫任何 ID 或密鑰**。
// 兩個值都設在 Apps Script 左側「專案設定（齒輪）→ 指令碼屬性」：
//   ROOT_FOLDER_ID               網站雲端硬碟主資料夾底下的「照片」子資料夾 ID（或整個資料夾網址）
//   GAS_WATERMARK_WEBHOOK_TOKEN  和 Cloudflare 的 Secret「GAS_WATERMARK_WEBHOOK_TOKEN」相同的密鑰（至少 32 個字元的亂數）
// 密鑰沒有設定時，網頁呼叫（Cloudflare 後台按鈕）一律拒絕；半夜排程與在編輯器手動執行不受影響。
const ENV_SETTINGS = {
  // 1. 【必填】留空，改設在「指令碼屬性」的 ROOT_FOLDER_ID
  ROOT_FOLDER_ID: '',

  // 2. 【必填】留空，改設在「指令碼屬性」的 GAS_WATERMARK_WEBHOOK_TOKEN（不要寫在這裡）
  GAS_WATERMARK_WEBHOOK_TOKEN: ''
};

/**
 * 自動解析 ROOT_FOLDER_ID（支援從完整網址擷取 ID，或從 GAS「指令碼屬性」讀取）
 */
function getResolvedRootFolderId_() {
  let raw = (ENV_SETTINGS.ROOT_FOLDER_ID || '').trim();
  if (!raw || raw.indexOf('請在此填入') !== -1) {
    raw = (PropertiesService.getScriptProperties().getProperty('ROOT_FOLDER_ID') || '').trim();
  }
  const folderUrlMatch = raw.match(/folders\/([a-zA-Z0-9_-]+)/);
  if (folderUrlMatch) raw = folderUrlMatch[1];

  if (!raw || raw.indexOf('請在此填入') !== -1) {
    throw new Error('尚未設定 ROOT_FOLDER_ID！請至左側「專案設定 -> 指令碼屬性」新增 ROOT_FOLDER_ID。');
  }
  return raw;
}

function getResolvedWebhookToken_() {
  const raw = (ENV_SETTINGS.GAS_WATERMARK_WEBHOOK_TOKEN || '').trim();
  if (raw) return raw;
  return (PropertiesService.getScriptProperties().getProperty('GAS_WATERMARK_WEBHOOK_TOKEN') || '').trim();
}

/**
 * ====================================================================
 *   二、月份自動歸檔、進階規格、併發與水印外觀參數
 * ====================================================================
 */
const CONFIG = {
  get ROOT_FOLDER_ID() { return getResolvedRootFolderId_(); },
  get GAS_WATERMARK_WEBHOOK_TOKEN() { return getResolvedWebhookToken_(); },

  // 【新增】月份資料夾自動整理設定
  MONTH_ARCHIVE: {
    ENABLED: true,         // true: 自動將根目錄下的日期資料夾依「YYYY-MM」歸檔至月資料夾
    MONTH_PREFIX: '',      // 建立新月資料夾時的預設前綴（例如未來想改 '專案_' -> 會建立 '專案_2026-09'）
    MONTH_SUFFIX: ''       // 建立新月資料夾時的預設後綴（例如未來想改 '_歸檔' -> 會建立 '2026-09_歸檔'）
                           // 💡 註：即使未來你直接在雲端硬碟手動把「2026-09」改名加上任意前後綴（如「VIP_2026-09_已結案」），
                           //        程式依然能自動認出它是 2026-09 的月資料夾並將同月照片歸入，不會重複建新資料夾！
  },

  // 存放處理後照片的專屬子資料夾名稱
  WM_SUBFOLDER_NAME: '已加水印_WM',

  // 輸出檔名後綴（例如 TestImage08.jpg -> TestImage08_wm.jpg）
  OUTPUT_SUFFIX: '_wm',

  // 輸出圖片格式：'JPG'（推薦）或 'PNG'
  OUTPUT_FORMAT: 'JPG',

  // 寫入原檔與輸出檔 Drive「檔案說明 (description)」的註記標籤
  PROCESSED_TAG: '[WM_DONE]',

  // UrlFetchApp.fetchAll 平行下載批次大小（建議 5 ~ 8，兼顧極速與 GAS 記憶體安全上限）
  FETCH_CONCURRENCY: 6,

  // 尺寸門檻設定：短邊 >= 1536px 時輸出 2048x1536 (橫) 或 1536x2048 (直)
  // 短邊 < 1536px 時不放大像素，直接依原尺寸中央裁切 4:3 或 3:4
  TARGET_SHORT_EDGE: 1536,
  TARGET_LONG_EDGE: 2048,

  // 單次執行最大安全秒數（GAS 上限 6 分鐘，設 260 秒安全收尾，未做完不推進游標，下次自動接續）
  MAX_EXECUTION_SECONDS: 260,

  // R50：網頁呼叫（Cloudflare 後台按鈕）每次最多執行的秒數。網站會一次一次呼叫到做完為止，
  // 每次短一點，手機與瀏覽器比較不會等到斷線。網站可傳 maxSeconds（20～WEB_MAX_SECONDS）。
  WEB_MAX_SECONDS: 60,
  WEB_MIN_SECONDS: 20,

  // 水印外觀設定（R60 起預設在右下角，依圖片短邊比例自動縮放）
  WATERMARK: {
    POSITION: 'BOTTOM_RIGHT',   // 位置：'BOTTOM_RIGHT' 右下角（R60 起）、'BOTTOM_CENTER' 正下方置中（R59 以前）
    HEIGHT_RATIO: 0.028,        // 字體高度佔圖片短邊比例
    MIN_FONT_PX: 14,            // 小圖最小字高 (px)
    BOTTOM_MARGIN_RATIO: 0.032, // 距離底部邊緣的比例 (3.2%)
    SIDE_MARGIN_RATIO: 0.032,   // 右下角時，距離右邊邊緣的比例 (3.2%)
    TEXT_RGB: [255, 255, 255],  // 主文字顏色：白色
    OUTLINE_RGB: [0, 0, 0],     // 描邊與陰影顏色：黑色
    OUTLINE_OPACITY: 0.72,      // 黑色描邊不透明度 (0 ~ 1)
    FALLBACK_TO_FILE_DATE: true // 若資料夾名稱不含日期數字，是否改抓檔案建立日期作為水印
  }
};