# 第三方開發 Skill 來源

`.claude/skills/` 內的第三方 Skill 為原始上游檔案的固定副本（未改寫內容），來源與版本如下：

| Skill | 上游 | 固定 commit | 授權 |
| --- | --- | --- | --- |
| `typescript-clean-code` | [bmad-labs/skills](https://github.com/bmad-labs/skills/tree/main/skills/typescript-clean-code) | `c8de4cb1aa940a3eea668ba0fb0a9a7724d65884` | MIT（見 `typescript-clean-code/LICENSE`） |
| `typescript-skill` | [jamesmbeams/typescript-skill](https://github.com/jamesmbeams/typescript-skill) | `b78741738f9b19fe37278d39543219e667ac708c` | MIT（見 `typescript-skill/LICENSE`） |

- `typescript-clean-code`：TypeScript 潔淨碼、重構工作流、code review／PR review 與 smell 參考；上游說明可在 `SKILL.md` 查看。
- `typescript-skill`：整理自 Matt Pocock / Total TypeScript 的 TypeScript 最佳實踐（上游註明非官方或背書）；單檔 `SKILL.md`。
- 更新方式：到上游取得新 commit 後，先檢查 diff 與授權，再整包替換對應目錄並更新本表的 commit。
- 這兩個 Skill 只供開發使用，不進 `product/`；本倉庫自身的邊界與驗收補充見 [TypeScript 優化與開發準則](../../docs/development/typescript-guidelines.md)。
