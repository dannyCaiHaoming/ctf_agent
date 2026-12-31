---
spec_schema_version: 1
id: ctf-technique-gap-fill-2
title: "CTF 技法覆蓋缺口補齊（第二批）：認證流程、業務邏輯狀態機、資訊洩露知識與競態矩陣對帳"
domain: launcher
implementation: done
verification: passed
status: implemented
depends_on: [ctf-technique-gap-fill-1]
code_refs:
  - product/skills/web-exploitation/SKILL.md
  - product/skills/web-exploitation/references/auth-and-account-flows.md
  - product/skills/web-exploitation/references/business-logic-flaws.md
  - product/skills/web-exploitation/references/auth-jwt-and-access.md
  - product/skills/web-exploitation/references/race-condition.md
  - product/skills/recon-investigation/SKILL.md
  - product/skills/recon-investigation/references/clue-map.md
  - apps/launcher/src/skill-routing.ts
  - tests/manual/web-coverage.json
  - tests/manual/web-coverage-patt.json
  - tests/manual/ctf-technique-coverage.json
test_refs:
  - tests/tools/coverage.test.ts
  - tests/tools/product-assets.test.ts
  - tests/tools/skill-routing.test.ts
  - tests/agent/skill-routing.test.ts
  - tests/agent/limits.test.ts
created_at: "2026-12-31T12:25:00+09:00"
updated_at: "2026-12-31T12:25:00+09:00"
implementation: pending
verification: pending
---

# CTF 技法覆蓋缺口補齊（第二批）：認證流程、業務邏輯狀態機、資訊洩露知識與競態矩陣對帳

基準 HEAD：`41d1121f`（工作區含第一輪 `ctf-technique-gap-fill-1` 已審計通過之實作、`scripts/coverage.ts`、四份覆蓋矩陣與既有未提交改動）。

> 實碼核實備註：`product/skills/web-exploitation/references/` 目前共有 **13 份**參考檔（含第一輪新增之 `race-condition.md` 4,630 B 與 `file-write-to-exec.md` 4,625 B；`auth-jwt-and-access.md` 8,705 B）；`product/skills/recon-investigation/references/clue-map.md` 目前為 4,792 B。

---

## 需求範圍、判據與分級

### 使用者／派單原始目標與限制

針對 Web 題目加權最高的剩餘覆蓋缺口完成第二輪離線補齊：
1. **`authentication`**：`web-coverage.json`（`k0`、權重 2）；`web-coverage-patt.json` 的 `account-takeover`（`k0×2`）與 `brute-force-rate-limit`（`k0×1`）。
2. **`business-logic`**：`web-coverage.json`（`k1×1`）；`web-coverage-patt.json` 的 `business-logic-errors`（`k1×1`）；`ctf-technique-coverage.json` 的 `generic-business-logic-toctou`（`k0×1`）。
3. **合併檢視 `information-disclosure`**：評估 `web-coverage.json`（`k1×1`）與 `web-coverage-patt.json` 的 `api-key-leaks`（`k1×0`）應納入本輪或列為 Non-Goal 並說明理由。
4. **第一輪矩陣對帳**：評估第一輪新增的 `race-condition.md` 與 `race-condition-exploit` 規則是否應同步反映至 `web-coverage.json`（`race-conditions`）與 `web-coverage-patt.json`（`race-condition`），並說明屬評分校正或需補內容。

約束條件：
- 離線工程設計與實作；不呼叫真實模型、不連線題目、不啟動容器、不讀憑證或 `.env`、不執行 `git commit`。
- 不新增工具、不放寬權限／配額／沙箱邊界，不改 `extractScanObservations` 掃描白名單與資料隔離規則。
- 所有通用方法文字、路由規則與測試固定資料不得含任何題名、旗標樣式字串、目標端點或單題解法。
- 每份新參考段落須包含「適用症狀、偵測方法、檢驗／操作步驟、失敗觀察→改法、常見誤判」，維持單檔上限 `MAX_SKILL_REFERENCE_BYTES = 20_480`，新檔建議控制在 4–6 KB。

### 通過判據

- **明定判據**（來自派單要求）：
  1. 模組 1 完成認證流程（帳號復原／會話／多因素／速率限制判別與觀測）、業務邏輯（狀態機／跨步 TOCTOU 與 `race-condition.md` 邊界／數值與次數約束）與經評估納入之資訊洩露檢驗段落，全部具備五項標準結構並低於 20,480 B，並更新對應 `SKILL.md` 索引表。
  2. 模組 2 於 `apps/launcher/src/skill-routing.ts` 新增對應高特異性路由規則（完整列明 `signals`、`weight`、`minScore`、`requiredTagGroups`、`priority`），且不破壞既有規則與 holdout 測試。
  3. 同步更新 `tests/manual/web-coverage.json`、`tests/manual/web-coverage-patt.json`、`tests/manual/ctf-technique-coverage.json`（含第一輪 `race-condition` 對帳）與 `tests/tools/coverage.test.ts` 棘輪基準。
  4. 補齊正向、負向、不誤觸發、holdout 與端對端路由注入測試，通過 `tests/tools/product-assets.test.ts` 反洩露守門與完整 `npm run check`。
- **推導判據**（源自實碼契約與架構不變量）：
  1. `tests/tools/skill-routing.test.ts` 全部既有核心、第一輪三規則測試與 15+ holdout 測試（含 `holdout-jwt-oauth`、`holdout-generic-terms-only`、`core-java-filtered-deserialization`、`race-condition-exploit` 單測）零回歸。
  2. `tests/agent/skill-routing.test.ts` 與 `tests/agent/limits.test.ts` 既有測試零回歸，32 KiB 掃描效能維持 `< 5 ms`。
  3. 工具覆蓋評分如實反映現況：`authentication`（`web-coverage`）、`brute-force-rate-limit`（`web-coverage-patt`）與 `race-conditions`／`race-condition` 之 `tool` 欄位一律維持 `0`，不虛報工具能力。
  4. `product/` 內所有 `ctf_*` 識別字全數對應 `apps/launcher/src/tools.ts` 已註冊工具名稱。

### 風險分級與派單切分

- **模組 1**（`product/skills/web-exploitation/`、`product/skills/recon-investigation/`）：**B 級**（`productMethodAssets: yes`）。
- **模組 2**（`apps/launcher/src/skill-routing.ts`、`tests/manual/*.json`、`tests/tools/coverage.test.ts` 與新增測試案例）：依路徑表屬 B 級，但因動到宿主執行期路由規則且依派單要求，從嚴按**敏感 B 級**辦理（不觸碰 `solve.ts`、`callback/`、`tools.ts` 或 `tests/tools/product-assets.test.ts`）。
- **合併取最高級**：**敏感 B 級**（須實作前與實作後獨立審計；且因模組 1 含 `productMethodAssets: yes`，若實作中斷觸發回退，須先取得使用者 F6 授權）。
- **派單切分**（依開發手冊 §2.2）：Step 3 拆為**派單 A（`product/` 產品方法資產）**與**派單 B（`apps/launcher/src/skill-routing.ts`、覆蓋矩陣與測試）**。派單 B 的 `validateSkillRouteRules` 與 `dangling()` 依賴派單 A 的新檔，最終驗收須在 A＋B 合併後執行。

---

## Step 0：根源審查

### 1. 現象（當前 HEAD 是否存在、由哪段判斷產生）

於當前工作區執行 `npx tsx scripts/coverage.ts <matrix>` 確認四類缺口仍存在：

- **`web-coverage.json`**（31 主題，21/25 道題落入分類）：
  - 目前知識可操作 17/31（55%）、有路由 14/31（45%）、三層齊全 12/31（39%）；題目加權知識可操作 15/21 道、三層齊全 5/21 道。
  - 全部有題目權重的知識缺口僅剩四項：`race-conditions×3(k1)`、`authentication×2(k0)`、`business-logic×1(k1)`、`information-disclosure×1(k1)`。
  - 關鍵相依：`c15` 同時標記 `["authentication", "information-disclosure"]`；`c22` 標記 `["authentication"]`；`c19` 標記 `["business-logic"]`；`c08`、`c14`、`c20` 標記 `race-conditions`。
- **`web-coverage-patt.json`**（59 主題，21/25 道題落入分類）：
  - 目前知識可操作 25/59（42%）、有路由 16/59（27%）、三層齊全 15/59（25%）；題目加權知識可操作 15/21 道、三層齊全 5/21 道。
  - 全部有題目權重的知識缺口同樣為四項：`race-condition×3(k1)`、`account-takeover×2(k0)`、`brute-force-rate-limit×1(k0)`、`business-logic-errors×1(k1)`；另 `api-key-leaks(k1)` 權重 0。
- **`ctf-technique-coverage.json`**（34 主題，17/25 道題落入分類）：
  - 第一輪後知識可操作 20/34（59%）、有路由 18/34（53%）、三層齊全 11/34（32%）；題目加權知識可操作 16/17 道、三層齊全 4/17 道。
  - 唯一剩餘有題目權重的知識缺口為 `generic-business-logic-toctou×1(k0)`（對應 `c19`）。
