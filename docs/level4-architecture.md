# Level 4 架构文档 - 后台 Agent + 持久化

## 1. 功能验证

### 验证目标
MOSS 通过 Claude Code CLI 的后台模式启动长任务，TICK 心跳轮询进度，支持 session 恢复实现上下文持久化。解决 Level 2 暴露的硬超时问题——不阻塞等待，改为后台启动 + 轮询进度。

### 三条核心 CLI 命令

| 命令 | 作用 | 返回 |
|------|------|------|
| `claude --bg "<prompt>"` | 后台启动 agent | 立即返回短 session ID（如 `e37159ca`） |
| `claude agents --json` | 查询所有 agent 状态 | JSON 数组，每项含 id/sessionId/status/state/cwd/kind |
| `claude --resume <sessionId> -p "<prompt>" --output-format json` | 恢复会话并提问 | JSON，含 result 字段，上下文保持 |

### 验证结果（demo-level4.js）

| Part | 验证内容 | 耗时 | 结果 |
|------|---------|------|------|
| Part 1 | claude --bg 启动后台任务，给 scheduler.js 添加 getMetrics() | 0.8s | ✅ PASS |
| Part 2 | 轮询 agents --json 等待完成，验证 getMetrics 写入 worktree | 162.7s | ✅ PASS |
| Part 3 | claude --resume 恢复会话，验证响应提及 getMetrics | 10.3s | ✅ PASS |

**总耗时 173.8s，3/3 PASS。**

关键细节：
- Part 1：`claude --bg` 立即返回，不阻塞 MOSS 主循环
- Part 2：后台 agent 在 git worktree（`.claude/worktrees/<name>/`）中编辑文件，第 43 轮（约 163s）检测到 getMetrics 写入。文件系统是 ground truth——不靠 exit code 判断成功
- Part 3：`claude --resume` 用完整 UUID 恢复会话，agent 记得之前添加过 getMetrics，证明上下文跨 session 持久化

### 与 Level 2 硬超时问题的关系

Level 2 的 demo 用 `setTimeout` + `child.kill()` 在固定秒数后杀进程，把"任务需要很久"和"任务卡住了"混为一谈。Level 4 的后台模式从根本上解决了这个问题：

| Level 2（硬超时） | Level 4（后台 + 轮询） |
|-------------------|----------------------|
| 阻塞等待，墙钟超时杀进程 | 后台启动，立即返回 |
| 超时 = 失败，进度全丢 | 轮询进度，完成才检查 |
| 无法恢复，需从头重跑 | session resume 续接上下文 |
| exit code 判断成败 | 文件系统 ground truth |

## 2. 调度决策机制

### MOSS 现有能力如何应用

MOSS 本身就是一个完整的 agent，已有能力直接覆盖后台调度的决策链路：

1. **Tool Use（动态加载工具）**：MOSS 通过 exec_background_command 启动 `claude --bg`，通过 list_processes / exec_quick_command 轮询 `claude agents --json`
2. **Cognitive Loop（Think→Execute→Observe→Judge）**：每个 TICK 执行"检查 agent 状态 → 判断是否完成/停滞 → 决定是否重试/escalate"
3. **Memory**：记忆中存储 session ID、任务描述、历史失败教训，支持跨 TICK 恢复
4. **TICK 心跳**：系统 TICK 机制天然适配轮询模式——每次 TICK 检查后台 agent 进度

### 调度决策流程

```
用户下发任务
    ↓
MOSS Think: 任务是否适合后台执行？（长任务、编码任务）
    ↓ 是
Execute: claude --bg "<task>" → 获取 session ID
    ↓
TICK 轮询: claude agents --json → 检查 state/status
    ↓
Observe: state=working（继续等）/ state=done（检查文件）/ 超时无变化（停滞）
    ↓
Judge: 完成→验证文件→汇报 | 停滞→诊断→重试 | 失败→escalate
```

## 3. 后台 Agent 生命周期

### 生命周期阶段

```
启动 → working → done（正常完成）
              → idle（等待输入，后台模式不常见）
              → 停滞（长时间无变化）
              → 被杀（claude stop / 进程终止）
```

### 各阶段 MOSS 的处理

| 阶段 | agents --json 表现 | MOSS 动作 |
|------|-------------------|----------|
| 启动 | 返回短 ID | 记录 session ID + 任务描述到 memory |
| working | state=working, status=busy | 继续轮询，TICK 间隔检查 |
| done | state=done, status=idle | 检查文件系统（git diff / grep），验证实际产出 |
| 停滞 | state=working 但文件无变化 | 诊断：agent 是否在思考？文件是否在 worktree？决定是否 stop + retry |
| 被杀 | 不在列表中 | 检查已有产出，决定是否 resume 或重跑 |

### Session 恢复

```
claude --resume <full-UUID> -p "<follow-up>" --output-format json
```

- 使用完整 UUID（从 agents --json 的 sessionId 字段获取）
- 上下文完整保持：agent 记得之前做了什么
- 可用于：追问执行细节、要求写测试、要求修复问题
- `--fork-session` 可选：创建分支会话，不影响原 session

### Worktree 机制

