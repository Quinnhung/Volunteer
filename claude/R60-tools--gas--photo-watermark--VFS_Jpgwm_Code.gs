// R50（2026-12-17）：網站 repo 的 tools/gas/photo-watermark/VFS_Jpgwm_Code.gs（R59 起改名、R60 起搬到 tools/gas/），對應 Apps Script 專案裡的「VFS_Jpgwm_Code.gs」（設定在 VFS_Jpgwm_Config.gs）。
// R59：請改 repo 的檔案，再用 VFS_Jpgwm_RepoSync 的 checkRepoUpdate／applyRepoUpdate 帶進 Apps Script，不要直接在編輯器修改。
// 和 2026-12-17 前的版本相比（Claude 審查後的修正，專案文件 claude/REVIEW_2026-12-17-photos-gas.md）：
//   1. 網頁呼叫只收 POST，密鑰只放在 POST 內容（不再接受網址參數）；密鑰沒設定時一律拒絕；錯誤不回傳程式細節（stack）。
//   2. 「listFolders」只讀清單，不再順便搬資料夾（搬資料夾只在處理時、拿到鎖之後做）。
//   3. 月份歸檔遇到同名日期資料夾時「不合併、不丟垃圾桶」，留在原處並回報（網站以資料夾 ID 寫入，丟掉會讓之後上傳的照片進垃圾桶）。
//   4. 原檔被刪除（志工在網站刪除誤傳、移到垃圾桶）或搬走後，對應的 _wm 檔一起移到垃圾桶（比對 _wm 說明欄的「來源ID」）。
//   5. 回應加上 status（ok／busy／error）、done（是否做完）、remaining（已知還沒處理的張數）；網頁呼叫可指定每次最多執行秒數。
// Drive.Changes 游標儲存於 ScriptProperties 的內部鍵名（升級 V7 結構，首次執行會自動完成月份歸檔並重建新游標）
const CURSOR_STATE_PROP_KEY_ = 'WM_DRIVE_CHANGES_STATE_V7';

/**
 * ====================================================================
 *   三、入口函式（排程 / 指定資料夾測試 / Cloudflare Web App / 重置）
 * ====================================================================
 */

/**
 * 【1. 日常唯一主力函式（排程 & 自動月份歸檔 & 全自動增量對帳）】
 * - 自動將根目錄下的日期資料夾歸入「YYYY-MM」月資料夾，並透過 Drive.Changes 游標秒抓新增照片或被刪除的 _wm！
 */
function runWatermarkJob() {
  const result = executeWatermarkPipeline_({});
  Logger.log(JSON.stringify(result, null, 2));
  return result;
}

/**
 * 【2. 強制全盤重新整理與對帳（選用工具）】
 * 忽略變更游標，強制重新執行月份歸檔並把所有月資料夾內的日期資料夾從頭到尾核對一遍
 */
function runForceFullScanJob() {
  const result = executeWatermarkPipeline_({ forceFullScan: true });
  Logger.log(JSON.stringify(result, null, 2));
  return result;
}

/**
 * 【3. 全部清除重置工具（開發測試用）】
 * 支援兩層結構（根目錄 + 所有月資料夾）：移除所有「已加水印_WM」子資料夾、清空原檔 [WM_DONE] 說明，並重置變更游標
 * （註：已歸檔好的月資料夾結構會保留，不會把日期資料夾退回根目錄）
 */
function resetAllWatermarks() {
  const rootId = CONFIG.ROOT_FOLDER_ID;
  clearCursorState_();

  const allDateFolders = listAllDateFoldersAcrossHierarchy_(rootId);
  let trashedFolders = 0;
  let clearedFiles = 0;

  for (let i = 0; i < allDateFolders.length; i++) {
    const df = allDateFolders[i];
    if (df.name === CONFIG.WM_SUBFOLDER_NAME) continue;

    const wmFolders = listSubfoldersFast_(df.id, CONFIG.WM_SUBFOLDER_NAME);
    for (let j = 0; j < wmFolders.length; j++) {
      Drive.Files.update({ trashed: true }, wmFolders[j].id, null, { supportsAllDrives: true });
      trashedFolders++;
    }

    const allImages = listImagesInFolderFast_(df.id);
    for (let k = 0; k < allImages.length; k++) {
      const img = allImages[k];
      if (img.description && img.description.indexOf(CONFIG.PROCESSED_TAG) !== -1) {
        const cleanedDesc = img.description.replace(/\[WM_DONE\][^\n]*/g, '').trim();
        Drive.Files.update({ description: cleanedDesc }, img.id, null, { supportsAllDrives: true });
        clearedFiles++;
      }
    }
  }
  Logger.log(`重置完成：已移除 ${trashedFolders} 個水印子資料夾、清除 ${clearedFiles} 個原檔標記，並已重置 Drive.Changes 游標。`);
}

/**
 * 【4. 第二階段：Cloudflare 後台 Web App 入口（支援 GET 與 POST）】
 *
 * 支援參數（可放在 POST JSON Body 或 URL Query）：
 * - GAS_WATERMARK_WEBHOOK_TOKEN : 必填（若有設定金鑰）
 * - action        : 選填。傳 "listFolders" 可回傳所有日期資料夾清單（含所屬月資料夾資訊，供前端做下拉選單）
 * - targetFolder  : 選填。指定資料夾名稱（可傳日期資料夾如 "2026-09-15"，或傳整個月份如 "2026-09" 一次處理該月！）
 * - targetFolderId: 選填。指定單一日期資料夾（或月資料夾）的「Drive ID」
 * - forceFullScan : 選填。傳 true 時忽略游標強制全盤歸檔與掃描
 */
function doGet(e) {
  // R50：不接受 GET（網址會出現在記錄裡）；什麼都不做
  return jsonResponse_({ status: 'error', code: 'POST_ONLY', message: '請用 POST 呼叫' });
}

function doPost(e) {
  return handleWebAppRequest_(e);
}

/** R50：固定時間比對密鑰（不因第幾個字不同而提早結束） */
function sameSecret_(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  return diff === 0 && a.length > 0;
}

