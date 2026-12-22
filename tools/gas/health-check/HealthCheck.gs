/**
 * 網站健康檢查（R57，D-098）
 *
 * ⚠ 這是「另一個」Apps Script 專案的程式，不要貼進「照片加浮水印」那個專案。
 *    設定步驟見 tools/gas/README.md 的「網站健康檢查」一節，或 docs/OPERATIONS.md 34.5。
 *
 * 做的事：每小時（觸發條件）讀一次網站：
 *   1. https://網站網址/api/health  → 要回 200，內容有 "status":"ok"（確認 Worker 在運作）
 *   2. https://網站網址/            → 要回 200，內容有 <div id="root">（確認網頁本身打得開）
 * 連續 2 次不正常才寄信（避免一次網路不穩就通知）；一直沒恢復時每 12 小時再提醒一次；恢復時寄「已恢復」。
 * 信由這個 Google 帳號直接寄出（MailApp），不經過網站。只讀網站、不讀資料庫，不占 Firestore 與 KV 額度。
 *
 * 網站網址與收件人寫在「指令碼屬性」（repo 是公開的，這裡不寫）：
 *   HEALTH_SITE_URL  例如 https://volunteer.example.org（最後不要斜線）
 *   HEALTH_MAIL_TO   收件人，多位用半形逗號分開
 */

var HEALTH_FAIL_LIMIT = 2;            // 連續幾次不正常才寄信
var HEALTH_REMIND_HOURS = 12;         // 還沒恢復時，隔多久再提醒一次
var HEALTH_TIMEOUT_NOTE = '（Apps Script 讀網頁最多等約 60 秒）';

/** 觸發條件要選的函式：檢查一次，必要時寄信。 */
function checkSiteHealth() {
  var props = PropertiesService.getScriptProperties();
  var site = healthSiteUrl_(props);
  var problems = healthProblems_(site);
  var now = new Date();
  var fails = Number(props.getProperty('HEALTH_FAILS') || '0');

  if (problems.length === 0) {
    if (props.getProperty('HEALTH_ALERTED') === 'yes') {
      var since = props.getProperty('HEALTH_DOWN_SINCE') || '';
      healthMail_(props, '【志工網站】已恢復正常',
        '網站已恢復正常。\n\n' +
        '檢查時間：' + healthTime_(now) + '\n' +
        (since ? '開始不正常：' + healthTime_(new Date(since)) + '\n' : '') +
        '網址：' + site + '\n');
    }
    props.deleteProperty('HEALTH_FAILS');
    props.deleteProperty('HEALTH_DOWN_SINCE');
    props.deleteProperty('HEALTH_ALERTED');
    props.deleteProperty('HEALTH_LAST_MAIL');
    console.log('正常：' + site);
    return;
  }

  fails += 1;
  props.setProperty('HEALTH_FAILS', String(fails));
  if (!props.getProperty('HEALTH_DOWN_SINCE')) props.setProperty('HEALTH_DOWN_SINCE', now.toISOString());
  console.log('不正常（連續第 ' + fails + ' 次）：' + problems.join('；'));
  if (fails < HEALTH_FAIL_LIMIT) return;

  var lastMail = Number(props.getProperty('HEALTH_LAST_MAIL') || '0');
  var firstAlert = props.getProperty('HEALTH_ALERTED') !== 'yes';
  if (!firstAlert && now.getTime() - lastMail < HEALTH_REMIND_HOURS * 3600 * 1000) return;

  healthMail_(props, firstAlert ? '【志工網站】連不上或不正常，請檢查' : '【志工網站】仍未恢復，請檢查',
    '網站健康檢查連續 ' + fails + ' 次不正常。\n\n' +
    '檢查時間：' + healthTime_(now) + '\n' +
    '開始不正常：' + healthTime_(new Date(props.getProperty('HEALTH_DOWN_SINCE'))) + '\n' +
    '網址：' + site + '\n\n' +
    '看到的狀況：\n- ' + problems.join('\n- ') + '\n\n' +
    '建議先做：\n' +
    '1. 用手機或電腦打開網站看看（換一個網路再試一次）。\n' +
    '2. Cloudflare → Workers & Pages → 這個 Worker →「部署」看最近一次是否失敗；必要時把上一版設回目前版本（docs/OPERATIONS.md 34.4）。\n' +
    '3. Cloudflare 狀態頁 https://www.cloudflarestatus.com/ 是否有事故。\n\n' +
    '恢復後會再寄一封「已恢復」。沒恢復的話每 ' + HEALTH_REMIND_HOURS + ' 小時提醒一次。');
  props.setProperty('HEALTH_ALERTED', 'yes');
  props.setProperty('HEALTH_LAST_MAIL', String(now.getTime()));
}

