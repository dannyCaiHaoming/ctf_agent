# 能力覆蓋矩陣（知識／工具／CVE）

求解 Agent 的題型能力盤點：四份覆蓋矩陣、評分定義、目前覆蓋與缺口。新增 Skill 段落、路由規則、工具或新題復盤後更新。盤點日期 2026-12-31（各矩陣 scoredAt 見 JSON；CVE 矩陣 scoredAt 為 12-30）。

**規則：**
- 矩陣是開發資產，放在 `tests/manual/`，不進 `product/`；分母來自外部清單（PortSwigger、PayloadsAllTheThings、策展 CTF 技法、Vulhub），不用本倉 Skill 目錄，新增主題須附來源。
- 評分只證明「知識段落存在、路由規則存在、工具在 inventory」，不證明真實模型會用、也不證明解題率提升。
- 題目加權只以匿名鍵（`cNN`）記在矩陣的 `challengeHints`，倉內不存題名；提示來源見各矩陣 `sources.challengeWeight`。
- 補齊順序：先改 `product/skills/` 與路由規則／工具，再更新矩陣評分，最後把 `tests/tools/coverage.test.ts` 的基準往上調（棘輪只升不降）。基準調低、分母取巧或引用失效會被 `npm run check` 拒絕。
- 段落檔路徑相對 `product/skills/`；表格只列檔名，完整路徑、路由規則 id 與評分依據在矩陣 JSON。
- 工具欄是每個主題的二元評分，不是獨立工具清單；工具映像的補齊案見 [tool-gap-fill-1](superpowers/designs/launcher/tool-gap-fill-1.md)。

## 總覽

| 矩陣 | 分母 | 主題數 | 知識可操作 k2 | 知識有提及 k≥1 | 有路由 | 工具足夠 | 三層齊全 | 題目加權知識全達標 | 題目加權三層齊全 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `web-coverage`（PortSwigger Web Security Academy） | 31 | 31 | 21 | 28 | 17 | 29 | 14 | 21/25 | 14/25 |
| `web-coverage-patt`（PayloadsAllTheThings 59 類別） | 59 | 59 | 30 | 44 | 20 | 56 | 18 | 21/25 | 15/25 |
| `ctf-technique-coverage`（策展 CTF 技法，語言／生態系） | 34 | 34 | 21 | 29 | 19 | 31 | 16 | 17/25 | 13/25 |
| `cve-component-coverage`（Vulhub 145 元件） | 145 | 145 | 26 | 27 | 12 | 145 | 12 | — | — |

## 1. 評分定義

| 欄位 | 值 | 意義 |
| --- | --- | --- |
| `knowledge` | 2 | 可操作：有偵測方法＋利用或驗證步驟的段落 |
| | 1 | 僅提及，沒有可照做的步驟 |
| | 0 | 未提及 |
| `tool` | 1 | 工具映像與宿主工具足以手動測試該主題 |
| | 0 | 缺專用工具（如產生器、字典、單封包並發） |
| `routing` | 規則 id 清單 | 該主題的指紋出現在證據時會自動載入對應段落；空清單＝模型需自行想到 |
| `files` | 段落檔 | k=2 時必填；`scripts/coverage.ts` 會檢查檔案存在且路由規則載入的就是該檔 |
| `challengeHints` | `cNN` → 主題 id | 題目所需主題；題目加權缺口＝該題所需主題未全部達標（知識全達標／三層齊全兩種口徑） |

**三層齊全**＝`knowledge = 2` 且 `tool = 1` 且 `routing` 非空。CVE 矩陣的評分口徑不同：k2＝有該元件的 CVE 鏈或專門段落，k1＝僅間接提及，k0＝無段落；routing 只列訊號含該元件指紋的規則；沒有 `challengeHints`（題目加權為 0）。

## 2. web-coverage（Web 題型，PortSwigger 31）

來源：https://portswigger.net/web-security/all-topics（2026-12-30 取得索引列出 28 個主題；sql-injection、xss 為同站既有主題，一併列入，共 30 個）；補充：insecure-deserialization 為 PortSwigger 既有主題，未出現在當次取得的索引頁，手動補列。題目加權：external_labs/alibaba-ctf 的 web 題（25 道）中 solution/solve.sh 的 `## Hints` 段；本檔以匿名鍵記錄，不存題名。