- **實碼落點**：
  - `product/skills/web-exploitation/references/auth-jwt-and-access.md`（8,705 B）聚焦 JWT／OAuth／OIDC／SAML／IDOR／Mass Assignment，沒有登入認證流程、密碼重設、MFA／OTP、會話固定、速率限制判別與帳號復原邊界的獨立章節。
  - `product/skills/web-exploitation/references/race-condition.md`（4,630 B）已於第一輪補齊並發時間窗競態，但沒有涵蓋非並發／跨步驟的狀態機跳步、數值邊界、配額／折扣／退款不變量缺陷；且 `web-coverage.json` 與 `web-coverage-patt.json` 尚未反映第一輪已落地之 `race-condition.md` 與 `race-condition-exploit` 規則。
  - `product/skills/recon-investigation/references/clue-map.md`（4,792 B）僅以一覽表列出版本頭、`.git`、JS bundle 與錯誤頁線索，缺少資訊洩露與外洩設定／金鑰的結構化檢驗與驗證步驟。
  - `apps/launcher/src/skill-routing.ts:179, 204-210` 僅有 `auth-jwt-oauth`（只掃 JWT／OAuth／SAML／itsdangerous）與 `race-condition-exploit`（只掃並發／競態詞彙），缺少認證帳號流程與業務邏輯工作流的路由規則。

### 2. 引入來源

- `93585d77`（`docs(product): expand web exploit primitives from 2026 CVE writeups`）與 `baf9af81`：奠定 `auth-jwt-and-access.md`（偏向 token 密碼學與聯邦協議）與 `clue-map.md`（偏向初篩對照表）。
- `306b25e1`（`feat(launcher): stabilize skill routing, add exploration audit, and implement CTF compaction`）：建立 `SKILL_ROUTE_RULES` 初期 15 條規則，著重反序列化／解析差異／JWT／SQLi／SSTI／XXE。
- 2026-12-30 新增的覆蓋率工具 `scripts/coverage.ts` 與四份 `tests/manual/*.json` 首次以外部題型分母揭露認證流程、業務邏輯與資訊洩露缺口。
- 2026-12-31 第一輪 `ctf-technique-gap-fill-1` 新增 `race-condition.md` 與 `race-condition-exploit`，並依當時 Non-Goal 僅更新 `ctf-technique-coverage.json`，留下 `web-coverage.json` 與 `web-coverage-patt.json` 的評分待對帳項。

### 3. 當時理由與前提

- 初期 `web-exploitation` 優先補齊反序列化、SSTI、SQLi、SSRF、JWT／OAuth 等高複雜度解析原語，假設一般認證流程、速率限制觀測、業務邏輯狀態機與資訊洩露檢驗屬於模型常識，可由模型自行推導。
- 第一輪刻意縮小範圍至 `ctf-technique-coverage.json` 三葉，假設跨矩陣同步可於後續輪次統一對帳，避免單次改動過大。

### 4. 前提現況與變化

- **覆蓋量化顯示題目加權缺口集中於此四類**：排除工具層（`tool: 0`）限制後，三份覆蓋矩陣中所有帶題目權重的剩餘知識缺口正好集中在 `authentication`、`business-logic`、`information-disclosure` 與待對帳的 `race-conditions`。
- **既有參考檔體積與路由隔離需求**：`auth-jwt-and-access.md` 已 8.7 KB，若直接塞入 5–6 KB 認證／速率限制段落與 5 KB 業務邏輯段落，會膨脹至近 19–20 KB，逼近 `MAX_SKILL_REFERENCE_BYTES = 20_480` 並壓縮 `turn_end` headroom，且讓純 JWT 題目載入無關文字。
- **跨矩陣評分不一致已成靜態雜訊**：`web-coverage.json` 與 `web-coverage-patt.json` 仍將 `race-conditions`／`race-condition` 標為 `k1` 與無路由，與實際產品資產（`race-condition.md` + `race-condition-exploit`）不符，干擾後續缺口排序。

### 5. 補丁史

- `306b25e1` 建立 `auth-jwt-oauth` 規則；第一輪 `ctf-technique-gap-fill-1` 從 `auth-jwt-and-access.md` 拆出 `race-condition.md` 並加入 `race-condition-exploit`（p64），同時從 `file-upload-and-path.md` 拆出 `file-write-to-exec.md`。過去沒有針對認證流程、業務邏輯狀態機或資訊洩露疊加過臨時提示詞或路由補丁。

### 6. 替代方案比較

| 方案 | 做法 | 優點 | 缺點／風險 | 測試代價 | 結論 |
| --- | --- | --- | --- | --- | --- |
| A. 全部併入 `auth-jwt-and-access.md` | 把認證流程、速率限制與業務邏輯全部追加至既有檔（8.7 KB → ~19 KB） | 不增新檔、沿用 `auth-jwt-oauth` | 貼近 20,480 B 硬上限；壓縮重注易被丟棄；無 JWT 指紋的登入／購物車題目仍無法觸發路由；純 JWT 題目被迫承載 10 KB 無關文字 | 低 | **棄用**：違反小檔與精準路由原則 |
| B. 拆兩份精簡新檔 + 擴充 `clue-map.md` + 兩條精準路由 + 競態對帳（選定） | 新增 `auth-and-account-flows.md`、`business-logic-flaws.md`（各 4.5–5.8 KB），擴充 `recon-investigation/references/clue-map.md`（+3.2–4.2 KB，不增資訊洩露寬泛路由），於 `skill-routing.ts` 新增 `auth-account-takeover` 與 `business-logic-workflow` 兩條高特異性規則，並完成三份覆蓋矩陣對帳 | 三份矩陣題目加權知識覆蓋全達 **100%**（21/21、21/21、17/17）；單檔精簡易過 headroom；不改 `extractScanObservations` 與宿主核心；零資訊洩露誤觸發風險 | 新增兩條路由須嚴格防範一般登入頁／商品 JSON 誤觸發；涉敏感 B 級須前後審計 | 中（單元、holdout、agent 整合與覆蓋棘輪） | **採用** |
| C. 將 `information-disclosure` 列 Non-Goal | 只補 `authentication`、`business-logic` 與競態對帳 | 少改 1 份 `recon-investigation` 參考檔 | `web-coverage.json` 的 `c15` 同時要求 `authentication` 與 `information-disclosure`，導致 `c15` 無法達成 `challengeKnowledge`（卡在 20/21）；且 `clue-map.md` 僅 4.8 KB，補齊成本極低 | 低 | **棄用**：以極小無路由擴充即可補齊 `c15` 完整閉環 |
| D. 同時新增字典爆破工具或改 `extractScanObservations` | 另開 A 級邊界變更加入爆破／字典工具以把 `authentication.tool` 升至 1 | 可提升 `tooled` 與 `challengeFull` | 屬 A 級邊界變更，超出離線工程授權，且 CTF 代理不應內建無約束高速爆破能力 | 極高 | **棄用**：列為 Non-Goal |

**選定方案殘留情境**（即使完全照做，原問題仍可能發生之邊界）：
1. 僅有極簡登入頁（例如只出現 `<form action="/login"><input name="password">` 而無重設／MFA／鎖定／速率限制指紋）或極簡數值 API（只有 `price`/`quantity` 而無結帳／訂單／錢包語境）時，為保護 holdout 不誤觸發，新規則會保持靜默，須由模型依 `SKILL.md` 索引主動呼叫 `skill` 工具載入。
2. 資訊洩露故意不配置自動路由，依賴模型依 `recon-investigation/SKILL.md` 分診或從 `auth-and-account-flows.md` 交叉連結主動查閱 `clue-map.md`。
3. 當目標確實需要大空間字典爆破或 HTTP/2 單封包競態時，受限於工具邊界（`authentication.tool = 0`、`brute-force-rate-limit.tool = 0`、`race-conditions.tool = 0`），參考檔僅能引導模型辨識限制與優先轉查邏輯缺陷，無法取代專用工具。
4. 離線測試只證明參考檔、路由規則與矩陣一致性，不證明真實模型在實題中的遵循度或求解率提升。

### 根源類別

- **前提過期**（早期假設認證流程、業務邏輯狀態機與資訊洩露無須專門操作指南與精準路由；且第一輪落地後跨矩陣評分未同步對帳）。
- 處置方向：沿用既有 `SkillRouter` 與小檔參考架構，新增兩份獨立方法檔、擴充一份既有偵察參考檔、新增兩條高特異性規則並同步三份覆蓋矩陣與棘輪基準，不改動宿主核心流程或掃描白名單。

---

## 不可破壞的架構不變條件

1. **Pi 公開介面與薄控制層**：不改動 `solve.ts`、`agent.ts`、`tools.ts`、`callback-tools.ts`、`http-tools.ts`、`compaction.ts`；不新增工具、不改工具參數或配額、不新增 Pi hook。
2. **掃描白名單與資料隔離不變**：不改動 `extractScanObservations`（維持僅掃既有白名單欄位、排除參數回聲與 `ctf_callback_poll`、對 HTTP 標頭套用 `SENSITIVE_HEADER` 去敏）；新規則不得依賴 `GENERIC_SIGNAL_TERMS` 單獨觸發，亦不得跨越單次觀察累積 tag。
3. **參考檔大小上限與 headroom 保護**：全部 `product/skills/**/references/*.md` 維持低於 `MAX_SKILL_REFERENCE_BYTES`（20,480 B）；新檔控制在 4.5–5.8 KB，`clue-map.md` 擴充後控制在 ≤ 9.2 KB。
4. **反洩露與工具名稱一致**：`product/`、`apps/launcher/src/skill-routing.ts` 與測試檔均不含題名、旗標樣式字串、真實目標端點或單題解法；`product/` 中出現的所有 `ctf_*` 識別字必須存在於 `apps/launcher/src/tools.ts`；筆記不抄寫真實憑證、Cookie 或外洩密鑰明文。
5. **既有規則與 holdout 零回歸**：所有既有核心規則（優先序 76–90）、第一輪三條規則、既有 `auth-jwt-oauth`（64）與 `race-condition-exploit`（64）以及 15+ holdout 固定資料必須維持原有輸出與優先順序。
6. **誠實覆蓋率評分**：`scripts/coverage.ts` 的 `dangling()` 必須為空陣列；不新增工具時 `authentication`、`brute-force-rate-limit`、`race-conditions`／`race-condition` 的 `tool` 欄位嚴格維持 `0`；棘輪基準只上調不降級。

