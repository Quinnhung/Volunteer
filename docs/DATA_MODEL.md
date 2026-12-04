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
| `registrations` | 志工班次報名及取消紀錄 |
| `attendance` | 實際出勤紀錄 |
| `announcements` | 網站公告 |
| `photoUploads` | Google Drive 照片與影片索引 |
| `driveFolders` | Google Drive 日期子資料夾對照 |
| `sessions` | 後端網站 Session |
| `system` | 系統初始化及全域狀態文件 |
| `driveUploadSessions` | 後端管理的 Drive Resumable Upload 工作階段 |
| `systemIntegrations` | 加密的外部服務授權資料 |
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
| status | string | pending / approved / rejected |
| appliedAt | timestamp | 申請時間 |
| consentVersion | string | 個資告知同意版本 |
| consentedAt | timestamp | 勾選同意時間 |
| rejectedCount | number | 累計被拒絕次數 |
| lastRejectedAt | timestamp / null | 最近一次拒絕時間 |
| reviewedAt | timestamp | 最近審核時間（審核後） |
| reviewedBy | string | 審核管理員 LINE sub（僅管理用途） |
| reviewNote | string | 審核備註（注意個資） |

每個 LINE 身分保留一份申請文件；被拒後可重新申請，覆寫為新的 pending 申請並保留 rejectedCount。

### 3.3 volunteers/{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| lineSub | string | LINE 身分鍵 |
| realName | string | 志工真實姓名 |
| displayName | string | LINE 顯示名稱 |
| volunteerCode | string | 未使用（名冊保存在外部 Excel） |
| status | string | active / suspended |
| approvedAt | timestamp | 核准時間 |
| approvedBy | string | 核准管理員 |
| updatedAt | timestamp | 最近更新時間 |

僅核准後建立或啟用此文件。待審核申請不能當作有效志工。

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
| status | string | draft / published / closed（draft 志工看不到） |
| publishedAt | timestamp | 發布時間 |
| createdBy | string | 管理員 LINE sub |
| copiedFrom | string | 複製來源任務 ID，可選 |
| createdAt / updatedAt | timestamp | 建立及更新時間 |

### 3.6 shifts/{shiftId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| taskId | string | 所屬任務 |
| startAt | timestamp | 開始時間（整點或半點）|
| endAt | timestamp | 開始時間＋最長時間長度（由後端計算）|
| durationHours | number | 時間長度，1～24 整數小時 |
| durationMaxHours | number | 時間長度上限，區間時才有，否則為 null |
| capacity | number | 名額上限 |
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

### 3.8 attendance/{shiftId}__{lineSub}

| 欄位 | 型別 | 說明 |
|---|---|---|
| shiftId | string | 班次 ID |
| volunteerSub | string | 志工 LINE sub |
| status | string | 出勤狀態；枚舉值待確認 |
| note | string | 備註 |
| recordedBy | string | 登記管理員 |
| recordedAt | timestamp | 登記時間 |
| updatedAt | timestamp | 更新時間 |
| updatedBy | string | 最後修改管理員 |

出勤記錄由管理員人工建立，不因報名成功而自動視為出勤。

### 3.9 announcements/{announcementId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| title | string | 標題 |
| content | string | 內容 |
| status | string | draft / published / archived |
| audience | string | V1 預設 approved_volunteers |
| publishedAt | timestamp | 發布時間 |
| createdBy | string | 管理員 LINE sub |
| updatedAt | timestamp | 更新時間 |

### 3.10 photoUploads/{photoId}

| 欄位 | 型別 | 說明 |
|---|---|---|
| driveFileId | string | Google Drive File ID |
| fileName | string | 檔名 |
| mimeType | string | MIME type |
| sizeBytes | number | 檔案大小 |
| taskId | string | 所屬任務 |
| shiftId | string | 可選，所屬班次 |
| uploadedBy | string | 志工 LINE sub |
| uploadedAt | timestamp | 上傳時間 |
| status | string | uploading / completed / failed / deleted |
| visibility | string | V1 由後端決定的可見範圍 |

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
| ownerSub | string | 上傳者 LINE sub |
| driveSessionUriEncrypted | string | 加密保存的 Drive Session URI |
| fileName | string | 檔名 |
| totalBytes | number | 總大小 |
| uploadedBytes | number | 已確認上傳位置 |
| expiresAt | timestamp | 工作階段到期時間 |
| status | string | active / completed / expired / failed |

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

## 4. 查詢與索引

目前所有查詢都只用單一欄位條件（shifts.endAt、shifts.taskId、registrations.volunteerSub、registrations.shiftId、volunteers.status），排序在 Worker 內完成，Firestore 自動建立的單欄位索引即可，不需要建立複合索引。日後若改用多欄位條件或排序，再依 Firestore 錯誤訊息建立複合索引。

以下索引項目待各功能實作時確認：

- attendance：volunteerSub + recordedAt
- photoUploads：taskId + uploadedAt
- announcements：status + publishedAt
- volunteerApplications：status + appliedAt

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




## R13 資料模型補充
registrations 出勤欄位 attendance（present／absent／null）、serviceHours（doubleValue；非出席 null）、attendanceBy、attendanceAt；取消登記清除。attendance 集合不建立。volunteers 加 suspendedAt/suspendedBy/restoredAt/restoredBy。announcements 欄位 title（60字）、body（2000字可換行）、status、pinned、publishedAt、createdBy、createdAt/updatedAt。systemIntegrations/googleSheetsExport 含 spreadsheetId/url/lastSyncedAt/lastSyncedBy。


## R14 資料模型補充
volunteers.volunteerCode：選填編號，管理員設定，大寫英數與減號最多 12 字且不重複。photoUploads：driveFileId、fileName（含識別碼）、originalFileName、mimeType、kind（photo/video）、sizeBytes、date（YYYY-MM-DD）、folderId、uploadedBy（LINE sub）、uploaderName、uploaderCode、uploadedAt、status（completed）；taskId、shiftId、visibility 未使用，按日期分資料夾。driveUploadSessions 新增 originalFileName、uploaderCode、uploaderName；fileName 為含識別碼雲端檔名。
