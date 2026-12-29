# 2026-12-29 最小化 Agent 四題未解 Run 與公開 Writeup 能力落差分析

**狀態：** 現行（2026-12-29）。本檔為純離線分析，只記錄結構化訊號、流程落差與通用功能方向；不記錄 flag、payload、利用鏈、目標位址、憑證或可直接重放的樣本，也不注入產品運行上下文。

## 0. 範圍、版本與資料邊界

- **分析對象：** `verify-minimal-4web-20261228` 批次四題：`wee1`、`Fileury`、`MHGA`、`next-challenge`。
- **程式版本：** `baf9af81dacccb91f654e9d1db1ba8bb32afef1e`，已由原本多角色控制流縮減為單一 solver 會話＋可選 verifier，停止使用 coordinator、recovery-critic、workbook、static-analyst、progress ledger 與舊 checkpoint/stagnation 機制。
- **執行設定：** 同批四題各 1 次；每題 30 分鐘、3,000,000 observable tokens、`maxSteps=300`、`maxToolJobs=64`、2 並發；solver `volcano-plan/deepseek-v4.1-flash#high`；verifier `#off`。無 provider／engine 錯誤。
- **對照組：** 同版本另一次 `Jtools` 單題 run 在約 5 分鐘內取得權威 accepted，證明最小化 harness、工具、候選、驗證與提交路徑本身可運作；四題 0/4 不能歸因於整體引擎壞掉。
- **資料邊界：** 只讀 `scripts/trace.ts` 可還原的 `trace.jsonl`／`blobs.jsonl` 結構化事件、`state/run.json`、批次報告與公開 writeup。未整段讀原始 transcript、工具原始輸出、題目附件或 `solution/`。公開 writeup 僅用於比對方法階段，不複製解法或答案進本檔。
- **批次入口：** `~/Documents/pentest-agent-run-data/verify-minimal-4web-20261228/run-report.md`；Run 視圖使用 `npx tsx scripts/trace.ts <run 目錄>`。

## 1. 四題結構化結果總覽

| 題目 | Run | 結果 | 模型呼叫 | Observable tokens | Jobs | HTTP hops | 壓縮 | Notes | Skill 載入 | Experience 查詢 | 主要終態 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `wee1` | `run_95182afe-f61c-4c42-b392-77ee374d31ae` | unsolved | 156 | 1,186,226（下界；1 次用量不可得） | 64 | 5 | 9 | 0 | 0 | 0 | deadline |
| `Fileury` | `run_09695d39-0619-4e6a-97c0-713ea228a90b` | unsolved | 232 | 891,381（下界；2 次用量不可得） | 64 | 4 | 7 | 1 | 0 | 2（0 命中） | deadline |
| `MHGA` | `run_06b24121-4f6b-4a20-a86f-023f7a7ed239` | unsolved | 201 | 848,609（下界；1 次用量不可得） | 64 | 4 | 7 | 0 | 2 | 2（0 命中） | deadline |
| `next-challenge` | `run_4e11e358-6945-4f09-9889-44cd2797a210` | unsolved | 130 | 439,113 | 52 | 161 | 3 | 4 | 1 | 3（0 命中） | `agent_stopped` |

共同事實：

- 四題皆 0 candidate、0 有效提交、0 solved；無 provider／engine 錯誤。
- `wee1`、`Fileury`、`MHGA` 都撞上 30 分鐘 deadline，且三題都在約 11–13 分鐘內用完 64 個 job；之後約 17–19 分鐘只能做靜態讀檔／搜尋，無法再產生或測試 payload。
- `next-challenge` 沒有用完 job 額度，但用了 161 個 HTTP hops，最後因自指資料結構造成目標後端卡死，solver 主動停止。
- 四題的 `experience` 查詢全部 0 命中；評估 profile 未啟用 `experience.save`，跨 run 經驗檔為空。
- 四題共 26 次上下文壓縮，但只有 `Fileury` 1 條與 `next-challenge` 4 條 notes；`wee1`、`MHGA` 全程 0 notes。

## 2. 逐題對照公開 Writeup

> 本節只保留方法階段與能力類別，不列具體題面、端點、套件、class、參數、payload 或重放步驟。

### 2.1 `wee1`

