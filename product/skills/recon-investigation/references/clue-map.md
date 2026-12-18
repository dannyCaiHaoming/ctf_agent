---
description: 回應指紋、.git、前端 JS、404 差異或附件壓縮包等線索定調查方向時
---
# Recon 線索對照地圖

按需查閱；只針對題面、附件或初始回應已出現的線索選擇下一步，先做低成本檢查再考慮枚舉，不要把下表當成固定全量清單。確定入口或假設後，將結論寫入題目工作簿（`facts`／`hypotheses`／`questions`），並在交回中明確指出待驗證前提。

## 1. 線索 → 方向與低成本判別

| 觀察到的線索 | 通常指向與風險 | 便宜的判別觀察 | 寫入工作簿與下游導向 |
| --- | --- | --- | --- |
| 回應頭或錯誤頁洩露框架／元件版本（如 `Server`、`X-Powered-By`、stack trace） | 對應版本已知行為差異、解析 quirk 或高頻 CVE | 同端點換 HTTP method、異常 `Accept`／`Content-Type` 看框架特有回應或版本差異；確認是否經反代轉寫 | `facts` 記確切標頭與來源；`questions` 請 Solver 查對應技術／CVE（導向 `web-exploitation`） |
| 疑似 `.git`、備份檔、`.DS_Store`、source map（`.js.map`） | 源碼、路由定義、簽名邏輯或設定檔可恢復 | 先讀 `.git/HEAD` 與 `.git/index` 或備份檔頭幾個位元組判真實存在與可讀性，勿盲目遞歸掃路徑 | 發布恢復的索引／源碼片段作 artifact；若需對照部署版與快照版差異，導向 `web-session-diagnosis` |
| HTML 註釋、前端 JS bundle、Swagger／OpenAPI | 隱藏 API 路由、內部參數、管理功能、角色旗標或加密常數 | 從 JS 抽出具體 method／path／欄位，發單一基準請求確認是前端死碼、401/403 還是直接可達 | `facts` 記抽出之路由與回應狀態；`questions` 標出未測端點與參數（導向 `web-session-diagnosis` 或 `web-exploitation`） |
| 登入／註冊／重設密碼表單與差異提示 | 使用者存在性 oracle、默認或可猜測憑證、CSRF 或會話固定、簽名 token 結構 | 對照已存在帳號與隨機不存在帳號的 status、回應長度、耗時或錯誤文案；觀察 `Set-Cookie` 與 token 格式（JWT／Flask cookie／序列化字串） | 僅記可觀察行為與 token 結構特徵（不抄敏感憑證）；會話狀態不明導向 `web-session-diagnosis`，token／越權利用導向 `web-exploitation` |
| 403 vs 404 或特定路徑前綴差別 | 反向代理 ACL、路由正則錨點缺口、路徑規範化差異（如 `/admin` vs `/admin/`、`/..;/`） | 針對同一受保護路徑試尾斜線、大小寫、矩陣參數或編碼斜線，比較狀態碼與回應體是否為代理擋或後端回應 | `facts` 記代理與後端回應層差異；`hypotheses` 記路徑解析差異（導向 `web-exploitation`） |
| 附件為 `.jar`／`.war`／壓縮包／源碼／`.pcap` | 不同類型揭示面不同：編譯包看設定／控制器／依賴版本；封包看實際流量與內部服務協定 | 先列檔案清單與 manifest／依賴表（如 `pom.xml`、`package.json`、`requirements.txt`），找出入口路由、過濾器與危險 sink 再深讀 | `facts` 記主要依賴與確切版本（註明附件與部署可能不同）；有疑問時開 `questions` |
| 反向代理頭或內部轉發線索（`X-Forwarded-*`、`X-Accel-*`、後端位址洩露） | 多層解析差異、Host header 信任問題、內部服務 SSRF 或快取鍵混淆 | 送單一無害標記觀察回應中是否反映 `Host` 或轉發頭、回應時間與快取命中標頭變化 | `facts` 記觀察到的標頭行為；`hypotheses` 記多層元件假設（導向 `web-exploitation`） |
| GraphQL（`/graphql`）或 RPC 端點 | Introspection 未關、未授權查詢／mutation、批次查詢或嵌套繞過 | 發最小 `__typename` 或 `{__schema{types{name}}}` 查詢判別端點與 introspection 狀態 | `facts` 記端點回應與是否啟用 introspection；`questions` 記關鍵 query／mutation |

## 2. Recon 交回檢查（Web 題重點）

1. **不要停在「可能是某框架」**：盡可能附上版本字串、附件依賴清單或可復現的最小端點行為，並固定關鍵附件（如路由定義或 `pom.xml`／`package.json`）的 artifact ref。
2. **區分未知與已排除**：只因前端頁面返回 403 不等於背後動作端點也受保護；只因預設路徑 404 不代表沒有框架後綴或反代差異。未測分支寫成 `questions` 交給 Solver，不寫成 `refuted`；記錄時區分「無法有效區分」「受阻」與「未知」。
3. **無回顯題的環境預檢**：若線索指向盲 SSRF、盲 XXE 或帶外觸發，先確認 `ctf_callback_create` 是否可用（是否屬 `unconfigured`／`prohibited`／`return_path_unknown`），把結果記進 `facts` 或環境缺口。
4. **交接要可開工**：「可能是某種編碼」不夠；`ctf_recon_read` 的匯出只是單頁，不能當作最終快照。
