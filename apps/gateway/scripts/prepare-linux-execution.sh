#!/usr/bin/env bash
# Prepare trusted test dependencies as an ordinary user. No system packages or services are modified.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
root="$PWD/.cf-local/toolchains/sr-linux"
if [[ "$(uname -sm)" != "Linux x86_64" || "$(id -u)" == 0 ]]; then
  echo 'Use an unprivileged Linux x86_64 build account.' >&2
  exit 2
fi

verify() {
  test "$("$root/node/bin/node" --version)" = v24.11.1
  test "$("$root/bin/codex" --version | awk '{print $NF}')" = 0.179.0
  test -x "$root/bin/bwrap"
  test -x "$root/bin/rg"
  test -s "$root/linux-cloud.tar"
  test -s "$root/codex.tgz"
  test "$(tar -xOzf "$root/claude-sdk.tgz" package/claude | sha256sum | cut -d ' ' -f1)" = \
    b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5
  tar -tf "$root/linux-cloud.tar" | grep -Fx 'node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js' >/dev/null
  echo 'PASS Linux execution prerequisites'
}

if [[ "$#" == 1 && "$1" == --check ]]; then
  export HOME="$root/home" TMPDIR="$PWD/.cf-local/tmp" CODEX_HOME="$root/home/.codex"
  mkdir -p "$CODEX_HOME" "$TMPDIR"
  verify
  exit 0
fi
if [[ "$#" != 0 || -e "$root" ]]; then
  echo 'Expected a fresh .cf-local/toolchains/sr-linux. Existing files will not be overwritten. Use --check to inspect.' >&2
  exit 2
fi
mkdir -p "$root"/{bin,node,cloud,cache,tmp,home}
cd "$root"
export HOME="$root/home" TMPDIR="$root/tmp" npm_config_cache="$root/cache"
export npm_config_registry=https://registry.npmjs.org
pack() {
  local source archive
  source="$1"
  archive=$(npm pack "$source" --ignore-scripts --silent)
  mv -- "$archive" "$2.tgz"
}
pack 'node-linux-x64@24.11.1' node
pack '@openai/codex@0.179.0-linux-x64' codex
pack '@anthropic-ai/claude-agent-sdk-linux-x64@0.3.358' claude-sdk
tar -xzf node.tgz --strip-components=1 -C node
for item in bin/codex codex-path/rg codex-resources/bwrap; do
  tar -xzf codex.tgz -C bin --strip-components=4 "package/vendor/x86_64-unknown-linux-musl/$item"
done
export PATH="$root/node/bin:$PATH"
export npm_config_nodedir="$root/node"
npm install --prefix cloud --no-audit --no-fund --omit=optional --ignore-scripts --no-save \
  '@cloudcli-ai/cloudcli@1.37.7' '@vscode/ripgrep-linux-x64@1.18.0' \
  '@anthropic-ai/claude-agent-sdk@0.3.358' '@openai/codex-sdk@0.156.1' '@openai/codex@0.156.1' 'better-sqlite3@12.11.1' 'node-pty@1.2.0-beta.19'
for module in better-sqlite3 node-pty; do
  (cd "cloud/node_modules/$module" && node-gyp rebuild --nodedir="$root/node" --jobs=3)
done
node -e "const db=require('./cloud/node_modules/better-sqlite3')(':memory:'); db.close()"
tar -cf linux-cloud.tar -C cloud node_modules
verify
