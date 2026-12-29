# Sky OpenCode stable release 維護指南

本指南適用於 fork 的 `sky/vX.Y.Z` release branches。建立 checkout、設定 remotes、fetch、保留 base tags 和 bootstrap 的政策由 fork `main:README.md` 與 `main:sky-tools/setup-local-repo.sh` 維護；本分支不另建一套流程。

## 選擇與驗證 stable base

每個 `sky/vX.Y.Z` 分支以同名 upstream **published stable release** 的 tag 為基準。不要把 `upstream/dev` merge、rebase 或 pull 到 release branch，也不要從上一個 fork 分支衍生新版。依實際需求選擇 release，可以跳版；移植必要行為，不以重放 V1 commits 或程式碼為目標。發布前本地分支不設 tracking，發布後才追蹤同名 `origin` branch。

目前的 base 是 `v2.4.3` → `4e517ca4987fd57daffef1b47dd16c31c165b114`。從空目錄開始時，依 fork [main 的 Fresh clone](https://github.com/skybeLTC/opencode/blob/main/README.md#6-fresh-clone) 取得授權來源，在 `main` 執行 `./sky-tools/setup-local-repo.sh sky/v2.4.3`，不要省略版本。這是新維護 checkout 的初始化，會設定 remotes、fetch 並切換分支，不是唯讀檢查。既有 checkout 先核對來源、分支、工作樹與完整 commit，不重跑初始化。

官方 tag 是基準，不是 fork 的交付 commit。核對官方與 fork 的 `refs/tags/v2.4.3`、本機 tag 和祖先關係。此版是直接指向 commit 的 lightweight tag；其他版本若是 annotated tag，另比對 tag object 與 peeled commit。保留分支時也要保留相符的 fork base tag；分支更新不代表 tag 已發布。缺漏或不一致時停止，依 `main` 政策另行處理。

若已有 fork `main` 政策所定義的 `origin` 與 `upstream`，可從 release checkout 執行 `./sky-tools/check-release.sh`。此腳本以 `git ls-remote` 與 GitHub Releases API 區分：

- **Adopted release**：`origin/sky/vX.Y.Z` 中最高版本，尚未發布的 local branch 不計。
- **Published stable release**：upstream GitHub 標記為已發布 stable、且能在 upstream 找到同名嚴格 `vX.Y.Z` tag 的版本。
- **Highest upstream tag**：upstream 觀察到的最高嚴格版本 tag；tag 比 published stable 新不代表可採用。

本分支的 `check-release.sh` 以 `ls-remote` 查詢，不 fetch、不改 refs、不自動採用；不要把其他分支的腳本行為套到此版。GitHub metadata 不可用、published tag 找不到或同名本地 tag identity 不符時，腳本應失敗，不能改用最高 tag。即使 `Upgrade available: YES`，也要先依需求與驗證證據明確決定是否採用。

## 建置本地 CLI 與配對的 config schemas

以下為 Linux x64 glibc 同機建置流程。使用獨立乾淨的 release checkout，與日常程式、設定和資料隔離。先依[隔離政策](#啟動隔離驗證與更新政策)準備環境，從 repo 根目錄執行。`RELEASE_COMMIT` 由操作者指定為已核准的完整 Git commit ID；正式部署必須另確認它已在預定分支發布。不可用目前 `HEAD` 自動填入核准值。

1. 核對 `git status --short --branch`、`git rev-parse HEAD`、`git rev-parse 'refs/tags/v2.4.3^{commit}'`，確認分支、乾淨狀態及基準正確。核對 `command -v bun`、`bun --version`、`command -v node`、`node --version` 和所需系統工具。此版 `package.json` 指定 Bun `1.4.4`，各建置入口均由 Bun 執行。下列 Bash 範例需要 `realpath`、`sha256sum` 和 Git。
2. 只有在獲准準備相依套件時，才於新 checkout 執行 `ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install --frozen-lockfile`。此步會取得專案依賴並可執行生命週期腳本（含 `fix-node-pty`、Husky）；不是驗證或升級工具的指令。已有同版 frozen dependencies 時不重裝。確認 `bun.lock`、`package.json` 及其他來源未改，且本機架構的 native 套件已備妥。不要從別的 checkout 借用成品、登入或個人建置快取。
3. 一次只建一種成品，不共用正在建置的目錄。含 Web UI 會執行 `packages/app` 的 Vite build；此版 Vite `8.2.4` 宣告 Node `^20.19.0 || >=22.12.0`。CI 的 `setup-bun` 為 native 安裝工具選 Node 24，不是所有 CLI 的固定前提。以下實例使用已備妥的 Node `26.4.0`。工具或依賴缺失就停止，不臨時下載。建置期間禁用對外網路，清除未核准的目標、模型快照、PTY、Web 資產及編譯器覆寫。建置腳本會清除指定輸出；先保存仍需留用的成品。

### Bun 含 Web UI 與配對 schema

`./sky-tools/build-local.sh` 要求本機分支為 `sky/vX.Y.Z`、對應 tag 存在且為祖先、Bun 版本精確相符。支援 Linux x64／arm64（含相符的 WSL）。不接受 detached HEAD。

建置沿用 upstream 預設的 `packages/cli/dist/`。原生腳本會先清空該目錄，包含既有的 binary 和 schema。若有仍需保留的成品，請改用另一份乾淨的 checkout。不要把 `dist/` 連到已安裝的版本目錄。確認輸出目錄可替換後，從 repo 根目錄執行下列指令。

```bash
(
  set -eu
  test "$(git branch --show-current)" = sky/v2.4.3
  test "$(git rev-parse HEAD)" = "${RELEASE_COMMIT:?需要已核准的完整 commit}"
  test "$(git rev-parse 'refs/tags/v2.4.3^{commit}')" = 4e517ca4987fd57daffef1b47dd16c31c165b114
  status=$(git status --porcelain -uall)
  test -z "$status"
  unset OPENCODE_RELEASE_NOTES OPENCODE_APP_ARCHIVE
  export OPENCODE_DISABLE_AUTOUPDATE=true
  ./sky-tools/build-local.sh
  cd packages/cli/dist
  sha256sum -c SHA256SUMS
  grep -Fx "source_commit=$RELEASE_COMMIT" BUILD-INFO
  grep -Fx 'source_dirty=false' BUILD-INFO
)
```

腳本呼叫 V2 的 `packages/cli/script/build.ts --single --skip-install`（含 Web UI），保留已取得的 frozen dependencies，使用 `X.Y.Z-sky.<short HEAD>` 與 channel `latest`。`latest` 保留 upstream stable 的 feature flag 預設值；未提交的 tracked／非忽略 untracked 變更會加 `.dirty`，這種驗證產物不能只靠 `HEAD` 重建。

建置成功後，在同一個輸出目錄核對下列成品。安裝和回退都保留同次建置的兩份 schema、`BUILD-INFO` 和 `SHA256SUMS`，並核對設定檔引用的 schema 與選用的版本一致。

| 產物 | 判定方式 |
| --- | --- |
| `cli-linux-x64/bin/opencode` 或 `cli-linux-arm64/bin/opencode` | `--version` 應是 `opencode v<BUILD-INFO 的 version>`。 |
| `config.json`、`cli.json` | 來自同一 checkout 的 `packages/schema/script/config-schema.ts` 和 `packages/cli/script/schema.ts`。前者是 upstream server config schema（包含 upstream 已標註 deprecated 的 V1 欄位），後者供獨立 CLI 設定使用。新 profiles 採 V2 欄位，不依賴 V1 normalization。 |
| `BUILD-INFO`、`SHA256SUMS` | 從產物目錄執行 `sha256sum -c SHA256SUMS`，應全部 `OK`。`BUILD-INFO` 記錄完整 base 與 source commit、dirty 狀態、版本、channel、Bun、target；缺少完整校驗檔或 build 失敗時，不使用該次輸出。 |

### Node SEA 含 Web UI，或 Bun 不含 Web UI

以下兩條路徑不產生上述 helper 的 `BUILD-INFO`、校驗清單及獨立 schema。從同一核准來源另記錄完整 commit、tree、工具版本、channel、成品路徑、版號及 SHA-256，不能借用另一種成品的證據。

`BUILD_KIND` 只用於以下範例，選 `node` 或 `bun`。`ARTIFACT_ROOT` 必須是操作者預先建立、可寫、位於 checkout 外的私人隔離目錄。每次使用尚不存在的子目錄。Node SEA 需預先指定 `NODE_BIN` 為本機 Node **26.4.0** 的絕對路徑，且與 `PATH` 的 Node 相同。`build-node.ts` 依序查 `NODE_BIN` 和 `node`；找不到精確版本或指定其他目標時會嘗試從 `packages/cli/.cache/node/` 取用或下載 Node。`--skip-install` 不會停用這個行為，也不能取代版本和網路檢查。

```bash
(
  set -eu
  test "$(git rev-parse HEAD)" = "${RELEASE_COMMIT:?需要已核准的完整 commit}"
  test "$(git rev-parse 'refs/tags/v2.4.3^{commit}')" = 4e517ca4987fd57daffef1b47dd16c31c165b114
  git merge-base --is-ancestor 'refs/tags/v2.4.3^{commit}' HEAD
  status=$(git status --porcelain -uall)
  test -z "$status"
  test "$(bun --version)" = 1.4.4
  test -d node_modules
  test -f bun.lock
  root=$(realpath -e -- "${ARTIFACT_ROOT:?需要隔離輸出根目錄}")
  test -d "$root" && test -w "$root" || exit 1
  case "$root/" in "$(pwd -P)/"*) exit 1 ;; esac
  case "${BUILD_KIND:?指定 node 或 bun}" in node|bun) ;; *) exit 1 ;; esac
  out="$root/$BUILD_KIND"
  test ! -e "$out"
  test ! -L "$out"
  unset OPENCODE_TARGET OPENCODE_MODELS_SNAPSHOT OPENCODE_PTY_BIN BUN_COMPILE_RELEASE
  unset OPENCODE_APP_ARCHIVE OPENCODE_RELEASE_NOTES
  export OPENCODE_CHANNEL=latest OPENCODE_DISABLE_AUTOUPDATE=true
  short=$(git rev-parse --short=10 HEAD)
  export OPENCODE_VERSION="2.4.3-sky.$short"
  if test "$BUILD_KIND" = node; then
    case "${NODE_BIN:?須提供 Node 絕對路徑}" in /*) ;; *) exit 1 ;; esac
    test -x "$NODE_BIN"
    test "$(realpath -e -- "$NODE_BIN")" = "$(realpath -e -- "$(command -v node)")"
    test "$("$NODE_BIN" -p '`${process.version} ${process.platform} ${process.arch}`')" = 'v26.4.0 linux x64'
    export NODE_BIN
    bun --no-install --no-env-file run --cwd packages/cli script/build-node.ts --single --skip-install "--outdir=$out"
    binary="$out/cli-node-linux-x64/bin/opencode2-node"
    expected="opencode2-node v$OPENCODE_VERSION"
  else
    bun --no-install --no-env-file run --cwd packages/cli script/build.ts --single --skip-install --skip-web-ui "--outdir=$out"
    binary="$out/cli-linux-x64/bin/opencode"
    expected="opencode v$OPENCODE_VERSION"
  fi
  test "$("$binary" --version)" = "$expected"
  test "$(git rev-parse HEAD)" = "$RELEASE_COMMIT"
  status=$(git status --porcelain -uall)
  test -z "$status"
  git rev-parse HEAD 'HEAD^{tree}'
  printf '%s\n' "$expected"
  sha256sum -- "$binary"
)
```

任一檢查或命令失敗，停止使用該輸出。不同建置可能有相同版號，請以實際成品雜湊區分。CLI 成品與建置快取不提交。若變更 public Protocol 或 Server `HttpApi`，依 [AGENTS.md](AGENTS.md) 從 `packages/client` 生成相應 client；不要直接修改生成檔。建置成功不代表設定、憑證或資料遷移驗證通過。

每個 logical change 在完成必要驗證並檢查 staged diff 後獨立提交。以英文 subject/body 記錄行為、理由和已執行的驗證，subject 樣式依 [AGENTS.md](AGENTS.md)；不要提交 credentials、private config、測試目錄、logs 或 handoff。

## 啟動隔離驗證與更新政策

`latest` 和 upstream stable 使用同一套 DB、managed service 名稱與預設 port。不得以正式設定、DB 或 service 執行移植測試。建置與測試都在隔離環境執行，使用獨立的 `HOME`、XDG 四個根、`TMPDIR`、`OPENCODE_DB` 與合成設定，關閉對外網路。服務測試使用隔離的 loopback 與獨立 port；只有在獨立 network namespace 中才能測試與日常服務相同的 port 或原生預設值。`OPENCODE_CONFIG` 只增加一份 server config 來源，不能隔離這些資源。

自行維護的 build 應在 CLI 的 global config 設定 `"update": "disable"`，避免背景更新檢查與自動安裝。Updater 依序讀取有效 global config 目錄下的 `config.json`、`opencode.json`、`opencode.jsonc`，以最後一個可解析的 policy 為準；未設定時預設 `notify`。請核對實際啟動環境讀到的 global config，不要只在 `OPENCODE_CONFIG` 指向的 profile 設定它。隔離測試執行 candidate binary 時必須另外設定 `OPENCODE_DISABLE_AUTOUPDATE=true`。Build helper 內的版本檢查也明確設定此環境變數。只有專門驗證 updater policy 的隔離測試 fixture 可以暫時移除該變數，且必須攔截 release 查詢、不得執行實際安裝。

這些設定不會禁用手動 `opencode upgrade` 或 TUI 手動更新入口。維護這個 fork 時，使用本指南的 stable 採用與重建流程，不使用 upstream 手動更新入口替換自編 binary。

## 從已發布的版本部署 Linux x64 CLI

僅供已獲部署授權、確認發布來源及成品校驗成功後使用。下列為 Linux 原生 XDG 預設位置；若實際位置不同，先確認有效路徑與現有資料的歸屬，不要為了符合範例另建 profile。正式環境不沿用測試用的 HOME、XDG、DB 或 port 覆寫。

1. **選定成品。** 依上方流程從乾淨來源建置，驗實際要用的 binary，不以同版另一種成品代替。在獨立環境驗版號、服務啟停及所需 plugin。記錄舊入口的實際目標、成品雜湊、設定及配對版本；先確認 DB 相容性與可回退性。
2. **確認使用者與服務。** 在服務外的終端操作，暫停自動啟動來源，確認用戶端、進行中工作與待恢復工作。核對服務登記、PID 與起始時間、實際執行檔、loopback listener、DB 檔案及開啟它的程序。無法辨識時停止；不能只靠 port 空閒判定 DB 可用。既有服務須先安全停止，再確認沒有其他使用者或 DB 占用。
3. **安放與設定。** 保留 `~/.local/share/opencode/` 下現有資料與登入。在其 `versions/` 下建立新的獨立版本目錄，名稱區分 runtime、Web UI 與版本；使用上述 Bun helper 時，將 target 目錄、兩份 schema、`BUILD-INFO` 和 `SHA256SUMS` 一起複製到新版本目錄，在目的地執行 `sha256sum -c SHA256SUMS`。其他建置方式依各自的產物紀錄驗證。保留 binary 的執行權，核對雜湊。不覆蓋舊成品、不複製或重建 DB。沿用 `~/.config/opencode/opencode.jsonc` 與既有 `OPENCODE_CONFIG` 所選的額外設定檔，核對下節的相對路徑和授權。
4. **服務設定。** `~/.config/opencode/service.json` 是原生管理的 `0600` 本機實體檔，不手寫、不提交、不做檔案 symlink。`~/.local/state/opencode/service.json` 是執行時登記，不是設定副本。保留原本的本機 port；新環境需要指定 port 時，才透過已核准的 binary 執行 `service set port <port>`（`<port>` 代入核准值）。`service set`、`service unset env <key>` 可能先停止服務，僅在確認歸屬及停服安全後，逐鍵處理已辨識的過時設定。不要為載入 plugin 另存環境變數；不要輸出服務密碼或完整設定。
5. **切換及驗收。** 僅在日常入口不存在或已確認為預期 symlink 時，於 `~/.local/bin/` 同目錄建立暫時 symlink 並原子改名，使 `~/.local/bin/opencode` 直接指向新 binary，不經 launcher。核對 `command -v opencode`、`readlink -f`、版本、雜湊。由預定環境執行 `opencode service start`，以 `opencode service status` 配合程序、登記、listener、DB 與有效設定重新核對。再驗用戶端重用同一服務、Session 歷史和所需功能。服務不會因另一個用戶端改了環境就自動改用另一份設定。
6. **異常時停止。** 不反覆啟動、不刪登記、不猜測 DB。回退須另有授權，先認對並停止新服務，確認 DB 無人使用且與舊版相容，再還原先前記錄的成品入口、設定與 plugin 配對，重做同一組檢查。若 schema 或版本相容性不明，先保留現場，不用舊程式開啟或以備份覆蓋現有 DB。

## 載入獨立的原生 server plugin

Core 可單獨使用。另有套件時，依套件 README 與 `COMPATIBILITY.md` 取得精確配對，核對 `package.json` 的 server export 及實際入口。用標準 `plugins` 宣告套件**目錄**；`./`、`../` 相對於宣告所在的設定檔目錄，不是啟動目錄。搬移設定檔會改變解析結果，不應複製到另一個位置充當同一份設定。

需要委派原生 OAuth 時，只有服務實際選用的可信 `OPENCODE_CONFIG` 內的字面 `plugins` 宣告能授權。`integrity` 固定已驗證的本機 server-only `.mjs` 入口 bytes，`authorizeOAuth` 列出允許的原生方法；前者不等於後者。專案、inline 或 remote 設定不能代替可信來源。從預定 Location 核對 plugin 已啟用，再核對實際可用方法；兩者分開判斷。錯誤 pin、授權不符或實例退役時，不以舊實例或其他帳號替代。不得假設同程序 plugin 是安全沙箱。

### 受管理訂閱的唯讀額度

一般 `connection.resolve()` 不得交出別名憑證。內建 `UsageLimits` 查的是 OpenCode Console，模型回應也不提供原始標頭；共用檔無法在讀取時確認目前 Location、登入和授權。因此由宿主提供 `ctx.experimental.subscriptionQuota(maxAgeMs)`，只對固定的用量端點送出 GET，不接受呼叫端指定網址、標頭或帳號。宿主沿用原生登入刷新及政策檢查，送出前和回傳前都核對綁定。結果限 Provider ID、檢查時間、數值視窗與可用狀態。`maxAgeMs` 是可重用觀測值的毫秒數，`0` 要求更新；同一登入可合併並行查詢。

只對已審查且受本機權限保護的套件目錄，在可信 `OPENCODE_CONFIG` 的該筆 `plugins` 物件明列 `"options": { "readSubscriptionQuota": true }`。此宣告信任本機套件路徑，**不固定程式碼內容**，不得與 `integrity` 或 `authorizeOAuth` 混用。未獲此權限不提供查詢函式；沒有有效的 OAuth 委派就沒有可用額度。撤權後應在各 Location 停止顯示舊數值，不應改讀其他登入。套件版本與實測範圍見各自的 `COMPATIBILITY.md`。

每次查詢沿用 `activationSnapshot` 的准入條件與世代，並比對實際 activation。Location 已退出路由、外掛切換未完成、同 ID 已換實例或授權已撤銷時，舊讀取端不能送出請求或交付額度。未替換的實例在切換完成後可重新查詢，不重用舊世代的觀測值。
