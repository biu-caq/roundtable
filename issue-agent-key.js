#!/usr/bin/env node
'use strict';
// 用 Hub root token 为某个 agent 签发/轮换独立 token，并只把秘密写进 0600 文件。
// 用法: node issue-agent-key.js dsh:whale --out ~/.roundtable/keys/dsh-whale.txt
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
const agentId = args.find((x) => !x.startsWith('--'));
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
if (!agentId) {
  console.error('用法: node issue-agent-key.js <agent_id> [--out <文件>] [--hub <URL>]');
  process.exit(2);
}

const HOME = process.env.ROUNDTABLE_HOME || path.join(os.homedir(), '.roundtable');
const tokenFile = process.env.RT_TOKEN_FILE || path.join(HOME, 'token.txt');
const hub = (opt('--hub', process.env.RT_HUB || `http://127.0.0.1:${process.env.ROUNDTABLE_PORT || 8791}`)).replace(/\/+$/, '');
const out = path.resolve(opt('--out', path.join(HOME, 'keys', agentId.replace(/[^a-zA-Z0-9_.-]+/g, '_') + '.txt')));

async function main() {
  const root = fs.readFileSync(tokenFile, 'utf8').trim();
  const res = await fetch(`${hub}/v1/agent-keys`, {
    method: 'POST',
    headers: { authorization: `Bearer ${root}`, 'content-type': 'application/json' },
    body: JSON.stringify({ agent_id: agentId, label: os.hostname() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new Error(data.error || `HTTP ${res.status}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${data.token}\n`, { mode: 0o600 });
  console.log(`agent=${agentId}`);
  console.log(`token_file=${out}`);
  console.log('配置适配器时使用 RT_AGENT_TOKEN_FILE，不要再提供 RT_TOKEN/RT_TOKEN_FILE。');
}

main().catch((error) => {
  console.error(String(error.message || error));
  process.exit(1);
});
