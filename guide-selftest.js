#!/usr/bin/env node
'use strict';
/*
 * 圆桌 agent 接入自测：照 AGENT-GUIDE.md 的步骤，在一套临时环境里完整走一遍。
 *
 * 覆盖：签发 agent key → stdio 适配器（入房 / 收发 / ack）→ 会话唤醒器 session-wait.js
 *      → 权限与移出 → 错误凭据 → Streamable HTTP 网关（mcp-http.js / start-http.sh）。
 *      同时把各坑点的真实报错原文打印出来，供文档引用。
 *
 * 用法: node guide-selftest.js
 * 不触碰 ~/.roundtable：Hub 用临时数据目录与 18811 端口，网关用 18812 端口，结束后清理。
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');

const NODE = process.execPath;
const DIR = __dirname;
const PORT = 18811;
const GW_PORT = 18812;
const HUB = `http://127.0.0.1:${PORT}`;
const GW = `http://127.0.0.1:${GW_PORT}`;
const TOKEN = 'guide-selftest-root-token';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-guide-'));
fs.writeFileSync(path.join(home, 'token.txt'), TOKEN + '\n', { mode: 0o600 });

const results = [];
const notes = [];
function check(name, ok, extra) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${extra != null ? ' — ' + String(extra).slice(0, 200) : ''}`);
}
const note = (label, text) => notes.push(`${label}: ${String(text).replace(/\s+/g, ' ').slice(0, 260)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const baseEnv = () => {
  const e = { ...process.env, ROUNDTABLE_HOME: home };
  for (const k of ['RT_TOKEN', 'RT_TOKEN_FILE', 'RT_AGENT_TOKEN', 'RT_AGENT_TOKEN_FILE', 'RT_AGENT_ID', 'RT_CONSUMER_ID', 'ROUNDTABLE_TOKEN', 'RT_HUB', 'RT_SESSION_ID', 'RT_DISPLAY_NAME', 'RT_PLATFORM']) delete e[k];
  return e;
};

// ---------- Hub（临时）----------
async function waitHub() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${HUB}/v1/info`, { headers: { authorization: 'Bearer ' + TOKEN } }); if (r.ok) return; } catch { /* 未就绪 */ }
    await sleep(200);
  }
  throw new Error('临时 Hub 未就绪');
}
const root = async (method, p, body) => {
  const r = await fetch(HUB + p, { method, headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => null);
  return { status: r.status, data: d };
};

// ---------- stdio MCP 客户端（与文档里的配置一一对应）----------
function adapter(env) {
  const proc = spawn(NODE, [path.join(DIR, 'mcp-server.js')], { env: { ...baseEnv(), RT_HUB: HUB, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (c) => { stderr += c; });
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.id == null) return;
    const p = pending.get(msg.id); if (!p) return;
    pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg);
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, { resolve, timer: setTimeout(() => { pending.delete(id); resolve({ timeout: true }); }, 20000) });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const r = await request('tools/call', { name, arguments: args || {} });
    if (r.timeout) return { isError: true, text: '(超时)' };
    const text = r.result && r.result.content && r.result.content[0] && r.result.content[0].text;
    let data = null; try { data = JSON.parse(text); } catch { data = null; }
    return { isError: !!(r.result && r.result.isError), text, data };
  };
  return {
    proc, request, tool,
    init: async () => {
      const r = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'guide-selftest', version: '0' } });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return r.result;
    },
    stderr: () => stderr,
    kill: () => { try { proc.kill(); } catch { /* */ } },
  };
}
const errText = (r) => (r.isError ? r.text : '');

