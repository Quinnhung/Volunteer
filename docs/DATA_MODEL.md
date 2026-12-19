# Firestore 資料模型（DATA_MODEL）

- 更新日期：2026-12-11（R46）
- 本文件寫的是目前實際使用的集合與欄位。變更經過見 [DECISIONS](DECISIONS.md)。

## 1. 設計原則

1. Firestore 是唯一正式資料來源；Google 試算表只是報表輸出。
2. LINE Login 的 OIDC `sub` 是使用者身分鍵，作為 users、volunteerApplications、volunteers、admins 的文件 ID；不用顯示名稱或 Email 識別使用者。
3. 志工申請、已核准志工與管理員權限分開保存。
4. 出席記在登記紀錄上，不另建集合。
5. 名額相關寫入一律在 transaction 中完成。
6. 照片檔案放在 Google Drive，Firestore 只保存中繼資料。
7. 前端不直接讀寫 Firestore（Security Rules 全部拒絕）；所有存取經由 Worker。
8. 時間一律存成 timestamp；畫面與報表以台灣時間（+08:00）顯示。

## 2. 集合一覽

| 集合 | 說明 |
|---|---|
| `users` | 登入過網站的帳號 |
| `volunteerApplications` | 志工申請與審核狀態 |
| `volunteers` | 已核准志工 |
| `admins` | 管理員與超級管理員 |
| `tasks` | 任務 |
| `shifts` | 班次（彈性時段任務的「時段」也是班次） |
| `registrations` | 登記、候補、取消與出席 |
| `announcements` | 公告 |
| `photoUploads` | 已上傳的照片與影片 |
| `photoDays`、`photoUserDays`、`photoUsers` | 照片清單用的摘要：每個活動日期、每位上傳者每個日期、每位上傳者的檔案數與大小（R35，可由 photoUploads 重建） |
| `photoStats` | 照片摘要的狀態（`summary`：版本與重建時間；不存在時下次打開清單會重建摘要，R35） |
| `driveFolders` | 日期子資料夾對照 |
| `driveUploadSessions` | 進行中的分段上傳工作階段 |
| `sessions` | 網站 Session |
| `system` | 初始化紀錄（bootstrap）、網站設定（siteSettings）、備份狀態（backupStatus，R24）、補登開關（serviceImport，R39）、志工編號的版本（volunteerCodeLock，R42） |
| `batchJobs` | 分批工作的進度（R37）：自動備份、手動備份、系統紀錄試算表、資料報表同步各一份；R40 年度封存進行中時一份；R47 志工執勤紀錄表匯出中時一份 |
| `serviceHistory` | 每位志工已封存年度的服務紀錄（R40，文件 ID＝LINE sub） |
| `archiveYears` | 每個已封存年度的摘要與封存檔連結（R40，文件 ID＝年份） |
| `privacyNotices` | 個資告知每個版本的全文 |
| `systemIntegrations` | 雲端硬碟連線（googleDrive）與試算表匯出狀態（googleSheetsExport；R47 志工執勤紀錄表的檔案 dutyRecordFiles） |
| `invites` | 一次性邀請連結（R32，只存連結的雜湊） |
| `issueReports` | 問題回報 |
| `issueReportLimits` | 問題回報次數計數 |
| `auditLogs` | 管理與敏感操作紀錄 |

## 3. 欄位

### 3.1 users/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | LINE ID Token 的 `sub` |
| displayName | string | LINE 顯示名稱，每次登入更新 |
| pictureUrl | string | LINE 頭像網址（可空） |
| createdAt | timestamp | 第一次登入時間 |
| lastLoginAt | timestamp | 最近登入時間 |
| inviteHash | string | 用志工邀請連結登入時，綁定的邀請文件 ID（R32，可選；送出申請時用來找邀請） |

新成員門禁關閉時（R32），不是成員又沒有可用邀請的人登入會被擋下，不會建立這份文件。

### 3.2 volunteerApplications/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | 申請者 LINE sub |
| displayName | string | 申請時的 LINE 顯示名稱 |
| realName | string | 真實姓名 |
| status | string | pending / approved / rejected / revoked（志工資格被註銷） |
| appliedAt | timestamp | 送出時間 |
| consentVersion | string | 申請者同意的個資告知版本（`YYYY-MM-DD-vN`；內建版本為 `2026-12-05-v2`，D-059） |
| consentedAt | timestamp | 勾選同意時間 |
| rejectedCount | number | 累計被拒次數 |
| lastRejectedAt | timestamp / null | 最近一次被拒時間 |
| reviewedAt | timestamp | 最近審核時間 |
| reviewedBy | string | 審核的管理員 LINE sub |
| reviewNote | string | 退回原因（選填；`status` 仍是 `rejected`，畫面稱「退回」，D-086） |
| revokedAt | timestamp | 志工資格被註銷的時間（可選） |
| revokedBy | string | 註銷者 LINE sub；自己取消時為本人（可選） |
| viaInvite | boolean | 用志工邀請連結送出、直接核准（R32，可選）；此時 reviewedBy 為產生連結的管理員、reviewNote 為「邀請連結」 |

每個 LINE 帳號一份申請文件。被拒或被註銷後可重新申請，覆寫為新的 pending 申請並保留 rejectedCount。

### 3.3 volunteers/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | LINE sub |
| realName | string | 真實姓名（管理員可修改） |
| displayName | string | LINE 顯示名稱 |
| volunteerCode | string | 志工編號（選填）：英文大寫、數字與減號，最多 12 字，不可重複；空字串或沒有欄位表示未設定 |
| status | string | active；suspended 只出現在舊資料 |
| approvedAt | timestamp | 核准時間 |
| approvedBy | string | 核准的管理員 LINE sub |
| suspendedAt / suspendedBy | timestamp / string | 舊的停權紀錄（可選） |
| restoredAt / restoredBy | timestamp / string | 舊的恢復紀錄（可選） |
| updatedAt | timestamp | 最近更新時間 |
| viaInvite | boolean | 用志工邀請連結加入（R32，可選）；approvedBy 為產生連結的管理員 |