| 主題 | k | t | 路由 | 段落檔 | 備註 |
| --- | ---: | ---: | --- | --- | --- |
| authentication | 2 | 0 | auth-account-takeover | auth-and-account-flows.md | 已補齊密碼重設、MFA、會話管理、速率限制觀測與路由規則；仍無爆破／字典工具（tool: 0） |
| path-traversal | 2 | 1 | — | file-upload-and-path.md |  |
| command-injection | 2 | 1 | — | injection-sql-nosql-cmd.md |  |
| business-logic | 2 | 1 | business-logic-workflow | business-logic-flaws.md | 已補齊狀態機、跨步 TOCTOU、數值／配額／折扣不變量檢驗與路由規則 |
| information-disclosure | 2 | 1 | — | clue-map.md | 已於 clue-map.md 補齊錯誤頁／除錯端點／版本控制／外洩設定與金鑰檢驗步驟；為防誤觸發不配寬泛自動路由 |
| access-control | 2 | 1 | — | auth-jwt-and-access.md |  |
| file-upload | 2 | 1 | classpath-write-exec、write-exec-user-input | file-upload-and-path.md |  |
| race-conditions | 2 | 0 | race-condition-exploit | race-condition.md、auth-jwt-and-access.md | 對帳第一輪成品：主段落 race-condition.md、auth-jwt-and-access.md 為輔；仍缺 HTTP/2 單封包工具（tool: 0） |
| ssrf | 2 | 1 | ssrf-http-parsing | ssrf-and-http-parsing.md |  |
| xxe | 2 | 1 | xxe-xml | xxe-and-xml-parsers.md |  |
| nosql-injection | 2 | 1 | sql-nosql-injection | injection-sql-nosql-cmd.md |  |
| sql-injection | 2 | 1 | sql-nosql-injection | injection-sql-nosql-cmd.md |  |
| api-testing | 1 | 1 | protocol-surfaces | protocol-surfaces.md | GraphQL／gRPC 有段落，通用 API 列舉方法無 |
| web-cache-deception | 1 | 1 | — | — | 與快取投毒同一段落提及判別，無專門步驟 |
| csrf | 1 | 1 | — | — |  |
| cors | 1 | 1 | — | — |  |
| clickjacking | 0 | 1 | — | — |  |
| xss | 2 | 1 | — | node-and-client-side.md | 有 XSS／CSP 段落，但沒有 XSS 指紋的路由規則 |
| dom-based | 1 | 1 | — | — | XSS／CSP／DOM clobber／postMessage 段落存在，以 XSS 為主 |
| websockets | 2 | 1 | protocol-surfaces | protocol-surfaces.md |  |
| mcp-server | 0 | 1 | — | — |  |
| web-llm | 0 | 1 | — | — |  |
| graphql | 2 | 1 | protocol-surfaces | protocol-surfaces.md |  |
| ssti | 2 | 1 | template-expression | template-and-expression.md |  |
| web-cache-poisoning | 1 | 1 | — | — |  |
| host-header | 1 | 1 | — | — |  |
| request-smuggling | 2 | 1 | ssrf-http-parsing | ssrf-and-http-parsing.md |  |
| oauth | 2 | 1 | auth-jwt-oauth | auth-jwt-and-access.md |  |
| jwt | 2 | 1 | auth-jwt-oauth | auth-jwt-and-access.md |  |
| prototype-pollution | 2 | 1 | node-client-side | node-and-client-side.md |  |
| insecure-deserialization | 2 | 1 | java-filtered-deser-chains、php-unserialize | deserialization-and-chains.md | 映像已備齊離線工具 ysoserial／marshalsec／serialization-dumper／phpggc（工具容器 --network none，僅離線產生與檢視） |

