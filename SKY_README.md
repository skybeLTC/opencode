# Sky OpenCode stable release 維護指南

本指南適用於 fork 的 `sky/vX.Y.Z` release branches。建立 checkout、設定 remotes、fetch、保留 base tags 和 bootstrap 的政策由 fork `main:README.md` 與 `main:sky-tools/setup-local-repo.sh` 維護；本分支不另建一套流程。

## 選擇與驗證 stable base

每個 `sky/vX.Y.Z` 分支以同名 upstream **published stable release** 的 tag 為基準。不要把 `upstream/dev` merge、rebase 或 pull 到 release branch，也不要從上一個 fork 分支衍生新版。依實際需求選擇 release，可以跳版；移植必要行為，不以重放 V1 commits 或程式碼為目標。發布前本地分支不設 tracking，發布後才追蹤同名 `origin` branch。

目前的 base 是 `v2.4.3` → `4e517ca4987fd57daffef1b47dd16c31c165b114`。重用既有 checkout 前，核對 `git status --short --branch`、`git rev-parse HEAD` 和 `git rev-parse 'refs/tags/v2.4.3^{commit}'`。採用後的 `HEAD` 應是此 base 或其 descendant；上游 tag identity 不可因 fork commit 而改變。

若已有 fork `main` 政策所定義的 `origin` 與 `upstream`，可從 release checkout 執行 `./sky-tools/check-release.sh`。此腳本以 `git ls-remote` 與 GitHub Releases API 區分：

- **Adopted release**：`origin/sky/vX.Y.Z` 中最高版本，尚未發布的 local branch 不計。
- **Published stable release**：upstream GitHub 標記為已發布 stable、且能在 upstream 找到同名嚴格 `vX.Y.Z` tag 的版本。
- **Highest upstream tag**：upstream 觀察到的最高嚴格版本 tag；tag 比 published stable 新不代表可採用。

腳本不 fetch、不改 refs、不自動採用。GitHub metadata 不可用、published tag 找不到或同名本地 tag identity 不符時，腳本應失敗，不能改用最高 tag。即使 `Upgrade available: YES`，也要先依需求與驗證證據明確決定是否採用。

## 建置本地 CLI 與配對的 config schemas

在隔離且已安裝 frozen dependencies 的 Linux x64／arm64 checkout（含 WSL）執行 `./sky-tools/build-local.sh`。先確認 `package.json` pin 的 Bun 已由 `PATH` 選中；腳本不安裝或升級工具及套件。要取得可追溯的驗收產物，請從乾淨、已提交的 checkout 建置，且建置過程不要修改 source 或同時啟動另一個 build。

腳本呼叫 V2 的 `packages/cli/script/build.ts --single --skip-install`（含 Web UI），保留已取得的 frozen dependencies，使用 `X.Y.Z-sky.<short HEAD>` 與 channel `latest`。`latest` 保留 upstream stable 的 feature flag 預設值；未提交的 tracked／非忽略 untracked 變更會加 `.dirty`，這種驗證產物不能只靠 `HEAD` 重建。

成功時輸出至 `packages/cli/.cache/sky-local/`。每次 build 會替換此目錄；要保留舊產物，請在建置前保存其獨立副本。核對這些輸出再使用：

| 產物 | 判定方式 |
| --- | --- |
| `cli-linux-x64/bin/opencode` 或 `cli-linux-arm64/bin/opencode` | `--version` 應是 `opencode v<BUILD-INFO 的 version>`。 |
| `config.json`、`cli.json` | 來自同一 checkout 的 `packages/schema/script/config-schema.ts` 和 `packages/cli/script/schema.ts`。前者是 upstream server config schema（包含 upstream 已標註 deprecated 的 V1 欄位），後者供獨立 CLI 設定使用。新 profiles 採 V2 欄位，不依賴 V1 normalization。 |
| `BUILD-INFO`、`SHA256SUMS` | 從產物目錄執行 `sha256sum -c SHA256SUMS`，應全部 `OK`。`BUILD-INFO` 記錄完整 base 與 source commit、dirty 狀態、版本、channel、Bun、target；缺少完整校驗檔或 build 失敗時，不使用該次輸出。 |

生成物不提交。若變更 public Protocol 或 Server `HttpApi`，依 [AGENTS.md](AGENTS.md) 從 `packages/client` 生成相應 client；不要直接修改生成檔。Config 或 runtime 的必要測試依受影響 package 及合約選擇；不要把 upstream 的 build 成功當成 work／home 的設定、憑證或資料遷移驗證。

每個 logical change 在完成必要驗證並檢查 staged diff 後獨立提交。以英文 subject/body 記錄行為、理由和已執行的驗證，subject 樣式依 [AGENTS.md](AGENTS.md)；不要提交 credentials、private config、測試目錄、logs 或 handoff。

## 啟動隔離驗證與更新政策

`latest` 和 upstream stable 使用同一套 DB、managed service 名稱與預設 port。不得以正式設定、DB 或 service 執行移植測試。使用獨立 HOME／XDG／TMPDIR、`OPENCODE_DB`，以及明確的隔離 loopback endpoint；若測 managed service，另指定獨立 port，不使用 channel 預設 port。`OPENCODE_CONFIG` 只增加一份 server config 來源，不能隔離這些資源。

自行維護的 build 應在 CLI 的 global config 設定 `"update": "disable"`，避免背景更新檢查與自動安裝。Updater 依序讀取有效 global config 目錄下的 `config.json`、`opencode.json`、`opencode.jsonc`，以最後一個可解析的 policy 為準；未設定時預設 `notify`。請核對實際啟動環境讀到的 global config，不要只在 `OPENCODE_CONFIG` 指向的 profile 設定它。隔離測試執行 candidate binary 時必須另外設定 `OPENCODE_DISABLE_AUTOUPDATE=true`。Build helper 內的版本檢查也明確設定此環境變數。只有專門驗證 updater policy 的隔離測試 fixture 可以暫時移除該變數，且必須攔截 release 查詢、不得執行實際安裝。

