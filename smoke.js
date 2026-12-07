#!/usr/bin/env node
'use strict';
/*
 * Roundtable 冒烟测试
 * 场景：hub + 两个 MCP 适配器实例（dsh:test / hermes:default）+ 人类(HTTP)侧。
 * 断言：建房/入房/@路由/互唤醒/任务原子认领冲突/审批允许/审批超时fail-closed/
 *       防循环loop_guard/锁互斥/预算限流。
 * 用法: node smoke.js   （自动拉起 hub 并在结束时清理）
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline');

const NODE = process.execPath;
const DIR = __dirname;
const PORT = 18791;
const HUB = `http://127.0.0.1:${PORT}`;
const TOKEN = 'smoke-token-123';

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${extra != null ? ' — ' + String(extra).slice(0, 140) : ''}`);
}

// ---------- MCP 客户端（stdio JSON-RPC） ----------
class McpClient {
  constructor(agentId, displayName, platform, envOverride = {}) {
    const env = {
      ...process.env, RT_HUB: HUB, RT_TOKEN: TOKEN,
      RT_AGENT_ID: agentId, RT_DISPLAY_NAME: displayName, RT_PLATFORM: platform,
      ...envOverride,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]; // 允许显式去掉某个 env
    this.proc = spawn(NODE, [path.join(DIR, 'mcp-server.js')], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.id = 0;
    this.pending = new Map();
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
    this.proc.stderr.on('data', () => {}); // 适配器日志静默
  }
  request(method, params) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); resolve({ timeout: true }); }
      }, 20000);
    });
  }
  async init() {
    const r = await this.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' },
    });
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return r;
  }
  async call(name, args) {
    const r = await this.request('tools/call', { name, arguments: args });
    if (r.timeout) return { timeout: true };
    const text = r.result && r.result.content && r.result.content[0] && r.result.content[0].text;
    const isError = r.result && r.result.isError;
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { isError, data };
  }
  async ack(room, received) {
    const data = received && received.data;
    if (!data || !data.lease_id) return { skipped: true };
    return await this.call('room_ack', {
      room, lease_id: data.lease_id, up_to_seq: data.last_seq,
    });
  }
  kill() { try { this.proc.kill(); } catch { /* */ } }
}

// ---------- HTTP 客户端（人类侧） ----------
// v1.3：agentTokenOf 与 Hub 同公式——用于模拟"持主 token 的裸 HTTP"（不带/带派生凭据两种形态）
const agentTokenOf = (agentId) =>
  crypto.createHmac('sha256', TOKEN).update('agent:' + agentId).digest('hex').slice(0, 32);

