/**
 * Apps Script 從 GitHub 更新自己（R59，D-100）
 *
 * 程式只在 repo（https://github.com/Quinnhung/Volunteer 的 tools/gas/）維護，這個檔案讓 Apps Script 專案把 repo 的版本帶進來：
 *   1. checkRepoUpdate   讀 GitHub main 上的檔案，和這個專案目前的程式逐一比對，在「執行記錄」列出差異。只讀，不改任何東西。
 *   2. applyRepoUpdate   你看過記錄、確認沒問題後執行：先把目前的程式存成一個版本（備份），再換成剛剛檢查的那一版；
 *                        網頁應用程式（照片加浮水印）會把原本的部署更新到新版本（網址不變）。
 *   3. restoreLastBackup 換回上一次 applyRepoUpdate 前的備份（程式與網頁應用程式部署）。
 *
 * 全程在你的 Google 帳號裡執行：只「讀」GitHub 的公開檔案，不需要也不會把任何 Google 權限交給 GitHub。
 * 需要：script.google.com/home/usersettings 的「Google Apps Script API」開啟；指令碼屬性 SYNC_PROJECT（VFS_Jpgwm 或 VFS_Health）；
 *       照片加浮水印另外要 SYNC_DEPLOYMENT_ID（網頁應用程式的部署作業 ID）。
 * 哪些檔案屬於哪個專案寫在 repo 的 tools/gas/sync-manifest.json（R60 前在 gas/）。專案裡不在清單上的檔案，更新時會移除（記錄會先列出；備份版本裡還有）。
 *
 * 這個檔案在兩個專案裡同一份內容（照片加浮水印裡叫 VFS_Jpgwm_RepoSync，健康檢查裡叫 RepoSync）。請改 repo，不要在編輯器修改。
 */

const REPO_SYNC = {
  REPO: 'Quinnhung/Volunteer',
  BRANCH: 'main',
  MANIFEST_PATH: 'tools/gas/sync-manifest.json', // R60：從 gas/ 搬來
  SCRIPT_API: 'https://script.googleapis.com/v1/projects/',
  CHECK_VALID_HOURS: 24,
  SAMPLE_LINES: 12
};

/** 1. 檢查：列出 repo 與這個專案的差異（不修改任何東西） */
function checkRepoUpdate() {
  const r = repoSyncCompare_(null);
  repoSyncReport_(r);
  const props = PropertiesService.getScriptProperties();
  if (r.changes.length === 0) {
    props.deleteProperty('SYNC_CHECKED');
    return;
  }
  props.setProperty('SYNC_CHECKED', JSON.stringify({ ref: r.ref, digest: r.digest, at: Date.now() }));
  console.log('→ 確認沒問題後，從上方選單選「applyRepoUpdate」再按「執行」，就會更新成這一版。');
}

/** 2. 套用：先備份目前的程式，再換成 checkRepoUpdate 檢查過的那一版 */
function applyRepoUpdate() {
  const props = PropertiesService.getScriptProperties();
  const checked = JSON.parse(props.getProperty('SYNC_CHECKED') || 'null');
  if (!checked || Date.now() - checked.at > REPO_SYNC.CHECK_VALID_HOURS * 3600 * 1000) {
    throw new Error('請先執行 checkRepoUpdate，看過差異後再執行 applyRepoUpdate（檢查結果 ' + REPO_SYNC.CHECK_VALID_HOURS + ' 小時內有效）。');
  }
  const r = repoSyncCompare_(checked.ref);
  if (r.digest !== checked.digest) {
    props.deleteProperty('SYNC_CHECKED');
    throw new Error('GitHub 上的內容和剛才檢查的不一樣（檢查之後又有新的修改）。沒有更新任何東西，請重新執行 checkRepoUpdate。');
  }
  if (r.changes.length === 0) {
    props.deleteProperty('SYNC_CHECKED');
    console.log('已經和 repo 相同，不用更新。');
    return;
  }
  const project = r.project;
  const stamp = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm');
  const backup = repoSyncApi_('post', 'versions', { description: 'RepoSync 更新前備份 ' + stamp });
  props.setProperty('SYNC_LAST_BACKUP', String(backup.versionNumber));
  console.log('已備份目前的程式：版本 ' + backup.versionNumber);
  repoSyncApi_('put', 'content', { files: r.wanted });
  console.log('✓ 已更新 ' + r.changes.length + ' 項：' + r.changes.map(function (c) { return c.name + '（' + c.label + '）'; }).join('、'));
  if (project.webapp) {
    const v = repoSyncDeploy_('RepoSync ' + repoSyncShort_(r.ref) + ' ' + stamp);
    if (v) console.log('✓ 網頁應用程式已改用版本 ' + v + '（網址不變）');
  }
  props.deleteProperty('SYNC_CHECKED');
  props.setProperty('SYNC_LAST_APPLIED', JSON.stringify({ ref: r.ref, at: Date.now(), backup: backup.versionNumber }));
  if (r.changes.some(function (c) { return c.name === 'appsscript'; })) {
    console.log('⚠ appsscript.json（權限設定）有改：請再執行一次 checkRepoUpdate，畫面要求授權時按「允許」。' +
      (project.webapp ? '授權前網頁應用程式可能無法使用。' : ''));
  }
  console.log('完成。要退回時執行 restoreLastBackup（會換回版本 ' + backup.versionNumber + '）。');
}

