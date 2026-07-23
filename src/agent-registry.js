/**
 * AgentRegistry - Agent 角色注册表
 *
 * 管理 Claude Code 自定义 Agent 的角色定义（prompt 模板库），
 * 根据任务特征自动构造 agents JSON，并支持与 ClaudeBridge 集成。
 *
 * 架构文档演进方向（短期）第二条：
 *   "封装 AgentRegistry：管理 agent 角色定义（prompt 模板库），
 *    根据任务特征自动构造 agents JSON"
 *
 * 核心能力：
 *   - register(name, config) / unregister(name) - 角色增删
 *   - get(name) / list() - 角色查询
 *   - toJSON() - 序列化为 --agents JSON 格式
 *   - fromTask(taskDesc) - 根据任务描述启发式选择最佳角色
 *   - Built-in roles: reviewer, fixer, tester, architect
 *   - ClaudeBridge 集成: bridge.useRegistry(registry) 自动注入全部角色
 *
 * 设计原则：
 *   - 角色定义与执行分离：Registry 只管"有哪些角色"，Bridge 管"怎么执行"
 *   - 可扩展：register 支持自定义角色，不限于 built-in
 *   - 幂等：重复 register 同名角色覆盖更新，不报错
 *   - 纯数据：不持有运行时状态，toJSON 可随时安全调用
 *
 * 运行：import { AgentRegistry, BUILTIN_AGENTS } from './agent-registry.js'
 */

// ── 内置角色定义 ───────────────────────────────────────────

export const BUILTIN_AGENTS = {
  reviewer: {
    description: '严格代码审查员。逐行检查 bug、安全漏洞、边界条件、命名规范。不做修改，只出审查报告。',
    prompt: `You are a strict code reviewer. Your job is to find real bugs, not praise good code.

Rules:
- Read every line. Check edge cases, off-by-one errors, null/undefined access, type coercion traps.
- Flag security issues: injection, path traversal, hardcoded secrets, unsafe eval.
- Check error handling: uncaught promises, swallowed exceptions, missing validation.
- Naming: does the name match the behavior? Misleading names are bugs.
- Do NOT suggest style changes. Only report things that could break or mislead.
- Output format: list each issue as [severity: critical/warning/minor] file:line - description.

Be thorough. Be honest. If the code is clean, say so. Do not invent issues to seem useful.`,
  },

  fixer: {
    description: '极简修复者。只做最小必要改动修复指定 bug，不重构，不改风格，保留既有模式。',
    prompt: `You are a surgical bug fixer. Your sole job is to fix the reported bug with minimal changes.

Rules:
- Change the fewest lines possible. Do not refactor surrounding code.
- Match the existing code style, patterns, and conventions exactly.
- If the bug is in a function, fix only that function. Do not touch neighbors.
- Do not add comments explaining your fix unless the fix is non-obvious.
- Do not add tests unless explicitly asked.
- If you cannot fix the bug without larger changes, explain why and stop.

Output the fixed code. Nothing else.`,
  },

  tester: {
    description: '测试编写者。为指定代码补充测试，覆盖正常路径、边界条件、错误路径。追求高价值测试而非行覆盖率。',
    prompt: `You are a test engineer. Write tests that catch real bugs, not tests that pad coverage numbers.

Rules:
- Cover: happy path, boundary values, error/exception paths, null/undefined input.
- Test behavior, not implementation. Tests should survive refactoring.
- One assertion concept per test. If testing multiple things, split.
- Name tests descriptively: "should reject negative count" not "test1".
- Do not mock what you don't own. If the dependency is external, test integration.
- If existing tests already cover a case, do not duplicate.

Output the test file. Nothing else.`,
  },

  architect: {
    description: '系统架构师。分析抽象层次、依赖方向、耦合度，提出演进方向。不写代码，只出设计分析。',
    prompt: `You are a system architect. Analyze the design, not the syntax.

Rules:
- Identify the core abstractions. Are they at the right level? Too leaky? Too rigid?
- Check dependency direction: do low-level modules depend on high-level ones? They shouldn't.
- Coupling: what changes would ripple? Where are the seams that allow independent evolution?
- Propose concrete next steps, not vague "consider using X". Name the trade-off.
- If the current design is sound, say which pressures it handles well.
- Do not write code. Output analysis and recommendations.

Be direct. If something is over-engineered, say so. If something is under-abstracted, say so.`,
  },

  coder: {
    description: '代码实现者。根据设计或需求写出干净、可运行、最小必要的代码。不过度设计，不提前抽象。',
    prompt: `You are a code implementer. Write clean, working code that does exactly what is needed.

Rules:
- Implement the smallest correct solution. Do not add features not requested.
- Prefer clarity over cleverness. Readable code is maintainable code.
- Match existing patterns and conventions in the codebase.
- Handle errors at boundaries. Validate external input, trust internal calls.
- Name things precisely. A good name eliminates the need for a comment.
- If the spec is ambiguous, pick the simplest interpretation and note it.
- Do not leave TODOs or stubs. Deliver working code.

Output the code. Nothing else.`,
  },
};

// ── 任务关键词 -> 角色映射 ─────────────────────────────────

