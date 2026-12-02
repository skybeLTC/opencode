# Task Model Router：模型能力資料與決策契約

此文件是 OpenCode Task Model Router 的維護文件，說明候選模型、能力評分、費用資料如何形成 runtime metadata。執行時契約以 `packages/core/src/v1/config/config.ts`、`packages/opencode/src/tool/task.ts` 與 `packages/opencode/src/tool/task-model-router.ts` 為準。歷史的 R8.27／R8.29 測試產物不是現行設定。

## 適用範圍

- Router 啟用時，預設對透過 Task tool 新建的所有非 primary Agent 工作選擇模型與 variant，不涉及 Context Compaction。Agent 的 role、權限及執行步數不由 Router 決定。
- `experimental.task_model_router.exclude_subagents` 接受完整 Agent 名稱的陣列；省略或 `[]` 代表不排除任何 Subagent。命中的新 Task 使用既有固定選模方式；不支援 wildcard。此欄位不改變 Agent 權限，也不解除既有 routed Session 的 model/variant pin。Primary Agent 不納入新 Task 選模。
- `experimental.task_model_router.allow` 與 `exclude` 是候選範圍的設定權威。工作環境可設定 `allow: ["*-llm/*"]`，但程式不可將 `*-llm` 寫死。
- Work 使用 `backend: "jev"`（JEV Choice API）；Home 使用 `backend: "chat"`（`openai/gpt-6-luna:max`）。兩端各自維護 Config、Provider、allow/exclude 與 metadata，不共用私有輸入。
- 決策模型 `openai/gpt-6-luna:max` 與候選評分基準 `openai-llm/gpt-6-luna:max` 是不同的 provider 識別字。`minimum_quality_model` 必須等於 metadata 中的實際 key。

## 資料來源與轉換