核准時建立。「註銷志工資格」會刪除這份文件（志工編號一併刪除），該人不再列在名冊（D-046）。舊的 suspended 志工可在名冊「恢復」或「註銷志工資格」。

### 3.4 admins/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | LINE sub |
| role | string | super_admin / admin |
| status | string | active / disabled |
| title | string | 職稱（選填，最多 20 字；空字串顯示「管理員」） |
| grantedAt | timestamp | 授權時間 |
| grantedBy | string | 授權者 LINE sub；手動建立為 `manual-console` |
| revokedAt / revokedBy | timestamp / string | 停用時間與停用者 |
| updatedAt | timestamp | 更新時間 |
| viaInvite | boolean | 用管理員邀請連結成為管理員（R32，可選）；grantedBy 為產生連結的超級管理員 |

super_admin 只能在 Firebase 主控台建立或調整。admin 由 super_admin 在「系統設定」指定或停用，或由超級管理員的管理員邀請連結授予（停用過的會重新啟用）；停用時保留文件、status 改為 disabled。

### 3.5 tasks/{taskId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| title | string | 任務名稱 |
| description | string | 任務說明 |
| location | string | 地點 |
| status | string | draft / published / closed（畫面稱「已關閉封存」） |
| kind | string | fixed（固定班次）/ flexible（彈性時段）/ training（增能課程，R41）/ event（活動，R41）；沒有欄位視為 fixed；建立後不能變更（`KIND_LOCKED`）。fixed、flexible 是執勤（服務時數）；training、event 的班次和固定班次一樣（固定的開始與結束時間），出席分別記訓練時數、只記次數（D-082） |
| totalCapacity | number | 彈性時段：合計名額（總人次，1～5000） |
| minHours / maxHours | number | 彈性時段：執勤時數區間，1～8 整數小時 |
| publishedAt | timestamp | 發布時間 |
| copiedFrom | string | 複製來源任務 ID（可選） |
| firstShiftAt | timestamp / null | 關閉封存時寫入：第一個未取消班次的開始時間 |
| lastShiftEndAt | timestamp / null | 關閉封存時寫入：最後一個未取消班次的結束時間 |
| shiftCount | number | 關閉封存時寫入：未取消的班次數 |
| periodStoredAt | timestamp | 上面三個欄位的寫入時間 |
| imported | boolean | 補登建立的任務為 true（R39；R39-1 起建立時是 published，R39 版是 closed；期間欄位隨補登更新） |
| year | string | 補登的任務所屬年份（例如 "2026"，R39） |
| shiftsChangedAt | timestamp | 最後一次新增班次、彈性時段或修改開始時間的時間（R42，D-083）：寫入時以讀取任務時的更新時間為前置條件，同一任務的這些修改一次一個 |
| createdBy | string | 建立的管理員 LINE sub |
| createdAt / updatedAt | timestamp | 建立與更新時間 |

未封存任務的期間、是否已結束與待確認出席人數，每次列表時由班次與登記即時計算；封存的任務改用存在任務上的期間，不再查它的班次（D-051）。

同一個任務所有班次（含已取消）的開始時間要在同一年（台灣時間，R39，D-080）。補登的任務 ID 由年份與活動名稱計算（同一年同名＝同一個任務）。

### 3.6 shifts/{shiftId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| taskId | string | 所屬任務 |
| startAt | timestamp | 開始時間（整點或半點）；彈性時段為「最早可到」 |
| endAt | timestamp | 固定班次：開始時間＋最長時間長度（後端計算）；彈性時段：時段結束時間 |
| durationHours | number | 時間長度 1～8 整數小時；彈性時段＝任務的最少執勤時數 |
| durationMaxHours | number / null | 時間長度上限，區間時才有；彈性時段＝任務的最多執勤時數（與最少相同時為 null） |
| flexible | boolean | 彈性時段的時段為 true |
| capacity | number / null | 名額 1～500；彈性時段為時段人數上限，null 表示不限（只受合計名額限制） |
| registeredCount | number | 正式登記人數 |
| waitlistCount | number | 候補人數 |
| status | string | open / closed（停止登記）/ cancelled |
| signupOpensAt | timestamp / null | 開始登記時間（整點；null 表示發布後即可登記） |
| signupClosesAt | timestamp / null | 登記截止時間（整點；null 表示到班次開始） |
| location | string | 班次地點（可空） |
| note | string | 班次說明（可空） |
| createdBy | string | 建立者 LINE sub |
| createdAt / updatedAt | timestamp | 建立與更新時間；登記、取消、遞補、代排與改開始時間都會一起寫入（R42 起改開始時間也寫，管理員改彈性時段的時間時用來判斷登記是否剛變過，D-083；R43 起標出席也寫，班次改到別的年度時用來判斷出席是否剛變過，D-084） |

| imported | boolean | 補登建立的班次為 true（R39；ID 由任務、日期、開始時間計算） |

最早期建立的班次沒有 durationHours，由 startAt 與 endAt 換算（換算時不受 8 小時限制）。

### 3.7 registrations/{shiftId}__{lineSub}

文件 ID 固定，同一人同一班次只有一份。

