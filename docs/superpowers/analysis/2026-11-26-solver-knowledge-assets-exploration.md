# 解題知識補齊：滲透 skill／reference 設計、業界題型劃分與開源倉庫調研（2026-11-26）

**狀態（2026-11-28）：已併入。** §1–§4 與 §6 的設計決定已正式併入 [Web 解題知識資產與觸發機制](../specs/2026-11-28-design-v1-web-knowledge-assets-and-triggering.md)，§5 倉庫的一手 License 與結構核對已併入 [開源調研 §7.10](2026-11-12-open-source-ctf-skill-survey.md#710-第三批新增與一手補核存取-2026-11-28)。原探索稿保留供追溯，現行設計以該詳細 design 為準。

## 1. 目標與約束

**目標。** 把滲透／利用／解題知識預先放進 `product/skills` 與 reference，補齊 Solver（flash 級模型）的知識短板。具體訴求：文件上傳下載的利用方式、「什麼情況更容易發現利用點」的攻擊面啟發式、recon 的線索→搜索方向、CVE 知識（擔心模型遇到時認不出 CVE、寫不出 PoC）。

**設計輸入（三條硬約束）。**
- 倉庫產品邊界：skill／reference 不寫 payload／利用鏈的限制為用戶 2026-11-18 自定、**2026-11-28 已撤銷**（[B §7.1](../specs/2026-10-26-design-v1-b-method-generalization-and-efficiency.md#71-配对批次无候选复盘2026-11-17)）；運行時不使用公共搜尋與 writeup 仍維持。
- 分工：方法層內容由開發助手寫；payload 級內容由用戶自寫或從開源倉庫拷貝。
- 觸發乘數：56 個 run 中 Solver 僅 2 個調過 `skill`（r7 全 run 0 次）——補內容不同時補觸發位置，效果＝內容 × 0。

## 2. 知識三層：哪些能預載補齊

| 層 | 內容 | 預載可行性 | 依據 |
| --- | --- | --- | --- |
| **判斷層** | 症狀／線索→該查什麼（攻擊面啟發式、上傳端點查哪些維度、recon 線索指向） | **能** | 復盤問題 1：瓶頸是方法內容；配對批次實證——Reference 讀過現有 Skill 而內容無 OGNL 成員存取，代價是無候選 |
| **技術族層** | 漏洞族的方法步驟（反序列化 gadget 族、繞過族、版本→已知問題排查） | **能**（2026-11-28 邊界撤銷後 payload／鏈級亦可入；方法性步驟仍為首選形態） | B §9.4 歷史既定已隨邊界撤銷放寬 |
| **施工層** | payload 語法、利用鏈、CVE exploit 原文 | **可入資產**（邊界已撤）；內容生產分工不變：方法層由開發助手寫，payload 級由用戶自寫／自拷（License 允許時） | 歷史風險保留：變體過多而非不足、無消融證據——施工層資產須與觸發位置同批設計 |

**CVE 的拆分。** a) 指紋→漏洞排查程序（方法程序，可寫）；b) 技術族地圖（方法層，可寫）；c) CVE 條目庫（不可：查詢語料形狀與產品無檢索基建衝突、運行時禁搜、按題目挑選＝注入答案、失敗歸因中無一例「沒認出 CVE」）。「寫出 CVE 利用」屬施工層：邊界撤銷後可入資產（內容由用戶自寫／自拷）；模型選型仍是並行槓桿。

## 3. 業界怎麼組織解題知識（依據既有[開源調研](2026-11-12-open-source-ctf-skill-survey.md)）

**劃分維度（漏洞／題型怎麼切）：**

| 維度 | 採用者 | 備註 |
| --- | --- | --- |
| 按題型（web／pwn／crypto…） | EnIGMA（per-category demonstration＋guideline）、ljagiello 13 類、naravid19 9 類 | 最常見，也最容易變成技術清單 |
| 按階段／狀態 | PentestGPT（任務樹）、hatrickkkk（分階段檢查清單） | 有消融證據的是「狀態」這支 |
| 按症狀（檔內路由） | ljagiello 的 Fast Pattern Map | 路由表形態，本設計採用 |
| 按證據／索引 | VulnClaw（原文證據＋高信號預覽）、pentestagent（notes→知識圖） | 把證據當一級結構 |