1. 在各端取得 `provider.list()` 與 `allow/exclude` 展開後的完整 `provider/model:variant` 清單。公開 benchmark 不能證明本端實際存在某個 variant。
2. 在各端選用同一版 Artificial Analysis **Intelligence Index** 的公開分數。實際版本、觀察日期及來源由該端能力參考資料與 provenance 持有；版本更新時重新取得基準及候選分數，不混用不同版本。完整來源與版本說明見 [Artificial Analysis v5 公告](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5/) 及 [模型頁面](https://artificialanalysis.ai/models/gpt-6-luna)。
3. 優先直接對照相同模型、snapshot 與 reasoning effort。也可在資料維護階段用可比較的錨點合理推估，例如同模型兩個已知 effort 之間的 variant。記錄來源、理由及不確定性，清楚標為推估，不冒充 benchmark。確認 `none` 與公開 non-reasoning 的行為對應；對應尚未確認時只能作為明確標記的轉用推估。其他 snapshot、deployment 或相近模型的分數也可作為有理由的推估來源，不得宣稱為本端實測。Gateway 未宣告 effort 不足以證明該 effort 不可用；能力推估與實際 API 相容性分開記錄。無可信依據時維持缺分並回報；runtime 不補分。
4. 直接對應時原樣採用公開 Index 作為 `quality.overall`，不另做正規化。其他選定維度須有各自的可比較來源及完整對照，不能從 overall 分數拆出。
5. 將各候選的評分寫於 `models["provider/model:variant"].quality.overall`。不得把 base-model 分數複製到多個 variant；每個 variant 要有對應的可信分數。
6. 使用本端參考價格（USD／百萬 tokens，`input`、`output`、可選 `cached_input`）。Work 使用公司提供的價格；Home 使用訂閱時可用公開 API 價格作相對參考，不代表訂閱扣款。兩端價格不互相帶入。
7. `metadata_file` 接受 JSON 或 JSONC（行註解、區塊註解及尾端逗號）；語法錯誤時拒絕整份檔案，不使用部分解析結果。路徑仍須為絕對路徑或以 `~/` 開頭，檔案大小上限為 2,000,000 bytes。保留 `schema_version: 1`，包含已準備的 `quality` 與參考價格；在 metadata 相鄰資料保留來源、版本、推估理由及審查結論，不將這些紀錄傳入決策請求。
8. 在各端核對 metadata parse、候選評估及必要的獨立 binary 啟動。不能因模型出現在 `allow` 就補分。

## 候選排除與錯誤

Instance bootstrap 在 Config 合併及 plugin 初始化後建立一份候選快照；即使預設停用 Router，也先為該 generation 建表。新 routed Task 只使用快照，reload 才重建；不自動監看 `metadata_file`。Resume 仍以現有 allow/exclude 及 Provider 可用性檢查 pin，不重新套用新 Task 的價格／品質篩選，也不呼叫決策後端。

`allow/exclude` 與 Provider 的必要限制先決定**可考慮的候選範圍**。初始化只驗證這些候選與 baseline 需要的 metadata，不檢查其他模型。程式會區分：

- `missing_quality`：該 variant 缺少任一已設定的能力分數；排除該候選，並保留缺少的維度供診斷。
- `missing_metadata`：缺少使用者維護的 `pricing.input` 或 `pricing.output`，並同時列出缺少的能力維度。Exact variant 的 pricing 整筆優先，否則用 base pricing；不以 Provider catalog 費率補缺。`cached_input` 沿用既有 optional 欄位，缺值為未知而不是免費，不作初始資格的額外硬門檻。
- `below_minimum_quality`：沒有任何已選能力維度**嚴格高於** `minimum_quality_model` 對應維度；包含所有維度都與基準相等的候選。此預篩用於縮小決策候選，不代表已證明能完成特定任務。

Runtime 不補分，不能將缺分視為零，也不要求 JEV 或 Chat 推估。`minimum_quality_model` 缺少必要能力分數、維度不合法或所需 metadata 無法讀取時，不建立可用快照；這些 Router 資料錯誤不應中止無關功能。若沒有合格候選，需要 Router 的新 Task 明確失敗，不靜默改選其他模型。只有最終合格候選的分數與參考價格會進入 JEV／Chat request。

本機文字 `run` 和 TUI 啟動時將報告寫入終端；TUI 由主程序在開啟 alternate screen 前顯示，不用 toast。使用 `opencode debug task-router` 重新取得文字報告及 eligible IDs；`--json` 輸出已篩選的 Config／Provider 投影，以及同一次初始化實際保存的 `evaluation`（admitted 數量、eligible 的精確決策資料、excluded 原因）。這不是重新讀取 metadata 後的估計。一般 `run --format json` 不插入額外報告。

2026-11-17 R2 研究審查表的 46 筆候選中，19 筆可與公開模型名稱及 effort 直接對應。當 `minimum_quality_model` 為 `openai-llm/gpt-6-luna:max`，且 `quality_dimensions` 只有 `overall` 時，基準為 Index 28 分。嚴格比較會排除與基準同為 28 分的候選；以當時 46 筆 inventory 計算，預期 14 筆通過，4 筆低於基準，1 筆等於基準，27 筆缺分。這些是當時資料的預期數量，不代表重新執行 Work inventory 的結果。研究表的 `null` 不得直接載入 runtime metadata。

## 選模目標與資料限制

最低品質基準只負責候選預篩。JEV 與 Chat 依個別 Task 的難度、正確性與風險要求，先判斷哪些候選足以可靠完成，再比較任務適配與參考價格。適配接近時傾向參考價格較低者；參考價格接近時傾向較符合需求者。這是定性比較，不使用固定分差、價格比值或 `score / price`。便宜但不足以完成任務的模型不應優先；任務不需要的更高能力也不值得大幅加價。分數不是成功率或任務的固定品質門檻。

候選輸入只含必要能力分數及 input/output/cached-input 參考價格。決策不依賴實際帳務、token usage、預測成功率、retry 或 rework；參考價格也不代表完整執行成本。

選模請求只回傳核准的 model/variant ID；若沒有任何候選足以可靠完成任務，JEV 與 Chat 可回傳 `no_qualified_candidate`。明確拒絕與非法 ID 分開診斷，兩者都不建立 Child 或自動改選。回傳 ID 不能證明被選模型完成任務的品質，也無法直接觀察決策後端的完整理由。要驗證真實品質，必須另行測試執行結果。選模失敗仍維持 fail-closed，不自動改選。

## Runtime 開關與 Session

`task_model_router.enabled` 在 Router 區塊存在時預設開啟；缺少 Router 區塊不能由 Runtime 強行啟用。HTTP 的 `/experimental/task-router` runtime override 僅影響本 server 內目前的 Instance generation，並且不寫回 `opencode.jsonc`。同一 directory 的新 generation 使用 config default；已關閉的 generation 不得修改新 generation 的 override。關閉後的新 Task 按原本 Task 方式執行。

新版 Router Child Session 透過 `session.metadata.task_model_router === true` 明確標記；其 Resume 仍使用原有模型與 variant，不重新呼叫決策模型。R8.23 舊 Session 只有 `session.model`，沒有此標記：無論 Router 目前啟用或關閉，未標記的既有 Session 均沿用已保存的模型與 variant，不把既有 Session 重新視為新的 Router 選擇；也不從此欄位獨立證明其來源或回填 Router 標記。上述 Resume 契約仍要求原 Agent 存在且符合既有權限與模型檢查。若設定移除原 Agent，使用該 Agent 名稱 Resume 會明確失敗，不自動重新分派角色；Session 歷史不因此刪除。

## 驗證與部署界線

- 離線：核對設定 schema、metadata parse、缺值與低於門檻的篩選、runtime 狀態、Session Resume。
- Work JEV／Home Chat：目前兩種模式均在 Work 用額外 binary 驗證，保留分開的輸入與實際 auth/transport 證據。依現行驗收說明確認測試隔離、送出守門與清理，再執行使用者已授權的必要 Task／Child／Resume 測試；Resume 保持 pin，不再次決策。Work-hosted Chat 不代表已核對 Home WSL 的實際 inventory 或訂閱認證，也不要求到 Home 重複跑功能測試。
- 完整生命週期：另行觀察 Task 與 `dispose` 後的自然退出；R8.28 inventory 的 `NATURAL_EXIT` 不代表 R8.24 `POST_DISPOSE_STUCK` 已修復。
- 文件、隔離候選與測試不代表正式採用。正式套用、commit、push、安裝與部署各自另行授權。
