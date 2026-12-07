# HumanGate

**The review queue for your AI agents.**

Your agents ship work. You still have to say yes.

HumanGate turns that "yes" into a keyboard ritual: one card at a time, four keys,
nothing lost.

`v0.1` · single file · zero dependencies · local-first

![HumanGate — one card at a time](docs/screenshot.png)

## The problem

You run three agents in parallel. By evening you have four PRs you never read,
two plans waiting for approval, a migration that needs a maintenance window, and
six things marked "done" that you don't trust.

They live in Slack, in GitHub, in a `TODO.md`, in three chat windows. Nothing
tells you **what actually needs a human right now**.

So you either rubber-stamp everything, or you review nothing.

> Every agent product ships a dashboard. Dashboards are where work goes to die.
> Ship a queue instead.

## Four keys, not three

Most review tools assume every item is decidable. In reality 30–40% aren't — the
agent didn't give you enough to decide. Forcing a yes/no there is how bad merges
happen.

| Key | Action | What it does |
|---|---|---|
| `Enter` | **Approve** | Ship it. |
| `X` | **Send back** | Needs changes. |
| `H` | **Hold** | Not today. |
| `C` | **Can't judge** | You write one line about what's missing. It becomes the agent's next task. |

`C` is the point. Skip is not drop — `↓` moves on without deciding, and the card
stays in the queue.

## Try it

```bash
git clone https://github.com/sotarylen/humangate
cd humangate
npm start
```

It opens `http://127.0.0.1:8898/`. No build, no dependencies, no account.

First run shows 12 demo cards. Once you feed it real ones, the demo disappears.
Want the demo back? Open `http://127.0.0.1:8898/?demo=1`.

## Feed it your own agents

One card is just JSON:

```bash
echo '{"title":"Rotate JWT expiry to 2h","why":"All users get logged out once.",
       "steps":["Accept the re-login","Confirm rollback is ready"],
       "priority":"P0","ref":"jwt-ttl"}' | humangate add
```

Same `ref` twice? It updates instead of duplicating.

Then wait for the verdict instead of polling the folder yourself:

```bash
humangate wait --ref jwt-ttl          # blocks until a human decides
# approved · Rotate JWT expiry to 2h
```

A whole backlog:

```bash
humangate import --agentbus ~/path/to/your/agentbus
```

That reads an AgentBus `tasks.md` and turns every entry into a card. See
[PROTOCOL.md](PROTOCOL.md) for the full field list and a Claude Code snippet.

**The one rule:** a card is written for a human, not for an agent. If the body is
all tool names and commit hashes, you'll press `C` — and that's a signal the agent
should write better cards, not that you failed to read them.

## Design principles

1. **One card at a time.** A list of 40 makes you skim. A single card makes you decide.
2. **Every card states its cost.** "≈ 30 sec" vs "needs a meeting" — budget attention before reading.
3. **Agent text is folded away.** Technical detail is one click down.
4. **Keyboard only**, including the modal: `Enter` submits, `Shift+Enter` breaks a line, IME composition is respected.

## Status

`v0.1`. Local `~/.humangate/inbox/`, decisions written to `outbox/`, cards archived
after review. Single-user, single-machine, on purpose.

Roadmap:

- [x] **M0** — the interaction: one card, four states, full keyboard
- [x] **M1** — `add` + `import --agentbus`, decisions written back
- [x] **M1.5** — `wait` to collect the verdict; decisions survive a dead server (retry queue, 409, atomic writes)
- [ ] **M2** — ledger view, search, recovery of parked cards
- [ ] **M3** — adapters for more agent frameworks

## 中文

**HumanGate 是一个"人审 agent"的收件箱。**

agent 干完活，总得有人说"行"。这个"行"现在散在 Slack、GitHub、聊天窗口和
一个 `TODO.md` 里，没有一个地方告诉你：此刻真正需要人拍板的是哪一件。

HumanGate 把它收成一条队列：一次一张卡，四个键解决。

`Enter` 通过 · `X` 退回 · `H` 搁着 · `C` 看不懂

第四态是核心。大部分审批工具假设"每一条都能判断"，但现实里三到四成的卡你当场
判断不了——因为 agent 没说清。逼你二选一，就是坏决策的开始。`C` 让你写一句
"卡在哪"，这句话直接变成 agent 下一轮的任务。

```bash
npm start                                   # 起服务并打开浏览器
echo '{"title":"..."}' | humangate add      # 投一张卡
humangate wait --ref jwt-ttl                # 投完原地等裁决，不用自己轮询
humangate import --agentbus ~/path/to/bus   # 导入一整个待办账本
```

`wait` 默认等 1800 秒，裁决落盘后打印一行并退出 0；`--json` 给结构化结果，
超时退出码 2，`--timeout 0` 一直等。页面送达失败会把裁决留在本地队列里，
服务恢复后自动补发——**裁决不会因为服务挂了而丢**。

## License

MIT
