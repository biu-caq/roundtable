#!/bin/bash
set -euo pipefail
HOME_DIR="${ROUNDTABLE_HOME:-$HOME/.roundtable}"
PID_FILE="$HOME_DIR/mcp-http.pid"
[ -f "$PID_FILE" ] || { echo "HTTP MCP 未运行"; exit 0; }
PID="$(cat "$PID_FILE")"
if kill -0 "$PID" 2>/dev/null; then kill "$PID" 2>/dev/null || true; fi
rm -f "$PID_FILE"
echo "HTTP MCP 已停止"