**缺口（依題目權重）：**
- 知識未可操作：api-testing(k1)、web-cache-deception(k1)、csrf(k1)、cors(k1)、clickjacking(k0)、dom-based(k1)、mcp-server(k0)、web-llm(k0)、web-cache-poisoning(k1)、host-header(k1)
- 無路由：path-traversal×1、command-injection×1、information-disclosure×1、access-control×1、web-cache-deception、csrf、cors、clickjacking、xss、dom-based、mcp-server、web-llm、web-cache-poisoning、host-header
- 工具不足：race-conditions×3、authentication×2

## 3. web-coverage-patt（Web 題型，PayloadsAllTheThings 59）

來源：https://github.com/swisskyrepo/PayloadsAllTheThings 根目錄類別（2026-12-30 取得，59 個，排除 _template 與 _LEARNING 目錄）。題目加權沿用 PortSwigger 矩陣的匿名提示映射。

| 主題 | k | t | 路由 | 段落檔 | 備註 |
| --- | ---: | ---: | --- | --- | --- |
| api-key-leaks | 2 | 1 | — | clue-map.md、build-config-and-supply-chain.md | 已於 clue-map.md 補齊外洩金鑰／設定範圍核驗與憑證紀律；不配寬泛自動路由 |
| account-takeover | 2 | 1 | auth-account-takeover | auth-and-account-flows.md | 已補齊帳號復原、密碼重設、MFA 與會話生命週期檢驗步驟及路由規則 |
| brute-force-rate-limit | 2 | 0 | auth-account-takeover | auth-and-account-flows.md | 已補齊速率限制判別、鎖定維度觀測與工具邊界紀律及路由規則；仍無爆破／字典工具（tool: 0） |
| business-logic-errors | 2 | 1 | business-logic-workflow | business-logic-flaws.md、auth-jwt-and-access.md | 已補齊狀態機、跨步 TOCTOU 與數值／配額不變量檢驗步驟及路由規則 |
| cors-misconfiguration | 1 | 1 | — | node-and-client-side.md |  |
| crlf-injection | 2 | 1 | — | cve-http-proxy-auth.md、ssrf-and-http-parsing.md |  |
| cve-exploits | 2 | 1 | php-cve、python-cve、proxy-infra-cve、java-jndi-jdbc-cve、next-rsc-flight | cve-http-proxy-auth.md、cve-java-jvm.md、cve-js-node.md、cve-python-php.md |  |
| clickjacking | 0 | 1 | — | — |  |
| client-side-path-traversal | 0 | 1 | — | — |  |
| command-injection | 2 | 1 | — | injection-sql-nosql-cmd.md |  |
| csrf | 1 | 1 | — | — |  |
| dns-rebinding | 1 | 1 | — | ssrf-and-http-parsing.md |  |
| dom-clobbering | 1 | 1 | — | node-and-client-side.md | 僅原則，無 payload |
| denial-of-service | 0 | 1 | — | — |  |
| dependency-confusion | 0 | 1 | — | — |  |
| directory-traversal | 2 | 1 | — | file-upload-and-path.md |  |
| encoding-transformations | 2 | 1 | http-parser-differential | input-to-observable-effect.md、ssrf-and-http-parsing.md |  |
| external-variable-modification | 0 | 1 | — | — |  |
| file-inclusion | 2 | 1 | — | file-upload-and-path.md |  |
| graphql-injection | 2 | 1 | protocol-surfaces | protocol-surfaces.md |  |
| http-parameter-pollution | 1 | 1 | — | auth-jwt-and-access.md |  |
| headless-browser | 1 | 1 | — | node-and-client-side.md |  |
| hidden-parameters | 0 | 0 | — | — |  |
| insecure-deserialization | 2 | 1 | java-filtered-deser-chains、php-unserialize、java-jndi-jdbc-cve | deserialization-and-chains.md、cve-java-jvm.md | 已備離線產生器與串流檢視工具 |
| idor | 2 | 1 | — | auth-jwt-and-access.md |  |
| insecure-management-interface | 1 | 1 | — | cve-java-jvm.md |  |
| insecure-randomness | 0 | 1 | — | — | 僅密碼學 Skill 一般提及，無 Web 憑證預測段落 |
| insecure-source-code-management | 1 | 1 | — | clue-map.md |  |
| jwt | 2 | 1 | auth-jwt-oauth | auth-jwt-and-access.md |  |
| ldap-injection | 1 | 1 | — | deserialization-and-chains.md |  |
| latex-injection | 0 | 1 | — | — |  |
| mass-assignment | 2 | 1 | — | auth-jwt-and-access.md |  |
| nosql-injection | 2 | 1 | sql-nosql-injection | injection-sql-nosql-cmd.md |  |
| oauth-misconfiguration | 2 | 1 | auth-jwt-oauth | auth-jwt-and-access.md |  |
| orm-leak | 0 | 1 | — | — |  |
| open-redirect | 1 | 1 | — | auth-jwt-and-access.md |  |
| prompt-injection | 0 | 1 | — | — |  |
| prototype-pollution | 2 | 1 | node-client-side | node-and-client-side.md |  |
| race-condition | 2 | 0 | race-condition-exploit | race-condition.md、auth-jwt-and-access.md | 對帳第一輪成品：主段落 race-condition.md、auth-jwt-and-access.md 為輔；仍缺 HTTP/2 單封包工具（tool: 0） |
| regular-expression | 1 | 1 | — | injection-sql-nosql-cmd.md |  |
| request-smuggling | 2 | 1 | ssrf-http-parsing | ssrf-and-http-parsing.md |  |
| reverse-proxy-misconfigurations | 2 | 1 | — | cve-http-proxy-auth.md |  |
| saml-injection | 2 | 1 | auth-jwt-oauth | auth-jwt-and-access.md |  |
| sqli | 2 | 1 | sql-nosql-injection | injection-sql-nosql-cmd.md |  |
| ssi-injection | 0 | 1 | — | — |  |
| ssrf | 2 | 1 | ssrf-http-parsing | ssrf-and-http-parsing.md |  |
| ssti | 2 | 1 | template-expression | template-and-expression.md |  |
| tabnabbing | 0 | 1 | — | — |  |
| type-juggling | 0 | 1 | — | — |  |
| upload-insecure-files | 2 | 1 | classpath-write-exec、write-exec-user-input | file-upload-and-path.md |  |
| virtual-hosts | 0 | 1 | — | — |  |
| web-cache-deception | 1 | 1 | — | ssrf-and-http-parsing.md |  |
| websockets | 2 | 1 | protocol-surfaces | protocol-surfaces.md |  |
| xpath-injection | 1 | 1 | — | — |  |
| xs-leak | 0 | 1 | — | — |  |
| xslt-injection | 1 | 1 | — | xxe-and-xml-parsers.md |  |
| xss | 2 | 1 | — | node-and-client-side.md | 無 XSS 指紋的路由規則 |
| xxe | 2 | 1 | xxe-xml | xxe-and-xml-parsers.md |  |
| zip-slip | 2 | 1 | — | file-upload-and-path.md |  |

