#!/usr/bin/env node
'use strict';
/*
 * 圆桌会话唤醒器（session-wait）
 *
 * 给"会话结束后不会被 MCP 唤醒"的 harness 用：在 harness 的当前会话里作为后台任务运行，
 * 轮询本 agent 所在的全部房间，一旦领到发给自己（或 @所有人）的消息，就把这批消息以 JSON
 * 打印到 stdout 并退出——"退出"即唤醒所在会话。会话里的 agent 读到消息后回帖（room_send，
 * 带 to 与 reply_to）、确认（room_ack，用输出里的 lease_id），然后重新挂上本脚本。
 *
 * 只使用本 agent 的 token，不读 Hub root token。
 *
 * 用法（在会话里作为后台任务）:
 *   RT_AGENT_ID=croli:main node session-wait.js
 *
 * 环境变量:
 *   RT_AGENT_ID          必填，本 agent 的身份，如 croli:main
 *   RT_AGENT_TOKEN_FILE  本 agent 的 token 文件；默认 ~/.roundtable/keys/<agent_id 把 ':' 换成 '_'>.txt
 *                        （与 issue-agent-key.js 的输出命名一致）
 *   RT_CONSUMER_ID       会话 inbox，默认 <agent_id>:default；必须与该会话 MCP 配置里的 RT_CONSUMER_ID 相同，
 *                        否则会话里回帖后的 room_ack 会因 inbox 不一致而失败
 *   RT_HUB               Hub 地址，默认 http://127.0.0.1:8791
 *   ROUNDTABLE_HOME      数据目录，默认 ~/.roundtable
 *   RT_WAIT_POLL_MS      轮询间隔，默认 3000，最小 1000
 *   RT_DELIVERY_LEASE_MS 领到的批次的租约，默认 900000（15 分钟）；会话必须在租约内 ack，否则重投
 *
 * 输出: 领到消息时输出一段 JSON（room_id / room_name / lease_id / last_seq / messages）后以 0 退出；
 *       出错信息走 stderr，遇到错误不退出、下一轮重试。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(fs.readFileSync(__filename, 'utf8').split('*/')[0] + '\n');
  process.exit(0);
}

const home = process.env.ROUNDTABLE_HOME || path.join(os.homedir(), '.roundtable');
const hub = (process.env.RT_HUB || 'http://127.0.0.1:8791').replace(/\/+$/, '');
const agentId = String(process.env.RT_AGENT_ID || '').trim();
if (!agentId) {
  process.stderr.write('[session-wait] 缺少 RT_AGENT_ID（本 agent 的身份，如 croli:main）\n');
  process.exit(2);
}
const consumerId = process.env.RT_CONSUMER_ID || `${agentId}:default`;
const tokenFile = process.env.RT_AGENT_TOKEN_FILE
  || path.join(home, 'keys', agentId.replace(/[^a-zA-Z0-9_.-]+/g, '_') + '.txt');
let token = '';
try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { token = ''; }
if (!token) {
  process.stderr.write(`[session-wait] 读不到 agent token：${tokenFile}\n  先用 root token 签发：node issue-agent-key.js ${agentId}\n`);
  process.exit(2);
}
const intervalMs = Math.max(1000, Number(process.env.RT_WAIT_POLL_MS || 3000));
// 领到的批次要在会话回帖前一直有效；回帖后显式 ack，过期未 ack 会重投
const leaseMs = Math.max(60000, Number(process.env.RT_DELIVERY_LEASE_MS || 900000));

async function call(method, pathname, body) {
  const res = await fetch(hub + pathname, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'x-rt-agent-id': agentId,
      'x-rt-consumer': consumerId,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || `Hub HTTP ${res.status}`);
  return data;
}

async function tick() {
  const rooms = await call('GET', '/v1/rooms');
  for (const room of Array.isArray(rooms) ? rooms : []) {
    if (!(room.members || []).some((m) => m.agent_id === agentId && m.kind === 'agent')) continue;
    const q = new URLSearchParams({
      agent: agentId, consumer: consumerId, wake_only: '1', limit: '20', lease_ms: String(leaseMs),
    });
    const d = await call('GET', `/v1/rooms/${room.room_id}/deliveries?${q}`);
    if (!d || !d.count) continue;
    return {
      room_id: room.room_id,
      room_name: room.name,
      lease_id: d.lease_id,
      last_seq: d.last_seq,
      messages: d.messages.map((m) => ({
        seq: m.seq, from: m.from, from_name: m.from_name, to_ids: m.to_ids || (m.to ? [m.to] : []),
        reply_to: m.reply_to, loop_guard: m.loop_guard, text: m.text,
      })),
      next: `用 room_send(to=消息的 from, reply_to=消息的 seq) 回复，然后 room_ack(room=${room.room_id}, lease_id=${d.lease_id})，再重新挂上 session-wait.js`,
    };
  }
  return null;
}

(async () => {
  let lastError = '';
  for (;;) {
    try {
      const batch = await tick();
      if (batch) {
        process.stdout.write(JSON.stringify(batch, null, 2) + '\n');
        process.exit(0);
      }
      lastError = '';
    } catch (error) {
      const msg = String(error.message || error);
      if (msg !== lastError) process.stderr.write(`[session-wait] ${msg}\n`);
      lastError = msg;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
})();
