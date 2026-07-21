/**
 * ClaudeBridge - 统一抽象层
 *
 * 将 Level 1-5 的五种 Claude Code CLI 调用模式封装为单一接口。
 *
 * Level 1: execute()      - 一次性执行 (claude -p --output-format json)
 * Level 2: stream()       - 流式多轮 (stream-json 双向)
 * Level 3: withMCP()      - MCP 双向互操作
 * Level 4: runBackground() / pollSession() / resume() / stop() - 后台+持久化
 * Level 5: withHooks() / withAgent() - Hook 事件 + 自定义 Agent
 *
 * 设计原则：
 *   - 依赖注入：runner 函数可替换，测试时注入 mock
 *   - 链式配置：withMCP/withHooks/withAgent 返回 this
 *   - 渐进增强：低 level 方法不依赖高 level 配置
 *   - 统一错误：所有 CLI 失败包装为 BridgeError
 *
 * 运行：import { ClaudeBridge } from './bridge.js'
 */

import { execSync, spawn } from 'child_process';

const DEFAULT_NVM_INIT = 'source ~/.nvm/nvm.sh && nvm use 22 >/dev/null 2>&1';
const DEFAULT_MODEL = null; // null = CLI 默认模型
const DEFAULT_TIMEOUT = 120000;

// ── 错误类型 ───────────────────────────────────────────────

export class BridgeError extends Error {
  constructor(message, { exitCode, stderr, stdout } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

// ── 主类 ───────────────────────────────────────────────────

export class ClaudeBridge {
  constructor({
    model = DEFAULT_MODEL,
    timeout = DEFAULT_TIMEOUT,
    nvmInit = DEFAULT_NVM_INIT,
    cwd = process.cwd(),
    runner = null,
  } = {}) {
    this.model = model;
    this.timeout = timeout;
    this.nvmInit = nvmInit;
    this.cwd = cwd;

    // 依赖注入：默认用真实 shell 执行，测试时可注入 mock
    this._runner = runner || ((cmd, opts) => execSync(cmd, opts));

    // Level 3: MCP 配置
    this._mcpServers = [];

    // Level 5: Hook 和 Agent 配置
    this._hookHandler = null;
    this._agents = {};
  }

  // ── Level 1: 一次性执行 ──────────────────────────────────

  /**
   * 一次性执行 Claude Code，返回结构化结果。
   * @param {string} prompt - 任务描述
   * @param {object} options - { outputFormat='json', timeout, model }
   * @returns {Promise<{content: string, sessionId: string, raw: object}>}
   */
  async execute(prompt, { outputFormat = 'json', timeout, model } = {}) {
    const args = this._buildArgs({
      prompt,
      outputFormat,
      model,
    });
    const result = this._runSync(args, { timeout: timeout || this.timeout });

    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = { content: result.stdout, raw: result.stdout };
    }

    return {
      content: parsed.result || parsed.content || result.stdout,
      sessionId: parsed.session_id || null,
      raw: parsed,
    };
  }

  // ── Level 2: 流式多轮 ───────────────────────────────────

  /**
   * 流式执行 Claude Code，逐条 yield stream-json 消息。
   * @param {string} prompt - 初始 prompt（可选，可纯交互）
   * @param {object} options - { onMessage, timeout }
   * @yields {{type: string, data: object}} stream-json 消息
   */
  async *stream(prompt, { timeout } = {}) {
    const args = this._buildArgs({
      prompt,
      outputFormat: 'stream-json',
      inputFormat: 'stream-json',
      verbose: true,
    });

    const child = spawn('bash', ['-c', `${this.nvmInit} && claude ${args.join(' ')}`], {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timeoutMs = timeout || this.timeout;
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);

    // 如果有初始 prompt，写入 stdin
    if (prompt) {
      child.stdin.write(JSON.stringify({ type: 'user', content: prompt }) + '\n');
    }

    let buffer = '';

    try {
      for await (const chunk of child.stdout) {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop(); // 保留不完整的行

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            yield msg;
          } catch {
            // 非 JSON 行，跳过
          }
        }
      }
    } finally {
      clearTimeout(timer);
      child.stdin.end();
    }
  }

  // ── Level 3: MCP 配置 ───────────────────────────────────

  /**
   * 添加 MCP server 配置（链式）。
   * @param {string} name - server 名称
   * @param {object} config - { command, args, env }
   * @returns {ClaudeBridge} this
   */
  withMCP(name, config) {
    this._mcpServers.push({ name, ...config });
    return this;
  }

  /**
   * 生成 .mcp.json 配置内容。
   * @returns {object} MCP 配置对象
   */
  getMCPConfig() {
    const config = { mcpServers: {} };
    for (const srv of this._mcpServers) {
      config.mcpServers[srv.name] = {
        command: srv.command,
        args: srv.args || [],
        env: srv.env || {},
      };
    }
    return config;
  }

  // ── Level 4: 后台 + 持久化 ──────────────────────────────

  /**
   * 启动后台任务，返回 session ID。
   * @param {string} prompt - 任务描述
   * @param {object} options - { model, timeout }
   * @returns {Promise<{shortId: string, sessionId: string}>}
   */
  async runBackground(prompt, { model, timeout } = {}) {
    const args = this._buildArgs({
      prompt,
      bg: true,
      model,
    });
    const result = this._runSync(args, { timeout: timeout || this.timeout });
    const output = result.stdout.trim();

    // claude --bg 返回格式："Started background task: <shortId>" 或类似
    const idMatch = output.match(/([a-f0-9]{8})/i);
    const shortId = idMatch ? idMatch[1] : output;

    return { shortId, sessionId: shortId };
  }

