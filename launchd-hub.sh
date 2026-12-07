#!/bin/zsh
set -euo pipefail

SERVICE_DIR="$(cd "$(dirname "$0")" && pwd)"
ROUNDTABLE_HOME="${ROUNDTABLE_HOME:-$HOME/.roundtable}"
ROUNDTABLE_PORT="${ROUNDTABLE_PORT:-8791}"
ROUNDTABLE_HOST="${ROUNDTABLE_HOST:-127.0.0.1}"
NODE_BIN="${ROUNDTABLE_NODE:-$(command -v node)}"

mkdir -p "$ROUNDTABLE_HOME"
print -r -- "$$" > "$ROUNDTABLE_HOME/hub.pid"

exec "$NODE_BIN" "$SERVICE_DIR/hub.js" \
  --host "$ROUNDTABLE_HOST" \
  --port "$ROUNDTABLE_PORT" \
  --home "$ROUNDTABLE_HOME"