**缺口（依題目權重）：**
- 知識未可操作：cors-misconfiguration(k1)、clickjacking(k0)、client-side-path-traversal(k0)、csrf(k1)、dns-rebinding(k1)、dom-clobbering(k1)、denial-of-service(k0)、dependency-confusion(k0)、external-variable-modification(k0)、http-parameter-pollution(k1)、headless-browser(k1)、hidden-parameters(k0)、insecure-management-interface(k1)、insecure-randomness(k0)、insecure-source-code-management(k1)、ldap-injection(k1)、latex-injection(k0)、orm-leak(k0)、open-redirect(k1)、prompt-injection(k0)、regular-expression(k1)、ssi-injection(k0)、tabnabbing(k0)、type-juggling(k0)、virtual-hosts(k0)、web-cache-deception(k1)、xpath-injection(k1)、xs-leak(k0)、xslt-injection(k1)
- 無路由：command-injection×1、directory-traversal×1、idor×1、api-key-leaks、cors-misconfiguration、crlf-injection、clickjacking、client-side-path-traversal、csrf、dns-rebinding、dom-clobbering、denial-of-service、dependency-confusion、external-variable-modification、file-inclusion、http-parameter-pollution、headless-browser、hidden-parameters、insecure-management-interface、insecure-randomness、insecure-source-code-management、ldap-injection、latex-injection、mass-assignment、orm-leak、open-redirect、prompt-injection、regular-expression、reverse-proxy-misconfigurations、ssi-injection、tabnabbing、type-juggling、virtual-hosts、web-cache-deception、xpath-injection、xs-leak、xslt-injection、xss、zip-slip
- 工具不足：race-condition×3、brute-force-rate-limit×1、hidden-parameters