/** 3. 退回：換回上一次 applyRepoUpdate 前的備份 */
function restoreLastBackup() {
  const props = PropertiesService.getScriptProperties();
  const v = Number(props.getProperty('SYNC_LAST_BACKUP') || '0');
  if (!v) throw new Error('沒有備份紀錄（還沒執行過 applyRepoUpdate）。');
  const old = repoSyncApi_('get', 'content?versionNumber=' + v);
  repoSyncApi_('put', 'content', { files: (old.files || []).map(repoSyncPlainFile_) });
  console.log('✓ 程式已換回版本 ' + v + ' 的內容');
  const project = repoSyncProject_(repoSyncManifest_(REPO_SYNC.BRANCH)).project;
  if (project.webapp) {
    const id = repoSyncDeploymentId_();
    if (id) {
      repoSyncPointDeployment_(id, v, 'RepoSync 退回版本 ' + v);
      console.log('✓ 網頁應用程式已改回版本 ' + v);
    }
  }
}

/** 網頁應用程式的部署改用目前的程式（建立新版本，網址不變）。applyRepoUpdate 會自動做；設好 SYNC_DEPLOYMENT_ID 前更新過時用這個補做 */
function updateWebAppDeployment() {
  const v = repoSyncDeploy_('RepoSync 手動 ' + Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm'));
  if (v) console.log('✓ 網頁應用程式已改用版本 ' + v + '（網址不變）');
}

// ---------------------------------------------------------------- 內部用

/** 讀 repo 與專案、比對；ref＝要讀的 commit（null：讀 main 最新的 commit） */
function repoSyncCompare_(ref) {
  let commit = null;
  if (!ref) {
    commit = repoSyncLatestCommit_();
    ref = commit ? commit.sha : REPO_SYNC.BRANCH;
  }
  const picked = repoSyncProject_(repoSyncManifest_(ref));
  const project = picked.project;
  const wanted = [{ name: 'appsscript', type: 'JSON', source: repoSyncRaw_(ref, project.manifest) }];
  JSON.parse(wanted[0].source); // repo 的 appsscript.json 必須是正確的 JSON
  project.files.forEach(function (f) { wanted.push({ name: f.name, type: 'SERVER_JS', source: repoSyncRaw_(ref, f.path) }); });
  const current = repoSyncApi_('get', 'content').files || [];
  const byName = {};
  current.forEach(function (f) { byName[f.name] = f; });
  const changes = [];
  wanted.forEach(function (w) {
    const now = byName[w.name];
    if (!now) changes.push({ name: w.name, label: '新增', before: '', after: w.source });
    else if (!repoSyncSame_(now, w)) changes.push({ name: w.name, label: '修改', before: now.source || '', after: w.source });
  });
  current.forEach(function (f) {
    if (!wanted.some(function (w) { return w.name === f.name; })) changes.push({ name: f.name, label: '移除', before: f.source || '', after: '' });
  });
  return { ref: ref, commit: commit, key: picked.key, project: project, wanted: wanted, changes: changes, digest: repoSyncDigest_(wanted) };
}

function repoSyncSame_(now, want) {
  if (now.type !== want.type) return false;
  if (want.type === 'JSON') {
    try { return repoSyncCanonical_(JSON.parse(now.source)) === repoSyncCanonical_(JSON.parse(want.source)); } catch (e) { return false; }
  }
  return repoSyncNormalize_(now.source) === repoSyncNormalize_(want.source);
}
function repoSyncNormalize_(text) { return String(text || '').replace(/\r\n/g, '\n').replace(/\s+$/, ''); }
function repoSyncCanonical_(v) {
  if (Array.isArray(v)) return '[' + v.map(repoSyncCanonical_).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + repoSyncCanonical_(v[k]); }).join(',') + '}';
  return JSON.stringify(v);
}
function repoSyncDigest_(files) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(files), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
function repoSyncPlainFile_(f) { return { name: f.name, type: f.type, source: f.source }; }
function repoSyncShort_(ref) { return /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref; }

