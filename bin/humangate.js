#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');

const ROOT = path.join(__dirname, '..', 'public');
const HOME = process.env.HUMANGATE_HOME || path.join(os.homedir(), '.humangate');
const INBOX = path.join(HOME, 'inbox');
const OUTBOX = path.join(HOME, 'outbox');
const ARCHIVE = path.join(HOME, 'archive');
const BASE_PORT = Number(process.env.PORT || 8898);
const OPEN = process.env.NO_OPEN !== '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function ensureDirs() {
  [INBOX, OUTBOX, ARCHIVE].forEach(d => fs.mkdirSync(d, { recursive: true }));
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// 先写临时文件再 rename：进程中途被杀也不会留下半截 JSON。
function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    '.' + path.basename(file) + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  );
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

const ACTIONS = ['approved', 'changes', 'hold', 'clarify'];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function makeId(raw) {
  const ref = String(raw.ref || '').trim();
  if (ref) {
    return crypto.createHash('sha1').update('ref:' + ref).digest('hex').slice(0, 12);
  }
  const seed = String(raw.title || '') + '|' + String(raw.source || '');
  return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12);
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('卡片必须是一个 JSON 对象');
  }
  const title = String(raw.title || '').trim();
  if (!title) throw new Error('缺少 title —— 一张卡至少要说清"要人干什么"');

  let steps = [];
  if (Array.isArray(raw.steps)) steps = raw.steps.map(s => String(s).trim()).filter(Boolean);
  else if (typeof raw.steps === 'string') steps = [raw.steps.trim()].filter(Boolean);
  else if (raw.next) steps = [String(raw.next).trim()];

  return {
    id: makeId(raw),
    title,
    why: String(raw.why || raw.reason || raw.progress || '').trim(),
    steps,
    detail: String(raw.detail || '').trim(),
    priority: /^P[012]$/.test(raw.priority) ? raw.priority : 'P1',
    cost: String(raw.cost || '30 秒').trim(),
    tag: String(raw.tag || raw.kind || 'task').trim(),
    ref: String(raw.ref || '').trim(),
    source: String(raw.source || 'manual').trim(),
    created_at: new Date().toISOString()
  };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { buf += d; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', reject);
  });
}

async function cmdAdd(argv) {
  ensureDirs();
  let text = '';
  const fi = argv.indexOf('--file');
  if (fi >= 0) {
    const p = argv[fi + 1];
    if (!p) throw new Error('--file 后面要跟路径');
    text = fs.readFileSync(p, 'utf8');
  } else if (!process.stdin.isTTY) {
    text = await readStdin();
  } else {
    throw new Error('用法：echo \'{"title":"..."}\' | humangate add\n      humangate add --file card.json');
  }

  text = text.trim();
  if (!text) throw new Error('收到空内容');

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error('不是合法 JSON：' + e.message);
  }

  const card = normalize(raw);
  const file = path.join(INBOX, card.id + '.json');
  const existed = fs.existsSync(file);
  fs.writeFileSync(file, JSON.stringify(card, null, 2) + '\n', 'utf8');

  const count = fs.readdirSync(INBOX).filter(f => f.endsWith('.json')).length;
  console.log('');
  console.log((existed ? '  ~ 已更新 ' : '  + 已投递 ') + card.id);
  console.log('    ' + card.priority + '  ' + card.title);
  console.log('    收件箱共 ' + count + ' 张');
  console.log('');
}

async function cmdImport(argv) {
  const i = argv.indexOf('--agentbus');
  if (i < 0) {
    throw new Error('用法：humangate import --agentbus <AgentBus 目录>');
  }
  const dir = argv[i + 1];
  if (!dir) throw new Error('--agentbus 后面要跟路径');

  const { importAgentBus } = require('../adapters/agentbus');
  const cards = importAgentBus(dir);
  if (!cards.length) {
    console.log('\n  没找到可导入的任务。\n');
    return;
  }

  ensureDirs();
  let added = 0;
  let updated = 0;
  for (const raw of cards) {
    const card = normalize(raw);
    const file = path.join(INBOX, card.id + '.json');
    const existed = fs.existsSync(file);
    fs.writeFileSync(file, JSON.stringify(card, null, 2) + '\n', 'utf8');
    if (existed) updated++; else added++;
  }

  console.log('');
  console.log('  从 AgentBus 导入 ' + cards.length + ' 张');
  console.log('  新增 ' + added + ' · 更新 ' + updated);
  console.log('');
}

