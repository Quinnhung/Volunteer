# claude/ 資料夾說明

這裡只放兩種東西：本說明，以及**當輪**由專案擁有者上傳、等著被搬到功能分支的暫用檔（`Rxx-*`）。prompt 原文、交接文件與產品簡介放在 Claude 的專案文件，不放這裡。

## 分工

| 角色 | 負責 |
|---|---|
| 專案擁有者 | 決策、各平台後台操作、把 Claude 提供的 `Rxx-*` 檔案上傳到這裡、轉貼 prompt、合併 PR |
| Claude | 撰寫程式與文件、完成建置與 `npm test`、提供完整 prompt（含每個檔案的 blob SHA）、審查 PR |
| 小G（ChatGPT） | 依 prompt 用 Git Data API 把暫用檔依 blob SHA 搬到功能分支、依 prompt 刪除 `claude/` 的暫用檔、開 Draft PR、回報 |

## 每一輪的流程

1. Claude 提供 `Rxx-*` 檔案與 prompt；prompt 同時存在 Claude 專案文件。
2. 專案擁有者把 `Rxx-*` 上傳到 `main` 的 `claude/`（GitHub「Add file」→「Upload files」→「Commit changes」），再把 prompt 貼給小G。
3. 小G 從最新的 `main` 建立功能分支，依 prompt 的表格把每個檔案以 blob SHA 放到目的地路徑；第二個 commit 刪除 `claude/` 裡除了本說明以外的所有暫用檔（包含本輪上傳的），所以合併後 `main` 的 `claude/` 只剩本說明。開 Draft PR。
   - 同一個 PR 的補充輪（例如 R31-1）在原分支加 commit 時，`main` 上還會留著該 PR 的暫用檔，prompt 會寫明預期數量。
4. Claude 審查；專案擁有者以「Create a merge commit」合併並刪除分支。

## 小G 工作規則

1. 只做 prompt 列出的事。發現其他問題寫在回報的「建議」，不要順手改。
2. **不得改寫、重新輸入、格式化或「修正」任何程式與文件**；一律引用 blob SHA，並逐一比對。
3. 不直接 commit 到 `main`，不合併 PR。
4. 只照 prompt 刪除 `claude/` 的檔案；本說明（`claude/README.md`）只在 prompt 提供新版本時取代。
5. prompt 和 GitHub 實際狀態不符（例如 SHA 不同）時，先停下來回報，不要自行取捨。
6. 不要請專案擁有者在對話中貼 Secret、Token、私鑰、LINE UID 或 Email；這些也不能出現在 GitHub、前端程式或記錄。
7. 沒有實際執行的檢查（例如 `npm` 指令）回報「未執行」，不要寫成通過。

## 回報方式

完成後在 PR 留言：

```text
回報：Rxx
分支／最新 commit：<分支> @ <SHA>
任務：
- T1 完成
- T2 未完成：<原因>
變更檔案：<清單或筆數>
SHA 驗證：<全部相符／不符的檔案>
待確認問題：<無，或逐條列出>
建議：<無，或逐條列出>
```

另在對話最後整理最多 5 行的【轉貼給 Claude】，由專案擁有者轉給 Claude。