  /**
   * 轮询后台任务状态。
   * @param {string} sessionId - session ID
   * @returns {Promise<{state: string, cwd: string, sessionId: string}>}
   */
  async pollSession(sessionId) {
    const cmd = `${this.nvmInit} && claude agents --json`;
    const result = this._runSync(cmd.split(' && ').slice(1).join(' '), {
      shell: true,
      cwd: this.cwd,
      timeout: 30000,
    });

    let agents;
    try {
      agents = JSON.parse(result.stdout);
    } catch {
      agents = [];
    }

    const match = Array.isArray(agents)
      ? agents.find((a) => a.session_id === sessionId || a.id === sessionId)
      : null;

    return match
      ? { state: match.state, cwd: match.cwd, sessionId: match.session_id || match.id }
      : { state: 'unknown', cwd: null, sessionId };
  }

  /**
   * 恢复已有会话，发送新 prompt。
   * @param {string} sessionId - 完整 session UUID
   * @param {string} prompt - 新 prompt
   * @returns {Promise<{content: string, raw: object}>}
   */
  async resume(sessionId, prompt) {
    const args = ['--resume', sessionId, '-p', prompt, '--output-format', 'json'];
    if (this.model) args.push('--model', this.model);

    const result = this._runSync(args, { timeout: this.timeout });

    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = { content: result.stdout };
    }

    return {
      content: parsed.result || parsed.content || result.stdout,
      raw: parsed,
    };
  }

  /**
   * 停止后台任务。
   * @param {string} sessionId - session ID
   */
  async stop(sessionId) {
    const args = ['stop', sessionId];
    this._runSync(args, { timeout: 15000 });
  }

  // ── Level 5: Hook + 自定义 Agent ───────────────────────

  /**
   * 设置 Hook 事件处理器（链式）。
   * @param {function} handler - (event) => void
   * @returns {ClaudeBridge} this
   */
  withHooks(handler) {
    this._hookHandler = handler;
    return this;
  }

  /**
   * 定义自定义 Agent（链式）。
   * @param {string} name - agent 名称
   * @param {object} config - { description, prompt, model, tools }
   * @returns {ClaudeBridge} this
   */
  withAgent(name, config) {
    this._agents[name] = config;
    return this;
  }

  /**
   * 使用指定 agent 执行任务。
   * @param {string} agentName - agent 名称
   * @param {string} prompt - 任务描述
   * @returns {Promise<{content: string, raw: object}>}
   */
  async runAs(agentName, prompt) {
    if (!this._agents[agentName]) {
      throw new BridgeError(`Unknown agent: ${agentName}`);
    }

    const agentsJson = JSON.stringify(this._agents);
    const args = this._buildArgs({
      prompt,
      outputFormat: 'stream-json',
      agents: agentsJson,
      agent: agentName,
      includeHookEvents: !!this._hookHandler,
      verbose: true,
    });

    const messages = [];
    for await (const msg of this._runStream(args)) {
      // 捕获 hook 事件
      if (this._hookHandler && (msg.type === 'hook_started' || msg.type === 'hook_response')) {
        this._hookHandler(msg);
      }
      messages.push(msg);
    }

    const resultMsg = messages.find((m) => m.type === 'result');
    return {
      content: resultMsg?.result || resultMsg?.content || '',
      raw: resultMsg || {},
      allMessages: messages,
    };
  }

  // ── 内部方法 ────────────────────────────────────────────

  /**
   * 构建 Claude Code CLI 参数数组。
   * @private
   */
  _buildArgs({
    prompt,
    outputFormat,
    inputFormat,
    verbose,
    bg,
    model,
    agents,
    agent,
    includeHookEvents,
  } = {}) {
    const args = [];

    if (prompt) {
      args.push('-p', prompt);
    }
    if (outputFormat) {
      args.push('--output-format', outputFormat);
    }
    if (inputFormat) {
      args.push('--input-format', inputFormat);
    }
    if (verbose) {
      args.push('--verbose');
    }
    if (bg) {
      args.push('--bg');
    }
    if (model || this.model) {
      args.push('--model', model || this.model);
    }
    if (agents) {
      args.push('--agents', agents);
    }
    if (agent) {
      args.push('--agent', agent);
    }
    if (includeHookEvents) {
      args.push('--include-hook-events');
    }

    return args;
  }

  /**
   * 同步执行 CLI 命令。
   * @private
   */
  _runSync(args, { timeout } = {}) {
    const argStr = Array.isArray(args) ? args.join(' ') : args;
    const cmd = `${this.nvmInit} && claude ${argStr}`;
    const opts = {
      cwd: this.cwd,
      timeout: timeout || this.timeout,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    };

    try {
      const stdout = this._runner(cmd, opts);
      return { stdout: typeof stdout === 'string' ? stdout : stdout.toString(), stderr: '', exitCode: 0 };
    } catch (err) {
      throw new BridgeError(`CLI execution failed: ${err.message}`, {
        exitCode: err.status || 1,
        stderr: err.stderr || '',
        stdout: err.stdout || '',
      });
    }
  }

  /**
   * 流式执行 CLI 命令，yield stream-json 消息。
   * @private
   */
  async *_runStream(args) {
    const argStr = args.join(' ');
    const cmd = `${this.nvmInit} && claude ${argStr}`;
    const child = spawn('bash', ['-c', cmd], {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => child.kill('SIGTERM'), this.timeout);
    let buffer = '';

    try {
      for await (const chunk of child.stdout) {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            yield JSON.parse(trimmed);
          } catch {
            // 非 JSON 行跳过
          }
        }
      }
    } finally {
      clearTimeout(timer);
      child.stdin.end();
    }
  }
}