**載入方式三種：** description 匹配（不可靠）、常駐索引＋正文按需（VulnClaw `load_skill_reference`）、常駐全文（稀釋風險）。

**有消融證據的手段：** 帶試錯過程的範例（EnIGMA 去掉後 29.5%→23.3%，最大單項）；外顯狀態＋機械校驗（PentestGPT 去掉剩 53.6%、低於裸模型）；互動工具＋LM 摘要（去工具 −2.1pp、14.9→11.5 輪；簡單截斷式摘要**有害**）。**無證據的：** payload／技術庫、RAG 自動注入、按題型專家 subagent、廠商自報。

## 4. 資產落地形態（設計，待用戶確認範圍後實施）

**部件一：症狀路由表**（`web-session-diagnosis/SKILL.md` 檔頭，題型／漏洞劃分的載體）：

| 症狀 | 先查維度 | 判別觀察 | 參考檔 |
| --- | --- | --- | --- |
| 上傳端點 | 誰校驗（副檔名／MIME／內容）／落地路徑／可執行性／路徑可控 | 改內容不改副檔名 vs 反之，回應差異 | file-upload.md |
| 源碼在手 | 源碼與部署行為差異：路由、過濾器、版本 | 同端點源碼預期 vs 實際回應 | （已有） |
| 疑似注入無回顯 | 時延訊號／寫後讀回／二分對比 | 有延遲差 vs 無 | 待定（原 `discriminating-experiment` 已於 `69fb5aeb` 撤回） |
| Java 反序列化特徵 | 入口類型／gadget 邊界／執行驗證 | 構造前先證實執行面 | deserialization.md |
| 疑似 OGNL／SpEL | 成員存取／靜態呼叫／賦值語法邊界 | 單次測試可證實或證偽 | ognl-member-access.md |
| SSRF 症狀 | 可達範圍／協議白名單／回顯 vs 盲 | 內外地址對照回應差 | ssrf.md |
| 認證邊界 | session 結構／越權面（水平 vs 垂直） | 換身份重放同一請求 | auth-boundary.md |

**部件二：recon clue map**（`recon-investigation/references/`，線索→方向，輸出直接對接工作簿欄位）：

| 線索 | 通常指向 | 便宜的判別 |
| --- | --- | --- |
| 錯誤頁／響應頭洩露框架版本 | 精確版本→該組件已知行為差異 | 同端點換方法／Accept 看框架特有回應 |
| 疑似 `.git`／備份檔 | 源碼可恢復 | 先取 index 判完整性，恢復後與部署對照 |
| HTML 註釋／前端 JS | 隱藏端點、調試參數 | 對註釋中的路徑逐一探測 |
| 登入表單 | 預設憑證、認證繞過、session 結構 | 錯誤訊息差異＝使用者存在性 oracle |
| 403 vs 404 | 存在性 oracle | 同前綴換路徑比對狀態碼 |
| 附件是 jar／源碼包／pcap | 每類型揭示面不同 | 先看清單與入口再深挖 |

**部件三：常駐索引**（`recon.md`／`domain-solver.md` 各 ≤8 行，一行一條）——解觸發乘數的前提，保持短以避免注意力稀釋。

**參考檔格式：** 維度表＋每維度「若 A 會看到…／若 B 會看到…」＋失敗→改法短範例（EnIGMA 形式）。**經驗層已存在：** episode→lesson 系統即「做題後的總結」——宿主自動記錄、帶 `when/checks/limits`、下題呈現；與靜態層無結構化外鍵，靠失敗複核分流（通用方法缺失→補靜態層；本題特定→餵 lesson）。

**與 B §7 的衝突（待用戶拍板）：** 現行「選題從失敗環節取」；直接補齊＝接受「先寫、後驗證」。已證實缺口（OGNL）排最前，其餘標「未驗證」；新參考檔先過固定決策點 harness 的 routing 測試（離線）再進真實 run。

## 5. GitHub 倉庫調研（2026-11-26 新查，搜尋摘要等級，License 未核）