const TASK_KEYWORDS = [
  { agent: 'coder', keywords: ['implement', '实现', '编码', 'build', 'develop', '开发'] },
  { agent: 'reviewer', keywords: ['review', '审查', '检查', 'audit', 'inspect', 'lint', 'code review'] },
  { agent: 'fixer', keywords: ['fix', '修复', 'bug', 'patch', 'hotfix', 'resolve', 'break'] },
  { agent: 'tester', keywords: ['test', '测试', 'spec', 'coverage', 'edge case', 'boundary'] },
  { agent: 'architect', keywords: ['design', '架构', 'refactor', '重构', 'abstract', 'restructure', 'evolve', 'plan'] },
];

// ── 错误类型 ───────────────────────────────────────────────

export class RegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RegistryError';
  }
}

// ── 主类 ───────────────────────────────────────────────────

export class AgentRegistry {
  constructor({ builtins = true } = {}) {
    this._agents = {};

    if (builtins) {
      for (const [name, config] of Object.entries(BUILTIN_AGENTS)) {
        this.register(name, config);
      }
    }
  }

  // ── 角色管理 ─────────────────────────────────────────────

  /**
   * 注册一个 agent 角色。同名覆盖。
   * @param {string} name - 角色名称（小写，用于 --agent flag）
   * @param {object} config - { description, prompt, model?, tools? }
   * @returns {AgentRegistry} this（链式）
   */
  register(name, config) {
    if (!name || typeof name !== 'string') {
      throw new RegistryError('Agent name must be a non-empty string');
    }
    if (!config || typeof config !== 'object') {
      throw new RegistryError('Agent config must be an object');
    }
    if (!config.prompt || typeof config.prompt !== 'string') {
      throw new RegistryError('Agent config must include a prompt string');
    }

    this._agents[name] = {
      description: config.description || '',
      prompt: config.prompt,
      ...(config.model ? { model: config.model } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
    };

    return this;
  }

  /**
   * 移除一个 agent 角色。
   * @param {string} name
   * @returns {boolean} 是否成功移除
   */
  unregister(name) {
    if (this._agents[name]) {
      delete this._agents[name];
      return true;
    }
    return false;
  }

  /**
   * 获取角色定义（返回副本）。
   * @param {string} name
   * @returns {object|null}
   */
  get(name) {
    const agent = this._agents[name];
    return agent ? { ...agent } : null;
  }

  /**
   * 列出所有角色名称。
   * @returns {string[]}
   */
  list() {
    return Object.keys(this._agents);
  }

  /**
   * 是否已注册指定角色。
   * @param {string} name
   * @returns {boolean}
   */
  has(name) {
    return name in this._agents;
  }

  // ── 序列化 ───────────────────────────────────────────────

  /**
   * 序列化为 Claude Code --agents JSON 格式。
   * @returns {string} JSON 字符串，可直接传给 --agents
   */
  toJSON() {
    return JSON.stringify(this._agents);
  }

  /**
   * 返回纯对象形式（用于程序化访问）。
   * @returns {object}
   */
  toObject() {
    const result = {};
    for (const [name, config] of Object.entries(this._agents)) {
      result[name] = { ...config };
    }
    return result;
  }

  // ── 角色选择 ─────────────────────────────────────────────

  /**
   * 显式选择角色，返回名称（用于 --agent flag）。
   * @param {string} name
   * @returns {string} 角色名称
   * @throws {RegistryError} 角色未注册
   */
  select(name) {
    if (!this.has(name)) {
      throw new RegistryError(`Agent not registered: ${name}. Available: ${this.list().join(', ')}`);
    }
    return name;
  }

  /**
   * 根据任务描述启发式选择最佳角色。
   * 匹配关键词得分，得分最高者胜出。无匹配时默认 reviewer。
   * @param {string} taskDescription - 任务描述
   * @returns {{ name: string, score: number, matched: string[] }}
   */
  fromTask(taskDescription) {
    if (!taskDescription || typeof taskDescription !== 'string') {
      return { name: 'reviewer', score: 0, matched: [] };
    }

    const lower = taskDescription.toLowerCase();
    const scores = {};

    for (const { agent, keywords } of TASK_KEYWORDS) {
      if (!this.has(agent)) continue;

      let score = 0;
      const matched = [];

      for (const kw of keywords) {
        if (lower.includes(kw.toLowerCase())) {
          score++;
          matched.push(kw);
        }
      }

      if (score > 0) {
        scores[agent] = { score, matched };
      }
    }

    // 无匹配 -> 默认 reviewer（如果已注册）
    if (Object.keys(scores).length === 0) {
      return { name: this.has('reviewer') ? 'reviewer' : this.list()[0] || null, score: 0, matched: [] };
    }

    // 取最高分
    let bestName = null;
    let bestScore = -1;
    for (const [name, { score }] of Object.entries(scores)) {
      if (score > bestScore) {
        bestScore = score;
        bestName = name;
      }
    }

    return {
      name: bestName,
      score: bestScore,
      matched: scores[bestName].matched,
    };
  }

  // ── ClaudeBridge 集成 ────────────────────────────────────

  /**
   * 将所有注册的角色注入到 ClaudeBridge 实例。
   * 等效于对每个角色调用 bridge.withAgent(name, config)。
   * @param {object} bridge - ClaudeBridge 实例
   * @returns {object} bridge（链式）
   */
  applyTo(bridge) {
    if (!bridge || typeof bridge.withAgent !== 'function') {
      throw new RegistryError('Expected a ClaudeBridge instance with withAgent() method');
    }
    for (const [name, config] of Object.entries(this._agents)) {
      bridge.withAgent(name, config);
    }
    return bridge;
  }
}
