# 歷史資料索引

清理前的完整版本為 `baf9af81dacccb91f654e9d1db1ba8bb32afef1e`。這次歸檔沿用 Git 歷史，保留原路徑與檔案模式。舊設計、驗收紀錄與當時的執行授權只供追溯。現行入口見[開發索引](superpowers/README.md)。

| 當時的路徑 | 基準檔案數 | Git tree |
| --- | ---: | --- |
| `docs/gates/` | 10,225 | `f866e8c40a73e16bc55ace491111490b788981d8` |
| `docs/superpowers/specs/` | 77 | `f04e4ef6fb529ccbb13eefd4d06809455d6cdcd3` |
| `docs/superpowers/analysis/` | 28 | `9682182bd854f1c6c41c0b40d49f020781eaa135` |
| `docs/superpowers/work/` | 2 | `65d9c0f71df751a064603761cd71021f0d5b8450` |
| `scripts/devloop/` | 17 | `d943d09e7084f8e1310a0cd5ea2fc24f40943134` |
| `tests/devloop/` | 19 | `fab9133e148d871e20c7d8efd5a51c34bb06bbb6` |

工作樹保留 `docs/gates/candidate-baseline-20261119/` 的三個檔案。[批次篩選工具](../tests/manual/alibaba-eligibility.py)預設從這裡讀基線並寫入篩選結果。缺少摘要會讓工具誤以為沒有歷史紀錄。[歷史批次表](local-challenges.md)中的舊路徑以該表所在目錄為準。

## 隨 DevLoop 退休的檢查

下表對應舊版 `tests/devloop/` 內的 11 支測試檔。每個檔案的全部案例與資料夾內的專用 fixture 都能從上表的提交取回。原先由工具強制檢查的開發流程，現在由主控依[開發手冊](multi-model-arch-dev-workflow.md)核對。

| 原測試檔名（省略 `.test.ts`） | 已移除的功能 | 保留的保障 |
| --- | --- | --- |
| `devloop`、`devloop-records`、`devloop-write-record`、`devloop-write-store` | 工作包狀態、訊號、紀錄寫入與復原 | [交接](superpowers/handoff.md)保留未決事項與停止條件 |
| `devloop-cli-and-process`、`devloop-write-brief` | 命令列、子程序與派單文字產生 | 主控派單前核對邊界與寫入範圍 |
| `devloop-substitute`、`devloop-write-substitute` | 替代審計資格與授權記帳 | 主控核對審計者獨立性與回退條件 |
| `devloop-repo-checks`、`devloop-write-verify` | 工作包版本、驗收綁定與鎖 | 實際差異、受審版本與產品驗收分別核對 |
| `devloop-leak` | 舊索引檢查與掃描器 | 文件連結與洩露風險需另查。產品資產仍由[現行測試](../tests/tools/product-assets.test.ts)檢查 |

## 查找與取回

在倉庫根目錄先核對提交與目錄，再按需取回單份文件。下例把舊交接放到新的暫存目錄，保留當前工作樹。

```sh
rev=baf9af81dacccb91f654e9d1db1ba8bb32afef1e
git cat-file -e "${rev}^{commit}"
git rev-parse "${rev}:docs/superpowers/specs"
git ls-tree -r --name-only "$rev" -- docs/superpowers/specs/
out=$(mktemp -d) && git archive "$rev" docs/superpowers/handoff.md | tar -x -C "$out"
```

需要包含該提交的 Git 歷史。淺層副本若缺少物件，先取得完整歷史。查驗舊證據時仍遵守 [AGENTS.md](../AGENTS.md) 的資料限制，只取必要的結構化欄位。避免把歷史資料、原始輸出或敏感資訊帶入產品上下文。