/** R50：網頁呼叫每次最多執行的秒數 */
function webSeconds_(value) {
  const n = Number(value);
  const max = CONFIG.WEB_MAX_SECONDS || 60, min = CONFIG.WEB_MIN_SECONDS || 20;
  if (!isFinite(n) || n <= 0) return max;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function handleWebAppRequest_(e) {
  try {
    const req = parseWebAppParams_(e);
    const expectedToken = CONFIG.GAS_WATERMARK_WEBHOOK_TOKEN;
    if (!expectedToken) {
      return jsonResponse_({ status: 'error', code: 'TOKEN_NOT_SET', message: '尚未在指令碼屬性設定 GAS_WATERMARK_WEBHOOK_TOKEN' });
    }
    if (!sameSecret_(req.token, expectedToken)) {
      return jsonResponse_({ status: 'error', code: 'TOKEN_INVALID', message: '驗證失敗' });
    }

    // 後台的「日期資料夾」選單：只讀，不搬動任何資料夾（R50）
    if (req.action === 'listFolders') {
      const folders = listAllDateFoldersAcrossHierarchy_(CONFIG.ROOT_FOLDER_ID).map(f => ({
        id: f.id,
        name: f.name,
        monthKey: f.monthKey || '',
        monthFolderName: f.monthFolderName || '',
        displayPath: f.monthFolderName ? `${f.monthFolderName} / ${f.name}` : f.name,
        modifiedTime: f.modifiedTime
      }));
      return jsonResponse_({ status: 'ok', folders: folders });
    }

    if (req.action !== 'run' && req.action !== 'scan' && req.action !== '') {
      return jsonResponse_({ status: 'error', code: 'ACTION_INVALID', message: '不認得的動作' });
    }
    if (req.action === 'run' && !req.targetFolderId && !req.targetFolder) {
      return jsonResponse_({ status: 'error', code: 'FOLDER_REQUIRED', message: '沒有指定資料夾' });
    }

    const result = executeWatermarkPipeline_({
      targetFolder: req.action === 'scan' ? '' : req.targetFolder,
      targetFolderId: req.action === 'scan' ? '' : req.targetFolderId,
      maxSeconds: webSeconds_(req.maxSeconds)
    });
    if (result.skippedLock) {
      return jsonResponse_({ status: 'busy', code: 'BUSY', message: result.message });
    }
    return jsonResponse_({ status: 'ok', data: result });
  } catch (err) {
    // R50：只回錯誤訊息，不回程式細節
    Logger.log('Web App 錯誤：' + (err && err.stack ? err.stack : err));
    return jsonResponse_({ status: 'error', code: 'FAILED', message: String(err && err.message ? err.message : err).slice(0, 300) });
  }
}

/** R50：只讀 POST 的 JSON 內容（不讀網址參數，密鑰不會出現在網址） */
function parseWebAppParams_(e) {
  let body = {};
  if (e && e.postData && e.postData.contents) {
    try {
      body = JSON.parse(e.postData.contents) || {};
    } catch (_) {}
  }
  const pick = (k1, k2) => {
    if (body[k1] !== undefined && body[k1] !== '') return body[k1];
    if (k2 && body[k2] !== undefined && body[k2] !== '') return body[k2];
    return '';
  };
  return {
    token: String(pick('GAS_WATERMARK_WEBHOOK_TOKEN', 'token') || ''),
    action: String(pick('action') || ''),
    targetFolder: String(pick('targetFolder', 'folderName') || '').trim(),
    targetFolderId: String(pick('targetFolderId', 'folderId') || '').trim(),
    maxSeconds: pick('maxSeconds')
  };
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * ====================================================================
 *   四、智慧型調度引擎（自動月份歸檔 ＋ 指定資料夾 ／ 變更游標 ／ 全盤對帳）
 * ====================================================================
 */
function executeWatermarkPipeline_(options) {
  const startTime = Date.now();
  const opts = options || {};
  const rootId = CONFIG.ROOT_FOLDER_ID;
  const archiveEnabled = !!(CONFIG.MONTH_ARCHIVE && CONFIG.MONTH_ARCHIVE.ENABLED);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { skippedLock: true, message: '目前已有另一個水印任務正在執行中，請稍後再試。' };
  }

  const limitSeconds = opts.maxSeconds ? Math.min(Number(opts.maxSeconds), CONFIG.MAX_EXECUTION_SECONDS) : CONFIG.MAX_EXECUTION_SECONDS;
  const stats = {
    limitSeconds: limitSeconds,
    scanStrategy: '',
    elapsedSeconds: 0,
    movedToMonthFolders: [],
    scannedFolders: 0,
    foldersWithPendingWork: 0,
    processed: 0,
    skippedAlreadyDone: 0,
    skippedHeic: 0,
    details: [],
    errors: [],
    timeLimitReached: false,
    removedOrphans: 0,      // R50：原檔已不在、移到垃圾桶的 _wm 檔數
    archiveConflicts: [],   // R50：同名而沒有搬進月資料夾的日期資料夾
    remaining: 0,           // R50：已知還沒處理的張數（time limit 時）
    moreFolders: false,     // R50：還有資料夾沒掃到（time limit 時）
    done: false
  };

  try {
    let foldersToScan = [];
    let nextCursorToSave = null;
    let cursorState = loadCursorState_(rootId);

    // ------------------------------------------------------------------
    // 路由 A：前端後台指定單一日期資料夾（或指定整個月資料夾）
    // ------------------------------------------------------------------
    if (opts.targetFolderId || opts.targetFolder) {
      stats.scanStrategy = 'TARGET_FOLDER (指定資料夾處理)';
      // 若根目錄剛好有剛上傳尚未歸檔的同月資料夾，先執行一次輕量根目錄歸檔確保位置正確
      if (archiveEnabled) {
        const moved = organizeDateFoldersIntoMonths_(rootId, cursorState);
        if (moved.length > 0) {
          stats.movedToMonthFolders = moved;
          if (cursorState) saveCursorState_(cursorState);
        }
      }
      const targets = resolveTargetFolders_(rootId, opts.targetFolderId, opts.targetFolder);
      if (!targets || targets.length === 0) {
        throw new Error(`找不到指定的資料夾：${opts.targetFolderId || opts.targetFolder}`);
      }
      foldersToScan = targets;
    }
    // ------------------------------------------------------------------
    // 路由 B：已有 Drive.Changes 游標且非強制全掃 -> 秒查變更日誌！
    // ------------------------------------------------------------------
    else if (!opts.forceFullScan && cursorState && cursorState.pageToken) {
      const delta = detectDirtyFoldersViaChanges_(rootId, cursorState);
      if (delta.fallbackFullScan) {
        stats.scanStrategy = 'FULL_SCAN_FALLBACK (游標過期自動重整＋月份歸檔)';
        if (archiveEnabled) {
          stats.movedToMonthFolders = organizeDateFoldersIntoMonths_(rootId, null);
        }
        nextCursorToSave = fetchCurrentChangesStartToken_();
        const hierarchy = scanFullHierarchy_(rootId);
        foldersToScan = hierarchy.dateFolders;
        cursorState = buildInitialCursorState_(rootId, nextCursorToSave, hierarchy);
      } else {
        cursorState = delta.updatedState;
        // 只有當 Drive.Changes 偵測到「根目錄有新資料夾移入或改名」時，才觸發根目錄月份自動歸檔（平常完全 0 額外請求！）
        if (archiveEnabled && delta.needsRootArchiveCheck) {
          const moved = organizeDateFoldersIntoMonths_(rootId, cursorState);
          stats.movedToMonthFolders = moved;
          // 剛被自動移入月資料夾的新日期資料夾，也一併排入本次掃描清單
          for (let m = 0; m < moved.length; m++) {
            if (!delta.dirtyMap[moved[m].dateFolderId]) {
              delta.dirtyMap[moved[m].dateFolderId] = true;
              delta.dirtyFolders.push({
                id: moved[m].dateFolderId,
                name: moved[m].dateFolderName
              });
            }
          }
        }
        stats.scanStrategy = `DRIVE_CHANGES_DELTA (極速變更游標：偵測到 ${delta.dirtyFolders.length} 個異動資料夾)`;
        foldersToScan = delta.dirtyFolders;
        nextCursorToSave = delta.newPageToken;
      }
    }
    // ------------------------------------------------------------------
    // 路由 C：首次執行（或從 V6 升級 V7 首次執行）或強制全盤掃描
    //         -> 先完成所有現有日期資料夾的「月份自動歸檔」，再取游標與全盤對帳！
    // ------------------------------------------------------------------
    else {
      stats.scanStrategy = 'INITIAL_FULL_BASELINE (首次月份自動歸檔＋全盤對帳＋建立游標)';
      if (archiveEnabled) {
        stats.movedToMonthFolders = organizeDateFoldersIntoMonths_(rootId, null);
      }
      nextCursorToSave = fetchCurrentChangesStartToken_();
      const hierarchy = scanFullHierarchy_(rootId);
      foldersToScan = hierarchy.dateFolders;
      cursorState = buildInitialCursorState_(rootId, nextCursorToSave, hierarchy);
    }

    // 依名稱倒序排列，確保最新日期優先處理
    foldersToScan.sort((a, b) => (a.name < b.name ? 1 : (a.name > b.name ? -1 : 0)));

    // ------------------------------------------------------------------
    // 針對篩選出來的目標日期資料夾執行高速對帳與批次併發算圖
    // ------------------------------------------------------------------
    for (let i = 0; i < foldersToScan.length; i++) {
      if ((Date.now() - startTime) / 1000 > stats.limitSeconds) {
        stats.timeLimitReached = true;
        stats.moreFolders = true;
        break;
      }

      const df = foldersToScan[i];
      if (df.name === CONFIG.WM_SUBFOLDER_NAME) continue;
      stats.scannedFolders++;

      const folderResult = processOneDateFolder_(df, startTime, stats, cursorState);
      if (folderResult.timeLimitReached) {
        stats.timeLimitReached = true;
        if (i < foldersToScan.length - 1) stats.moreFolders = true;
        break;
      }
    }

    // 安全推進並儲存游標（若本次有自動搬移資料夾至月份目錄，腳本自己的搬移動作會在下次游標花 0.2 秒無痛略過；
    // 若本次無新增算圖且僅做完歸檔，亦可直接刷新游標減少下次空查）
    if (!opts.targetFolderId && !opts.targetFolder && cursorState) {
      if (!stats.timeLimitReached && stats.errors.length === 0 && nextCursorToSave) {
        cursorState.pageToken = nextCursorToSave;
        cursorState.pendingDirtyMap = {};
      }
      saveCursorState_(cursorState);
    }
  } finally {
    stats.elapsedSeconds = Number(((Date.now() - startTime) / 1000).toFixed(2));
    stats.done = !stats.timeLimitReached;
    stats.archiveConflicts = (stats.movedToMonthFolders || []).filter(m => m.conflict).map(m => m.dateFolderName);
    lock.releaseLock();
  }

  return stats;
}

/**
 * ====================================================================
 *   五、月份資料夾自動歸檔與雙層目錄解析引擎（支援未來任意前綴／後綴）
 * ====================================================================
 */

/**
 * 判斷一個資料夾屬於「月份資料夾 (MONTH)」、「日期資料夾 (DATE)」或「自訂名稱資料夾 (OTHER)」
 *
 * 辨識規則（天然支援任意前綴與後綴）：
 * 1. 若包含完整「年-月-日」（如 `2026-09-15`、`20260915`、`活動_2026.09.15_早場`、`115-09-15`）
 *    -> 判定為 `DATE`（日期資料夾），並自動推算出應歸屬的 `monthKey`（例如 `"2026-09"`）！
 * 2. 若不包含「日」，但包含合法「年-月」（如 `2026-09`、`VIP_2026-11`、`2026_09_歸檔`、`2026年09月`、`202609`）
 *    -> 判定為 `MONTH`（月資料夾），提取出標準 `monthKey`（例如 `"2026-09"`）！
 * 3. 其他不含日期的資料夾 -> 判定為 `OTHER`（當作一般獨立相簿資料夾，留在原處照常加水印，不硬搬）
 */
function classifyFolderByName_(folderName) {
  const name = String(folderName || '').trim();

  // 1. 優先檢查「西元年 + 月 + 日」(YYYY-MM-DD / YYYYMMDD / YYYY.MM.DD，前後可接任意文字，但前後不可緊鄰多餘數字)
  const fullWest = name.match(/(?:^|\D)(20\d{2})[-_./年]?([01]\d)[-_./月]?([0-3]\d)(?:日)?(?=\D|$)/);
  if (fullWest) {
    const y = fullWest[1];
    const m = parseInt(fullWest[2], 10);
    const d = parseInt(fullWest[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const mm = String(m).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      return {
        kind: 'DATE',
        monthKey: `${y}-${mm}`,
        watermarkDate: `${y}/${mm}/${dd}`
      };
    }
  }

  // 2. 檢查「民國年 + 月 + 日」(例如 115-09-15 / 115.09.15)
  const fullRoc = name.match(/(?:^|\D)(1\d{2})[-_./年]([01]\d)[-_./月]([0-3]\d)(?:日)?(?=\D|$)/);
  if (fullRoc) {
    const y = String(parseInt(fullRoc[1], 10) + 1911);
    const m = parseInt(fullRoc[2], 10);
    const d = parseInt(fullRoc[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const mm = String(m).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      return {
        kind: 'DATE',
        monthKey: `${y}-${mm}`,
        watermarkDate: `${y}/${mm}/${dd}`
      };
    }
  }

  // 3. 檢查「月資料夾」：帶分隔符號或中文年月的西元年月（如 `2026-09`、`專案_2026-11_結案`、`2026.09`、`2026年09月`）
  const monthSep = name.match(/(?:^|\D)(20\d{2})[-_./年]([01]?\d)(?:月)?(?=\D|$)/);
  if (monthSep) {
    const y = monthSep[1];
    const m = parseInt(monthSep[2], 10);
    if (m >= 1 && m <= 12) {
      return {
        kind: 'MONTH',
        monthKey: `${y}-${String(m).padStart(2, '0')}`,
        watermarkDate: ''
      };
    }
  }

  // 4. 檢查無分隔符號的緊湊 6 碼年月（如 `202609`、`活動_202611_照片`）
  const monthCompact = name.match(/(?:^|\D)(20\d{2})(0[1-9]|1[0-2])(?=\D|$)/);
  if (monthCompact) {
    return {
      kind: 'MONTH',
      monthKey: `${monthCompact[1]}-${monthCompact[2]}`,
      watermarkDate: ''
    };
  }

  // 5. 檢查民國年月（如 `115-09`、`115年09月`）
  const monthRoc = name.match(/(?:^|\D)(1\d{2})[-_./年](0?[1-9]|1[0-2])(?:月)?(?=\D|$)/);
  if (monthRoc) {
    const y = String(parseInt(monthRoc[1], 10) + 1911);
    const m = parseInt(monthRoc[2], 10);
    return {
      kind: 'MONTH',
      monthKey: `${y}-${String(m).padStart(2, '0')}`,
      watermarkDate: ''
    };
  }

  return { kind: 'OTHER', monthKey: '', watermarkDate: '' };
}

/**
 * 組裝新建月資料夾時的標準名稱（自動套用 VFS_Jpgwm_Config.gs 中的 MONTH_PREFIX 與 MONTH_SUFFIX）
 */
function buildNewMonthFolderName_(monthKey) {
  const cfg = CONFIG.MONTH_ARCHIVE || {};
  const prefix = cfg.MONTH_PREFIX || '';
  const suffix = cfg.MONTH_SUFFIX || '';
  return `${prefix}${monthKey}${suffix}`;
}

/**
 * 巡檢根目錄第一層：把所有散落在根目錄下的「日期資料夾（例如 2026-09-15）」自動搬進對應的「月資料夾（例如 2026-09）」
 * - 若已有含該 `YYYY-MM` 的月資料夾（不論你未來幫它加了什麼前綴或後綴），直接歸入該資料夾！
 * - 若尚無該月資料夾，自動以 `MONTH_PREFIX + YYYY-MM + MONTH_SUFFIX` 建立後移入！
 */
function organizeDateFoldersIntoMonths_(rootId, cursorState) {
  const topFolders = listSubfoldersFast_(rootId);
  const monthFolderByKey = {}; // { "2026-09": { id, name } }
  const rootDateFoldersToMove = [];

  for (let i = 0; i < topFolders.length; i++) {
    const f = topFolders[i];
    if (f.name === CONFIG.WM_SUBFOLDER_NAME) continue;

    const info = classifyFolderByName_(f.name);
    if (info.kind === 'MONTH') {
      // 若同一個月份有多個資料夾，保留第一個掃到的作為歸檔目標
      if (!monthFolderByKey[info.monthKey]) {
        monthFolderByKey[info.monthKey] = { id: f.id, name: f.name };
      }
      if (cursorState) {
        cursorState.monthFolders[f.id] = { name: f.name, monthKey: info.monthKey };
      }
    } else if (info.kind === 'DATE' && info.monthKey) {
      rootDateFoldersToMove.push({ id: f.id, name: f.name, monthKey: info.monthKey });
    }
  }

  const movedLogs = [];
  if (rootDateFoldersToMove.length === 0) return movedLogs;

  for (let j = 0; j < rootDateFoldersToMove.length; j++) {
    const df = rootDateFoldersToMove[j];
    let targetMonth = monthFolderByKey[df.monthKey];

    // 若該月份資料夾還不存在，自動建立（例如 "2026-09"）
    if (!targetMonth) {
      const newMonthName = buildNewMonthFolderName_(df.monthKey);
      const newMonthId = createSubfolderFast_(rootId, newMonthName);
      targetMonth = { id: newMonthId, name: newMonthName };
      monthFolderByKey[df.monthKey] = targetMonth;
      if (cursorState) {
        cursorState.monthFolders[newMonthId] = { name: newMonthName, monthKey: df.monthKey };
      }
    }

    // 檢查目標月資料夾底下是否已經有「同名」的日期資料夾
    const conflictCheck = listSubfoldersFast_(targetMonth.id, df.name);
    if (conflictCheck.length === 0) {
      // 標準情況：直接將日期資料夾從根目錄移入月資料夾（Drive API 瞬間變更 parent，內部照片 ID 與網址完全不變！）
      Drive.Files.update({}, df.id, null, {
        addParents: targetMonth.id,
        removeParents: rootId,
        supportsAllDrives: true
      });
      if (cursorState) {
        cursorState.dateFolders[df.id] = df.name;
      }
      movedLogs.push({
        dateFolderId: df.id,
        dateFolderName: df.name,
        movedIntoMonth: targetMonth.name
      });
    } else {
      // R50：月資料夾內已經有同名的日期資料夾（例如網站清空資料或從備份還原後，為同一個日期重新建了資料夾）。
      // 不合併、不丟垃圾桶：網站用資料夾 ID 寫入照片，把它丟進垃圾桶會讓之後上傳的照片也進垃圾桶。
      // 留在原處（照常加水印），回報給管理員人工處理。
      if (cursorState) {
        cursorState.dateFolders[df.id] = df.name;
      }
      movedLogs.push({
        dateFolderId: df.id,
        dateFolderName: df.name,
        movedIntoMonth: '',
        conflict: `「${targetMonth.name}」裡已有同名資料夾，未搬移`
      });
    }
  }

  return movedLogs;
}

// R50：原本的 mergeFolderContents_（同名資料夾合併後把空資料夾丟垃圾桶）已移除，見 organizeDateFoldersIntoMonths_。

/**
 * 完整掃描「根目錄 ＋ 所有月資料夾」雙層結構，回傳所有月份資料夾與日期資料夾清單
 */
function scanFullHierarchy_(rootId) {
  const topFolders = listSubfoldersFast_(rootId);
  const monthFolders = [];
  const dateFolders = [];

  for (let i = 0; i < topFolders.length; i++) {
    const tf = topFolders[i];
    if (tf.name === CONFIG.WM_SUBFOLDER_NAME) continue;

    const info = classifyFolderByName_(tf.name);
    if (info.kind === 'MONTH') {
      monthFolders.push({ id: tf.id, name: tf.name, monthKey: info.monthKey });
      // 撈出該月資料夾底下的所有日期資料夾
      const children = listSubfoldersFast_(tf.id);
      for (let c = 0; c < children.length; c++) {
        const cf = children[c];
        if (cf.name === CONFIG.WM_SUBFOLDER_NAME) continue;
        dateFolders.push({
          id: cf.id,
          name: cf.name,
          modifiedTime: cf.modifiedTime,
          monthKey: info.monthKey,
          monthFolderId: tf.id,
          monthFolderName: tf.name
        });
      }
    } else {
      // 留在根目錄的資料夾（例如未開啟自動歸檔，或不含標準日期的自訂相簿資料夾）
      dateFolders.push({
        id: tf.id,
        name: tf.name,
        modifiedTime: tf.modifiedTime,
        monthKey: info.monthKey || '',
        monthFolderId: '',
        monthFolderName: ''
      });
    }
  }

  dateFolders.sort((a, b) => (a.name < b.name ? 1 : (a.name > b.name ? -1 : 0)));
  return { monthFolders: monthFolders, dateFolders: dateFolders };
}

function listAllDateFoldersAcrossHierarchy_(rootId) {
  return scanFullHierarchy_(rootId).dateFolders;
}

/**
 * 解析後台傳入的目標資料夾：
 * - 支援傳「日期資料夾 ID / 名稱」（如 "2026-09-15"）-> 回傳該單一日期資料夾
 * - 支援傳「月資料夾 ID / 名稱 / 年月」（如 "2026-09" 或 "VIP_2026-09"）-> 自動展開回傳該月份底下的所有日期資料夾！
 */
function resolveTargetFolders_(rootId, targetFolderId, targetFolderName) {
  if (targetFolderId) {
    const m = targetFolderId.match(/folders\/([a-zA-Z0-9_-]+)/);
    const cleanId = m ? m[1] : targetFolderId;
    const f = Drive.Files.get(cleanId, {
      fields: 'id, name, mimeType, trashed',
      supportsAllDrives: true
    });
    if (!f || f.trashed || f.mimeType !== 'application/vnd.google-apps.folder') return [];
    // R50：只處理根目錄（照片資料夾）底下兩層內的資料夾
    if (!isInsideRoot_(rootId, f.id)) return [];
    const info = classifyFolderByName_(f.name);
    if (info.kind === 'MONTH') {
      return listSubfoldersFast_(f.id).filter(sub => sub.name !== CONFIG.WM_SUBFOLDER_NAME);
    }
    return [{ id: f.id, name: f.name }];
  }

  if (targetFolderName) {
    const hierarchy = scanFullHierarchy_(rootId);
    const targetInfo = classifyFolderByName_(targetFolderName);

    // 1. 先精準比對是否直接命中某個「月資料夾名稱」或「標準年月 (如 2026-09)」
    const matchedMonths = hierarchy.monthFolders.filter(mf =>
      mf.name === targetFolderName || (targetInfo.kind === 'MONTH' && mf.monthKey === targetInfo.monthKey)
    );
    if (matchedMonths.length > 0) {
      const monthIds = {};
      matchedMonths.forEach(mm => { monthIds[mm.id] = true; });
      return hierarchy.dateFolders.filter(df => !!monthIds[df.monthFolderId]);
    }

    // 2. 比對雙層架構中的「日期資料夾名稱」
    return hierarchy.dateFolders.filter(df => df.name === targetFolderName);
  }

  return [];
}

/** R50：資料夾是否在根目錄底下（第一層，或第一層的月資料夾底下） */
function isInsideRoot_(rootId, folderId) {
  const parentsOf = id => {
    try { return Drive.Files.get(id, { fields: 'parents', supportsAllDrives: true }).parents || []; } catch (_) { return []; }
  };
  const first = parentsOf(folderId);
  if (first.indexOf(rootId) !== -1) return true;
  for (let i = 0; i < first.length; i++) {
    if (parentsOf(first[i]).indexOf(rootId) !== -1) return true;
  }
  return false;
}

/**
 * ====================================================================
 *   六、單一日期資料夾處理（對帳篩出缺檔 ＋ 批次 fetchAll 平行下載算圖）
 * ====================================================================
 */
function processOneDateFolder_(df, startTime, stats, cursorState) {
  const allImages = listImagesInFolderFast_(df.id);
  const existingSub = listSubfoldersFast_(df.id, CONFIG.WM_SUBFOLDER_NAME);
  let wmSubfolderId = existingSub.length > 0 ? existingSub[0].id : null;

  if (cursorState) {
    cursorState.dateFolders[df.id] = df.name;
    if (wmSubfolderId) cursorState.wmToDateMap[wmSubfolderId] = df.id;
  }

  // R50：原檔已經不在這個資料夾（網站刪除誤傳、移到垃圾桶，或人工搬走）的 _wm 檔，一起移到垃圾桶
  if (wmSubfolderId) {
    stats.removedOrphans += removeOrphanWatermarks_(wmSubfolderId, allImages);
  }

  if (allImages.length === 0) return { timeLimitReached: false };

  const existingWmMap = wmSubfolderId ? listExistingFileNamesFast_(wmSubfolderId) : {};
  const pendingFiles = [];

  for (let i = 0; i < allImages.length; i++) {
    const img = allImages[i];
    if (isHeicOrUnsupported_(img.name, img.mimeType)) {
      stats.skippedHeic++;
      continue;
    }
    const expectedOutName = buildOutputFileName_(img.name);
    if (existingWmMap[expectedOutName]) {
      stats.skippedAlreadyDone++;
      continue;
    }
    pendingFiles.push({ fileItem: img, outputFileName: expectedOutName });
  }

  if (pendingFiles.length === 0) return { timeLimitReached: false };

  stats.foldersWithPendingWork++;

  if (!wmSubfolderId) {
    wmSubfolderId = createSubfolderFast_(df.id, CONFIG.WM_SUBFOLDER_NAME);
    if (cursorState) cursorState.wmToDateMap[wmSubfolderId] = df.id;
  }

  const folderDateText = extractDateFromText_(df.name);
  const batchSize = Math.max(1, CONFIG.FETCH_CONCURRENCY || 6);
  let attempted = 0;
  const stopHere = () => {
    if (cursorState) cursorState.pendingDirtyMap[df.id] = true;
    stats.remaining += pendingFiles.length - attempted;
    return { timeLimitReached: true };
  };

  for (let bStart = 0; bStart < pendingFiles.length; bStart += batchSize) {
    if ((Date.now() - startTime) / 1000 > stats.limitSeconds) return stopHere();

    const batch = pendingFiles.slice(bStart, bStart + batchSize);
    const prefetchedBlobs = prefetchBatchThumbnails_(batch);

    for (let k = 0; k < batch.length; k++) {
      if ((Date.now() - startTime) / 1000 > stats.limitSeconds) return stopHere();

      const { fileItem, outputFileName } = batch[k];
      let wmText = folderDateText;
      if (!wmText && CONFIG.WATERMARK.FALLBACK_TO_FILE_DATE && fileItem.createdTime) {
        wmText = Utilities.formatDate(new Date(fileItem.createdTime), Session.getScriptTimeZone(), 'yyyy/MM/dd');
      }
      if (!wmText) wmText = df.name;

      attempted++;
      try {
        const info = processSingleImageWithPrefetch_(
          fileItem,
          prefetchedBlobs[k],
          wmSubfolderId,
          outputFileName,
          wmText
        );
        existingWmMap[outputFileName] = true;
        stats.processed++;
        stats.details.push(info);
      } catch (imgErr) {
        Logger.log(`處理失敗 [${df.name}/${fileItem.name}]: ${imgErr.message}`);
        stats.errors.push({ file: `${df.name}/${fileItem.name}`, error: imgErr.message });
        if (cursorState) cursorState.pendingDirtyMap[df.id] = true;
      }
    }
  }

  return { timeLimitReached: false };
}

/**
 * R50：把「來源ID」已經不在這個日期資料夾裡的 _wm 檔移到垃圾桶，回傳移除的數量。
 * 來源ID 寫在 _wm 檔的說明欄（processSingleImageWithPrefetch_）；沒有來源ID 的檔案（人工放進去的）不動。
 */
function removeOrphanWatermarks_(wmSubfolderId, allImages) {
  const present = {};
  for (let i = 0; i < allImages.length; i++) present[allImages[i].id] = true;
  let removed = 0;
  let pageToken = null;
  do {
    const res = Drive.Files.list({
      q: `'${wmSubfolderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, description)',
      pageSize: 1000,
      pageToken: pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });
    const files = res.files || [];
    for (let i = 0; i < files.length; i++) {
      const m = String(files[i].description || '').match(/來源ID:([A-Za-z0-9_-]+)/);
      if (m && !present[m[1]]) {
        Drive.Files.update({ trashed: true }, files[i].id, null, { supportsAllDrives: true });
        Logger.log(`原檔已不在，移除水印檔：${files[i].name}`);
        removed++;
      }
    }
    pageToken = res.nextPageToken;
  } while (pageToken);
  return removed;
}

/**
 * ====================================================================
 *   七、Drive.Changes 雙層變更游標追蹤引擎（支援根目錄 ＋ 月資料夾）
 * ====================================================================
 */

function fetchCurrentChangesStartToken_() {
  const res = Drive.Changes.getStartPageToken({ supportsAllDrives: true });
  return String(res.startPageToken);
}

function buildInitialCursorState_(rootId, startToken, hierarchy) {
  const monthFolders = {};
  const dateFolders = {};

  (hierarchy.monthFolders || []).forEach(mf => {
    monthFolders[mf.id] = { name: mf.name, monthKey: mf.monthKey };
  });
  (hierarchy.dateFolders || []).forEach(df => {
    if (df.name !== CONFIG.WM_SUBFOLDER_NAME) {
      dateFolders[df.id] = df.name;
    }
  });

  return {
    rootId: rootId,
    pageToken: String(startToken),
    monthFolders: monthFolders, // { [monthFolderId]: { name, monthKey } }
    dateFolders: dateFolders,   // { [dateFolderId]: folderName }
    wmToDateMap: {},            // { [wmSubfolderId]: dateFolderId }
    pendingDirtyMap: {}         // 上次超時或失敗尚未結清的 dateFolderId
  };
}

/**
 * 雙層游標偵測：
 * - 若有人把新日期資料夾丟進「根目錄」 -> 觸發 `needsRootArchiveCheck = true` 自動搬入月資料夾並掃描！
 * - 若有人直接把新日期資料夾建在「既有的月資料夾（如 2026-09）」底下 -> 直接登記並掃描！
 * - 若有人在日期資料夾新增照片，或手動進「已加水印_WM」刪掉 _wm 圖 -> 直接鎖定該日期資料夾秒速補做！
 */
function detectDirtyFoldersViaChanges_(rootId, state) {
  const dirtyIds = Object.assign({}, state.pendingDirtyMap || {});
  let needsRootArchiveCheck = false;
  let pageToken = String(state.pageToken || '').trim();
  if (!pageToken || pageToken === '[object Object]') {
    return { fallbackFullScan: true };
  }

  let newStartPageToken = null;
  let safetyPages = 0;

  try {
    while (pageToken) {
      if (++safetyPages > 50) {
        return { fallbackFullScan: true };
      }

      const res = Drive.Changes.list(pageToken, {
        pageSize: 100,
        includeRemoved: true,
        spaces: 'drive',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        fields: 'nextPageToken, newStartPageToken, changes(removed, fileId, file(id, name, mimeType, trashed, parents))'
      });

      const changes = res.changes || [];
      for (let i = 0; i < changes.length; i++) {
        const ch = changes[i];
        const f = ch.file;

        // 1. 已知的水印子資料夾被刪除 -> 標記其母日期資料夾重做
        if (state.wmToDateMap[ch.fileId] && (ch.removed || (f && f.trashed))) {
          const parentDateId = state.wmToDateMap[ch.fileId];
          delete state.wmToDateMap[ch.fileId];
          if (state.dateFolders[parentDateId]) dirtyIds[parentDateId] = true;
          continue;
        }

        // 2. 已知的日期資料夾被刪除 -> 從快取移除
        if (state.dateFolders[ch.fileId] && (ch.removed || (f && f.trashed))) {
          delete state.dateFolders[ch.fileId];
          delete dirtyIds[ch.fileId];
          continue;
        }

        // 3. 已知的月份資料夾被刪除 -> 從快取移除
        if (state.monthFolders[ch.fileId] && (ch.removed || (f && f.trashed))) {
          delete state.monthFolders[ch.fileId];
          continue;
        }

        if (!f || f.trashed) continue;
        const parents = f.parents || [];
        const isFolder = f.mimeType === 'application/vnd.google-apps.folder';

        // 4. 若已知的月份資料夾被手動改名（例如加上前綴／後綴：2026-09 -> VIP_2026-09_結案） -> 自動更新快取！
        if (isFolder && state.monthFolders[f.id]) {
          const reInfo = classifyFolderByName_(f.name);
          state.monthFolders[f.id] = {
            name: f.name,
            monthKey: reInfo.monthKey || state.monthFolders[f.id].monthKey
          };
        }

        // 5. 若已知的日期資料夾改名 -> 更新快取名稱（若還在根目錄且改成了合法日期，也觸發歸檔檢查）
        if (isFolder && state.dateFolders[f.id]) {
          state.dateFolders[f.id] = f.name;
          if (parents.indexOf(rootId) !== -1) {
            needsRootArchiveCheck = true;
          }
        }

        // 6. 根目錄底下出現新資料夾（可能是新上傳的日期資料夾待歸檔，也可能是手動建的新月份資料夾）
        if (isFolder && parents.indexOf(rootId) !== -1 && f.name !== CONFIG.WM_SUBFOLDER_NAME) {
          const cInfo = classifyFolderByName_(f.name);
          if (cInfo.kind === 'MONTH') {
            state.monthFolders[f.id] = { name: f.name, monthKey: cInfo.monthKey };
            // 順便把該新建月資料夾內可能已放入的子資料夾納入掃描
            const subList = listSubfoldersFast_(f.id);
            for (let s = 0; s < subList.length; s++) {
              if (subList[s].name !== CONFIG.WM_SUBFOLDER_NAME) {
                state.dateFolders[subList[s].id] = subList[s].name;
                dirtyIds[subList[s].id] = true;
              }
            }
          } else {
            state.dateFolders[f.id] = f.name;
            dirtyIds[f.id] = true;
            if (cInfo.kind === 'DATE') {
              needsRootArchiveCheck = true;
            }
          }
          continue;
        }

        // 7. 檢查變動項目的母資料夾（月資料夾 / 日期資料夾 / 已加水印_WM 子資料夾）
        for (let p = 0; p < parents.length; p++) {
          const pid = parents[p];

          // 7a. 直接在「既有的月資料夾」底下新建（或移入）了日期資料夾！
          if (isFolder && state.monthFolders[pid] && f.name !== CONFIG.WM_SUBFOLDER_NAME) {
            state.dateFolders[f.id] = f.name;
            dirtyIds[f.id] = true;
          }

          // 7b. 在「日期資料夾」底下新上傳了照片（或建立了水印子資料夾）
          if (state.dateFolders[pid]) {
            if (isFolder && f.name === CONFIG.WM_SUBFOLDER_NAME) {
              state.wmToDateMap[f.id] = pid;
            } else if (!isFolder) {
              dirtyIds[pid] = true;
            }
          }

          // 7c. 在「已加水印_WM」子資料夾內有檔案被刪除／丟垃圾桶／改名 -> 標記母日期資料夾補做
          if (state.wmToDateMap[pid]) {
            const ownerDateFolderId = state.wmToDateMap[pid];
            if (state.dateFolders[ownerDateFolderId]) {
              dirtyIds[ownerDateFolderId] = true;
            }
          }
        }
      }

      // 另外捕捉「被直接永久刪除 (ch.removed) 或移進垃圾桶 (f.trashed)」的 _wm 圖片檔案
      // R50：日期資料夾裡的原檔被移到垃圾桶（網站刪除誤傳）也標記該資料夾，處理時會一起移除對應的 _wm 檔
      for (let i = 0; i < changes.length; i++) {
        const ch = changes[i];
        const f = ch.file;
        if (f && f.trashed && f.parents) {
          for (let p = 0; p < f.parents.length; p++) {
            const pid = f.parents[p];
            if (state.wmToDateMap[pid]) {
              const ownerDateId = state.wmToDateMap[pid];
              if (state.dateFolders[ownerDateId]) dirtyIds[ownerDateId] = true;
            } else if (state.dateFolders[pid] && f.mimeType !== 'application/vnd.google-apps.folder') {
              dirtyIds[pid] = true;
            }
          }
        }
      }

      if (res.newStartPageToken) {
        newStartPageToken = String(res.newStartPageToken);
      }
      pageToken = res.nextPageToken ? String(res.nextPageToken) : null;
    }
  } catch (err) {
    Logger.log('Drive.Changes 游標讀取異常，自動切換回全盤掃描: ' + err.message);
    return { fallbackFullScan: true };
  }

  const dirtyFolders = Object.keys(dirtyIds)
    .filter(id => !!state.dateFolders[id])
    .map(id => ({ id: id, name: state.dateFolders[id] }));

  return {
    fallbackFullScan: false,
    needsRootArchiveCheck: needsRootArchiveCheck,
    dirtyMap: dirtyIds,
    dirtyFolders: dirtyFolders,
    newPageToken: newStartPageToken || state.pageToken,
    updatedState: state
  };
}

function loadCursorState_(currentRootId) {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(CURSOR_STATE_PROP_KEY_);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.rootId !== currentRootId) return null;
    parsed.monthFolders = parsed.monthFolders || {};
    parsed.dateFolders = parsed.dateFolders || {};
    parsed.wmToDateMap = parsed.wmToDateMap || {};
    parsed.pendingDirtyMap = parsed.pendingDirtyMap || {};
    return parsed;
  } catch (_) {
    return null;
  }
}

function saveCursorState_(state) {
  try {
    const json = JSON.stringify(state);
    if (json.length < 8500) {
      PropertiesService.getScriptProperties().setProperty(CURSOR_STATE_PROP_KEY_, json);
    } else {
      const trimmed = trimCursorState_(state, 140);
      PropertiesService.getScriptProperties().setProperty(CURSOR_STATE_PROP_KEY_, JSON.stringify(trimmed));
    }
  } catch (e) {
    Logger.log('儲存游標狀態略過: ' + e.message);
  }
}

function trimCursorState_(state, keepDateCount) {
  const entries = Object.keys(state.dateFolders)
    .map(id => ({ id, name: state.dateFolders[id] }))
    .sort((a, b) => (a.name < b.name ? 1 : -1))
    .slice(0, keepDateCount);
  const nextDateMap = {};
  entries.forEach(e => { nextDateMap[e.id] = e.name; });
  const nextWmMap = {};
  Object.keys(state.wmToDateMap).forEach(wmId => {
    const dId = state.wmToDateMap[wmId];
    if (nextDateMap[dId]) nextWmMap[wmId] = dId;
  });
  return {
    rootId: state.rootId,
    pageToken: state.pageToken,
    monthFolders: state.monthFolders || {},
    dateFolders: nextDateMap,
    wmToDateMap: nextWmMap,
    pendingDirtyMap: state.pendingDirtyMap || {}
  };
}

function clearCursorState_() {
  PropertiesService.getScriptProperties().deleteProperty(CURSOR_STATE_PROP_KEY_);
}

/**
 * ====================================================================
 *   八、批次平行下載 ＋ 單次無探測直裁引擎
 * ====================================================================
 */

function computeRequiredThumbLongEdge_(metaW, metaH) {
  const L = Math.max(metaW, metaH);
  const S = Math.min(metaW, metaH);
  const ratio = L / S;
  const targetRatio = 4 / 3;

  const cropL = ratio > targetRatio ? (S * targetRatio) : L;
  const cropS = ratio > targetRatio ? S : (L / targetRatio);

  const outLong = cropS >= CONFIG.TARGET_SHORT_EDGE ? CONFIG.TARGET_LONG_EDGE : Math.max(4, Math.round(cropL));
  const outShort = cropS >= CONFIG.TARGET_SHORT_EDGE ? CONFIG.TARGET_SHORT_EDGE : Math.max(4, Math.round(cropS));

  const scale = Math.max(outLong / L, outShort / S);
  return Math.max(outLong, Math.ceil(L * scale));
}

function prefetchBatchThumbnails_(batch) {
  const token = ScriptApp.getOAuthToken();
  const reqList = [];
  const indexMap = [];

  for (let i = 0; i < batch.length; i++) {
    const item = batch[i].fileItem;
    const meta = item.imageMediaMetadata;
    if (item.thumbnailLink && meta && meta.width && meta.height) {
      const reqLong = computeRequiredThumbLongEdge_(meta.width, meta.height);
      const url = item.thumbnailLink.replace(/=s\d+.*$/, '') + '=s' + reqLong;
      reqList.push({
        url: url,
        muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token }
      });
      indexMap.push(i);
    }
  }

  const results = new Array(batch.length).fill(null);
  if (reqList.length === 0) return results;

  const responses = UrlFetchApp.fetchAll(reqList);
  for (let r = 0; r < responses.length; r++) {
    const resp = responses[r];
    if (resp.getResponseCode() === 200) {
      results[indexMap[r]] = resp.getBlob();
    }
  }
  return results;
}

function processSingleImageWithPrefetch_(fileItem, prefetchedBlob, wmSubfolderId, outputFileName, watermarkText) {
  const fileId = fileItem.id;
  let scaledBlob = prefetchedBlob;
  let meta = fileItem.imageMediaMetadata;

  if (!scaledBlob) {
    const freshMeta = Drive.Files.get(fileId, {
      fields: 'imageMediaMetadata(width,height,rotation),thumbnailLink',
      supportsAllDrives: true
    });
    meta = freshMeta.imageMediaMetadata || meta;
    if (freshMeta.thumbnailLink && meta && meta.width && meta.height) {
      const reqLong = computeRequiredThumbLongEdge_(meta.width, meta.height);
      const url = freshMeta.thumbnailLink.replace(/=s\d+.*$/, '') + '=s' + reqLong;
      scaledBlob = fetchThumbnailBlob_(url);
    }
  }

  let srcW, srcH, outW, outH, canvasRgb;

  if (scaledBlob && meta && meta.width && meta.height) {
    const pngBlob = scaledBlob.getContentType() === 'image/png' ? scaledBlob : scaledBlob.getAs('image/png');
    const decoded = decodePngToRgb_(new Uint8Array(pngBlob.getBytes()));

    const L = Math.max(meta.width, meta.height);
    const S = Math.min(meta.width, meta.height);
    const isLandscape = decoded.width >= decoded.height;
    srcW = isLandscape ? L : S;
    srcH = isLandscape ? S : L;

    const dims = computeTargetOutputDimensions_(srcW, srcH);
    outW = dims.outW;
    outH = dims.outH;
    canvasRgb = centerCropAndResizeRgb_(decoded.rgb, decoded.width, decoded.height, outW, outH);
  } else {
    const origBlob = DriveApp.getFileById(fileId).getBlob();
    const origBytes = new Uint8Array(origBlob.getBytes());
    const exifOrient = parseJpegExifOrientation_(origBytes);
    const pngBlob = origBlob.getContentType() === 'image/png' ? origBlob : origBlob.getAs('image/png');
    let decoded = decodePngToRgb_(new Uint8Array(pngBlob.getBytes()));
    if (exifOrient > 1) {
      decoded = applyExifOrientationToRgb_(decoded.rgb, decoded.width, decoded.height, exifOrient);
    }
    srcW = decoded.width;
    srcH = decoded.height;
    const dims = computeTargetOutputDimensions_(srcW, srcH);
    outW = dims.outW;
    outH = dims.outH;
    canvasRgb = centerCropAndResizeRgb_(decoded.rgb, decoded.width, decoded.height, outW, outH);
  }

  const isLandscape = srcW >= srcH;

  drawVectorDateWatermark_(canvasRgb, outW, outH, watermarkText);

  const outputMime = CONFIG.OUTPUT_FORMAT.toUpperCase() === 'PNG' ? 'image/png' : 'image/jpeg';
  const finalBlob = encodeRgbToImageBlob_(canvasRgb, outW, outH, outputMime, outputFileName);

  const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
  const note = `${CONFIG.PROCESSED_TAG} 原圖:${srcW}x${srcH}(${isLandscape ? '橫' : '直'}) -> 輸出:${outW}x${outH} | 時間:${nowStr}`;

  Drive.Files.create({
    name: outputFileName,
    parents: [wmSubfolderId],
    description: `${note} | 來源ID:${fileId}`
  }, finalBlob, { supportsAllDrives: true });

  const oldDesc = (fileItem.description || '').replace(/\[WM_DONE\][^\n]*/g, '').trim();
  const updatedDesc = (oldDesc ? oldDesc + '\n' : '') + note;
  Drive.Files.update({ description: updatedDesc }, fileId, null, { supportsAllDrives: true });

  return {
    file: fileItem.name,
    orientation: isLandscape ? '橫向(4:3)' : '直向(3:4)',
    sourceSize: `${srcW}x${srcH}`,
    outputSize: `${outW}x${outH}`
  };
}

function computeTargetOutputDimensions_(srcW, srcH) {
  const isLandscape = srcW >= srcH;
  const targetRatio = isLandscape ? (4 / 3) : (3 / 4);
  let cropW, cropH;
  if ((srcW / srcH) > targetRatio) {
    cropH = srcH;
    cropW = srcH * targetRatio;
  } else {
    cropW = srcW;
    cropH = srcW / targetRatio;
  }
  const cropShortEdge = Math.min(cropW, cropH);
  if (cropShortEdge >= CONFIG.TARGET_SHORT_EDGE) {
    return {
      outW: isLandscape ? CONFIG.TARGET_LONG_EDGE : CONFIG.TARGET_SHORT_EDGE,
      outH: isLandscape ? CONFIG.TARGET_SHORT_EDGE : CONFIG.TARGET_LONG_EDGE
    };
  }
  return {
    outW: Math.max(4, Math.round(cropW)),
    outH: Math.max(4, Math.round(cropH))
  };
}

/**
 * ====================================================================
 *   九、Drive API v3 批次高速查詢函式群
 * ====================================================================
 */

function listSubfoldersFast_(parentId, exactName) {
  const folders = [];
  let pageToken = null;
  let q = `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  if (exactName) {
    const escaped = exactName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    q += ` and name = '${escaped}'`;
  }

  do {
    const res = Drive.Files.list({
      q: q,
      fields: 'nextPageToken, files(id, name, modifiedTime)',
      orderBy: 'name desc',
      pageSize: 1000,
      pageToken: pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });
    if (res.files && res.files.length) {
      Array.prototype.push.apply(folders, res.files);
    }
    pageToken = res.nextPageToken;
  } while (pageToken);

  return folders;
}

function listImagesInFolderFast_(folderId) {
  const files = [];
  let pageToken = null;
  const q = `'${folderId}' in parents and mimeType contains 'image/' and trashed = false`;

  do {
    const res = Drive.Files.list({
      q: q,
      fields: 'nextPageToken, files(id, name, mimeType, description, createdTime, imageMediaMetadata(width,height,rotation), thumbnailLink)',
      pageSize: 1000,
      pageToken: pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });
    if (res.files && res.files.length) {
      Array.prototype.push.apply(files, res.files);
    }
    pageToken = res.nextPageToken;
  } while (pageToken);

  return files;
}

function createSubfolderFast_(parentId, subfolderName) {
  const created = Drive.Files.create({
    name: subfolderName,
    mimeType: 'application/vnd.google-apps.folder',
    parents: [parentId]
  }, null, { supportsAllDrives: true });
  return created.id;
}

function listExistingFileNamesFast_(subfolderId) {
  const map = {};
  let pageToken = null;
  const q = `'${subfolderId}' in parents and trashed = false`;

  do {
    const res = Drive.Files.list({
      q: q,
      fields: 'nextPageToken, files(name)',
      pageSize: 1000,
      pageToken: pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });
    if (res.files) {
      for (let i = 0; i < res.files.length; i++) {
        map[res.files[i].name] = true;
      }
    }
    pageToken = res.nextPageToken;
  } while (pageToken);

  return map;
}

/**
 * ====================================================================
 *   十、影像裁切、右下角（或置中）日期水印與 Int8Array 極速 PNG/JPG 編解碼器
 * ====================================================================
 */

function centerCropAndResizeRgb_(srcRgb, inW, inH, outW, outH) {
  const targetRatio = outW / outH;
  const inRatio = inW / inH;

  let cropW, cropH;
  if (inRatio > targetRatio) {
    cropH = inH;
    cropW = inH * targetRatio;
  } else {
    cropW = inW;
    cropH = inW / targetRatio;
  }

  const startX = (inW - cropW) / 2;
  const startY = (inH - cropH) / 2;
  const outRgb = new Uint8Array(outW * outH * 3);

  if (Math.abs(cropW - outW) < 0.5 && Math.abs(cropH - outH) < 0.5) {
    const offX = Math.max(0, Math.min(inW - outW, Math.round(startX)));
    const offY = Math.max(0, Math.min(inH - outH, Math.round(startY)));
    const rowBytes = outW * 3;
    for (let y = 0; y < outH; y++) {
      const srcRowStart = ((offY + y) * inW + offX) * 3;
      const dstRowStart = y * rowBytes;
      outRgb.set(srcRgb.subarray(srcRowStart, srcRowStart + rowBytes), dstRowStart);
    }
    return outRgb;
  }

  const scaleX = cropW / outW;
  const scaleY = cropH / outH;
  const maxInX = inW - 1;
  const maxInY = inH - 1;

  for (let y = 0; y < outH; y++) {
    const sy = Math.max(0, Math.min(maxInY, startY + (y + 0.5) * scaleY - 0.5));
    const y0 = sy | 0;
    const y1 = y0 < maxInY ? y0 + 1 : y0;
    const fy = sy - y0;
    const ify = 1 - fy;

    for (let x = 0; x < outW; x++) {
      const sx = Math.max(0, Math.min(maxInX, startX + (x + 0.5) * scaleX - 0.5));
      const x0 = sx | 0;
      const x1 = x0 < maxInX ? x0 + 1 : x0;
      const fx = sx - x0;
      const ifx = 1 - fx;

      const w00 = ifx * ify;
      const w10 = fx * ify;
      const w01 = ifx * fy;
      const w11 = fx * fy;

      const i00 = (y0 * inW + x0) * 3;
      const i10 = (y0 * inW + x1) * 3;
      const i01 = (y1 * inW + x0) * 3;
      const i11 = (y1 * inW + x1) * 3;

      const dst = (y * outW + x) * 3;
      outRgb[dst]     = (srcRgb[i00] * w00 + srcRgb[i10] * w10 + srcRgb[i01] * w01 + srcRgb[i11] * w11 + 0.5) | 0;
      outRgb[dst + 1] = (srcRgb[i00 + 1] * w00 + srcRgb[i10 + 1] * w10 + srcRgb[i01 + 1] * w01 + srcRgb[i11 + 1] * w11 + 0.5) | 0;
      outRgb[dst + 2] = (srcRgb[i00 + 2] * w00 + srcRgb[i10 + 2] * w10 + srcRgb[i01 + 2] * w01 + srcRgb[i11 + 2] * w11 + 0.5) | 0;
    }
  }
  return outRgb;
}

function drawVectorDateWatermark_(rgb, imgW, imgH, text) {
  const shortEdge = Math.min(imgW, imgH);
  const fontH = Math.max(CONFIG.WATERMARK.MIN_FONT_PX, Math.round(shortEdge * CONFIG.WATERMARK.HEIGHT_RATIO));
  const charW = fontH * 0.66;
  const charGap = fontH * 0.14;
  const strokeRadius = Math.max(1.15, fontH * 0.068);
  const outlineRadius = strokeRadius + Math.max(1.4, fontH * 0.055);

  const glyphs = getVectorGlyphMap_();
  const chars = String(text).split('');
  const totalW = chars.length * charW + Math.max(0, chars.length - 1) * charGap;

  const bottomMargin = Math.round(shortEdge * CONFIG.WATERMARK.BOTTOM_MARGIN_RATIO);
  // R60：右下角（預設）或正下方置中
  const atRight = String(CONFIG.WATERMARK.POSITION || 'BOTTOM_RIGHT').toUpperCase() !== 'BOTTOM_CENTER';
  const sideRatio = CONFIG.WATERMARK.SIDE_MARGIN_RATIO === undefined ? CONFIG.WATERMARK.BOTTOM_MARGIN_RATIO : CONFIG.WATERMARK.SIDE_MARGIN_RATIO;
  const originX = atRight ? Math.max(0, imgW - Math.round(shortEdge * sideRatio) - totalW) : (imgW - totalW) / 2;
  const originY = imgH - bottomMargin - fontH;

  const pad = Math.ceil(outlineRadius + 3);
  const minX = Math.max(0, Math.floor(originX - pad));
  const maxX = Math.min(imgW - 1, Math.ceil(originX + totalW + pad));
  const minY = Math.max(0, Math.floor(originY - pad));
  const maxY = Math.min(imgH - 1, Math.ceil(originY + fontH + pad));

  const [tr, tg, tb] = CONFIG.WATERMARK.TEXT_RGB;
  const [or, og, ob] = CONFIG.WATERMARK.OUTLINE_RGB;
  const outlineMaxAlpha = CONFIG.WATERMARK.OUTLINE_OPACITY;
  const stepX = charW + charGap;

  const charPolylines = chars.map((ch, idx) => {
    const paths = glyphs[ch] || glyphs['-'] || [];
    const cx0 = originX + idx * stepX;
    const cy0 = originY;
    const scale = fontH / 1.5;
    return {
      minX: cx0 - pad,
      maxX: cx0 + charW + pad,
      segments: buildSegmentsFromPaths_(paths, cx0, cy0, charW, scale)
    };
  });

  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      let minDist = 1e9;
      let minShadowDist = 1e9;
      const sxOff = strokeRadius * 0.45;
      const syOff = strokeRadius * 0.45;

      for (let c = 0; c < charPolylines.length; c++) {
        const cp = charPolylines[c];
        if (px < cp.minX - 2 || px > cp.maxX + 2) continue;
        const segs = cp.segments;
        for (let s = 0; s < segs.length; s++) {
          const seg = segs[s];
          const d = distToSegment_(px, py, seg[0], seg[1], seg[2], seg[3]);
          if (d < minDist) minDist = d;
          const ds = distToSegment_(px - sxOff, py - syOff, seg[0], seg[1], seg[2], seg[3]);
          if (ds < minShadowDist) minShadowDist = ds;
        }
      }

      if (minDist > outlineRadius + 1.5 && minShadowDist > outlineRadius + 1.5) continue;

      const effectiveShadowDist = Math.min(minDist, minShadowDist);
      const outlineCov = clamp01_(outlineRadius + 0.7 - effectiveShadowDist) * outlineMaxAlpha;
      const fillCov = clamp01_(strokeRadius + 0.55 - minDist);

      const idx = (py * imgW + px) * 3;
      let r = rgb[idx];
      let g = rgb[idx + 1];
      let b = rgb[idx + 2];

      if (outlineCov > 0) {
        r = r * (1 - outlineCov) + or * outlineCov;
        g = g * (1 - outlineCov) + og * outlineCov;
        b = b * (1 - outlineCov) + ob * outlineCov;
      }
      if (fillCov > 0) {
        r = r * (1 - fillCov) + tr * fillCov;
        g = g * (1 - fillCov) + tg * fillCov;
        b = b * (1 - fillCov) + tb * fillCov;
      }

      rgb[idx]     = (r + 0.5) | 0;
      rgb[idx + 1] = (g + 0.5) | 0;
      rgb[idx + 2] = (b + 0.5) | 0;
    }
  }
}

function buildSegmentsFromPaths_(paths, cx0, cy0, charW, scaleY) {
  const segs = [];
  for (let p = 0; p < paths.length; p++) {
    const pts = paths[p];
    for (let i = 0; i < pts.length - 1; i++) {
      segs.push([
        cx0 + pts[i][0] * charW,
        cy0 + pts[i][1] * scaleY,
        cx0 + pts[i + 1][0] * charW,
        cy0 + pts[i + 1][1] * scaleY
      ]);
    }
  }
  return segs;
}

function distToSegment_(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function clamp01_(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function arcPts_(cx, cy, rx, ry, startDeg, endDeg, steps) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const rad = (startDeg + (endDeg - startDeg) * (i / steps)) * Math.PI / 180;
    pts.push([cx + rx * Math.cos(rad), cy + ry * Math.sin(rad)]);
  }
  return pts;
}

function getVectorGlyphMap_() {
  if (getVectorGlyphMap_._cache) return getVectorGlyphMap_._cache;
  const g = {};
  g['0'] = [
    arcPts_(0.50, 0.42, 0.36, 0.42, 180, 360, 12)
      .concat(arcPts_(0.50, 1.08, 0.36, 0.42, 0, 180, 12))
      .concat([[0.14, 0.42]])
  ];
  g['1'] = [[[0.25, 0.26], [0.54, 0.0], [0.54, 1.50]]];
  g['2'] = [arcPts_(0.50, 0.40, 0.35, 0.40, 195, 390, 14).concat([[0.14, 1.50], [0.88, 1.50]])];
  g['3'] = [
    arcPts_(0.48, 0.36, 0.34, 0.36, 200, 450, 12).concat([[0.36, 0.72]]),
    arcPts_(0.48, 1.11, 0.38, 0.39, 270, 515, 14)
  ];
  g['4'] = [
    [[0.68, 0.0], [0.10, 1.04], [0.92, 1.04]],
    [[0.68, 0.0], [0.68, 1.50]]
  ];
  g['5'] = [
    [[0.84, 0.0], [0.20, 0.0], [0.16, 0.68], [0.24, 0.69]],
    arcPts_(0.48, 1.04, 0.38, 0.46, 230, 515, 14)
  ];
  g['6'] = [
    arcPts_(0.52, 0.46, 0.38, 0.46, 325, 180, 10).concat([[0.14, 1.06]]),
    arcPts_(0.51, 1.06, 0.37, 0.44, 0, 360, 16)
  ];
  g['7'] = [[[0.12, 0.0], [0.88, 0.0], [0.34, 1.50]]];
  g['8'] = [
    arcPts_(0.50, 0.36, 0.33, 0.36, 0, 360, 16),
    arcPts_(0.50, 1.11, 0.38, 0.39, 0, 360, 16)
  ];
  g['9'] = [
    arcPts_(0.49, 0.44, 0.37, 0.44, 0, 360, 16),
    [[0.86, 0.44], [0.86, 1.04]].concat(arcPts_(0.48, 1.04, 0.38, 0.46, 0, 145, 10))
  ];
  g['/'] = [[[0.80, 0.0], [0.20, 1.50]]];
  g['-'] = [[[0.18, 0.75], [0.82, 0.75]]];
  g['_'] = [[[0.12, 1.48], [0.88, 1.48]]];
  g['.'] = [[[0.50, 1.44], [0.50, 1.46]]];
  g[':'] = [[[0.50, 0.45], [0.50, 0.47]], [[0.50, 1.25], [0.50, 1.27]]];
  g[' '] = [];
  getVectorGlyphMap_._cache = g;
  return g;
}

function fetchThumbnailBlob_(url) {
  let resp = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() !== 200) {
    resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  }
  return resp.getResponseCode() === 200 ? resp.getBlob() : null;
}

function parseJpegExifOrientation_(u8) {
  if (!u8 || u8.length < 12 || u8[0] !== 0xFF || u8[1] !== 0xD8) return 1;
  let i = 2;
  while (i < u8.length - 4) {
    if (u8[i] !== 0xFF) return 1;
    while (i < u8.length && u8[i] === 0xFF) i++;
    const marker = u8[i++];
    if (marker === 0xDA || marker === 0xD9) return 1;
    const segLen = (u8[i] << 8) | u8[i + 1];
    if (marker === 0xE1 && segLen >= 14 &&
        u8[i + 2] === 0x45 && u8[i + 3] === 0x78 && u8[i + 4] === 0x69 && u8[i + 5] === 0x66) {
      const tiff = i + 8;
      const little = u8[tiff] === 0x49 && u8[tiff + 1] === 0x49;
      const r16 = pos => little ? (u8[pos] | (u8[pos + 1] << 8)) : ((u8[pos] << 8) | u8[pos + 1]);
      const r32 = pos => little
        ? ((u8[pos] | (u8[pos + 1] << 8) | (u8[pos + 2] << 16) | (u8[pos + 3] << 24)) >>> 0)
        : (((u8[pos] << 24) | (u8[pos + 1] << 16) | (u8[pos + 2] << 8) | u8[pos + 3]) >>> 0);
      const ifd0 = tiff + r32(tiff + 4);
      if (ifd0 + 2 > u8.length) return 1;
      const entries = r16(ifd0);
      for (let e = 0; e < entries; e++) {
        const ep = ifd0 + 2 + e * 12;
        if (ep + 10 > u8.length) break;
        if (r16(ep) === 0x0112) return r16(ep + 8) || 1;
      }
      return 1;
    }
    i += segLen;
  }
  return 1;
}

function applyExifOrientationToRgb_(rgb, w, h, orient) {
  const swap = orient >= 5 && orient <= 8;
  const outW = swap ? h : w;
  const outH = swap ? w : h;
  const out = new Uint8Array(outW * outH * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx = x, dy = y;
      if (orient === 2) { dx = w - 1 - x; }
      else if (orient === 3) { dx = w - 1 - x; dy = h - 1 - y; }
      else if (orient === 4) { dy = h - 1 - y; }
      else if (orient === 5) { dx = y; dy = x; }
      else if (orient === 6) { dx = h - 1 - y; dy = x; }
      else if (orient === 7) { dx = h - 1 - y; dy = w - 1 - x; }
      else if (orient === 8) { dx = y; dy = w - 1 - x; }
      const s = (y * w + x) * 3;
      const d = (dy * outW + dx) * 3;
      out[d] = rgb[s];
      out[d + 1] = rgb[s + 1];
      out[d + 2] = rgb[s + 2];
    }
  }
  return { rgb: out, width: outW, height: outH };
}

function decodePngToRgb_(u8) {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 2;
  let palette = null;
  const idatParts = [];
  let idatTotal = 0;

  while (pos < u8.length) {
    const len = ((u8[pos] << 24) | (u8[pos + 1] << 16) | (u8[pos + 2] << 8) | u8[pos + 3]) >>> 0;
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = ((u8[dataStart] << 24) | (u8[dataStart + 1] << 16) | (u8[dataStart + 2] << 8) | u8[dataStart + 3]) >>> 0;
      height = ((u8[dataStart + 4] << 24) | (u8[dataStart + 5] << 16) | (u8[dataStart + 6] << 8) | u8[dataStart + 7]) >>> 0;
      bitDepth = u8[dataStart + 8];
      colorType = u8[dataStart + 9];
    } else if (type === 'PLTE') {
      palette = u8.subarray(dataStart, dataStart + len);
    } else if (type === 'IDAT') {
      idatParts.push(u8.subarray(dataStart, dataStart + len));
      idatTotal += len;
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + len + 4;
  }

  const idat = new Uint8Array(idatTotal);
  let offset = 0;
  for (let i = 0; i < idatParts.length; i++) {
    idat.set(idatParts[i], offset);
    offset += idatParts[i].length;
  }

  const channels = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 4 ? 2 : 1));
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  const raw = zlibInflate_(idat, height * (1 + stride));

  const rgb = new Uint8Array(width * height * 3);
  const prevRow = new Uint8Array(stride);
  const curRow = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    const rowPos = y * (1 + stride);
    const filter = raw[rowPos];
    for (let x = 0; x < stride; x++) {
      const val = raw[rowPos + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      if (filter === 0) curRow[x] = val;
      else if (filter === 1) curRow[x] = (val + a) & 0xFF;
      else if (filter === 2) curRow[x] = (val + b) & 0xFF;
      else if (filter === 3) curRow[x] = (val + ((a + b) >>> 1)) & 0xFF;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = p >= a ? p - a : a - p;
        const pb = p >= b ? p - b : b - p;
        const pc = p >= c ? p - c : c - p;
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        curRow[x] = (val + pr) & 0xFF;
      }
    }

    const dstRow = y * width * 3;
    if (colorType === 2 && bitDepth === 8) {
      rgb.set(curRow.subarray(0, width * 3), dstRow);
    } else if (colorType === 6 && bitDepth === 8) {
      for (let x = 0; x < width; x++) {
        const s = x * 4, d = dstRow + x * 3;
        const alpha = curRow[s + 3] / 255;
        rgb[d]     = (curRow[s] * alpha + 255 * (1 - alpha) + 0.5) | 0;
        rgb[d + 1] = (curRow[s + 1] * alpha + 255 * (1 - alpha) + 0.5) | 0;
        rgb[d + 2] = (curRow[s + 2] * alpha + 255 * (1 - alpha) + 0.5) | 0;
      }
    } else if (colorType === 0 && bitDepth === 8) {
      for (let x = 0; x < width; x++) {
        const v = curRow[x], d = dstRow + x * 3;
        rgb[d] = rgb[d + 1] = rgb[d + 2] = v;
      }
    } else if (colorType === 4 && bitDepth === 8) {
      for (let x = 0; x < width; x++) {
        const v = curRow[x * 2], d = dstRow + x * 3;
        rgb[d] = rgb[d + 1] = rgb[d + 2] = v;
      }
    } else if (colorType === 3 && palette) {
      for (let x = 0; x < width; x++) {
        let idx = 0;
        if (bitDepth === 8) idx = curRow[x];
        else {
          const perByte = 8 / bitDepth;
          const shift = (perByte - 1 - (x % perByte)) * bitDepth;
          idx = (curRow[(x / perByte) | 0] >>> shift) & ((1 << bitDepth) - 1);
        }
        const p = idx * 3, d = dstRow + x * 3;
        rgb[d] = palette[p] || 0;
        rgb[d + 1] = palette[p + 1] || 0;
        rgb[d + 2] = palette[p + 2] || 0;
      }
    }
    prevRow.set(curRow);
  }

  return { width, height, rgb };
}

