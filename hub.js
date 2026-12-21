#!/usr/bin/env node
'use strict';
/*
 * Roundtable Hub（圆桌中枢）
 * 多 harness 协作的单写者中枢：房间 / 成员 / 消息(seq 全序 + cursor 增量) /
 * 任务原子 claim / 资源锁 TTL / 审批 fail-closed / SSE 事件流 / 防循环与预算。
 *
 * 启动: node hub.js [--port 8791] [--home ~/.roundtable]
 * 认证: 环境变量 ROUNDTABLE_TOKEN，或 <home>/token.txt（自动生成, 0600）
 * 依赖: 仅 Node >= 22.5 (node:sqlite / fetch)，零 npm 依赖。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { execFile } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

// ---------- 配置 ----------
const argv = process.argv.slice(2);
function argOf(name, def) {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] != null && !String(argv[i + 1]).startsWith('--')) return argv[i + 1];
  return def;
}
const PORT = parseInt(argOf('--port', process.env.ROUNDTABLE_PORT || '8791'), 10);
const HOST = argOf('--host', process.env.ROUNDTABLE_HOST || '127.0.0.1');
const HOME = path.resolve(argOf('--home', process.env.ROUNDTABLE_HOME || path.join(os.homedir(), '.roundtable')));
fs.mkdirSync(HOME, { recursive: true });

const TOKEN = process.env.ROUNDTABLE_TOKEN || (() => {
  const f = path.join(HOME, 'token.txt');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
})();

// v1.3(N1②)：agent 身份凭据 = HMAC-SHA256(主token, 'agent:'+agent_id) 前 32 hex。
// 适配器自动从主 token 派生并随请求携带 x-rt-agent-token 头；Hub 对所有 agent 动作
// 强校验该头——仅持主 token 的裸 HTTP 无法再以任意 agent 身份发言/入房/认领/拿锁/发起审批。
// 注意：主 token 仍是 root（持有者理论上可自行派生任意 agent 凭据），这是文档化的残余边界（§10）。
const agentTokenOf = (agentId) =>
  crypto.createHmac('sha256', TOKEN).update('agent:' + String(agentId)).digest('hex').slice(0, 32);
const _tsEq = (a, b) => {
  a = String(a); b = String(b);
  return a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
};
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const DB_PATH = path.join(HOME, 'roundtable.db');
const db = new DatabaseSync(DB_PATH);
try { db.exec('PRAGMA journal_mode = WAL;'); } catch { /* WAL 不可用（如受限文件系统）时回退默认 journal 模式 */ }

// ---------- Schema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS rooms(
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  agent_chain_depth INTEGER DEFAULT 0,
  max_chain_depth INTEGER DEFAULT 6,
  max_agent_msgs_per_hour INTEGER DEFAULT 80,
  chain_window_sec INTEGER DEFAULT 600,
  max_pair_wakes INTEGER DEFAULT 8,
  max_wakes_per_window INTEGER DEFAULT 12,
  window_start INTEGER DEFAULT 0,
  delivery_mode TEXT DEFAULT 'mentions', -- 'mentions' | 'all'
  obligation_mention_sec INTEGER DEFAULT 600,   -- v1.7：@ 的回复时限
  obligation_assign_sec INTEGER DEFAULT 1800,   -- v1.7：任务指派的响应时限
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS members(
  room_id TEXT, agent_id TEXT, display_name TEXT, platform TEXT DEFAULT '',
  kind TEXT DEFAULT 'agent',            -- 'agent' | 'human'
  cursor_seq INTEGER DEFAULT 0,
  joined_at INTEGER, last_seen_at INTEGER,
  can_mention INTEGER DEFAULT 1,        -- v1.6：agent 能否 @ 其他智能体 / @所有人（主持人可改）
  rank INTEGER,                         -- v1.7：房内职级。人类恒为 0（P0）；agent 为 1–10；空 = 未定级（同侪，沿用无职级规则）
  PRIMARY KEY(room_id, agent_id)
);
CREATE TABLE IF NOT EXISTS member_removes(   -- v1.6：被主持人移出的 agent，恢复前不能自行重新入房
  room_id TEXT, agent_id TEXT, display_name TEXT DEFAULT '', platform TEXT DEFAULT '',
  removed_at INTEGER, removed_by TEXT DEFAULT '',
  PRIMARY KEY(room_id, agent_id)
);
CREATE TABLE IF NOT EXISTS messages(
  room_id TEXT, seq INTEGER, from_id TEXT, from_name TEXT,
  to_id TEXT, kind TEXT DEFAULT 'text', -- 'text' | 'system' | 'task' | 'approval'
  text TEXT, reply_to INTEGER, loop_guard INTEGER DEFAULT 0,
  created_at INTEGER, sender_kind TEXT DEFAULT 'agent',
  PRIMARY KEY(room_id, seq)
);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT,
  title TEXT NOT NULL, description TEXT DEFAULT '',
  status TEXT DEFAULT 'open',           -- 'open' | 'assigned' | 'claimed' | 'review' | 'done' | 'blocked' | 'declined' | 'cancelled'
  assignee TEXT, created_by TEXT, note TEXT DEFAULT '',
  created_at INTEGER, updated_at INTEGER,
  parent_id INTEGER,                    -- v1.7：拆分自哪条任务
  assigner TEXT,                        -- v1.7：指派人（负责人是被指派的才有）
  source TEXT DEFAULT 'pool',           -- v1.7：'pool'（公开）| 'split'（拆分）| 'assigned'（指派）
  claimed_at INTEGER, accepted_at INTEGER, completed_at INTEGER,
  review_note TEXT, split_notified INTEGER DEFAULT 0
);
-- v1.7：待回复事项。上级（或人类）@ 下级、把任务派给下级时产生；回复 / 接受 / 退回后消除。
CREATE TABLE IF NOT EXISTS obligations(
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT,
  agent_id TEXT, superior_id TEXT,      -- agent_id 是欠回复的一方
  kind TEXT,                            -- 'mention' | 'assign'
  ref_seq INTEGER, task_id INTEGER,
  status TEXT,                          -- 'pending'（未被领取）| 'open'（已送达，计时中）| 'overdue' | 'undelivered' | 'fulfilled' | 'waived'
  created_at INTEGER, delivered_at INTEGER, due_at INTEGER,
  fulfilled_at INTEGER, fulfilled_by TEXT
);
CREATE TABLE IF NOT EXISTS locks(
  room_id TEXT, key TEXT, owner TEXT,
  acquired_at INTEGER, expires_at INTEGER,
  PRIMARY KEY(room_id, key)
);
CREATE TABLE IF NOT EXISTS approvals(
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT, agent TEXT,
  title TEXT, command TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',        -- 'pending' | 'once' | 'deny'
  created_at INTEGER, expires_at INTEGER,
  decided_by TEXT, decided_at INTEGER,
  consumed_at INTEGER, consumed_by TEXT
);
CREATE TABLE IF NOT EXISTS consumers(
  room_id TEXT, consumer_id TEXT, agent_id TEXT,
  platform TEXT DEFAULT '', session_id TEXT DEFAULT '',
  capability TEXT DEFAULT 'pull',       -- 'pull' | 'wake'
  status TEXT DEFAULT 'active',         -- 'active' | 'disabled'
  cursor_seq INTEGER DEFAULT 0,
  claim_seq INTEGER DEFAULT 0,
  lease_id TEXT DEFAULT '',
  lease_expires_at INTEGER DEFAULT 0,
  created_at INTEGER, last_seen_at INTEGER,
  PRIMARY KEY(room_id, consumer_id)
);
CREATE TABLE IF NOT EXISTS agent_keys(
  agent_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  label TEXT DEFAULT '',
  created_at INTEGER, revoked_at INTEGER, last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS message_recipients(
  room_id TEXT, seq INTEGER, agent_id TEXT,
  PRIMARY KEY(room_id, seq, agent_id)
);
-- v1.8：成果文件。只存路径和元数据，文件本身留在原处；message_seq 指向它出现的那条消息。
CREATE TABLE IF NOT EXISTS artifacts(
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT, agent TEXT,
  path TEXT NOT NULL, name TEXT, size INTEGER, mtime INTEGER,
  message_seq INTEGER, created_at INTEGER,
  UNIQUE(room_id, path)
);
-- v1.9：harness 设置（昵称、头像、是否连接、会话绑定）。按 harness（agent_id）全局生效。
CREATE TABLE IF NOT EXISTS harnesses(
  agent_id TEXT PRIMARY KEY,
  platform TEXT DEFAULT '',
  nickname TEXT DEFAULT '',
  avatar_url TEXT DEFAULT '',
  enabled INTEGER DEFAULT 1,
  session_id TEXT DEFAULT '',
  session_title TEXT DEFAULT '',
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_artifacts_room ON artifacts(room_id, message_seq);
CREATE INDEX IF NOT EXISTS idx_msg_wakes ON messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_consumers_agent ON consumers(room_id, agent_id);
CREATE INDEX IF NOT EXISTS idx_message_recipients_agent
  ON message_recipients(room_id, agent_id, seq);
`);

// v1.4（CHANGES-loopguard 建议稿）：防循环从「链深」改为「滑动窗口 + 成对往返」。
// 老库迁移：四列均有默认值，老房间 window_start=0 等价于按 now-window 起算，行为与预期一致。
for (const [_col, _def] of [['chain_window_sec', 600], ['max_pair_wakes', 8], ['max_wakes_per_window', 12], ['window_start', 0]]) {
  try { db.exec(`ALTER TABLE rooms ADD COLUMN ${_col} INTEGER DEFAULT ${_def}`); } catch { /* 列已存在 */ }
}
try { db.exec("ALTER TABLE rooms ADD COLUMN delivery_mode TEXT DEFAULT 'mentions'"); } catch { /* 列已存在 */ }
try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_at INTEGER'); } catch { /* 列已存在 */ }
try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_by TEXT'); } catch { /* 列已存在 */ }
// v1.8：审批卡片要「涉及内容 / 执行动作」两个独立字段，老调用只有 command，读时当 action 用。
try { db.exec("ALTER TABLE approvals ADD COLUMN content TEXT DEFAULT ''"); } catch { /* 列已存在 */ }
try { db.exec("ALTER TABLE approvals ADD COLUMN action TEXT DEFAULT ''"); } catch { /* 列已存在 */ }
// v1.8：审批落进对话流，用 ref_id 指回 approvals.id；老消息该列为 null，渲染不受影响。
try { db.exec('ALTER TABLE messages ADD COLUMN ref_id INTEGER'); } catch { /* 列已存在 */ }
// v1.6：老库补 can_mention（默认 1，老成员行为不变）；member_removes 由上面的 CREATE TABLE IF NOT EXISTS 建好
try { db.exec('ALTER TABLE members ADD COLUMN can_mention INTEGER DEFAULT 1'); } catch { /* 列已存在 */ }
// v1.7：职级、任务板扩展、待回复事项时限。全部是加法：老成员未定级、老任务状态不变，行为与之前一致。
try { db.exec('ALTER TABLE members ADD COLUMN rank INTEGER'); } catch { /* 列已存在 */ }
for (const _tc of ['parent_id INTEGER', 'assigner TEXT', "source TEXT DEFAULT 'pool'", 'claimed_at INTEGER', 'accepted_at INTEGER', 'completed_at INTEGER', 'review_note TEXT', 'split_notified INTEGER DEFAULT 0']) {
  try { db.exec(`ALTER TABLE tasks ADD COLUMN ${_tc}`); } catch { /* 列已存在 */ }
}
try { db.exec('ALTER TABLE rooms ADD COLUMN obligation_mention_sec INTEGER DEFAULT 600'); } catch { /* 列已存在 */ }
try { db.exec('ALTER TABLE rooms ADD COLUMN obligation_assign_sec INTEGER DEFAULT 1800'); } catch { /* 列已存在 */ }

// v1.2 迁移：messages 补 sender_kind 列。预算统计改为按消息落库时的身份计数，
// 不再 JOIN 当前成员表（否则 agent leave 后其历史消息逃出统计，leave/join 循环可绕过限流）。
// v1.3(N2)：仅当列是本次新加（v1.1 老库）时回填存量行——system 消息与人类发言
// 不得计入 agent 预算，否则升级后 1 小时内预算虚增可能误触发 429。
// 列已存在（新库 CREATE 已含 / v1.2 建的库，行内值本来就正确）则跳过。
try {
  db.exec("ALTER TABLE messages ADD COLUMN sender_kind TEXT DEFAULT 'agent'");
  db.exec(`UPDATE messages SET sender_kind = CASE
    WHEN kind='system' THEN 'system'
    WHEN from_id LIKE 'human:%' THEN 'human'
    ELSE 'agent' END`);
} catch { /* 列已存在，无需回填 */ }

// Legacy direct messages already have to_id; mirror them into the recipient table so
// delivery queries can use one representation for single, multiple, and @all messages.
db.exec(`INSERT OR IGNORE INTO message_recipients(room_id,seq,agent_id)
         SELECT room_id,seq,to_id FROM messages WHERE to_id IS NOT NULL`);

// 消息长度上限（Hermes 建议 8000、DSH 建议 32KiB，取中间值并允许环境变量覆盖）
const MAX_MSG_CHARS = parseInt(process.env.ROUNDTABLE_MAX_MSG_CHARS || '16000', 10);

// v1.4：防循环窗口参数默认值（建新房时读取；老房间保留库内值）
const CHAIN_WINDOW_SEC = parseInt(process.env.ROUNDTABLE_CHAIN_WINDOW_SEC || '600', 10);
const MAX_PAIR_WAKES = parseInt(process.env.ROUNDTABLE_MAX_PAIR_WAKES || '8', 10);
const MAX_WAKES_PER_WINDOW = parseInt(process.env.ROUNDTABLE_MAX_WAKES_PER_WINDOW || '12', 10);
const DEFAULT_DELIVERY_LEASE_MS = parseInt(process.env.ROUNDTABLE_DELIVERY_LEASE_MS || '30000', 10);
const MAX_DELIVERY_CHARS = parseInt(process.env.ROUNDTABLE_MAX_DELIVERY_CHARS || '48000', 10);
const ALL_TARGET = '@all';

// ---------- 事件总线（SSE 用） ----------
const bus = new EventEmitter();
bus.setMaxListeners(100);
const busEvent = (event, payload) => bus.emit('event', { event, payload, at: Date.now() });

// ---------- 工具函数 ----------
const now = () => Date.now();
const rid6 = () => 'r' + crypto.randomBytes(4).toString('hex');
const getRoom = (rid) => db.prepare('SELECT * FROM rooms WHERE id=?').get(rid);
const getMember = (rid, agent) => db.prepare('SELECT * FROM members WHERE room_id=? AND agent_id=?').get(rid, agent);
const getRemovedMember = (rid, agent) => db.prepare('SELECT * FROM member_removes WHERE room_id=? AND agent_id=?').get(rid, agent);
const nextSeq = (rid) => db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS s FROM messages WHERE room_id=?').get(rid).s;
const maxSeq = (rid) => db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE room_id=?').get(rid).s;

// agent 动作鉴权（v1.3·N1②）：人类成员的动作由主 token（中间件已验）放行；
// agent 动作必须携带与其 agent_id 匹配的派生凭据（x-rt-agent-token 头或等值 Bearer）。
function agentAuthOk(req, rid, agentId) {
  const mb = rid ? getMember(rid, agentId) : null;
  const expect = agentTokenOf(agentId);
  const got = String(req.headers['x-rt-agent-token'] || '');
  const bearer = String((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (mb && mb.kind === 'human') return _tsEq(bearer, TOKEN);
  if (_tsEq(got, expect) || _tsEq(bearer, expect)) return true;
  const issued = db.prepare('SELECT * FROM agent_keys WHERE agent_id=? AND revoked_at IS NULL').get(agentId);
  if (!issued) return false;
  const candidate = got || bearer;
  return !!candidate && _tsEq(sha256(candidate), issued.secret_hash);
}

function agentIdFromRequest(req) {
  const id = String(req.headers['x-rt-agent-id'] || '').trim();
  if (!id) return '';
  const got = String(req.headers['x-rt-agent-token'] || '')
    || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!got) return '';
  const expect = agentTokenOf(id);
  if (_tsEq(got, expect)) return id;
  const issued = db.prepare('SELECT * FROM agent_keys WHERE agent_id=? AND revoked_at IS NULL').get(id);
  return issued && _tsEq(sha256(got), issued.secret_hash) ? id : '';
}
const AGENT_AUTH_ERR = { error: 'agent 身份未认证：缺少或错误的 x-rt-agent-token（应为该 agent_id 的 HMAC 派生凭据）' };

function actorInRoom(req, rid, agentId) {
  const mb = rid ? getMember(rid, agentId) : null;
  if (!mb) return { ok: false, code: 404, body: { error: `agent(${agentId}) 不是房间成员，请先 join` } };
  if (!agentAuthOk(req, rid, agentId)) return { ok: false, code: 403, body: AGENT_AUTH_ERR };
  return { ok: true, member: mb };
}

function consumerIdOf(req, explicit) {
  return String(
    explicit
    || (req && req.headers && req.headers['x-rt-consumer'])
    || '',
  ).trim().slice(0, 200);
}

function getMemberConsumer(rid, consumerId) {
  return db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId) || null;
}

function consumerJson(c) {
  if (!c) return null;
  return {
    consumer_id: c.consumer_id, agent_id: c.agent_id, platform: c.platform || '',
    session_id: c.session_id || '', capability: c.capability || 'pull', status: c.status || 'active',
    cursor_seq: c.cursor_seq || 0, claim_seq: c.claim_seq || 0,
    lease_expires_at: c.lease_expires_at || 0, created_at: c.created_at, last_seen_at: c.last_seen_at,
  };
}

// A consumer is one inbox belonging to a live harness session. It is deliberately
// separate from member identity: one agent may reconnect from several sessions, but
// each session must never steal another session's cursor.
function ensureConsumer(rid, input, leaseMs = 120000) {
  const consumerId = String(input.consumer_id || '').trim().slice(0, 200);
  const agentId = String(input.agent_id || '').trim();
  if (!consumerId) throw Object.assign(new Error('consumer_id 必填'), { status: 400 });
  if (!agentId) throw Object.assign(new Error('agent_id 必填'), { status: 400 });
  const mb = getMember(rid, agentId);
  if (!mb) throw Object.assign(new Error(`agent(${agentId}) 不是房间成员，请先 join`), { status: 404 });
  let c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
  if (c && c.agent_id !== agentId && mb.kind !== 'human') {
    throw Object.assign(new Error('consumer_id 已被其他 agent 使用'), { status: 409 });
  }
  const t = now();
  if (!c) {
    const startSeq = maxSeq(rid);
    db.prepare(`INSERT INTO consumers(
      room_id,consumer_id,agent_id,platform,session_id,capability,status,
      cursor_seq,claim_seq,lease_id,lease_expires_at,created_at,last_seen_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      rid, consumerId, agentId, input.platform || '', input.session_id || '',
      input.capability === 'wake' ? 'wake' : 'pull', 'active',
      startSeq, startSeq, '', 0, t, t,
    );
    c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
  } else {
    db.prepare(`UPDATE consumers SET platform=?,session_id=?,capability=?,status='active',last_seen_at=?
                WHERE room_id=? AND consumer_id=?`).run(
      input.platform || c.platform || '', input.session_id || c.session_id || '',
      input.capability === 'wake' ? 'wake' : (c.capability || 'pull'),
      t, rid, consumerId,
    );
    c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
  }
  // The registration lease only describes whether the host-side runner is alive.
  // Claim leases are tracked separately on the same row.
  db.prepare('UPDATE consumers SET last_seen_at=? WHERE room_id=? AND consumer_id=?').run(
    t, rid, consumerId,
  );
  void leaseMs;
  return c;
}