const WAIT_USAGE = `
  用法：humangate wait --ref <ref> [--timeout <秒>] [--json]
        humangate wait --id <id>  [--timeout <秒>] [--json]

  投完卡后原地等裁决落盘。默认等 1800 秒，--timeout 0 表示一直等。
  默认打印一行摘要；--json 打印 outbox 原样 JSON。
  超时退出码 2，Ctrl+C 退出码 130。
`;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseWaitArgs(argv) {
  const out = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ref') out.ref = argv[++i];
    else if (a === '--id') out.id = argv[++i];
    else if (a === '--timeout') out.timeout = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error('不认识的参数：' + a);
  }
  return out;
}

async function cmdWait(argv) {
  const args = parseWaitArgs(argv);
  if (args.help) {
    console.log(WAIT_USAGE);
    return;
  }

  let id;
  if (typeof args.id === 'string' && args.id) id = args.id;
  else if (typeof args.ref === 'string' && args.ref.trim()) id = makeId({ ref: args.ref.trim() });
  else throw new Error('缺少 --ref 或 --id\n' + WAIT_USAGE);

  if (!ID_RE.test(id)) throw new Error('id 不合法：' + id);

  const timeout = args.timeout === undefined ? 1800 : Number(args.timeout);
  if (!Number.isInteger(timeout) || timeout < 0) {
    throw new Error('--timeout 必须是非负整数（秒），0 表示一直等');
  }

  const startedAt = new Date().toISOString();
  const deadline = timeout > 0 ? Date.now() + timeout * 1000 : Infinity;
  const inboxFile = path.join(INBOX, id + '.json');
  const outboxFile = path.join(OUTBOX, id + '.json');

  // Ctrl+C 干净退出，不留子进程。
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));

  for (;;) {
    let raw = null;
    try { raw = fs.readFileSync(outboxFile, 'utf8'); } catch (e) { raw = null; }

    if (raw !== null) {
      let outbox = null;
      try { outbox = JSON.parse(raw); } catch (e) { outbox = null; }
      if (outbox && outbox.decided_at) {
        // 基线 = 这张卡本次投递的创建时间。卡还在 inbox 用 inbox 的；
        // 已被归档用 outbox 里随裁决保存的原卡；都没有才退回 wait 启动时间。
        // 这样同一 ref 重新投递后，上一次的旧裁决不会被立刻当成新结果。
        let baseline = null;
        try {
          const card = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
          baseline = card.created_at || null;
        } catch (e) {}
        if (!baseline && outbox.card && outbox.card.created_at) baseline = outbox.card.created_at;
        if (!baseline) baseline = startedAt;

        // 用 >=：同一毫秒内落盘的裁决也算数；旧投递的裁决会被新的 created_at 挡掉。
        if (String(outbox.decided_at) >= String(baseline)) {
          if (args.json) {
            process.stdout.write(raw.endsWith('\n') ? raw : raw + '\n');
          } else {
            const title = (outbox.card && outbox.card.title) || '';
            const note = outbox.note || '';
            console.log(outbox.action + (title ? ' · ' + title : '') + (note ? ' · ' + note : ''));
          }
          return;
        }
      }
    }

    if (Date.now() >= deadline) {
      process.stderr.write('没等到裁决（' + timeout + ' 秒超时，id ' + id + '）\n');
      process.exitCode = 2;
      return;
    }

    const ms = deadline === Infinity ? 400 : Math.min(400, Math.max(50, deadline - Date.now()));
    await sleep(ms);
  }
}

function listInbox() {
  ensureDirs();
  const rank = { P0: 0, P1: 1, P2: 2 };
  return fs.readdirSync(INBOX)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(INBOX, f), 'utf8')); }
      catch (e) { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => {
      const pa = rank[a.priority] === undefined ? 9 : rank[a.priority];
      const pb = rank[b.priority] === undefined ? 9 : rank[b.priority];
      if (pa !== pb) return pa - pb;
      return String(a.created_at).localeCompare(String(b.created_at));
    });
}