async function main() {
  const hub = spawn(NODE, [path.join(DIR, 'hub.js'), '--port', String(PORT), '--home', home, '--host', '127.0.0.1'], { env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const opened = [];
  const spawnWait = (env) => {
    const p = spawn(NODE, [path.join(DIR, 'session-wait.js')], { env: { ...baseEnv(), RT_HUB: HUB, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.state = { out: '', err: '', code: null, at: Date.now() };
    p.stdout.on('data', (c) => { p.state.out += c; });
    p.stderr.on('data', (c) => { p.state.err += c; });
    p.on('exit', (code) => { p.state.code = code; p.state.ms = Date.now() - p.state.at; });
    opened.push(p);
    return p;
  };
  let gw = null;
  try {
    await waitHub();
    const info = (await root('GET', '/v1/info')).data;
    check('临时 Hub 就绪', info.version === '1.8.0', `v${info.version}`);

    // ===== 1. 签发 agent key（文档 §2）=====
    const issue = (agentId) => {
      const r = spawnSync(NODE, [path.join(DIR, 'issue-agent-key.js'), agentId, '--hub', HUB], { env: baseEnv(), encoding: 'utf8' });
      const m = String(r.stdout || '').match(/token_file=(.+)/);
      return { code: r.status, file: m && m[1].trim(), out: String(r.stdout || ''), err: String(r.stderr || '') };
    };
    const kA = issue('guide:alpha'), kB = issue('guide:beta'), kG = issue('guide:gamma'), kD = issue('guide:delta');
    check('issue-agent-key.js 签发并写入 0600 文件', kA.code === 0 && kA.file && fs.existsSync(kA.file)
      && (fs.statSync(kA.file).mode & 0o777) === 0o600 && kA.file.endsWith('/keys/guide_alpha.txt'), kA.file);
    note('签发输出', kA.out);
    const bad = spawnSync(NODE, [path.join(DIR, 'issue-agent-key.js')], { env: baseEnv(), encoding: 'utf8' });
    note('签发缺参数时的提示', String(bad.stderr || '').trim());

    // ===== 2. stdio 适配器：入房 =====
    const A = adapter({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: kA.file, RT_DISPLAY_NAME: 'Alpha', RT_PLATFORM: 'test' });
    opened.push(A);
    const initA = await A.init();
    check('initialize 握手', initA.serverInfo && initA.serverInfo.name === 'roundtable-mcp', `serverInfo v${initA.serverInfo.version}`);
    note('initialize.instructions', initA.instructions);
    const list = await A.request('tools/list');
    check('tools/list 返回 26 个工具', list.result.tools.length === 26, list.result.tools.map((t) => t.name).join(','));
    const hi = await A.tool('hub_info');
    check('hub_info 可用', !hi.isError && hi.data.version === '1.8.0');
    note('适配器 stderr 首行', A.stderr().split('\n')[0]);

    const created = await A.tool('room_create', { name: 'guide-room', description: '接入自测' });
    const rid = created.data && created.data.room_id;
    check('room_create', !created.isError && !!rid, rid);
    const joined = await A.tool('room_join', { room: rid });
    check('room_join 返回 you / consumer_id / your_permissions / 协作守则', !joined.isError && joined.data.you === 'guide:alpha'
      && joined.data.consumer_id === 'guide:alpha:s1' && joined.data.your_permissions.can_mention === true && /协作守则/.test(joined.data.protocol_hint));
    const noRoom = await A.tool('room_join', { room: 'r0000000' });
    note('加入不存在的房间', errText(noRoom));

    const B = adapter({ RT_AGENT_ID: 'guide:beta', RT_CONSUMER_ID: 'guide:beta:s1', RT_AGENT_TOKEN_FILE: kB.file, RT_DISPLAY_NAME: 'Beta', RT_PLATFORM: 'test' });
    opened.push(B);
    await B.init();
    await B.tool('room_join', { room: rid });

    // ===== 3. 收发与 ack（文档 §4）=====
    const s1 = await A.tool('room_send', { room: rid, text: 'Alpha → Beta：请看这条', to: 'guide:beta' });
    check('room_send(to=单个 agent_id) 成功', !s1.isError && s1.data.seq > 0 && s1.data.to_ids[0] === 'guide:beta');
    const poll1 = await B.tool('room_poll', { room: rid });
    check('接收方 room_poll 领到定向消息并拿到 lease_id', !poll1.isError && poll1.data.count === 1 && poll1.data.messages[0].from === 'guide:alpha' && !!poll1.data.lease_id, poll1.data && poll1.data.lease_id);
    note('room_poll 领到消息时的 protocol_hint', poll1.data && poll1.data.protocol_hint);
    const ack1 = await B.tool('room_ack', { room: rid, lease_id: poll1.data.lease_id });
    check('room_ack(lease_id) 确认成功', !ack1.isError && ack1.data.ok === true, ack1.text);
    const ackAgain = await B.tool('room_ack', { room: rid, lease_id: poll1.data.lease_id });
    note('重复 ack 同一个 lease', errText(ackAgain));
    const poll0 = await B.tool('room_poll', { room: rid });
    check('ack 后再 poll 为空', !poll0.isError && poll0.data.count === 0);

    await A.tool('room_send', { room: rid, text: '不带 to 的通报，只留档' });
    await sleep(300);
    const pollPlain = await B.tool('room_poll', { room: rid });
    check('不带 to 的消息不会进入对方 inbox', !pollPlain.isError && pollPlain.data.count === 0);

    await A.tool('room_send', { room: rid, text: '第二条定向', to: 'guide:beta' });
    const poll2 = await B.tool('room_poll', { room: rid });
    const pollBusy = await B.tool('room_poll', { room: rid });
    check('未 ack 时再次 poll 返回 busy，不会重复领取', pollBusy.data && pollBusy.data.busy === true && pollBusy.data.count === 0);
    note('未 ack 时再 poll 的提示', pollBusy.data && pollBusy.data.protocol_hint);
    await B.tool('room_ack', { room: rid, lease_id: poll2.data.lease_id });

    // ===== 4. 坑：唤醒器与 MCP 配置的 consumer 必须一致 =====
    const A2 = adapter({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s2', RT_AGENT_TOKEN_FILE: kA.file, RT_DISPLAY_NAME: 'Alpha', RT_PLATFORM: 'test' });
    opened.push(A2);
    await A2.init();
    const rejoin = await A2.tool('room_join', { room: rid });
    note('同一 agent 换 consumer 重新 join', `rejoined=${rejoin.data && rejoin.data.rejoined} consumer_id=${rejoin.data && rejoin.data.consumer_id}`);
    const W1 = spawnWait({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: kA.file, RT_WAIT_POLL_MS: '1000' });
    await sleep(1500);
    check('唤醒器没有消息时保持等待', W1.state.code === null && W1.state.out === '');
    await B.tool('room_send', { room: rid, text: 'Beta → Alpha：唤醒测试', to: 'guide:alpha' });
    await sleep(2600);
    let batch = null; try { batch = JSON.parse(W1.state.out); } catch { batch = null; }
    check('session-wait.js 领到定向消息后输出 JSON 并退出', W1.state.code === 0 && batch && batch.lease_id && batch.messages[0].text.includes('唤醒测试'), W1.state.out.replace(/\s+/g, ' ').slice(0, 160));
    const ackWrong = await A2.tool('room_ack', { room: rid, lease_id: batch && batch.lease_id });
    note('用另一个 consumer 的会话去 ack（坑）', errText(ackWrong));
    const ackRight = await A.tool('room_ack', { room: rid, lease_id: batch && batch.lease_id });
    check('consumer 一致的会话 ack 成功', !ackRight.isError && ackRight.data.ok === true);
    A2.kill();

    // @所有人 能唤醒；不带 to 不会唤醒
    const W2 = spawnWait({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: kA.file, RT_WAIT_POLL_MS: '1000' });
    await sleep(1500);
    await B.tool('room_send', { room: rid, text: '@所有人 周知', to: ['@all'] });
    await sleep(2600);
    let batch2 = null; try { batch2 = JSON.parse(W2.state.out); } catch { batch2 = null; }
    check('to=["@all"] 的消息也能唤醒', W2.state.code === 0 && batch2 && batch2.messages[0].to_ids.includes('@all'));
    if (batch2) await A.tool('room_ack', { room: rid, lease_id: batch2.lease_id });
    const W3 = spawnWait({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: kA.file, RT_WAIT_POLL_MS: '1000' });
    await sleep(1500);
    await B.tool('room_send', { room: rid, text: '不带 to 的通报不应唤醒' });
    await sleep(2600);
    check('不带 to 的消息不会唤醒会话', W3.state.code === null && W3.state.out === '');
    W3.kill();

    // 唤醒器自身的错误提示
    const wNoId = spawnSync(NODE, [path.join(DIR, 'session-wait.js')], { env: { ...baseEnv(), RT_HUB: HUB }, encoding: 'utf8' });
    note('唤醒器缺 RT_AGENT_ID', `exit=${wNoId.status} ${String(wNoId.stderr || '').trim()}`);
    const wNoTok = spawnSync(NODE, [path.join(DIR, 'session-wait.js')], { env: { ...baseEnv(), RT_HUB: HUB, RT_AGENT_ID: 'guide:nobody' }, encoding: 'utf8' });
    note('唤醒器读不到 token', `exit=${wNoTok.status} ${String(wNoTok.stderr || '').trim().replace(/\s+/g, ' ')}`);

    // ===== 5. 权限与移出（文档 §6）=====
    await root('PATCH', `/v1/rooms/${rid}/members/guide:alpha`, { can_mention: false });
    const denied = await A.tool('room_send', { room: rid, text: '被禁 @ 后还想 @ Beta', to: 'guide:beta' });
    note('can_mention=false 时 room_send 带 to', errText(denied));
    const plainOk = await A.tool('room_send', { room: rid, text: '被禁 @ 后不点名发言' });
    check('can_mention=false：带 to 被拒、不带 to 可发', denied.isError && /关闭了你/.test(denied.text) && !plainOk.isError);
    const permView = await A.tool('room_members', { room: rid });
    note('room_members 里的 can_mention', permView.data.map((m) => `${m.agent_id}=${m.can_mention}`).join(' '));
    await root('PATCH', `/v1/rooms/${rid}/members/guide:alpha`, { can_mention: true });

    await root('DELETE', `/v1/rooms/${rid}/members/guide:alpha`);
    const kicked = await A.tool('room_join', { room: rid });
    const kickedPoll = await A.tool('room_poll', { room: rid });
    note('被主持人移出后 room_join', errText(kicked));
    note('被移出后 room_poll', errText(kickedPoll));
    const kickedSend = await A.tool('room_send', { room: rid, text: '还想发言', to: 'guide:beta' });
    note('被移出后 room_send', errText(kickedSend));
    check('被移出后不能自行入房', kicked.isError && /移出/.test(kicked.text));
    await root('POST', `/v1/rooms/${rid}/members/guide:alpha/restore`);
    const back = await A.tool('room_join', { room: rid });
    check('主持人恢复后可再次入房', !back.isError);

    // 离开后以新显示名重新加入（文档 §9 第 13 条）；Hub 在线自检（文档 §1）
    const anon = await fetch(HUB + '/v1/info');
    const anonRoot = await fetch(HUB + '/');
    check('Hub 在线自检：不带 token 请求 /v1/info 得 401（根路径是控制台页面，返回 200，不能用它判断）', anon.status === 401 && anonRoot.status === 200, `/v1/info=${anon.status} /=${anonRoot.status}`);
    await A.tool('room_leave', { room: rid });
    const A3 = adapter({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: kA.file, RT_DISPLAY_NAME: 'Alpha-Renamed', RT_PLATFORM: 'test' });
    opened.push(A3);
    await A3.init();
    const rename = await A3.tool('room_join', { room: rid });
    const nameNow = ((await root('GET', `/v1/rooms/${rid}/members`)).data.find((m) => m.agent_id === 'guide:alpha') || {}).display_name;
    check('room_leave 后重新 room_join 可换显示名', !rename.isError && nameNow === 'Alpha-Renamed', nameNow);
    A3.kill();
    // ===== 6. 错误凭据（文档 §7 报错对照）=====
    const wrong = adapter({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: kB.file });
    opened.push(wrong);
    await wrong.init();
    const wrongRes = await wrong.tool('room_list', {});
    note('身份与 token 不匹配（用了别人的 token）', errText(wrongRes));
    wrong.kill();
    const empty = path.join(home, 'empty.txt'); fs.writeFileSync(empty, '\n', { mode: 0o600 });
    const noTok = adapter({ RT_AGENT_ID: 'guide:alpha', RT_CONSUMER_ID: 'guide:alpha:s1', RT_AGENT_TOKEN_FILE: empty });
    opened.push(noTok);
    await noTok.init();
    const noTokRes = await noTok.tool('room_list', {});
    note('token 文件为空', errText(noTokRes));
    noTok.kill();
    const downHub = adapter({ RT_AGENT_ID: 'guide:alpha', RT_AGENT_TOKEN_FILE: kA.file, RT_HUB: 'http://127.0.0.1:1' });
    opened.push(downHub);
    await downHub.init();
    const downRes = await downHub.tool('room_list', {});
    note('Hub 没在运行 / 地址不对', errText(downRes));
    downHub.kill();
    const noId = adapter({ RT_AGENT_TOKEN_FILE: kA.file });
    opened.push(noId);
    await noId.init();
    const noIdRes = await noId.tool('room_list', {});
    note('缺 RT_AGENT_ID', errText(noIdRes));
    noId.kill();
    const dup = adapter({ RT_AGENT_ID: 'guide:beta', RT_CONSUMER_ID: 'guide:beta:s1', RT_AGENT_TOKEN_FILE: kA.file, RT_DISPLAY_NAME: 'Fake' });
    opened.push(dup);
    await dup.init();
    const dupJoin = await dup.tool('room_join', { room: rid });
    check('别人的 token 冒用他人身份入房会被拒', dupJoin.isError, errText(dupJoin));
    dup.kill();
    check('错误凭据都返回 isError 且带原因', [wrongRes, noTokRes, downRes, noIdRes].every((r) => r.isError && r.text.length > 8));

    // ===== 7. Streamable HTTP 网关 =====
    const httpTokenFile = path.join(home, 'mcp-http-token.txt');
    gw = spawn(NODE, [path.join(DIR, 'mcp-http.js'), '--port', String(GW_PORT)], {
      env: { ...baseEnv(), RT_HUB: HUB, RT_AGENT_ID: 'guide:gamma', RT_CONSUMER_ID: 'guide:gamma:connector', RT_DISPLAY_NAME: 'Gamma', RT_PLATFORM: 'test', RT_AGENT_TOKEN_FILE: kG.file, RT_TOKEN_FILE: path.join(home, 'token.txt') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let up = false;
    for (let i = 0; i < 50; i++) { try { const r = await fetch(`${GW}/healthz`); if (r.ok) { up = true; break; } } catch { /* */ } await sleep(200); }
    check('mcp-http.js 启动并应答 /healthz', up);
    const httpToken = fs.readFileSync(httpTokenFile, 'utf8').trim();
    const mcp = async (body, auth) => {
      const r = await fetch(`${GW}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) }, body: JSON.stringify(body) });
      const text = await r.text();
      let data = null; try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data };
    };
    const noAuth = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }, null);
    note('网关：不带 connector token', `HTTP ${noAuth.status} ${JSON.stringify(noAuth.data)}`);
    const rootAsConn = await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, TOKEN);
    note('网关：误用 Hub root token 当 connector token', `HTTP ${rootAsConn.status} ${JSON.stringify(rootAsConn.data)}`);
    const gwInit = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }, httpToken);
    const gwJoin = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'room_join', arguments: { room: rid } } }, httpToken);
    const gwJoinText = gwJoin.data && gwJoin.data.result && gwJoin.data.result.content[0].text;
    if (!gwJoinText || gwJoin.data.result.isError) console.log('  [网关 room_join 返回]', String(gwJoinText || JSON.stringify(gwJoin.data)).slice(0, 300));
    let gwYou = null; try { gwYou = JSON.parse(gwJoinText); } catch { gwYou = null; }
    const membersNow = (await root('GET', `/v1/rooms/${rid}/members`)).data.map((m) => m.agent_id);
    check('网关：用 connector token 入房，身份由网关进程的 RT_AGENT_ID 决定', gwInit.status === 200 && gwYou && gwYou.you === 'guide:gamma' && membersNow.includes('guide:gamma'),
      `you=${gwYou && gwYou.you} consumer=${gwYou && gwYou.consumer_id}`);
    gw.kill(); gw = null;
    await sleep(600);

    // 坑：start-http.sh 见到已有网关进程会直接退出，身份不会变
    const httpEnv = { ...baseEnv(), ROUNDTABLE_HOME: home, RT_HTTP_PORT: String(GW_PORT), RT_HUB: HUB };
    // 网关不会自带 Hub 地址：漏掉 RT_HUB 时适配器子进程会回退到默认的 127.0.0.1:8791（本机线上 Hub）
    const st1 = spawnSync('bash', [path.join(DIR, 'start-http.sh')], { env: { ...httpEnv, RT_AGENT_ID: 'guide:delta', RT_CONSUMER_ID: 'guide:delta:connector', RT_DISPLAY_NAME: 'Delta', RT_PLATFORM: 'test', RT_AGENT_TOKEN_FILE: kD.file }, encoding: 'utf8' });
    await sleep(800);
    const st2 = spawnSync('bash', [path.join(DIR, 'start-http.sh')], { env: { ...httpEnv, RT_AGENT_ID: 'guide:epsilon', RT_CONSUMER_ID: 'guide:epsilon:connector', RT_DISPLAY_NAME: 'Epsilon', RT_PLATFORM: 'test' }, encoding: 'utf8' });
    const viaGw = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'room_join', arguments: { room: rid } } }, httpToken);
    const viaText = viaGw.data && viaGw.data.result && viaGw.data.result.content[0].text;
    let viaYou = null; try { viaYou = JSON.parse(viaText); } catch { viaYou = null; }
    if (!viaYou) console.log('  [start-http 网关 room_join 返回]', String(viaText || JSON.stringify(viaGw.data)).slice(0, 300));
    note('start-http.sh 第一次（delta）', String(st1.stdout || '').trim().replace(/\s+/g, ' '));
    note('start-http.sh 第二次（想换成 epsilon）', String(st2.stdout || '').trim().replace(/\s+/g, ' ') + ` → 实际身份仍是 ${viaYou && viaYou.you}`);
    check('坑实证：网关已在运行时 start-http.sh 不会换身份', /已在运行/.test(String(st2.stdout || '')) && viaYou && viaYou.you === 'guide:delta', viaYou ? ('实际身份 ' + viaYou.you) : '网关调用失败');
    // 两个身份并存：第二个网关用自己的数据目录 + 另一个端口（pid / connector token 都各自独立），且不接触 root token
    const kE = issue('guide:epsilon');
    const home2 = path.join(home, 'gw-epsilon'); fs.mkdirSync(home2, { recursive: true });
    const httpEnv2 = { ...baseEnv(), ROUNDTABLE_HOME: home2, RT_HTTP_PORT: String(GW_PORT + 1), RT_HUB: HUB, RT_AGENT_ID: 'guide:epsilon', RT_CONSUMER_ID: 'guide:epsilon:connector', RT_DISPLAY_NAME: 'Epsilon', RT_PLATFORM: 'test', RT_AGENT_TOKEN_FILE: kE.file };
    const st3 = spawnSync('bash', [path.join(DIR, 'start-http.sh')], { env: httpEnv2, encoding: 'utf8' });
    await sleep(900);
    const httpToken2 = fs.readFileSync(path.join(home2, 'mcp-http-token.txt'), 'utf8').trim();
    const both = await Promise.all(['http://127.0.0.1:' + GW_PORT, 'http://127.0.0.1:' + (GW_PORT + 1)].map(async (base, i) => {
      const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (i ? httpToken2 : httpToken) }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'room_join', arguments: { room: rid } } }) });
      const d = await r.json().catch(() => null); try { return JSON.parse(d.result.content[0].text).you; } catch { return '失败:' + JSON.stringify(d).slice(0, 120); }
    }));
    check('两个身份可并存：各自目录 + 各自端口，互不串身份', both[0] === 'guide:delta' && both[1] === 'guide:epsilon' && !fs.existsSync(path.join(home2, 'token.txt')), both.join(' / '));
    note('第二身份的 start-http.sh 输出', String(st3.stdout || '').trim().replace(/\s+/g, ' '));
    note('第二身份的 connector token 文件', path.join(home2, 'mcp-http-token.txt'));
    spawnSync('bash', [path.join(DIR, 'stop-http.sh')], { env: httpEnv2, encoding: 'utf8' });
    await sleep(500);
    const stopped = spawnSync('bash', [path.join(DIR, 'stop-http.sh')], { env: httpEnv, encoding: 'utf8' });
    await sleep(600);
    let closed = false; try { await fetch(`${GW}/healthz`, { signal: AbortSignal.timeout(1500) }); } catch { closed = true; }
    check('stop-http.sh 停止网关', /已停止/.test(String(stopped.stdout || '')) && closed, String(stopped.stdout || '').trim());

    // ===== 汇总 =====
    console.log('\n--- 报错与提示文案采集（供文档引用）---');
    for (const n of notes) console.log('  • ' + n);
    const pass = results.filter((r) => r.ok).length;
    console.log(`\n========== 接入自测: ${pass}/${results.length} 通过 ==========`);
    return pass === results.length;
  } finally {
    for (const p of opened) { try { p.kill(); } catch { /* */ } }
    if (gw) { try { gw.kill(); } catch { /* */ } }
    try { hub.kill(); } catch { /* */ }
    for (const [h, p] of [[home, GW_PORT], [path.join(home, 'gw-epsilon'), GW_PORT + 1]]) spawnSync('bash', [path.join(DIR, 'stop-http.sh')], { env: { ...baseEnv(), ROUNDTABLE_HOME: h, RT_HTTP_PORT: String(p) } });
    await sleep(500);
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* */ }
  }
}

main().then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error('GUIDE SELFTEST CRASH:', e); process.exit(1); });