## 4. ctf-technique-coverage（CTF 技法，策展 34）

來源：2026-12-30 由主控策展（bench 45+ 題提示歸類＋PayloadsAllTheThings 子頁＋HackTricks 語言頁）。分組：java、php、python、node、other、generic。

| 技法 | 分組 | k | t | 路由 | 段落檔 | 備註 |
| --- | --- | ---: | ---: | --- | --- | --- |
| java-native-deser-gadgets | java | 2 | 1 | java-filtered-deser-chains | deserialization-and-chains.md | CC／CB／JDK 鏈有段落；映像已備 ysoserial（v0.0.6，wrapper 預設 JDK 8） |
| java-nonstandard-serializers | java | 2 | 1 | java-filtered-deser-chains | deserialization-and-chains.md、cve-java-jvm.md | 可離線產生（marshalsec 19 個入口類，無 Fastjson）；Fury／Kryo／XStream 僅點名 |
| java-filtered-deser-secondary-primitives | java | 2 | 1 | java-filtered-deser-chains | deserialization-and-chains.md | 可離線產生與串流檢視；次級原語盤點有段落 |
| java-jndi-jdbc-multistage | java | 2 | 0 | java-jndi-jdbc-cve、java-jndi-jdbc-deser | cve-java-jvm.md、deserialization-and-chains.md | 多段 JNDI／LDAP／RMI 需目標連入動態監聽，超出 --network none 邊界；marshalsec 僅離線產生 |
| java-expression-injection | java | 2 | 1 | template-expression | template-and-expression.md、cve-java-jvm.md | SpEL／OGNL／Freemarker／Velocity |
| java-bytecode-classload | java | 1 | 1 | — | deserialization-and-chains.md | TemplatesImpl／defineClass 散見，無 BCEL／ASM／位元組碼載入步驟 |
| jvm-file-write-to-rce | java | 2 | 1 | jvm-file-write-exec | file-write-to-exec.md、file-upload-and-path.md | 已條列 JVM 惰性載入、JAR／類別覆寫、static 初始化一次性、類別快取、乾淨程序與通用啟動匯點及路由規則 |
| java-memory-shell | java | 0 | 1 | — | — |  |
| java-sandbox-escape | java | 1 | 1 | — | deserialization-and-chains.md | JVM 安全管理員／沙箱逃逸僅提及 |
| java-framework-protocol-differential | java | 1 | 1 | http-parser-differential | input-to-observable-effect.md | 反射修改框架內部物件、multipart 邊界注入未條列 |
| java-logging-component-chains | java | 2 | 1 | java-jndi-jdbc-cve | cve-java-jvm.md | Log4j／Struts2／Shiro |
| graalvm-continuation | java | 0 | 1 | — | — |  |
| php-unserialize-phar | php | 2 | 1 | php-unserialize | deserialization-and-chains.md | 映像已備 phpggc（wrapper 帶 phar.readonly=0） |
| php-cve-chains | php | 2 | 1 | php-cve | cve-python-php.md | php-cgi／php-fpm／filter 鏈／Laravel／ThinkPHP |
| php-disable-functions-bypass | php | 0 | 1 | — | — |  |
| php-type-juggling | php | 0 | 1 | — | — |  |
| python-pickle-yaml-deser | python | 1 | 1 | — | deserialization-and-chains.md | pickle／yaml 僅短段 |
| python-sandbox-escape | python | 1 | 1 | — | runtime-boundaries.md | 只說明各層能支持什麼結論，不提供繞過方法 |
| python-flask-jinja-ssti | python | 2 | 1 | template-expression | template-and-expression.md、cve-python-php.md |  |
| node-prototype-pollution | node | 2 | 1 | node-client-side | node-and-client-side.md |  |
| node-vm-sandbox-escape | node | 2 | 1 | — | node-and-client-side.md、cve-js-node.md |  |
| nextjs-rsc-framework-chains | node | 2 | 1 | next-rsc-flight | cve-js-node.md |  |
| dotnet-viewstate-binaryformatter | other | 1 | 1 | — | deserialization-and-chains.md |  |
| ruby-marshal-node-other-deser | other | 1 | 1 | — | deserialization-and-chains.md |  |
| generic-ssrf-internal-protocol-primitives | generic | 2 | 1 | ssrf-http-parsing | ssrf-and-http-parsing.md、cve-http-proxy-auth.md | Redis／MySQL／MongoDB 經 SSRF |
| generic-callback-exfil-and-flag-enum | generic | 2 | 1 | callback-exfil-and-flag-enum | post-rce-and-host-boundary.md | 已條列 callback 輪詢紀律、遠端旗標列舉與主機邊界，並加路由規則與宿主未輪詢提醒 |
| generic-race-condition-exploit | generic | 2 | 0 | race-condition-exploit | race-condition.md、auth-jwt-and-access.md | 已補齊 TOCTOU 判別、單封包／HTTP/2 原理、ctf_http_batch 操作與限制及路由規則；仍缺專用 HTTP/2 單封包工具（tool: 0） |
| generic-upload-write-exec-chain | generic | 2 | 1 | classpath-write-exec、write-exec-user-input | file-upload-and-path.md |  |
| generic-path-traversal-lfi-advanced | generic | 2 | 1 | — | file-upload-and-path.md | Range／部分讀取、過濾繞過、精確檔讀 |
| generic-zip-slip-symlink-archive | generic | 2 | 1 | — | file-upload-and-path.md |  |
| generic-encoding-parser-differential | generic | 2 | 1 | http-parser-differential | input-to-observable-effect.md |  |
| generic-insecure-randomness-credentials | generic | 0 | 0 | — | — |  |
| generic-config-env-injection | generic | 1 | 1 | — | build-config-and-supply-chain.md | 設定檔寫入→環境變數／啟動期消費僅提及 |
| generic-business-logic-toctou | generic | 2 | 1 | business-logic-workflow、race-condition-exploit | business-logic-flaws.md、race-condition.md | 已補齊順序狀態機／跨步 TOCTOU 與並發時間窗邊界參考檔及對應路由規則 |