| 欄位 | 型別 | 說明 |
|---|---|---|
| shiftId | string | 班次 ID |
| taskId | string | 任務 ID |
| volunteerSub | string | 志工 LINE sub |
| realName | string | 登記當下的姓名；畫面與報表優先顯示志工名冊的目前姓名（D-065） |
| status | string | active / waitlisted / cancelled |
| source | string | volunteer / admin（代排）/ import（補登，R39：建立時就是 active＋present＋服務時數） |
| startAt | timestamp | 彈性時段：志工選的開始時間；固定班次沒有此欄位 |
| registeredAt | timestamp | 登記時間 |
| waitlistedAt | timestamp | 加入候補時間（可選） |
| cancelledAt / cancelledBy | timestamp / string | 取消時間與取消者（可選） |
| managedBy | string | 遞補、代排、取消或改開始時間的管理員 LINE sub（可選） |
| overCapacity | boolean | 超級管理員在額滿時超額代排的登記為 true（可選；只供辨識與查詢，不影響計數；超額人數不另存，以 registeredCount 減名額計算，D-072） |
| attendance | string / null | present / absent（畫面「出席」「未出席」，R45 前稱「缺席」，D-086）；null 或沒有欄位表示未確認 |
| serviceHours | number / null | 只有 present 才有值，1～8 整數小時（舊資料可能是小數）。R41：增能課程任務的這一欄是**訓練時數**（統計時和服務時數分開）；活動任務的出席一律為 null（不記時數，D-082） |
| attendanceBy / attendanceAt | string / timestamp | 標記出席的管理員與時間 |
| presentYear | string / null | R43：出席時記下班次開始時間的台灣年度（例如 "2026"），志工名冊只查今年的出席（D-084）。不是出席就是 null；R43 之前的出席由志工名冊補上（班次已不存在的補空字串，不會被計入）；班次改到別的年度時一起改 |
| presentKind | string / null | R43：出席時記下任務類型（fixed／flexible／training／event），志工名冊依此分開統計（D-082、D-084）；任務類型建立後不能改 |
| changeNote | string | R57：管理員在志工登記後改了這個班次的日期／時間或地點："time"、"place" 或 "time,place"（D-098）。志工在網站或 LINE 看過一次就移除；沒有欄位＝沒有要提醒的 |
| changedAt / changeSeenAt | timestamp | R57：最後一次標記的時間／志工看過的時間 |
| updatedAt | timestamp | 更新時間 |

出席只能在班次開始後標記；登記被取消或改為候補時，attendance、serviceHours、attendanceBy、attendanceAt、presentYear、presentKind 一起清為 null。presentYear 只是查詢用的索引：志工名冊仍會確認「正式登記且出席」才計入。

彈性時段任務的已登記人次＝該任務所有未取消時段的 registeredCount 加總，不另存計數；登記、遞補、代排時在同一個交易讀取該任務所有時段來檢查合計名額（D-052）。

### 3.8 announcements/{announcementId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| title | string | 標題，最多 60 字 |
| body | string | 清理過的 HTML（可見文字最多 5000 字、HTML 最多 20000 字元）；舊資料為純文字 |
| format | string | html；沒有此欄位表示舊的純文字，讀取時轉成 HTML |
| audience | string | public（對外公開）/ volunteers（志工限定）；沒有欄位視為 volunteers |
| status | string | draft（草稿或已下架）/ published |
| pinned | boolean | 是否置頂 |
| publishedAt | timestamp / null | 第一次發布時間 |
| createdBy | string | 建立的管理員 LINE sub |
| createdAt / updatedAt | timestamp | 建立與更新時間 |

刪除為直接刪除文件。

### 3.9 photoUploads/{uploadId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| driveFileId | string | Google Drive 檔案 ID |
| fileName | string | Drive 上的檔名（已加識別碼，例如 IMG_1234_V012.JPG） |
| originalFileName | string | 上傳者裝置上的原始檔名 |
| mimeType | string | MIME type |
| kind | string | photo / video |
| sizeBytes | number | 檔案大小 |
| date | string | 活動日期 YYYY-MM-DD（決定日期資料夾） |
| folderId | string | 日期資料夾的 Drive ID |
| uploadedBy | string | 上傳者 LINE sub（不回傳前端） |
| uploaderName | string | 上傳當下的姓名 |
| uploaderCode | string | 上傳當下的識別碼（志工編號或 LINE sub 末 4 碼） |
| uploadedAt | timestamp | 上傳完成時間 |
| status | string | completed（上傳完成才建立） |

文件 ID 與 driveUploadSessions 的 uploadId 相同。不保存 OAuth Token 或公開下載連結。誤傳刪除時整份文件刪除（雲端檔案移到垃圾桶），刪除寫入 auditLogs（photo_delete）；清單回應不含 folderId 與 uploadedBy，管理員清單改為每個日期一個資料夾連結（D-070）。上傳完成與刪除時，同一個 commit 一起增減 3.9a 的摘要（R35）。

### 3.9a 照片摘要（R35，D-076）

上傳完成時（建立 photoUploads 的同一個 commit）以 Firestore 的遞增（increment）加 1，誤傳刪除時減 1，不需要先讀取。清單只讀這些摘要；點開某個日期才讀那天的 photoUploads。

| 集合／文件 ID | 欄位 | 說明 |
|---|---|---|
| `photoDays/{YYYY-MM-DD}` | date、count、bytes、videos、folderId、updatedAt | 該活動日期全部檔案的數量、總大小、影片數；folderId 為日期資料夾（管理員清單的「開啟雲端資料夾」） |
| `photoUserDays/{sub}_{YYYY-MM-DD}` | sub、date、count、bytes、videos、folderId、updatedAt、lastUploadAt | 某位上傳者在該日期的檔案（管理員選上傳者時的日期清單）；lastUploadAt（R49）是最近一次上傳完成的時間，只在上傳時寫入（刪除不改），「我上傳的檔案」用它選出 7 天內有上傳的日期 |
| `photoUsers/{sub}` | sub、name、code、count、bytes、videos、updatedAt | 某位上傳者的全部檔案；name、code 為最近一次上傳時的姓名與識別碼（管理員的上傳者選單） |
| `photoStats/summary` | version（目前 2；R49 起為 2，版本較舊時自動重建一次以補上 lastUploadAt）、builtAt、files | 摘要已建立的紀錄 |