---

## 模組 1 設計：產品方法資產（B 級，`productMethodAssets: yes`）

### 檔案落點與位元組預算決策

| 目標主題 | 檔案落點決策 | 目前大小 | 預計增量／成品大小 | 理由 |
| --- | --- | ---: | ---: | --- |
| A. 認證流程、帳號接管邊界與速率限制觀測 | **新增** `product/skills/web-exploitation/references/auth-and-account-flows.md`（並於 `auth-jwt-and-access.md` 補 1 行交叉連結與精準化 frontmatter） | 新檔（`auth-jwt-and-access.md` 8,705 B） | 成品 **4.5–5.8 KB**（`auth-jwt-and-access.md` 維持 ~8.8 KB） | 避免將 `auth-jwt-and-access.md` 推升至 14.5 KB；讓無 JWT／OAuth 的帳號／重設／MFA／速率限制題目精準載入獨立小檔，且完全隔離 `holdout-jwt-oauth`。 |
| B. 業務邏輯、工作流狀態機與跨步 TOCTOU | **新增** `product/skills/web-exploitation/references/business-logic-flaws.md`（並於 `race-condition.md` 補 1 行邊界交叉連結） | 新檔（`race-condition.md` 4,630 B） | 成品 **4.5–5.8 KB**（`race-condition.md` 維持 ~4.8 KB） | 明確區隔「順序／結構性不變量與跨步 TOCTOU」與第一輪「並發時間窗競態」，兩份小檔各自獨立路由且皆易通過壓縮與 headroom。 |
| C. 資訊洩露與設定／金鑰外洩檢驗（合併檢視納入） | **擴充** `product/skills/recon-investigation/references/clue-map.md` | 4,792 B | +3.2–4.2 KB（成品 **≤ 9.2 KB**） | `clue-map.md` 已承擔 `.git`／備份／JS bundle／錯誤頁初篩職責且僅 4.8 KB；就地補齊結構化五段方法可一次讓 `web-coverage` 的 `c15` 達成知識全覆蓋，亦覆蓋 PATT `api-key-leaks`，且不新增多餘檔案或寬泛路由。 |

> **跨檔連結守門注意（雙向，審計 N6）**：`recon-investigation/references/clue-map.md` 反向提及 `web-exploitation` 檔案時亦不可用反引號 `references/...` 形式，只能寫純文字。

> **跨檔連結守門注意**：`tests/tools/product-assets.test.ts:29` 檢查每個檔內反引號中的 `` `(references/[\w.-]+\.md)` `` 必須存在於**同一個 skill** 的 `references` 陣列中！因此同 skill 內（如 `web-exploitation` 內部）可用 `` `references/<檔名>.md` ``，而**跨 skill 引用**（例如從 `web-exploitation` 指向 `recon-investigation`）必須寫成 skill 名與路徑說明（例如 `recon-investigation` 的 `clue-map.md`），**不可**在 `web-exploitation` 檔案中直接寫 `` `references/clue-map.md` ``，否則會觸發守門測試失敗。

### 段落 A：認證流程、帳號接管邊界與速率限制觀測

寫入位置：新增 `product/skills/web-exploitation/references/auth-and-account-flows.md`（成品約 4.5–5.8 KB，含 frontmatter `description`）。五項結構內容規範：

1. **適用症狀與排除條件**：
   - **適用**：帳號登入、註冊、密碼重設／找回、郵件／簡訊驗證碼、MFA／TOTP／備用碼、帳號鎖定或速率限制（429／`Retry-After`／`X-RateLimit-*`）、會話管理（Session ID 生命週期、記住我憑證、登出撤銷）等認證流程疑點。
   - **排除**：純 JWT／JWS／JWE 演算法與密鑰、OAuth／OIDC／SAML 協議或 IDOR／Mass Assignment 轉 `references/auth-jwt-and-access.md`；純確認多請求 Cookie 延續與登入狀態轉 `web-session-diagnosis`；純並發時間窗競態轉 `references/race-condition.md`。
2. **偵測方法與判別表**（Markdown 表格，列明維度、最小測試與「若 A／若 B」判別觀察）：
   - **帳號存在性與回應差異（Oracle）**：對照已知帳號、新建自註冊帳號與隨機不存在帳號，在登入、註冊與密碼重設端點比對 HTTP 狀態碼、回應長度、錯誤欄位細粒度與回應耗時。
   - **密碼重設與復原鏈**：檢視重設流程是否依賴請求中的 `Host`／`X-Forwarded-Host`／回調網址、重設記號（token）的長度／熵值／生成時間相依性、是否可跨帳號使用、是否單次失效，以及多值帳號參數（陣列／重複欄位）的解析行為。
   - **MFA／驗證碼與多步驟綁定**：驗證輸入第一階段憑證後，是否直接發放可用會話或僅靠前端／請求參數旗標跳過第二階段；檢查 OTP／驗證碼是否綁定當前帳號與會話、是否允許重送舊碼、是否有單獨嘗試上限或可跨帳號共用。
   - **速率限制與鎖定維度**：以 3–5 筆最小探測觀測觸發門檻、回傳狀態碼（429／403／423）與標頭（`Retry-After`、`X-RateLimit-*`）；區分限制鍵綁定在來源 IP、代理標頭、Session Cookie、帳號名稱，還是僅針對單一路徑生效，並確認「成功登入一次」或切換帳號是否重置計數。
   - **會話生命週期與記號結構**：比對登入前後 Session ID 是否輪換（會話固定風險）、登出或改密碼後舊 Session 是否仍有效，以及「記住我」Cookie 是否為可推導雜湊／固定格式編碼。
3. **驗證與操作步驟**：
   - **最小基準先於改動**：先用受控正常帳號走完一次完整登入／重設／MFA 流程，記錄每一步狀態碼、Set-Cookie 屬性變化（不抄錄明文值進筆記）與受保護端點的真實身分回應。
   - **單變數流程邊界驗證**：逐一驗證「跳過前置步驟直接送後段請求」「在重設／MFA 確認請求中替換目標帳號識別欄位」「重放先前有效或同類型的短記號」「比對不同登入入口（網頁表單、API、重設後自動登入）是否套用一致認證規則」。
   - **速率限制觀測與工具邊界紀律**：
     - 明確標註當前工具邊界：環境**不內建專用字典或高速爆破工具**，且請求受 HTTP 預算與 `ctf_http_batch`（上限 2–8 筆）約束。
     - 若需確認小範圍短碼（如從源碼確認為極小空間或時間可推導）或驗證速率限制閾值，先以極小樣本確認判定訊號與計數重置行為；若屬高熵密碼空間或嚴格後端限流，停止無效猜測，轉查源碼邏輯、預設憑證、重設流程或資訊洩露線索（對應 `recon-investigation` 的 `clue-map.md`）。
   - **獨立身分核實**：每次驗證後一律呼叫明確顯示當前使用者的受保護端點（如個人資料或權限狀態頁），確認回傳內容確實屬於目標帳號。
4. **失敗觀察 → 改法**：
   - **觸發 429 或帳號鎖定**：不以同模式重複重送消耗配額；記錄觸發次數與 `Retry-After`，核對是否僅鎖定單一入口、是否由特定標頭或會話追蹤計數，或檢查是否存在未受限的輔助端點（如密碼重設、API 登入、註冊檢查）。
   - **重設請求回 200 但無可讀回傳**：檢查附件源碼中的記號生成與投遞邏輯；若涉及外部連結或可觀測帶外觸發，確認是否需配合宿主受管 callback（見 `references/post-rce-and-host-boundary.md`），否則轉查是否有回應洩露或次級讀取途徑。
   - **認證步驟回 200/302 但後續請求仍被重導回登入頁**：區分是 Cookie 路徑／SameSite／多餘 Set-Cookie 覆寫，還是該端點需要額外二階段狀態（轉 `web-session-diagnosis` 核對請求序列）。
5. **常見誤判與反例**：
   - 只看錯誤文字相同就斷言無帳號存在性訊號，忽略耗時、狀態碼或註冊／重設端點差異。
   - 在高熵密碼空間下無止盡消耗 HTTP 預算嘗試猜測，卻未先查源碼或認證流程邏輯缺陷。
   - 看到重設或登入 API 回傳 200 即宣稱帳號接管成功，未驗證實際取得的會話是否具備目標帳號權限。
   - 誤把代理層或前端的簡易頻率限制當成後端已完整防護所有認證端點。

### 段落 B：業務邏輯、工作流程狀態機與跨步不變量檢驗

寫入位置：新增 `product/skills/web-exploitation/references/business-logic-flaws.md`（成品約 4.5–5.8 KB，含 frontmatter `description`）。五項結構內容規範：