/** 記錄：commit、每個檔案的差異與前幾行 */
function repoSyncReport_(r) {
  const head = r.commit
    ? 'repo：' + REPO_SYNC.REPO + ' ' + REPO_SYNC.BRANCH + ' 最新 commit ' + r.commit.sha.slice(0, 7) + '（' + r.commit.date + '）「' + r.commit.message + '」'
    : 'repo：' + REPO_SYNC.REPO + ' ' + REPO_SYNC.BRANCH + '（讀不到 commit 資訊，可能是 GitHub 暫時限制查詢次數；內容照樣讀得到）';
  console.log('專案：' + r.project.title + '（' + r.key + '）\n' + head);
  if (r.changes.length === 0) { console.log('✓ 和 repo 完全相同，不用更新。'); return; }
  console.log('有 ' + r.changes.length + ' 項不同：');
  r.changes.forEach(function (c) { console.log(repoSyncDiffText_(c)); });
}

/** 一個檔案的差異：去掉前後相同的行，列出中間不同的部分（最多 SAMPLE_LINES 行） */
function repoSyncDiffText_(c) {
  const a = repoSyncNormalize_(c.before).split('\n'), b = repoSyncNormalize_(c.after).split('\n');
  if (c.label === '新增') return '【' + c.name + '】新增（' + b.length + ' 行）';
  if (c.label === '移除') return '【' + c.name + '】將移除（目前 ' + a.length + ' 行；repo 沒有這個檔案。備份版本裡仍會保留）';
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1, endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  const removed = a.slice(start, endA + 1), added = b.slice(start, endB + 1);
  const out = ['【' + c.name + '】修改：第 ' + (start + 1) + ' 行起，刪除 ' + removed.length + ' 行、加入 ' + added.length + ' 行（目前 ' + a.length + ' 行 → ' + b.length + ' 行）'];
  const sample = removed.map(function (l) { return '  - ' + l; }).concat(added.map(function (l) { return '  + ' + l; }));
  out.push(sample.slice(0, REPO_SYNC.SAMPLE_LINES).join('\n'));
  if (sample.length > REPO_SYNC.SAMPLE_LINES) out.push('  …（還有 ' + (sample.length - REPO_SYNC.SAMPLE_LINES) + ' 行，完整差異請看 GitHub）');
  return out.join('\n');
}

function repoSyncLatestCommit_() {
  try {
    const res = UrlFetchApp.fetch('https://api.github.com/repos/' + REPO_SYNC.REPO + '/commits/' + REPO_SYNC.BRANCH, {
      muteHttpExceptions: true, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'VFS-RepoSync' }
    });
    if (res.getResponseCode() !== 200) return null;
    const j = JSON.parse(res.getContentText());
    if (!/^[0-9a-f]{40}$/.test(j.sha || '')) return null;
    const when = j.commit && j.commit.committer && j.commit.committer.date ? new Date(j.commit.committer.date) : null;
    return {
      sha: j.sha,
      date: when ? Utilities.formatDate(when, 'Asia/Taipei', 'yyyy/MM/dd HH:mm') : '',
      message: String((j.commit && j.commit.message) || '').split('\n')[0].slice(0, 80)
    };
  } catch (e) {
    return null;
  }
}

function repoSyncRaw_(ref, path) {
  if (!/^tools\/gas\/[A-Za-z0-9_\-./]+$/.test(path) || path.indexOf('..') >= 0) throw new Error('清單裡的路徑不合規定：' + path);
  const url = 'https://raw.githubusercontent.com/' + REPO_SYNC.REPO + '/' + ref + '/' + path;
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { 'Cache-Control': 'no-cache' } });
  if (res.getResponseCode() !== 200) throw new Error('讀不到 GitHub 上的 ' + path + '（回應 ' + res.getResponseCode() + '）');
  return res.getContentText('UTF-8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function repoSyncManifest_(ref) {
  const m = JSON.parse(repoSyncRaw_(ref, REPO_SYNC.MANIFEST_PATH));
  if (!m || !m.projects) throw new Error(REPO_SYNC.MANIFEST_PATH + ' 格式不對');
  return m;
}

