#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if (( $# > 1 )); then
    printf 'Usage: %s [directory containing repositories]\n' "$0" >&2
    exit 2
fi

WORKSPACE="${1:-$ROOT/..}"
if [[ ! -d "$WORKSPACE" ]]; then
    printf 'Directory not found: %s\n' "$WORKSPACE" >&2
    exit 2
fi
WORKSPACE="$(cd -- "$WORKSPACE" && pwd)"
cd -- "$ROOT"

if ! command -v code > /dev/null 2>&1; then
    printf '%s\n' 'The code command was not found: add VS Code to PATH.' >&2
    exit 1
fi

CODE=""
while IFS= read -r candidate; do
    if [[ "$candidate" != */remote-cli/* ]]; then
        CODE="$candidate"
        break
    fi
done < <(type -a -p code)

if [[ -z "$CODE" ]]; then
    printf '%s\n' \
        'The remote VS Code CLI cannot launch a development window.' \
        'Add the VS Code Desktop CLI to PATH or run this script from a local terminal.' >&2
    exit 1
fi

npm run compile --silent

exec env -u VSCODE_IPC_HOOK_CLI "$CODE" \
    --new-window --disable-extensions --extensionDevelopmentPath="$ROOT" "$WORKSPACE"
