'use strict';

// 用 vm + 极简 DOM/localStorage 桩跑 public/index.html 里的真实脚本，
// 验证「裁决不丢」的队列逻辑。零依赖，不碰真实浏览器和 ~/.humangate。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const SCRIPT = HTML.match(/<script>([\s\S]*)<\/script>/)[1];

function makeEl() {
  return {
    style: {}, innerHTML: '', textContent: '', hidden: false, value: '',
    scrollTop: 0, onclick: null,
    focus() {}, addEventListener() {}
  };
}

// 每个上下文模拟一次页面加载；store 在多次 boot 之间共享，等于 localStorage 持久化。
function boot(store, fetchImpl) {
  const els = {};
  const document = {
    getElementById(id) { if (!els[id]) els[id] = makeEl(); return els[id]; },
    addEventListener() {}
  };
  const localStorage = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; }
  };
  const ctx = {
    document, localStorage,
    location: { protocol: 'http:', search: '' },
    console, JSON, Math, Date, Object, Array, String, Number, Boolean, Error, Promise,
    parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent,
    fetch: fetchImpl,
    // 让 flushPending 的链式补发能真正跑起来
    setTimeout(fn) { if (typeof fn === 'function') setImmediate(fn); return 0; },
    setInterval() { return 0; },
    clearTimeout() {}, clearInterval() {}
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SCRIPT, ctx);
  return { ctx, els };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() {
  for (let i = 0; i < 20; i++) await tick();
}
const fail = () => Promise.reject(new Error('server down'));
const emptyCards = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });

test('POST 失败：显示提示条、裁决进待发送队列、刷新后仍在', async () => {
  const store = {};
  let { ctx, els } = boot(store, emptyCards);
  await tick();

  ctx.isDemo = false;
  ctx.decisions = ctx.readDecisions();
  ctx.CARDS = [{ id: 'real1', title: '真实卡' }];
  ctx.fetch = fail;
  ctx.enqueue({ key: 'k1', id: 'real1', action: 'approved', note: '' });

  assert.equal(ctx.readPending().length, 1);
  assert.equal(els.notice.hidden, false);
  assert.match(els.notice.textContent, /没送达/);

  ctx.flushPending();
  await tick();
  assert.equal(ctx.readPending().length, 1, '服务没恢复前不能丢');

  // 模拟刷新：同一份 localStorage，服务仍挂
  ({ ctx, els } = boot(store, fail));
  await tick();
  assert.equal(ctx.readPending().length, 1, '刷新后待发送队列还在');
  assert.equal(els.notice.hidden, false, '刷新后仍提示');
  assert.match(els.notice.textContent, /没送达/);
});

test('服务恢复后自动补发成功，队列清空、提示消失；409 也出队', async () => {
  const store = {};
  let { ctx, els } = boot(store, emptyCards);
  await tick();

  ctx.isDemo = false;
  ctx.decisions = ctx.readDecisions();
  ctx.CARDS = [{ id: 'real1', title: '真实卡' }];

  ctx.fetch = fail;
  ctx.enqueue({ key: 'k1', id: 'real1', action: 'approved', note: '' });
  ctx.flushPending();
  await tick();
  assert.equal(ctx.readPending().length, 1);

  // 服务恢复
  ctx.fetch = () => Promise.resolve({ ok: true, status: 200 });
  ctx.flushPending();
  await tick();
  assert.equal(ctx.readPending().length, 0, '恢复后应清空队列');
  assert.equal(els.notice.hidden, true, '补发成功后提示消失');

  // 409：卡已被别处裁决，视为已送达
  ctx.enqueue({ key: 'k2', id: 'real1', action: 'changes', note: '' });
  ctx.fetch = () => Promise.resolve({ ok: false, status: 409 });
  ctx.flushPending();
  await tick();
  assert.equal(ctx.readPending().length, 0, '409 应出队');

  // 500：留在队列里等下一轮，不能当成功丢掉
  ctx.enqueue({ key: 'k3', id: 'real1', action: 'hold', note: '' });
  ctx.fetch = () => Promise.resolve({ ok: false, status: 500 });
  ctx.flushPending();
  await tick();
  assert.equal(ctx.readPending().length, 1, '500 应保留待重试');
});

test('队头 4xx 出队并记 dead-letter，后续项继续补发', async () => {
  const store = {};
  const { ctx, els } = boot(store, emptyCards);
  await tick();

  ctx.isDemo = false;
  ctx.decisions = ctx.readDecisions();
  ctx.CARDS = [{ id: 'a' }, { id: 'b' }];
  ctx.enqueue({ key: 'k1', id: 'a', action: 'approved', note: '' });
  ctx.enqueue({ key: 'k2', id: 'b', action: 'changes', note: '改完再投' });

  const calls = [];
  ctx.fetch = (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body.id);
    // 队头 400（终态），第二项正常送达
    return body.id === 'a'
      ? Promise.resolve({ ok: false, status: 400 })
      : Promise.resolve({ ok: true, status: 200 });
  };

  ctx.flushPending();
  await settle();

  assert.deepEqual(calls, ['a', 'b'], '队头 400 后应继续补发后面的项');
  assert.equal(ctx.readPending().length, 0, '400 应出队');
  const failed = ctx.readFailed();
  assert.equal(failed.length, 1, '400 应记进 dead-letter');
  assert.equal(failed[0].id, 'a');
  assert.equal(failed[0].status, 400);
  assert.equal(els.notice.hidden, false);
  assert.match(els.notice.textContent, /已跳过/, '提示条要说明已跳过，不能静默丢');
});

test('进度只算当前队列；demo 用独立存储，不污染真实进度', async () => {
  const store = {};
  const { ctx } = boot(store, emptyCards);
  await tick();

  // 真实队列里混进一条旧 demo 裁决，不应计入进度
  ctx.isDemo = false;
  ctx.CARDS = [{ id: 'a' }, { id: 'b' }];
  ctx.decisions = { a: { action: 'approved' }, jwt: { action: 'approved' } };
  assert.equal(ctx.doneCount(), 1, '只算当前队列里的卡');

  // demo 模式读独立 key，不读真实裁决
  store['humangate.v1'] = JSON.stringify({ a: { action: 'approved' } });
  ctx.isDemo = true;
  ctx.decisions = ctx.readDecisions();
  assert.deepEqual(ctx.decisions, {}, 'demo 不读真实裁决');

  ctx.decisions = { demo1: { action: 'hold' } };
  ctx.save();
  assert.ok(store['humangate.demo.v1'], 'demo 写独立 key');
  assert.equal(JSON.parse(store['humangate.v1']).a.action, 'approved', '真实 key 不被 demo 覆盖');
});
