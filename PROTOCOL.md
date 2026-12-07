# 卡片协议

一张卡就是一段 JSON。没有 SDK，没有依赖，没有账号。

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `title` | ✅ | 一句话说清"要人干什么"。不要写工具名、版本号、文件名 |
| `why` | 建议 | 为什么这件事停在人这里。**这一句决定人能不能在 10 秒内判断** |
| `steps` | 建议 | 要人做的具体动作，数组。没有就别怪人点"看不懂" |
| `detail` | 可选 | 技术细节。界面上默认折叠，人需要时才展开 |
| `priority` | 可选 | `P0` / `P1` / `P2`，默认 `P1` |
| `cost` | 可选 | 预计耗时：`30 秒` / `2 分钟` / `需开会`。默认 `30 秒` |
| `tag` | 可选 | 分类，如 `backend` / `ops` / `docs`。默认 `task` |
| `ref` | 可选 | 稳定标识。**同一个 ref 重复投递会覆盖，不会重复入队** |
| `source` | 可选 | 谁投的：`claude-code` / `workbuddy` / `agentbus` / 任意 |

`id` 由 `ref` 自动生成，不用自己填。

## 投递

```bash
# 1. 管道
echo '{"title":"..."}' | humangate add

# 2. 文件
humangate add --file card.json

# 3. 直接扔文件
cp card.json ~/.humangate/inbox/
```

三种都落到同一个地方：`~/.humangate/inbox/<id>.json`。**落盘即入队。**

## 写回

人裁决之后，结果写到 `~/.humangate/outbox/<id>.json`，卡片本身移到 `archive/`：

```json
{
  "id": "b16f38daf629",
  "action": "approved",
  "note": "",
  "decided_at": "2026-12-07T01:49:04.649Z",
  "card": { "...原卡..." }
}
```

`action` 四种：`approved` / `changes` / `hold` / `clarify`。

`clarify` 的 `note` 是人写的"卡在哪"——**这句话就是 agent 下一轮的任务描述**。

## 取回裁决：`humangate wait`

投完卡，agent 原地等，不用自己轮询目录：

```bash
# 默认等 1800 秒，裁决落盘后打印一行摘要并退出 0
humangate wait --ref jwt-ttl-2h
# approved · 把生产环境 JWT 过期时间从 7 天改成 2 小时 · 可以发

# 要结构化结果就 --json，原样输出 outbox JSON
humangate wait --ref jwt-ttl-2h --json

# 也可以按 id 等
humangate wait --id b16f38daf629

# --timeout 0 表示一直等
humangate wait --ref jwt-ttl-2h --timeout 0
```

规则：

- **只认这张卡本次投递之后的裁决。** 同一个 `ref` 重新投递后，上一次的旧 outbox 不会被立刻当成新结果。
- **只读文件**，服务开没开都能等，每 400ms 查一次。
- 退出码：`0` 拿到裁决 · `2` 超时（stderr 会写"没等到裁决"）· `130` Ctrl+C。

## 示例：Claude Code 投一张卡

在 `CLAUDE.md` 或 hook 里加一段：

```bash
cat <<EOF | humangate add
{
  "title": "把 JWT 过期时间改成 2 小时",
  "why": "改完所有用户会被踢下线一次，凌晨发还是白天发要你定。",
  "steps": ["确认能否接受全员重登", "确认回滚开关已就绪"],
  "priority": "P0",
  "cost": "30 秒",
  "source": "claude-code",
  "ref": "jwt-ttl-2h"
}
EOF
```

## 示例：Claude Code 收尾 —— 投卡、等裁决、按结果继续

闭环的完整写法：投完就停在这里，拿到裁决再决定下一步。

```bash
REF="jwt-ttl-2h"

cat <<EOF | humangate add
{
  "title": "把生产环境 JWT 过期时间改成 2 小时",
  "why": "改完所有用户会被踢下线一次，凌晨发还是白天发要你定。",
  "steps": ["确认能否接受全员重登", "确认回滚开关已就绪"],
  "priority": "P0",
  "ref": "$REF",
  "source": "claude-code"
}
EOF

# 原地等。人裁决后这里才会返回。
DECISION=$(humangate wait --ref "$REF" --timeout 1800 --json)
ACTION=$(printf '%s' "$DECISION" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).action))')

case "$ACTION" in
  approved) echo "批准了，继续往下做" ;;
  changes)  echo "退回了，按 note 改完再投一次" ;;
  hold)     echo "今天不做，停手" ;;
  clarify)  echo "人看不懂，按 note 补信息后再投" ;;
esac
```

超时退出码是 `2`，此时 `$DECISION` 为空——按"没等到裁决"处理，别当成 approved。

`clarify` 时把 `note` 当下一轮任务描述用：

```bash
NOTE=$(printf '%s' "$DECISION" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).note||""))')
echo "人卡在：$NOTE"
```

## 示例：从 AgentBus 映射

`board/*.md` 有 frontmatter，字段可以直接对上：

| AgentBus | 卡片 |
|---|---|
| `title` | `title` |
| `priority` | `priority` |
| `id` | `ref` |
| `progress` 或 `## 当前状态` | `why` |
| `next` | `steps[0]` |
| — | `source: "agentbus"` |

注意：旧格式没有"为什么停在人这里"。适配器只能尽力猜，**真正的解法是让 agent 投递时就写清楚**。

## 一条硬规矩

**卡片是给人看的，不是给 agent 看的。**

如果一张卡的正文全是工具名、路径、commit hash，人就只能点"看不懂"。
写卡的时候问自己一句：**一个不懂技术的人，看完能不能做决定？**
