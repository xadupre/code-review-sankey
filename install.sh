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

if ! command -v node > /dev/null 2>&1 || ! command -v npm > /dev/null 2>&1; then
    printf '%s\n' 'Node.js 22+ and npm are required on PATH. In WSL, install them inside your Linux distribution.' >&2
    exit 1
fi

node_major="$(node -p 'process.versions.node.split(".")[0]')"
if (( node_major < 22 )); then
    printf 'Node.js 22+ is required (found major version %s).\n' "$node_major" >&2
    exit 1
fi

if [[ "$(uname -s)" == Linux ]] && command -v wslpath > /dev/null 2>&1; then
    npm_prefix="$(npm prefix)"
    if [[ "$npm_prefix" != /* ]]; then
        printf '%s\n' 'Windows npm was found on PATH. In WSL, use npm installed inside your Linux distribution.' >&2
        exit 1
    fi
fi

if [[ ! -x node_modules/.bin/vsce || ! -x node_modules/.bin/tsc ]]; then
    npm ci --include=dev
fi

BUILD="$(mktemp -d)"
require_path 'the temporary directory' "$BUILD"
trap 'rm -rf -- "$BUILD"' EXIT
VSIX="$BUILD/code-review-sankey.vsix"
require_path 'the package path' "$VSIX"
npm run package -- --out "$VSIX"
code --install-extension "$VSIX" --force
printf '%s\n' 'Code Review Sankey installed. Reload VS Code windows to use it.'