function claimDeliveriesRaw(rid, consumerId, limit, leaseMs, wakeOnly = false) {
  const room = getRoom(rid);
  let c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
  if (!c) throw Object.assign(new Error(`consumer(${consumerId}) 不存在，请先注册`), { status: 404 });
  if (c.status !== 'active') throw Object.assign(new Error('consumer 已停用'), { status: 409 });
  // v1.9：harness 被主持人设为「未连接到圆桌」时，不投递也不推进游标（重新连接后继续收）
  if (harnessDisabled(c.agent_id)) {
    return {
      room_id: rid, consumer_id: consumerId, count: 0, messages: [], delivery_ids: [],
      last_seq: c.cursor_seq, disabled: true,
    };
  }

  const t = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
    if (c.lease_id && c.lease_expires_at > t && c.claim_seq > c.cursor_seq) {
      db.exec('COMMIT');
      return {
        room_id: rid, consumer_id: consumerId, count: 0, messages: [], delivery_ids: [],
        last_seq: c.claim_seq, busy: true, inflight_until: c.lease_expires_at,
      };
    }
    if (c.lease_id && c.lease_expires_at <= t) {
      db.prepare(`UPDATE consumers SET claim_seq=cursor_seq,lease_id='',lease_expires_at=0
                  WHERE room_id=? AND consumer_id=?`).run(rid, consumerId);
      c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
    }

    const all = room.delivery_mode === 'all';
    const wakeFilter = wakeOnly ? " AND loop_guard=0 AND kind != 'system'" : '';
    const rows = all
      ? db.prepare(`SELECT * FROM messages
          WHERE room_id=? AND seq>? AND from_id != ?${wakeFilter}
          ORDER BY seq LIMIT ?`).all(rid, c.cursor_seq, c.agent_id, limit)
      : db.prepare(`SELECT * FROM messages
          WHERE room_id=? AND seq>? AND from_id != ?${wakeFilter}
            AND EXISTS (
              SELECT 1 FROM message_recipients mr
              WHERE mr.room_id=messages.room_id AND mr.seq=messages.seq
                AND (mr.agent_id=? OR mr.agent_id=?)
            )
          ORDER BY seq LIMIT ?`).all(rid, c.cursor_seq, c.agent_id, c.agent_id, ALL_TARGET, limit);

    const max = maxSeq(rid);
    if (!rows.length) {
      db.prepare(`UPDATE consumers SET cursor_seq=?,claim_seq=?,lease_id='',lease_expires_at=0,last_seen_at=?
                  WHERE room_id=? AND consumer_id=?`).run(max, max, t, rid, consumerId);
      db.exec('COMMIT');
      return { room_id: rid, consumer_id: consumerId, count: 0, messages: [], delivery_ids: [], last_seq: max };
    }

    let used = 0;
    const picked = [];
    for (const row of rows) {
      const n = String(row.text || '').length;
      if (picked.length && used + n > MAX_DELIVERY_CHARS) break;
      picked.push(row);
      used += n;
    }
    const last = picked[picked.length - 1].seq;
    // v1.7：本批消息进入会话了——它们带出的待回复事项从现在开始计时
    for (const row of picked) markObligationsDelivered(rid, row.seq, t);
    const leaseId = crypto.randomBytes(12).toString('hex');
    const lease = Math.max(1000, Math.min(Number(leaseMs) || DEFAULT_DELIVERY_LEASE_MS, 600000));
    const expires = t + lease;
    db.prepare(`UPDATE consumers SET claim_seq=?,lease_id=?,lease_expires_at=?,last_seen_at=?
                WHERE room_id=? AND consumer_id=?`).run(last, leaseId, expires, t, rid, consumerId);
    db.exec('COMMIT');
    return {
      room_id: rid, consumer_id: consumerId, count: picked.length,
      messages: picked.map(msgJson),
      delivery_ids: picked.map((r) => `${consumerId}:${r.seq}`),
      last_seq: last, lease_id: leaseId, lease_expires_at: expires,
      has_more: max > last,
    };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

function claimDeliveries(rid, consumerId, limit, leaseMs, wakeOnly = false) {
  const r = claimDeliveriesRaw(rid, consumerId, limit, leaseMs, wakeOnly);
  const c = getMemberConsumer(rid, consumerId);
  // v1.7：顺便告诉这个会话"它还欠谁一条回复"
  return c ? { ...r, pending_replies: myObligations(rid, c.agent_id) } : r;
}

function ackDeliveries(rid, consumerId, leaseId, upToSeq) {
  const c = db.prepare('SELECT * FROM consumers WHERE room_id=? AND consumer_id=?').get(rid, consumerId);
  if (!c) throw Object.assign(new Error(`consumer(${consumerId}) 不存在`), { status: 404 });
  if (!leaseId || leaseId !== c.lease_id || c.lease_expires_at <= now()) {
    // 最常见的错因是"确认不是由领取时的那个会话 inbox 发出的"（唤醒器与 MCP 配置的 RT_CONSUMER_ID 不一致），
    // 和"已经确认过/超过租约"分开说，免得 agent 误以为 Hub 故障。
    const otherLeaseActive = !!c.lease_id && c.lease_expires_at > now();
    const owner = leaseId ? db.prepare('SELECT consumer_id FROM consumers WHERE room_id=? AND lease_id=?').get(rid, leaseId) : null;
    const mismatch = owner && owner.consumer_id !== consumerId;
    throw Object.assign(new Error(mismatch
      ? `这批消息属于另一个会话 inbox（consumer=${owner.consumer_id}）：确认必须由领取时的同一个 inbox 发出——核对唤醒器与 MCP 配置里的 RT_CONSUMER_ID 是否一致。`
      : otherLeaseActive
        ? `lease_id 不是 consumer(${consumerId}) 当前待确认的批次：确认必须传 room_poll / room_wait 刚返回的 lease_id。`
        : 'delivery lease 无效或已过期（可能已确认过，或超过租约时间）：重新 room_poll 领取后再确认。'), { status: 409, code: 'lease_invalid' });
  }
  const upTo = upToSeq == null ? c.claim_seq : Number(upToSeq);
  if (!Number.isInteger(upTo) || upTo !== c.claim_seq) {
    throw Object.assign(new Error(`ack 只能确认当前批次到 seq=${c.claim_seq}`), { status: 409 });
  }
  const t = now();
    db.prepare(`UPDATE consumers SET cursor_seq=?,claim_seq=?,lease_id='',lease_expires_at=0,last_seen_at=?
                WHERE room_id=? AND consumer_id=?`).run(upTo, upTo, t, rid, consumerId);
  return { ok: true, consumer_id: consumerId, acked_through: upTo };
}

// ---------- v1.7：职级与待回复事项 ----------
// 职级是房间内属性：人类恒为 P0；agent 为 P1–P10（数字越小越高）；null = 未定级（同侪，沿用无职级时的规则）。
function rankOf(m) {
  if (!m) return null;
  if (m.kind === 'human') return 0;
  const r = m.rank;
  return Number.isInteger(r) && r >= 1 && r <= 10 ? r : null;
}
const rankLabel = (m) => { const r = rankOf(m); return r == null ? '' : `P${r}`; };
const displayNameOf = (rid, id) => { const m = getMember(rid, id); return (m && m.display_name) || id; };

// target 是否是 sender 的下级——只有下级才承担"必须回复"（未定级的 agent 不承担）
function isSubordinateOf(sender, target) {
  const t = rankOf(target);
  if (t == null || t === 0) return false;
  if (sender.kind === 'human') return true;
  const s = rankOf(sender);
  return s != null && t > s;
}

// 已定级的 sender 能否 @ target：人类、同级、所有下级、直接上级可以；越级向上的其他人不行。
// （未定级的 sender 不受职级限制，由调用方跳过本判断。）
function mayMentionByRank(sender, target) {
  const t = rankOf(target);
  if (t == null || t === 0) return true;
  const s = rankOf(sender);
  return t >= s || t === s - 1;
}
function explainRankDenial(rid, sender, bad) {
  const s = rankOf(sender);
  return `你（P${s}）不能 @ ${bad.map((m) => `${displayNameOf(rid, m.agent_id)}（${rankLabel(m) || '未定级'}）`).join('、')}：`
    + `已定级的 agent 只能 @ 人类、同级、所有下级和直接上级（P${s - 1}）。越级事项请不带 to 留档，或转交直接下级。`;
}

const OBL_ACTIVE = "('pending','open','overdue','undelivered')";
function obligationLimitMs(rid, kind) {
  const r = getRoom(rid) || {};
  const sec = kind === 'assign' ? r.obligation_assign_sec : r.obligation_mention_sec;
  return Math.max(30, Number(sec) || (kind === 'assign' ? 1800 : 600)) * 1000;
}
function obligationJson(o) {
  if (!o) return null;
  return {
    id: o.id, room_id: o.room_id, agent_id: o.agent_id, superior_id: o.superior_id, kind: o.kind,
    ref_seq: o.ref_seq, task_id: o.task_id, status: o.status,
    created_at: o.created_at, delivered_at: o.delivered_at || null, due_at: o.due_at,
    fulfilled_at: o.fulfilled_at || null, fulfilled_by: o.fulfilled_by || null,
  };
}
function createObligation(rid, kind, agentId, superiorId, refSeq, taskId) {
  const t = now();
  const r = db.prepare(`INSERT INTO obligations(room_id,agent_id,superior_id,kind,ref_seq,task_id,status,created_at,due_at)
                        VALUES(?,?,?,?,?,?, 'pending', ?, ?)`)
    .run(rid, agentId, superiorId, kind, refSeq, taskId == null ? null : taskId, t, t + obligationLimitMs(rid, kind));
  const o = obligationJson(db.prepare('SELECT * FROM obligations WHERE id=?').get(r.lastInsertRowid));
  busEvent('obligation', { type: 'created', room_id: rid, obligation: o });
  return o;
}
// 消息被领到（进入某个会话）后才开始计时：没被领取不算下级的责任
function markObligationsDelivered(rid, seq, t) {
  const rows = db.prepare(`SELECT * FROM obligations WHERE room_id=? AND ref_seq=? AND status IN ('pending','undelivered')`).all(rid, seq);
  for (const o of rows) {
    db.prepare(`UPDATE obligations SET status='open', delivered_at=?, due_at=? WHERE id=?`).run(t, t + obligationLimitMs(rid, o.kind), o.id);
  }
  return rows.length;
}
function settleObligations(rid, where, params, by, t) {
  const rows = db.prepare(`SELECT * FROM obligations WHERE room_id=? AND ${where} AND status IN ${OBL_ACTIVE}`).all(rid, ...params);
  for (const o of rows) {
    db.prepare(`UPDATE obligations SET status='fulfilled', fulfilled_at=?, fulfilled_by=? WHERE id=?`).run(t, by, o.id);
    busEvent('obligation', { type: 'fulfilled', room_id: rid, obligation: obligationJson(db.prepare('SELECT * FROM obligations WHERE id=?').get(o.id)) });
  }
  return rows.length;
}
const fulfillMention = (rid, agentId, replyToSeq) => settleObligations(rid, "agent_id=? AND kind='mention' AND ref_seq=?", [agentId, replyToSeq], 'reply', now());
const fulfillAssign = (rid, agentId, taskId) => settleObligations(rid, "agent_id=? AND kind='assign' AND task_id=?", [agentId, taskId], 'task', now());
const hasOverdueObligations = (rid, agentId) => db.prepare(`SELECT * FROM obligations WHERE room_id=? AND agent_id=? AND status='overdue' ORDER BY id`).all(rid, agentId);
const activeObligations = (rid) => db.prepare(`SELECT * FROM obligations WHERE room_id=? AND status IN ${OBL_ACTIVE} ORDER BY id`).all(rid).map(obligationJson);
const myObligations = (rid, agentId) => db.prepare(`SELECT * FROM obligations WHERE room_id=? AND agent_id=? AND status IN ${OBL_ACTIVE} ORDER BY id`).all(rid, agentId).map(obligationJson);
function waiveObligationsFor(rid, agentId, by) {
  return settleObligations(rid, 'agent_id=?', [agentId], by, now());
}
function agoText(ms) {
  if (!ms) return '从未活跃';
  const s = Math.max(0, Math.round((now() - ms) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

// 待回复事项回收：已送达且到期未回复 → 超时；一直没被领取 → 未送达（不记在下级头上，通知上级）。
// 既由定时器调用，也在发消息 / 读房间 / 操作任务前就地调用，保证状态即时准确（同审批的"过期即时结算"）。
function sweepObligations() {
  const t = now();
  for (const o of db.prepare(`SELECT * FROM obligations WHERE status='open' AND due_at < ?`).all(t)) {
    db.prepare(`UPDATE obligations SET status='overdue' WHERE id=?`).run(o.id);
    const who = displayNameOf(o.room_id, o.agent_id), boss = displayNameOf(o.room_id, o.superior_id);
    const what = o.kind === 'assign' ? `任务指派（#${o.task_id}）` : `@（#${o.ref_seq}）`;
    insertMsg(o.room_id, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: `待回复超时：${who} 尚未回复 ${boss} 的${what}。回复之前，它不能认领新任务，也不能 @ 其他智能体。` });
    busEvent('obligation', { type: 'overdue', room_id: o.room_id, obligation: obligationJson(db.prepare('SELECT * FROM obligations WHERE id=?').get(o.id)) });
    const n = db.prepare(`SELECT COUNT(*) c FROM obligations WHERE room_id=? AND agent_id=? AND status='overdue'`).get(o.room_id, o.agent_id).c;
    if (n > 0 && n % 3 === 0) {
      insertMsg(o.room_id, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: `${who} 已有 ${n} 条待回复事项超时。建议主持人考虑调低它的职级，或把它移出房间。` });
    }
  }
  for (const o of db.prepare(`SELECT * FROM obligations WHERE status='pending' AND due_at < ?`).all(t)) {
    db.prepare(`UPDATE obligations SET status='undelivered' WHERE id=?`).run(o.id);
    const target = getMember(o.room_id, o.agent_id), boss = getMember(o.room_id, o.superior_id);
    const last = Math.max(target ? target.last_seen_at || 0 : 0,
      ...(db.prepare('SELECT last_seen_at FROM consumers WHERE room_id=? AND agent_id=?').all(o.room_id, o.agent_id).map((c) => c.last_seen_at || 0)));
    const who = displayNameOf(o.room_id, o.agent_id);
    const text = `${who} 当前不在线（最近活跃：${agoText(last)}），${o.kind === 'assign' ? `任务 #${o.task_id} 的指派` : `你 #${o.ref_seq} 那条 @`} 已留档，可能不会及时得到回复。`;
    // 上级是 agent 时要能唤醒它，所以用可投递的 task 类消息；上级是人类时留系统消息即可
    if (boss && boss.kind === 'agent') {
      insertMsg(o.room_id, { from: 'system', from_name: '系统', kind: 'task', sender_kind: 'system', to: [o.superior_id], text });
    } else {
      insertMsg(o.room_id, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text });
    }
    busEvent('obligation', { type: 'undelivered', room_id: o.room_id, obligation: obligationJson(db.prepare('SELECT * FROM obligations WHERE id=?').get(o.id)) });
  }
}
setInterval(sweepObligations, 5000).unref();

function approvalJson(a) {
  if (!a) return null;
  const consumed = !!a.consumed_at;
  return {
    ...a,
    available: a.status === 'once' && !consumed,
    effective_status: a.status === 'once' && consumed ? 'consumed' : a.status,
  };
}

// ---------- v1.8：成果文件 ----------
// 只登记路径与元数据，文件本身不搬。白名单根之外的路径一律不认，前端也拿不到任意路径。
const ARTIFACT_ROOTS = (() => {
  const raw = process.env.RT_ARTIFACT_ROOTS;
  const list = raw
    ? raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean)
    : ['~/projects', '~/Documents', '~/Desktop', '~/.dsh'];
  return list.map((p) => {
    const abs = p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
    try { return fs.realpathSync(abs); } catch { return path.resolve(abs); }
  });
})();
const MAX_ARTIFACTS_PER_MSG = 5;
let lastRevealAt = 0;

