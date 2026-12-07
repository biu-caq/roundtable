#!/bin/bash
# 圆桌 Roundtable · Hub 停止脚本（macOS）
# 用法: ./stop.sh   （与 start.sh 使用相同的 ROUNDTABLE_HOME / 默认 ~/.roundtable）
DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="${ROUNDTABLE_HOME:-$HOME/.roundtable}"
PID_FILE="$DATA_DIR/hub.pid"

# 定位进程：优先 pid 文件，失效则按脚本路径兜底查找
PID=""
if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE")"
fi
if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then
  PID="$(pgrep -f "$DIR/hub.js" | head -n 1)"
fi

if [ -z "$PID" ]; then
  [ -f "$PID_FILE" ] && rm -f "$PID_FILE"
  echo "✅ 未发现运行中的 Hub"
  exit 0
fi

if ! kill -0 "$PID" 2>/dev/null; then
  rm -f "$PID_FILE"
  echo "✅ Hub 已不在运行（清理 pid 文件）"
  exit 0
fi

# 优雅停止（SIGTERM），最多等 5 秒
kill "$PID" 2>/dev/null
for _ in $(seq 1 20); do
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.25
done
if kill -0 "$PID" 2>/dev/null; then
  echo "优雅停止超时，强制结束…"
  kill -9 "$PID" 2>/dev/null
fi
rm -f "$PID_FILE"
echo "✅ Hub 已停止 (pid $PID)"
