# Firestore 資料模型（DATA_MODEL）

- 版本：V1.0 規劃
- 更新日期：2026-12-02
- 狀態：Draft；欄位可在 Phase 0 / Phase 1 依實際流程調整

## 1. 設計原則

1. Firestore 是唯一正式資料來源。
2. LINE Login 的 OIDC `sub` 是使用者身分鍵；不得使用顯示名稱或 email 作為唯一識別。
3. 志工申請、核准後志工資料及管理員權限分開管理。
4. 報名與出勤分開保存。
5. 排班名額使用 transaction 維持一致。
6. 照片實體檔案放 Google Drive，Firestore 僅保存中繼資料。
7. 敏感憑證只由後端讀取；不可讓前端直接查詢整合設定或 Session 集合。

## 2. Collection 概覽

| Collection | 說明 |
|---|---|
| `users` | 曾經 LINE Login 的系統使用者基本資料 |
| `volunteerApplications` | 志工自行提交的申請與審核狀態 |
| `volunteers` | 已核准志工資料 |
| `admins` | 管理員身分與管理權限 |
| `tasks` | 活動或志工任務 |
| `shifts` | 任務中的日期／時段／名額 |
| `registrations` | 志工班次登記、取消、候補與出勤紀錄 |
| `attendance` | 不建立；出勤記在 `registrations`（見 3.7、3.8、D-033） |
| `announcements` | 網站公告 |
| `photoUploads` | Google Drive 照片與影片索引 |
| `driveFolders` | Google Drive 日期子資料夾對照 |
| `sessions` | 後端網站 Session |
| `system` | 系統初始化及全域狀態文件 |
| `driveUploadSessions` | 後端管理的 Drive Resumable Upload 工作階段 |
| `systemIntegrations` | 加密的外部服務授權資料（googleDrive）與試算表匯出狀態（googleSheetsExport） |
| `issueReports` | 頁尾「問題回報」送出的內容（R17） |
| `issueReportLimits` | 問題回報的次數計數（R17，防濫用） |
| `auditLogs` | 管理及敏感操作紀錄 |

## 3. 文件建議欄位

以下為建議欄位，不代表每個欄位都已經由使用者確認。

### 3.1 users/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | LINE Login ID Token 的 `sub` |
| displayName | string | LINE 顯示名稱或使用者確認名稱 |
| pictureUrl | string | LINE 頭像 URL（可選） |
| createdAt | timestamp | 首次建立時間 |
| lastLoginAt | timestamp | 最近登入時間 |
| profileUpdatedAt | timestamp | 資料更新時間 |

### 3.2 volunteerApplications/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | 申請者 LINE 身分鍵 |
| displayName | string | LINE 顯示名稱 |
| realName | string | 申請者真實姓名 |
| status | string | pending / approved / rejected / revoked（R18：志工資格被註銷） |
| appliedAt | timestamp | 申請時間 |
| consentVersion | string | 個資告知同意版本 |
| consentedAt | timestamp | 勾選同意時間 |
| rejectedCount | number | 累計被拒絕次數 |
| lastRejectedAt | timestamp / null | 最近一次拒絕時間 |
| reviewedAt | timestamp | 最近審核時間（審核後） |
| reviewedBy | string | 審核管理員 LINE sub（僅管理用途） |
| reviewNote | string | 審核備註（注意個資） |
| revokedAt | timestamp | 志工資格被註銷的時間（R18，可選） |
| revokedBy | string | 註銷的管理員 LINE sub，自己取消時是本人（R18，可選） |

每個 LINE 身分保留一份申請文件；被拒後可重新申請，覆寫為新的 pending 申請並保留 rejectedCount。R18 起志工資格被註銷時改為 revoked，也可以重新申請（D-046）。

### 3.3 volunteers/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | LINE 身分鍵 |
| realName | string | 志工真實姓名 |
| displayName | string | LINE 顯示名稱 |
| volunteerCode | string | 志工編號（選填，R14）：管理員在志工名冊設定，英文大寫、數字與減號最多 12 字，不可重複；空字串或沒有欄位表示未設定，照片檔名改用 LINE sub 末 4 碼 |
| status | string | active / suspended |
| approvedAt | timestamp | 核准時間 |
| approvedBy | string | 核准管理員 |
| suspendedAt | timestamp | 停權時間（R13，可選） |
| suspendedBy | string | 停權的管理員 LINE sub（R13，可選） |
| restoredAt | timestamp | 恢復時間（R13，可選） |
| restoredBy | string | 恢復的管理員 LINE sub（R13，可選） |
| updatedAt | timestamp | 最近更新時間 |