function underArtifactRoot(real) {
  return ARTIFACT_ROOTS.some((root) => real === root || real.startsWith(root + path.sep));
}

// 校验并归一：必须绝对路径 / ~ 开头、真实存在、是文件、在白名单根内
function resolveArtifactPath(raw) {
  let p = String(raw || '').trim().replace(/^file:\/\//, '');
  if (!p) return null;
  if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (!path.isAbsolute(p)) return null;
  let real;
  try { real = fs.realpathSync(p); } catch { return null; }
  let st;
  try { st = fs.statSync(real); } catch { return null; }
  if (!st.isFile()) return null;
  if (!underArtifactRoot(real)) return null;
  return { path: real, name: path.basename(real), size: st.size, mtime: Math.floor(st.mtimeMs) };
}

function candidatePaths(text) {
  const s = String(text || '');
  const out = [];
  // 反引号包裹 / markdown 链接：里面允许有空格
  const wrapped = /`([^`\n]{1,400})`|\[[^\]\n]{0,160}\]\(([^)\s]{1,400})\)/g;
  let m;
  while ((m = wrapped.exec(s))) {
    const v = m[1] || m[2];
    if (v) out.push(v);
  }
  // 裸 token：按空白与常见标点切开，只留 / 或 ~ 开头的
  for (const tok of s.split(/[\s<>"'`()（）\[\]{}，,。；;、！!？?]+/)) {
    if (tok.startsWith('/') || tok.startsWith('~/')) out.push(tok.replace(/[.:：]+$/, ''));
  }
  return out;
}

function linkArtifacts(rid, msg) {
  if (!msg || msg.kind !== 'text' || !msg.text) return [];
  const seen = new Set();
  const rows = [];
  for (const raw of candidatePaths(msg.text)) {
    if (rows.length >= MAX_ARTIFACTS_PER_MSG) break;
    if (seen.has(raw)) continue;
    seen.add(raw);
    const info = resolveArtifactPath(raw);
    if (!info) continue;
    if (rows.some((r) => r.path === info.path)) continue;
    db.prepare(`INSERT INTO artifacts(room_id,agent,path,name,size,mtime,message_seq,created_at)
                VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(room_id,path) DO UPDATE SET agent=excluded.agent, name=excluded.name,
                  size=excluded.size, mtime=excluded.mtime, message_seq=excluded.message_seq`)
      .run(rid, msg.from_id || msg.from || '', info.path, info.name, info.size, info.mtime, msg.seq, now());
    rows.push(info);
  }
  return rows;
}

function artifactJson(a) {
  if (!a) return null;
  let exists = false;
  try { exists = fs.statSync(a.path).isFile(); } catch { exists = false; }
  return {
    id: a.id, room_id: a.room_id, agent: a.agent, path: a.path, name: a.name,
    size: a.size, mtime: a.mtime, message_seq: a.message_seq, created_at: a.created_at, exists,
  };
}

function artifactsOf(rid, seq) {
  return db.prepare('SELECT * FROM artifacts WHERE room_id=? AND message_seq=? ORDER BY id')
    .all(rid, seq).map(artifactJson);
}