- count 為 0（檔案都刪了）的摘要不顯示。
- **重建**：`photoStats/summary` 不存在（R35 以前上傳的檔案、清空封測資料、還原備份後）時，下一次打開照片清單會讀 photoUploads（最多 5,000 筆）重新計算三種摘要、刪除已經沒有檔案的摘要，最後寫入 `photoStats/summary`。要重算時刪除這份文件即可。
- 已知限制：重建正好和某個檔案上傳完成同時發生時，那個檔案可能少算一次；刪除 `photoStats/summary` 重建即可修正。
- 這四個集合不放進 JSON 備份（都可以由 photoUploads 重建）。
- 管理員選上傳者時用 LINE sub 的 SHA-256 前 16 碼當代號（`uploaderKey`），清單回應不含 LINE sub。

### 3.10 driveFolders/{date}

| 欄位 | 型別 | 說明 |
|---|---|---|
| folderId | string | 日期子資料夾 ID |
| parentFolderId | string | 上層資料夾 ID：R24 起為「照片」子資料夾；和目前「照片」不同（R24 以前建在主資料夾，或「照片」被刪除重建）時不再沿用，另建新的日期資料夾 |
| createdAt | timestamp | 建立時間 |

### 3.11 driveUploadSessions/{uploadId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| ownerSub | string | 上傳者 LINE sub；續傳與取消只限本人 |
| driveSessionUriEncrypted | string | 加密保存的 Drive 上傳工作階段網址 |
| fileName / originalFileName | string | Drive 檔名與原始檔名 |
| uploaderCode / uploaderName | string | 識別碼與姓名 |
| mimeType / kind | string | 類型 |
| date / folderId | string | 活動日期與日期資料夾 |
| totalBytes / uploadedBytes | number | 總大小與已確認上傳的位置 |
| driveFileId | string | 完成後的 Drive 檔案 ID |
| status | string | active / completed / cancelled / expired / failed |
| createdAt / updatedAt / completedAt | timestamp | 時間 |
| expiresAt | timestamp | 建立後 6 天過期 |

Drive 上傳工作階段網址視為敏感資料，只在 Worker 使用，不回傳前端、不寫入記錄。

### 3.12 sessions/{sessionHash}

| 欄位 | 型別 | 說明 |
|---|---|---|
| userSub | string | LINE sub |
| createdAt | timestamp | 建立時間 |
| expiresAt | timestamp | 絕對到期時間（建立後 30 天） |
| lastSeenAt | timestamp | 最近使用時間（每小時最多更新一次；閒置 14 天失效） |
| revokedAt | timestamp | 登出時間（可選） |

R46（D-088）起每週日 03:00 的自動備份同時刪除 expiresAt 早於 7 天前的 Session（每次最多 300 筆）。

瀏覽器 Cookie 存 32 bytes 隨機 Session ID（R36 起後面加「.」與 22 字簽章，D-077）；文件 ID 為 `HMAC-SHA256(SESSION_HASH_SECRET, "session:"+sessionId)`（只用 Session ID，不含簽章），不保存原始 Session ID（D-016）。

### 3.13 system/bootstrap

| 欄位 | 型別 | 說明 |
|---|---|---|
| completedAt | timestamp | 第一位超級管理員建立時間 |
| completedBySub | string | 建立者 LINE sub |

2026-12-03 在 Firebase 主控台手動建立；網站沒有重新初始化的途徑（D-017）。

### 3.13a system/siteSettings

網站設定（D-058、D-059）。只存和內建預設不同的欄位；沒有這份文件就全部用預設。

| 欄位 | 型別 | 說明 |
|---|---|---|
| siteName、subtitle、orgName、mark | string | 品牌：網站名稱、副標、單位名稱、標誌字 |
| lead、firstUse、f1Title～f3Title、f1Text～f3Text、footer | string | 首頁文字；subtitle、lead、firstUse、footer 存空字串代表「不顯示」 |
| phone、lineId、email | string | 公開的聯絡方式 |
| tabMine、tabOpen、tabPhotos、tabApply、tabTasks、tabRoster、tabNews、tabReports、tabSystem、tabSite | string | 分頁名稱 |
| groupVolunteer、groupAdmin、groupSuper | string | 群組名稱 |
| theme | string | 配色：harbor、terracotta、berry、graphite（森林綠為預設，不存） |
| updatedAt、updatedBy | timestamp、string | 上次儲存前四區的時間與超級管理員 LINE sub |
| privacyVersion、privacySeq、privacyHtml | string、number、string | 目前的個資告知版本、序號與 HTML（沒有時用內建版本） |
| privacyUpdatedAt、privacyUpdatedBy | timestamp、string | 上次修改個資告知的時間與人 |
| memberGate | string | 新成員門禁（R32）：`closed`＝只限成員與受邀者登入（畫面稱「僅限邀請」，D-086）；沒有這個欄位或 `open`＝開放（畫面稱「自由申請」）。公開給首頁（/api/public/site），不在網站設定表單裡 |
| memberGateUpdatedAt、memberGateUpdatedBy | timestamp、string | 上次切換門禁的時間與超級管理員 LINE sub |

欄位名稱、字數上限與預設值在 `src/siteConfig.ts`。上線前清空時保留（在 `system` 集合裡）。

### 3.13c system/backupStatus（R24）

| 欄位 | 型別 | 說明 |
|---|---|---|
| autoAt / autoOk / autoError | timestamp / boolean / string | 最近一次自動備份的時間、是否成功、失敗代碼（成功時為空字串） |
| autoSuccessAt / autoFile | timestamp / string | 最近一次成功的自動備份時間與檔名 |
| autoFiles | string | 保留中的自動備份檔清單（JSON 文字：檔名、建立時間、大小，最多 4 筆） |
| manualAt / manualOk / manualError / manualSuccessAt / manualFile / manualFiles / manualBy | | 手動備份的同一組欄位，另記操作的超級管理員 LINE sub |
| sheetId / sheetUrl / sheetSyncedAt / sheetSyncedBy | string / string / timestamp / string | 系統紀錄試算表與最近同步 |
| driveUsage / driveLimit / driveTrash / driveCheckedAt | integer / integer 或 null / integer / timestamp | R46（D-088）：每次備份存檔後讀到的雲端硬碟已用空間、總空間（沒有上限時為 null；組織共用空間時是整個組織的）、垃圾桶用量（位元組）與讀取時間；已用 90% 以上時提醒 |