僅核准後建立或啟用此文件。待審核申請不能當作有效志工。R18 起「註銷志工資格」會刪除此文件（志工編號一併刪除），該人不再列在志工名冊；suspended 只剩 R13～R17 的舊資料（D-046）。

### 3.4 admins/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | 管理員 LINE 身分鍵 |
| role | string | super_admin / admin |
| status | string | active / disabled |
| title | string | 職稱（選填，最多 20 字，只由 super_admin 設定；只影響顯示，空字串表示顯示「管理員」）|
| grantedAt | timestamp | 授權時間 |
| grantedBy | string | 授權者 LINE sub；手動建立者為 `manual-console` |
| revokedAt | timestamp | 停用時間 |
| revokedBy | string | 停用者 LINE sub |
| updatedAt | timestamp | 更新時間 |

super_admin 只能在 Firebase 主控台建立或調整。一般管理員（admin）由 super_admin 在網站「管理員設定」指定或停用；停用時保留文件並將 status 改為 disabled。super_admin 可替一般管理員設定職稱，職稱不影響權限。

### 3.5 tasks/{taskId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| title | string | 任務名稱 |
| description | string | 任務說明 |
| location | string | 地點 |
| status | string | draft / published / closed（draft 志工看不到；closed 在畫面上稱「已關閉封存」，R19） |
| publishedAt | timestamp | 發布時間 |
| createdBy | string | 管理員 LINE sub |
| copiedFrom | string | 複製來源任務 ID，可選 |
| createdAt / updatedAt | timestamp | 建立及更新時間 |
| firstShiftAt | timestamp / null | 第一個未取消班次的開始時間（R19，只在關閉封存時寫入） |
| lastShiftEndAt | timestamp / null | 最後一個未取消班次的結束時間（R19，只在關閉封存時寫入） |
| shiftCount | number | 未取消的班次數（R19，只在關閉封存時寫入） |
| periodStoredAt | timestamp | 上面三個欄位的寫入時間（R19） |
| kind | string | fixed（固定班次）／flexible（彈性時段）（R20；沒有欄位視為 fixed，建立後不能變更） |
| totalCapacity | number | 彈性時段：合計名額＝整段期間的總人次（R20） |
| minHours / maxHours | number | 彈性時段：每位志工的值勤時數區間，1～8 整數小時（R20；修改時複製到每個時段的 durationHours／durationMaxHours） |

R19 起任務列表顯示任務期間、是否已結束與待確認出勤人數：未封存的任務每次由班次即時計算；關閉封存時把期間存在任務上，之後不再查它的班次（R19 之前已關閉的任務第一次列出時補存）。見 D-051。

### 3.6 shifts/{shiftId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| taskId | string | 所屬任務 |
| startAt | timestamp | 開始時間（整點或半點）|
| endAt | timestamp | 開始時間＋最長時間長度（由後端計算）；彈性時段為時段結束時間 |
| durationHours | number | 時間長度，1～8 整數小時（R20 前為 1～24）；彈性時段＝任務的最少值勤時數 |
| durationMaxHours | number | 時間長度上限，區間時才有，否則為 null；彈性時段＝任務的最多值勤時數（與最少相同時為 null） |
| capacity | number / null | 名額上限；彈性時段為時段人數上限，null 表示不限（只受任務合計名額限制） |
| flexible | boolean | 彈性時段的時段（R20）：startAt＝最早可到、endAt＝結束，志工自選開始時間 |
| registeredCount | number | 正式報名人數（status active） |
| status | string | open / closed / cancelled |
| signupOpensAt | timestamp | 開放報名時間（可選，整點；留空則不限制） |
| signupClosesAt | timestamp | 報名截止時間（可選，整點；留空則不限制） |
| waitlistCount | number | 候補人數 |
| location | string | 班次地點，可留空 |
| note | string | 班次說明，例如集合時間 |
| createdBy | string | 建立者 LINE sub |
| createdAt / updatedAt | timestamp | 建立及更新時間 |

