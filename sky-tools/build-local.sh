#!/usr/bin/env bash
set -euo pipefail

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"
[[ "$(git rev-parse --show-toplevel)" == "$repo_root" ]] || die "not at the fork checkout root"
branch="$(git symbolic-ref --quiet --short HEAD)" || die "check out the matching sky/vX.Y.Z release branch"
[[ "$branch" =~ ^sky/(v[0-9]+\.[0-9]+\.[0-9]+)$ ]] || die "not a sky/vX.Y.Z release branch: $branch"
base_tag="${BASH_REMATCH[1]}"
base_commit="$(git rev-parse --verify "refs/tags/${base_tag}^{commit}")" || die "missing stable base tag $base_tag"
commit="$(git rev-parse HEAD)"
git merge-base --is-ancestor "$base_commit" "$commit" || die "$base_tag is not an ancestor of HEAD"
channel=latest

bun_path="$(command -v bun)" || die "Bun is not available in PATH; select the version pinned in package.json"
package_manager="$("$bun_path" --no-install -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).packageManager')"
[[ "$package_manager" =~ ^bun@([0-9]+\.[0-9]+\.[0-9]+)$ ]] || die "unsupported packageManager: $package_manager"
expected_bun="${BASH_REMATCH[1]}"
actual_bun="$("$bun_path" --version)"
[[ "$actual_bun" == "$expected_bun" ]] ||
    die "expected Bun $expected_bun, got $actual_bun ($bun_path); select the pinned Bun via PATH"
[[ -f bun.lock && -d node_modules ]] || die "existing frozen dependencies are required; this helper does not install them"

target="$("$bun_path" --no-install -p '`${process.platform}-${process.arch}`')"
case "$target" in
    linux-x64|linux-arm64) ;;
    *) die "this local build helper requires a Linux x64 or arm64 host (including WSL)" ;;
esac

source_status="$(git status --porcelain=v1 --untracked-files=all)"
version="${base_tag#v}-sky.$(git rev-parse --short=10 "$commit")"
dirty=false
if [[ -n "$source_status" ]]; then
    version+=".dirty"
    dirty=true
fi

outdir="$repo_root/packages/cli/.cache/sky-local"
# The native build clears --outdir; do not follow a redirected build directory.
[[ "$(realpath -m -- "$outdir")" == "$outdir" ]] || die "refusing a redirected build output path: $outdir"
printf 'Building %s (%s) with Bun %s\n' "$version" "$commit" "$actual_bun"
(
    cd packages/cli
    env -u OPENCODE_TARGET -u OPENCODE_MODELS_SNAPSHOT -u OPENCODE_PTY_BIN -u BUN_COMPILE_RELEASE \
        OPENCODE_VERSION="$version" OPENCODE_CHANNEL="$channel" \
        "$bun_path" --no-install run script/build.ts --single --skip-install "--outdir=$outdir"
)

"$bun_path" --no-install run packages/schema/script/config-schema.ts "$outdir/config.json"
(
    # The CLI package's bunfig preloads the OpenTUI Solid transform used by the schema imports.
    cd packages/cli
    "$bun_path" --no-install run script/schema.ts "$outdir/cli.json"
)

binary="cli-$target/bin/opencode"
(
    cd "$outdir"
    [[ "$(OPENCODE_DISABLE_AUTOUPDATE=true "./$binary" --version)" == "opencode v$version" ]] || die "built CLI version does not match $version"
    "$bun_path" --no-install -e '
      for (const file of ["config.json", "cli.json"]) {
        const schema = await Bun.file(file).json()
        if (!schema?.$schema) throw new Error(`Missing JSON Schema dialect: ${file}`)
      }
    '
)
[[ "$(git rev-parse HEAD)" == "$commit" && "$(git status --porcelain=v1 --untracked-files=all)" == "$source_status" ]] ||
    die "checkout changed during the build; discard this output and rebuild"
(
    cd "$outdir"
    printf 'base_tag=%s\nbase_commit=%s\nsource_commit=%s\nsource_dirty=%s\nversion=%s\nchannel=%s\nbun=%s\ntarget=%s\n' \
        "$base_tag" "$base_commit" "$commit" "$dirty" "$version" "$channel" "$actual_bun" "$target" > BUILD-INFO
    sums="$(sha256sum -- "$binary" config.json cli.json BUILD-INFO)"
    printf '%s\n' "$sums" > SHA256SUMS
)
printf 'Artifacts: %s\n' "$outdir"
