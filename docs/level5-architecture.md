# Level 5：Hook + 自定义 Agent

## 目标

Level 4 解决了"任务需要很久"的问题（后台 + 轮询 + session 恢复），但 MOSS 对 Claude Code 的控制仍停留在"派任务 -> 等结果"的粒度。MOSS 看不到 Claude Code 内部在做什么：它调了哪些工具、每次调用的前后发生了什么、是否该被拦截。

Level 5 把控制粒度推到最细：

- **Hook 事件**（`--include-hook-events --verbose`）：拦截 Claude Code 工具调用的完整生命周期——SessionStart → PreToolUse → PostToolUse → Stop。MOSS 能看到每一次工具调用的发生和结束。
- **自定义 Agent**（`--agents JSON + --agent <name>`）：定义角色化子 agent。不是让 Claude Code 用默认人格干活，而是注入一个"严格代码审查员"或任何 MOSS 需要的专家角色。

这两者组合，MOSS 获得了对 Claude Code 的最细粒度控制：既能看到内部每一步工具调用，又能定义执行任务的角色人格。

## 当前实现情况

**demo-level5.js，3-part PASS/FAIL 模式（与 Level 4 一致）：**

| Part | 验证内容 | 关键 Flag | 结果 |
|------|---------|----------|------|
| Part 1 | Hook 事件捕获 | `--include-hook-events --verbose` | ✅/❌ |
| Part 2 | Reviewer Agent | `--agents JSON --agent reviewer` | ✅/❌ |
| Part 3 | 组合验证（Hook + Agent 同时） | 全部 flag 组合 | ✅/❌ |

运行：`npm run demo:5`

## 关键设计决策

### 1. Hook 事件以 system 类型出现在 stream-json 中

Hook 事件不是独立的消息类型，而是以 `type: "system"` + `subtype` 包含 `"hook"` 的形式出现在 stream-json 输出中。已确认的事件类型：

- `hook_session_start` / SessionStart — 会话开始
- `hook_pre_tool_use` / PreToolUse — 工具调用前
- `hook_post_tool_use` / PostToolUse — 工具调用后
- `hook_stop` / Stop — 会话结束

MOSS 通过解析 stream-json NDJSON，过滤 `type=system && subtype.includes('hook')` 即可捕获全部 hook 事件。

### 2. `--agents` 定义 vs `--agent` 选择

- `--agents`（复数）：接受 JSON object 定义一组子 agent，格式 `{"name":{"description":"...","prompt":"..."}}`
- `--agent`（单数）：选择已定义的某个 agent 执行任务

这是两步操作：先定义角色池，再选择角色执行。MOSS 可以根据任务特征动态构造 agents JSON，选择最合适的角色。

### 3. stream-json 输入格式必须包含 message.role

stream-json 模式下，用户消息必须用 `{"type":"user","message":{"role":"user","content":"..."}}` 格式，不能省略 `message.role`。省略会导致 CLI 报错。

### 4. Hook + Agent 可同时使用

Part 3 证明 `--include-hook-events --verbose` 与 `--agents/--agent` 可在同一命令中组合。MOSS 能在 reviewer agent 执行审查的同时，看到它内部的工具调用生命周期。这是最细粒度的可观测性 + 角色化执行的结合。

## MOSS 调度能力映射

Level 5 没有引入新的"调度引擎"。MOSS 使用现有能力实现最细粒度控制：

- **Tool Use**：`exec_command` 运行 `claude` CLI，传入 `--include-hook-events`、`--agents` 等参数
- **Cognitive Loop**：解析 stream-json 输出 → 判断 hook 事件是否捕获 → 判断 agent 输出是否符合预期 → 决定 PASS/FAIL
- **Memory**：存储 hook 事件格式、agents JSON 模板、CLI flag 细节，跨 session 复用
- **Agent Skills**：reviewer agent 的 prompt 本质是一个 skill 定义——角色 + 行为约束

MOSS 的"调度决策能力"在此层体现为：根据任务类型动态构造 agents JSON（定义什么角色）、选择 agent（派哪个角色）、决定是否开启 hook 监控（是否需要可观测性）。这些决策不需要新机制，MOSS 已有的 Tool Use + Cognitive Loop 足以支撑。

## 服务生命周期