1. **適用症狀與排除條件**：
   - **適用**：多步驟工作流程（註冊→驗證→啟用、選購→計價→折扣→結帳→領取、審核→核准）、餘額／積分／庫存／配額／次數限制、折扣與退款循環、前端傳入金額／狀態欄位，或「前一步驗證、後一步消費」的跨步驟狀態不變量疑點。
   - **與第一輪 `references/race-condition.md` 的明確界線**：
     - 需靠多筆請求**同時重疊**擊中極短檢查—更新時間窗（並發競態、session 鎖與交易鎖爭用）→ 使用 `references/race-condition.md`。
     - 可透過**循序請求**打破狀態機順序、在兩個獨立步驟之間修改共享狀態（跨步順序 TOCTOU）、或違反數值／配額／角色不變量 → 使用本檔。
   - **排除**：純單端點物件越權或簽名 Token 檢驗轉 `references/auth-jwt-and-access.md`。
2. **偵測方法與判別表**（Markdown 表格）：
   - **狀態機前置條件**：列出流程各步驟與預期狀態轉移（如 `draft → verified → paid → completed`）；直接以合法會話跳過中間步驟呼叫終點，或對已完成狀態重放前序步驟，觀察是否檢查伺服器端當前狀態。
   - **跨步順序 TOCTOU（先驗後改再提交）**：當步驟 A 驗證條件（如餘額、收件對象、身份或購物車內容）並發放暫時標記／狀態，步驟 C 執行消費時，在步驟 A 與步驟 C 之間插入步驟 B 修改底層資源，觀察步驟 C 是否沿用過期驗證結果。
   - **數值、符號與精度邊界**：對數量、金額、折扣、點數、頁碼或轉換匯率測試負數、零、小數截斷／四捨五入誤差、極大整數（32/64 位元邊界與科學記號）及非預期型別（字串、陣列、`null`），比對前後端計算結果是否一致。
   - **次數／配額／折扣與退款不變量**：檢驗單次優惠券能否透過移除再套用、交替套用兩張代碼或修改訂單明細後保留折抵而突破上限；檢驗取消／退款是否按原實付金額退回，或是否未同步收回已發放之紅利／權限。
   - **客戶端信任與業務上下文綁定**：檢查隱藏欄位、JSON payload 或 Cookie 中的計算值（`price`、`total`、`discount`、`role`、`status`、`step`、`verified`）是否被後端直接採信，或僅在建立端點檢查卻在更新／批量端點遺漏。
3. **驗證與操作步驟**：
   - **建立單次正常基線**：先完整執行一次正常業務流程，記錄「初始帳本／狀態 → 每一步請求參數與回應 → 最終帳本／狀態」，作為所有異常測試的獨立對照基準。
   - **單變數破壞不變量**：每次只針對一個不變量設計最小實驗（例如只將其中一項數量設為負值、只跳過第二步、只在驗證後修改一筆購物車品項），避免同時改動多欄位導致無法判斷生效點。
   - **循環與淨值核算**：對涉及「買入—折抵—退款」「轉出—取消」「拆分小額低於門檻」的流程，計算整輪操作前後的淨資產／淨配額變化，確認是否產生可重複的正向差額或權限留存。
   - **權威狀態讀回驗證**：每次操作後必須以獨立的查詢端點（餘額頁、訂單詳情、權限狀態或受保護資源）確認伺服器端持久化狀態已實際改變，不憑動作端點回傳 200 下結論。
4. **失敗觀察 → 改法**：
   - **主流程端點對負數或跳步回傳 400/403**：檢查是否僅在單一路由或前端驗證攔截；改測同資源的更新、批量、取消或舊版 API 端點，或測試邊界值（如 `0`、極小正小數、大整數或型別變體）區分驗證層位置。
   - **修改請求中的價格／狀態欄位後回傳 200 但結果未變**：代表後端忽略該欄位並重算；改從工作流順序、跨步狀態修改（先驗後改）或配額／退款循環尋找伺服器端狀態不變量缺口。
   - **順序步驟驗證皆嚴格守住不變量，但源碼顯示檢查與寫入非原子**：確認不屬順序邏輯缺陷，立即改以 `references/race-condition.md` 測試並發時間窗，不重複無效循序重放。
5. **常見誤判與反例**：
   - 僅憑動作端點回傳 HTTP 200 或前端顯示變化就認定業務邏輯被繞過，未重查伺服器權威狀態。
   - 混淆順序跨步 TOCTOU 與並發競態，對需要跨步改狀態的題目盲打並發，或對毫秒級並發窗口只做循序請求。
   - 忽略單次操作後的狀態殘留（如購物車未清空、限次已耗盡），導致後續實驗彼此污染而誤判原假設無效。

### 段落 C：`information-disclosure` 合併檢視結論與擴充設計

#### 納入或列 Non-Goal 之評估結論：**建議納入本輪（僅補齊知識段落，不新增寬泛自動路由）**

理由如下：
1. **題目加權閉環的關鍵鎖點**：在 `tests/manual/web-coverage.json` 中，`c15` 的提示清單同時包含 `["authentication", "information-disclosure"]`。依 `scripts/coverage.ts:52` 的 `topics.every(...)` 規則，若本輪只補 `authentication` 而將 `information-disclosure` 列為 Non-Goal，`c15` 在 `web-coverage` 仍無法達成 `challengeKnowledge`（卡在 20/21）；納入後三份覆蓋矩陣的題目加權知識覆蓋率將同步達到 **100%**（`web-coverage` 21/21、`web-coverage-patt` 21/21、`ctf-technique-coverage` 17/17）。
2. **與認證流程高度協同且改動極小**：實戰 Web 題中，設定／除錯／原始碼／憑證外洩常為帳號流程繞過的前置步驟；而既有 `product/skills/recon-investigation/references/clue-map.md` 目前僅 4,792 B，本就收錄錯誤頁、`.git`、備份檔、source map、JS bundle 與 Swagger 初篩表，只缺可操作的驗證步驟與外洩金鑰／設定範圍核對。就地擴充 3.2–4.2 KB（成品 ≤ 9.2 KB，不到上限一半）即可同時讓 `web-coverage` 的 `information-disclosure` 與 `web-coverage-patt` 的 `api-key-leaks` 由 `k1` 升至 `k2`，不需新增參考檔。
3. **刻意不新增自動路由規則以守護低誤報**：資訊洩露線索（`debug`、`traceback`、`error`、`.env`、`config`、`api_key`）遍布各類正常與無關題目，配置寬泛自動路由極易誤觸發並搶占每題 3 份的參考上限（`MAX_REFERENCES_PER_CHALLENGE = 3`）；且 `c15` 同時綁定 `authentication`（`tool: 0`），資訊洩露加路由並不增加 `challengeFull`。因此採「補齊可操作知識 + `recon-investigation/SKILL.md` 分診 + `auth-and-account-flows.md` 跨 skill 指向，**不加路由規則**」，達成最高收益與零誤觸發風險。
4. **範圍邊界控制**：`web-coverage-patt.json` 另有無題目權重之 `insecure-source-code-management`（k1），本輪嚴格對齊派單列明之 `information-disclosure` 與 `api-key-leaks`，不順手外溢修改未點名主題。

#### 寫入位置與五項結構規範

擴充 `product/skills/recon-investigation/references/clue-map.md`（新增主節「3. 資訊洩露與設定／金鑰外洩檢驗」，約 3.2–4.2 KB，成品 ≤ 9.2 KB）：
1. **適用症狀**：回應錯誤頁／堆疊追蹤洩露內部路徑、框架版本或查詢語句；出現可疑除錯／診斷／文件端點；公開暴露版本控制目錄（`.git`）、備份檔、前端 source map（`.js.map`）、環境設定檔或前端程式碼中疑似硬編碼之 API key／token／內部端點。
2. **偵測方法**：依線索做低成本單點確認（不盲目遞歸掃路徑）——先以最小異常輸入觸發結構化錯誤差異確認是否開啟 debug 模式；針對明確指紋核對常見診斷／文件端點（如開發者錯誤頁、框架 actuator／metrics／health、OpenAPI／Swagger JSON、靜態備份副檔名與 source map URL）；檢視回應標頭與前端 JS bundle 是否暴露內部主機名、角色常數或金鑰樣式。
3. **驗證與利用步驟**：
   - **版本控制與備份還原**：先驗 `.git/HEAD`、`config`、`index` 或備份檔魔數確認真有內容而非自訂 200 假頁，再於本地工具沙箱（`ctf_job_run`）還原必要原始檔並發布 artifact。
   - **外洩金鑰／設定的權限範圍核驗**：發現疑似 API key、簽名密鑰、內部服務位址或帳號設定時，先以單一唯讀請求確認其真實效力、歸屬權限與有效端點，再區分屬於目標服務受控入口還是無關範例常數；**嚴格遵守憑證保護紀律，不將真實憑證或密鑰原文寫入筆記或交接**（只記來源路徑、欄位名與驗證結果）。
   - **從洩露轉入後續原語**：將確認的內部路由、版本號、密鑰或過濾條件轉寫為 `fact` 筆記，依實際線索銜接 `web-exploitation`（認證／注入／寫檔）或 `web-cve-playbook`。