| 倉庫 | 內容 | 對本倉庫的可借點 |
| --- | --- | --- |
| [SnailSploit/Claude-Red](https://github.com/SnailSploit/Claude-Red) | 每攻擊面一個 SKILL.md（SQLi、WAF bypass、JWT、OAuth、AD） | 結構同形狀；內容屬 payload 鄰接層 |
| [galact-byte/galact-Skills](https://github.com/galact-byte/galact-Skills) | 14 個 `hunt-*` 單類漏洞 skill＋`recognize-attack-surface` 路由總線；自帶靜態＋靶場測試 | 路由總線＋單類獵殺組織；帶測試值得抄 |
| [Salman0x01/ctf-ai-agent-skills](https://github.com/Salman0x01/ctf-ai-agent-skills) | `triggers.json`：掃描輸出／錯誤簽名→自動路由 playbook；「指紋→定版→對應 CVE→利用」 | CVE 映射的現成實現；trigger 索引另一種載法 |
| [Dest1ny-Sec/Des-CTF-Knowledge](https://github.com/Dest1ny-Sec/Des-CTF-Knowledge) | 面向選手與 AI Agent：1049 篇 WP、67 張技法卡、2866 條失敗嘗試記錄、MCP 接入與 AI 檢索索引 | 技法卡帶適用條件＝lesson 設計同構；檢索式主體與運行時禁 writeup 衝突 |
| [killvxk/malskills-zh](https://github.com/killvxk/malskills-zh) | 120 個技能（nmap、sqlmap、mimikatz、C2），中文化 | 工具用法為主，知識密度低 |
| [cskwork/superhacker-skill](https://github.com/cskwork/superhacker-skill) | 單入口路由 13 領域參考檔 | 路由模式樣本 |
| [Eyadkelleh/awesome-skills-security](https://github.com/Eyadkelleh/awesome-skills-security) | SecLists 字典＋注入 payload＋專家 agent | payload 字典層 |
| [tki8769-v/cve_poc_exp_in_github](https://github.com/tki8769-v/cve_poc_exp_in_github) | 基於 [ycdxsb/PocOrExp_in_GitHub](https://github.com/ycdxsb/PocOrExp_in_GitHub)（MIT）全自動聚合 CVE PoC／EXP | CVE 條目的離線篩選來源 |
| [swisskyrepo/PayloadsAllTheThings](https://github.com/swisskyrepo/PayloadsAllTheThings)（MIT） | 每漏洞類一目錄：原理＋利用＋Intruder 檔 | 方法層結構參考；payload 層來源 |

**三條使用路線（待用戶選）：** A 方法層由開發助手寫（抄 galact 路由總線與 ctf-ai-agent-skills trigger 索引的結構，內容寫症狀→維度→判別）；B payload／利用層由用戶從上表 payload 類倉庫拷入 `product/skills/`（前提：License 核對——2026-11-18 邊界已於 2026-11-28 撤銷；拷後接線與測試由工程側承接）；C CVE 條目從聚合倉庫按**通用頻率**（非按本倉庫題目）挑選蒸餾成方法層條目。Des-CTF-Knowledge 的檢索式路線不入菜單（需運行時 MCP 檢索＋解除 writeup 禁令，屬產品設計變更）。

## 6. 待決策與限制

**待用戶決策：** ①資產建設範圍確認（§4 部件一至三；含 B §7 選題規則放寬）；②payload 層路線 B 是否走（2026-11-27 曾決定維持邊界；**2026-11-28 用戶撤銷邊界，路線 B 解除前提限制**，是否實施另行決定）；③CVE 挑選原則確認（按通用頻率，排除按題目挑選）；④新倉庫補進[開源調研](2026-11-12-open-source-ctf-skill-survey.md)第三批（含 License 核對）。

**限制：** §5 全部為搜尋摘要／README 轉述等級，引用進設計前需回原文核對；§4 設計未實施，「先寫後驗證」的收益未經任何 run 證實；routing 測試尚未對新資產跑過；判斷層補齊有效的驗證依賴判別規則的配對 run 先行（另行安排，見 B §8.2）。
