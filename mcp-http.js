#!/usr/bin/env node
'use strict';
/*
 * Roundtable MCP Streamable HTTP gateway.
 *
 * 这是给远程 MCP connector（例如 ChatGPT 自定义 connector）用的适配层：
 * - 对外只暴露 /mcp，并校验独立 HTTP token；
 * - 进程内复用 mcp-server.js 的 stdio JSON-RPC 实现；
 * - Hub root token 只在本机子进程 env 中，不交给 connector；
 * - 默认只绑 127.0.0.1，公网接入必须自行加 TLS 反代/隧道。
 *
 * 启动:
 *   RT_TOKEN_FILE=~/.roundtable/token.txt \
 *   RT_AGENT_ID=chatgpt:default \
 *   RT_CONSUMER_ID=chatgpt:default:connector \
 *   node mcp-http.js --port 8792
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const HOME = path.resolve(process.env.ROUNDTABLE_HOME || path.join(os.homedir(), '.roundtable'));
const HOST = process.env.RT_HTTP_HOST || '127.0.0.1';
const PORT = Number(argOf('--port', process.env.RT_HTTP_PORT || '8792'));
const SESSION_ID = crypto.randomBytes(16).toString('hex');
const MAX_BODY = 2 * 1024 * 1024;

fs.mkdirSync(HOME, { recursive: true });
const TOKEN_FILE = process.env.RT_HTTP_TOKEN_FILE || path.join(HOME, 'mcp-http-token.txt');
const TOKEN = process.env.RT_HTTP_TOKEN || (() => {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  const value = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_FILE, `${value}\n`, { mode: 0o600 });
  return value;
})();

const serverPath = path.join(__dirname, 'mcp-server.js');
const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: {
    ...process.env,
    RT_HUB: process.env.RT_HUB || `http://127.0.0.1:${process.env.ROUNDTABLE_PORT || 8791}`,
    RT_TOKEN_FILE: process.env.RT_TOKEN_FILE || path.join(HOME, 'token.txt'),
    RT_AGENT_ID: process.env.RT_AGENT_ID || 'chatgpt:default',
    RT_CONSUMER_ID: process.env.RT_CONSUMER_ID || 'chatgpt:default:connector',
    RT_DISPLAY_NAME: process.env.RT_DISPLAY_NAME || 'ChatGPT',
    RT_PLATFORM: process.env.RT_PLATFORM || 'chatgpt',
  },
});

const pending = new Map();
let nextId = 1;
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id == null) return;
  const item = pending.get(String(msg.id));
  if (!item) return;
  pending.delete(String(msg.id));
  clearTimeout(item.timer);
  item.resolve(msg);
});

child.on('exit', (code, signal) => {
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(new Error(`stdio MCP exited: ${code ?? signal}`));
  }
  pending.clear();
});

function authorized(req) {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const apiKey = String(req.headers['x-api-key'] || '');
  return !!auth && (auth === TOKEN || apiKey === TOKEN);
}

function send(res, code, value, headers = {}) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function forward(msg, timeoutMs = 150000) {
  const id = msg.id == null ? `n${nextId++}` : msg.id;
  const wire = msg.id == null ? msg : { ...msg, id };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(String(id));
      try {
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id: `cancel-${nextId++}`,
          method: 'notifications/cancelled', params: { requestId: id },
        }) + '\n');
      } catch {}
      reject(Object.assign(new Error('MCP tool call timed out'), { status: 504 }));
    }, timeoutMs);
    pending.set(String(id), { resolve, reject, timer });
    child.stdin.write(JSON.stringify(wire) + '\n', (error) => {
      if (!error) return;
      clearTimeout(timer);
      pending.delete(String(id));
      reject(error);
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/healthz' && req.method === 'GET') {
      return send(res, 200, { ok: true, name: 'roundtable-mcp-http' });
    }
    if (u.pathname !== '/mcp') return send(res, 404, { error: 'not found' });
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });

    if (req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'mcp-session-id': SESSION_ID,
      });
      res.write(': roundtable mcp-http ready\n\n');
      const timer = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204, { 'mcp-session-id': SESSION_ID });
      return res.end();
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

    const text = await readBody(req);
    const msg = JSON.parse(text || '{}');
    if (msg.id == null) {
      child.stdin.write(JSON.stringify(msg) + '\n');
      res.writeHead(202, { 'mcp-session-id': SESSION_ID });
      return res.end();
    }
    const result = await forward(msg);
    return send(res, 200, result, { 'mcp-session-id': SESSION_ID });
  } catch (error) {
    return send(res, error.status || 500, {
      jsonrpc: '2.0', id: null,
      error: { code: -32603, message: String(error.message || error) },
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[roundtable-mcp-http] listening http://${HOST}:${PORT}/mcp`);
  console.log(`[roundtable-mcp-http] token file: ${TOKEN_FILE}`);
  console.log(`[roundtable-mcp-http] agent: ${process.env.RT_AGENT_ID || 'chatgpt:default'}`);
});

function shutdown() {
  try { child.stdin.end(); } catch {}
  try { child.kill('SIGTERM'); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