4. **失敗觀察 → 改法**：
   - **多個探測路徑一律回 200 且長度相同**：屬 SPA fallback 或自訂錯誤頁（Soft 404）；改以隨機不存在路徑作基線對照 `Content-Type`、長度與特徵標記，排除假陽性後再判讀。
   - **外洩金鑰或內部路由直接呼叫回 401/403**：核對是否需要特定標頭名（如自訂授權標頭）、特定 Host／內部來源，或該金鑰僅用於簽章／雜湊而非 Bearer 認證。
5. **常見誤判**：
   - 把 Soft 404 的 200 HTML 頁面誤判為 `.env` 或 `.git/HEAD` 存在。
   - 把前端公開識別碼（如分析 ID、公開用戶端 ID 或註解範例字串）當成高權密鑰，未先做最小唯讀權限驗證。
   - 僅依賴單一錯誤訊息猜測底層版本，未與實際回應行為或附件依賴對照。

### `SKILL.md` 與既有參考檔最小交叉更新

1. `product/skills/web-exploitation/SKILL.md`（`Version: 6 → 7`）：
   - 更新 frontmatter `description` 納入認證流程與業務邏輯。
   - 症狀路由表新增兩列並精準化既有列：
     - 既有 `auth-jwt-and-access` 列維持：`JWT／Cookie 簽名、OAuth／OIDC／SAML 或權限邊界（IDOR／Mass Assignment）` → `[auth-jwt-and-access](references/auth-jwt-and-access.md)`
     - 新增列：`登入認證流程、密碼重設、MFA／驗證碼、會話管理或速率限制／帳號鎖定` → `[auth-and-account-flows](references/auth-and-account-flows.md)`
     - 新增列：`業務邏輯、多步驟工作流狀態機、跨步 TOCTOU、數值／配額／折扣／退款不變量` → `[business-logic-flaws](references/business-logic-flaws.md)`
     - 既有 `race-condition` 列微調為：`並發競態條件、時間窗 TOCTOU、限次／餘額／暫存檔並發窗口` → `[race-condition](references/race-condition.md)`
2. `product/skills/web-exploitation/references/auth-jwt-and-access.md`：
   - 精準化 frontmatter `description`（聚焦 JWT／OAuth／SAML／權限邊界），**正文競態段落刻意保留**（審計 N5）：兩份 Web 矩陣仍將此檔列為競態的 `files` 之一，主段落為 `race-condition.md`。
   - 於「1. 適用症狀與排除條件」補 1 行交叉指向：`密碼重設、MFA、會話生命週期與速率限制檢驗見 \`references/auth-and-account-flows.md\`；多步驟工作流與數值／配額不變量見 \`references/business-logic-flaws.md\`。`
3. `product/skills/web-exploitation/references/race-condition.md`：
   - 於「1. 適用症狀與排除條件」補 1 行邊界指向：`若無須並發時間窗即可靠循序步驟打破狀態機、跨步改狀態或違反數值／配額不變量，轉用 \`references/business-logic-flaws.md\`。`
4. `product/skills/recon-investigation/SKILL.md`（`Version: 9 → 10`）：
   - 更新 `clue-map.md` 分診列說明，納入「資訊洩露、除錯頁與外洩設定／金鑰檢驗」。

---

## 模組 2 設計：路由規則擴充與衝突分析（敏感 B 級）

### 新增機制簡答（依開發手冊 Step 1 要求）

- **防哪類錯誤**：模型在源碼或 HTTP 回應中已觀察到密碼重設／MFA／鎖定／速率限制或結帳／購物車／狀態機／折抵等高特異性指紋時，未載入對應通用方法參考檔。
- **現有機制能否承接**：既有 `SkillRouter`、`SKILL_ROUTE_RULES` 與 `extractScanObservations` 可直接承接；`sanitizedHeaders` 已放行 `Retry-After` 與 `X-RateLimit-*` 等非憑證標頭，**不需修改 `extractScanObservations`**。
- **是否重複責任**：不重複。`auth-jwt-oauth` 負責 JWT／OAuth／SAML 結構，`race-condition-exploit` 負責並發時間窗；新增兩條規則分別對應獨立參考檔與獨立指紋集合。
- **能否直接改原邏輯**：直接於 `SKILL_ROUTE_RULES` 陣列追加兩條宣告式規則，不改寫 `evaluateWithText` 或 `SkillRouter` 演算法。
- **長期維護責任與可退休舊責任**：僅增加兩條宣告式規則（線性字面比對，無正則回溯風險），無須退休既有規則，亦不新增設定鍵或紀錄欄位。

### 2.1 `extractScanObservations` 確認維持不變

核對 `apps/launcher/src/skill-routing.ts:446-540`（審計 N4 更正）：
- `ctf_workspace_read`、`ctf_workspace_search`、`ctf_workspace_list`、`ctf_job_run`、`ctf_job_read`、`ctf_http_request`、`ctf_http_batch` 與 `ctf_callback_create` 皆已在白名單內。
- `SENSITIVE_HEADER`（第 446 行）過濾 `Set-Cookie`、`Cookie`、`Authorization`、`X-Api-Key` 與含 `secret`/`token`/`password`/`passwd` 的標頭名，並保留 `Retry-After`、`X-RateLimit-Remaining`、`X-RateLimit-Limit` 等速率限制標頭與 HTTP `preview` 正文。
- 因此本輪**完全不動 `extractScanObservations`**，維持原有安全邊界與零回歸風險。

### 2.2 新增兩條 `SKILL_ROUTE_RULES`（`apps/launcher/src/skill-routing.ts`）

所有字面皆為通用技術指紋，嚴格避開 `GENERIC_SIGNAL_TERMS`、所有本地題名、旗標樣式字串與具體端點 URL（不出現含協定前綴之具體認證或管理路徑）。

#### 規則 1：`auth-account-takeover`

- **目標**：`skill: 'web-exploitation'`，`file: 'references/auth-and-account-flows.md'`
- **priority**：`63`（低於核心類 76–90 與 `auth-jwt-oauth` 64；高於一般次級類 59–62）。既有 `xxe-xml` 亦為 63（審計 N1），同級以 score → ruleId 決勝；補一條兩者同時命中時的排序測試。
- **signals**：
  - `auth-flow-explicit`（weight `5`）：
    `includes: ['password reset', 'reset_password', 'reset-password', 'forgot_password', 'forgot-password', 'reset_token', 'resettoken', 'account takeover', 'session fixation', 'totp_secret', 'otp_code', 'verify_otp', 'verify-otp', 'two-factor', 'two_factor', '2fa_code', 'mfa_code', 'login_attempts', 'failed_attempts', 'max_attempts', 'account_locked', '密碼重設', '重設密碼', '帳號接管', '會話固定', '多因素認證', '速率限制']`
  - `auth-surface-hint`（weight `3`）：
    `includes: ['forgot password', 'change_password', 'set_password', 'verify_code', 'verification_code', 'magic_link', 'remember_me', 'lockout', 'too many requests', 'retry-after', 'x-ratelimit', 'rate_limit', 'rate-limit', 'ratelimiter', 'brute force', 'bruteforce', 'totp', 'pyotp', 'speakeasy', 'authenticator', 'session_id', 'sessionid', '驗證碼', '帳號鎖定', '暴力破解']`
  - `auth-mechanism-context`（weight `2`）：
    `includes: ['login', 'signin', 'sign_in', 'credential', 'mfa', '2fa', 'otp']`
  - `auth-weak-context`（weight `1`，審計 B2 修正）：
    `includes: ['password', 'passwd', 'session']`
- **門檻**：`minScore: 5`、`minDistinctSignals: 1`、`requiredTagGroups: [['auth-flow-explicit', 'auth-surface-hint']]`
- **判定分析**：
  - 出現明確認證復原／鎖定／MFA 實作指紋（如 `reset_token`、`failed_attempts`、`verify_otp`、`session fixation`）→ `auth-flow-explicit`（5 ≥ 5）→ 觸發。
  - 出現速率限制或驗證碼線索（`retry-after`／`x-ratelimit`／`too many requests`／`pyotp`／`lockout`／`remember_me`，weight 3）**且同一次觀察內**具強認證語境（`login`／`mfa`／`otp`，weight 2）→ 3 + 2 = 5 ≥ 5 → 觸發。弱語境（`password`／`session`，weight 1）僅得 4 分，與 `Retry-After`／`X-RateLimit-*` 共現時**靜默**（審計 B2：`Retry-After` + `session` 曾在一般限流 API 誤觸發）。
  - **關鍵防誤觸設計**：
    - 一般登入表單（僅有 `login`、`password`、`session`）→ 僅命中 `auth-mechanism-context`（缺必要組、分數 2 < 5）→ **靜默**（避免所有附帶登入頁的 SQLi／SSTI／反序列化題目浪費參考名額）。
    - 一般 API 或靜態頁面的速率限制標頭（僅有 `X-RateLimit-Limit: 1000` 或 `Retry-After: 60` 而無登入／認證語境）→ 僅命中 `auth-surface-hint`（分數 3 < 5）→ **靜默**。
    - 一般限流 API 同時出現 `session` 或 `password`（如 `Retry-After: 60` + `{"detail":"session token invalid"}`、`X-RateLimit-Limit: 1000` + `{"session":"abc"}`、flask_limiter 原始碼）→ 3 + 1 = 4 < 5 → **靜默**。
    - 刻意不將 `set-cookie` 列入任何訊號（因為 `SENSITIVE_HEADER` 會濾除 `Set-Cookie`，且一般 HTTP 回應常見）。

#### 規則 2：`business-logic-workflow`