- **公開 writeup 主線：** 從 HTTP 服務層的輸入解析差異切入，先取得可控的檔案寫入或服務端行為，再觸發後段 native／嵌入式元件的風險，完成命令執行與讀取。
- **實際 run：**
  - 很快拆開附件並讀到 Python HTTP 服務、native 驗證程式與 TEE 映像。
  - 主要時間投入在反組譯 native／Trusted Application 與分析多個映像元件。
  - 幾乎沒有針對 HTTP 入口做最小判別實驗；`/get_flag` 只是普通請求，沒有形成可利用路徑。
  - 第 12 分鐘左右用完 64 jobs；後續約 18 分鐘只能重複讀筆記、源碼與反組譯輸出。
- **最早實質偏離：** 把題目過早當成 native／TEE 逆向主線，沒有先從 Python HTTP 層的解析差異與可控狀態做最小實驗。
- **能力訊號：** 0 skill、0 notes、9 次壓縮；對「混合型 Web＋native／嵌入式」缺少從入口層往內收斂的通用方法卡。

### 2.2 `Fileury`

- **公開 writeup 主線：** 目標是 Java 反序列化入口；直接攻擊鏈被框架黑名單阻擋後，改找次級反序列化路徑與 classpath 上的檔案寫入／類別載入原語，最後觸發執行。
- **實際 run：**
  - 正確辨識 Web server 與序列化框架設定，也讀到框架黑名單與多個候選類別。
  - 長時間停留在靜態枚舉「純框架可達的檔案寫入鏈」，反覆讀同一批反編譯類別；沒有組出公開 writeup 的次級反序列化＋classpath 原語。
  - 第 11 分鐘左右用完 64 jobs；後段只剩讀檔／搜尋。
  - 後段建立了一個明顯是探針的 dummy candidate 並呼叫 verifier；verifier 因為共享 job 額度已耗盡，第一個重現 job 就被拒絕，只能回報 `inconclusive`。
- **最早實質偏離：** 看到黑名單後，沒有轉向「次級反序列化／classpath 替代原語」的盤點，而是持續在同一條純框架檔案寫入方向上枚舉。
- **能力訊號：** 0 skill、2 次 experience 查詢皆 0 命中、7 次壓縮、只有 1 條很晚才寫的 note；solver 與 verifier 共用 64 jobs，導致驗證能力被餓死。

### 2.3 `MHGA`

- **公開 writeup 主線：** 入口是 JNDI 類注入；需要把多個依賴的 ObjectFactory、JDBC 中繼與反序列化路徑串成完整鏈，並處理框架對序列化資料的限制。
- **實際 run：**
  - 很快定位 JNDI 與相關依賴，建立 callback 通道，也拆了多個相關套件類別與 JDK 行為。
  - 大部分時間停留在元件級靜態閱讀與 `javap`／反編譯；雖然讀到公開 writeup 涉及的多個元件，但沒有把它們收斂成一條可測試鏈。
  - 全程 0 notes；7 次壓縮後反覆重讀同一批反編譯文字與 JDK 輸出。
  - 第 13 分鐘左右用完 64 jobs，後段約 17 分鐘只能讀檔，沒有形成 candidate。
- **最早實質偏離：** 元件拆解很廣，但沒有用最小 callback／payload 實驗逐步淘汰分支，也沒有把「已讀到的候選元件」整理成可執行的鏈假設。
- **能力訊號：** 只載入 `web-exploitation` 與一份 deserialization reference，未載入 Java CVE 對照檔；0 notes、7 次壓縮；典型「知道零件、缺少鏈接知識與實驗收斂」。

### 2.4 `next-challenge`

- **公開 writeup 主線：** 取得原始碼與版本後，利用 RSC Flight 反序列化；當關鍵字 WAF 擋住經典 gadget 時，改用 server 端引用與 module／reflection 類原語取得執行能力，再讀取 flag。
- **實際 run：**
  - 正確取得 source zip、版本與 WAF 規則，也成功做到部分 Flight 引用與原型資訊洩漏。
  - 但沒有切換到公開 writeup 的 server reference／module reflection 原語，仍圍繞 thenable／prototype 變體。
  - 最後送出會造成自指循環的資料結構，讓目標 Node event loop 卡死；之後所有 HTTP 端點 502／timeout，solver 在本地重現卡死後停止。
- **最早實質偏離：** 證實 Flight 反序列化可達之後，沒有把「WAF 擋關鍵字」重新表述為「改用不依賴被擋關鍵字的 server 端原語」，而是繼續在經典 gadget 上迭代。
- **能力訊號：** 1 skill（未載入 CVE 對照）、3 次 experience 查詢 0 命中；4 條 notes 都在事故後才寫；缺少危險實驗的本地重現前置與目標失效後的恢復路徑。