function handleDecide(body) {
  ensureDirs();
  const { id, action, note } = body || {};
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw httpError(400, 'id 不合法');
  }
  if (!ACTIONS.includes(action)) {
    throw httpError(400, 'action 只能是 ' + ACTIONS.join(' / '));
  }

  const src = path.join(INBOX, id + '.json');
  const dst = path.join(OUTBOX, id + '.json');

  // 卡不在收件箱：要么从没投过（400），要么已经被裁决并归档（409）。
  if (!fs.existsSync(src)) {
    if (fs.existsSync(dst)) throw httpError(409, '这张卡已经被裁决过了');
    throw httpError(400, '收件箱里没有这张卡');
  }

  let card;
  try {
    card = JSON.parse(fs.readFileSync(src, 'utf8'));
  } catch (e) {
    throw httpError(400, '卡片文件不是合法 JSON');
  }

  const result = {
    id,
    action,
    note: String(note || ''),
    decided_at: new Date().toISOString(),
    card
  };
  // 只有 outbox 真正落盘成功，才允许回 ok 并归档。
  writeJsonAtomic(dst, result);
  fs.renameSync(src, path.join(ARCHIVE, id + '.json'));
  return { ok: true, id, action };
}

function serve(req, res) {
  // 任何一处抛错都不能带走整个服务进程。
  try {
    route(req, res);
  } catch (e) {
    try {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('500 ' + e.message);
    } catch (_) {}
  }
}

function route(req, res) {
  const url = (req.url || '/').split('?')[0];

  if (url === '/api/cards') {
    const cards = listInbox();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(cards));
  }

  if (url === '/api/decide' && req.method === 'POST') {
    let buf = '';
    req.setEncoding('utf8');
    req.on('data', d => { buf += d; });
    req.on('end', () => {
      try {
        const out = handleDecide(JSON.parse(buf || '{}'));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(e.status || 400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  let p;
  try {
    p = decodeURIComponent(url);
  } catch (e) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('400 请求路径编码不合法');
  }
  if (p === '/') p = '/index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('403');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('404 ' + p);
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(data);
  });
}

function openBrowser(url) {
  if (!OPEN) return;
  const cmd =
    process.platform === 'darwin' ? `open "${url}"` :
    process.platform === 'win32' ? `start "" "${url}"` :
    `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function listen(port, tries) {
  const server = http.createServer(serve);
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && tries > 0) return listen(port + 1, tries - 1);
    console.error('启动失败：' + e.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    const n = listInbox().length;
    console.log('');
    console.log('  HumanGate 已启动');
    console.log('  ' + url);
    console.log('  收件箱 ' + n + ' 张 · ' + INBOX);
    console.log('');
    console.log('  Ctrl+C 停止');
    console.log('');
    openBrowser(url);
  });
  process.on('SIGINT', () => server.close(() => process.exit(0)));
}

const cmd = process.argv[2];

if (cmd === 'add') {
  cmdAdd(process.argv.slice(3)).catch(e => {
    console.error('\n  投递失败：' + e.message + '\n');
    process.exit(1);
  });
} else if (cmd === 'import') {
  cmdImport(process.argv.slice(3)).catch(e => {
    console.error('\n  导入失败：' + e.message + '\n');
    process.exit(1);
  });
} else if (cmd === 'wait') {
  cmdWait(process.argv.slice(3)).catch(e => {
    console.error('\n  等待失败：' + e.message + '\n');
    process.exit(1);
  });
} else if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
  console.log(`
  humangate              启动本地服务并打开浏览器
  humangate add          从 stdin 收一张卡
  humangate add --file   从文件收一张卡
  humangate wait         等一张卡的裁决：--ref <ref> 或 --id <id>
  humangate import       从 AgentBus 导入：--agentbus <目录>
  humangate inbox        列出现在收件箱里的卡

  卡片格式见 PROTOCOL.md
`);
} else if (cmd === 'inbox') {
  const cards = listInbox();
  if (!cards.length) console.log('\n  收件箱是空的。\n');
  else {
    console.log('');
    cards.forEach(c => console.log('  ' + c.priority + '  ' + c.id + '  ' + c.title));
    console.log('');
  }
} else {
  listen(BASE_PORT, 20);
}