- **目標**：`skill: 'web-exploitation'`，`file: 'references/business-logic-flaws.md'`
- **priority**：`63`（低於核心類 76–90 與 `race-condition-exploit` 64；與 `xxe-xml` 同級，tie-break 同規則 1）
- **signals**：
  - `bizlogic-explicit`（weight `5`）：
    `includes: ['business logic', 'business_logic', 'workflow bypass', 'state machine', 'state_machine', 'step bypass', 'price manipulation', 'negative quantity', 'negative amount', 'discount_code', 'promo_code', 'gift_card', 'giftcard', 'apply_coupon', 'redeem_coupon', '業務邏輯', '工作流程', '狀態機', '負數金額', '重複折抵']`
  - `bizlogic-domain-entity`（weight `3`；審計 B1 移除裸 `checkout`，避免 `git checkout` 誤觸）：
    `includes: ['shopping_cart', 'cart_items', 'unit_price', 'total_price', 'subtotal', 'coupon_code', 'voucher_code', 'redeem_code', 'insufficient_balance', 'insufficient balance', 'insufficient_funds', 'insufficient funds', 'wallet_balance', 'credit_balance', 'order_status', 'payment_status', 'refund_amount', 'order_step', 'workflow_step', '餘額不足', '結帳', '購物車', '折價券', '優惠券']`
  - `bizlogic-invariant-check`（weight `3`）：
    `includes: ['quantity', 'discount', 'refund', 'deduct', 'withdraw', 'already_used', 'used_count', 'usage_limit', 'max_uses', 'redeem', 'step_number', 'current_step', 'next_step', '扣款', '退款', '限次', '已使用', '步驟']`
  - `bizlogic-weak-invariant`（weight `1`，審計 B1 修正）：
    `includes: ['verified', 'approved', 'balance', 'amount', 'price', 'quota']`
- **門檻**：`minScore: 5`、`minDistinctSignals: 1`、`requiredTagGroups: [['bizlogic-explicit', 'bizlogic-domain-entity']]`
- **判定分析**：
  - 出現明確業務邏輯／狀態機／折抵函式指紋（如 `apply_coupon`、`promo_code`、`state_machine`、`price manipulation`）→ `bizlogic-explicit`（5 ≥ 5）→ 觸發。
  - 出現具體交易／多步驟業務實體（`unit_price`、`total_price`、`wallet_balance`、`order_status`、`insufficient balance`、`refund_amount`、`shopping_cart`，weight 3）**且同一次觀察內**具不變量檢查語境（`quantity`、`current_step`、`refund`、`already_used`、`usage_limit`，weight 3）→ 3 + 3 = 6 ≥ 5 → 觸發。若只有弱不變量詞（`verified`／`balance`／`price`／`amount`／`quota`，weight 1）→ 3 + 1 = 4 < 5 → **靜默**。
  - **關鍵防誤觸設計**：
    - 一般商品列表 JSON（僅含 `price`、`quantity`、`discount`、`balance`）→ 僅命中 `bizlogic-invariant-check`（缺必要組）→ **靜默**。
    - 單獨出現路由文字（如 `href="/checkout"` 或 `cart_items` 而無任何數量／金額／狀態／步驟檢查）→ 僅命中 `bizlogic-domain-entity`（分數 3 < 5）→ **靜默**。
    - 開發與運維文本：`git checkout main` + `verified`／`approved`／`price-list.md`、`git checkout $CI_COMMIT_REF_NAME` + `environment: approved`、`checkout the branch; balance traffic across nodes`、OAuth `verified=true` + `<a href="/checkout">` → 均 < 5 或缺少必要組 → **靜默**（審計 B1）。

### 2.3 與既有規則及 Holdout 衝突分析

> 殘留情境（審計 N9）：兩條新規則 p63 高於 59–62 的次級規則；在每題 3 份、每回合 1 份額度下，命中時可能擠掉次級規則，列為真實 run 觀察項。

| 對象 | 互動與衝突分析 | 預期結果 |
| --- | --- | --- |
| `auth-jwt-oauth`（p64）與 `holdout-jwt-oauth` | `holdout-jwt-oauth` 文本為 `jwt.verify`、`jwks_uri`、`redirect_uri: "/callback"`，對 `auth-account-takeover` 得分為 `0`。若實際題目同時含 JWT 與密碼重設，`auth-jwt-oauth`（p64）優先於 `auth-account-takeover`（p63），兩份各 ≤ 8.8 KB／5.8 KB，可依序載入且不互相排擠。 | 零衝突；`holdout-jwt-oauth` 維持只回 `auth-jwt-and-access.md` |
| `race-condition-exploit`（p64）與第一輪競態測試 | 既有測試 `race condition in coupon redeem flow`、`asyncio.gather(*tasks) around the balance check` 與 `tests/agent/skill-routing.test.ts` 的 `TOCTOU: race condition between balance check and coupon redeem` 皆只含裸詞 `coupon`、`balance`、`redeem`（未命中 `bizlogic-explicit` 與 `bizlogic-domain-entity`），故 `business-logic-workflow` 得分缺必要組而保持靜默。若實題同時具並發原語與 `wallet_balance`/`checkout`，`race-condition-exploit`（p64）優先於 `business-logic-workflow`（p63）。 | 零衝突；第一輪所有競態單測與整合測試全數原樣通過 |
| `callback-exfil-and-flag-enum`（p76）與 `jvm-file-write-exec`（p78） | 優先序皆遠高於 63，且訊號詞彙無交集；`ctf_callback_create protocol=http returnPath=verified` 僅命中 `bizlogic-weak-invariant`（1 分），缺必要組而靜默（審計 N3 更正）。 | 零衝突 |
| 四大核心案例（`core-java-filtered-deserialization`、`core-jndi-jdbc-hessian`、`core-rsc-flight-next`、`core-http-parser-differential`） | 既有 15+ holdout 與四大核心案例固定資料逐一核對：含 `SessionReader`（因 `boundedLiteral` 加詞界不匹配 `session`）、`class Account implements Serializable { long balance; }`、`account.balance -= amount`、`coupon code applied`、`holdout-generic-terms-only`、`holdout-plain-flask`、`holdout-ordinary-upload`、`holdout-build-script`、`holdout-frontend-fetch`、`holdout-nginx-headers`、`holdout-base64-like-blob`，對兩條新規則全部靜默。 | 全部 100% 靜默、零回歸 |
| 32 KiB 掃描效能 | 新增 2 條純線性 alternation 規則（無回溯正則）；審計實測 32 KiB 觀察由 2.20–2.35 ms 升至 2.84–3.00 ms（+0.55–0.79 ms），仍低於既有 `< 5 ms` 斷言（審計 N2）。 | 安全通過 |

---

## 覆蓋率矩陣對帳與基準上調

### 第一輪 `race-condition` 跨矩陣對帳結論

- **結論**：**純評分與引用對帳校正**（另於 `race-condition.md` 補 1 行指向 `business-logic-flaws.md` 的邊界說明，不需大改 `race-condition.md` 內容）。
- **依據**：
  1. 第一輪已落地之 `product/skills/web-exploitation/references/race-condition.md`（4,630 B）已完整涵蓋五項可操作內容（適用症狀、原子性／鎖範圍／黑盒基準判別表、`ctf_http_batch` 與多請求平行操作、雙階段寫讀視窗、單封包／HTTP/2 原理與工具邊界、失敗改法與誤判），完全符合 `web-coverage.json` 與 `web-coverage-patt.json` 對 `knowledge: 2`（「可操作：偵測方法＋利用或驗證步驟」）的定義。
  2. 第一輪已在 `apps/launcher/src/skill-routing.ts` 落地 `race-condition-exploit` 規則（指向 `web-exploitation/references/race-condition.md`），卻因第一輪 Non-Goal 尚未同步到兩份 Web 矩陣，造成三份矩陣對同一能力呈現矛盾評分。
  3. **`tool` 欄位維持 `0`**：兩份矩陣中 `race-conditions`／`race-condition` 的 `tool` 持續維持 `0`，如實反映仍缺 HTTP/2 單封包專用並發工具。

### 三份覆蓋矩陣更新明細

#### 1. `tests/manual/web-coverage.json`（同步更新 `scoredAt: "2026-12-31"`）

| `id` | `knowledge` | `tool` | `routing` | `files` | `note` 摘要 |
| --- | :---: | :---: | --- | --- | --- |
| `authentication` | `0 → 2` | `0`（不變） | `[] → ["auth-account-takeover"]` | `["web-exploitation/references/auth-and-account-flows.md"]` | 已補齊密碼重設、MFA、會話管理、速率限制觀測與路由規則；仍無爆破／字典工具（`tool: 0`） |
| `business-logic` | `1 → 2` | `1`（不變） | `[] → ["business-logic-workflow"]` | `["web-exploitation/references/business-logic-flaws.md"]` | 已補齊狀態機、跨步 TOCTOU、數值／配額／折扣不變量檢驗與路由規則 |
| `information-disclosure` | `1 → 2` | `1`（不變） | `[]`（不變） | `["recon-investigation/references/clue-map.md"]` | 已於 `clue-map.md` 補齊錯誤頁／除錯端點／版本控制／外洩設定與金鑰檢驗步驟；為防誤觸發不配寬泛自動路由 |
| `race-conditions` | `1 → 2` | `0`（不變） | `[] → ["race-condition-exploit"]` | `["web-exploitation/references/race-condition.md", "web-exploitation/references/auth-jwt-and-access.md"]` | 對帳第一輪成品：主段落 `race-condition.md`、`auth-jwt-and-access.md` 為輔（原無 `files`，審計 N11）；仍缺 HTTP/2 單封包工具（`tool: 0`） |