```
MOSS                          Claude Code CLI
  │
  ├─ 构造 agents JSON ────────→  接收 --agents 定义角色池
  ├─ 选择 agent ───────────────→  接收 --agent reviewer
  ├─ 开启 hook 监控 ───────────→  接收 --include-hook-events --verbose
  ├─ 发送 stream-json 输入 ───→  开始执行任务
  │                              │
  │                              ├─ SessionStart hook ──→ 事件输出
  │                              ├─ PreToolUse hook ────→ 事件输出
  │                              ├─ [工具执行]
  │                              ├─ PostToolUse hook ───→ 事件输出
  │                              ├─ [生成审查结果]
  │                              └─ Stop hook ─────────→ 事件输出
  │
  ├─ 解析 NDJSON 输出 ←────────  stream-json 输出
  ├─ 提取 hook 事件
  ├─ 提取 assistant 文本
  ├─ 判断 PASS/FAIL
  └─ 记录结果到 Memory
```

## 已知限制 & 演进方向

### 当前限制

1. **Hook 事件是只读观测，不是拦截控制**
   `--include-hook-events` 让 MOSS *看到*工具调用的发生，但不能 *阻止* 或 *修改* 它。真正的 hook 拦截需要 Claude Code 的 hooks 配置文件（`.claude/hooks.json`），在 PreToolUse 阶段返回 block 决策。当前 demo 验证的是可观测性层，非控制层。

2. **Agent 定义是静态 JSON**
   agents JSON 在命令行传入，是静态的。MOSS 不能在执行过程中动态增减 agent 角色或修改 prompt。需要重启 CLI 才能换角色。

3. **单 agent 执行**
   `--agent` 一次只选一个角色。多 agent 协作（reviewer 审查 → fixer 修复 → tester 验证）需要多次 CLI 调用串联，或等待 Claude Code 的多 agent 编排能力。

4. **Hook 事件类型覆盖**
   实测已确认 SessionStart 和 Stop 事件。PreToolUse/PostToolUse 是否在所有场景下出现，取决于 Claude Code 是否执行了工具调用。简单文本回答可能不触发工具调用 hook。

### 演进建议

**短期：**
- 封装 HookMonitor 类：自动解析 stream-json，分类 hook 事件，提供 `onPreToolUse(cb)` / `onPostToolUse(cb)` 等回调接口
- 封装 AgentRegistry：管理 agent 角色定义（prompt 模板库），根据任务特征自动构造 agents JSON
- 结合 Level 4 的后台模式：`claude --bg --include-hook-events` 后台执行 + TICK 轮询 hook 事件

**中期：**
- 探索 `.claude/hooks.json` 配置文件：实现真正的 hook 拦截（PreToolUse 返回 block 可阻止工具执行），让 MOSS 能在工具调用前做安全检查
- 多 agent 串联：reviewer → fixer → tester 的流水线，MOSS 编排多角色协作
- Hook 事件驱动决策：MOSS 根据 hook 事件（如检测到写文件操作）动态调整后续调度策略

**长期：**
- 统一 agent 抽象层：Claude Code / Codex / 其他工具的 hook 事件和 agent 定义统一接口
- MOSS 作为 hook 决策者：不只用 Claude Code 内置 hook 逻辑，而是把 hook 事件路由到 MOSS，由 MOSS 的 Cognitive Loop 决定 allow/block/modify
- 自适应 agent 角色：MOSS 根据历史执行结果自动优化 agent prompt，让 reviewer 越用越精准

## Level 1-5 全景

| Level | 控制粒度 | 核心机制 | MOSS 能力 |
|-------|---------|---------|-----------|
| 1 | 一次性执行 | `claude -p` | 派任务，拿结果 |
| 2 | 流式多轮 | `stream-json` NDJSON | 实时看思考过程，session 内多轮对话 |
| 3 | MCP 互操作 | `mcp serve` + `--mcp-config` | 双向能力交换 |
| 4 | 后台 + 持久化 | `--bg` + `--resume` + TICK 轮询 | 异步长任务，跨 session 恢复 |
| 5 | Hook + 自定义 Agent | `--include-hook-events` + `--agents` | 工具调用可观测 + 角色化执行 |

五层从粗到细，MOSS 对 Claude Code 的控制力逐层加深。Level 5 是当前 CLI 能力的最细粒度：MOSS 既能看到 Claude Code 内部每一次工具调用的生命周期，又能定义执行任务的角色人格。

更深一步的控制（hook 拦截而非观测、多 agent 编排、自适应角色）需要结合 Claude Code 的配置文件机制和 MOSS 的长期记忆能力，这是 Level 5 之后的演进方向。
