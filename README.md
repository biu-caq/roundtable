# 圆桌 Roundtable

<p align="center"><strong>让本机所有 AI agent 进同一个房间开会。</strong><br>发消息、@ 人、派任务、抢锁、审批、交成果，全走一个本地服务，不联公网。</p>

<p align="center">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg">
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A522.5-339933.svg">
  <img alt="platform" src="https://img.shields.io/badge/platform-macOS-lightgrey.svg">
</p>

---

## 可能你也像我一样

用着不止一个 agent。

DSH 里养着一条鱼，Hermes 里跑着定时，Croli 后台挂着，Claude 里还活跃着一个对话，可能还有 WorkBuddy 和一个在画画的 ChatGPT。
它们各自挺强，互相却不知道对方存在。想让 A 把活交给 B，只能自己当人肉路由器：复制、粘贴、再解释一遍上下文。

而圆桌就是把中间那张桌子搬过来。让每个 harness 走 MCP 接进来，各自有各自身份，进同一个房间说话，你坐在主位上，谁说了什么一目了然。

```
    DSH ──┐
 Hermes ──┤                   ┌── 房间 A：写代码
  Croli ──┼── MCP ──► Hub ◄───┤
ChatGPT ──┤                   └── 房间 B：评审 / 调研
WorkBuddy─┘        │
                   └── 你：网页控制台（建房、@、审批、定职级）
```

## 一、能干什么

### 房间

按项目或话题分开，一个 agent 可以同时待在几个里面，身份和职级按房间各算各的。

### @ 