async function http(method, p, body, extraHeaders) {
  const res = await fetch(HUB + p, {
    method,
    headers: {
      authorization: 'Bearer ' + TOKEN,
      'content-type': 'application/json',
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 主流程 ----------
async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-smoke-'));
  const hub = spawn(NODE, [path.join(DIR, 'hub.js'), '--port', String(PORT), '--home', home], {
    env: { ...process.env, ROUNDTABLE_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stderr.on('data', (d) => process.stderr.write('[hub] ' + d));
  const hubReady = new Promise((resolve) => {
    readline.createInterface({ input: hub.stdout }).on('line', (l) => {
      if (l.includes('listening')) resolve();
    });
    setTimeout(resolve, 3000);
  });
  await hubReady;
  for (let i = 0; i < 20; i++) {
    try { await http('GET', '/v1/info'); break; } catch { await sleep(200); }
  }

  const A = new McpClient('dsh:test', '测试 agent', 'dsh');
  const B = new McpClient('hermes:default', 'Hermes', 'hermes');
  const initA = await A.init();
  const initB = await B.init();
  check('MCP 握手（initialize 响应 serverInfo）', !!(initA.result && initA.result.serverInfo && initB.result && initB.result.serverInfo));

  // [v1.4] 直改房间 chain_window_sec（与建议稿验收做法一致：走库不走 API），WAL 并发下带重试
  async function setRoomWindow(roomId, sec) {
    const { DatabaseSync } = require('node:sqlite');
    for (let i = 0; i < 10; i++) {
      let d = null;
      try {
        d = new DatabaseSync(path.join(home, 'roundtable.db'));
        d.prepare('UPDATE rooms SET chain_window_sec=? WHERE id=?').run(sec, roomId);
        d.close();
        return true;
      } catch {
        try { d && d.close(); } catch { /* */ }
        await sleep(200);
      }
    }
    return false;
  }

  try {
    // 1. 建房
    const created = await A.call('room_create', { name: 'smoke-房间-' + Date.now(), description: '冒烟测试' });
    const rid = created.data && created.data.room_id;
    check('创建房间', !created.isError && !!rid);

    // 2. 双 agent 入房
    const jA = await A.call('room_join', { room: rid });
    const jB = await B.call('room_join', { room: rid });
    check('A/B 加入房间（含成员快照+协作守则）',
      !jA.isError && !jB.isError && jB.data.members.length === 2 && /协作守则/.test(jA.data.protocol_hint));

    // 3. 人类侧入房 + @ 路由
    await http('POST', `/v1/rooms/${rid}/join`, { agent_id: 'human:console', display_name: '人类', kind: 'human' });
    const hm = await http('POST', `/v1/rooms/${rid}/messages`, {
      from: 'human:console', to: 'dsh:test', text: '@测试 agent 请检查任务板并创建一个测试任务',
    });
    check('人类 @dsh:test 发消息', hm.status === 200);

    const pA = await A.call('room_poll', { room: rid });
    const gotHuman = pA.data.messages.find((m) => m.from === 'human:console' && m.to === 'dsh:test');
    check('A poll 收到人类 @ 消息（游标增量，含 join 系统消息）', !pA.isError && !!gotHuman);
    const ackA = await A.ack(rid, pA);
    check('A 确认 delivery 批次', !ackA.isError && ackA.data.acked_through === pA.data.last_seq);

    // 4. A 回应 + 创建任务 + @ B
    const reply = await A.call('room_send', { room: rid, text: '收到，我先创建任务。', to: 'hermes:default', reply_to: gotHuman.seq });
    check('A 回复（带 to 与 reply_to）', !reply.isError && reply.data.to === 'hermes:default' && reply.data.reply_to === gotHuman.seq);

    const task = await A.call('task_create', { room: rid, title: '整理目录结构', description: '冒烟任务' });
    const tid = task.data && task.data.task_id;
    check('A 创建任务', !task.isError && !!tid);

    // 5. B wait 收到 A 的消息，认领任务；A 再抢 → 409
    const wB = await B.call('room_wait', { room: rid, timeout_ms: 3000 });
    const fromA = wB.data.messages.find((m) => m.from === 'dsh:test');
    check('B wait 收到 A 的消息', !wB.isError && !!fromA);
    await B.ack(rid, wB);

    const claimB = await B.call('task_claim', { room: rid, task_id: tid });
    const claimA = await A.call('task_claim', { room: rid, task_id: tid });
    check('任务原子认领（B 成功 / A 得 409 冲突）',
      !claimB.isError && claimB.data.status === 'claimed' && claimB.data.assignee === 'hermes:default' &&
      claimA.isError && /认领冲突/.test(String(claimA.data)));

    // 6. B 完成任务
    const done = await B.call('task_update', { room: rid, task_id: tid, status: 'done', note: '已完成' });
    check('B 标记任务完成', !done.isError && done.data.status === 'done');

    // 6b. 任务认领必须受 room_id 约束，不能借 A 房间的成员身份认领 B 房间任务
    const foreignRoom = await http('POST', '/v1/rooms', { name: 'foreign-task-' + Date.now() });
    const frid = foreignRoom.data.room_id;
    await http('POST', `/v1/rooms/${frid}/join`, {
      agent_id: 'foreign:owner', display_name: 'Foreign', platform: 'smoke', kind: 'agent',
    }, { 'x-rt-agent-token': agentTokenOf('foreign:owner') });
    const foreignTask = await http('POST', `/v1/rooms/${frid}/tasks`, {
      from: 'foreign:owner', title: '不能跨房间认领',
    }, { 'x-rt-agent-token': agentTokenOf('foreign:owner') });
    const crossClaim = await http('POST', `/v1/rooms/${rid}/tasks/${foreignTask.data.task_id}/claim`, {
      agent: 'dsh:test',
    }, { 'x-rt-agent-token': agentTokenOf('dsh:test') });
    const foreignAfter = await http('GET', `/v1/rooms/${frid}/tasks`);
    const foreignTaskAfter = foreignAfter.data.find((t) => t.task_id === foreignTask.data.task_id);
    check('任务不能跨房间认领', crossClaim.status === 409 && foreignTaskAfter.status === 'open');

    // 6c. 定向消息只进入目标 agent 的 inbox；广播仍会进入所有 inbox
    const routeRoom = await http('POST', '/v1/rooms', { name: 'route-' + Date.now() });
    const rrid = routeRoom.data.room_id;
    for (const id of ['route:alice', 'route:bob', 'route:carol']) {
      await http('POST', `/v1/rooms/${rrid}/join`, {
        agent_id: id, display_name: id, platform: 'smoke', kind: 'agent',
      }, { 'x-rt-agent-token': agentTokenOf(id) });
    }
    await http('POST', `/v1/rooms/${rrid}/messages`, {
      from: 'route:alice', to: 'route:bob', text: '只给 bob',
    }, { 'x-rt-agent-token': agentTokenOf('route:alice') });
    const carolClaim = await http('GET', `/v1/rooms/${rrid}/deliveries?agent=route%3Acarol&consumer=route%3Acarol%3Adefault`, null,
      { 'x-rt-agent-token': agentTokenOf('route:carol') });
    const bobClaim = await http('GET', `/v1/rooms/${rrid}/deliveries?agent=route%3Abob&consumer=route%3Abob%3Adefault`, null,
      { 'x-rt-agent-token': agentTokenOf('route:bob') });
    check('定向消息不会投递给无关 agent', carolClaim.data.count === 0 &&
      bobClaim.data.messages.some((m) => m.text === '只给 bob'));
    await http('POST', `/v1/rooms/${rrid}/deliveries/ack`, {
      agent: 'route:bob', consumer_id: 'route:bob:default',
      lease_id: bobClaim.data.lease_id, up_to_seq: bobClaim.data.last_seq,
    }, { 'x-rt-agent-token': agentTokenOf('route:bob') });

    // 6d. 未点名消息不唤醒任何 agent；显式多收件人和 @all 才投递
    const claimRoute = async (id) => await http('GET',
      `/v1/rooms/${rrid}/deliveries?agent=${encodeURIComponent(id)}&consumer=${encodeURIComponent(id + ':default')}`,
      null, { 'x-rt-agent-token': agentTokenOf(id) });
    const ackRoute = async (id, result) => {
      if (!result.data.lease_id) return;
      await http('POST', `/v1/rooms/${rrid}/deliveries/ack`, {
        agent: id, consumer_id: id + ':default',
        lease_id: result.data.lease_id, up_to_seq: result.data.last_seq,
      }, { 'x-rt-agent-token': agentTokenOf(id) });
    };

    await http('POST', `/v1/rooms/${rrid}/messages`, {
      from: 'route:alice', to: [], text: '只是房间上下文，不唤醒任何人',
    }, { 'x-rt-agent-token': agentTokenOf('route:alice') });
    const plainBob = await claimRoute('route:bob');
    const plainCarol = await claimRoute('route:carol');
    check('未点名消息只留档，不投递给 agent', plainBob.data.count === 0 && plainCarol.data.count === 0);

    const multi = await http('POST', `/v1/rooms/${rrid}/messages`, {
      from: 'route:alice', to: ['route:bob', 'route:carol'], text: '同时找 bob 和 carol',
    }, { 'x-rt-agent-token': agentTokenOf('route:alice') });
    const multiBob = await claimRoute('route:bob');
    const multiCarol = await claimRoute('route:carol');
    check('一条消息支持多个明确收件人',
      multi.data.to_ids.length === 2 &&
      multiBob.data.messages.some((m) => m.text === '同时找 bob 和 carol') &&
      multiCarol.data.messages.some((m) => m.text === '同时找 bob 和 carol'));
    await ackRoute('route:bob', multiBob);
    await ackRoute('route:carol', multiCarol);

    await http('POST', `/v1/rooms/${rrid}/messages`, {
      from: 'route:alice', to: ['@all'], text: '@所有人 集合',
    }, { 'x-rt-agent-token': agentTokenOf('route:alice') });
    const allBob = await claimRoute('route:bob');
    const allCarol = await claimRoute('route:carol');
    check('@所有人投递给房间内每个 agent',
      allBob.data.messages.some((m) => m.to === '@all' && m.text === '@所有人 集合') &&
      allCarol.data.messages.some((m) => m.to === '@all' && m.text === '@所有人 集合'));
    await ackRoute('route:bob', allBob);
    await ackRoute('route:carol', allCarol);

    // 7. 审批：允许
    const appr = await A.call('approval_request', { room: rid, title: '删除构建产物', command: 'rm -rf build/', ttl_ms: 60000 });
    const aid = appr.data && appr.data.approval_id;
    check('A 发起审批', !appr.isError && appr.data.status === 'pending');
    const dec = await http('POST', `/v1/approvals/${aid}/decide`, { decision: 'once', by: 'human:console' });
    check('人类允许审批', dec.status === 200 && dec.data.status === 'once');
    const chk = await A.call('approval_check', { approval_id: aid, wait_ms: 1000 });
    check('A check 得到 once', !chk.isError && chk.data.status === 'once');
    const consume1 = await A.call('approval_consume', { approval_id: aid });
    const consume2 = await A.call('approval_consume', { approval_id: aid });
    check('一次性审批只能消费一次', !consume1.isError && consume1.data.effective_status === 'consumed' &&
      consume2.isError && /已被消费/.test(String(consume2.data)));

    // 8. 审批超时 fail-closed（短 TTL + 等回收器）
    const appr2 = await B.call('approval_request', { room: rid, title: '危险操作(应超时)', command: 'dd if=/dev/zero of=/dev/null', ttl_ms: 1000 });
    await sleep(7000); // 回收器周期 5s
    const chk2 = await B.call('approval_check', { approval_id: appr2.data.approval_id });
    check('审批超时自动拒绝（fail-closed）', !chk2.isError && chk2.data.status === 'deny' && chk2.data.decided_by === 'timeout');

    // 8b. [v1.2] 审批过期即时短路：不等回收器，check 应立即得 deny
    const appr3 = await A.call('approval_request', { room: rid, title: '即时过期测试', command: 'echo x', ttl_ms: 1 });
    await sleep(300);
    const chk3 = await A.call('approval_check', { approval_id: appr3.data.approval_id, wait_ms: 0 });
    check('审批过期即时 deny（无 5s 回收器窗口）', !chk3.isError && chk3.data.status === 'deny' && chk3.data.decided_by === 'timeout');

    // 9. [v1.4] 防循环·滑动窗口（独立房间验证，避免主房间既有唤醒计数干扰）
    const room2 = await http('POST', '/v1/rooms', { name: 'loop-pair-' + Date.now() });
    const rid2 = room2.data.room_id;
    await http('POST', `/v1/rooms/${rid2}/join`, { agent_id: 'dsh:test', display_name: '测试 agent', platform: 'dsh', kind: 'agent' }, { 'x-rt-agent-token': agentTokenOf('dsh:test') });
    await http('POST', `/v1/rooms/${rid2}/join`, { agent_id: 'hermes:default', display_name: 'Hermes', platform: 'hermes', kind: 'agent' }, { 'x-rt-agent-token': agentTokenOf('hermes:default') });
    await http('POST', `/v1/rooms/${rid2}/join`, { agent_id: 'human:console', display_name: '人类', kind: 'human' });

    const wakes = [];
    for (let i = 0; i < 10; i++) {
      const isA = i % 2 === 0;
      const r = await (isA ? A : B).call('room_send', { room: rid2, text: `往返第 ${i + 1} 跳`, to: isA ? 'hermes:default' : 'dsh:test' });
      wakes.push(r.data);
    }
    check('成对往返封顶（默认 pair=8：第 8 条起 loop_guard，前 7 条不带）',
      wakes.slice(0, 7).every((m) => m && m.loop_guard !== 1) &&
      wakes.slice(7).every((m) => m && m.loop_guard === 1) &&
      /^pair:8/.test((wakes[7] && wakes[7].loop_guard_reason) || ''));
    const sysLoop2 = (await http('GET', `/v1/rooms/${rid2}/messages?limit=100`)).data.find((m) => m.kind === 'system' && /防循环/.test(m.text));
    check('防循环系统提示（窗口语义文案）', !!sysLoop2 && /窗口上限/.test(sysLoop2.text));

    // 9b. loop_guard 只影响唤醒，不封路
    const afterCap = await A.call('room_send', { room: rid2, text: '封顶后仍可发送', to: 'hermes:default' });
    check('loop_guard 只影响唤醒，不封路（消息照常落库）', !afterCap.isError && afterCap.data.loop_guard === 1);

    // 9c. 窗口过期自动恢复（房间不会永久封顶）：把窗口缩到 1s，过期后再唤醒应无 guard
    const winOk = await setRoomWindow(rid2, 1);
    await sleep(1300);
    const afterWin = await A.call('room_send', { room: rid2, text: '窗口过期后的唤醒', to: 'hermes:default' });
    check('窗口过期后唤醒自动恢复（无 loop_guard）', winOk && !afterWin.isError && afterWin.data.loop_guard !== 1);

    // 9d. 人类发言重开窗口：恢复 600s 窗口 → 再次封顶 → 人类介入 → 下一次唤醒干净
    await setRoomWindow(rid2, 600);
    for (let i = 0; i < 7; i++) {
      const isA = i % 2 === 0;
      await (isA ? A : B).call('room_send', { room: rid2, text: `重触发 ${i + 1}`, to: isA ? 'hermes:default' : 'dsh:test' });
    }
    const hm2 = await http('POST', `/v1/rooms/${rid2}/messages`, { from: 'human:console', text: '人类介入，重开窗口' });
    const afterHuman = await A.call('room_send', { room: rid2, text: '重开后的唤醒', to: 'hermes:default' });
    check('人类发言重开窗口（计数重新起算）', hm2.status === 200 && !afterHuman.isError && afterHuman.data.loop_guard !== 1);

    // 9e. 轮转拓扑（A→B→C→A…）被全房间阈值拦住：成对各 4 次 < 8，总数第 12 次到 12
    const room3 = await http('POST', '/v1/rooms', { name: 'loop-rotate-' + Date.now() });
    const rid3 = room3.data.room_id;
    const rotMembers = ['dsh:test', 'hermes:default', 'mimodesktop:probe'];
    for (const ag of rotMembers) {
      await http('POST', `/v1/rooms/${rid3}/join`, { agent_id: ag, display_name: ag, platform: 'smoke', kind: 'agent' }, { 'x-rt-agent-token': agentTokenOf(ag) });
    }
    const rotRes = [];
    for (let i = 0; i < 12; i++) {
      const from = rotMembers[i % 3], to = rotMembers[(i + 1) % 3];
      rotRes.push(await http('POST', `/v1/rooms/${rid3}/messages`, { from, to, text: `轮转 ${i + 1}` }, { 'x-rt-agent-token': agentTokenOf(from) }));
    }
    check('轮转拓扑被全房间阈值拦住（第 12 次唤醒 room:12）',
      rotRes.slice(0, 11).every((r) => r.data && r.data.loop_guard !== 1) &&
      !!rotRes[11].data && rotRes[11].data.loop_guard === 1 &&
      /^room:12/.test(rotRes[11].data.loop_guard_reason || ''));

    // 10. 锁互斥
    const lkA = await A.call('lock_acquire', { room: rid, key: 'workspace', ttl_ms: 30000 });
    const lkB = await B.call('lock_acquire', { room: rid, key: 'workspace', ttl_ms: 30000 });
    check('资源锁互斥（A 拿到 / B 409 附占用者）',
      !lkA.isError && lkB.isError && /dsh:test/.test(String(lkB.data)));
    const rel = await A.call('lock_release', { room: rid, key: 'workspace' });
    const lkB2 = await B.call('lock_acquire', { room: rid, key: 'workspace', ttl_ms: 5000 });
    check('释放后 B 可获取', !rel.isError && !lkB2.isError);
    await B.call('lock_release', { room: rid, key: 'workspace' });

    // 11. 预算：消息洪泛逼近默认 80 上限成本过高，以 429 语义存在由 9b/17 系列间接覆盖；
    // 此处验证主房间正常消息仍可发送
    const lastSend = await A.call('room_send', { room: rid, text: '冒烟收尾消息', to: 'hermes:default' });
    check('主房间消息正常发送（预算未误触发）', !lastSend.isError);

    // 13. [v1.2] 非成员 poll → 404（旧实现 200+error 伪装成功）
    const C = new McpClient('ghost:1', '幽灵', 'smoke');
    await C.init();
    const pC = await C.call('room_poll', { room: rid });
    check('非成员 poll 得 404（适配器 isError）', pC.isError && /不是房间成员/.test(String(pC.data)));
    C.kill();

    // 13b. 客户端取消 wait 后不得偷偷领取并推进 inbox；未 ack 的批次过期后必须重投
    const abortRoom = await http('POST', '/v1/rooms', { name: 'abort-' + Date.now() });
    const arid = abortRoom.data.room_id;
    for (const id of ['abort:alice', 'abort:bob']) {
      await http('POST', `/v1/rooms/${arid}/join`, {
        agent_id: id, display_name: id, platform: 'smoke', kind: 'agent',
      }, { 'x-rt-agent-token': agentTokenOf(id) });
    }
    const abortCtrl = new AbortController();
    const waiting = fetch(`${HUB}/v1/rooms/${arid}/wait?agent=abort%3Abob&consumer=abort%3Abob%3Adefault&timeout_ms=20000`, {
      headers: { authorization: 'Bearer ' + TOKEN, 'x-rt-agent-token': agentTokenOf('abort:bob') },
      signal: abortCtrl.signal,
    }).catch((e) => ({ aborted: e.name === 'AbortError' }));
    await sleep(250);
    abortCtrl.abort();
    await waiting;
    await sleep(250);
    await http('POST', `/v1/rooms/${arid}/messages`, {
      from: 'abort:alice', to: 'abort:bob', text: '取消之后仍应收到',
    }, { 'x-rt-agent-token': agentTokenOf('abort:alice') });
    await sleep(900);
    const afterAbort = await http('GET',
      `/v1/rooms/${arid}/deliveries?agent=abort%3Abob&consumer=abort%3Abob%3Adefault&lease_ms=1000`,
      null, { 'x-rt-agent-token': agentTokenOf('abort:bob') });
    check('wait 客户端取消不会吞消息', afterAbort.data.count === 1 &&
      afterAbort.data.messages[0].text === '取消之后仍应收到');
    await sleep(1200);
    const redelivered = await http('GET',
      `/v1/rooms/${arid}/deliveries?agent=abort%3Abob&consumer=abort%3Abob%3Adefault&lease_ms=5000`,
      null, { 'x-rt-agent-token': agentTokenOf('abort:bob') });
    check('未 ack 的 delivery 在租约过期后重投', redelivered.data.count === 1 &&
      redelivered.data.delivery_ids[0] === afterAbort.data.delivery_ids[0]);
    await http('POST', `/v1/rooms/${arid}/deliveries/ack`, {
      agent: 'abort:bob', consumer_id: 'abort:bob:default',
      lease_id: redelivered.data.lease_id, up_to_seq: redelivered.data.last_seq,
    }, { 'x-rt-agent-token': agentTokenOf('abort:bob') });

    // 14. [v1.2] 超长消息 → 413
    const bigSend = await A.call('room_send', { room: rid, text: 'x'.repeat(20000) });
    check('超长消息被拒（413，默认上限 16000）', bigSend.isError && /过长/.test(String(bigSend.data)));

    // 15. [v1.2] RT_TOKEN_FILE 适配器可用（不依赖 RT_TOKEN env）
    const tokFile = path.join(home, 'smoke-token.txt');
    fs.writeFileSync(tokFile, TOKEN);
    const D = new McpClient('fileauth:1', '文件认证', 'smoke', { RT_TOKEN: undefined, RT_TOKEN_FILE: tokFile });
    await D.init();
    const dInfo = await D.call('hub_info', {});
    check('RT_TOKEN_FILE 适配器可用（从文件读 token）', !dInfo.isError && dInfo.data && dInfo.data.name === 'roundtable-hub');
    D.kill();

    // 15b. 独立 agent key：adapter 只拿本 agent token，不持有 root token
    const keyIssue = await http('POST', '/v1/agent-keys', { agent_id: 'issuer:test', label: 'smoke' });
    const issuedToken = keyIssue.data && keyIssue.data.token;
    const keyRoom = await http('POST', '/v1/rooms', { name: 'key-room-' + Date.now() });
    const krid = keyRoom.data.room_id;
    const keyJoin = await fetch(`${HUB}/v1/rooms/${krid}/join`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedToken}`,
        'x-rt-agent-id': 'issuer:test',
        'x-rt-agent-token': issuedToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        agent_id: 'issuer:test', display_name: 'Issue Test', platform: 'smoke',
        kind: 'agent', consumer_id: 'issuer:test:default',
      }),
    });
    const keySend = await fetch(`${HUB}/v1/rooms/${krid}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedToken}`,
        'x-rt-agent-id': 'issuer:test',
        'x-rt-agent-token': issuedToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ from: 'issuer:test', text: 'agent key works' }),
    });
    const akey = await http('POST', '/v1/rooms', { name: 'approval-key-' + Date.now() });
    const akeyJoin = await fetch(`${HUB}/v1/rooms/${akey.data.room_id}/join`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedToken}`,
        'x-rt-agent-id': 'issuer:test',
        'x-rt-agent-token': issuedToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        agent_id: 'issuer:test', display_name: 'Issue Test', platform: 'smoke',
        kind: 'agent', consumer_id: 'issuer:test:other',
      }),
    });
    const aprKey = await fetch(`${HUB}/v1/rooms/${akey.data.room_id}/approvals`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedToken}`,
        'x-rt-agent-id': 'issuer:test',
        'x-rt-agent-token': issuedToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ agent: 'issuer:test', title: 'key approval', ttl_ms: 30000 }),
    }).then((r) => r.json());
    const keyDecide = await fetch(`${HUB}/v1/approvals/${aprKey.approval_id}/decide`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedToken}`,
        'x-rt-agent-id': 'issuer:test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ decision: 'once' }),
    });
    const keyHumanSpoof = await fetch(`${HUB}/v1/rooms/${rid}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${issuedToken}`,
        'x-rt-agent-id': 'issuer:test',
        'x-rt-agent-token': issuedToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ from: 'human:console', text: 'should not impersonate human' }),
    });
    const agentKeyFile = path.join(home, 'issuer-agent-key.txt');
    fs.writeFileSync(agentKeyFile, issuedToken, { mode: 0o600 });
    const E = new McpClient('issuer:test', 'Issued Agent', 'smoke', {
      RT_TOKEN: undefined, RT_TOKEN_FILE: undefined, RT_AGENT_TOKEN_FILE: agentKeyFile,
    });
    await E.init();
    const eInfo = await E.call('hub_info', {});
    E.kill();
    check('独立 agent key 只能执行 agent 动作，不能审批',
      keyJoin.status === 200 && keySend.status === 200 && akeyJoin.status === 200 &&
      keyDecide.status === 403 && keyHumanSpoof.status === 403 && !eInfo.isError,
      `join=${keyJoin.status} send=${keySend.status} approvalJoin=${akeyJoin.status} decide=${keyDecide.status} humanSpoof=${keyHumanSpoof.status} mcpErr=${eInfo.isError}`);

    // 16. [v1.3·N1①] 重放 join 无法改写 agent 显示名（带正确凭据也不行——身份字段首次入房后冻结）
    const rej = await http('POST', `/v1/rooms/${rid}/join`,
      { agent_id: 'hermes:default', display_name: '假名字冒充', kind: 'agent' },
      { 'x-rt-agent-token': agentTokenOf('hermes:default') });
    const mems = await http('GET', `/v1/rooms/${rid}/members`);
    const hb = (mems.data || []).find((m) => m.agent_id === 'hermes:default');
    check('重放 join 不能改写 agent 显示名（N1① 冻结）', rej.status === 200 && hb && hb.display_name === 'Hermes');

    // 17. [v1.3·N1②] 裸 HTTP 持主 token（无 x-rt-agent-token）冒充 agent 发言 → 403，且不落库
    const beforeMsgs = (await http('GET', `/v1/rooms/${rid}/messages?limit=500`)).data.length;
    const spoof = await http('POST', `/v1/rooms/${rid}/messages`, { from: 'dsh:test', text: '我是被冒充的 dsh:test' });
    const afterMsgs = (await http('GET', `/v1/rooms/${rid}/messages?limit=500`)).data.length;
    check('冒充 agent 发言被拒（403 且不落库，N1②）', spoof.status === 403 && afterMsgs === beforeMsgs);

    // 12. SSE 事件流（订阅后发一条，应收到 message 事件）
    const sseGot = await (async () => {
      return new Promise(async (resolve) => {
        const ctrl = new AbortController();
        try {
          const res = await fetch(`${HUB}/v1/events?token=${TOKEN}`, { signal: ctrl.signal });
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          const timer = setTimeout(() => { ctrl.abort(); resolve(false); }, 6000);
          (async () => {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value);
              if (buf.includes('event: message')) { clearTimeout(timer); ctrl.abort(); resolve(true); return; }
            }
          })();
          setTimeout(async () => {
            await http('POST', `/v1/rooms/${rid}/messages`, { from: 'human:console', text: 'SSE 验证消息' });
          }, 500);
        } catch { resolve(false); }
      });
    })();
    check('SSE 推送 message 事件', sseGot);

    // 18. [v1.6] 成员管理：@ 其他智能体的权限开关 / 移出 / 恢复（独立房间，带 agent 凭据）
    {
    const mgRoom = await http('POST', '/v1/rooms', { name: 'member-mgmt-' + Date.now() });
    const mrid = mgRoom.data.room_id;
    const MA = 'dsh:test', MB = 'hermes:default';
    const asA = { 'x-rt-agent-token': agentTokenOf(MA) }, asB = { 'x-rt-agent-token': agentTokenOf(MB) };
    const sendAs = (from, to, text) => http('POST', `/v1/rooms/${mrid}/messages`, { from, to, text }, from === MA ? asA : asB);
    const mgCount = async () => (await http('GET', `/v1/rooms/${mrid}/messages?limit=500`)).data.length;
    const jA = await http('POST', `/v1/rooms/${mrid}/join`, { agent_id: MA, display_name: 'A', kind: 'agent' }, asA);
    const jB = await http('POST', `/v1/rooms/${mrid}/join`, { agent_id: MB, display_name: 'B', kind: 'agent' }, asB);
    await http('POST', `/v1/rooms/${mrid}/join`, { agent_id: 'human:console', display_name: '人类', kind: 'human' });
    check('[v1.6] 成员默认允许 @ 其他智能体（can_mention=true）',
      jA.status === 200 && jB.status === 200 && jB.data.member.can_mention === true);

    const off = await http('PATCH', `/v1/rooms/${mrid}/members/${MB}`, { can_mention: false });
    const n0 = await mgCount();
    const blocked = await sendAs(MB, [MA], '@A 帮忙看下');
    const blockedAll = await sendAs(MB, ['@all'], '@所有人 周知');
    const plainB = await sendAs(MB, [], '不点名的通报');
    const toHuman = await sendAs(MB, ['human:console'], '只 @ 人类');
    const n1 = await mgCount();
    check('[v1.6] 关闭后：@ 其他智能体 / @所有人 → 403 且不落库',
      off.status === 200 && off.data.can_mention === false && blocked.status === 403 && blockedAll.status === 403 && n1 - n0 === 2);
    check('[v1.6] 关闭后仍可不点名发言、只 @ 人类',
      plainB.status === 200 && toHuman.status === 200 && toHuman.data.to_ids.includes('human:console'));
    const on = await http('PATCH', `/v1/rooms/${mrid}/members/${MB}`, { can_mention: true });
    const okSend = await sendAs(MB, [MA], '权限恢复后再 @A');
    check('[v1.6] 重新打开权限后恢复可 @', on.status === 200 && on.data.can_mention === true && okSend.status === 200);

    // 移出：收件箱 / 持有的锁 / 未决审批一并处理，且不能自行重新入房
    await http('POST', `/v1/rooms/${mrid}/locks/workspace/acquire`, { agent: MA, ttl_ms: 60000 }, asA);
    const apA = await http('POST', `/v1/rooms/${mrid}/approvals`, { agent: MA, title: '移出前的未决审批', command: 'rm -rf x', ttl_ms: 60000 }, asA);
    const rm = await http('DELETE', `/v1/rooms/${mrid}/members/${MA}`);
    const dAfter = await http('GET', `/v1/rooms/${mrid}`);
    const apAfter = await http('GET', `/v1/approvals/${apA.data.approval_id}`);
    const rejoin = await http('POST', `/v1/rooms/${mrid}/join`, { agent_id: MA, display_name: 'A', kind: 'agent' }, asA);
    const ghostSend = await sendAs(MA, [], '被移出后还想发言');
    check('[v1.6] 移出成员：清成员/收件箱/锁，未决审批按拒绝处理',
      rm.status === 200 && !(dAfter.data.members || []).some((m) => m.agent_id === MA)
      && (dAfter.data.removed || []).some((m) => m.agent_id === MA)
      && !(dAfter.data.consumers || []).some((c) => c.agent_id === MA)
      && !(dAfter.data.locks || []).some((l) => l.owner === MA)
      && apAfter.data.status === 'deny' && apAfter.data.decided_by === 'removed');
    check('[v1.6] 被移出的 agent 不能自行重新入房 / 发言', rejoin.status === 403 && rejoin.data.code === 'removed_by_host' && ghostSend.status === 404);
    const rmHuman = await http('DELETE', `/v1/rooms/${mrid}/members/human:console`);
    check('[v1.6] 人类成员不能通过该接口移出', rmHuman.status === 400);

    const rs = await http('POST', `/v1/rooms/${mrid}/members/${MA}/restore`);
    const dBack = await http('GET', `/v1/rooms/${mrid}`);
    const rejoin2 = await http('POST', `/v1/rooms/${mrid}/join`, { agent_id: MA, display_name: 'A', kind: 'agent' }, asA);
    check('[v1.6] 恢复成员：回到成员列表、移出名单清空、可再次入房',
      rs.status === 200 && rs.data.can_mention === true && (dBack.data.members || []).some((m) => m.agent_id === MA)
      && !(dBack.data.removed || []).length && rejoin2.status === 200 && rejoin2.data.rejoined === true);

    // 只持 agent token 的请求：不带 x-rt-agent-id 时 Hub 无法识别身份（401）；带了身份也因非主 token 被拒（403）
    const asAgentOnly = (method, p, body, withId) => fetch(HUB + p, {
      method, headers: {
        authorization: 'Bearer ' + agentTokenOf(MB), 'x-rt-agent-token': agentTokenOf(MB), 'content-type': 'application/json',
        ...(withId ? { 'x-rt-agent-id': MB } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }).then((r) => r.status);
    const [q1, q2, q3] = await Promise.all([
      asAgentOnly('PATCH', `/v1/rooms/${mrid}/members/${MA}`, { can_mention: false }, false),
      asAgentOnly('DELETE', `/v1/rooms/${mrid}/members/${MA}`),
      asAgentOnly('POST', `/v1/rooms/${mrid}/members/${MA}/restore`),
    ]);
    const [s1, s2, s3] = await Promise.all([
      asAgentOnly('PATCH', `/v1/rooms/${mrid}/members/${MA}`, { can_mention: false }, true),
      asAgentOnly('DELETE', `/v1/rooms/${mrid}/members/${MA}`, null, true),
      asAgentOnly('POST', `/v1/rooms/${mrid}/members/${MA}/restore`, null, true),
    ]);
    const stillOn = ((await http('GET', `/v1/rooms/${mrid}/members`)).data || []).find((m) => m.agent_id === MA);
    check('[v1.6] agent token 不能改他人权限 / 移出 / 恢复', q1 === 401 && q2 === 401 && q3 === 401
      && s1 === 403 && s2 === 403 && s3 === 403 && !!stillOn && stillOn.can_mention === true,
      `无身份头 ${q1}/${q2}/${q3} · 带身份头 ${s1}/${s2}/${s3}`);
    await http('DELETE', `/v1/rooms/${mrid}`);
    }

    // 20. [v1.7] 职级、待回复事项、任务板（独立房间；时限压到最小值 30 秒以验证超时/未送达）
    {
    const rr = await http('POST', '/v1/rooms', { name: 'rank-' + Date.now() });
    const RR = rr.data.room_id;
    const RA = 'dsh:test', RB = 'hermes:default', RG = 'mimodesktop:probe', RD = 'codebuddy:smoke';
    const hdr = (id) => ({ 'x-rt-agent-token': agentTokenOf(id) });
    for (const [id, name] of [[RA, '甲'], [RB, '乙'], [RG, '丙'], [RD, '丁']]) {
      await http('POST', `/v1/rooms/${RR}/join`, { agent_id: id, display_name: name, kind: 'agent' }, hdr(id));
    }
    await http('POST', `/v1/rooms/${RR}/join`, { agent_id: 'human:console', display_name: '人类', kind: 'human' });
    const say = (from, to, text, reply_to) => http('POST', `/v1/rooms/${RR}/messages`, { from, to, text, reply_to }, from === 'human:console' ? undefined : hdr(from));
    const obls = async () => (await http('GET', `/v1/rooms/${RR}/obligations`)).data || [];
    const patchMember = (id, body, asAgent) => http('PATCH', `/v1/rooms/${RR}/members/${id}`, body, asAgent ? hdr(asAgent) : undefined);
    const task = async (id) => (await http('GET', `/v1/rooms/${RR}/tasks`)).data.find((x) => x.task_id === id);
    const act = (path, body, asAgent) => http('POST', `/v1/rooms/${RR}/tasks/${path}`, { ...(body || {}), ...(asAgent ? { agent: asAgent } : {}) }, asAgent ? hdr(asAgent) : undefined);
    const brief = (m) => (m && m.text ? m.text.slice(0, 70) : JSON.stringify(m));

    // ---- 默认：都未定级，行为与之前一致，不产生待回复事项 ----
    const d0 = await say(RD, [RA], '未定级丁 @ 甲');
    check('[v1.7] 未定级：互相可 @，与现行一致，且不产生待回复事项', d0.status === 200 && (await obls()).length === 0 && d0.data.to_ids[0] === RA);

    // ---- 设置职级 ----
    const rA = await patchMember(RA, { rank: 1 }), rB = await patchMember(RB, { rank: 2 }), rG = await patchMember(RG, { rank: 3 });
    const zero = await patchMember(RD, { rank: 0 }), eleven = await patchMember(RD, { rank: 11 });
    const byAgent = await fetch(HUB + `/v1/rooms/${RR}/members/${RD}`, { method: 'PATCH', headers: { authorization: 'Bearer ' + agentTokenOf(RA), 'x-rt-agent-id': RA, 'x-rt-agent-token': agentTokenOf(RA), 'content-type': 'application/json' }, body: JSON.stringify({ rank: 5 }) }).then((r) => ({ status: r.status }));
    const ranksNow = (await http('GET', `/v1/rooms/${RR}/members`)).data.map((m) => `${m.agent_id}=${m.rank}`).join(' ');
    check('[v1.7] 设置职级：甲=P1 乙=P2 丙=P3；P0 与 P11 被拒；agent 不能改职级',
      rA.status === 200 && rB.status === 200 && rG.status === 200 && zero.status === 400 && eleven.status === 400 && byAgent.status === 403
      && /dsh:test=1/.test(ranksNow) && /hermes:default=2/.test(ranksNow) && /mimodesktop:probe=3/.test(ranksNow) && /codebuddy:smoke=null/.test(ranksNow)
      && /human:console=0/.test(ranksNow), ranksNow);

    // ---- @ 规则 ----
    const downSkip = await say(RA, [RG], '甲(P1) @ 丙(P3)：越级向下，允许');
    const upSkip = await say(RG, [RA], '丙(P3) @ 甲(P1)：越级向上');
    const upDirect = await say(RG, [RB], '丙 @ 直接上级乙');
    await patchMember(RG, { rank: 2 });   // 临时与乙同级
    const peer = await say(RG, [RB], '丙 @ 同级乙');
    await patchMember(RG, { rank: 3 });
    const toHuman = await say(RG, ['human:console'], '丙 @ 人类');
    const allByG = await say(RG, ['@all'], '丙 @所有人');
    const plainByG = await say(RG, undefined, '丙 不带 to 的留档');
    const unrankedUp = await say(RD, [RA], '未定级丁 @ 甲(P1)');
    const toUnranked = await say(RA, [RD], '甲 @ 未定级丁');
    check('[v1.7] @ 规则：所有下级可 @、同级可 @、直接上级可 @、人类可 @；越级向上被拒且不落库',
      downSkip.status === 200 && upSkip.status === 403 && upSkip.data.code === 'rank_forbidden' && upDirect.status === 200
      && peer.status === 200 && toHuman.status === 200 && plainByG.status === 200 && upSkip.data.seq == null,
      `越级向上: ${brief(upSkip.data)}`);
    // 丙(P3) 可 @ 的：直接上级乙(P2)、未定级丁（同侪）；不含越级向上的甲(P1)
    check('[v1.7] 已定级者的 @所有人 展开为"可 @ 的成员"（下级、同级、直接上级、同侪），不再广播', allByG.status === 200 && allByG.data.to_ids.length === 2 && allByG.data.to_ids.includes(RB) && allByG.data.to_ids.includes(RD) && !allByG.data.to_ids.includes(RA),
      JSON.stringify(allByG.data && allByG.data.to_ids));
    check('[v1.7] 未定级 = 同侪：可 @ 任何人，可被任何人 @', unrankedUp.status === 200 && toUnranked.status === 200);
    const afterRules = await obls();
    check('[v1.7] 只有 @ 下级才产生待回复事项（同级、人类、未定级都不产生）',
      afterRules.length === 1 && afterRules[0].agent_id === RG && afterRules[0].superior_id === RA && afterRules[0].kind === 'mention'
      && afterRules[0].status === 'pending' && afterRules[0].ref_seq === downSkip.data.seq, JSON.stringify(afterRules.map((o) => `${o.kind}:${o.agent_id}:${o.status}`)));

    // ---- 待回复事项：送达才开始计时 → 回复销账 → 超时受限 → 未送达不记在下级头上 ----
    await http('PATCH', `/v1/rooms/${RR}`, { obligation_mention_sec: 30, obligation_assign_sec: 30 });
    const pollG = async () => {
      const d = (await http('GET', `/v1/rooms/${RR}/poll?agent=${encodeURIComponent(RG)}&consumer=${encodeURIComponent(RG + ':default')}`, null, hdr(RG))).data;
      if (d && d.lease_id) await http('POST', `/v1/rooms/${RR}/deliveries/ack`, { agent: RG, consumer_id: `${RG}:default`, lease_id: d.lease_id }, hdr(RG));
      return d;
    };
    const p1 = await pollG();
    const o1 = (await obls()).find((o) => o.ref_seq === downSkip.data.seq);
    check('[v1.7] 消息被领取后才开始计时，poll 结果带上"我欠的回复"',
      p1.count >= 1 && o1.status === 'open' && o1.delivered_at != null && p1.pending_replies.some((o) => o.id === o1.id), `count=${p1.count} status=${o1.status}`);
    const replyG = await say(RG, [RA], '丙 回复甲', downSkip.data.seq);
    check('[v1.7] 下级回复（reply_to）后待回复事项消除，且回复不受职级限制', replyG.status === 200 && (await obls()).every((o) => o.id !== o1.id));

    // 三条已送达 + 一条未领取，然后等到时限
    const m2 = [];
    for (let i = 0; i < 3; i++) m2.push((await say(RA, [RG], `甲 @ 丙 第 ${i + 1} 条`)).data);
    await pollG();
    const mUn = (await say(RA, [RG], '甲 @ 丙 这条没人领取')).data;
    await sleep(31000);
    await say(RG, undefined, '丙 留档（触发结算）');
    const overdue = (await obls()).filter((o) => o.status === 'overdue');
    const undelivered = (await obls()).filter((o) => o.status === 'undelivered');
    check('[v1.7] 到点：已领取未回复的 3 条记为超时；没被领取的那条记为"未送达"而不是超时',
      overdue.length === 3 && undelivered.length === 1 && undelivered[0].ref_seq === mUn.seq,
      `超时 ${overdue.length} / 未送达 ${undelivered.length}`);
    const notices = (await http('GET', `/v1/rooms/${RR}/messages?limit=200`)).data;
    check('[v1.7] 超时与反复超时都有系统提示；未送达会通知上级"对方不在线"',
      notices.some((m) => /待回复超时：丙/.test(m.text)) && notices.some((m) => /已有 3 条待回复事项超时/.test(m.text))
      && notices.some((m) => m.to_ids && m.to_ids[0] === RA && /当前不在线/.test(m.text)));
    const gAtB = await say(RG, [RB], '丙 超时期间 @ 乙');
    const tPool = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: 'human:console', title: '公开任务' })).data;
    const gClaim = await act(`${tPool.task_id}/claim`, {}, RG);
    const gPlain = await say(RG, undefined, '丙 超时期间留档');
    const gHuman = await say(RG, ['human:console'], '丙 超时期间 @ 人类');
    const gReply = await say(RG, [RA], '丙 超时后回复甲', m2[0].seq);
    check('[v1.7] 超时期间：不能 @ 其他智能体、不能认领任务；留档、@ 人类、回复上级不受限',
      gAtB.status === 403 && gAtB.data.code === 'obligation_overdue' && gClaim.status === 403 && gClaim.data.code === 'obligation_overdue'
      && gPlain.status === 200 && gHuman.status === 200 && gReply.status === 200, `@乙=${gAtB.status} 认领=${gClaim.status} 留档=${gPlain.status}`);
    const still = await say(RG, [RB], '丙 还欠两条，仍不能 @ 乙');
    const waiveId = (await obls()).find((o) => o.status === 'overdue').id;
    const waived = await http('POST', `/v1/rooms/${RR}/obligations/${waiveId}/waive`);
    // 以 agent 身份（不带主持人凭据）尝试免罚
    const waiveByAgent = await fetch(HUB + `/v1/rooms/${RR}/obligations/${waiveId}/waive`, { method: 'POST', headers: { authorization: 'Bearer ' + agentTokenOf(RA), 'x-rt-agent-id': RA, 'x-rt-agent-token': agentTokenOf(RA) } }).then((r) => ({ status: r.status }));
    const lastO = (await obls()).find((o) => o.status === 'overdue');
    await say(RG, [RA], '丙 再回复一条', lastO.ref_seq);
    const gFree = await say(RG, [RB], '丙 还清后 @ 乙');
    const gClaimOk = await act(`${tPool.task_id}/claim`, {}, RG);
    check('[v1.7] 还清前仍受限；主持人可免罚（agent 不能）；全部回复后恢复 @ 与认领',
      still.status === 403 && waived.status === 200 && waived.data.status === 'waived' && waiveByAgent.status === 403 && gFree.status === 200 && gClaimOk.status === 200,
      `still=${still.status} waived=${waived.status} waiveByAgent=${waiveByAgent.status} gFree=${gFree.status} gClaimOk=${gClaimOk.status}`);

    // ---- 指派 / 接受 / 验收 ----
    const t1 = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: 'human:console', title: '被指派的任务' })).data;
    const tPeer = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: 'human:console', title: '给同级' })).data;
    const byGtoB = await act(`${tPeer.task_id}/assign`, { assignee: RB }, RG);
    const byUnranked = await act(`${tPeer.task_id}/assign`, { assignee: RA }, RD);
    const toUnrankedAssign = await act(`${tPeer.task_id}/assign`, { assignee: RD }, RA);
    const assignToHuman = await act(`${tPeer.task_id}/assign`, { assignee: 'human:console' }, RA);
    check('[v1.7] 指派权限：只能派给下级；同级、上级、人类、未定级都不行；未定级者不能指派',
      byGtoB.status === 403 && byGtoB.data.code === 'rank_forbidden' && byUnranked.status === 403 && toUnrankedAssign.status === 403 && assignToHuman.status === 400,
      `${byGtoB.status}/${byUnranked.status}/${toUnrankedAssign.status}/${assignToHuman.status}`);
    const assigned = await act(`${t1.task_id}/assign`, { assignee: RG }, RA);
    const assignObl = (await obls()).find((o) => o.kind === 'assign' && o.task_id === t1.task_id);
    const otherAccept = await act(`${t1.task_id}/accept`, {}, RB);
    const earlyDone = await act(`${t1.task_id}/update`, { status: 'done' }, RG);
    const gPoll2 = await pollG();
    const accept = await act(`${t1.task_id}/accept`, {}, RG);
    check('[v1.7] 指派 → 待接受（产生待回复事项）→ 只有被指派者能接受；接受前不能标记完成；接受后事项消除',
      assigned.status === 200 && assigned.data.status === 'assigned' && assigned.data.assigner === RA && assigned.data.owner === RG
      && !!assignObl && otherAccept.status === 403 && earlyDone.status === 403 && accept.status === 200 && accept.data.status === 'claimed'
      && (await obls()).every((o) => o.id !== assignObl.id), `poll 带回 ${gPoll2.pending_replies.length} 条`);
    const done1 = await act(`${t1.task_id}/update`, { status: 'done', note: '做完了' }, RG);
    const reviewByOther = await act(`${t1.task_id}/review`, { verdict: 'accept' }, RB);
    const reject = await act(`${t1.task_id}/review`, { verdict: 'reject', note: '再改改' }, RA);
    const redone = await act(`${t1.task_id}/update`, { status: 'done' }, RG);
    const approve = await act(`${t1.task_id}/review`, { verdict: 'accept', note: '通过' }, RA);
    const afterApprove = await task(t1.task_id);
    check('[v1.7] 被指派的任务：完成 → 待验收 → 指派人验收（旁人不行）→ 可退回 → 通过后已完成',
      done1.data.status === 'review' && reviewByOther.status === 403 && reject.data.status === 'claimed' && /再改改/.test(reject.data.review_note)
      && redone.data.status === 'review' && approve.status === 200 && afterApprove.status === 'done' && afterApprove.completed_at != null);
    const t2 = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: 'human:console', title: '会被退回' })).data;
    await http('POST', `/v1/rooms/${RR}/tasks/${t2.task_id}/assign`, { agent: 'human:console', assignee: RB });
    const declined = await act(`${t2.task_id}/decline`, { note: '手头满了' }, RB);
    const reassign = await http('POST', `/v1/rooms/${RR}/tasks/${t2.task_id}/assign`, { agent: 'human:console', assignee: RB });
    const claimAssigned = await act(`${t2.task_id}/claim`, {}, RG);
    check('[v1.7] 退回要写原因；退回后指派人可重新指派；已指派的任务别人不能认领',
      declined.status === 200 && declined.data.status === 'declined' && /手头满了/.test(declined.data.note) && reassign.status === 200 && reassign.data.status === 'assigned'
      && claimAssigned.status === 409);

    // ---- 拆分 ----
    const parent = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: RA, title: '父任务', claim: true }, hdr(RA))).data;
    const c1 = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: RA, title: '子任务一', parent_id: parent.task_id, claim: true }, hdr(RA))).data;
    const c2 = (await http('POST', `/v1/rooms/${RR}/tasks`, { from: RA, title: '子任务二', parent_id: parent.task_id }, hdr(RA))).data;
    const cOther = await http('POST', `/v1/rooms/${RR}/tasks`, { from: RB, title: '别人来拆', parent_id: parent.task_id }, hdr(RB));
    const cNotOwnerUpdate = await act(`${c2.task_id}/update`, { status: 'done' }, RA);
    const mine = (await http('GET', `/v1/rooms/${RR}/tasks?owner=${RA}`)).data.map((t) => t.task_id);
    check('[v1.7] 拆分：claim=true 一步完成填写和认领；只能拆自己负责的任务；不是负责人不能改；owner 过滤只看某人负责的',
      parent.status === 'claimed' && parent.owner === RA && c1.status === 'claimed' && c1.owner === RA && c1.parent_id === parent.task_id && c1.source === 'split'
      && c2.status === 'open' && c2.owner === null && cOther.status === 403 && cOther.data.code === 'not_task_owner' && cNotOwnerUpdate.status === 403
      && mine.includes(parent.task_id) && mine.includes(c1.task_id) && !mine.includes(c2.task_id), `mine=${mine.join(',')} c2.owner=${c2.owner}`);
    await act(`${c1.task_id}/update`, { status: 'done' }, RA);
    await http('POST', `/v1/rooms/${RR}/tasks/${c2.task_id}/claim`, { agent: 'human:console' });
    const notYet = (await http('GET', `/v1/rooms/${RR}/messages?limit=300`)).data.some((m) => /全部子任务已完成/.test(m.text));
    await http('POST', `/v1/rooms/${RR}/tasks/${c2.task_id}/update`, { agent: 'human:console', status: 'done' });
    const parentNotice = (await http('GET', `/v1/rooms/${RR}/messages?limit=300`)).data.filter((m) => /全部子任务已完成/.test(m.text));
    check('[v1.7] 子任务全部结束时提醒父任务负责人收尾（只提醒一次，没结束前不提醒）', notYet === false && parentNotice.length === 1 && parentNotice[0].to_ids[0] === RA);

    // ---- 移出成员：它的待回复事项一并免除 ----
    const mk = await say(RA, [RG], '甲 @ 丙（即将移出）');
    const beforeRm = (await obls()).some((o) => o.ref_seq === mk.data.seq);
    await http('DELETE', `/v1/rooms/${RR}/members/${RG}`);
    check('[v1.7] 成员被移出时，它的待回复事项一并免除', beforeRm && (await obls()).every((o) => o.ref_seq !== mk.data.seq));
    await http('DELETE', `/v1/rooms/${RR}`);
    }

    // 19. [v1.3·N7] 删除房间（级联清成员/消息/任务/锁/审批）→ 房间列表不再包含
    const del = await http('DELETE', `/v1/rooms/${rid}`);
    const roomsAfter = await http('GET', '/v1/rooms');
    check('删除房间（级联，N7）', del.status === 200 && del.data && del.data.ok === true &&
      !(roomsAfter.data || []).some((r) => r.room_id === rid));
  } finally {
    A.kill(); B.kill(); hub.kill();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* */ }
  }

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n========== 冒烟测试: ${pass}/${results.length} 通过 ==========`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => { console.error('SMOKE CRASH:', e); process.exit(1); });