/** 設定好指令碼屬性後手動執行一次：寄一封測試信，並顯示這次檢查的結果（不改變計數）。 */
function testHealthCheckMail() {
  var props = PropertiesService.getScriptProperties();
  var site = healthSiteUrl_(props);
  var problems = healthProblems_(site);
  healthMail_(props, '【志工網站】健康檢查測試信',
    '這是測試信，收到代表寄信設定正確。\n\n' +
    '網址：' + site + '\n' +
    '這次檢查：' + (problems.length ? '不正常 → ' + problems.join('；') : '正常') + '\n' +
    '時間：' + healthTime_(new Date()) + '\n');
  console.log('已寄出測試信。這次檢查：' + (problems.length ? problems.join('；') : '正常'));
}

/** 不想在「觸發條件」頁面手動新增時可執行這個：建立每小時一次的觸發條件（已存在就不重複建立）。 */
function setupHealthCheckTrigger() {
  var exists = ScriptApp.getProjectTriggers().some(function (trigger) {
    return trigger.getHandlerFunction() === 'checkSiteHealth';
  });
  if (exists) { console.log('已經有 checkSiteHealth 的觸發條件，沒有再建立。'); return; }
  ScriptApp.newTrigger('checkSiteHealth').timeBased().everyHours(1).create();
  console.log('已建立：每小時執行 checkSiteHealth。');
}

// ---------------------------------------------------------------- 內部用

function healthSiteUrl_(props) {
  var site = String(props.getProperty('HEALTH_SITE_URL') || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+$/.test(site)) {
    throw new Error('請在「專案設定 → 指令碼屬性」設定 HEALTH_SITE_URL，例如 https://volunteer.example.org（https 開頭、最後不要斜線）');
  }
  return site;
}

/** 回傳看到的問題（空的代表正常）。 */
function healthProblems_(site) {
  var problems = [];
  var api = healthFetch_(site + '/api/health');
  if (api.error) problems.push('/api/health 讀不到：' + api.error);
  else if (api.code !== 200) problems.push('/api/health 回應碼 ' + api.code + '（正常是 200）');
  else if (api.text.indexOf('"status":"ok"') < 0) problems.push('/api/health 內容不對（沒有 "status":"ok"）');

  var page = healthFetch_(site + '/');
  if (page.error) problems.push('首頁讀不到：' + page.error);
  else if (page.code !== 200) problems.push('首頁回應碼 ' + page.code + '（正常是 200）');
  else if (page.text.indexOf('id="root"') < 0) problems.push('首頁內容不對（不是網站的頁面）');
  return problems;
}

function healthFetch_(url) {
  try {
    var response = UrlFetchApp.fetch(url, {
      method: 'get', muteHttpExceptions: true, followRedirects: true,
      headers: { 'Cache-Control': 'no-cache' },
    });
    return { code: response.getResponseCode(), text: response.getContentText().slice(0, 20000) };
  } catch (error) {
    // 連線逾時、網址打不開等
    return { error: String(error && error.message ? error.message : error).slice(0, 200) + HEALTH_TIMEOUT_NOTE };
  }
}

function healthMail_(props, subject, body) {
  var to = String(props.getProperty('HEALTH_MAIL_TO') || '').trim();
  if (!to) throw new Error('請在「專案設定 → 指令碼屬性」設定 HEALTH_MAIL_TO（收件人 Email，多位用半形逗號分開）');
  MailApp.sendEmail({ to: to, subject: subject, body: body + '\n\n—— 這封信由 Google Apps Script「網站健康檢查」自動寄出。' });
}

function healthTime_(date) {
  return Utilities.formatDate(date, 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
}
