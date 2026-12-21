---
name: ctf-agent-code-reading
description: 開發層級的產品運行與控制流閱讀指南。當需要理解一次 run 如何啟動、OpenCode 插件如何呼叫宿主、ControlService 的綁定／准入／工具生命週期，或要為 apps/ 代碼補上教學性註釋時使用。僅供開發學習與維護，不是 product/ 的解題 Skill。
---

# 看懂 CTF Agent 的 run 與控制流

此 skill 幫開發者快速定位與講解 `apps/` 的控制流；不涉及真正的解題、不啟動題目或模型 run。

## 閱讀順序

1. [`docs/development/run-lifecycle.md`](../../../docs/development/run-lifecycle.md)：完整的產品運行與控制流導覽（含啟動六階段、插件 RPC、ControlService 入口、停止與證據地圖）。
2. `apps/launcher/src/launch.ts`
   - `launch()`：先開 loopback RPC，再跑 `runLaunch()`。
   - `runLaunch()`：路徑守衛 → `prepareRun()` → product 白名單複製 → config 合併與 `startManagedOpenCode()` → `ControlService` → root session 綁定與 `START_MESSAGE` → 主迴圈 → 證據收尾。
3. `apps/launcher/src/control-rpc.ts`：檢查 bearer token、body 上限、heartbeat 與錯誤折返。
4. `apps/opencode-plugin/src/index.ts`
   - `setup(ctx)`：註冊 `ctf_*` 工具、hooks 與事件流。
   - `createCtfAgentController()`：看 `control()`、`onToolBefore`／`onToolAfter`、`onPrompt`、`onContext`、`onEvent`。
5. `apps/launcher/src/control-service.ts`
   - `handle()`：所有 hook 的唯一入口，先處理觀察事件，再把狀態轉移放進 `serial()`。
   - `bindRoot()`／`bindFromSdk()`：身分綁定與派單配對。
   - `admit()`：模型呼叫准入與預算。
   - `toolBefore()`／`executeManaged()`／`prepareSolver()`／`settleResource()`：受管工具生命週期。
   - `stopAll()`／`checkBudget()`：停止與預算。

## 寫教學性註釋的規則

- 在檔案開頭或類別／函式入口用 3–8 行說明責任、輸入輸出與在 run 中的位置；新增說明文字以繁體中文為主。
- 在安全與失敗路徑說明「為什麼這樣拒絕／為什麼 fail closed」，例如 unknown session 為何要等第一次 hook 才綁定、為何工具呼叫要先 mark 再消費。
- 在流程分段用簡短標題（Phase／Step），不要在每一行後面加註釋。
- 註釋與實際程式碼同一個 commit／變更；若流程改變，更新 `docs/development/run-lifecycle.md` 對應段落。
- 不要把單題解法、flag、執行期密鑰或模型輸出貼進註釋或文件。
