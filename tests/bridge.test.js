import { test } from 'node:test';
import assert from 'node:assert';
import { ClaudeBridge, BridgeError } from '../src/bridge.js';

// ── Mock runner 工厂 ───────────────────────────────────────

function makeMockRunner(responses = {}) {
  const calls = [];
  const runner = (cmd, opts) => {
    calls.push({ cmd, opts });
    // 根据 cmd 内容返回不同 mock 响应
    if (responses.matchFn) {
      const resp = responses.matchFn(cmd);
      if (resp !== undefined) return resp;
    }
    if (cmd.includes('--bg')) {
      return responses.bg || 'Started background task: a1b2c3d4';
    }
    if (cmd.includes('agents --json') || cmd.includes('agents')) {
      return responses.agents || JSON.stringify([
        { session_id: 'a1b2c3d4', state: 'done', cwd: '/tmp/worktree' },
      ]);
    }
    if (cmd.includes('stop')) {
      return responses.stop || 'Stopped a1b2c3d4';
    }
    // 默认 JSON 响应
    const defaultResp = responses.default || JSON.stringify({
      result: 'mock response',
      session_id: 'test-session-123',
    });
    return defaultResp;
  };
  runner.calls = calls;
  return runner;
}

// ── 构造与配置 ─────────────────────────────────────────────

test('ClaudeBridge - 默认配置', () => {
  const bridge = new ClaudeBridge();
  assert.strictEqual(bridge.model, null);
  assert.strictEqual(bridge.timeout, 120000);
  assert.ok(bridge.nvmInit.includes('nvm'));
});

test('ClaudeBridge - 自定义配置', () => {
  const bridge = new ClaudeBridge({
    model: 'claude-haiku-4-5',
    timeout: 5000,
    cwd: '/tmp/project',
  });
  assert.strictEqual(bridge.model, 'claude-haiku-4-5');
  assert.strictEqual(bridge.timeout, 5000);
  assert.strictEqual(bridge.cwd, '/tmp/project');
});

test('ClaudeBridge - 依赖注入 runner', () => {
  let called = false;
  const bridge = new ClaudeBridge({
    runner: () => {
      called = true;
      return '{}';
    },
  });
  bridge._runSync(['-p', 'test']);
  assert.ok(called, 'injected runner should be called');
});

// ── Level 1: execute ───────────────────────────────────────

test('execute - 返回解析后的 JSON 结果', async () => {
  const runner = makeMockRunner({
    default: JSON.stringify({
      result: 'task completed',
      session_id: 'sess-abc',
    }),
  });
  const bridge = new ClaudeBridge({ runner });

  const result = await bridge.execute('fix the bug');

  assert.strictEqual(result.content, 'task completed');
  assert.strictEqual(result.sessionId, 'sess-abc');
  assert.strictEqual(result.raw.result, 'task completed');
});

test('execute - 非 JSON 输出时降级为纯文本', async () => {
  const runner = makeMockRunner({
    default: 'plain text output',
  });
  const bridge = new ClaudeBridge({ runner });

  const result = await bridge.execute('hello');

  assert.strictEqual(result.content, 'plain text output');
  assert.strictEqual(result.sessionId, null);
});

test('execute - CLI 失败时抛出 BridgeError', async () => {
  const bridge = new ClaudeBridge({
    runner: () => {
      const err = new Error('command failed');
      err.status = 1;
      err.stderr = 'error output';
      err.stdout = '';
      throw err;
    },
  });

  await assert.rejects(
    () => bridge.execute('test'),
    (err) => {
      assert.ok(err instanceof BridgeError);
      assert.strictEqual(err.exitCode, 1);
      assert.strictEqual(err.stderr, 'error output');
      return true;
    },
  );
});

test('execute - 自定义 model 覆盖默认', async () => {
  const runner = makeMockRunner();
  const bridge = new ClaudeBridge({ runner, model: 'claude-sonnet-4' });

  await bridge.execute('test');

  assert.ok(runner.calls[0].cmd.includes('--model'), 'model arg should be in command');
  assert.ok(runner.calls[0].cmd.includes('claude-sonnet-4'));
});

// ── Level 3: withMCP ───────────────────────────────────────

test('withMCP - 链式添加 server 配置', () => {
  const bridge = new ClaudeBridge();
  const result = bridge.withMCP('memory', {
    command: 'node',
    args: ['server.js'],
    env: { DEBUG: 'true' },
  });

  assert.strictEqual(result, bridge, 'should return this for chaining');
  assert.strictEqual(bridge._mcpServers.length, 1);
  assert.strictEqual(bridge._mcpServers[0].name, 'memory');
});

test('getMCPConfig - 生成正确的 .mcp.json 结构', () => {
  const bridge = new ClaudeBridge()
    .withMCP('memory', { command: 'node', args: ['server.js'], env: { DEBUG: '1' } })
    .withMCP('fs', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] });

  const config = bridge.getMCPConfig();

  assert.ok(config.mcpServers.memory);
  assert.ok(config.mcpServers.fs);
  assert.deepStrictEqual(config.mcpServers.memory.args, ['server.js']);
  assert.deepStrictEqual(config.mcpServers.fs.args, ['-y', '@modelcontextprotocol/server-filesystem']);
});

// ── Level 4: 后台 + 持久化 ─────────────────────────────────