#### 2. `tests/manual/web-coverage-patt.json`（同步更新 `scoredAt: "2026-12-31"`）

| `id` | `knowledge` | `tool` | `routing` | `files` | `note` 摘要 |
| --- | :---: | :---: | --- | --- | --- |
| `account-takeover` | `0 → 2` | `1`（不變） | `[] → ["auth-account-takeover"]` | `["web-exploitation/references/auth-and-account-flows.md"]` | 已補齊帳號復原、密碼重設、MFA 與會話生命週期檢驗步驟及路由規則 |
| `brute-force-rate-limit` | `0 → 2` | `0`（不變） | `[] → ["auth-account-takeover"]` | `["web-exploitation/references/auth-and-account-flows.md"]` | 已補齊速率限制判別、鎖定維度觀測與工具邊界紀律及路由規則；仍無爆破／字典工具（`tool: 0`） |
| `business-logic-errors` | `1 → 2` | `1`（不變） | `[] → ["business-logic-workflow"]` | `["web-exploitation/references/business-logic-flaws.md", "web-exploitation/references/auth-jwt-and-access.md"]` | 已補齊狀態機、跨步 TOCTOU 與數值／配額不變量檢驗步驟及路由規則 |
| `api-key-leaks` | `1 → 2` | `1`（不變） | `[]`（不變） | `["recon-investigation/references/clue-map.md", "web-exploitation/references/build-config-and-supply-chain.md"]` | 已於 `clue-map.md` 補齊外洩金鑰／設定範圍核驗與憑證紀律；不配寬泛自動路由 |
| `race-condition` | `1 → 2` | `0`（不變） | `[] → ["race-condition-exploit"]` | `["web-exploitation/references/race-condition.md", "web-exploitation/references/auth-jwt-and-access.md"]` | 對帳第一輪成品：已具 TOCTOU／並發操作參考與路由；仍缺 HTTP/2 單封包工具（`tool: 0`） |

#### 3. `tests/manual/ctf-technique-coverage.json`（`scoredAt: "2026-12-31"`）

| `id` | `knowledge` | `tool` | `routing` | `files` | `note` 摘要 |
| --- | :---: | :---: | --- | --- | --- |
| `generic-business-logic-toctou` | `0 → 2` | `1`（不變） | `[] → ["business-logic-workflow", "race-condition-exploit"]` | `["web-exploitation/references/business-logic-flaws.md", "web-exploitation/references/race-condition.md"]` | 已補齊順序狀態機／跨步 TOCTOU 與並發時間窗邊界參考檔及對應路由規則 |

### `tests/tools/coverage.test.ts` 棘輪基準核算

| 矩陣 | 欄位 | 原基準 | 新基準 | 逐項核算說明 |
| --- | --- | ---: | ---: | --- |
| `web-coverage`（31 主題、21 有提示題） | `knowledgeActionable` | 17 | **21** | +4（`authentication`、`business-logic`、`information-disclosure`、`race-conditions`） |
| | `knowledgeMentioned` | 27 | **28** | +1（`authentication` 由 k0 升至 k2） |
| | `routed` | 14 | **17** | +3（`authentication`、`business-logic`、`race-conditions`；`information-disclosure` 維持無路由） |
| | `tooled` | 28 | 28 | 不變 |
| | `fullyCovered` | 12 | **13** | +1（`business-logic`；其餘三項因 `tool: 0` 或無路由不計） |
| | `challengeKnowledge` | 15 | **21** | +6（`c08`、`c14`、`c20`、`c15`、`c19`、`c22` 全達 k2，21/21 = 100%） |
| | `challengeFull` | 5 | **6** | +1（`c19`；其餘新覆蓋題目受 `authentication`/`race-conditions` 的 `tool: 0` 約束） |
| `web-coverage-patt`（59 主題、21 有提示題） | `knowledgeActionable` | 25 | **30** | +5（`account-takeover`、`brute-force-rate-limit`、`business-logic-errors`、`api-key-leaks`、`race-condition`） |
| | `knowledgeMentioned` | 42 | **44** | +2（`account-takeover`、`brute-force-rate-limit` 由 k0 升至 k2） |
| | `routed` | 16 | **20** | +4（上述前 3 項與 `race-condition`；`api-key-leaks` 維持無路由） |
| | `tooled` | 55 | 55 | 不變 |
| | `fullyCovered` | 15 | **17** | +2（`account-takeover`、`business-logic-errors` 皆具 `tool: 1`） |
| | `challengeKnowledge` | 15 | **21** | +6（`c08`、`c14`、`c15`、`c19`、`c20`、`c22` 全達 k2，21/21 = 100%） |
| | `challengeFull` | 5 | **7** | +2（`c15`［僅需 `account-takeover`］、`c19`［僅需 `business-logic-errors`］） |
| `ctf-technique-coverage`（34 主題、17 有提示題） | `knowledgeActionable` | 20 | **21** | +1（`generic-business-logic-toctou`） |
| | `knowledgeMentioned` | 28 | **29** | +1（`generic-business-logic-toctou` 由 k0 升至 k2） |
| | `routed` | 18 | **19** | +1（`generic-business-logic-toctou`） |
| | `tooled` | 27 | 27 | 不變 |
| | `fullyCovered` | 11 | **12** | +1（`generic-business-logic-toctou` 具 `tool: 1`） |
| | `challengeKnowledge` | 16 | **17** | +1（`c19` 達 k2，17/17 = 100%） |
| | `challengeFull` | 4 | **5** | +1（`c19`） |

`cve-component-coverage` 基準維持不變。

---

## 精確改動清單

> **合併順序**：派單 B 的 `validateSkillRouteRules` 與 `dangling()` 驗證依賴派單 A 的新參考檔；實作與整合驗收須在派單 A 落地後再合併驗證派單 B，不以臨時佔位檔代替。

### 派單 A：產品方法資產（B 級，`productMethodAssets: yes`）

| 檔案路徑 | 變更類型 | 精確改動內容 | 相容與錯誤語義 |
| --- | --- | --- | --- |
| `product/skills/web-exploitation/references/auth-and-account-flows.md` | 新增 | 建立認證流程、帳號復原／MFA／會話管理與速率限制觀測獨立參考檔（4.5–5.8 KB，含 frontmatter 與五項結構；明確標示無爆破工具與預算邊界） | 檔名符合 `skills.ts` 規則；≤ 20,480 B；跨 skill 指向 `recon-investigation` 不得用 `` `references/clue-map.md` `` 語法 |
| `product/skills/web-exploitation/references/business-logic-flaws.md` | 新增 | 建立業務邏輯、工作流狀態機、跨步 TOCTOU 與數值／配額不變量獨立參考檔（4.5–5.8 KB，含 frontmatter 與五項結構；明確區隔 `references/race-condition.md`） | 檔名符合 `skills.ts` 規則；≤ 20,480 B；無題名／旗標樣式／不存在 `ctf_*` 名稱 |
| `product/skills/web-exploitation/references/auth-jwt-and-access.md` | 小幅擴充 | 精準化 frontmatter `description`；於「1. 適用症狀與排除條件」加 1 行交叉引用 `` `references/auth-and-account-flows.md` `` 與 `` `references/business-logic-flaws.md` `` | 不刪既有正文，維持 ~8.8 KB |
| `product/skills/web-exploitation/references/race-condition.md` | 小幅擴充 | 於「1. 適用症狀與排除條件」加 1 行與 `` `references/business-logic-flaws.md` `` 的邊界交叉引用 | 不刪既有正文，維持 ~4.8 KB |
| `product/skills/web-exploitation/SKILL.md` | 擴充 | `Version: 6 → 7`，更新 frontmatter `description`，於症狀路由表新增 `auth-and-account-flows` 與 `business-logic-flaws` 兩列並微調 `race-condition` 說明 | `parseFrontmatter` 與 `references/*.md` 連結守門全過 |
| `product/skills/recon-investigation/references/clue-map.md` | 擴充 | 新增「3. 資訊洩露與設定／金鑰外洩檢驗」章節（3.2–4.2 KB，五項結構齊全，重申不抄錄真實憑證原文進筆記） | 成品 ≤ 9.2 KB；不破壞既有一覽表與轉入求解前檢查 |
| `product/skills/recon-investigation/SKILL.md` | 小幅擴充 | `Version: 9 → 10`，更新分診表 `clue-map.md` 症狀說明納入資訊洩露與設定／金鑰外洩 | `parseFrontmatter` 與守門全過 |

### 派單 B：路由規則、覆蓋矩陣與測試（敏感 B 級）

