#!/bin/bash
# 启动 Roundtable Streamable HTTP MCP（供远程 connector 使用）。
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
HOME_DIR="${ROUNDTABLE_HOME:-$HOME/.roundtable}"
PORT="${RT_HTTP_PORT:-8792}"
PID_FILE="$HOME_DIR/mcp-http.pid"
LOG_FILE="$HOME_DIR/mcp-http.log"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "HTTP MCP 已在运行 (pid $(cat "$PID_FILE"))，端口 $PORT"
  exit 0
fi

mkdir -p "$HOME_DIR"
ROUNDTABLE_HOME="$HOME_DIR" RT_HTTP_PORT="$PORT" \
  nohup "$(command -v node)" "$DIR/mcp-http.js" --port "$PORT" >>"$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"

for _ in $(seq 1 30); do
  if curl -fsS -m 1 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    echo "HTTP MCP: http://127.0.0.1:$PORT/mcp"
    echo "connector token: $HOME_DIR/mcp-http-token.txt"
    exit 0
  fi
  sleep 0.3
done
echo "HTTP MCP 未能就绪，日志：$LOG_FILE" >&2
exit 1
