'use strict';

const fs = require('fs');
const path = require('path');

const PRI_RANK = { P0: 0, P1: 1, P2: 2 };
const STATUS_RANK = { doing: 0, verify: 1, blocked: 2, todo: 3 };

function parseTasks(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const out = [];
  let cur = null;

  for (const line of lines) {
    const start = line.match(/^-\s+id:\s*(.+?)\s*$/);
    if (start) {
      if (cur) out.push(cur);
      cur = { id: start[1] };
      continue;
    }
    if (!cur) continue;

    const field = line.match(/^\s{2,}([a-z_]+):\s*(.*)$/);
    if (field) {
      cur[field[1]] = field[2].trim();
      continue;
    }
    if (/^\S/.test(line)) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out.filter(t => t.id && t.title);
}

function toCard(t) {
  const steps = [];
  if (t.next) steps.push(t.next.replace(/^~~.*?~~\s*/, '').trim());
  if (t.card) steps.push('看卡片 ' + t.card + ' 的细节');

  const why = t.progress
    ? t.progress
    : (t.status === 'blocked' ? '这条卡在等外部条件，需要你拍板或推动。' : '');

  return {
    title: t.title,
    why: why,
    steps: steps,
    detail: [
      t.project ? '项目：' + t.project : '',
      t.status ? '状态：' + t.status : '',
      t.card ? '卡片：' + t.card : '',
      t.age ? '连续第 ' + t.age + ' 期未清' : '',
      t.updated ? '更新于 ' + t.updated : ''
    ].filter(Boolean).join('\n'),
    priority: PRI_RANK[t.pri] !== undefined ? t.pri : 'P1',
    cost: t.pri === 'P0' ? '需开会' : '2 分钟',
    tag: t.project || 'task',
    ref: 'agentbus:' + t.id,
    source: 'agentbus'
  };
}

function importAgentBus(dir) {
  const tasksFile = path.join(dir, 'tasks.md');
  if (!fs.existsSync(tasksFile)) {
    throw new Error('找不到 ' + tasksFile + '，确认路径是不是 AgentBus 根目录');
  }
  const tasks = parseTasks(tasksFile);
  const cards = tasks.map(toCard);

  cards.sort((a, b) => {
    const pa = PRI_RANK[a.priority] - PRI_RANK[b.priority];
    if (pa !== 0) return pa;
    return 0;
  });
  return cards;
}

module.exports = { importAgentBus, parseTasks, toCard };