function zlibInflate_(buf, expectedSize) {
  let bytePos = 2;
  if (buf[1] & 0x20) bytePos += 4;
  let bitPos = 0;

  let out = new Uint8Array(expectedSize || (buf.length * 4));
  let outPos = 0;

  const ensureOut = need => {
    if (outPos + need <= out.length) return;
    let nextLen = out.length * 2;
    while (nextLen < outPos + need) nextLen *= 2;
    const grown = new Uint8Array(nextLen);
    grown.set(out);
    out = grown;
  };

  const peek15 = () =>
    (((buf[bytePos] | (buf[bytePos + 1] << 8) | (buf[bytePos + 2] << 16)) >>> bitPos) & 0x7FFF);

  const advanceBits = n => {
    const total = bitPos + n;
    bytePos += total >>> 3;
    bitPos = total & 7;
  };

  const readBits = n => {
    if (n === 0) return 0;
    const val = ((buf[bytePos] | (buf[bytePos + 1] << 8) | (buf[bytePos + 2] << 16)) >>> bitPos) & ((1 << n) - 1);
    advanceBits(n);
    return val;
  };

  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  let bfinal = 0;
  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);

    if (btype === 0) {
      if (bitPos !== 0) { bytePos++; bitPos = 0; }
      const len = buf[bytePos] | (buf[bytePos + 1] << 8);
      bytePos += 4;
      ensureOut(len);
      out.set(buf.subarray(bytePos, bytePos + len), outPos);
      outPos += len;
      bytePos += len;
      continue;
    }

    let litTable, distTable;
    if (btype === 1) {
      if (!zlibInflate_._fixedLit) {
        const ll = new Uint8Array(288);
        for (let i = 0; i <= 143; i++) ll[i] = 8;
        for (let i = 144; i <= 255; i++) ll[i] = 9;
        for (let i = 256; i <= 279; i++) ll[i] = 7;
        for (let i = 280; i <= 287; i++) ll[i] = 8;
        const dl = new Uint8Array(32);
        dl.fill(5);
        zlibInflate_._fixedLit = buildHuffmanTable_(ll);
        zlibInflate_._fixedDist = buildHuffmanTable_(dl);
      }
      litTable = zlibInflate_._fixedLit;
      distTable = zlibInflate_._fixedDist;
    } else {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const clLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) clLengths[CL_ORDER[i]] = readBits(3);
      const clTable = buildHuffmanTable_(clLengths);

      const allLengths = new Uint8Array(hlit + hdist);
      let idx = 0;
      while (idx < hlit + hdist) {
        const entry = clTable[peek15()];
        advanceBits(entry >>> 16);
        const sym = entry & 0xFFFF;
        if (sym < 16) {
          allLengths[idx++] = sym;
        } else if (sym === 16) {
          const rep = 3 + readBits(2);
          const prev = allLengths[idx - 1];
          for (let r = 0; r < rep; r++) allLengths[idx++] = prev;
        } else if (sym === 17) {
          idx += 3 + readBits(3);
        } else {
          idx += 11 + readBits(7);
        }
      }
      litTable = buildHuffmanTable_(allLengths.subarray(0, hlit));
      distTable = buildHuffmanTable_(allLengths.subarray(hlit));
    }

    while (true) {
      const entry = litTable[peek15()];
      advanceBits(entry >>> 16);
      const sym = entry & 0xFFFF;
      if (sym < 256) {
        if (outPos >= out.length) ensureOut(4096);
        out[outPos++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const lIdx = sym - 257;
        const length = LEN_BASE[lIdx] + readBits(LEN_EXTRA[lIdx]);
        const dEntry = distTable[peek15()];
        advanceBits(dEntry >>> 16);
        const dSym = dEntry & 0xFFFF;
        const dist = DIST_BASE[dSym] + readBits(DIST_EXTRA[dSym]);
        ensureOut(length);
        let src = outPos - dist;
        for (let k = 0; k < length; k++) {
          out[outPos++] = out[src++];
        }
      }
    }
  }

  return out.subarray(0, outPos);
}