自動與手動各自用 updateMask 只更新自己的欄位。這份文件不放進備份（D-064）。

### 3.13e system/serviceImport（R39）

補登服務紀錄的開關（D-080）。沒有這份文件＝關閉。

| 欄位 | 型別 | 說明 |
|---|---|---|
| enabled | boolean | true＝管理員在任務管理看得到補登工具 |
| updatedAt / updatedBy | timestamp / string | 最後開關的時間與超級管理員 LINE sub |

### 3.13h system/volunteerCodeLock（R42）

志工編號的版本文件（D-083）。每次在志工名冊設定或清除志工編號時一起寫入，以讀取時的更新時間為前置條件；兩位管理員同時把同一個編號給兩位志工時，後寫的會重讀並發現編號已被使用。第一次設定編號時建立。

| 欄位 | 型別 | 說明 |
|---|---|---|
| updatedAt | timestamp | 最後一次改編號的時間（不存人或編號） |

### 3.13i system/rosterIndex（R43）

R43 之前標的出席沒有 presentYear、presentKind。志工名冊重算時若這份文件不存在，就先替它們補上（每次最多 400 筆），全部補完時在同一次寫入裡建立這份文件，之後只查今年的出席（D-084）。「從備份補回資料」不補回這份文件；補回沒有這兩個欄位的出席時會刪除它，讓名冊重新補上（D-085）。

| 欄位 | 型別 | 說明 |
|---|---|---|
| version | number | 1 |
| doneAt | timestamp | 補完的時間 |

### 3.13d batchJobs/{name}（R37）

四份文件：`backupAuto`、`backupManual`、`systemLog`、`reportSheet`（D-078）；R40 起年度封存進行中時另有 `annualArchive`（D-081：年份、階段、KV 片段鍵名、讀到的位置、該年班次與任務的對照、每位志工的出席明細、待處理清單、封存檔連結、刪除進度）。

| 欄位 | 型別 | 說明 |
|---|---|---|
| state | string | 工作進度（JSON 文字）：工作代號、開始的人（LINE sub）與時間、讀到哪一類資料與最後一筆的文件 ID（或時間＋文件 ID）、已讀筆數；備份另記 KV 片段的鍵名與台灣日期（自動），系統紀錄與報表另記同步需要的名稱對照（姓名、志工編號、任務名稱）與累計時數 |
| updatedAt | timestamp | 最近一次更新 |

- 每一步以文件的 `updateTime` 為前置條件存回，兩個請求同時做同一步時只有一個算數（另一個回 409 `BUSY_TRY_AGAIN`）。
- 系統紀錄與報表的工作在完成或出錯時刪除；中途關閉頁面的留到下一次同步時被取代（1 小時後不能再繼續）。備份工作保留到下一次備份（只有鍵名與筆數）。
- 年度封存（R40）：第一段 6 小時內要做完、做完後 24 小時內要確認；確認後的第二段不會過期，做完才刪除，**進行中不要刪除**（含個人資料：姓名與出席明細，所以只有超級管理員能操作）。第二段的進度被刪除時，那一年不能重新產生（`ARCHIVE_STATE_MISSING`），要依封存檔處理。
- 不放進備份、不匯出到試算表；可以隨時刪除（進行中的備份或同步要重新開始）。
- R47 起匯出志工執勤紀錄表時另有 `dutyRecord`（D-089）：期間、選項、讀到的班次位置，以及讀到的出席（姓名、志工編號、任務名稱、日期與時數，以短陣列存）。寫完試算表或出錯時刪除；同時只有一份（重新開始會取代），1 小時後不能再繼續。含姓名，所以和其他工作一樣只在後端讀寫。

### 3.13f serviceHistory/{lineSub}（R40）

一位志工已封存年度的服務紀錄（D-081）。年度封存確認後寫入；沒有封存過的人沒有這份文件。

| 欄位 | 型別 | 說明 |
|---|---|---|
| years | string | JSON 文字：`[{ "year": "2025", "count": 出席次數, "hours": 時數, "items": [["2025-12-31", "任務名稱", 時數], …] }, …]`，年份由新到舊、每年的明細由新到舊；只有出席的班次。R41（D-082）：count、hours 只算執勤；另有 trainingCount、trainingHours（增能課程）、eventCount（活動），沒有時省略；明細的第 4 個值是類型 "training"／"event"（執勤省略），活動的時數為 0。R41 以前封存的年份沒有這些欄位，全部視為執勤 |
| updatedAt | timestamp | 最後寫入時間 |

- 同一年再寫一次會整年取代（封存中途重做不會重複）。
- 志工打開「歷年服務紀錄」時讀自己的一份（`GET /api/shifts/history`）；管理員在名冊「排班」讀（`GET /api/admin/volunteers/{sub}/history`）。
- 個資刪除時一併刪除（操作手冊第 12 節）。

### 3.13g archiveYears/{year}（R40）

一個已封存年度給管理員看的摘要（D-081）。確認封存時寫入（status archiving），刪除完成後改為 done。

| 欄位 | 型別 | 說明 |
|---|---|---|
| year | string | 年份 |
| status | string | archiving（刪除中）／done（完成） |
| summary | string | JSON 文字：`{ year, counts, tasks: [{ title, kind, location, first, last, shifts, people, times, hours, attendees: [[姓名, 次數, 時數], …] }], photoDays: [[日期, 檔案數, 資料夾網址], …] }`；kind 是任務類型的中文（R41），增能課程的 hours 是訓練時數、活動為 0 |
| tasks / shifts / present / hours / people / photos / auditLogs | number | 筆數（列表用，不讀 summary）。present 是所有類型的出席人次，hours 只算執勤的服務時數 |
| trainingHours / events | number | R41：增能課程的訓練時數、活動的出席人次 |
| jsonUrl / sheetUrl | string | 雲端硬碟「年度封存」裡的 JSON 檔與試算表 |
| archivedAt / doneAt | timestamp | 確認封存、完成的時間 |

