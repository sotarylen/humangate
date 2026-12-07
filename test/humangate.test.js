'use strict';

// 零依赖测试：只用 node:test 和内置模块。
// 每个用例都跑在临时 HUMANGATE_HOME + 随机端口上，绝不碰真实的 ~/.humangate。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const BIN = path.join(__dirname, '..', 'bin', 'humangate.js');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'humangate-test-'));
}

function makeId(ref) {
  return crypto.createHash('sha1').update('ref:' + ref).digest('hex').slice(0, 12);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = payload
      ? { 'content-type': 'application/json', 'content-length': payload.length }
      : {};
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers },
      res => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', d => { buf += d; });
        res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function runAdd(home, card) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [BIN, 'add'], {
      env: { ...process.env, HUMANGATE_HOME: home }
    });
    let out = '';
    let err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => {
      if (code === 0) resolve(out);
      else reject(new Error('add 失败（' + code + '）：' + err));
    });
    p.stdin.end(JSON.stringify(card));
  });
}

function startWait(home, args) {
  const p = spawn(process.execPath, [BIN, 'wait'].concat(args), {
    env: { ...process.env, HUMANGATE_HOME: home }
  });
  let out = '';
  let err = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { err += d; });
  const done = new Promise(resolve => p.on('close', code => resolve({ code, out, err })));
  return { proc: p, done };
}

async function startServer(home) {
  const port = await freePort();
  const p = spawn(process.execPath, [BIN], {
    env: { ...process.env, HUMANGATE_HOME: home, PORT: String(port), NO_OPEN: '1' }
  });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', d => { stdout += d; });
  p.stderr.on('data', d => { stderr += d; });

  const actualPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('服务没有在 5 秒内启动：\n' + stdout + stderr));
    }, 5000);
    p.stdout.on('data', () => {
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    p.on('exit', code => {
      clearTimeout(timer);
      reject(new Error('服务提前退出（' + code + '）：\n' + stderr));
    });
  });

  return {
    port: actualPort,
    proc: p,
    stderr: () => stderr,
    stop: () => new Promise(resolve => {
      if (p.exitCode !== null) return resolve();
      p.once('exit', () => resolve());
      p.kill('SIGTERM');
    })
  };
}

function cleanup(home, server) {
  return async () => {
    if (server) await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  };
}

test('add 之后 wait 能拿到裁决（--json 输出 outbox 原样 JSON）', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  await runAdd(home, { title: '改 JWT 过期时间', ref: 'wait-ok', priority: 'P0' });
  const id = makeId('wait-ok');

  const wait = startWait(home, ['--ref', 'wait-ok', '--timeout', '15', '--json']);
  t.after(() => { if (wait.proc.exitCode === null) wait.proc.kill('SIGKILL'); });

  await sleep(300);
  const res = await request(server.port, 'POST', '/api/decide', {
    id, action: 'approved', note: '可以发'
  });
  assert.equal(res.status, 200, res.body);

  const { code, out, err } = await wait.done;
  assert.equal(code, 0, err);
  const decision = JSON.parse(out);
  assert.equal(decision.action, 'approved');
  assert.equal(decision.note, '可以发');
  assert.equal(decision.card.title, '改 JWT 过期时间');
});

test('wait 默认输出一行摘要，也支持 --id', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  await runAdd(home, { title: '一行摘要', ref: 'wait-line' });
  const id = makeId('wait-line');

  const wait = startWait(home, ['--id', id, '--timeout', '15']);
  t.after(() => { if (wait.proc.exitCode === null) wait.proc.kill('SIGKILL'); });

  await sleep(300);
  await request(server.port, 'POST', '/api/decide', {
    id, action: 'clarify', note: '缺回滚方案'
  });

  const { code, out, err } = await wait.done;
  assert.equal(code, 0, err);
  assert.equal(out.trim(), 'clarify · 一行摘要 · 缺回滚方案');
});