后台 agent 在 git worktree 中工作：
- 路径：`.claude/worktrees/<random-name>/`
- 原始工作区不受影响
- 完成后需检查 worktree 中的文件（非主工作区）
- demo 结束后自动清理 worktree

## 4. 停滞检测（替代硬超时）

### 核心原则

**"任务需要很久" ≠ "任务卡住了"**。判断标准应该是"是否有进展"，不是"跑了多久"。

### 多维度检测方案

1. **消息流停滞检测**（stream-json 模式）
   - 跟踪距上一条消息的时间，不是进程总运行时间
   - Claude Code 持续输出 thinking/text/tool_use = 活着
   - 连续 60s 无任何消息 = 真正的停滞

2. **文件系统进展检测**（后台模式）
   - 定期检查 worktree 中的目标文件是否有变化
   - `grep -c "targetKeyword" <worktree-file>` 或 `git diff`
   - 文件有变化 = 有进展，继续等

3. **agents --json 状态检测**
   - state=working + 文件有变化 = 正常工作
   - state=working + 文件无变化 + 超过预期时间 = 可能停滞
   - state=done = 完成

4. **宽松绝对上限**（仅作安全网）
   - 保留一个极宽松的上限（如 1800s），仅防止僵尸进程
   - 达到上限时先 SIGTERM（优雅终止），不直接 SIGKILL

### 优雅终止

- 超时/停滞时先 `claude stop <id>`（SIGTERM 语义）
- 给 agent 几秒完成当前操作、flush 输出
- 不是直接 kill，至少保住已产生的消息和文件改动

### 文件系统作为 Ground Truth

进程结束后不管 exit code，直接查：
- `git diff` — 看实际改了什么
- `grep -c "keyword" <file>` — 验证目标内容是否存在
- `node --check <file>` — 验证语法正确性
- 文件存在 + 内容正确 = 任务成功，不管进程怎么退出

## 5. 部分结果不丢弃

### 已有保障

- 后台 agent 在 worktree 中工作，文件改动持久化在磁盘上
- agents --json 的历史记录在 Claude Code 本地存储中
- session 可通过 --resume 恢复

### 改进方向

- stream 消息持久化到日志文件（当前 --bg 模式不产生 stream 输出）
- 支持从断点继续：记录已完成步骤，resume 时只做剩余部分
- MOSS memory 中存储任务进度 checkpoint

## 6. MOSS TICK 集成

### 当前 demo 中的轮询

demo-level4.js 用同步 `execSync` + `setTimeout` 轮询，每 3s 一次，最多 50 次。这是 demo 演示用的同步轮询。

### 生产环境 TICK 集成

MOSS 的 TICK 心跳机制天然适配异步轮询：

```
TICK 触发（系统心跳）
    ↓
检查 memory 中的活跃后台任务列表
    ↓
对每个任务：exec_quick_command("claude agents --json") → 检查状态
    ↓
state=done → 验证文件 → 更新 memory → 通知用户
state=working → 更新最后进展时间 → 继续等
停滞 → 诊断 → stop + retry 或 escalate
```

优势：
- 不阻塞 MOSS 主循环
- 多个后台任务可并行监控
- TICK 间隔自适应（任务密集时缩短，空闲时拉长）
- 跨重启恢复（memory 中存 session ID + 任务描述）

## 7. 架构演进建议

### 短期（当前 Level）

1. **封装 BgAgent 管理类**：将 session ID 存储、轮询逻辑、停滞检测封装为可复用模块
2. **MOSS memory 中维护任务注册表**：{ sessionId, task, startedAt, lastProgressAt, status }
3. **TICK 自适应轮询**：根据任务数量和状态动态调整检查频率

### 中期（Level 5+）

1. **多 agent 并行调度**：同时启动多个后台 agent 处理不同子任务
2. **任务依赖图**：agent A 完成后自动触发 agent B（如：分析→修复→测试链路）
3. **成本控制**：跟踪每个 agent 的 token 消耗，预算超限时预警
4. **停滞自动恢复**：检测到停滞时自动 stop + resume，用更小粒度的 prompt 重试

### 长期（MOSS 系统演进）

1. **统一 agent 抽象层**：Claude Code / Codex / 其他 agent 统一接口（启动、轮询、恢复、终止）
2. **MOSS 作为 MCP server 暴露调度能力**：其他系统可通过 MCP 调用 MOSS 的 agent 调度能力
3. **持久化任务队列**：跨 MOSS 重启的后台任务队列，自动恢复未完成任务
4. **人类在环（Human-in-the-loop）**：长任务关键节点暂停等待用户确认

## 8. 已知限制

1. **--bg 不产生 stream 输出**：后台模式下无法看到 agent 的实时思考过程（Level 2 的 stream-json 模式可以）
2. **Worktree 隔离**：后台 agent 在 worktree 中工作，主工作区看不到改动，需显式检查 worktree 路径
3. **单 agent 串行**：当前 demo 只启动一个后台 agent，未验证多 agent 并行
4. **Session 恢复依赖 Claude Code 本地存储**：如果 Claude Code 数据被清理，session 无法恢复
5. **--bg 与 -p/--output-format 冲突**：后台模式不能用 -p 或 --output-format json，prompt 作为位置参数传入
