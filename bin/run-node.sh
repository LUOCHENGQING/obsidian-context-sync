#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export PLUGIN_ROOT="${PLUGIN_ROOT}"

find_node() {
  local candidates=(
    "$(command -v node 2>/dev/null || true)"
  )

  if [ -d "${HOME:-}/.nvm/versions/node" ]; then
    while IFS= read -r nvm_node; do
      candidates+=("$nvm_node")
    done < <(ls -1d "${HOME}/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -Vr || true)
  fi

  candidates+=(
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "/usr/bin/node"
    "${HOME:-}/.volta/bin/node"
    "${HOME:-}/.local/share/fnm/aliases/default/bin/node"
    "${HOME:-}/Library/Application Support/Antigravity/bin/agy-node"
  )

  for c in "${candidates[@]}"; do
    if [ -n "$c" ] && [ -f "$c" ] && [ -x "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  if [[ "${1:-}" == *"hook-runner"* ]]; then
    printf '{}'
    exit 0
  fi
  echo "obsidian-context-sync: node binary not found" >&2
  exit 1
fi

exec "$NODE_BIN" "$@"