R11 之前建立的班次沒有 durationHours／durationMaxHours，由 startAt 與 endAt 換算。

### 3.7 registrations/{shiftId}__{lineSub}

建議使用可重現的文件 ID，避免同一志工對同一班次產生重複報名。

| 欄位 | 型別 | 說明 |
|---|---|---|
| shiftId | string | 班次 ID |
| taskId | string | 任務 ID |
| volunteerSub | string | 志工 LINE sub |
| realName | string | 報名當下的志工姓名 |
| status | string | active / waitlisted / cancelled |
| source | string | volunteer / admin |
| registeredAt | timestamp | 報名時間 |
| cancelledAt | timestamp | 取消時間（可選） |
| waitlistedAt | timestamp | 加入候補時間，可選 |
| cancelledBy | string | 取消者 LINE sub，可選 |
| updatedAt | timestamp | 更新時間 |
| managedBy | string | 遞補、代排或取消的管理員 LINE sub（可選） |
| attendance | string | 出勤（R13）：present / absent；null 或沒有欄位表示未確認 |
| serviceHours | number | 服務時數（R13）：只有 present 才有值；R20 起為 1～8 整數小時（之前可為 0.5～24 的小數，舊資料照原值保存）；其他情況為 null |
| startAt | timestamp | 彈性時段：志工選的開始時間（R20；整點或半點，在最早可到～結束減最少時數之間）；固定班次沒有此欄位 |
| attendanceBy | string | 標記出勤的管理員 LINE sub（R13） |
| attendanceAt | timestamp | 標記出勤時間（R13） |

出勤只能在班次開始後標記；登記被取消或改為候補時，attendance、serviceHours、attendanceBy、attendanceAt 一起清為 null（D-033）。

R20 彈性時段：任務的已登記人次＝該任務所有未取消時段的 registeredCount 加總，不另存計數；登記、遞補、代排時在同一個交易讀取該任務所有時段（每個彈性時段任務最多 300 個時段）來檢查合計名額（D-052）。

### 3.8 attendance（不建立）

原規劃的 attendance 集合不建立。R13 起出勤與服務時數直接記在 registrations 文件（見 3.7、D-033），由管理員在班次開始後人工標記，不因登記成功而自動視為出勤。

### 3.9 announcements/{announcementId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| title | string | 標題，最多 60 字 |
| body | string | 內容。R17 起為清理過的 HTML（可見文字最多 5000 字、HTML 最多 20000 字元）；R17 之前為純文字 |
| format | string | html（R17 起）；沒有此欄位表示舊的純文字內容，讀取時轉成 HTML |
| audience | string | public（對外公開，首頁也看得到）/ volunteers（志工限定）；沒有此欄位視為 volunteers（R17） |
| status | string | draft（草稿或已下架）/ published |
| pinned | boolean | 是否置頂 |
| publishedAt | timestamp | 第一次發布時間；草稿為 null |
| createdBy | string | 建立的管理員 LINE sub |
| createdAt | timestamp | 建立時間 |
| updatedAt | timestamp | 更新時間 |

已核准志工與管理員可讀 published 公告（置頂在前、其餘最新在前，最多 50 則）；audience 為 public 的 published 公告也提供給未登入首頁（最多 10 則）。HTML 在存檔與讀取時都經白名單清理（D-044）。刪除為直接刪除文件（D-036）。

### 3.10 photoUploads/{photoId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| driveFileId | string | Google Drive File ID |
| fileName | string | Drive 上的檔名（已加識別碼，例如 IMG_1234_V012.JPG，D-038） |
| originalFileName | string | 上傳者電腦或手機上的原始檔名（R14） |
| mimeType | string | MIME type |
| kind | string | photo / video |
| sizeBytes | number | 檔案大小 |
| date | string | 活動日期 YYYY-MM-DD（決定日期資料夾） |
| folderId | string | 日期資料夾的 Drive ID |
| uploadedBy | string | 上傳者 LINE sub（不回傳給前端） |
| uploaderName | string | 上傳當下的姓名（R14） |
| uploaderCode | string | 上傳當下的識別碼：志工編號或 LINE sub 末 4 碼（R14） |
| uploadedAt | timestamp | 上傳完成時間 |
| status | string | completed（上傳完成才建立此文件） |