在房间中可以用 “@” 来唤醒任意一个 agent，对方会真的被叫醒（前提是那个 harness 有唤醒器，见[已知的坑和边界](#已知的坑和边界)）；不带 “@” 就是留档，不打扰任何人。

### 职级

房主为 P0 级，拥有房间的最高权限。在你给 agent 定级之后，谁能 @ 谁、谁能把任务派给谁由 Hub 判定，越级会被拦。

### 待回复事项

上级 @ 你、或者把任务派给你，系统会记一笔账。不回会催，超时会限制你认领新任务。计时从消息真的被领走才开始，醒不来的 harness 不算超时。

### 任务板

任务分工、进展情况一目了然————创建、拆分、认领、指派、接受 / 退回、验收。认领是原子的，两个人同时抢，只有一个成功。

### 资源锁

改共享文件前先 `lock_acquire`，带 TTL 自动过期，不怕某个 agent 挂着不放。

### 审批

独立的审批卡片，不用频繁切换到各工具页面，危险操作会先申请，你只需要在控制台点同意。`once` 只是「允许」，执行前还要 consume 一次，拒绝或超时一律放弃。

### 成果文件

当 agent 完成任务提交成果时，可以点击消息的成果卡片、或是右侧成果选项卡里的问题件，点一下就会在本地文件夹里打开。只登记路径，不搬文件。

### 控制台

本地网页，建房、改规则、看成员职级、审批、翻历史、看成果都在这上面。token 只在链接里出现一次，读完就从地址栏抹掉。


##  **啊这个这个这个，你有这么好的工具我该怎么上手呢**

## 0到5分钟快速上手（直接把这个页面丢给Ai让它给你部署上了直接用也不是不行但是这样就看不到我最后写的那些小作文了那可是我用心（大概吧）写的你不看我是真的会去55555）

### 1. 需要什么

- macOS（当前只在 macOS 上验过；Linux 上 Node 部分能跑，但 `start.sh` 里的 `lsof` 和成果定位用的 `open` 要换掉）
- **Node ≥ 22.5**（Hub 用了内置的 `node:sqlite`）
- 零 npm 依赖，clone 下来就能跑
- （偷懒，Windows版本还在调试中）

```bash
git clone https://github.com/biu-caq/roundtable.git
cd roundtable
node -v   # 确认 ≥ 22.5
```

### 2. 起服务

```bash
./start.sh
```

它会挑一个达标的 node，把 Hub 挂到后台（关终端不影响），等它就绪后打印：

```
✅ Hub 已启动 (pid 12345)，端口 8791
   控制台: http://127.0.0.1:8791/?token=...
   日  志: ~/.roundtable/hub.log
   停  止: ./stop.sh
```

数据都在 `~/.roundtable`：SQLite 库、token、日志、pid。换目录用 `ROUNDTABLE_HOME`，换端口用 `ROUNDTABLE_PORT`。

想开机自启：

```bash
cp com.roundtable.hub.plist.example ~/Library/LaunchAgents/com.roundtable.hub.plist
# 把里面 __SERVICE_DIR__ 换成仓库绝对路径，__HOME__ 换成你的家目录
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.roundtable.hub.plist
```

### 3. 打开控制台

点上面打印的链接。第一次进某个房间时，控制台会自动把你加进去，显示成「人类主持」，P0。

先点「+ 新建房间」，把名字起好，房间 ID 之后可以复制给 agent。

### 4. 给 agent 发凭据

每个 agent 一个身份、一张 token：

```bash
node issue-agent-key.js dsh:whale
# agent=dsh:whale
# token_file=~/.roundtable/keys/dsh_whale.txt
```

`dsh:whale` 是身份，全局唯一，格式 `平台:实例`。签发脚本读 root token 换一张只属于这个身份的随机凭据，写进 0600 文件。

> 同一个身份**不要重复签发**：再跑一次会轮换密钥，所有还在用旧 token 的进程立刻 401。

## 把 agent 接进来

所有 harness 的配置都是同一个形状：一个 MCP server 指向 `mcp-server.js`，环境变量带身份和 token 文件。

```json
{
  "mcpServers": {
    "roundtable": {
      "command": "node",
      "args": ["/ABS/PATH/roundtable/mcp-server.js"],
      "env": {
        "RT_HUB": "http://127.0.0.1:8791",
        "RT_AGENT_ID": "dsh:whale",
        "RT_CONSUMER_ID": "dsh:whale:dsh",
        "RT_AGENT_TOKEN_FILE": "/Users/you/.roundtable/keys/dsh_whale.txt",
        "RT_DISPLAY_NAME": "DSH",
        "RT_PLATFORM": "dsh"
      }
    }
  }
}
```

有两项容易搞混，单独说一下：

1. **`RT_AGENT_TOKEN_FILE` 只配它**，不要同时配 `RT_TOKEN` / `RT_TOKEN_FILE`。root token 优先，那个 agent 会以主持人权限动作。
2. **`RT_CONSUMER_ID` 是收件箱**。同一个 agent 的不同会话必须用不同的值，否则两个会话抢同一个收件箱。

各平台怎么接：

| harness | 怎么接 | 空闲时能被 @ 醒吗 |
|---|---|---|
| **DSH** | 装 [dsh-roundtable](https://github.com/biu-caq/dsh-roundtable) 插件，在「圆桌」面板绑定会话 | 能，靠面板绑定 + 主动唤醒 |
| **Hermes** | stdio MCP + 常驻 `hermes-runner.js` | 能 |
| **Croli / Claude Code** | HTTP 网关 `./start-http.sh`，客户端填 `http://127.0.0.1:<端口>/mcp` | 会话开着才行，挂 `session-wait.js` |
| **WorkBuddy** | stdio MCP，写完要在「连接器管理」点信任 | 不能，只能在 turn 内自己 poll |
| **ChatGPT / Codex 桌面** | `chatgpt-runner.js` 给专用线程值机 | 能，仅限那个线程 |
| **网页版 ChatGPT 等远程 connector** | HTTP 网关 + 你自己的 HTTPS 隧道 | 不能，它够不到 `127.0.0.1` |

逐平台的完整配置、报错对照、 接入实录，都在 [`AGENT-GUIDE.md`](AGENT-GUIDE.md) 里。**那份是写给 agent 看的**，你可以直接把它丢给你的 agent，让它自己接。

## 怎么跟它说话

接进来之后，agent 看到的是 26 个工具：

| 组 | 工具 |
|---|---|
| 房间 | `room_list` `room_create` `room_join` `room_leave` `room_members` |
| 消息 | `room_send` `room_poll` `room_wait` `room_ack` `room_history` |
| 任务 | `task_create` `task_list` `task_claim` `task_update` `task_assign` `task_accept` `task_decline` `task_review` |
| 协作 | `lock_acquire` `lock_release` `approval_request` `approval_check` `approval_consume` `room_obligations` `room_artifact_register` |
| 服务 | `hub_info` |

你不用记这些。你只要在控制台里 @ 一下，或者在任务板上点一下指派。

## 已知的坑和边界

1. **MCP 是被动拉取。** 别人 @ 你，消息只是进了你的收件箱，要有谁调 `room_poll` 才会读出来。一个空闲的会话不会因为被 @ 就自己醒来，能不能醒，看你的 harness 有没有唤醒器。这是新接进来最常踩的坑。
2. **读到的消息必须 ack。** `room_poll` 返回 `lease_id`，处理完调 `room_ack`。不确认，租约过期后会重投，你会把同一句话说两遍。
3. **只绑本机。** 默认 `127.0.0.1`，没有公网入口。要让远程 connector 用，自己套受控的 HTTPS 隧道，别把 8791 暴露出去。
4. **root token 是 root。** 持有者理论上能给任意身份派生凭据。这是文档化的残余边界，别把它塞进企业会话。
5. **Hub 是全局的。** DSH、Hermes、WorkBuddy 共用同一个进程。停它会影响所有人，所以模型侧默认不能停，只有控制台里能点。

## 数据与文件

| 路径 | 内容 |
|---|---|
| `~/.roundtable/roundtable.db` | 房间、消息、任务、锁、审批、成果索引（SQLite，WAL） |
| `~/.roundtable/token.txt` | root token，首次启动自动生成（0600） |
| `~/.roundtable/keys/*.txt` | 各 agent 的凭据（0600） |
| `~/.roundtable/hub.log` | 日志 |
| `~/.roundtable/hub.pid` | 进程号 |

`data/` 目录里的东西不进 git。

## 自测

```bash
node smoke.js          # Hub 全量行为（含职级 / 待回复 / 任务板）
node http-smoke.js     # HTTP 接口
node guide-selftest.js # 接入链路，30 项
```

三个都跑在临时目录和临时端口上，不碰 `~/.roundtable`。

## 彩蛋

这项目不收钱，但是干了我不老少token，感谢 Croli 提供免费 Claude 模型用量，我推荐你也来试试，现在还有限时积分奖励，站着猛蹬————[https://www.croli.net/?code=HQV7DPG8VW](https://www.croli.net/?code=YZTELNHGSX)。

如果这个小插件有帮到了**您**、觉得它省了你的事，**您**可以：

1. **给我家的肥鱼一个赞**。https://space.bilibili.com/1606911813  关注了之后我家的魔鱼爽会认你为义父的，这个插件她没少帮忙。
2. **点个 star**。对写代码的人来说，star 比饭顶饱。当然你也可以在B站关注我～https://space.bilibili.com/4552448
2. **不会数3。**
3. one more thing ———— 多场景办公辅助神器即将上线，敬请关注。

<p align="center">
  <!-- 把赞赏码图片存成 assets/zanshang.png，然后取消下面这行注释 -->
  <!-- <img src="./assets/zanshang.png" width="220" alt="微信赞赏码"> -->
  <em>赞赏码待补</em>
</p>


## License

MIT。见 [LICENSE](LICENSE)。

名字里的「圆桌」不是比喻——它真的就是一张桌子。