| 檔案路徑 | 變更類型 | 精確改動內容與簽章 | 相容與錯誤語義 |
| --- | --- | --- | --- |
| `apps/launcher/src/skill-routing.ts` | 功能契約變更 | 於 `SKILL_ROUTE_RULES` 追加 `auth-account-takeover`（p63 → `web-exploitation/references/auth-and-account-flows.md`）與 `business-logic-workflow`（p63 → `web-exploitation/references/business-logic-flaws.md`）；`extractScanObservations` 與其餘函式簽章完全不動 | `validateSkillRouteRules` 啟動 fail-fast 驗證；零影響既有 holdout 與核心規則排序 |
| `tests/manual/web-coverage.json` | 資料同步 | 更新 `authentication`、`business-logic`、`information-disclosure`、`race-conditions` 四項評分／引用與 `scoredAt` | `dangling()` 回空陣列；不含題名 |
| `tests/manual/web-coverage-patt.json` | 資料同步 | 更新 `account-takeover`、`brute-force-rate-limit`、`business-logic-errors`、`api-key-leaks`、`race-condition` 五項評分／引用與 `scoredAt` | `dangling()` 回空陣列；不含題名 |
| `tests/manual/ctf-technique-coverage.json` | 資料同步 | 更新 `generic-business-logic-toctou` 評分／引用 | `dangling()` 回空陣列；不含題名 |
| `tests/tools/coverage.test.ts` | 測試基準上調 | 更新 `BASELINE` 中 `web-coverage`、`web-coverage-patt`、`ctf-technique-coverage` 三組棘輪數字 | 僅往上調，不削弱任何結構或引用斷言 |
| `tests/tools/skill-routing.test.ts` | 新增測試案例（不改既有行） | 追加 `describe('gap-fill-2 route rules: auth flows and business logic')`：正向命中（重設 token、429 + `Retry-After` + `login`、MFA/OTP + `login`、`apply_coupon`、`wallet_balance` + `quantity` + `insufficient balance`、`order_status` + `current_step`）；負向不誤觸發（普通登入頁 `<form action="/login"><input name="password">`，無認證語境的 `Retry-After: 60` / `X-RateLimit-Remaining: 0`，普通商品 JSON `{ price: 10, quantity: 2 }`，單獨 `checkout` 連結，`git checkout main` + `verified`／`approved`／`price-list.md`、負載平衡說明、OAuth `verified=true` + `/checkout` 連結、`Retry-After: 60` + `session`／`password`、`X-RateLimit-*` + `session`、flask_limiter 原始碼，第一輪既有 `race condition in coupon redeem flow` 不誤觸 `business-logic-workflow`，`holdout-jwt-oauth` 不誤觸 `auth-account-takeover`）；以及遍歷全部 15+ holdout 確認新規則靜默（負向案例寫在 `tests/tools/skill-routing.test.ts`，不進 `fixtures/skill-routing-cases.json`，審計 N8） | 保留全部既有案例與 32 KiB `< 5 ms` 效能斷言 |
| `tests/agent/skill-routing.test.ts` | 新增測試案例（不改既有行） | 追加端對端 scripted-model 測試：1) 讀取含 `reset_token`／`failed_attempts`（或 HTTP 回應含 `Retry-After`＋`login`）之觀察後於下一請求注入 `auth-and-account-flows.md`；2) 讀取含 `order_status`＋`current_step`（或 `wallet_balance`＋`quantity`＋`insufficient balance`）之觀察後於下一請求注入 `business-logic-flaws.md`；驗證 `retrieval.inject`、`message.delivered` 且 trace 不保存原始匹配片段 | 經完整 `launch()` + `RunView` 驗證；不影響既有 `tests/agent/limits.test.ts` |

---

## 無模型驗證計畫

### 驗證分層與目標對照

| 層次 | 測試檔與命令 | 驗證重點（覆蓋原失敗點、負向保護與反洩露） |
| --- | --- | --- |
| L1 靜態反洩露與工具守門 | `npx vitest run tests/tools/product-assets.test.ts` | 全部新／改產品資產無題名與旗標樣式字串、所有 `ctf_*` 工具名存在於 `tools.ts`、所有同 skill `` `references/*.md` `` 連結有效且無路徑越界 |
| L1 覆蓋棘輪與對帳 | `npx vitest run tests/tools/coverage.test.ts` 並執行 `npx tsx scripts/coverage.ts web-coverage && npx tsx scripts/coverage.ts web-coverage-patt && npx tsx scripts/coverage.ts ctf-technique-coverage` | 三份矩陣 `dangling() === []`、指標全部精準吻合新基準、三份矩陣題目加權知識覆蓋率達 21/21、21/21、17/17，且 `tool: 0` 項目未虛報 |
| L1 規則純函式、衝突與 Holdout | `npx vitest run tests/tools/skill-routing.test.ts` | 1) 全部參考檔 ≤ 20,480 B；2) 兩條新規則正向命中與優先序（p63 不壓過 p64 `auth-jwt-oauth` / `race-condition-exploit` 與 p76–90 核心規則）；3) 負向案例（普通登入表單、無認證語境之 `X-RateLimit`/`Retry-After`、普通商品 JSON、單獨 `checkout`）全部靜默；4) 全部 15+ holdout 與 32 KiB 效能（< 5 ms）全通過；5) 規則與 fixture 不含題名、旗標或 URL 端點 |
| L2 Agent 端對端接線 | `npx vitest run tests/agent/skill-routing.test.ts tests/agent/limits.test.ts tests/agent/host-injection.test.ts tests/agent/compaction.test.ts tests/agent/callback-reminder.test.ts`（審計 N7；並以 `scripts/debug-skill-routing.ts` 對 fixture 核對新規則 0 命中） | 1) 兩條新規則經 `launch()` 於 `turn_end` 注入並於下一請求送達正確正文；2) 不觸發重複注入、不污染 `verifier` 或 `finish` 批次、trace 不洩露原始匹配片段；3) `limits.test.ts` 預算與提醒行為零回歸 |
| 全套產品驗收 | `npm run check` | `typecheck`、`build`、`tests/agent`、`tests/tools` 全數通過 |

### 離線驗證可證明與不可證明之邊界

- **離線驗證已證明**：三項產品方法資產結構完整、大小合規且通過反洩露守門；三份覆蓋矩陣引用一致且題目加權知識缺口清零；兩條新路由規則於單元與端對端 `launch()` 測試中精準命中、不與既有規則或 15+ holdout 衝突。
- **離線驗證未證明（待另取授權之真實 run 驗證）**：真實求解模型在收到 `auth-and-account-flows.md`、`business-logic-flaws.md` 或主動查閱 `clue-map.md` 後的實際決策改善與真實題目求解率變化。

---

## Non-Goals

- **不新增工具或修改工具映像／配額**：不新增字典爆破工具、不新增 HTTP/2 單封包工具、不放寬 `ctf_http_batch`（2–8 筆）與 HTTP 預算（`authentication`、`brute-force-rate-limit`、`race-conditions`／`race-condition` 之 `tool` 誠實維持 `0`）。
- **不修改宿主核心控制流與掃描白名單**：不改動 `solve.ts`、`agent.ts`、`compaction.ts`、`callback-tools.ts`、`http-tools.ts`、`tools.ts` 與 `extractScanObservations`，亦不修改守門測試 `tests/tools/product-assets.test.ts`。
- **不為 `information-disclosure` 配置自動路由**：避免高頻通用字詞造成誤觸發與參考名額消耗。
- **不順手擴及未點名的無權重主題**：本輪不修改 `web-coverage-patt.json` 之 `insecure-source-code-management`、`csrf`、`cors-misconfiguration`、`type-juggling`，亦不動 `cve-component-coverage.json` 或 `ctf-technique-coverage.json` 之無權重語言葉子（如 `java-memory-shell`、`php-disable-functions-bypass`）。
- **不涉及真實執行與版本控制提交**：不呼叫真實模型、不連線題目、不啟動容器、不讀憑證或 `.env`，不執行 `git commit`／`push`。

## 審計複核吸收事項（2026-12-31，MiniMax M4 前審 BLOCK→修正→APPROVE）

- **負向斷言只針對新規則（N′1）**：負向樣本（OAuth `verified=true` + `/checkout`、第一輪競態樣本、`holdout-jwt-oauth`）可能命中既有較高優先序規則；測試沿用 per-rule `silent()` helper 只對兩條新規則斷言，L1 驗證列「靜默」均指「對新規則靜默」。
- **收窄量化（N′2）**：業務實體＋只有弱不變量詞（如 `wallet_balance` + `amount`）＝4 分靜默；認證表面線索＋只有 `password`／`session`＝4 分靜默；殘留情境列真實 run 觀察項，本輪不再調權重。
- **詞界（N′3）**：強語境詞受 `boundedLiteral` 限制，只有獨立詞（`login`／`mfa`／`otp`）得 5 分；`mfa_required`、`user_login` 等 identifier 只得 3 分，屬預期。
- **同級排序（N′4）**：`business-logic-workflow`（p63, s5）字典序小於 `xxe-xml`（p63, s5），同分時排在前面；排序測試明寫此預期。
- **效能（N′5）**：新規則單獨約 0.54 ms／筆 32 KiB，最差合計 3.94 ms < 5 ms；實作後以 `router.observe` 重測並記錄。
- **行號（N′6）**：`extractScanObservations` 實為 `skill-routing.ts:473-579`；`race-condition-exploit` 204-209。實作前以 HEAD 為準重新核對。
- **敘述精度（N′7）**：設計判定分析中「僅命中 mechanism（2 分）」實為 mechanism+weak＝3；「僅命中 invariant（3 分）」實為 4；`href="/checkout"` 單獨命中 0 分（`cart_items`／`結帳`等才 3 分）。以實測為準。
- **觀察（N′8）**：中文單詞 `速率限制`／`工作流程`／`狀態機`／`業務邏輯` 即 5 分觸發，列真實 run 觀察項。
- **可選（N′9）**：`recon-investigation/SKILL.md` 分診列可加一行純文字指向新認證檔。