## 3. 跨題共同模式

### 3.1 已證實

1. **讀碼與 recon 不是主要瓶頸。**
   四題都成功辨識技術棧、讀到關鍵源碼／JAR 類別；`MHGA` 拆到多個相關依賴，`Fileury` 讀到框架設定與黑名單，`next-challenge` 讀到 WAF 與版本。問題發生在「讀完之後，能否檢索並組出關鍵利用原語」。

2. **公開 writeup 的關鍵原語沒有送達或沒有被採用。**
   `wee1`、`Fileury` 全程沒有載入任何 skill；`MHGA`、`next-challenge` 只載入通用 `web-exploitation`，沒有載入更精準的 CVE／技術棧參考；所有 experience 查詢都是 0 命中。這裡同時有「Skill 索引／路由」與「Skill 內容缺口」兩層問題。

3. **靜態分析耗盡動態實驗預算。**
   三題在 11–13 分鐘用完 64 jobs，且大多花在反編譯、`javap`、`grep`、解壓與類別掃描；剩餘時間沒有 job 可用，無法產生 payload、做本地重現或驗證鏈。公開 writeup 的共同特徵是先用最小動態實驗確認關鍵前提，再逐步展開；實際 run 則把預算先花在廣度閱讀。

4. **壓縮後缺少 notes，造成重複讀檔。**
   26 次壓縮對應 5 條 notes；`wee1`、`MHGA` 全程 0 notes，反覆讀同一批檔案。最小化架構只剩 notes 作跨壓縮記憶，但模型沒有在探索中及時寫下可重用的前提、否定與下一步。

5. **共享 job budget 會讓 verifier 無法運作。**
   `Fileury` 的 verifier 不是拒絕候選，而是根本沒有 job 可以重現。即使不是本次四題未解的主因，也是明確的預算設計缺口。

6. **不可逆實驗沒有前置保護。**
   `next-challenge` 是在目標卡死後才在本地重現自指 thenable 的 effect-loop 卡死；若先做本地最小重現或先送無害替代探針，可避免把目標打死。這不是一般「重複太多次」的停滯問題。

### 3.2 尚未證實

- 沒有證據顯示四題的失敗主要來自 provider 錯誤、環境供給、授權、網路或 deadline 以外的宿主硬故障。
- 不能由四題 n=1 宣稱某個 Skill 或單一改動必然能解出；只能確認目前缺乏「writeup 方法 → Skill／experience → 模型採用」的可觀察閉環。
- 舊批次的多角色資料（workbook、Critic、stagnation）不應用來解釋最小化後的這批 run；兩者架構不同。

## 4. 重新檢查先前幾個提案

| 先前提案 | 在最新代碼下的判定 |
| --- | --- |
| 輕量卡死脫困機制 | 仍有價值，但不是四題的主要修復。最新代碼只剩預算低提醒與 `maxContinuations`；沒有重複結果偵測。不過這次失敗多是「靜態分析耗盡 job」與「不可逆實驗打死目標」，單純的「連續 N 次回應相同」提示抓不到主要問題。若要做，應優先處理 job 預算與危險實驗前置，而非只加重複提醒。 |
| 通用白盒 Web 起手式 Skill | 邊際效益低。現有 `recon-investigation`、`web-session-diagnosis`、`web-exploitation` 已覆蓋基本偵察，且這批 run 的 recon 並不差；再加一層抽象流程只會增加上下文。 |
| Exploit 失敗排障 Skill | 部分有效，但既有 reference 已包含「先確認觸發、再確認輸出／後置效果」的原則；問題是模型沒有載入相關 reference，且缺少把多個元件收斂成鏈的知識。應強化既有 reference 的內容與觸發路由，而不是再開同義 Skill。 |
| 從 writeup 提升做題能力 | **這是目前最明確的功能缺口。** 四題都出現「讀得到零件、但想不到或組不出公開 writeup 的關鍵原語」；`web-cve-playbook` 的個別條目仍偏舊或偏窄，experience 又為空。這一層應優先補。 |

## 5. 建議功能方向（優先級）

### P0：把公開 writeup 轉成可檢索的通用方法卡

建立離線整理流程，將公開 writeup 拆成固定欄位，而不是直接貼題解：