文件 ID 與 driveUploadSessions 的 uploadId 相同。原規劃的 taskId、shiftId、visibility 未使用；照片只依活動日期分資料夾。上傳清單的搜尋與篩選在 Worker 處理（D-041）。

不得將 Google OAuth Access Token、Refresh Token 或未受控的公開下載連結寫入此文件。

### 3.11 sessions/{sessionHash}

| 欄位 | 型別 | 說明 |
|---|---|---|
| userSub | string | LINE sub |
| createdAt | timestamp | Session 建立時間 |
| expiresAt | timestamp | 絕對到期時間（建立後 30 天） |
| lastSeenAt | timestamp | 最近使用時間，每小時最多更新一次 |
| revokedAt | timestamp | 撤銷時間（可選） |
| userAgentHash | string | 可選的風險偵測資訊 |

瀏覽器 Cookie 使用 32 bytes 隨機 Session ID；Firestore 文件 ID 為 `HMAC-SHA256(SESSION_HASH_SECRET, "session:"+sessionId)`，不保存原始 Session ID。Session 閒置 14 天即失效。TTL 僅作為清理機制，API 仍須自行檢查 expiresAt、lastSeenAt 與 revokedAt。

### 3.12 driveUploadSessions/{uploadId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| ownerSub | string | 上傳者 LINE sub；續傳與取消只限本人 |
| driveSessionUriEncrypted | string | 加密保存的 Drive Session URI |
| fileName | string | Drive 上的檔名（已加識別碼） |
| originalFileName | string | 原始檔名（R14） |
| uploaderCode | string | 識別碼（R14） |
| uploaderName | string | 上傳者姓名（R14） |
| mimeType | string | MIME type |
| kind | string | photo / video |
| date | string | 活動日期 YYYY-MM-DD |
| folderId | string | 日期資料夾的 Drive ID |
| totalBytes | number | 總大小 |
| uploadedBytes | number | 已確認上傳位置 |
| driveFileId | string | 完成後的 Drive File ID |
| createdAt | timestamp | 建立時間 |
| updatedAt | timestamp | 更新時間 |
| completedAt | timestamp | 完成時間 |
| expiresAt | timestamp | 工作階段到期時間（建立後 6 天） |
| status | string | active / completed / cancelled / expired / failed |

Drive Session URI 視為敏感資料，只能由 Worker 存取，禁止回傳前端或寫入一般 Log。

### 3.13 systemIntegrations/googleDrive

| 欄位 | 型別 | 說明 |
|---|---|---|
| status | string | connected / reauth_required |
| connectedEmail | string | 已連線帳號（小寫） |
| scope | string | Token 回應的 scope 字串 |
| refreshTokenEncrypted | string | 加密 Refresh Token，格式 `v1.<iv>.<密文>` |
| folderId | string | Drive 專用資料夾 ID |
| folderName | string | 資料夾名稱 |
| connectedAt | timestamp | 連線時間 |
| connectedBySub | string | 連線操作者 LINE sub |
| updatedAt | timestamp | 最近更新時間（可選） |

保存 Google Drive 連線狀態及經加密的 OAuth Refresh Token。加密金鑰由 Cloudflare Secret 提供；不得把明文 Token 提交 GitHub。

### 3.14 auditLogs/{logId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| action | string | 操作類型 |
| actorSub | string | 操作者 LINE sub |
| targetSub | string | 操作目標 LINE sub |
| createdAt | timestamp | 操作時間 |

記錄操作者、操作類型、目標文件、時間、結果及必要的修改摘要。避免記錄密碼、Token、完整個資或照片內容。


### 3.15 system/bootstrap

| 欄位 | 型別 | 說明 |
|---|---|---|
| completedAt | timestamp | 第一次超級管理員初始化完成時間 |
| completedBySub | string | 執行初始化者的 LINE sub |

第一位 super_admin 初始化的完成紀錄，2026-12-03 由專案擁有者在 Firebase 主控台手動建立。原初始化端點已於 R05 移除，之後不得再提供重新初始化的途徑。

### 3.16 driveFolders/{date}

