#!/usr/bin/env bash
set -euo pipefail

# Paths may only contain these characters: no quotes, $, `, ;, | or newlines.
SAFE_PATH='^[A-Za-z0-9._@+,~ /-]+$'

require_path() {
    if [[ ! $2 =~ $SAFE_PATH ]]; then
        printf 'Unsafe characters in %s.\n' "$1" >&2
        exit 2
    fi
}

require_path 'the script path' "${BASH_SOURCE[0]}"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
require_path 'the extension directory' "$ROOT"
if (( $# > 0 )); then
    printf 'Usage: install.sh\n' >&2
    exit 2
fi
cd -- "$ROOT"

if ! command -v code > /dev/null 2>&1; then
    printf '%s\n' 'The code command was not found: add VS Code to PATH.' >&2
    exit 1
fi

if [[ ! -d node_modules ]]; then
    npm ci --silent
fi

BUILD="$(mktemp -d)"
require_path 'the temporary directory' "$BUILD"
trap 'rm -rf -- "$BUILD"' EXIT
VSIX="$BUILD/code-review-sankey.vsix"
require_path 'the package path' "$VSIX"
npm run package --silent -- --out "$VSIX"
code --install-extension "$VSIX" --force
printf '%s\n' 'Code Review Sankey installed. Reload VS Code windows to use it.'