這些設定不會禁用手動 `opencode upgrade` 或 TUI 手動更新入口。維護這個 fork 時，使用本指南的 stable 採用與重建流程，不使用 upstream 手動更新入口替換自編 binary。

## 從已發布的版本部署 Linux x64 CLI

僅在要部署已審查且已發布的 commit 時使用本節。本例在 Linux x64 glibc 主機建置同架構產物。先在獨立的乾淨 clone 核對完整 commit、`bun.lock`、`package.json` 指定的 Bun 版本及 Node 24。建置只使用此 checkout 和核准下載的相依套件，不引用另一個 checkout、既有試用 binary 或本機登入資料。以下從 repo 根執行；缺工具、依賴安裝失敗或產物版本不符就停止，不替換任何已安裝入口。

```bash
(
  set -e
  ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --frozen-lockfile
  version="2.4.3-sky.$(git rev-parse --short=10 HEAD)"
  cd packages/cli
  unset OPENCODE_PTY_BIN OPENCODE_MODELS_SNAPSHOT OPENCODE_RELEASE_NOTES BUN_COMPILE_RELEASE
  OPENCODE_VERSION="$version" OPENCODE_CHANNEL=latest OPENCODE_TARGET=linux-x64 \
    bun --no-install --no-env-file run script/build.ts --skip-install
)
```

`ELECTRON_SKIP_BINARY_DOWNLOAD=1` 只略過此 CLI 建置不需要的 Electron 桌面執行檔下載。`--skip-install` 使用前一步已安裝的本機架構相依套件，不再由建置程式重裝；若缺 native 套件，就停在相依套件核對。產物為 `packages/cli/dist/cli-linux-x64/bin/opencode`（glibc，含 Web UI）。建置後重核 Git 已追蹤的來源及 lockfile 未改。先用獨立 HOME、XDG 與 DB 驗 `--version` 符合 `2.4.3-sky.<short HEAD>`，並記錄產物 SHA-256。這只驗建置，不代表既有 profile 可直接啟動。

部署前確認本機 V2 profile、私有目錄、DB、設定來源、CA 路徑及 managed service 目前的歸屬。若已有 V2，先確認停服不會中斷工作，再由有權限的一方停止已核對的 V2 服務；不碰 V1 的資料或程序。把已核對的成品放在 `~/.local/share/opencodeV2/` 的獨立版本路徑，讓同目錄的 `bin/opencode` 指到該成品。保留原本的 config、data、state、cache 與 DB，不複製既有登入。以下入口應放在 `~/.local/share/opencodeV2/opencode`；先由操作人確認同一 config 目錄內的 `profile.jsonc` 已指向要載入的本機設定，並備妥 `cache/tmp`。勿把私有設定或 CA 放進 repo。

```bash
#!/usr/bin/env bash
set -euo pipefail
root="$HOME/.local/share/opencodeV2"
profile="$root/config/opencode/profile.jsonc"
if [[ ! -r "$profile" || ! -d "$root/cache/tmp" || ! -x "$root/bin/opencode" ]]; then
  printf '%s\n' 'V2 profile, temporary directory, or binary is not ready.' >&2
  exit 1
fi

unset OPENCODE_CONFIG_DIR OPENCODE_CONFIG_CONTENT OPENCODE_SIMULATE
unset OPENAI_API_KEY OPENAI_BASE_URL NODE_TLS_REJECT_UNAUTHORIZED OTEL_EXPORTER_OTLP_ENDPOINT
export XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data"
export XDG_STATE_HOME="$root/state" XDG_CACHE_HOME="$root/cache" TMPDIR="$root/cache/tmp"
export OPENCODE_CONFIG="$profile" OPENCODE_DB="$root/data/opencode/opencode.db"
export OPENCODE_DISABLE_AUTOUPDATE=true
exec "$root/bin/opencode" "$@"
```

入口不整批清除 `OPENCODE_*`；保留操作人選用的診斷開關及 `NODE_EXTRA_CA_CERTS`。已啟動的 managed service 不會因另開一次 CLI 改變自己的環境；saved env 也可能覆寫服務收到的值。**啟動前**先排除指向其他 DB、設定或認證的不明 saved env，不符就不啟動。**啟動後、登入前**確認執行檔、loopback listener、資料庫 FD、服務登記與實際環境相符；不符就不輸入認證。確認兩個所選 OpenAI 訂閱別名可同時登入、各自取得模型回覆後，才將 `~/.local/bin/opencode` 指向 `~/.local/share/opencodeV2/opencode`。使用 `command opencode` 的 Shell alias 可沿用，不需要新增帶環境後綴的日常指令。

持久訂閱別名另需一個相容的 operator-installed managed account adapter，本 repo 不隨 CLI 發布該 adapter。使用獨立取得、已審查的版本，依其 `COMPATIBILITY.md` 確認宿主與 adapter 的提交配對。managed service 的操作人環境需同時設定 `OPENCODE_MANAGED_ACCOUNT_PLUGIN`（已核對的絕對 `.mjs` 路徑）與 `OPENCODE_MANAGED_ACCOUNT_PLUGIN_SHA256`（該檔 SHA-256）；不得從專案設定取得。確認 service 實際收到同一組 pin 且 `plugin.use` 政策允許。未載入時不出現額外的 OAuth 方法、不使用已存別名出站，不以停用政策或改走其他帳號繞過。