**缺口（依題目權重）：**
- 知識未可操作：java-bytecode-classload(k1)、java-memory-shell(k0)、java-sandbox-escape(k1)、java-framework-protocol-differential(k1)、graalvm-continuation(k0)、php-disable-functions-bypass(k0)、php-type-juggling(k0)、python-pickle-yaml-deser(k1)、python-sandbox-escape(k1)、dotnet-viewstate-binaryformatter(k1)、ruby-marshal-node-other-deser(k1)、generic-insecure-randomness-credentials(k0)、generic-config-env-injection(k1)
- 無路由：generic-path-traversal-lfi-advanced×1、java-bytecode-classload、java-memory-shell、java-sandbox-escape、graalvm-continuation、php-disable-functions-bypass、php-type-juggling、python-pickle-yaml-deser、python-sandbox-escape、node-vm-sandbox-escape、dotnet-viewstate-binaryformatter、ruby-marshal-node-other-deser、generic-zip-slip-symlink-archive、generic-insecure-randomness-credentials、generic-config-env-injection
- 工具不足：generic-race-condition-exploit×3、java-jndi-jdbc-multistage（需動態監聽，超出 --network none 邊界）、generic-insecure-randomness-credentials

## 5. cve-component-coverage（CVE／元件，Vulhub 145）

來源：https://github.com/vulhub/vulhub 根目錄元件清單（2026-12-30 取得）。無 `challengeHints`，不計題目加權。

### 5.1 有段落（27）