test('畸形 URL 返回 400，服务进程不退出', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  const bad = await request(server.port, 'GET', '/%E0%A4%A');
  assert.equal(bad.status, 400);

  const stillAlive = await request(server.port, 'GET', '/api/cards');
  assert.equal(stillAlive.status, 200);
  assert.equal(server.proc.exitCode, null);
});

test('不存在的 id 被拒，不写 outbox', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  const id = 'deadbeef0000';
  const res = await request(server.port, 'POST', '/api/decide', {
    id, action: 'approved'
  });
  assert.equal(res.status, 400);
  assert.equal(fs.existsSync(path.join(home, 'outbox', id + '.json')), false);
});

test('非法 action 被拒，卡片留在收件箱', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  await runAdd(home, { title: '非法动作', ref: 'bad-action' });
  const id = makeId('bad-action');

  const res = await request(server.port, 'POST', '/api/decide', {
    id, action: 'maybe'
  });
  assert.equal(res.status, 400);
  assert.equal(fs.existsSync(path.join(home, 'inbox', id + '.json')), true);
  assert.equal(fs.existsSync(path.join(home, 'outbox', id + '.json')), false);
});

test('重复裁决返回 409，不覆盖原结果；重新投递后允许覆盖', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  await runAdd(home, { title: '重复裁决', ref: 'dup' });
  const id = makeId('dup');
  const outboxFile = path.join(home, 'outbox', id + '.json');

  const first = await request(server.port, 'POST', '/api/decide', {
    id, action: 'approved', note: '第一次'
  });
  assert.equal(first.status, 200, first.body);

  const second = await request(server.port, 'POST', '/api/decide', {
    id, action: 'changes', note: '第二次'
  });
  assert.equal(second.status, 409, second.body);

  let saved = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
  assert.equal(saved.action, 'approved');
  assert.equal(saved.note, '第一次');

  // 同一个 ref 重新投递：inbox 里又有这张卡，允许覆盖。
  await sleep(10);
  await runAdd(home, { title: '重复裁决', ref: 'dup' });
  const third = await request(server.port, 'POST', '/api/decide', {
    id, action: 'changes', note: '重新投递后'
  });
  assert.equal(third.status, 200, third.body);

  saved = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
  assert.equal(saved.action, 'changes');
  assert.equal(saved.note, '重新投递后');
});

test('重新投递后 wait 不会立刻返回上一次的旧裁决', async t => {
  const home = tmpHome();
  const server = await startServer(home);
  t.after(cleanup(home, server));

  await runAdd(home, { title: '旧裁决', ref: 'stale' });
  const id = makeId('stale');
  const first = await request(server.port, 'POST', '/api/decide', {
    id, action: 'approved', note: '旧的'
  });
  assert.equal(first.status, 200, first.body);

  await sleep(20);
  await runAdd(home, { title: '旧裁决', ref: 'stale' });

  const wait = startWait(home, ['--ref', 'stale', '--timeout', '10', '--json']);
  t.after(() => { if (wait.proc.exitCode === null) wait.proc.kill('SIGKILL'); });

  await sleep(1000);
  assert.equal(wait.proc.exitCode, null, '旧 outbox 不应该让 wait 提前退出');

  const fresh = await request(server.port, 'POST', '/api/decide', {
    id, action: 'hold', note: '新的'
  });
  assert.equal(fresh.status, 200, fresh.body);

  const { code, out, err } = await wait.done;
  assert.equal(code, 0, err);
  const decision = JSON.parse(out);
  assert.equal(decision.action, 'hold');
  assert.equal(decision.note, '新的');
});

test('超时退出码非 0，并明确说没等到裁决', async t => {
  const home = tmpHome();
  t.after(cleanup(home, null));

  await runAdd(home, { title: '等不到', ref: 'timeout' });

  const wait = startWait(home, ['--ref', 'timeout', '--timeout', '1']);
  const { code, err } = await wait.done;
  assert.notEqual(code, 0);
  assert.match(err, /没等到裁决/);
});