function buildHuffmanTable_(lengths) {
  const MAX_BITS = 15;
  const blCount = new Int32Array(MAX_BITS + 1);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  const nextCode = new Int32Array(MAX_BITS + 1);
  let code = 0;
  for (let bits = 1; bits <= MAX_BITS; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const size = 1 << MAX_BITS;
  const table = new Int32Array(size);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (!len) continue;
    const c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b++) {
      rev = (rev << 1) | ((c >>> b) & 1);
    }
    const entry = (len << 16) | sym;
    const step = 1 << len;
    for (let idx = rev; idx < size; idx += step) {
      table[idx] = entry;
    }
  }
  return table;
}

function encodeRgbToImageBlob_(rgb, width, height, targetMime, outputFileName) {
  const rowLen = 1 + width * 3;
  const rawLen = height * rowLen;
  const raw = new Uint8Array(rawLen);

  for (let y = 0; y < height; y++) {
    const rawOffset = y * rowLen;
    raw[rawOffset] = 0;
    const srcOffset = y * width * 3;
    raw.set(rgb.subarray(srcOffset, srcOffset + width * 3), rawOffset + 1);
  }

  const blockSize = 65535;
  const numBlocks = Math.ceil(rawLen / blockSize) || 1;
  const zlibLen = 2 + rawLen + numBlocks * 5 + 4;
  const zlib = new Uint8Array(zlibLen);
  zlib[0] = 0x78;
  zlib[1] = 0x01;

  let zPos = 2;
  let rPos = 0;
  let s1 = 1, s2 = 0;

  for (let b = 0; b < numBlocks; b++) {
    const isLast = b === numBlocks - 1 ? 1 : 0;
    const len = Math.min(blockSize, rawLen - rPos);
    const nlen = (~len) & 0xFFFF;
    zlib[zPos++] = isLast;
    zlib[zPos++] = len & 0xFF;
    zlib[zPos++] = (len >>> 8) & 0xFF;
    zlib[zPos++] = nlen & 0xFF;
    zlib[zPos++] = (nlen >>> 8) & 0xFF;

    zlib.set(raw.subarray(rPos, rPos + len), zPos);
    zPos += len;

    let end = rPos + len;
    while (rPos < end) {
      const chunkEnd = Math.min(end, rPos + 5552);
      while (rPos < chunkEnd) {
        s1 += raw[rPos++];
        s2 += s1;
      }
      s1 %= 65521;
      s2 %= 65521;
    }
  }

  const adler = ((s2 << 16) | s1) >>> 0;
  writeU32BE_(zlib, zPos, adler);

  const pngLen = 8 + (12 + 13) + (12 + zlibLen) + 12;
  const png = new Uint8Array(pngLen);
  png.set([137, 80, 78, 71, 13, 10, 26, 10], 0);

  let p = 8;
  const ihdr = new Uint8Array(13);
  writeU32BE_(ihdr, 0, width);
  writeU32BE_(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  p = writePngChunk_(png, p, 'IHDR', ihdr);
  p = writePngChunk_(png, p, 'IDAT', zlib);
  writePngChunk_(png, p, 'IEND', new Uint8Array(0));

  const signedBytes = Array.from(new Int8Array(png.buffer, png.byteOffset, png.byteLength));
  const rawPngBlob = Utilities.newBlob(signedBytes, 'image/png', 'temp.png');
  const outBlob = rawPngBlob.getAs(targetMime);
  outBlob.setName(outputFileName);
  return outBlob;
}

function writeU32BE_(buf, pos, val) {
  buf[pos]     = (val >>> 24) & 0xFF;
  buf[pos + 1] = (val >>> 16) & 0xFF;
  buf[pos + 2] = (val >>> 8) & 0xFF;
  buf[pos + 3] = val & 0xFF;
}

function writePngChunk_(buf, pos, typeStr, data) {
  const len = data.length;
  writeU32BE_(buf, pos, len);
  buf[pos + 4] = typeStr.charCodeAt(0);
  buf[pos + 5] = typeStr.charCodeAt(1);
  buf[pos + 6] = typeStr.charCodeAt(2);
  buf[pos + 7] = typeStr.charCodeAt(3);
  if (len > 0) buf.set(data, pos + 8);
  const crc = crc32_(buf, pos + 4, 4 + len);
  writeU32BE_(buf, pos + 8 + len, crc);
  return pos + 12 + len;
}

function crc32_(buf, offset, length) {
  if (!crc32_._table) {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      t[n] = c >>> 0;
    }
    crc32_._table = t;
  }
  const table = crc32_._table;
  let c = 0xFFFFFFFF;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * ====================================================================
 *   十一、檔名與日期提取輔助工具
 * ====================================================================
 */

function isHeicOrUnsupported_(fileName, mimeType) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.heic') || lower.endsWith('.heif') ||
      mimeType === 'image/heic' || mimeType === 'image/heif') {
    return true;
  }
  return ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].indexOf(mimeType) === -1;
}

function buildOutputFileName_(originalName) {
  const dotIdx = originalName.lastIndexOf('.');
  const baseName = dotIdx !== -1 ? originalName.substring(0, dotIdx) : originalName;
  const ext = CONFIG.OUTPUT_FORMAT.toUpperCase() === 'PNG' ? '.png' : '.jpg';
  return `${baseName}${CONFIG.OUTPUT_SUFFIX}${ext}`;
}

function extractDateFromText_(folderName) {
  const info = classifyFolderByName_(folderName);
  return info.watermarkDate || '';
}