- 所有管理員可讀（`GET /api/admin/archive`、`GET /api/admin/archive/years/{year}`，看一年只讀這一份）。
- summary 裡有出席者的姓名；個資刪除時把姓名改為「（已刪除）」。

### 3.13b privacyNotices/{version}

| 欄位 | 型別 | 說明 |
|---|---|---|
| version | string | 版本（同文件 ID，例如 `2026-12-06-v3`） |
| seq | number | 序號 |
| html | string | 告知全文（已清理的 HTML） |
| createdAt、createdBy | timestamp、string | 建立時間與超級管理員 LINE sub；內建版本為 `built-in` |
| builtIn | boolean | 是否為程式內建的版本 |

只新增、不修改或刪除；上線前清空時保留。

### 3.14 systemIntegrations/googleDrive

| 欄位 | 型別 | 說明 |
|---|---|---|
| status | string | connected / reauth_required |
| connectedEmail | string | 已連線的帳號（超級管理員的 Google 帳號） |
| scope | string | 授權範圍 |
| refreshTokenEncrypted | string | AES-256-GCM 加密的 Refresh Token，格式 `v1.<iv>.<密文>` |
| folderId / folderName | string | 主資料夾與連線時的名稱（本站為「Volunteer Flow Sync 照片」；R24 起新建的主資料夾用網站名稱）。網站用 ID 找資料夾，手動改名不影響 |
| photosFolderId / reportsFolderId / backupFolderId | string | R24：「照片」「報表」「系統紀錄與備份」子資料夾 ID；第一次用到時建立，被刪除時重建（D-063） |
| archiveFolderId | string | R40：「年度封存」子資料夾 ID；第一次年度封存時建立 |
| connectedAt / connectedBySub | timestamp / string | 連線時間與操作者 |
| updatedAt | timestamp | 更新時間（可選） |

### 3.15 systemIntegrations/googleSheetsExport

| 欄位 | 型別 | 說明 |
|---|---|---|
| spreadsheetId | string | 試算表的 Drive 檔案 ID |
| url | string | 試算表網址 |
| lastSyncedAt | timestamp | 最近同步時間 |
| lastSyncedBy | string | 最近同步的管理員 LINE sub |

試算表在「報表」子資料夾（R24 起；原本在主資料夾的會在下次同步時搬進去）；被移到垃圾桶時，下次同步會重新建立並更新這份文件。R37 起開始同步時就記下 spreadsheetId 與 url（中途停止也不會在下次另建一份），lastSyncedAt／lastSyncedBy 在全部寫完時更新。

### 3.15b systemIntegrations/dutyRecordFiles（R47）

志工月／年執勤紀錄表（D-089）的試算表檔案。每一份表一組欄位，`<鍵>` 是 `m2026_09`（2026 年 9 月）或 `y2026`（2026 年度）：

| 欄位 | 型別 | 說明 |
|---|---|---|
| `<鍵>_id` | string | 試算表的 Drive 檔案 ID |
| `<鍵>_url` | string | 試算表網址 |
| `<鍵>_at` | timestamp | 最近匯出時間 |

- 只有檔案編號與時間，不含個人資料；表格內容在雲端硬碟「報表」資料夾的試算表（檔名＝表標題）。
- 檔案被刪除或移到垃圾桶時，下次匯出建立新的並更新欄位。和其他 systemIntegrations 一樣不放進備份；刪掉這份文件只會讓下次匯出建立新的檔案。

### 3.15a systemIntegrations/lineMessaging（R26）

| 欄位 | 型別 | 說明 |
|---|---|---|
| groupId | string | 綁定的 LINE 群組 ID；解除綁定時刪除 |
| groupStatus | string | bound（已綁定）／left（機器人已離開群組）／unbound（已解除） |
| boundAt / boundBySub | timestamp / string | 綁定時間與傳 `/綁定群組` 的超級管理員 LINE sub |
| groupLeftAt / unboundAt | timestamp | 機器人離開群組、解除綁定的時間 |
| lastEventAt / lastReplyAt / lastReplyOk | timestamp / timestamp / boolean | 最近一次需要回覆的事件、成功回覆的時間、是否成功 |

Channel secret 與 access token 不在這裡（只在 Cloudflare 祕密）。這份文件和其他 systemIntegrations 一樣不放進備份。

### 3.15b invites/{hash}（R32）

一次性邀請連結（D-073）。文件 ID 是連結隨機碼的 SHA-256（64 個十六進位字元）；隨機碼本身不存。R36 起隨機碼為「32 字亂數（24 位元組）＋.＋22 字簽章」，雜湊的是整串（D-077）；R36 以前的隨機碼沒有簽章，未使用的已失效。

| 欄位 | 型別 | 說明 |
|---|---|---|
| role | string | volunteer / admin |
| title | string | 管理員職稱（管理員邀請，選填，最多 20 字） |
| note | string | 對象備註（選填，最多 30 字，例如姓名） |
| status | string | active（未使用）/ bound（志工邀請已綁定登入的人，待送出申請）/ used / revoked；active 超過 expiresAt 即視為過期 |
| createdBy、createdAt | string、timestamp | 產生的管理員 LINE sub 與時間 |
| expiresAt | timestamp | 到期時間（產生後 24、48 或 72 小時）；綁定後不再過期 |
| boundSub、boundAt | string、timestamp | 志工邀請綁定的 LINE sub 與時間 |
| usedBy、usedAt | string、timestamp | 使用的人（管理員：登入時；志工：送出申請時）與時間 |
| revokedBy、revokedAt | string、timestamp | 撤銷者與時間 |

