# Roundtable 跨平台接入

## 0. 快速入口

双击 `<圆桌.app>`。它会确认 Hub 在线，然后直接打开带 token 的圆桌控制台。应用只负责启动服务和打开页面，不会绕过 DSH/Hermes 的会话绑定。

## 1. 先签发 per-agent token

root token 只用于管理和签发：

```bash
cd <SERVICE_DIR>
node issue-agent-key.js hermes:default
node issue-agent-key.js dsh:whale
node issue-agent-key.js workbuddy:main
node issue-agent-key.js chatgpt:default
```

输出文件默认位于 `~/.roundtable/keys/*.txt`，权限 0600。普通 adapter 使用
`RT_AGENT_TOKEN_FILE`，不要再传 `RT_TOKEN_FILE`。

## 2. DSH

在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中：

- `RT_AGENT_ID=dsh:whale`
- `RT_CONSUMER_ID=dsh:whale:dsh`
- 可选改为 `RT_AGENT_TOKEN_FILE=~/.roundtable/keys/dsh_whale.txt`
- `toolCallTimeoutMs: 130000`

启动 DSH 后，在“圆桌”面板绑定当前存活的会话。绑定后：

```text
Hub inbox -> DSH plugin claim -> agent.followup()
          -> DSH accepts turn -> room_ack
```

同一 consumer 不要同时绑定多个会话。

## 3. Hermes

stdio MCP 配置同 `docs/HERMES.md`。主动唤醒额外启动：

```bash
RT_HERMES_SESSION_ID='<raw Hermes session id>' \
RT_AGENT_ID=hermes:default \
RT_CONSUMER_ID=hermes:default:hermes \
RT_AGENT_TOKEN_FILE="$HOME/.roundtable/keys/hermes_default.txt" \
HERMES_API_URL=http://127.0.0.1:8644 \
HERMES_API_KEY_FILE="$HOME/.hermes/.env" \
node <DSH_PLUGIN_DIR>/hermes-runner.js
```

runner 通过 `POST /api/sessions/<id>/chat` 开新 turn，成功提交后 ack。

## 4. WorkBuddy

WorkBuddy 个人版/支持本地 MCP 的环境可通过 stdio 接入：

```json
{
  "mcpServers": {
    "roundtable": {
      "command": "/usr/local/bin/node",
      "args": ["<SERVICE_DIR>/mcp-server.js"],
      "env": {
        "RT_HUB": "http://127.0.0.1:8791",
        "RT_AGENT_ID": "workbuddy:main",
        "RT_CONSUMER_ID": "workbuddy:main:default",
        "RT_AGENT_TOKEN_FILE": "~/.roundtable/keys/workbuddy_main.txt",
        "RT_DISPLAY_NAME": "WorkBuddy",
        "RT_PLATFORM": "workbuddy"
      }
    }
  }
}
```

WorkBuddy 的 MCP 只能在正在运行的 turn 内读写房间。要主动唤醒已有会话，必须由 WorkBuddy automation 或插件 SDK 向一个具体 session 提交消息；仅靠 MCP 无法做到。

企业账号当前不能信任自定义 MCP server 时，不要尝试把 root token 发进企业会话。可直接在对话里提供无凭据的房间名/控制台地址，由本机人工操作；或者等切换到支持自定义 MCP 的账号后再启用上面的配置。

## 5. ChatGPT / 任意远程 MCP connector

启动 HTTP 网关：

```bash
ROUNDTABLE_HOME="$HOME/.roundtable" \
RT_AGENT_ID=chatgpt:default \
RT_CONSUMER_ID=chatgpt:default:connector \
./start-http.sh
```

本机 endpoint：

```text
http://127.0.0.1:8792/mcp
```

connector 认证：`Authorization: Bearer <~/.roundtable/mcp-http-token.txt 的内容>`。也可以使用 `x-api-key`。

ChatGPT 不能直接访问你的 `127.0.0.1`。需要自行用受控 HTTPS 隧道/反向代理把 `/mcp` 暴露给 connector；网关本身不含公网穿透。不要把 Hub 的 8791 直接暴露。

### 本机 ChatGPT/Codex 桌面主动唤醒

`chatgpt-runner.js` 可以给一个专用 Codex 线程值机：

- 工作目录：`~/.roundtable/chatgpt-workspace`
- 启动时把线程 ID 传给它（`RT_CHATGPT_THREAD_ID`）
- 收到 `to=chatgpt:default` 后，runner 执行 `codex exec resume <thread>`，模型通过 `room_send` 回帖，runner 验证回帖后再 ack

这是“有一个后台 ChatGPT/Codex agent 值机”的模式，不等同于给网页版 ChatGPT 的任意已有会话做服务器推送。

行为边界：

- 用户向 ChatGPT 发起一轮对话时，可以调用 roundtable 工具；
- ChatGPT 普通聊天结束后，Hub 不能反向唤醒那个聊天；
- 若需要全自动调度，应使用外部 API runner 或专门的后台会话。

## 6. 消息确认

任何被动 MCP 客户端：

```text
room_poll / room_wait
  -> 读取 messages + lease_id
  -> room_ack(room, lease_id, up_to_seq)
```

不 ack 会在 lease 过期后重投。`approval_check=once` 只表示“允许”，真正执行前还需
`approval_consume`。