| 欄位 | 型別 | 說明 |
|---|---|---|
| folderId | string | Drive 日期子資料夾 ID |
| parentFolderId | string | 主資料夾 ID |
| createdAt | timestamp | 建立時間 |

### 3.17 systemIntegrations/googleSheetsExport

| 欄位 | 型別 | 說明 |
|---|---|---|
| spreadsheetId | string | 匯出試算表的 Drive File ID |
| url | string | 試算表網址 |
| lastSyncedAt | timestamp | 最近同步時間 |
| lastSyncedBy | string | 最近同步的管理員 LINE sub |

R13 起「報表」的同步狀態（D-037）。

### 3.18 issueReports/{reportId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| category | string | login / shift / photo / ui / other |
| message | string | 內容，5～2000 字，可換行 |
| contact | string | 聯絡方式（選填，100 字以內） |
| page | string | 送出時的頁面（路徑與 # 分頁） |
| userAgent | string | 瀏覽器資訊（最多 300 字） |
| status | string | new / done |
| reporterSub | string | 已登入時為回報者 LINE sub，未登入為 null（不回傳給前端） |
| reporterName | string | 已登入時的姓名或 LINE 名稱 |
| createdAt | timestamp | 送出時間 |
| handledAt | timestamp | 標記已處理的時間（可選） |
| handledBy | string | 標記已處理的超級管理員 LINE sub（可選） |

R17 起頁尾「問題回報」寫入（D-045），只有超級管理員可讀與改狀態，R18 起也可刪除（D-050）；不保存網路位址。

### 3.19 issueReportLimits/{key}

| 欄位 | 型別 | 說明 |
|---|---|---|
| windowStart | string | 目前計數的整點開始時間（ISO 文字；只用於每個位址的文件） |
| count | number | 該時段（或該日）已送出的筆數 |
| updatedAt | timestamp | 更新時間 |

文件 ID 為網路位址的 HMAC 雜湊（同一位址每小時最多 5 筆）或 `day-YYYY-MM-DD`（全站每天最多 200 筆，台灣日期）。試算表在超級管理員連線的 Drive 資料夾；被移到垃圾桶時下次同步會重新建立並更新此文件。

## 4. 查詢與索引

所有查詢都只用單一欄位條件，或不加條件，排序與篩選在 Worker 內完成，Firestore 自動建立的單欄位索引即可，不需要建立複合索引：

- shifts：endAt（大於等於現在，同欄位排序）、taskId（R19 起任務列表與封存用 taskId IN，每次最多 30 個任務）
- registrations：volunteerSub、shiftId、taskId（R19 起也用 IN 計算待確認出勤）、attendance（= present，名冊累計時數）
- volunteers：status、volunteerCode（檢查是否重複）
- announcements：status（= published）
- photoUploads：uploadedBy（我上傳的檔案）；管理員清單不加條件（R15 只讀列表需要的欄位，D-041）
- issueReports：不加條件，在 Worker 內依狀態篩選與排序（R17）
- 報表同步與名冊會讀整個 tasks、shifts、registrations、volunteers、photoUploads 集合

日後若改用多欄位條件或排序，再依 Firestore 錯誤訊息建立複合索引。資料量變大時（例如 photoUploads 超過 5,000 筆），改為依月份等條件分段查詢。

## 5. 交易與一致性要求

### 報名
- 同一 transaction 驗證志工有效狀態、班次開放狀態、名額及重複報名。
- 成功時建立報名文件並更新班次 registeredCount。
- transaction retry 時不可產生重複報名。

### 取消
- 同一 transaction 驗證報名屬於本人或操作者具管理權限。
- 更新狀態為 cancelled，並扣回 registeredCount。
- 重複取消不得重複釋出名額。

### 管理員代排
- 使用相同容量檢查及交易流程。
- 記錄操作來源及管理員身份。

### 候補與遞補
- 加入候補只增加 `waitlistCount`；遞補須有空位，並在同一 transaction 內把 `waitlistCount` 減 1、`registeredCount` 加 1。
- 有人取消時不自動遞補。

## 6. 個資與保存期限

申請資料、聯絡資訊、出勤紀錄及照片皆可能包含個人資料。正式上線前需決定資料保存期限、刪除或匿名化流程、管理員可見範圍及使用者個資告知內容。