test('runBackground - 返回 shortId', async () => {
  const runner = makeMockRunner({
    bg: 'Started background task: a1b2c3d4',
  });
  const bridge = new ClaudeBridge({ runner });

  const result = await bridge.runBackground('add getMetrics method');

  assert.strictEqual(result.shortId, 'a1b2c3d4');
  assert.ok(runner.calls[0].cmd.includes('--bg'));
});

test('pollSession - 从 agents --json 找到匹配 session', async () => {
  const runner = makeMockRunner({
    agents: JSON.stringify([
      { session_id: 'a1b2c3d4', state: 'running', cwd: '/tmp/wt1' },
      { session_id: 'e5f6g7h8', state: 'done', cwd: '/tmp/wt2' },
    ]),
  });
  const bridge = new ClaudeBridge({ runner });

  const result = await bridge.pollSession('a1b2c3d4');

  assert.strictEqual(result.state, 'running');
  assert.strictEqual(result.cwd, '/tmp/wt1');
});

test('pollSession - 未找到 session 返回 unknown', async () => {
  const runner = makeMockRunner({
    agents: JSON.stringify([
      { session_id: 'a1b2c3d4', state: 'done', cwd: '/tmp/wt' },
    ]),
  });
  const bridge = new ClaudeBridge({ runner });

  const result = await bridge.pollSession('nonexistent');

  assert.strictEqual(result.state, 'unknown');
});

test('resume - 使用 --resume 恢复会话', async () => {
  const runner = makeMockRunner({
    default: JSON.stringify({ result: 'resumed context', session_id: 'full-uuid' }),
  });
  const bridge = new ClaudeBridge({ runner });

  const result = await bridge.resume('full-uuid', 'what did you do?');

  assert.ok(runner.calls[0].cmd.includes('--resume'));
  assert.ok(runner.calls[0].cmd.includes('full-uuid'));
  assert.strictEqual(result.content, 'resumed context');
});

test('stop - 调用 claude stop', async () => {
  const runner = makeMockRunner();
  const bridge = new ClaudeBridge({ runner });

  await bridge.stop('a1b2c3d4');

  assert.ok(runner.calls[0].cmd.includes('stop'));
  assert.ok(runner.calls[0].cmd.includes('a1b2c3d4'));
});

// ── Level 5: Hook + 自定义 Agent ───────────────────────────

test('withHooks - 设置 handler 返回 this', () => {
  const bridge = new ClaudeBridge();
  const handler = () => {};
  const result = bridge.withHooks(handler);

  assert.strictEqual(result, bridge);
  assert.strictEqual(bridge._hookHandler, handler);
});

test('withAgent - 添加 agent 配置', () => {
  const bridge = new ClaudeBridge();
  bridge.withAgent('reviewer', {
    description: 'code reviewer',
    prompt: 'You are a strict code reviewer.',
  });

  assert.ok(bridge._agents.reviewer);
  assert.strictEqual(bridge._agents.reviewer.description, 'code reviewer');
});

test('runAs - 未知 agent 抛出 BridgeError', async () => {
  const bridge = new ClaudeBridge();
  await assert.rejects(
    () => bridge.runAs('nonexistent', 'test'),
    (err) => {
      assert.ok(err instanceof BridgeError);
      assert.ok(err.message.includes('Unknown agent'));
      return true;
    },
  );
});

// ── _buildArgs 参数构建 ────────────────────────────────────

test('_buildArgs - 基本 prompt + outputFormat', () => {
  const bridge = new ClaudeBridge();
  const args = bridge._buildArgs({
    prompt: 'fix bug',
    outputFormat: 'json',
  });

  assert.ok(args.includes('-p'));
  assert.ok(args.includes('fix bug'));
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('json'));
});

test('_buildArgs - 所有 Level 5 参数', () => {
  const bridge = new ClaudeBridge();
  const args = bridge._buildArgs({
    prompt: 'review code',
    outputFormat: 'stream-json',
    inputFormat: 'stream-json',
    verbose: true,
    agents: '{"reviewer":{}}',
    agent: 'reviewer',
    includeHookEvents: true,
  });

  assert.ok(args.includes('--input-format'));
  assert.ok(args.includes('--verbose'));
  assert.ok(args.includes('--agents'));
  assert.ok(args.includes('--agent'));
  assert.ok(args.includes('--include-hook-events'));
});

test('_buildArgs - bg 标志', () => {
  const bridge = new ClaudeBridge();
  const args = bridge._buildArgs({ prompt: 'task', bg: true });

  assert.ok(args.includes('--bg'));
});

test('_buildArgs - model 优先级：参数 > 实例', () => {
  const bridge = new ClaudeBridge({ model: 'default-model' });
  const args1 = bridge._buildArgs({ model: 'override-model' });
  const args2 = bridge._buildArgs({});

  assert.ok(args1.includes('override-model'));
  assert.ok(args2.includes('default-model'));
});

// ── 链式调用组合 ───────────────────────────────────────────

test('链式组合 - MCP + Hooks + Agent', () => {
  const bridge = new ClaudeBridge()
    .withMCP('memory', { command: 'node', args: ['s.js'] })
    .withHooks(() => {})
    .withAgent('reviewer', { description: 'reviewer' });

  assert.strictEqual(bridge._mcpServers.length, 1);
  assert.strictEqual(typeof bridge._hookHandler, 'function');
  assert.ok(bridge._agents.reviewer);
});