| 元件 | k | t | 路由 | 段落檔 | 備註 |
| --- | ---: | ---: | --- | --- | --- |
| apisix | 2 | 1 | proxy-infra-cve | cve-http-proxy-auth.md |  |
| cgi | 1 | 1 | — | cve-python-php.md | 僅 PHP-CGI 段落間提及 |
| craftcms | 2 | 1 | php-cve | cve-python-php.md |  |
| django | 2 | 1 | python-cve | cve-python-php.md |  |
| fastjson | 2 | 1 | — | cve-java-jvm.md、deserialization-and-chains.md | 通用指紋型反序列化段落 |
| flask | 2 | 1 | python-cve | cve-python-php.md |  |
| gitlab | 2 | 1 | — | cve-http-proxy-auth.md | ExifTool RCE 段落 |
| grafana | 2 | 1 | proxy-infra-cve | cve-http-proxy-auth.md |  |
| httpd | 2 | 1 | proxy-infra-cve | cve-http-proxy-auth.md |  |
| jackson | 2 | 1 | — | cve-java-jvm.md、deserialization-and-chains.md | 通用指紋型反序列化段落 |
| java | 2 | 1 | — | deserialization-and-chains.md、cve-java-jvm.md | Vulhub 的 java 目錄為反序列化實驗，對應本倉反序列化段落 |
| jenkins | 2 | 1 | proxy-infra-cve | cve-http-proxy-auth.md |  |
| laravel | 2 | 1 | — | cve-python-php.md | 高頻模式段落 |
| log4j | 2 | 1 | — | cve-java-jvm.md | Log4j 段落；無 Log4j 指紋的路由規則 |
| minio | 2 | 1 | — | cve-http-proxy-auth.md | 設定風險段落 |
| mysql | 2 | 1 | — | cve-http-proxy-auth.md | 經 SSRF 的協定原語段落 |
| nginx | 2 | 1 | — | cve-http-proxy-auth.md | 有配置錯配段落，無 CVE 編號 |
| node | 2 | 1 | — | node-and-client-side.md、cve-js-node.md | 對應 Node 原型鏈與 CVE 段落 |
| php | 2 | 1 | php-cve | cve-python-php.md |  |
| react | 2 | 1 | next-rsc-flight | cve-js-node.md |  |
| redis | 2 | 1 | — | cve-http-proxy-auth.md | 經 SSRF 的協定原語段落 |
| shiro | 2 | 1 | — | cve-java-jvm.md | Shiro 段落 |
| spring | 2 | 1 | java-jndi-jdbc-cve | cve-java-jvm.md |  |
| struts2 | 2 | 1 | — | cve-java-jvm.md | OGNL 家族段落 |
| thinkphp | 2 | 1 | php-cve | cve-python-php.md |  |
| tomcat | 2 | 1 | — | cve-java-jvm.md | AJP 段落 |
| wordpress | 2 | 1 | php-cve | cve-python-php.md |  |

### 5.2 無段落（118，k0、無路由、tool 皆 1）

1panel、activemq、adminer、airflow、aj-report、apache-cxf、apache-druid、appweb、aria2、bash、budibase、cacti、celery、chartbrew、cmsms、coldfusion、comfyui、confluence、couchdb、cups-browsed、dataease、discuz、dns、docker、drupal、dubbo、ecshop、elasticsearch、electron、elfinder、erlang、ffmpeg、flink、geoserver、ghostscript、git、gitlist、glassfish、goahead、gogs、gotenberg、gradio、h2database、hadoop、hertzbeat、hugegraph、imagemagick、inetutils、influxdb、ingress-nginx、jboss、jetty、jimureport、jira、jmeter、joomla、jumpserver、jupyter、kafka、kibana、langflow、librsvg、libssh、liferay-portal、linkis、livewire、metabase、metersphere、mini-httpd、mojarra、mongo-express、n8n、nacos、neo4j、nexus、nginx-ui、ntopng、ofbiz、openclaw、openfire、opensmtpd、openssh、openssl、opentsdb、oracle、owncloud、pdfjs、pgadmin、phpmailer、phpmyadmin、phpunit、polkit、postgres、python、rails、rocketchat、rocketmq、rsync、ruby、saltstack、samba、scrapy、showdoc、solr、spark、superset、supervisor、teamcity、tikiwiki、unomi、uwsgi、vite、weblogic、webmin、xstream、xxl-job、yapi、zabbix