function normalizeRecipients(value) {
  const raw = Array.isArray(value) ? value : (value == null ? [] : [value]);
  const out = [];
  for (const item of raw) {
    for (const part of String(item).split(',')) {
      const id = part.trim();
      if (!id) continue;
      if (id === 'all' || id === '@all' || id === '所有人' || id === '@所有人') {
        return [ALL_TARGET];
      }
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

function recipientsOf(roomId, seq) {
  return db.prepare(`SELECT agent_id FROM message_recipients
                     WHERE room_id=? AND seq=? ORDER BY rowid`).all(roomId, seq).map((r) => r.agent_id);
}

function msgJson(r) {
  const recipients = recipientsOf(r.room_id, r.seq);
  return {
    room_id: r.room_id, seq: r.seq, from: r.from_id, from_name: r.from_name,
    to: recipients[0] || r.to_id || null, to_ids: recipients,
    kind: r.kind, text: r.text, reply_to: r.reply_to || null,
    ref_id: r.ref_id || null,
    artifacts: artifactsOf(r.room_id, r.seq),
    loop_guard: r.loop_guard, sender_kind: r.sender_kind || null, created_at: r.created_at,
  };
}

function insertMsg(rid, { from, from_name, to, kind = 'text', text, reply_to = null, ref_id = null, loop_guard = 0, sender_kind = 'agent' }) {
  const seq = nextSeq(rid);
  const recipients = normalizeRecipients(to);
  const primary = recipients[0] || null;
  db.prepare(`INSERT INTO messages(room_id,seq,from_id,from_name,to_id,kind,text,reply_to,loop_guard,created_at,sender_kind,ref_id)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(rid, seq, from, from_name || from, primary, kind, text, reply_to, loop_guard, now(), sender_kind, ref_id);
  const addRecipient = db.prepare('INSERT OR IGNORE INTO message_recipients(room_id,seq,agent_id) VALUES(?,?,?)');
  for (const recipient of recipients) addRecipient.run(rid, seq, recipient);
  const row = db.prepare('SELECT * FROM messages WHERE room_id=? AND seq=?').get(rid, seq);
  // v1.8：文本消息落库后嗅一遍成果文件路径（只有真实存在且在白名单内的才入库）
  linkArtifacts(rid, row);
  const m = msgJson(row);
  busEvent('message', { room_id: rid, message: m });
  return m;
}

// v1.4：统计窗口内的 agent→agent 唤醒（唤醒消息 = sender_kind='agent' 且 to_id 非空）。
// 返回 { total, pairs: Map<'a|b'归一后的对, count> }。判定与落库之间无 await，
// Node 单线程下不会插队，故调用方"+1 计入本次"是安全的。
function recentWakes(rid, fromMs) {
  const rows = db.prepare(`SELECT from_id, to_id FROM messages
    WHERE room_id=? AND created_at>? AND sender_kind='agent' AND to_id IS NOT NULL`)
    .all(rid, fromMs);
  const pairs = new Map();
  for (const r of rows) {
    const k = [r.from_id, r.to_id].sort().join('|');
    pairs.set(k, (pairs.get(k) || 0) + 1);
  }
  return { total: rows.length, pairs };
}

// 防循环（v1.4：滑动窗口 + 成对往返，替代 v1.2 的链深封顶）：
// 1) 同一对 agent（from/to 排序归一）窗口内往返 ≥ max_pair_wakes(8) → loop_guard；
// 2) 全房间窗口内唤醒总数 ≥ max_wakes_per_window(12) → loop_guard（抓 A→B→C→A 轮转拓扑）。
// 人类发言重开窗口（window_start=now，计数重新起算）；窗口过期自动恢复——房间不会永久封顶。
// agent_chain_depth 继续维护但只作控制台展示，不再参与判定。
function wakeBookkeeping(rid, fromMember, toMember) {
  const room = getRoom(rid);
  let depth = room.agent_chain_depth;
  const windowMs = (room.chain_window_sec || 600) * 1000;

  // 人类发言：链深归零（展示）+ 重开窗口
  if (fromMember.kind === 'human') {
    db.prepare('UPDATE rooms SET agent_chain_depth=0, window_start=? WHERE id=?').run(now(), rid);
    return { capped: false, reasonType: null, reason: null, depth: 0 };
  }

  // 非唤醒消息（不带 to，或对端不是 agent）：不动计数也不动链深
  if (!toMember || toMember.kind !== 'agent') {
    return { capped: false, reasonType: null, reason: null, depth };
  }

  const fromMs = Math.max(now() - windowMs, room.window_start || 0);
  const { total, pairs } = recentWakes(rid, fromMs);
  const key = [fromMember.agent_id, toMember.agent_id].sort().join('|');
  const pairCount = (pairs.get(key) || 0) + 1;   // 本次也计入
  const totalCount = total + 1;

  depth = Math.min(depth + 1, room.max_chain_depth);  // 仅展示
  db.prepare('UPDATE rooms SET agent_chain_depth=? WHERE id=?').run(depth, rid);

  let reasonType = null, reason = null;
  if (pairCount >= (room.max_pair_wakes || 8)) { reasonType = 'pair'; reason = `pair:${pairCount}`; }
  else if (totalCount >= (room.max_wakes_per_window || 12)) { reasonType = 'room'; reason = `room:${totalCount}`; }
  return { capped: !!reason, reasonType, reason, depth, pairCount, totalCount, windowStart: fromMs };
}

// 预算：房间内 agent 消息每小时上限（按落库时的 sender_kind 统计，不依赖成员表）
function agentMsgCountLastHour(rid) {
  // v1.8：只数 agent 真正说的话（kind='text'）。审批卡片消息是系统侧生成的节点，不该占 agent 的每小时预算。
  return db.prepare(`SELECT COUNT(*) AS c FROM messages
    WHERE room_id=? AND created_at>? AND sender_kind='agent' AND kind='text'`).get(rid, now() - 3600e3).c;
}

// ---------- 审批回收器（fail-closed：超时 = deny） ----------
// v1.2：单次 now() 贯穿 UPDATE 与 SELECT——旧实现三次取时间跨毫秒会筛不到刚更新的行，导致 SSE 漏发 decided 事件
setInterval(() => {
  const t = now();
  const r = db.prepare(`UPDATE approvals SET status='deny', decided_by='timeout', decided_at=?
    WHERE status='pending' AND expires_at < ?`).run(t, t);
  if (r.changes > 0) {
    for (const a of db.prepare(`SELECT * FROM approvals WHERE decided_by='timeout' AND decided_at=?`).all(t)) {
      busEvent('approval', { type: 'decided', approval: approvalJson(a) });
    }
  }
}, 5000).unref();

// 审批查询短路：已过期但尚未被回收器扫到的 pending，就地落为 deny 再返回，
// 保证客户端任何时刻都拿不到"已过期却显示 pending"的状态（fail-closed 语义闭环）
function getApprovalSettled(id) {
  const a = db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
  if (!a) return null;
  if (a.status === 'pending' && a.expires_at <= now()) {
    const t = now();
    db.prepare(`UPDATE approvals SET status='deny', decided_by='timeout', decided_at=? WHERE id=? AND status='pending'`)
      .run(t, id);
    const a2 = db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
    busEvent('approval', { type: 'decided', approval: approvalJson(a2) });
    return a2;
  }
  return a;
}

// ---------- HTTP 基础设施 ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    // 网页控制台与根路径无需 token（资源本身无敏感数据，API 全部需要）
    if (req.method === 'GET' && (p === '/' || p === '/console.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, max-age=0',
        pragma: 'no-cache',
      });
      res.end(fs.readFileSync(path.join(__dirname, 'console.html')));
      return;
    }
    if (req.method === 'GET' && p.startsWith('/assets/')) {
      const assetsRoot = path.join(__dirname, 'assets');
      const full = path.resolve(assetsRoot, decodeURIComponent(p.slice('/assets/'.length)));
      if (!full.startsWith(assetsRoot + path.sep)) {
        res.writeHead(403); res.end('forbidden'); return;
      }
      const ext = path.extname(full).toLowerCase();
      const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml' };
      try {
        const data = fs.readFileSync(full);
        res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control': 'public, max-age=3600' });
        res.end(data);
      } catch {
        res.writeHead(404); res.end('not found');
      }
      return;
    }
    // 认证：Bearer 或 ?token=（EventSource 无法自定义 header）
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || u.searchParams.get('token');
    const mainAuth = token === TOKEN;
    const agentAuthId = mainAuth ? '' : agentIdFromRequest(req);
    if (!mainAuth && !agentAuthId) {
      send(res, 401, { error: 'unauthorized: 需要主 token、已签发的 agent token 或 ?token=' });
      return;
    }

    if (p === '/v1/info' && req.method === 'GET') return send(res, 200, {
      name: 'roundtable-hub', version: '1.9.0', uptime_sec: Math.floor(process.uptime()),
      harnesses: 'nickname / avatar / connect toggle / session binding',
      home: HOME, rooms: db.prepare('SELECT COUNT(*) c FROM rooms').get().c,
      max_msg_chars: MAX_MSG_CHARS, agent_auth: 'x-rt-agent-token (HMAC 派生)',
      loop_guard: `window ${CHAIN_WINDOW_SEC}s, pair ${MAX_PAIR_WAKES}, total ${MAX_WAKES_PER_WINDOW}`,
      delivery: 'session consumers + lease + explicit ack',
      member_mgmt: 'can_mention / remove / restore',
      ranks: 'P0 human · P1–P10 agents', obligations: 'mention / assign', tasks: 'assign · accept · review · split',
    });

    if (p === '/v1/events' && req.method === 'GET') {
      if (!mainAuth) return send(res, 403, { error: 'SSE 事件流仅主 token 可订阅' });
      return sse(req, res);
    }

    if (p === '/v1/agent-keys' && req.method === 'GET') {
      if (!mainAuth) return send(res, 403, { error: '仅主 token 可管理 agent key' });
      const rows = db.prepare(`SELECT agent_id,label,created_at,revoked_at,last_used_at
                               FROM agent_keys ORDER BY created_at`).all();
      return send(res, 200, rows);
    }
    if (p === '/v1/agent-keys' && req.method === 'POST') {
      if (!mainAuth) return send(res, 403, { error: '仅主 token 可签发 agent key' });
      const b = await json(req);
      if (!b.agent_id) return send(res, 400, { error: 'agent_id 必填' });
      const secret = crypto.randomBytes(32).toString('hex');
      db.prepare(`INSERT INTO agent_keys(agent_id,secret_hash,label,created_at,revoked_at,last_used_at)
                  VALUES(?,?,?,?,NULL,NULL)
                  ON CONFLICT(agent_id) DO UPDATE SET
                    secret_hash=excluded.secret_hash,label=excluded.label,
                    created_at=excluded.created_at,revoked_at=NULL,last_used_at=NULL`)
        .run(b.agent_id, sha256(secret), b.label || '', now());
      return send(res, 200, {
        agent_id: b.agent_id, token: secret,
        note: 'token 只显示这一次；适配器可用 RT_AGENT_TOKEN_FILE 保存到 0600 文件',
      });
    }

    // v1.9：harness 设置（昵称 / 头像 / 连接开关 / 会话绑定），仅主 token 可管理
    if (p === '/v1/harnesses' && req.method === 'GET') {
      if (!mainAuth) return send(res, 403, { error: '仅主 token 可管理 harness 设置' });
      return send(res, 200, { harnesses: listHarnesses(), human: humanProfile() });
    }
    if (p === '/v1/profile' && req.method === 'POST') {
      if (!mainAuth) return send(res, 403, { error: '仅主 token 可修改人类用户资料' });
      const b = await json(req);
      const id = 'human:console';
      const prev = harnessOf(id) || {};
      let nickname = prev.nickname || '';
      let avatarUrl = prev.avatar_url || '';
      if ('nickname' in b) nickname = String(b.nickname == null ? '' : b.nickname).trim().slice(0, 40);
      if ('avatar_url' in b) {
        const av = String(b.avatar_url == null ? '' : b.avatar_url).trim();
        if (av && !/^(https?:\/\/|\/assets\/|data:image\/(png|jpeg|jpg|webp|gif);base64,)/i.test(av)) {
          return send(res, 400, { error: 'avatar_url 只接受 http(s) 地址、/assets/ 路径或 data:image/... 图片' });
        }
        if (av.length > 400000) return send(res, 413, { error: '头像图片过大（上限约 400KB）' });
        avatarUrl = av;
      }
      db.prepare(`INSERT INTO harnesses(agent_id,platform,nickname,avatar_url,enabled,session_id,session_title,updated_at)
                  VALUES(?,?,?,?,?,?,?,?)
                  ON CONFLICT(agent_id) DO UPDATE SET
                    nickname=excluded.nickname, avatar_url=excluded.avatar_url, updated_at=excluded.updated_at`)
        .run(id, '', nickname, avatarUrl, 1, '', '', now());
      busEvent('harness', { type: 'profile_updated', agent_id: id });
      return send(res, 200, { ok: true, human: humanProfile() });
    }
    const hsm = p.match(/^\/v1\/harnesses\/([^/]+)\/sessions$/);
    if (hsm && req.method === 'GET') {
      if (!mainAuth) return send(res, 403, { error: '仅主 token 可管理 harness 设置' });
      const agentId = decodeURIComponent(hsm[1]);
      const type = harnessTypeOf(agentId);
      const supported = canBindSession(agentId, type);
      return send(res, 200, {
        agent_id: agentId, harness: type, supported,
        sessions: supported ? listHarnessSessions(type) : [],
      });
    }
    const hset = p.match(/^\/v1\/harnesses\/([^/]+)$/);
    if (hset && (req.method === 'POST' || req.method === 'PATCH')) {
      if (!mainAuth) return send(res, 403, { error: '仅主 token 可管理 harness 设置' });
      const agentId = decodeURIComponent(hset[1]);
      const b = await json(req);
      const prev = harnessOf(agentId) || {};
      const base = db.prepare("SELECT * FROM members WHERE agent_id=? AND kind='agent' LIMIT 1").get(agentId);
      const platform = String(prev.platform || (base && base.platform) || agentId.split(':')[0] || '').toLowerCase();
      let nickname = prev.nickname || '';
      let avatarUrl = prev.avatar_url || '';
      let enabled = prev.enabled == null ? 1 : (prev.enabled === 0 ? 0 : 1);
      let sessionId = prev.session_id || '';
      let sessionTitle = prev.session_title || '';
      if ('nickname' in b) {
        nickname = String(b.nickname == null ? '' : b.nickname).trim().slice(0, 40);
      }
      if ('avatar_url' in b) {
        const av = String(b.avatar_url == null ? '' : b.avatar_url).trim();
        if (av && !/^(https?:\/\/|\/assets\/|data:image\/(png|jpeg|jpg|webp|gif);base64,)/i.test(av)) {
          return send(res, 400, { error: 'avatar_url 只接受 http(s) 地址、/assets/ 路径或 data:image/... 图片' });
        }
        if (av.length > 400000) return send(res, 413, { error: '头像图片过大（上限约 400KB）' });
        avatarUrl = av;
      }
      if ('enabled' in b) enabled = b.enabled ? 1 : 0;
      const harnessType = harnessTypeOf(agentId, platform);
      if ('session_id' in b) {
        const sid = String(b.session_id == null ? '' : b.session_id).trim().slice(0, 200);
        if (sid) {
          if (!canBindSession(agentId, harnessType)) {
            return send(res, 400, { error: '该 harness 不支持在圆桌后台绑定会话' });
          }
          const known = listHarnessSessions(harnessType).find((s) => s.id === sid);
          if (!known) return send(res, 404, { error: `会话不存在：${sid}` });
          sessionId = sid;
          sessionTitle = known.title || String(b.session_title || '');
          writeBindingFile(harnessType, sessionId, sessionTitle);
        } else {
          sessionId = ''; sessionTitle = '';
          if (canBindSession(agentId, harnessType)) writeBindingFile(harnessType, '', '');
        }
      }
      db.prepare(`INSERT INTO harnesses(agent_id,platform,nickname,avatar_url,enabled,session_id,session_title,updated_at)
                  VALUES(?,?,?,?,?,?,?,?)
                  ON CONFLICT(agent_id) DO UPDATE SET
                    platform=excluded.platform, nickname=excluded.nickname, avatar_url=excluded.avatar_url,
                    enabled=excluded.enabled, session_id=excluded.session_id, session_title=excluded.session_title,
                    updated_at=excluded.updated_at`)
        .run(agentId, platform, nickname, avatarUrl, enabled, sessionId, sessionTitle, now());
      busEvent('harness', { type: 'updated', agent_id: agentId });
      const after = listHarnesses().find((x) => x.agent_id === agentId) || null;
      return send(res, 200, { ok: true, harness: after });
    }

    // v1.8：成果文件跳转。只认主 token（人类控制台），agent 一律拒绝——否则任何 agent 都能让你屏幕上弹访达。
    const rv = p.match(/^\/v1\/artifacts\/(\d+)\/reveal$/);
    if (rv && req.method === 'POST') {
      if (!mainAuth) return send(res, 403, { error: '只有人类控制台可以跳转文件' });
      const id = parseInt(rv[1], 10);
      const row = db.prepare('SELECT * FROM artifacts WHERE id=?').get(id);
      if (!row) return send(res, 404, { error: 'artifact not found' });
      const info = resolveArtifactPath(row.path);
      if (!info) return send(res, 410, { error: '文件已不在了，或不在允许的目录里' });
      if (Date.now() - lastRevealAt < 300) return send(res, 429, { error: '慢一点，刚跳过一次' });
      lastRevealAt = Date.now();
      const err = await new Promise((resolve) => {
        execFile('/usr/bin/open', ['-R', info.path], { timeout: 5000 }, (e) => resolve(e));
      });
      if (err) return send(res, 500, { error: `打开失败：${err.message}` });
      return send(res, 200, { ok: true, path: info.path, name: info.name });
    }

    if (p === '/v1/rooms' && req.method === 'GET') return listRooms(res);
    if (p === '/v1/rooms' && req.method === 'POST') {
      const b = await json(req);
      if (!b.name) return send(res, 400, { error: 'name 必填' });
      if (db.prepare('SELECT 1 FROM rooms WHERE name=?').get(b.name)) return send(res, 409, { error: '同名房间已存在' });
      const rid = rid6();
      // v1.4：新建房间的防循环窗口参数取环境变量默认值（老房间保留库内值）
      db.prepare(`INSERT INTO rooms(id,name,description,chain_window_sec,max_pair_wakes,max_wakes_per_window,window_start,delivery_mode,created_at)
                  VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(
          rid, b.name, b.description || '', CHAIN_WINDOW_SEC, MAX_PAIR_WAKES,
          MAX_WAKES_PER_WINDOW, 0, b.delivery_mode === 'all' ? 'all' : 'mentions', now(),
        );
      busEvent('room', { type: 'created', room_id: rid, name: b.name });
      return send(res, 200, { room_id: rid, name: b.name });
    }

    const m = p.match(/^\/v1\/rooms\/([^/]+)(\/.*)?$/);
    if (m) {
      const rid = m[1], rest = m[2] || '';
      const room = getRoom(rid);
      if (!room) return send(res, 404, { error: 'room not found' });
      if (!mainAuth && rest !== '/join' && rest !== '/leave' && !getMember(rid, agentAuthId)) {
        return send(res, 403, { error: `agent(${agentAuthId}) 不是该房间成员` });
      }

      if (rest === '' && req.method === 'GET') return roomDetail(res, rid);
      if (rest === '' && req.method === 'PATCH') {
        // v1.7：房间规则——待回复事项的时限（秒），仅主持人可改
        if (!mainAuth) return send(res, 403, { error: '房间规则仅主持人（主 token）可修改' });
        const b = await json(req);
        const fields = { obligation_mention_sec: '@ 的回复时限', obligation_assign_sec: '任务指派的响应时限' };
        const sets = [], vals = [];
        for (const [k, label] of Object.entries(fields)) {
          if (!(k in b)) continue;
          const v = Number(b[k]);
          if (!Number.isInteger(v) || v < 30 || v > 86400) return send(res, 400, { error: `${label}必须是 30–86400 之间的整数（秒）` });
          sets.push(`${k}=?`); vals.push(v);
        }
        if (!sets.length) return send(res, 400, { error: `可修改的字段：${Object.keys(fields).join(', ')}` });
        db.prepare(`UPDATE rooms SET ${sets.join(', ')} WHERE id=?`).run(...vals, rid);
        busEvent('room', { type: 'updated', room_id: rid });
        return roomDetail(res, rid);
      }
      if (rest === '' && req.method === 'DELETE') {
        if (!mainAuth) return send(res, 403, { error: '仅主 token 可删除房间' });
        // v1.3(N7)：删除房间（级联清成员/消息/任务/锁/审批），控制台二次确认调用。
        // 仅主 token 可达此处（中间件只放行主 token），测试残留不必再整库重置。
        for (const t of ['message_recipients', 'messages', 'members', 'consumers', 'member_removes', 'obligations', 'tasks', 'locks', 'approvals']) {
          db.prepare(`DELETE FROM ${t} WHERE room_id=?`).run(rid);
        }
        db.prepare('DELETE FROM rooms WHERE id=?').run(rid);
        busEvent('room', { type: 'deleted', room_id: rid });
        return send(res, 200, { ok: true, deleted: rid });
      }

      if (rest === '/join' && req.method === 'POST') {
        const b = await json(req);
        if (!b.agent_id) return send(res, 400, { error: 'agent_id 必填' });
        const kind = b.kind === 'human' ? 'human' : 'agent';
        if (kind === 'human' && !mainAuth) return send(res, 403, { error: '只有主 token 可加入人类成员' });
        const existed = !!getMember(rid, b.agent_id);
        const cid = kind === 'agent'
          ? (consumerIdOf(req, b.consumer_id) || `${b.agent_id}:default`)
          : '';
        // v1.3(N1②)：agent 入房需该 agent 的派生凭据（人类入房走主 token，中间件已验）
        if (kind === 'agent' && !agentAuthOk(req, rid, b.agent_id)) return send(res, 403, AGENT_AUTH_ERR);
        // v1.6：被主持人移出的 agent 不能自行重新入房，需主持人在成员栏恢复
        if (kind === 'agent' && getRemovedMember(rid, b.agent_id)) {
          return send(res, 403, { error: `你（${b.agent_id}）已被主持人移出该房间，不能自行重新加入；需要重新参与时请主持人在这间房的成员栏里点"恢复"。`, code: 'removed_by_host' });
        }
        if (existed && kind === 'agent') {
          // v1.3(N1①)：已存在的 agent 成员重入只刷新活跃时间——display_name/platform 首次入房后冻结，
          // 重放 join 改不了他人显示名/平台（审批卡与消息流的识人依据）。
          // v1.3(N4)：重入不再插"重新加入了房间"系统消息（否则自己会 poll 到自己的重入通知），
          // 也不动游标（离线期间的消息不丢）。
          db.prepare('UPDATE members SET last_seen_at=? WHERE room_id=? AND agent_id=?').run(now(), rid, b.agent_id);
          ensureConsumer(rid, {
            consumer_id: cid, agent_id: b.agent_id, platform: b.platform,
            session_id: b.session_id, capability: b.capability,
          });
          busEvent('member', { type: 'rejoin', room_id: rid, agent_id: b.agent_id, kind });
          return send(res, 200, {
            member: memberJson(getMember(rid, b.agent_id)),
            consumer: consumerJson(getMemberConsumer(rid, cid)),
            consumer_id: cid, rejoined: true, display_name_frozen: true,
          });
        }
        db.prepare(`INSERT INTO members(room_id,agent_id,display_name,platform,kind,cursor_seq,joined_at,last_seen_at)
                    VALUES(?,?,?,?,?,?,?,?)
                    ON CONFLICT(room_id,agent_id) DO UPDATE SET display_name=excluded.display_name,
                      platform=excluded.platform, last_seen_at=excluded.last_seen_at`)
          .run(rid, b.agent_id, b.display_name || b.agent_id, b.platform || '', kind, 0, now(), now());
        busEvent('member', { type: 'join', room_id: rid, agent_id: b.agent_id, kind });
        insertMsg(rid, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: `${b.display_name || b.agent_id}（${kind === 'human' ? '人类' : 'agent'}）${existed ? '重新' : ''}加入了房间` });
        // v1.2：新成员游标在"加入系统消息"落库之后对齐到最新——否则首次 poll 会收到自己那条加入消息
        if (!existed) {
          db.prepare('UPDATE members SET cursor_seq=? WHERE room_id=? AND agent_id=?').run(maxSeq(rid), rid, b.agent_id);
        }
        let consumer = null;
        if (kind === 'agent') {
          consumer = ensureConsumer(rid, {
            consumer_id: cid, agent_id: b.agent_id, platform: b.platform,
            session_id: b.session_id, capability: b.capability,
          });
        }
        return send(res, 200, {
          member: memberJson(getMember(rid, b.agent_id)),
          consumer: consumer ? consumerJson(consumer) : null,
          consumer_id: cid || null,
        });
      }
      if (rest === '/leave' && req.method === 'POST') {
        const b = await json(req);
        const leaving = getMember(rid, b.agent_id || '');
        if (leaving && leaving.kind === 'human' && !mainAuth) {
          return send(res, 403, { error: '只有主 token 可让人类成员离开' });
        }
        // v1.3(N1②)：以某 agent 身份离开也需其凭据（防止把别人踢出房间/毁其游标）；人类成员走主 token
        if (!agentAuthOk(req, rid, b.agent_id || '')) return send(res, 403, AGENT_AUTH_ERR);
        db.prepare('DELETE FROM members WHERE room_id=? AND agent_id=?').run(rid, b.agent_id || '');
        db.prepare('DELETE FROM consumers WHERE room_id=? AND agent_id=?').run(rid, b.agent_id || '');
        waiveObligationsFor(rid, b.agent_id || '', 'left');
        busEvent('member', { type: 'leave', room_id: rid, agent_id: b.agent_id });
        insertMsg(rid, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: `${b.agent_id} 离开了房间` });
        return send(res, 200, { ok: true });
      }
      if (rest === '/members' && req.method === 'GET')
        return send(res, 200, db.prepare('SELECT * FROM members WHERE room_id=? ORDER BY joined_at').all(rid).map(memberJson));

      // v1.6：成员管理（仅主 token，即主持人/控制台）
      const mg = rest.match(/^\/members\/([^/]+)(\/restore)?$/);
      if (mg) {
        const target = decodeURIComponent(mg[1]);
        if (!mainAuth) return send(res, 403, { error: '房间成员管理仅主持人（主 token）可用' });
        const tm = getMember(rid, target);

        // 修改 @ 其他智能体的权限
        if (!mg[2] && req.method === 'PATCH') {
          if (!tm) return send(res, 404, { error: `agent(${target}) 不是房间成员` });
          if (tm.kind !== 'agent') return send(res, 400, { error: '该权限只对 agent 成员有意义' });
          const b = await json(req);
          if (typeof b.can_mention !== 'boolean' && !('rank' in b)) return send(res, 400, { error: '需要 can_mention（boolean）或 rank（1–10，null 表示取消定级）' });
          if (typeof b.can_mention === 'boolean') {
            db.prepare('UPDATE members SET can_mention=? WHERE room_id=? AND agent_id=?').run(b.can_mention ? 1 : 0, rid, target);
          }
          // v1.7：职级。P0 属于人类，agent 只能是 P1–P10；null = 未定级
          if ('rank' in b) {
            if (b.rank !== null && !(Number.isInteger(b.rank) && b.rank >= 1 && b.rank <= 10)) {
              return send(res, 400, { error: b.rank === 0 ? 'P0 属于人类（主持人），agent 的职级范围是 P1–P10' : 'rank 必须是 1–10 的整数，或 null（取消定级）' });
            }
            db.prepare('UPDATE members SET rank=? WHERE room_id=? AND agent_id=?').run(b.rank, rid, target);
          }
          const updated = memberJson(getMember(rid, target));
          busEvent('member', { type: 'updated', room_id: rid, member: updated });
          return send(res, 200, updated);
        }

        // 移出房间：清收件箱与未读投递、释放持有的锁、未决审批按拒绝处理，并登记为"已移出"
        if (!mg[2] && req.method === 'DELETE') {
          if (!tm) return send(res, 404, { error: `agent(${target}) 不是房间成员` });
          if (tm.kind !== 'agent') return send(res, 400, { error: '人类成员不能在这里移出' });
          const t = now();
          const name = tm.display_name || target;
          db.prepare('DELETE FROM members WHERE room_id=? AND agent_id=?').run(rid, target);
          db.prepare('DELETE FROM consumers WHERE room_id=? AND agent_id=?').run(rid, target);
          db.prepare('DELETE FROM locks WHERE room_id=? AND owner=?').run(rid, target);
          waiveObligationsFor(rid, target, 'removed');
          db.prepare(`UPDATE approvals SET status='deny', decided_by='removed', decided_at=?
                      WHERE room_id=? AND agent=? AND status='pending'`).run(t, rid, target);
          for (const a of db.prepare(`SELECT * FROM approvals WHERE room_id=? AND agent=? AND decided_by='removed' AND decided_at=?`).all(rid, target, t)) {
            busEvent('approval', { type: 'decided', approval: approvalJson(a) });
          }
          db.prepare(`INSERT INTO member_removes(room_id,agent_id,display_name,platform,removed_at,removed_by) VALUES(?,?,?,?,?,?)
                      ON CONFLICT(room_id,agent_id) DO UPDATE SET display_name=excluded.display_name,
                        platform=excluded.platform, removed_at=excluded.removed_at, removed_by=excluded.removed_by`)
            .run(rid, target, name, tm.platform || '', t, 'human');
          busEvent('member', { type: 'removed', room_id: rid, agent_id: target });
          insertMsg(rid, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: `主持人把 ${name} 移出了房间：它的未读消息已清除，重新加入需要主持人恢复。` });
          return send(res, 200, { ok: true, removed: target, pending_approvals_denied: true });
        }

        // 恢复：撤销移出登记并重新加回成员（游标对齐到最新，不补发离线期间的消息）
        if (mg[2] === '/restore' && req.method === 'POST') {
          if (tm) return send(res, 409, { error: `${target} 已经是房间成员` });
          const rec = getRemovedMember(rid, target);
          if (!rec) return send(res, 404, { error: `${target} 不在已移出名单里` });
          const name = rec.display_name || target;
          db.prepare(`INSERT INTO members(room_id,agent_id,display_name,platform,kind,cursor_seq,joined_at,last_seen_at,can_mention)
                      VALUES(?,?,?,?,?,0,?,?,1)`).run(rid, target, name, rec.platform || '', 'agent', now(), now());
          busEvent('member', { type: 'join', room_id: rid, agent_id: target, kind: 'agent' });
          insertMsg(rid, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: `主持人恢复了 ${name} 的成员身份。` });
          db.prepare('UPDATE members SET cursor_seq=? WHERE room_id=? AND agent_id=?').run(maxSeq(rid), rid, target);
          db.prepare('DELETE FROM member_removes WHERE room_id=? AND agent_id=?').run(rid, target);
          return send(res, 200, memberJson(getMember(rid, target)));
        }
      }

      // v1.7：待回复事项（谁欠谁一条回复）
      if (rest === '/obligations' && req.method === 'GET') {
        sweepObligations();
        return send(res, 200, activeObligations(rid));
      }
      const ow = rest.match(/^\/obligations\/(\d+)\/waive$/);
      if (ow && req.method === 'POST') {
        if (!mainAuth) return send(res, 403, { error: '只有主持人可以免除待回复事项' });
        sweepObligations();
        const o = db.prepare('SELECT * FROM obligations WHERE id=? AND room_id=?').get(parseInt(ow[1], 10), rid);
        if (!o) return send(res, 404, { error: 'obligation not found' });
        if (!['pending', 'open', 'overdue', 'undelivered'].includes(o.status)) return send(res, 409, { error: '该事项已处理', obligation: obligationJson(o) });
        db.prepare(`UPDATE obligations SET status='waived', fulfilled_at=?, fulfilled_by='host' WHERE id=?`).run(now(), o.id);
        const oj = obligationJson(db.prepare('SELECT * FROM obligations WHERE id=?').get(o.id));
        busEvent('obligation', { type: 'waived', room_id: rid, obligation: oj });
        return send(res, 200, oj);
      }

      if (rest === '/consumers' && req.method === 'GET')
        return send(res, 200, db.prepare('SELECT * FROM consumers WHERE room_id=? ORDER BY created_at').all(rid).map(consumerJson));
      if (rest === '/consumers' && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent_id || '');
        if (!a.ok) return send(res, a.code, a.body);
        const c = ensureConsumer(rid, b);
        busEvent('consumer', { type: 'updated', room_id: rid, consumer: consumerJson(c) });
        return send(res, 200, consumerJson(c));
      }

      if (rest === '/messages' && req.method === 'POST') {
        const b = await json(req);
        return sendMessage(req, res, rid, b);
      }
      if (rest === '/messages' && req.method === 'GET') {
        const after = parseInt(u.searchParams.get('after_seq') || '0', 10);
        const limit = Math.min(parseInt(u.searchParams.get('limit') || '100', 10), 500);
        const rows = db.prepare('SELECT * FROM messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?').all(rid, after, limit);
        return send(res, 200, rows.map(msgJson));
      }
      if (rest === '/poll' && req.method === 'GET') {
        const agent = u.searchParams.get('agent') || '';
        const cid = consumerIdOf(req, u.searchParams.get('consumer')) || `${agent}:default`;
        const limit = Math.min(parseInt(u.searchParams.get('limit') || '20', 10), 100);
        // v1.2：非成员返回 404（旧实现 200+error 字段，适配器当成功处理，排查成本高）
        const a = actorInRoom(req, rid, agent);
        if (!a.ok) return send(res, a.code, a.body);
        // v1.3(N1②)：以 agent 身份读自己的增量也需凭据（防止别人推走/污染其游标）
        if (!getMemberConsumer(rid, cid)) {
          return send(res, 404, { error: `consumer(${cid}) 未注册，请重新 join 或注册 consumer` });
        }
        return send(res, 200, claimDeliveries(
          rid, cid, limit, u.searchParams.get('lease_ms'), u.searchParams.get('wake_only') === '1',
        ));
      }
      if (rest === '/wait' && req.method === 'GET') {
        const agent = u.searchParams.get('agent') || '';
        const cid = consumerIdOf(req, u.searchParams.get('consumer')) || `${agent}:default`;
        const limit = Math.min(parseInt(u.searchParams.get('limit') || '20', 10), 100);
        const timeout = Math.min(parseInt(u.searchParams.get('timeout_ms') || '10000', 10), 120000);
        const a = actorInRoom(req, rid, agent);
        if (!a.ok) return send(res, a.code, a.body);
        if (!getMemberConsumer(rid, cid)) {
          return send(res, 404, { error: `consumer(${cid}) 未注册，请重新 join 或注册 consumer` });
        }
        const t0 = now();
        let closed = false;
        const stopWaiting = () => { if (!res.writableEnded) closed = true; };
        req.on('aborted', stopWaiting);
        res.on('close', stopWaiting);
        let result = null;
        while (!closed && now() - t0 < timeout) {
          result = claimDeliveries(rid, cid, limit, u.searchParams.get('lease_ms'));
          if (result.count > 0 || result.busy) break;
          await sleep(300);
        }
        if (!result) result = claimDeliveries(rid, cid, limit, u.searchParams.get('lease_ms'));
        if (closed || res.destroyed) return;
        return send(res, 200, { ...result, waited_ms: now() - t0 });
      }
      if (rest === '/deliveries' && req.method === 'GET') {
        const agent = u.searchParams.get('agent') || '';
        const cid = consumerIdOf(req, u.searchParams.get('consumer')) || `${agent}:default`;
        const a = actorInRoom(req, rid, agent);
        if (!a.ok) return send(res, a.code, a.body);
        const c = getMemberConsumer(rid, cid);
        if (!c) return send(res, 404, { error: `consumer(${cid}) 未注册` });
        if (c.agent_id !== agent) return send(res, 409, { error: `consumer(${cid}) 属于 ${c.agent_id}，不是 ${agent}` });
        const limit = Math.min(parseInt(u.searchParams.get('limit') || '10', 10), 100);
        return send(res, 200, claimDeliveries(
          rid, cid, limit, u.searchParams.get('lease_ms'), u.searchParams.get('wake_only') === '1',
        ));
      }
      if (rest === '/deliveries/ack' && req.method === 'POST') {
        const b = await json(req);
        const agent = b.agent || '';
        const cid = consumerIdOf(req, b.consumer_id) || `${agent}:default`;
        const a = actorInRoom(req, rid, agent);
        if (!a.ok) return send(res, a.code, a.body);
        const c = getMemberConsumer(rid, cid);
        if (!c || c.agent_id !== agent) return send(res, 409, { error: `consumer(${cid}) 不属于 ${agent}` });
        return send(res, 200, ackDeliveries(rid, cid, b.lease_id, b.up_to_seq));
      }

      if (rest === '/tasks' && req.method === 'GET') {
        const st = u.searchParams.get('status');
        const owner = u.searchParams.get('owner');
        const conds = ['room_id=?'], vals = [rid];
        if (st) { conds.push('status=?'); vals.push(st); }
        if (owner) { conds.push(`assignee=? AND status IN (${TASK_OWNER_STATUSES.map(() => '?').join(',')})`); vals.push(owner, ...TASK_OWNER_STATUSES); }
        const rows = db.prepare(`SELECT * FROM tasks WHERE ${conds.join(' AND ')} ORDER BY id`).all(...vals);
        return send(res, 200, rows.map(taskJson));
      }
      if (rest === '/tasks' && req.method === 'POST') {
        const b = await json(req);
        if (!b.title) return send(res, 400, { error: 'title 必填' });
        const a = actorInRoom(req, rid, b.from || '');
        if (!a.ok) return send(res, a.code, a.body);
        let parentId = null;
        if (b.parent_id != null) {
          parentId = parseInt(b.parent_id, 10);
          const parent = getTask(rid, parentId);
          if (!parent) return send(res, 404, { error: 'parent_id 不是本房间的任务' });
          if (TASK_TERMINAL.includes(parent.status)) return send(res, 409, { error: `任务 #${parentId} 已结束，不能再拆分` });
          // 只能拆分自己负责的、或没有负责人的任务
          if (a.member.kind !== 'human' && ownerOf(parent) && ownerOf(parent) !== b.from) {
            return send(res, 403, { error: `任务 #${parentId} 的负责人是 ${displayNameOf(rid, ownerOf(parent))}，只能拆分自己负责的或没有负责人的任务`, code: 'not_task_owner' });
          }
        }
        const r = db.prepare(`INSERT INTO tasks(room_id,title,description,created_by,created_at,updated_at,parent_id,source)
                              VALUES(?,?,?,?,?,?,?,?)`)
          .run(rid, b.title, b.description || '', b.from, now(), now(), parentId, parentId ? 'split' : 'pool');
        const t = getTask(rid, r.lastInsertRowid);
        busEvent('task', { type: 'created', room_id: rid, task: taskJson(t) });
        if (b.assignee) {
          sweepObligations();
          const denial = assignDenial(rid, a.member, String(b.assignee));
          if (denial) { db.prepare('DELETE FROM tasks WHERE id=?').run(t.id); return send(res, denial.code, denial.body); }
          doAssign(rid, t, a.member, String(b.assignee));
        } else if (b.claim) {
          // "填写并认领"一步完成
          const owed = a.member.kind === 'agent' ? assertNoOverdue(rid, b.from) : null;
          if (owed) { db.prepare('DELETE FROM tasks WHERE id=?').run(t.id); return send(res, owed.code, owed.body); }
          const t0 = now();
          db.prepare(`UPDATE tasks SET status='claimed', assignee=?, claimed_at=?, accepted_at=?, updated_at=? WHERE id=?`)
            .run(b.from, t0, t0, t0, t.id);
          busEvent('task', { type: 'claimed', room_id: rid, task: taskJson(getTask(rid, t.id)) });
        }
        return send(res, 200, taskJson(getTask(rid, t.id)));
      }
      const tm = rest.match(/^\/tasks\/(\d+)\/claim$/);
      if (tm && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const id = parseInt(tm[1], 10);
        sweepObligations();
        const owed = a.member.kind === 'agent' ? assertNoOverdue(rid, b.agent) : null;
        if (owed) return send(res, owed.code, owed.body);
        // 原子认领：只有 open 状态能被抢占，输者拿到 409 + 当前状态
        const t0 = now();
        const r = db.prepare(`UPDATE tasks SET status='claimed', assignee=?, claimed_at=?, accepted_at=?, updated_at=?
                              WHERE id=? AND room_id=? AND status='open'`)
          .run(b.agent, t0, t0, t0, id, rid);
        if (r.changes === 0) {
          const cur = getTask(rid, id);
          // 任务不在本房间（或不存在）时沿用旧语义：409 认领冲突，不泄露别的房间里任务是否存在
          return send(res, 409, {
            error: cur && cur.status === 'assigned'
              ? `任务已指派给 ${displayNameOf(rid, cur.assignee)}，待其接受，不能认领`
              : '认领冲突',
            task: cur ? taskJson(cur) : undefined,
          });
        }
        const t = taskJson(getTask(rid, id));
        busEvent('task', { type: 'claimed', room_id: rid, task: t });
        return send(res, 200, t);
      }
      const ta = rest.match(/^\/tasks\/(\d+)\/assign$/);
      if (ta && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const id = parseInt(ta[1], 10);
        const t = getTask(rid, id);
        if (!t) return send(res, 404, { error: 'task not found' });
        if (!['open', 'declined'].includes(t.status)) {
          return send(res, 409, { error: `任务当前是「${taskStatusCn(t.status)}」，只有待认领或已退回的任务才能指派`, task: taskJson(t) });
        }
        sweepObligations();
        const denial = assignDenial(rid, a.member, String(b.assignee || ''));
        if (denial) return send(res, denial.code, denial.body);
        return send(res, 200, doAssign(rid, t, a.member, String(b.assignee)));
      }
      const tac = rest.match(/^\/tasks\/(\d+)(\/accept|\/decline)$/);
      if (tac && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const id = parseInt(tac[1], 10);
        const t = getTask(rid, id);
        if (!t) return send(res, 404, { error: 'task not found' });
        if (t.status !== 'assigned') return send(res, 409, { error: `任务当前是「${taskStatusCn(t.status)}」，不在待接受状态`, task: taskJson(t) });
        if (t.assignee !== b.agent) return send(res, 403, { error: `只有被指派的 ${displayNameOf(rid, t.assignee)} 可以接受或退回这条任务` });
        const t0 = now();
        const who = displayNameOf(rid, b.agent);
        if (tac[2] === '/accept') {
          db.prepare(`UPDATE tasks SET status='claimed', accepted_at=?, claimed_at=COALESCE(claimed_at, ?), updated_at=? WHERE id=?`).run(t0, t0, t0, id);
          fulfillAssign(rid, b.agent, id);
          notifyTask(rid, t.assigner, `${who} 已接受任务 #${id}「${t.title}」。`);
        } else {
          const reason = String(b.note || b.reason || '').slice(0, 2000) || '（未说明原因）';
          db.prepare(`UPDATE tasks SET status='declined', assignee=NULL, note=?, updated_at=? WHERE id=?`).run(reason, t0, id);
          fulfillAssign(rid, b.agent, id);
          notifyTask(rid, t.assigner, `${who} 退回了任务 #${id}「${t.title}」：${reason}`);
        }
        const t2 = taskJson(getTask(rid, id));
        busEvent('task', { type: 'updated', room_id: rid, task: t2 });
        return send(res, 200, t2);
      }
      const tu = rest.match(/^\/tasks\/(\d+)\/update$/);
      if (tu && req.method === 'POST') {
        const b = await json(req);
        const id = parseInt(tu[1], 10);
        const t = getTask(rid, id);
        if (!t) return send(res, 404, { error: 'task not found' });
        const allowed = ['open', 'blocked', 'claimed', 'done', 'cancelled'];
        if (b.status && !allowed.includes(b.status)) {
          return send(res, 400, { error: `status 必须是 ${allowed.join('|')}（指派、接受、退回、验收请用对应的接口）` });
        }
        const actor = b.agent || '';
        const a = actorInRoom(req, rid, actor);
        if (!a.ok) return send(res, a.code, a.body);
        const isHuman = a.member.kind === 'human';
        const isOwner = !!t.assignee && t.assignee === actor;
        const to = b.status || t.status;
        if (!isHuman) {
          if (!isOwner && !(t.created_by === actor && to === 'cancelled')) {
            return send(res, 403, { error: `仅负责人(${t.assignee || '尚未认领'})、创建者（取消）或人类可更新此任务` });
          }
          if (t.status === 'assigned') return send(res, 403, { error: '任务还在待接受：请先用 task_accept 接受，或用 task_decline 说明原因退回' });
          if (to === 'done' && t.status === 'open') return send(res, 403, { error: '请先认领（task_claim）再标记完成' });
        }
        let nextStatus = to;
        let completedAt = t.completed_at || null;
        if (to === 'done') {
          completedAt = now();
          // 被别人指派的任务：完成后进入"待验收"，由指派人验收（人类直接确认完成则算最终完成）
          if (t.assigner && t.assigner !== actor && !isHuman) nextStatus = 'review';
        }
        const nextAssignee = nextStatus === 'open' ? null : t.assignee;
        db.prepare('UPDATE tasks SET status=?, assignee=?, note=?, completed_at=?, updated_at=? WHERE id=? AND room_id=?')
          .run(nextStatus, nextAssignee, b.note != null ? b.note : t.note, completedAt, now(), id, rid);
        const t2 = getTask(rid, id);
        if (nextStatus === 'review') notifyTask(rid, t.assigner, `任务 #${id}「${t.title}」已完成，待你验收（task_review：verdict=accept 或 reject）。`);
        if (TASK_TERMINAL.includes(nextStatus)) maybeChildrenDone(rid, t.parent_id);
        const tj = taskJson(t2);
        busEvent('task', { type: 'updated', room_id: rid, task: tj });
        return send(res, 200, tj);
      }
      const tr = rest.match(/^\/tasks\/(\d+)\/review$/);
      if (tr && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const id = parseInt(tr[1], 10);
        const t = getTask(rid, id);
        if (!t) return send(res, 404, { error: 'task not found' });
        if (t.status !== 'review') return send(res, 409, { error: `任务当前是「${taskStatusCn(t.status)}」，不在待验收状态`, task: taskJson(t) });
        if (t.assigner !== b.agent && a.member.kind !== 'human') return send(res, 403, { error: `只有指派人(${displayNameOf(rid, t.assigner)})或人类可以验收` });
        const verdict = b.verdict === 'reject' ? 'reject' : (b.verdict === 'accept' ? 'accept' : '');
        if (!verdict) return send(res, 400, { error: 'verdict 必须是 accept 或 reject' });
        const note = String(b.note || '').slice(0, 2000);
        if (verdict === 'accept') {
          db.prepare(`UPDATE tasks SET status='done', completed_at=COALESCE(completed_at, ?), review_note=?, updated_at=? WHERE id=?`).run(now(), note, now(), id);
          notifyTask(rid, t.assignee, `任务 #${id}「${t.title}」验收通过。${note ? '备注：' + note : ''}`);
        } else {
          db.prepare(`UPDATE tasks SET status='claimed', completed_at=NULL, review_note=?, updated_at=? WHERE id=?`).run(note || '（未说明原因）', now(), id);
          notifyTask(rid, t.assignee, `任务 #${id}「${t.title}」被退回修改：${note || '（未说明原因）'}。修改后请重新标记完成。`);
        }
        const tj = taskJson(getTask(rid, id));
        busEvent('task', { type: 'reviewed', room_id: rid, task: tj });
        return send(res, 200, tj);
      }

      const lm = rest.match(/^\/locks\/([^/]+)\/acquire$/);
      if (lm && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const key = decodeURIComponent(lm[1]), agent = b.agent || '';
        const ttl = Math.min(parseInt(b.ttl_ms || '120000', 10), 600000);
        const cur = db.prepare('SELECT * FROM locks WHERE room_id=? AND key=?').get(rid, key);
        if (cur && cur.expires_at > now() && cur.owner !== agent)
          return send(res, 409, { error: '锁被占用', owner: cur.owner, expires_at: cur.expires_at });
        db.prepare(`INSERT INTO locks(room_id,key,owner,acquired_at,expires_at) VALUES(?,?,?,?,?)
                    ON CONFLICT(room_id,key) DO UPDATE SET owner=excluded.owner,
                    acquired_at=excluded.acquired_at, expires_at=excluded.expires_at`)
          .run(rid, key, agent, now(), now() + ttl);
        return send(res, 200, { ok: true, key, owner: agent, expires_at: now() + ttl, ttl_ms: ttl });
      }
      const lr = rest.match(/^\/locks\/([^/]+)\/release$/);
      if (lr && req.method === 'POST') {
        const b = await json(req);
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const key = decodeURIComponent(lr[1]);
        const cur = db.prepare('SELECT * FROM locks WHERE room_id=? AND key=?').get(rid, key);
        if (!cur) return send(res, 200, { ok: true, note: '锁不存在' });
        if (cur.owner !== b.agent && cur.expires_at > now())
          return send(res, 409, { error: '非持有者不能释放', owner: cur.owner });
        db.prepare('DELETE FROM locks WHERE room_id=? AND key=?').run(rid, key);
        return send(res, 200, { ok: true });
      }

      if (rest === '/artifacts' && req.method === 'GET') {
        const rows = db.prepare('SELECT * FROM artifacts WHERE room_id=? ORDER BY message_seq DESC, id DESC LIMIT 200').all(rid);
        return send(res, 200, rows.map(artifactJson));
      }
      if (rest === '/artifacts' && req.method === 'POST') {
        const b = await json(req);
        const who = actorInRoom(req, rid, b.agent || '');
        if (!who.ok) return send(res, who.code, who.body);
        const info = resolveArtifactPath(b.path);
        if (!info) return send(res, 400, { error: '只认绝对路径或 ~ 开头、真实存在、且在白名单根内的文件' });
        db.prepare(`INSERT INTO artifacts(room_id,agent,path,name,size,mtime,message_seq,created_at)
                    VALUES(?,?,?,?,?,?,?,?)
                    ON CONFLICT(room_id,path) DO UPDATE SET agent=excluded.agent, name=excluded.name,
                      size=excluded.size, mtime=excluded.mtime, message_seq=excluded.message_seq`)
          .run(rid, b.agent, info.path, String(b.name || info.name), info.size, info.mtime, null, now());
        const row = db.prepare('SELECT * FROM artifacts WHERE room_id=? AND path=?').get(rid, info.path);
        busEvent('artifact', { room_id: rid, artifact: artifactJson(row) });
        return send(res, 200, artifactJson(row));
      }
      if (rest === '/approvals' && req.method === 'GET') {
        const rows = db.prepare('SELECT * FROM approvals WHERE room_id=? ORDER BY id DESC LIMIT 50').all(rid);
        return send(res, 200, rows.map(approvalJson));
      }
      if (rest === '/approvals' && req.method === 'POST') {
        const b = await json(req);
        if (!b.title) return send(res, 400, { error: 'title 必填' });
        const a = actorInRoom(req, rid, b.agent || '');
        if (!a.ok) return send(res, a.code, a.body);
        const ttl = Math.min(parseInt(b.ttl_ms || '300000', 10), 900000);
        // v1.8：content=涉及内容，action=执行动作；老调用只传 command，按 action 存，同时保留 command 列兼容旧读者。
        const action = String(b.action || b.command || '');
        const content = String(b.content || '');
        const r = db.prepare('INSERT INTO approvals(room_id,agent,title,command,content,action,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(rid, b.agent || 'unknown', b.title, action, content, action, now(), now() + ttl);
        const ap = db.prepare('SELECT * FROM approvals WHERE id=?').get(r.lastInsertRowid);
        // v1.8：审批落进对话流，前端按 ref_id 渲染卡片；状态变化由审批列表轮询驱动，不再改这条消息。
        const posted = insertMsg(rid, {
          from: ap.agent, from_name: a.member.display_name || ap.agent,
          kind: 'approval', text: ap.title, ref_id: ap.id, sender_kind: 'agent',
        });
        busEvent('approval', { type: 'new', approval: approvalJson(ap) });
        return send(res, 200, { approval_id: ap.id, message_seq: posted.seq, status: 'pending', expires_at: ap.expires_at, ttl_ms: ttl, note: '在网页控制台决定；超时自动拒绝(fail-closed)' });
      }

      return send(res, 404, { error: 'not found' });
    }

    const am = p.match(/^\/v1\/approvals\/(\d+)(\/decide|\/consume)?$/);
    if (am) {
      const id = parseInt(am[1], 10);
      if (am[2] === '/decide' && req.method === 'POST') {
        if (!mainAuth) return send(res, 403, { error: '仅主 token 可审批' });
        const b = await json(req);
        const a = db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
        if (!a) return send(res, 404, { error: 'approval not found' });
        if (a.status !== 'pending') return send(res, 409, { error: '已决定', approval: approvalJson(a) });
        if (a.expires_at < now()) {
          const settled = getApprovalSettled(id); // 过期审批就地落为 deny，保证状态一致
          return send(res, 409, { error: '已超时(拒绝)', approval: approvalJson(settled) });
        }
        if (!['once', 'deny'].includes(b.decision)) return send(res, 400, { error: 'decision 必须是 once|deny' });
        db.prepare('UPDATE approvals SET status=?, decided_by=?, decided_at=? WHERE id=?')
          .run(b.decision, b.by || 'human', now(), id);
        const a2 = db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
        busEvent('approval', { type: 'decided', approval: approvalJson(a2) });
        return send(res, 200, approvalJson(a2));
      }
      if (am[2] === '/consume' && req.method === 'POST') {
        const b = await json(req);
        const a = getApprovalSettled(id);
        if (!a) return send(res, 404, { error: 'approval not found' });
        if ((b.agent || '') !== a.agent) return send(res, 403, { error: '只有审批发起者可以消费' });
        const actor = actorInRoom(req, a.room_id, b.agent || '');
        if (!actor.ok) return send(res, actor.code, actor.body);
        if (a.status === 'deny') return send(res, 409, { error: '审批已被拒绝', approval: approvalJson(a) });
        if (a.status !== 'once') return send(res, 409, { error: '审批尚未允许', approval: approvalJson(a) });
        const t = now();
        const r = db.prepare(`UPDATE approvals SET consumed_at=?,consumed_by=?
                              WHERE id=? AND status='once' AND consumed_at IS NULL`)
          .run(t, b.agent || 'agent', id);
        const a2 = db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
        if (r.changes === 0) {
          return send(res, 409, { error: '审批已被消费或不可消费', approval: approvalJson(a2) });
        }
        busEvent('approval', { type: 'consumed', approval: approvalJson(a2) });
        return send(res, 200, approvalJson(a2));
      }
      if (!am[2] && req.method === 'GET') {
        const approval = db.prepare('SELECT agent FROM approvals WHERE id=?').get(id);
        if (!approval) return send(res, 404, { error: 'approval not found' });
        if (!mainAuth && agentAuthId && approval.agent !== agentAuthId) {
          return send(res, 403, { error: '不能读取其他 agent 的审批' });
        }
        const wait = Math.min(parseInt(u.searchParams.get('wait_ms') || '0', 10), 120000);
        const t0 = now();
        // v1.2：每轮（含首次）先走短路结算——过期 pending 立即落为 deny 返回，不再等 5 秒回收器
        while (true) {
          const a = getApprovalSettled(id);
          if (!a) return send(res, 404, { error: 'approval not found' });
          if (a.status !== 'pending') return send(res, 200, approvalJson(a));
          if (now() - t0 >= wait) return send(res, 200, approvalJson(a));
          await sleep(300);
        }
      }
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    // 业务函数用 throw Object.assign(new Error(...), { status, code }) 表达 4xx：如实返回，不要一律变成 500
    // （agent 看到 500 容易误判为 Hub 故障而去重启这个共享服务）。
    send(res, (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 600) ? e.status : 500,
      { error: String(e && e.message || e), ...(e && e.code ? { code: e.code } : {}) });
  }
});

