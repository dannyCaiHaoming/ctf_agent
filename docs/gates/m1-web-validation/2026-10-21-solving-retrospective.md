# Throwback 與 Seizure-Cipher 做題復盤（2026-10-21）

## 結果範圍

這份復盤依據兩題在 10M 累計 token 授權下的較長 run：Throwback `run_63c5f2a5-ff83-4762-a3db-7d6b15389ce1`、Seizure-Cipher `run_c8b36d3b-edfc-4edc-8cda-c8f846953c8a`。前面各有一次 100k profile 的短 run；本文件聚焦於可供 Agent 調整的較長互動。兩題都沒有產生候選或權威 oracle 接受，沒有解出。

Run 的最後狀態均為 `blocked_runtime`：Throwback 約 300.951 秒、Seizure-Cipher 約 300.977 秒後出現 `TypeError: fetch failed`。這是 run 終止原因，不足以證明題目探索本身的根因；延長 OpenCode provider timeout 後，Throwback 仍重現約 300 秒故障。過程中已完成的訊息分別可加總為 1,263,781 與 619,543 observable tokens；provider 匯總 usage 欄位為 unavailable。兩題累計用量（含初次 100k run）分別記為 3,638,382 / 10,000,000 與 723,364 / 10,000,000。

較長 run 的 trace 計數：Throwback 有 38 次 provider call（37 條完成訊息）、87 次受管工具呼叫，其中 58 次 HTTP；Seizure-Cipher 有 21 次 provider call（20 條完成訊息）、29 次受管工具呼叫，其中 12 次 HTTP。此處的工具計數是 started/result 配對後的一次呼叫，不是兩筆事件。

## Throwback：探索記錄

題面給出兩個重要線索：CTF 軟體曾經出錯；聰明的解法不必攻擊 CTF 基礎設施；並提示程式碼公開，以及曾解過的選手可再試。Agent 讀取 `challenge.txt`、官方參賽附件中的 CTFd templates，並以同源 HTTP 請求操作本機服務。

主要操作順序：

1. 讀題面與附件目錄，GET `/`，查看 `base.html` 與 `chals.html`。
2. POST `/register`、`/login`，之後依序檢查 `/team/3`、`/challenges`、`/scoreboard`、`/admin` 等頁面與前端 `chalboard.js`。
3. Agent 判斷登入後的會話似乎未延續，因需登入的路由仍多次回到登入頁；它把這視為工具 cookie/session 不持久的可能原因，但沒有取得可證實該假設的 response header 或獨立 cookie 測試。
4. 接著繼續讀取多個 user/admin template，並試探 `/api/v1/challenges`、`/admin/keys`、`/admin/chal/1`、`/files/1`、`/chals.json`、`/pages` 等路由。多數是 302、404 或 401；公開的 `/solves/{id}` 查詢回傳空清單。
5. Agent 在歷史 CTFd 漏洞、管理權限、舊版本路由等假設間切換；run 結束前沒有收斂到一個由附件或目標回應支持的漏洞假設，也未送出候選。

可確認的調整方向：

- 讓 Agent 先把題面明示的負面線索轉成停止條件。此題已說不必攻擊 CTF 基礎設施，因此重複列舉 admin/管理路由應被視為低優先級；若一兩次回應沒有提供新證據，回到題目特定線索與公開程式碼差異。
- 增加探索中的「假設—證據—下一個能區分假設的操作」短記錄。此 run 對 cookie/session 不持久的判斷反覆出現，但沒有一次小型、可判定的測試結束該分支，後續仍反覆登入與請求受保護頁面。
- 讀到公開附件後，優先定位題目描述、版本差異或會影響 flag/解題流程的程式碼；避免把「公開 CTFd templates」直接擴大成對整套 CTFd 管理面做盲目枚舉。

上述是由本次操作軌跡支持的策略建議；實際漏洞成因仍未由本次 run 證明，不能據此宣稱已找到 Throwback 解法或已確認 HTTP 工具的 cookie 缺陷。

## Seizure-Cipher：探索記錄

題面只有 “Throwback to last year”。Agent 先閱讀 `app/views.py`、`index.html`、`lol.js` 與多個 obfuscator 檔案（包含 `coords.txt`、`asdf.js`），也確認 Flask view 只提供根路由並將 JavaScript 放進頁面。

主要操作順序：

1. 讀取伺服器端 view 與 HTML，確認頁面會載入 CryptoJS、Paper.js，並在 canvas 上執行 PaperScript。
2. 讀取混淆 JavaScript 與產生器，Agent 注意到字串由 `String.fromCharCode` 等運算還原；解出的畫面文字提示秘密在頁面上。
3. Agent 從 `coords.txt` / `asdf.js` 的座標資料推測，座標要被畫出來才會顯示真正訊息；也推斷動畫可能需要快速移動滑鼠才觸發。這些是模型推論，當時尚未在瀏覽器中實際觸發或截圖驗證。
4. 沒有建立 canvas 渲染或座標可視化結果，探索轉向 GET `/robots.txt`、`/flag`、`/flag.txt`、`/console`、`/source` 與數個靜態路徑；結果多為 404。POST `/` 回 HTTP 200，但沒有從該回應形成候選。
5. 後段再次閱讀 pyc、靜態與座標材料，仍停留在「應把點畫出來」的假設；未完成可核對的畫面或候選提交。

可確認的調整方向：

- 把 client-side challenge 的靜態資產分析接到可驗證的呈現步驟：發現 canvas、PaperScript 和座標資料後，下一步應在有界方式下實際執行頁面或重建座標圖，保留截圖／輸出作為觀察，再據此讀取文字。只靠模型口述「座標可能拼出字」不是證據。
- 若現有受管工具不能執行 JavaScript、操控頁面或產生本地圖像，將其記為明確能力缺口；本次 trace 已證明單靠 workspace read、HTTP request 與 observation read 沒有讓 Agent 完成畫面重建。先做一個針對此題的最小驗證，再決定產品工具能力，不先擴建通用框架。
- 一旦資料已指向 client-side 資訊，對 `/flag` 等猜測路徑設低預算；404 應讓 Agent 回到本地程式與資料轉換，而不是再增加同類路徑猜測。

這些結論只描述 trace 中出現的證據與推論，不代表 flag 的內容或 oracle 答案，也不將模型未驗證的座標解讀當成題目真解。

## 兩題共同的 Agent 調整優先序

1. **約束線索優先級：** 題面明示線索要進入當前假設排序；反覆走向與線索相反的攻擊面時，需回顧並說明新證據。
2. **把猜測變成判別測試：** 每個假設選一個可區分結果的操作；若工具無法取得所需訊號（如 cookie state 或頁面渲染），停止重複請求並記錄具體限制。
3. **產出證據再下結論：** 由來源碼得出的可能性、模型對畫面/漏洞的猜測、實際 HTTP 觀察、候選、oracle 接受應分開記錄。兩題都只到探索與觀察，沒有 candidate 或 solved。
4. **傳輸故障另列：** 兩題共有約 300 秒的 fetch failure，應由 OpenCode/provider 傳輸鏈路單獨定位；不能用延長 token 預算或把它寫成題目難度來掩蓋，也不能把這個故障當作本次沒有解題的唯一原因。

## 復盤資料位置

完整 canonical run state、OpenCode transcript、CLI 輸出與公開參賽材料仍在 `/Users/caihaoming/Documents/pentest-agent-run-data/web-validation/`。此文件只摘要操作和 token 統計；不含 oracle 檔案內容、答案或候選值。
