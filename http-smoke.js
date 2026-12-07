#!/usr/bin/env node
'use strict';
// 临时 Hub + Streamable HTTP MCP 网关：握手、工具发现、工具调用、独立 HTTP 鉴权。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const NODE = process.execPath;
const DIR = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra) => {
  results.push(ok);
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${extra ? ' — ' + String(extra).slice(0, 140) : ''}`);
};
const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const p = probe.address().port;
    probe.close(() => resolve(p));
  });
});

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'roundtable-http-smoke-'));
  const hubPort = await freePort();
  const httpPort = await freePort();
  const hubToken = 'http-smoke-hub-token';
  const httpToken = 'http-smoke-connector-token';
  fs.writeFileSync(path.join(home, 'token.txt'), hubToken, { mode: 0o600 });
  const hub = spawn(NODE, [path.join(DIR, 'hub.js'), '--port', String(hubPort), '--home', home], {
    env: { ...process.env, ROUNDTABLE_TOKEN: hubToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    hub.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(timer); resolve(); } });
  });

  const gateway = spawn(NODE, [path.join(DIR, 'mcp-http.js'), '--port', String(httpPort)], {
    env: {
      ...process.env,
      ROUNDTABLE_HOME: home,
      RT_HUB: `http://127.0.0.1:${hubPort}`,
      RT_TOKEN_FILE: path.join(home, 'token.txt'),
      RT_AGENT_ID: 'chatgpt:smoke',
      RT_CONSUMER_ID: 'chatgpt:smoke:connector',
      RT_HTTP_TOKEN: httpToken,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    gateway.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(timer); resolve(); } });
  });

  try {
    const endpoint = `http://127.0.0.1:${httpPort}/mcp`;
    const unauthorized = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    check('HTTP MCP 独立鉴权', unauthorized.status === 401);

    let id = 10;
    async function rpc(method, params) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${httpToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      return { status: response.status, data: await response.json(), session: response.headers.get('mcp-session-id') };
    }

    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http-smoke', version: '1' },
    });
    check('initialize', init.status === 200 && !!init.data.result.serverInfo && !!init.session);
    const list = await rpc('tools/list', {});
    check('tools/list 返回发布工具', list.status === 200 && list.data.result.tools.some((t) => t.name === 'room_ack'));

    const agentToken = crypto.createHmac('sha256', hubToken).update('agent:chatgpt:smoke').digest('hex').slice(0, 32);
    const created = await fetch(`http://127.0.0.1:${hubPort}/v1/rooms`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hubToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'http-room-' + Date.now() }),
    }).then((r) => r.json());
    await fetch(`http://127.0.0.1:${hubPort}/v1/rooms/${created.room_id}/join`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${hubToken}`,
        'x-rt-agent-token': agentToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        agent_id: 'chatgpt:smoke', display_name: 'ChatGPT Smoke', platform: 'chatgpt',
        kind: 'agent', consumer_id: 'chatgpt:smoke:connector',
      }),
    });

    const call = await rpc('tools/call', { name: 'room_list', arguments: {} });
    const text = call.data.result.content[0].text;
    check('tools/call 代理到 stdio MCP', call.status === 200 && text.includes(created.room_id));
  } finally {
    hub.kill();
    gateway.kill();
    await sleep(200);
    fs.rmSync(home, { recursive: true, force: true });
  }
  const pass = results.filter(Boolean).length;
  console.log(`\n========== HTTP MCP: ${pass}/${results.length} 通过 ==========`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((error) => {
  console.error('HTTP SMOKE CRASH:', error);
  process.exit(1);
});
