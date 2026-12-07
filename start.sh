#!/bin/bash
# 圆桌 Roundtable · Hub 启动脚本（macOS）
# 用法: ./start.sh
# 可用环境变量覆盖: ROUNDTABLE_PORT（默认8791）、ROUNDTABLE_HOME（默认 ~/.roundtable）
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${ROUNDTABLE_PORT:-8791}"
DATA_DIR="${ROUNDTABLE_HOME:-$HOME/.roundtable}"
LOG_FILE="$DATA_DIR/hub.log"
PID_FILE="$DATA_DIR/hub.pid"
MANAGED_NODE="${ROUNDTABLE_NODE:-}"   # 可选：指定一个 node 绝对路径

ok()  { printf '\033[32m✅ %s\033[0m\n' "$1"; }
err() { printf '\033[31m❌ %s\033[0m\n' "$1"; }

# ---- 选择 Node（hub 需要 >= 22.5，因使用内置 node:sqlite）----
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  if node -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=5)?0:1)' 2>/dev/null; then
    NODE_BIN="$(command -v node)"
  fi
fi
if [ -z "$NODE_BIN" ]; then
  if [ -x "$MANAGED_NODE" ]; then
    NODE_BIN="$MANAGED_NODE"
  else
    err "找不到 Node >= 22.5。请安装 Node 后重试，或用 ROUNDTABLE_NODE=/path/to/node ./start.sh 指定"
    exit 1
  fi
fi

# ---- 已在运行？----
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  ok "Hub 已在运行 (pid $(cat "$PID_FILE"))，端口 $PORT"
  [ -f "$DATA_DIR/token.txt" ] && echo "   控制台: http://127.0.0.1:$PORT/?token=$(cat "$DATA_DIR/token.txt")"
  exit 0
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  err "端口 $PORT 已被其他进程占用。先执行 ./stop.sh，或换端口启动: ROUNDTABLE_PORT=<其他端口> ./start.sh"
  exit 1
fi

# ---- 启动（nohup 后台常驻，关终端不影响）----
mkdir -p "$DATA_DIR"
nohup "$NODE_BIN" "$DIR/hub.js" --port "$PORT" --home "$DATA_DIR" >>"$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"

# ---- 等待就绪 ----
TOKEN_FILE="$DATA_DIR/token.txt"
for _ in $(seq 1 30); do
  if [ -f "$TOKEN_FILE" ] && curl -s -m 1 -H "authorization: Bearer $(cat "$TOKEN_FILE")" "http://127.0.0.1:$PORT/v1/info" >/dev/null 2>&1; then
    ok "Hub 已启动 (pid $(cat "$PID_FILE"))，端口 $PORT"
    echo "   控制台: http://127.0.0.1:$PORT/?token=$(cat "$TOKEN_FILE")"
    echo "   日  志: $LOG_FILE"
    echo "   停  止: ./stop.sh"
    exit 0
  fi
  sleep 0.5
done
err "Hub 未能就绪，请查看日志: $LOG_FILE"
exit 1
