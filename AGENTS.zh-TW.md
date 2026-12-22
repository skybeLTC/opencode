# `AGENTS.md` 的 Plugin 優先與版本相容性繁中對照

此檔只對照 Plugin 優先與版本相容性；執行規則以英文 [`AGENTS.md`](AGENTS.md#plugin-first-design-and-compatibility) 為準。

## Plugin 優先與版本相容性

- 實作、移植或升版前，先查目標版本的原生行為與公開 plugin API。符合契約就用原生行為；否則依序評估獨立 plugin、最小核心擴充且功能留在 plugin、僅改核心。先記錄前一方案無法滿足的功能、安全或一致性要求，再往下一方案評估。
- 獨立發布的 plugin 各用自己的 repository。在各 plugin 的 `COMPATIBILITY.md` 記錄 plugin commit 與版本（若有）、精確的 OpenCode 來源 repo 與版本、同一提交脈絡的起始支援 commit（含）、實測 commit、必要核心變更、測試範圍與結果。使用完整 commit ID。只在 fork 通過不等於上游相容；起始支援點也不代表每個後續 commit 都測過。
- 升版或採用同版新 commit 時，逐一測試未修改的 plugin。通過時只追加文件相容性紀錄。不相容時，若能確認第一個不相容 commit，將其標為前一支援區間的排除上界；不確定時只記已觀察到的失敗。重新評估實作方案、修正並重驗。plugin 程式有變更時，將修正與後續驗證通過的相容性紀錄分開提交。未驗或失敗的組合一律不標為支援。