// ---------- 业务实现 ----------
function sendMessage(req, res, rid, b) {
  if (!b.from) return send(res, 400, { error: 'from 必填' });
  if (!b.text || !String(b.text).trim()) return send(res, 400, { error: 'text 必填' });
  sweepObligations();
  const fromAuth = actorInRoom(req, rid, b.from);
  if (!fromAuth.ok) return send(res, fromAuth.code, fromAuth.body);
  const from = fromAuth.member;
  // v1.9：to 里允许写昵称 / harness 名称 / @昵称，统一解析成房间成员 agent_id
  let recipients = [];
  for (const rawTo of normalizeRecipients(b.to)) {
    const resolved = rawTo === ALL_TARGET ? ALL_TARGET : resolveRecipientId(rid, rawTo);
    if (resolved && !recipients.includes(resolved)) recipients.push(resolved);
  }
  let recipientMembers = [];
  for (const recipient of recipients) {
    if (recipient === ALL_TARGET) continue;
    const member = getMember(rid, recipient);
    if (!member) return send(res, 404, { error: `to(${recipient}) 不是房间成员` });
    recipientMembers.push(member);
  }
  // v1.6：主持人可以关闭某个 agent 在本房间 @ 其他智能体的权限（不影响不点名发言与 @ 人类成员）
  if (from.kind === 'agent' && from.can_mention === 0
    && (recipients.includes(ALL_TARGET) || recipientMembers.some((m) => m.kind === 'agent'))) {
    return send(res, 403, { error: `主持人在该房间关闭了你（${b.from}）@ 其他智能体的权限：可以不点名发言，或只 @ 人类成员。`, code: 'mention_not_allowed' });
  }
  // v1.7：职级与待回复事项（只约束 agent 发送者；人类不受限）
  let broadcast = recipients.includes(ALL_TARGET);
  if (from.kind === 'agent' && (broadcast || recipientMembers.some((m) => m.kind === 'agent'))) {
    // "欠回复的上级"：回复它们永远允许——哪怕已超时、哪怕按职级本不能 @ 它们
    const owedTo = new Set(hasOverdueObligations(rid, b.from).map((o) => o.superior_id));
    if (b.reply_to != null) {
      for (const o of db.prepare(`SELECT superior_id FROM obligations WHERE room_id=? AND agent_id=? AND kind='mention' AND ref_seq=?`).all(rid, b.from, b.reply_to)) owedTo.add(o.superior_id);
    }
    // 超时未回复：先回上级，再 @ 别人（留档发言、回复、@ 人类不受限）
    if (owedTo.size && (broadcast || recipientMembers.some((m) => m.kind === 'agent' && !owedTo.has(m.agent_id)))) {
      return send(res, 403, {
        error: `你在该房间有已超时的待回复事项，先回复上级（room_send 带 reply_to，或处理对应任务），之后才能 @ 其他智能体。`,
        code: 'obligation_overdue', obligations: hasOverdueObligations(rid, b.from),
      });
    }
    // 已定级的 agent：人类、同级、所有下级、直接上级可以 @；越级向上的不行
    if (rankOf(from) != null) {
      const bad = recipientMembers.filter((m) => m.kind === 'agent' && !owedTo.has(m.agent_id) && !mayMentionByRank(from, m));
      if (bad.length) return send(res, 403, { error: explainRankDenial(rid, from, bad), code: 'rank_forbidden' });
      // 已定级者的 @所有人 = 发给它能 @ 的全部 agent（不含自己），不越级
      if (broadcast) {
        recipientMembers = db.prepare(`SELECT * FROM members WHERE room_id=?`).all(rid)
          .filter((m) => m.kind === 'agent' && m.agent_id !== b.from && mayMentionByRank(from, m));
        recipients = recipientMembers.map((m) => m.agent_id);
        broadcast = false;
        if (!recipients.length) return send(res, 400, { error: '你在这个房间里没有可 @ 的对象', code: 'no_recipients' });
      }
    }
  }
  // v1.2：长度上限——超长消息的存储与上下文成本由所有接收方承担，服务端直接拒绝
  // v1.3(N3)：校验顺序移到成员校验之后（非成员发超长消息应先得到 404 而非 413）
  if (String(b.text).length > MAX_MSG_CHARS) {
    return send(res, 413, { error: `消息过长（${String(b.text).length}/${MAX_MSG_CHARS} 字符），请拆分或摘要后重发`, limit: MAX_MSG_CHARS });
  }

  const room = getRoom(rid);
  if (from.kind === 'agent' && agentMsgCountLastHour(rid) >= room.max_agent_msgs_per_hour) {
    insertMsg(rid, { from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system', text: '预算保护：房间 agent 消息达到每小时上限，本条被拒绝。' });
    return send(res, 429, { error: 'budget: agent 消息每小时上限已到', limit: room.max_agent_msgs_per_hour });
  }

  const wakeTarget = recipients.includes(ALL_TARGET)
    ? { agent_id: ALL_TARGET, kind: 'agent' }
    : (recipientMembers.find((m) => m.kind === 'agent') || null);
  const { capped, reasonType, reason } = wakeBookkeeping(rid, from, wakeTarget);
  const m = insertMsg(rid, {
    from: b.from, from_name: from.display_name || b.from, to: recipients,
    text: String(b.text), reply_to: b.reply_to || null, loop_guard: capped ? 1 : 0,
    sender_kind: from.kind,
  });
  db.prepare('UPDATE members SET last_seen_at=? WHERE room_id=? AND agent_id=?').run(now(), rid, b.from);
  // v1.7：回复即销账；@ 到下级（非广播）则给下级记一条待回复事项
  if (from.kind === 'agent' && b.reply_to != null) fulfillMention(rid, b.from, b.reply_to);
  if (!broadcast) {
    for (const rm of recipientMembers) {
      if (rm.kind === 'agent' && rm.agent_id !== b.from && isSubordinateOf(from, rm)) {
        createObligation(rid, 'mention', rm.agent_id, b.from, m.seq, null);
      }
    }
  }
  if (capped) {
    insertMsg(rid, {
      from: 'system', from_name: '系统', kind: 'system', sender_kind: 'system',
      text: `防循环：${reasonType === 'pair' ? '同一对 agent 的往返' : '房间内 agent 唤醒'}次数已达窗口上限（${reason}），本条不再唤醒对方；人类发言或等待 ${room.chain_window_sec}s 窗口过期后自动恢复。`,
    });
    return send(res, 200, { ...m, note: 'loop_guard: 窗口内唤醒次数已达上限，本条不再触发对方自动回应', loop_guard_reason: reason });
  }
  return send(res, 200, m);
}

function hasNewFor(rid, agent) {
  return !!db.prepare('SELECT 1 FROM messages WHERE room_id=? AND from_id != ? LIMIT 1').get(rid, agent);
}

function poll(rid, agent, limit, consumerId = `${agent}:default`) {
  return claimDeliveries(rid, consumerId, limit, DEFAULT_DELIVERY_LEASE_MS);
}

function listRooms(res) {
  const rooms = db.prepare('SELECT * FROM rooms ORDER BY created_at').all();
  const out = rooms.map((r) => {
    const members = db.prepare('SELECT * FROM members WHERE room_id=? ORDER BY joined_at').all(r.id).map(memberJson);
    return {
      room_id: r.id, name: r.name, description: r.description,
      agent_chain_depth: r.agent_chain_depth, max_chain_depth: r.max_chain_depth,
      max_agent_msgs_per_hour: r.max_agent_msgs_per_hour,
      delivery_mode: r.delivery_mode || 'mentions',
      msg_count: maxSeq(r.id), members,
    };
  });
  return send(res, 200, out);
}

function roomDetail(res, rid) {
  sweepObligations();
  const r = getRoom(rid);
  const members = db.prepare('SELECT * FROM members WHERE room_id=?').all(rid).map(memberJson);
  // v1.6：被主持人移出的 agent（成员栏里可恢复）
  const removed = db.prepare('SELECT * FROM member_removes WHERE room_id=? ORDER BY removed_at').all(rid)
    .map((x) => ({
      agent_id: x.agent_id, display_name: x.display_name || x.agent_id, platform: x.platform || '',
      avatar_url: avatarFor({ kind: 'agent', platform: x.platform, agent_id: x.agent_id }),
      removed_at: x.removed_at, removed_by: x.removed_by || '',
    }));
  const consumers = db.prepare('SELECT * FROM consumers WHERE room_id=? ORDER BY created_at').all(rid).map(consumerJson);
  const locks = db.prepare('SELECT * FROM locks WHERE room_id=? AND expires_at > ?').all(rid, now());
  // v1.4：窗口内唤醒计数（供控制台展示，max_chain_depth 已降级为纯展示字段）
  const windowMs = (r.chain_window_sec || 600) * 1000;
  const fromMs = Math.max(now() - windowMs, r.window_start || 0);
  const { total, pairs } = recentWakes(rid, fromMs);
  let pairMax = 0; for (const v of pairs.values()) pairMax = Math.max(pairMax, v);
  send(res, 200, {
    room_id: r.id, name: r.name, description: r.description,
    agent_chain_depth: r.agent_chain_depth, max_chain_depth: r.max_chain_depth,
    delivery_mode: r.delivery_mode || 'mentions',
    recent_wakes: {
      total, total_max: r.max_wakes_per_window || 12,
      pair: pairMax, pair_max: r.max_pair_wakes || 8,
      window_sec: r.chain_window_sec || 600, window_start: r.window_start || 0,
    },
    msg_count: maxSeq(rid), members, removed, consumers,
    // v1.7：未结的待回复事项，以及房间规则（时限）
    obligations: activeObligations(rid),
    rules: { obligation_mention_sec: r.obligation_mention_sec || 600, obligation_assign_sec: r.obligation_assign_sec || 1800 },
    locks: locks.map((l) => ({ key: l.key, owner: l.owner, expires_at: l.expires_at })),
  });
}

// ---------- v1.9：harness 设置（昵称 / 头像 / 连接开关 / 会话绑定） ----------
const HARNESS_LABELS = {
  dsh: 'DSH', hermes: 'Hermes', croli: 'Croli', chatgpt: 'ChatGPT', codex: 'Codex',
  workbuddy: 'WorkBuddy', codebuddy: 'CodeBuddy', mimodesktop: 'MiMo',
};
const harnessTypeOf = (agentId, platform = '') => {
  const p = String(platform || String(agentId || '').split(':')[0] || '').toLowerCase();
  return p || '';
};
// 会话绑定文件是 harness 级的单例，只允许对应的主身份读写，避免误改别人的绑定
const HARNESS_BINDING_OWNER = { hermes: 'hermes:default', dsh: 'dsh:whale' };
const canBindSession = (agentId, harnessType) => HARNESS_BINDING_OWNER[harnessType] === String(agentId || '');
const harnessOf = (agentId) =>
  db.prepare('SELECT * FROM harnesses WHERE agent_id=?').get(String(agentId || '')) || null;
const harnessDisabled = (agentId) => {
  const h = harnessOf(agentId);
  return !!(h && h.enabled === 0);
};
const harnessPlatformLabel = (platform) => {
  const p = String(platform || '').toLowerCase();
  return HARNESS_LABELS[p] || platform || '';
};
const bindingFileOf = (harnessType) => {
  if (harnessType === 'hermes') return path.join(HOME, 'hermes-binding.json');
  if (harnessType === 'dsh') return path.join(HOME, 'dsh-binding.json');
  return '';
};
function readBindingFile(harnessType) {
  const f = bindingFileOf(harnessType);
  if (!f) return null;
  try {
    const b = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!b || typeof b.sessionId !== 'string' || !b.sessionId.trim()) return null;
    return { sessionId: b.sessionId.trim(), title: String(b.title || ''), boundAt: Number(b.boundAt) || 0 };
  } catch { return null; }
}
function writeBindingFile(harnessType, sessionId, title) {
  const f = bindingFileOf(harnessType);
  if (!f) return;
  try {
    if (!sessionId) { fs.rmSync(f, { force: true }); return; }
    const tmp = `${f}.tmp-${process.pid}`;
    const body = { sessionId, title: title || '', boundAt: now() };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch (e) {
    process.stderr.write(`[roundtable] 写绑定文件失败 ${harnessType}: ${e.message}\n`);
  }
}
function listHermesSessions(limit = 150) {
  const dbFile = path.join(os.homedir(), '.hermes', 'state.db');
  if (!fs.existsSync(dbFile)) return [];
  let sdb = null;
  try {
    sdb = new DatabaseSync(dbFile, { readOnly: true });
    const rows = sdb.prepare(`SELECT id,
        COALESCE(NULLIF(title, ''), NULLIF(display_name, ''), '（未命名）') AS title,
        source, message_count,
        COALESCE(last_activity_at, started_at) AS ts
      FROM sessions
      WHERE COALESCE(hidden, 0) = 0 AND COALESCE(archived, 0) = 0
      ORDER BY COALESCE(last_activity_at, started_at) DESC LIMIT ?`).all(limit);
    return rows.map((r) => ({
      id: String(r.id), title: String(r.title || '（未命名）'),
      source: String(r.source || ''), message_count: Number(r.message_count || 0),
      ts: Number(r.ts || 0) > 1e11 ? Number(r.ts) : Math.round(Number(r.ts || 0) * 1000),
    }));
  } catch (e) {
    process.stderr.write(`[roundtable] 读取 Hermes 会话失败: ${e.message}\n`);
    return [];
  } finally {
    try { if (sdb) sdb.close(); } catch { /* ignore */ }
  }
}
function listDshSessions(limit = 150) {
  const dir = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');
  if (!fs.existsSync(dir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => ({
      f, mtime: fs.statSync(path.join(dir, f)).mtimeMs,
    })).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  } catch { return []; }
  const out = [];
  for (const { f, mtime } of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const rec = d && d.record ? d.record : {};
      const rows = rec.rows || {};
      let title = '';
      if (rows.title && rows.title.val) title = String(rows.title.val);
      else if (rows.titleSnapshot && rows.titleSnapshot.val && rows.titleSnapshot.val.title) title = String(rows.titleSnapshot.val.title);
      const id = f.replace(/\.json$/, '');
      out.push({
        id, title: title || '（未命名）', source: 'dsh',
        cwd: (rec.identity && rec.identity.cwd) || '',
        ts: Number((rec.identity && rec.identity.createdAt) || mtime),
      });
    } catch { /* 跳过损坏的缓存文件 */ }
  }
  return out;
}
function listHarnessSessions(harnessType) {
  if (harnessType === 'hermes') return listHermesSessions();
  if (harnessType === 'dsh') return listDshSessions();
  return [];
}
function listHarnesses() {
  const rows = new Map();
  const add = (agentId, platform, displayName) => {
    const id = String(agentId || '').trim();
    if (!id || id.startsWith('human:') || rows.has(id)) return;
    rows.set(id, {
      agent_id: id,
      platform: String(platform || id.split(':')[0] || '').toLowerCase(),
      display_name: String(displayName || id),
    });
  };
  for (const m of db.prepare("SELECT agent_id, platform, display_name FROM members WHERE kind='agent' ORDER BY joined_at").all()) {
    add(m.agent_id, m.platform, m.display_name);
  }
  for (const c of db.prepare('SELECT DISTINCT agent_id, platform FROM consumers').all()) {
    add(c.agent_id, c.platform, c.agent_id);
  }
  for (const k of db.prepare('SELECT agent_id FROM agent_keys WHERE revoked_at IS NULL').all()) {
    add(k.agent_id, '', k.agent_id);
  }
  try {
    for (const f of fs.readdirSync(path.join(HOME, 'keys'))) {
      if (!f.endsWith('.txt')) continue;
      const id = f.replace(/\.txt$/, '').replace(/_/, ':');
      add(id, id.split(':')[0], id);
    }
  } catch { /* 无 keys 目录 */ }
  for (const h of db.prepare('SELECT * FROM harnesses').all()) {
    add(h.agent_id, h.platform || h.agent_id.split(':')[0], h.agent_id);
  }
  const out = [];
  for (const base of rows.values()) {
    const h = harnessOf(base.agent_id) || {};
    const platform = String(h.platform || base.platform || base.agent_id.split(':')[0] || '').toLowerCase();
    const harnessType = harnessTypeOf(base.agent_id, platform);
    const canBind = canBindSession(base.agent_id, harnessType);
    const binding = canBind ? readBindingFile(harnessType) : null;
    const sessionId = (binding && binding.sessionId) || '';
    let sessionTitle = (binding && binding.title) || '';
    if (sessionId && !sessionTitle && h.session_id === sessionId) sessionTitle = h.session_title || '';
    if (sessionId && !sessionTitle) {
      const found = listHarnessSessions(harnessType).find((s) => s.id === sessionId);
      if (found) sessionTitle = found.title || '';
    }
    const avatarUrl = h.avatar_url || '';
    out.push({
      agent_id: base.agent_id,
      platform,
      platform_label: harnessPlatformLabel(platform) || platform,
      harness_name: harnessPlatformLabel(platform) || platform || base.agent_id.split(':')[0],
      display_name: base.display_name || base.agent_id,
      nickname: String(h.nickname || ''),
      avatar_url: avatarUrl,
      effective_avatar_url: avatarUrl || avatarFor({ kind: 'agent', platform, agent_id: base.agent_id }),
      enabled: !(h && h.enabled === 0),
      session_id: sessionId,
      session_title: sessionTitle,
      binding_supported: canBind,
      updated_at: Number(h.updated_at || 0),
    });
  }
  out.sort((a, b) => String(a.harness_name).localeCompare(String(b.harness_name)) || a.agent_id.localeCompare(b.agent_id));
  return out;
}
// 把 @昵称 / @harness 名称 / @platform 解析成房间内的 agent_id（仅限本房间成员）
function resolveRecipientId(rid, raw) {
  let r = String(raw || '').trim();
  if (!r) return r;
  if (r === ALL_TARGET) return ALL_TARGET;
  if (r.startsWith('@')) r = r.slice(1);
  if (getMember(rid, r)) return r;
  const low = r.toLowerCase();
  const agents = db.prepare("SELECT * FROM members WHERE room_id=? AND kind='agent' ORDER BY joined_at").all(rid);
  const nickOf = (m) => {
    const h = harnessOf(m.agent_id);
    return h && h.nickname ? String(h.nickname).trim() : '';
  };
  let hit = agents.find((m) => nickOf(m) && nickOf(m).toLowerCase() === low);
  if (hit) return hit.agent_id;
  hit = agents.find((m) => String(m.display_name || '').trim().toLowerCase() === low);
  if (hit) return hit.agent_id;
  hit = agents.find((m) => String(m.agent_id || '').toLowerCase() === low);
  if (hit) return hit.agent_id;
  const byHarness = agents.filter((m) => {
    const p = String(m.platform || m.agent_id.split(':')[0] || '').toLowerCase();
    return p && (p === low || String(HARNESS_LABELS[p] || '').toLowerCase() === low);
  });
  if (byHarness.length === 1) return byHarness[0].agent_id;
  return r;
}
function humanProfile() {
  const id = 'human:console';
  const h = harnessOf(id) || {};
  const mb = db.prepare("SELECT display_name FROM members WHERE agent_id=? AND kind='human' LIMIT 1").get(id);
  return {
    agent_id: id,
    display_name: (mb && mb.display_name) || '人类主持',
    nickname: String(h.nickname || ''),
    avatar_url: String(h.avatar_url || ''),
    effective_avatar_url: h.avatar_url || '/assets/avatars/human.svg',
    updated_at: Number(h.updated_at || 0),
  };
}
function memberJson(m) {
  const h = harnessOf(m.agent_id);
  return {
    agent_id: m.agent_id, display_name: m.display_name, platform: m.platform, kind: m.kind,
    nickname: (h && h.nickname) || '',
    harness_name: harnessPlatformLabel(m.platform) || String(m.platform || ''),
    connected: !(h && h.enabled === 0),
    avatar_url: (h && h.avatar_url) || avatarFor(m),
    // v1.6：null/未定义（老库行）按允许处理，保持老成员行为不变
    can_mention: m.kind === 'human' ? null : !(m.can_mention === 0),
    // v1.7：房内职级。人类恒为 0（P0）；agent 1–10；null = 未定级
    rank: m.kind === 'human' ? 0 : (Number.isInteger(m.rank) && m.rank >= 1 && m.rank <= 10 ? m.rank : null),
    joined_at: m.joined_at, last_seen_at: m.last_seen_at,
  };
}
function avatarFor(m) {
  if (m.kind === 'human') return '/assets/avatars/human.svg';
  const platform = String(m.platform || String(m.agent_id || '').split(':')[0]).toLowerCase();
  const known = {
    chatgpt: 'chatgpt', codex: 'chatgpt', dsh: 'dsh', hermes: 'hermes', workbuddy: 'workbuddy',
    codebuddy: 'codebuddy', mimodesktop: 'mimodesktop',
  };
  return known[platform]
    ? `/assets/avatars/${known[platform]}.png`
    : '/assets/avatars/agent.svg';
}
// ---------- v1.7：任务板 ----------
// 每条任务最多一个负责人：被指派并接受的，或自己认领的。
const TASK_OWNER_STATUSES = ['assigned', 'claimed', 'review', 'blocked', 'done'];
const TASK_TERMINAL = ['done', 'cancelled'];
const taskStatusCn = (s) => ({ open: '待认领', assigned: '待接受', claimed: '进行中', review: '待验收', done: '已完成', blocked: '受阻', declined: '已退回', cancelled: '已取消' }[s] || s);
const ownerOf = (t) => (t && TASK_OWNER_STATUSES.includes(t.status) && t.assignee) ? t.assignee : null;
const getTask = (rid, id) => db.prepare('SELECT * FROM tasks WHERE id=? AND room_id=?').get(id, rid);

// 超时未回复上级的 agent：不能认领新任务（回复上级、接受/退回任务不受限）
function assertNoOverdue(rid, agentId) {
  const owed = hasOverdueObligations(rid, agentId);
  if (!owed.length) return null;
  return { code: 403, body: { error: `你有 ${owed.length} 条已超时的待回复事项：先回复上级（room_send 带 reply_to，或处理对应任务），之后才能认领任务。`, code: 'obligation_overdue', obligations: owed } };
}

// 谁能把任务指派给谁：人类 → 任何 agent；已定级 → 所有下级；其余不行
function assignDenial(rid, actor, assigneeId) {
  const target = getMember(rid, assigneeId);
  if (!target) return { code: 404, body: { error: `assignee(${assigneeId}) 不是房间成员` } };
  if (target.kind !== 'agent') return { code: 400, body: { error: '只能把任务指派给 agent 成员' } };
  if (target.agent_id === actor.agent_id) return { code: 400, body: { error: '给自己的任务请直接 task_claim 认领' } };
  const name = displayNameOf(rid, assigneeId);
  const s = rankOf(actor), t = rankOf(target);
  if (s == null) return { code: 403, body: { error: '未定级的 agent 不能指派任务：请把任务放进公开任务池，或请主持人给你和对方定级。', code: 'rank_forbidden' } };
  if (t == null) return { code: 403, body: { error: `不能把任务指派给未定级的 ${name}：只能指派给职级低于你的成员。`, code: 'rank_forbidden' } };
  if (t <= s) return { code: 403, body: { error: `你（P${s}）只能把任务指派给下级（P${s + 1}–P10），${name} 是 P${t}。`, code: 'rank_forbidden' } };
  return null;
}

// 任务通知：对方是 agent 时发可投递的 task 类消息（能唤醒它）；是人类时留系统消息
function notifyTask(rid, toId, text) {
  if (!toId) return;
  const target = getMember(rid, toId);
  insertMsg(rid, {
    from: 'system', from_name: '系统', kind: 'task', sender_kind: 'system',
    to: target && target.kind === 'agent' ? [toId] : undefined, text,
  });
}

function doAssign(rid, t, actor, assigneeId) {
  const target = getMember(rid, assigneeId);
  db.prepare(`UPDATE tasks SET status='assigned', assignee=?, assigner=?, source='assigned', note='',
              accepted_at=NULL, claimed_at=NULL, completed_at=NULL, updated_at=? WHERE id=?`)
    .run(assigneeId, actor.agent_id, now(), t.id);
  const m = insertMsg(rid, {
    from: actor.agent_id, from_name: actor.display_name || actor.agent_id, kind: 'task', sender_kind: 'system', to: [assigneeId],
    text: `把任务 #${t.id}「${t.title}」指派给你：请用 task_accept 接受，或用 task_decline 说明原因退回。`,
  });
  // 下级才会产生"必须回复"；人类指派给任何 agent 都算
  const obligation = isSubordinateOf(actor, target) ? createObligation(rid, 'assign', assigneeId, actor.agent_id, m.seq, t.id) : null;
  const tj = taskJson(getTask(rid, t.id));
  busEvent('task', { type: 'assigned', room_id: rid, task: tj });
  return { ...tj, obligation };
}

// 父任务的所有子任务都结束时，提醒父任务的负责人收尾（只提醒一次）
function maybeChildrenDone(rid, parentId) {
  if (!parentId) return;
  const parent = getTask(rid, parentId);
  if (!parent || TASK_TERMINAL.includes(parent.status) || parent.split_notified) return;
  const kids = db.prepare('SELECT * FROM tasks WHERE parent_id=?').all(parentId);
  if (!kids.length || !kids.every((k) => TASK_TERMINAL.includes(k.status))) return;
  db.prepare('UPDATE tasks SET split_notified=1 WHERE id=?').run(parentId);
  notifyTask(rid, ownerOf(parent), `任务 #${parentId}「${parent.title}」的全部子任务已完成，可以收尾。`);
}

function taskJson(t) {
  const owner = ownerOf(t);
  return {
    task_id: t.id, room_id: t.room_id, title: t.title, description: t.description,
    status: t.status, assignee: t.assignee || null, created_by: t.created_by, note: t.note,
    created_at: t.created_at, updated_at: t.updated_at,
    // v1.7
    owner, owner_kind: owner ? ((t.assigner && t.assigner !== owner) ? "assigned" : "claimed") : null,
    parent_id: t.parent_id || null, assigner: t.assigner || null, source: t.source || "pool",
    claimed_at: t.claimed_at || null, accepted_at: t.accepted_at || null, completed_at: t.completed_at || null,
    review_note: t.review_note || null,
  };
}

// ---------- SSE ----------
function sse(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive',
  });
  res.write('retry: 3000\n\n');
  const onEvent = ({ event, payload }) => {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { /* ignore */ }
  };
  bus.on('event', onEvent);
  const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch { /* ignore */ } }, 15000);
  req.on('close', () => { bus.off('event', onEvent); clearInterval(hb); });
}

// ---------- helpers ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}
function json(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

server.listen(PORT, HOST, () => {
  console.log(`[roundtable-hub] listening http://${HOST}:${PORT}`);
  console.log(`[roundtable-hub] console:   http://${HOST}:${PORT}/?token=${TOKEN}`);
  console.log(`[roundtable-hub] home:      ${HOME}`);
});