**缺口：** 知識可操作 26/145、有路由 12/145、三層齊全 12/145；工具層 145/145（全數 1）。上列 118 個元件皆無 CVE 段落與指紋路由。

## 6. 缺口與優先序

依 `scripts/coverage.ts` 與 `tests/tools/coverage.test.ts` 基準（2026-12-31）：

- **Web（PortSwigger）**：知識 21/31、路由 17/31、工具 29/31、三層齊全 14/31；25 道題中 21 道所需知識全可操作、14 道三層齊全。知識缺口 api-testing、csrf、cors、clickjacking、dom-based、web-cache-deception、web-cache-poisoning、host-header、mcp-server、web-llm；工具缺口 race-conditions（×3）、authentication（×2）。
- **Web（PATT）**：知識 30/59、路由 20/59、工具 56/59、三層齊全 18/59；題目加權知識 21/25、三層齊全 15/25。29 個主題知識未達 k2、39 個無路由；工具缺口 race-condition（×3）、brute-force-rate-limit（×1）、hidden-parameters。
- **CTF 技法**：知識 21/34、路由 19/34、工具 31/34、三層齊全 16/34；題目加權知識 17/25、三層齊全 13/25。知識缺口集中在 Java（memory-shell、graalvm-continuation、sandbox-escape、bytecode-classload）、PHP（disable-functions-bypass、type-juggling）、Python 反序列化／沙箱與通用不安全的隨機性；工具缺口 generic-race-condition-exploit（×3）、java-jndi-jdbc-multistage（需動態監聽，超出 --network none 邊界）、generic-insecure-randomness-credentials。
- **CVE／元件**：知識 26/145（另 cgi 為 k1）、路由 12/145、三層齊全 12/145；118 個 Vulhub 元件無段落，是目前最大缺口。已覆蓋集中在 PHP、Java 反序列化、代理／基礎設施與常見框架（見 §5.1）。
- **共同限制**：所有分數只代表開發資產存在，未經真實模型效果驗證；題目加權樣本為 `external_labs/alibaba-ctf` 的 25 道 web 題（提示來自 `solution/solve.sh` 的 Hints 段，僅供矩陣評分）。n=1 與單一資料集不足以推論解題率。

## 7. 維護

- 檢視報告：`npx tsx scripts/coverage.ts <matrix> [--json]`，`<matrix>` 為 `web-coverage`、`web-coverage-patt`、`ctf-technique-coverage`、`cve-component-coverage`；可用 `npm run check` 或 `npx vitest run tests/tools/coverage.test.ts` 驗證引用與棘輪基準。
- 四份矩陣：`tests/manual/web-coverage.json`、`tests/manual/web-coverage-patt.json`、`tests/manual/ctf-technique-coverage.json`、`tests/manual/cve-component-coverage.json`；評分與缺口邏輯在 `scripts/coverage.ts`，守門在 `tests/tools/coverage.test.ts`。
- 補缺口流程：補 `product/skills/` 參考檔（必要時加路由規則 `apps/launcher/src/skill-routing.ts` 或工具），更新矩陣的 `knowledge`／`tool`／`routing`／`files`／`note` 與 `scoredAt`，再上調 `coverage.test.ts` 基準。不要在未補內容時只改矩陣分數或換分母。
- 已執行的兩輪 CTF 技法缺口補齊見 [ctf-technique-gap-fill-1](superpowers/designs/launcher/ctf-technique-gap-fill-1.md) 與 [ctf-technique-gap-fill-2](superpowers/designs/launcher/ctf-technique-gap-fill-2.md)；工具缺口第一輪（反序列化工具映像）見 [tool-gap-fill-1](superpowers/designs/launcher/tool-gap-fill-1.md)。歷史紀錄與審計狀態見 [handoff](superpowers/handoff.md)；本機題目與批次狀態見[本機題目清單](local-challenges.md)。