/** 這個專案在清單上的設定（指令碼屬性 SYNC_PROJECT） */
function repoSyncProject_(manifest) {
  const key = (PropertiesService.getScriptProperties().getProperty('SYNC_PROJECT') || '').trim();
  const keys = Object.keys(manifest.projects);
  if (!key || !manifest.projects[key]) {
    throw new Error('請在「專案設定 → 指令碼屬性」新增 SYNC_PROJECT，值是 ' + keys.join(' 或 ') + '（照片加浮水印用 VFS_Jpgwm，健康檢查用 VFS_Health）。');
  }
  const p = manifest.projects[key];
  const names = {};
  (p.files || []).forEach(function (f) {
    if (!/^[A-Za-z0-9_\-]+$/.test(f.name || '') || f.name === 'appsscript' || names[f.name]) throw new Error('清單裡的檔名不合規定：' + f.name);
    names[f.name] = true;
  });
  if (!(p.files || []).length) throw new Error('清單裡 ' + key + ' 沒有檔案');
  return { key: key, project: p };
}

function repoSyncDeploymentId_() {
  return (PropertiesService.getScriptProperties().getProperty('SYNC_DEPLOYMENT_ID') || '').trim();
}

/** 建立新版本並讓網頁應用程式的部署使用它；沒有部署 ID 時提醒並回傳 0 */
function repoSyncDeploy_(description) {
  const id = repoSyncDeploymentId_();
  if (!id) {
    console.log('⚠ 網頁應用程式還在用舊版本：請在指令碼屬性新增 SYNC_DEPLOYMENT_ID（部署 → 管理部署作業 → 部署作業 ID），再執行 updateWebAppDeployment。');
    return 0;
  }
  const version = repoSyncApi_('post', 'versions', { description: description });
  repoSyncPointDeployment_(id, version.versionNumber, description);
  return version.versionNumber;
}
function repoSyncPointDeployment_(deploymentId, versionNumber, description) {
  repoSyncApi_('put', 'deployments/' + encodeURIComponent(deploymentId), {
    deploymentConfig: { scriptId: ScriptApp.getScriptId(), versionNumber: versionNumber, manifestFileName: 'appsscript', description: description }
  });
}

/** 呼叫 Apps Script API（這個專案自己），錯誤時說明怎麼處理 */
function repoSyncApi_(method, path, body) {
  const options = {
    method: method, muteHttpExceptions: true, contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  };
  if (body) options.payload = JSON.stringify(body);
  const res = UrlFetchApp.fetch(REPO_SYNC.SCRIPT_API + ScriptApp.getScriptId() + '/' + path, options);
  const code = res.getResponseCode();
  const text = res.getContentText();
  if (code >= 200 && code < 300) return text ? JSON.parse(text) : {};
  let msg = text;
  try { msg = JSON.parse(text).error.message || text; } catch (e) { /* 原文 */ }
  if (/has not enabled the Apps Script API|User has not enabled/i.test(msg)) {
    throw new Error('請先打開 https://script.google.com/home/usersettings ，把「Google Apps Script API」設為開啟，過幾分鐘再試。');
  }
  if (/has not been used in project|is disabled|SERVICE_DISABLED/i.test(msg)) {
    throw new Error('這個 Apps Script 專案的 Google Cloud 專案沒有啟用 Apps Script API。請依 tools/gas/README.md「三、從 repo 更新」的「如果出現『尚未啟用 Apps Script API』」處理。（原始訊息：' + msg.slice(0, 200) + '）');
  }
  if (code === 403 && /insufficient|scope/i.test(msg)) {
    throw new Error('權限不足：請確認 appsscript.json 有 script.projects' + (path.indexOf('deployments') === 0 ? '、script.deployments' : '') + ' 權限，並重新執行 checkRepoUpdate 授權。（' + msg.slice(0, 200) + '）');
  }
  throw new Error('Apps Script API 回應 ' + code + '：' + msg.slice(0, 300));
}