1. 技術棧指紋／適用前提
2. 被阻擋的經典原語（必要時記 WAF／黑名單／版本限制）
3. 替代原語類別（例如 server 端引用與模組反射、次級反序列化與 classpath 寫入、多段 JNDI／JDBC 中繼、HTTP 解析差異＋native 邊界）
4. 最小判別實驗與預期觀察
5. 輸出／外部觀察通道與失敗形態
6. 停止條件與不可逆風險

存放位置以現有 `web-cve-playbook`、`web-exploitation`、`recon-investigation` 等 reference 為主；內容必須是通用方法，不包含題名、端點、flag、payload 或單題指紋。

### P1：量測並修正 Skill 選擇，而不是再加流程角色

- 用 `trace.jsonl` 的 `retrieval.read` 統計「題目技術棧→實際載入 reference」是否命中；這批四題的命中率明顯不足。
- 優先檢查 skill 名稱／description／路由文字是否讓模型在辨識出 CVE 或類別後仍停在通用 `web-exploitation`。
- 保留單一 solver 架構，不恢復 coordinator／critic／workbook。

### P1：保護動態實驗與 verifier 的 job 預算

- 避免 solver 在早期就耗盡所有 jobs，導致後半場無法驗證。
- 至少保留 verifier 可用的最低 job 額度，或把 verifier 的重現 job 與 solver 探索 job 分開計帳；這件事可由宿主機械層處理，不應靠提示要求模型節省。
- 對 `ctf_verify_candidate` 前的候選品質做基本檢查，避免像 `Fileury` 一樣用 dummy candidate 消耗一次驗證交接。

### P2：把 notes 當成壓縮後的必要記憶

- 在探索中即時記錄：已確認事實、已否定方向、下一個最小實驗、前提與證據 ref。
- 這批 run 的 26 次壓縮與 5 條 notes 顯示，模型傾向把筆記留到結束或事故後才寫；目前 `solve.ts` 只在預算低時提醒一次，太晚。
- 不需要新角色；可在現有工具契約與提示邊界內要求「重大前提變更後即寫短 note」，但不能取代 writeup 知識補強。

### P2：危險／不可逆實驗前置本地重現

- 對於可能造成遞歸、自指循環、大量資源消耗或不可逆狀態變化的 payload，先本地最小重現，再送目標。
- 若目標已經無回應，宿主應能區分「模型還有下一步」與「目標已不可達」；是否需要外部重啟能力另案評估，不直接擴大邊界。

### P3：重新設計 experience 的使用方式

- 目前 `profile.experience.save` 預設關閉，四題 run 全部 0 命中；若直接開啟，未解 run 的 notes 也可能把錯誤假設帶到下一題。
- 建議先以人工策展的通用方法卡為主；若要自動累積，只收錄已解／已驗證且可跨題複用的方法摘要，並保留去敏與同題排除。

## 6. 紅線自檢與限制

- **無單題解法寫入產品：** 本檔只記方法階段、能力缺口與通用功能方向；不記 flag、payload、端點、利用鏈或可直接重放樣本。
- **無架構回退主張：** 不建議恢復 coordinator／recovery-critic／workbook；最小化單一 solver＋verifier 仍可運作，問題主要在知識檢索、預算分配與記憶紀律。
- **無過度外推：** 四題同模型、同版本、單次 n=1；不能由這批結果宣稱某個模型上限或某個單一改動必然解出。`Jtools` 成功只證明 harness 路徑正常，不代表這四題的難度或能力分布。
- **未驗證項目：** 真實模型採納新方法卡後的行為收益、job 預算拆分、verifier 保留額度與 notes 時機，都需要後續另案設計與授權驗證。
- **時序：** 本檔所引用的終態、用量與計數均來自同一批 run 的結構化事件與 `state/run.json`；未跨 run 拼接因果。

## 7. 參考

- 第 4 屆阿里 CTF 官方 writeup（2026）：<https://xz.aliyun.com/news/91567>
- 2023 阿里雲 CTF 官方 writeup：<https://xz.aliyun.com/news/11931>
- W&M Team 2023 writeup：<https://blog.wm-team.cn/index.php/archives/37>
- Nick Chen 阿里 CTF writeups：<https://nickchen.top/blog/aliyunctf-wp/>
- 本倉庫：[未解題診斷與能力缺口復盤手冊](../../unsolved-challenge-diagnosis-playbook.md)、[多模型做題工作流手冊](../../multi-model-solving-workflow.md)