清單讀整個集合（不加條件），在 Worker 內排序與篩選（未完成的，與最近 30 天結束的）。不放進 JSON 備份與系統紀錄試算表；上線前清空時可一併刪除。

### 3.16 issueReports/{reportId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| category | string | login / shift / photo / ui / other |
| message | string | 內容，5～2000 字 |
| contact | string | 聯絡方式（選填，100 字以內） |
| page | string | 送出時的頁面 |
| userAgent | string | 瀏覽器資訊（最多 300 字） |
| status | string | new / done |
| reporterSub | string / null | 已登入時為 LINE sub（不回傳前端） |
| reporterName | string | 已登入時的姓名或 LINE 名稱 |
| createdAt | timestamp | 送出時間 |
| handledAt / handledBy | timestamp / string | 標記已處理的時間與超級管理員（可選） |

不保存網路位址。只有超級管理員可讀、改狀態與刪除。

### 3.17 issueReportLimits/{key}

| 欄位 | 型別 | 說明 |
|---|---|---|
| windowStart | string | 目前計數的整點開始時間（ISO 文字；只用於每個位址的文件） |
| count | number | 該時段或當天已送出的筆數 |
| updatedAt | timestamp | 更新時間 |

文件 ID 為網路位址的 HMAC 雜湊（每小時最多 5 筆）或 `day-YYYY-MM-DD`（全站每天最多 200 筆，台灣日期）。

### 3.18 auditLogs/{logId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| action | string | 操作類型（清單見 [SECURITY](SECURITY.md) 第 8 節） |
| actorSub | string | 操作者 LINE sub |
| target | string | 操作對象（文件路徑或 ID；部分操作才有） |
| targetSub | string | 操作對象的 LINE sub（部分操作才有） |
| targetName | string | 補充說明（可選）：photo_delete 記檔名與活動日期（紀錄已刪除）；registration_assign_over 記超額幾人（例如「班次超額 1 人」）；邀請連結的操作記角色與對象（例如「志工：王小明」「管理員（活動組長）」） |
| createdAt | timestamp | 操作時間 |

不記錄真實姓名、Token、完整個資或照片內容。目前沒有查閱介面，需要時在 Firebase 主控台查看。

## 4. 查詢與索引

所有查詢只用單一欄位條件或不加條件，排序與篩選在 Worker 內完成；Firestore 自動建立的單欄位索引即可，不需要複合索引。

- shifts：endAt（大於等於現在）、taskId（含 `taskId IN`，每次最多 30 個任務）
- registrations：volunteerSub、shiftId、taskId（含 IN）、attendance（= present，R43 起只在補 presentYear 時用）、presentYear（= 今年，R43 志工名冊）；R36：volunteerSub＋shiftId IN（每次 30 個班次，我的班表與 LINE 我的班表；等號與 IN 可合併單欄位索引，萬一要求複合索引就改回只用 volunteerSub 再篩選）
- tasks：status IN（draft、published）；status＝closed 只在任務管理選「已關閉封存」或「全部」時讀（R36）
- volunteers：status、volunteerCode（檢查重複）
- announcements：status（= published）
- photoUploads（R35）：date（管理員看某一天）；date＋uploadedBy 兩個等號條件（我上傳的檔案的某一天；Firestore 可合併單欄位索引，萬一要求複合索引就改為只用 date 再在 Worker 篩選）；只讀列表需要的欄位
- photoUserDays：sub（我的日期、管理員選上傳者）；photoDays、photoUsers：不加條件（每個日期、每位上傳者各一份，數量小）
- 「我上傳的檔案」（R49）：photoUserDays 依 sub 讀出後在 Worker 選 lastUploadAt 在 7 天內的日期（最多 10 個），每個日期用 date＋uploadedBy 兩個等號條件讀檔案，再在 Worker 篩出 uploadedAt 在 7 天內的；不用 uploadedAt 的範圍條件（會要求複合索引）
- issueReports：不加條件
- privacyNotices：不加條件（最多 100 筆，在 Worker 內依序號排序）
- invites：不加條件（R32）；受邀志工送出申請時由 users 的 inviteHash 直接讀邀請文件，不用查詢
- 志工名冊讀整個 volunteers 集合；出席統計 R43 起只查 presentYear＝今年的登記（不再讀班次與任務；R40～R42 是讀所有出席登記、今年的班次與它們的任務）；照片摘要重建時讀整個 photoUploads 與三種摘要集合（只在 photoStats/summary 不存在時）
- R37 分批讀取（D-078，`runQueryPage`：依一個欄位排序再加 `__name__` 同方向排序，游標為「欄位值＋文件」，同一時間的很多筆不會漏或重複；單欄位索引即可）：
  - 備份與系統紀錄試算表：各集合依 `__name__` 每頁 500 筆；auditLogs 依 createdAt（大於等於 12 個月前）由新到舊、每頁 500 筆
  - 報表同步：shifts 依 startAt 每頁 60 筆，再以 registrations 的 shiftId IN（每次 30 個班次）讀它們的登記；photoUploads 依 uploadedAt 每頁 500 筆；tasks、volunteers 在開始時讀一次（只讀需要的欄位）；LINE 名稱以 users 批次讀取（每次 300 個）
- R40 年度封存（D-081；都是單一欄位的範圍條件，單欄位索引即可）：shifts 依 startAt 在那一年的範圍、每頁 300 筆；shifts 的 taskId IN（檢查跨年）；registrations 的 shiftId IN；photoUploads、photoDays、photoUserDays 依 date（文字）在那一年的範圍；auditLogs 依 createdAt 在那一年的範圍；刪除時同樣的條件每次 450 筆。志工名冊的出席／時數改為只讀今年：shifts 的 startAt 在今年範圍（只讀 taskId）＋ attendance＝present 的登記（R43 改為 presentYear＝今年，見上）。資料報表的年度列表：archiveYears 不加條件（只讀筆數欄位），以及 shifts 依 startAt 最早的一筆（判斷可封存的年份）

日後若需要多欄位條件或排序，再依 Firestore 錯誤訊息建立複合索引。照片清單已改為讀摘要與單一日期（R35）；報表同步、備份、系統紀錄改為分批（R37）；名冊等其他整個集合的讀取見 ROADMAP 第 2 節。

## 5. 交易與一致性

- 登記：同一個交易確認志工啟用、任務已發布、班次開放且在登記時間內、名額與是否已登記，再建立或更新登記並更新班次計數；交易衝突自動重試最多 4 次，仍失敗回 `503 BUSY_TRY_AGAIN`。
- 取消：同一個交易確認是本人（或管理員）、期限，更新狀態並扣回計數；重複取消不會重複釋出名額。
- 候補與遞補：加入候補只增加 waitlistCount；遞補須有空位，並在同一個交易把 waitlistCount 減 1、registeredCount 加 1。有人取消時不自動遞補。
- 代排：與登記相同的名額檢查，記錄來源與管理員。
- 彈性時段：登記、遞補、代排在同一個交易讀取該任務所有時段，合計名額與時段上限都要有空位。
- 管理員的修改（審核、名冊、註銷、問題回報）以 Firestore `updateTime` 作為前置條件，避免同時操作互相覆寫。
- 班次改到別的年度（R43）：先讀班次、再讀這班的出席登記，交易裡班次的更新時間不同就整個重讀（標出席會寫班次），沒變才把班次與這些登記的 presentYear 一起寫入（D-084）。
- 邀請連結（R32）：登入時綁定或使用邀請、授予管理員，與建立登入狀態在同一次寫入，邀請文件以 `updateTime` 為前置條件；兩人同時用同一個連結時只有一人成功，另一人重新讀取後再判斷一次。受邀志工送出申請時，申請、志工、邀請改為已使用與操作紀錄在同一次寫入。

## 6. 保存與刪除

- 個人資料在網站營運期間保存，停止使用網站時全部刪除（D-055）。
- 封測資料在正式上線前清空一次，範圍與步驟見 [操作手冊](OPERATIONS.md)（D-054）。`system`（含網站設定）與 `privacyNotices` 保留。
- 網站沒有刪除個人資料的功能；個別刪除要求由專案擁有者依操作手冊處理。
- R40 起每年 1 月由超級管理員做年度封存：前一年的任務、班次、登記、照片上傳紀錄（含摘要）與操作紀錄存成雲端硬碟「年度封存」的 JSON 檔與試算表後從網站刪除；網站只留每位志工的歷年服務紀錄（serviceHistory）與年度摘要（archiveYears）。照片檔案不刪除（D-081）。
- R24 起每週日凌晨 3 點自動備份成 JSON（另可手動備份），存在超級管理員雲端硬碟的「系統紀錄與備份」資料夾，自動、手動各保留最近 4 份（D-064）。R37 起分批讀取（週日 03:00～03:58 每 2 分鐘一批，D-078）。不含 sessions、systemIntegrations、issueReportLimits、driveUploadSessions、invites（R32）、batchJobs（R37）、照片摘要（R35）與 POC 測試集合。R44 起超級管理員可用備份檔補回資料庫沒有的文件（只新增，不修改、不刪除現有文件；D-085，操作手冊第 26 節）。

## 7. Workers KV（快取，不是資料來源）

R23 起 Worker 用 Cloudflare Workers KV（命名空間 `volunteer-flow-sync-cache`，綁定 `VFS_CACHE`）放可以重新取得的資料；Firestore 仍是唯一正式資料來源，KV 清空不會遺失任何資料（D-062）。

| 鍵 | 內容 | 到期 |
|---|---|---|
| `gtoken:v1:{雜湊}` | Firestore 服務帳號的存取權杖與到期時間（雜湊來自服務帳號與金鑰 ID） | 比 Google 的到期早約 10 分鐘 |
| `drive-token:v1` | Google Drive 的存取權杖與到期時間 | 同上 |
| `public:site:v1` | `/api/public/site` 的顯示設定（已補上預設值） | 網站設定儲存時寫入、不到期；沒有時補一小時 |
| `public:news:v1` | `/api/public/announcements` 的對外公告清單 | 公告有變動時寫入、不到期；沒有時補一小時 |
| `roster-totals:v2` | 志工名冊每位志工今年的出席統計：`{ "LINE sub 的 SHA-256 前 16 碼": [執勤次數, 服務時數, 增能課程次數, 訓練時數, 活動次數] }`，不含 LINE sub 與姓名（R36，D-077；R41 依類型改為 5 個數字並換鍵名，舊的 `roster-totals:v1` 不再讀，到期自然消失，D-082） | 10 分鐘；管理員標出席或取消登記時刪除（R43 起重算只查今年的出席，D-084） |
| `backup:v1:{工作}:{序號}:{亂數}` | 分批備份的一段（備份檔中間的原始文字，UTF-8 位元組；含個人資料），最後一步依序接成一個檔案上傳（R37，D-078） | 2 小時 |
| `archive:v1:{工作}:{序號}:{亂數}` | 年度封存檔的一段（同上，含個人資料；R40，D-081） | 8 小時 |
| `watermark:folders:v1` | 照片加浮水印最近一次向 Apps Script 讀到的日期資料夾（ID、名稱、顯示路徑），`/api/admin/watermark/run` 只接受其中的 ID（R50，D-092） | 10 分鐘 |
| `thumbs:v1:{雜湊}:{YYYY-MM-DD}` | 一位上傳者在一個活動日期的照片小縮圖：`{ "上傳紀錄編號": "data:image/jpeg;base64,…" }`（240 像素，每張最多 40,000 字元，最多 200 張；R51 起也包含從雲端硬碟補抓到的 JPEG 小預覽與影片封面）；雜湊為 LINE sub 的 SHA-256 前 16 碼，鍵與內容都不含 LINE sub（R49，D-091） | 7 天（每次加入時重算）；本人或管理員刪除檔案時移除那一張 |
