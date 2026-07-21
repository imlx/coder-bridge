/**
 * BgAgent 单元测试
 *
 * 全部使用 mock bridge，不依赖真实 Claude Code CLI。
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { BgAgent, AgentState, StateError, StagnationError } from '../src/bg-agent.js';

// ── Mock Bridge ────────────────────────────────────────────

function createMockBridge(overrides = {}) {
  const defaults = {
    // runBackground: 返回模拟的 shortId / sessionId
    runBackground: async (prompt) => ({
      shortId: 'abc12345',
      sessionId: 'abc12345-uuid-xxxx',
    }),
    // pollSession: 返回模拟状态
    pollSession: async (sessionId) => ({
      state: 'running',
      cwd: '/fake/worktree',
      sessionId,
    }),
    // resume: 返回模拟响应
    resume: async (sessionId, prompt) => ({
      content: `resumed: ${prompt}`,
      raw: { result: `resumed: ${prompt}` },
    }),
    // stop: 无操作
    stop: async (sessionId) => {},
  };

  return { ...defaults, ...overrides };
}

// ── 测试 ───────────────────────────────────────────────────

describe('BgAgent - 状态机', () => {
  let agent;

  beforeEach(() => {
    agent = new BgAgent({ bridge: createMockBridge() });
  });

  it('初始状态为 PENDING', () => {
    assert.equal(agent.state, AgentState.PENDING);
    assert.equal(agent.isTerminal(), false);
  });

  it('start() 将状态迁移到 RUNNING', async () => {
    await agent.start('do something');
    assert.equal(agent.state, AgentState.RUNNING);
    assert.equal(agent.session.shortId, 'abc12345');
    assert.ok(agent.session.startTime > 0);
  });

  it('poll() 在非 RUNNING 状态下抛 StateError', async () => {
    await assert.rejects(() => agent.poll(), (err) => {
      assert.equal(err.name, 'StateError');
      assert.equal(err.from, AgentState.PENDING);
      return true;
    });
  });

  it('resume() 在非 DONE/STOPPED 状态下抛 StateError', async () => {
    await agent.start('test');
    await assert.rejects(() => agent.resume('new prompt'), (err) => {
      assert.equal(err.name, 'StateError');
      return true;
    });
  });

  it('状态迁移 PENDING -> RUNNING -> DONE', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'done', cwd: '/fake', sessionId: 'x' }),
    });
    agent = new BgAgent({ bridge, pollInterval: 10 });

    await agent.start('task');
    await agent.poll();
    assert.equal(agent.state, AgentState.DONE);
    assert.ok(agent.isTerminal());
    assert.ok(agent.session.endTime > 0);
  });

  it('状态迁移 PENDING -> RUNNING -> ERROR', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'error', cwd: '/fake', sessionId: 'x' }),
    });
    agent = new BgAgent({ bridge, pollInterval: 10 });

    await agent.start('task');
    await agent.poll();
    assert.equal(agent.state, AgentState.ERROR);
  });

  it('状态迁移 PENDING -> RUNNING -> STOPPED', async () => {
    await agent.start('task');
    await agent.stop();
    assert.equal(agent.state, AgentState.STOPPED);
  });

  it('stop() 是幂等的', async () => {
    await agent.start('task');
    await agent.stop();
    await agent.stop(); // 第二次不抛错
    assert.equal(agent.state, AgentState.STOPPED);
  });

  it('终态下无法再迁移', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'done', cwd: '/fake', sessionId: 'x' }),
    });
    agent = new BgAgent({ bridge });
    await agent.start('task');
    await agent.poll(); // -> DONE

    // DONE -> RUNNING 非法
    await assert.rejects(() => agent.start('another'), StateError);
  });
});

describe('BgAgent - 轮询与等待', () => {
  it('waitForCompletion 在 done 时正常返回', async () => {
    let pollNum = 0;
    const bridge = createMockBridge({
      pollSession: async () => {
        pollNum++;
        return {
          state: pollNum >= 3 ? 'done' : 'running',
          cwd: '/fake',
          sessionId: 'x',
        };
      },
    });

    const agent = new BgAgent({ bridge, pollInterval: 10 });
    await agent.start('task');
    const result = await agent.waitForCompletion();

    assert.equal(result.state, AgentState.DONE);
    assert.equal(result.pollCount, 3);
    assert.ok(result.duration >= 0);
  });

  it('waitForCompletion 在达到 maxPolls 时返回 TIMEOUT', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'running', cwd: '/fake', sessionId: 'x' }),
    });

    const agent = new BgAgent({ bridge, pollInterval: 10, maxPolls: 3 });
    await agent.start('task');
    const result = await agent.waitForCompletion();

    assert.equal(result.state, AgentState.TIMEOUT);
    assert.equal(result.pollCount, 3);
  });

  it('waitForCompletion 在停滞时抛 StagnationError', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'running', cwd: null, sessionId: 'x' }),
    });

    const agent = new BgAgent({
      bridge,
      pollInterval: 10,
      stagnationThreshold: 3,
      maxPolls: 100,
    });
    await agent.start('task');

    await assert.rejects(() => agent.waitForCompletion(), (err) => {
      assert.equal(err.name, 'StagnationError');
      assert.equal(err.sessionId, 'abc12345-uuid-xxxx');
      return true;
    });
    assert.equal(agent.state, AgentState.ERROR);
  });

  it('文件变化重置停滞计数', async () => {
    let pollNum = 0;
    const bridge = createMockBridge({
      pollSession: async () => {
        pollNum++;
        // 模拟前两次 cwd 为 null（无文件），第三次给 cwd 让 _checkFileChange 首次记录
        return {
          state: 'running',
          cwd: pollNum <= 2 ? null : '/fake',
          sessionId: 'x',
        };
      },
    });

    const agent = new BgAgent({
      bridge,
      pollInterval: 10,
      stagnationThreshold: 5,
      maxPolls: 4,
    });
    await agent.start('task');
    const result = await agent.waitForCompletion();

    // 4 次轮询未达停滞阈值，走 TIMEOUT
    assert.equal(result.state, AgentState.TIMEOUT);
    // 停滞计数不会一直增长（cwd 变化重置）
    assert.ok(agent._stagnationCount < agent.stagnationThreshold);
  });
});

describe('BgAgent - 事件回调', () => {
  it('onStart 在 start 时触发', async () => {
    let called = false;
    let capturedState = null;
    const agent = new BgAgent({
      bridge: createMockBridge(),
      callbacks: {
        onStart: (metrics) => {
          called = true;
          capturedState = metrics.state;
        },
      },
    });

    await agent.start('task');
    assert.ok(called);
    assert.equal(capturedState, AgentState.RUNNING);
  });

  it('onComplete 在 done 时触发', async () => {
    let called = false;
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'done', cwd: '/fake', sessionId: 'x' }),
    });
    const agent = new BgAgent({
      bridge,
      pollInterval: 10,
      callbacks: { onComplete: () => { called = true; } },
    });

    await agent.start('task');
    await agent.poll();
    assert.ok(called);
  });

  it('onStop 在 stop 时触发', async () => {
    let called = false;
    const agent = new BgAgent({
      bridge: createMockBridge(),
      callbacks: { onStop: () => { called = true; } },
    });

    await agent.start('task');
    await agent.stop();
    assert.ok(called);
  });

  it('onStagnation 在停滞时触发', async () => {
    let called = false;
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'running', cwd: null, sessionId: 'x' }),
    });
    const agent = new BgAgent({
      bridge,
      pollInterval: 10,
      stagnationThreshold: 2,
      maxPolls: 100,
      callbacks: { onStagnation: () => { called = true; } },
    });

    await agent.start('task');
    try {
      await agent.waitForCompletion();
    } catch {
      // 预期抛 StagnationError
    }
    assert.ok(called);
  });
});

describe('BgAgent - resume', () => {
  it('DONE 状态下可以 resume', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'done', cwd: '/fake', sessionId: 'x' }),
    });
    const agent = new BgAgent({ bridge, pollInterval: 10 });
    await agent.start('first task');
    await agent.poll(); // -> DONE

    const result = await agent.resume('what did you do?');
    assert.equal(result.content, 'resumed: what did you do?');
  });

  it('STOPPED 状态下可以 resume', async () => {
    const agent = new BgAgent({ bridge: createMockBridge() });
    await agent.start('task');
    await agent.stop(); // -> STOPPED

    const result = await agent.resume('continue');
    assert.equal(result.content, 'resumed: continue');
  });

  it('TIMEOUT 状态下不能 resume', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'running', cwd: null, sessionId: 'x' }),
    });
    const agent = new BgAgent({ bridge, pollInterval: 10, maxPolls: 2 });
    await agent.start('task');
    await agent.waitForCompletion(); // -> TIMEOUT

    await assert.rejects(() => agent.resume('continue'), StateError);
  });
});

describe('BgAgent - getMetrics', () => {
  it('返回完整指标快照', async () => {
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'done', cwd: '/fake/work', sessionId: 'x' }),
    });
    const agent = new BgAgent({ bridge, pollInterval: 10, stagnationThreshold: 5 });
    await agent.start('test prompt');
    await agent.poll();

    const metrics = agent.getMetrics();
    assert.equal(metrics.state, AgentState.DONE);
    assert.equal(metrics.shortId, 'abc12345');
    assert.equal(metrics.sessionId, 'abc12345-uuid-xxxx');
    assert.equal(metrics.cwd, '/fake/work');
    assert.equal(metrics.prompt, 'test prompt');
    assert.ok(metrics.startTime > 0);
    assert.ok(metrics.endTime >= metrics.startTime);
    assert.equal(metrics.pollCount, 1);
    assert.equal(metrics.stagnationCount, 0);
    assert.equal(metrics.stagnationThreshold, 5);
    assert.ok(Array.isArray(metrics.pollHistory));
    assert.equal(metrics.pollHistory.length, 1);
    assert.equal(metrics.pollHistory[0].poll, 1);
    assert.equal(metrics.pollHistory[0].state, 'done');
  });
});

describe('BgAgent - autoCleanup', () => {
  it('autoCleanup=true 在 TIMEOUT 时自动 stop', async () => {
    let stopCalled = false;
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'running', cwd: null, sessionId: 'x' }),
      stop: async () => { stopCalled = true; },
    });

    const agent = new BgAgent({
      bridge,
      pollInterval: 10,
      maxPolls: 2,
      autoCleanup: true,
    });
    await agent.start('task');
    await agent.waitForCompletion();

    assert.equal(agent.state, AgentState.TIMEOUT);
    assert.ok(stopCalled, 'bridge.stop should have been called');
  });

  it('autoCleanup=true 在停滞时自动 stop', async () => {
    let stopCalled = false;
    const bridge = createMockBridge({
      pollSession: async () => ({ state: 'running', cwd: null, sessionId: 'x' }),
      stop: async () => { stopCalled = true; },
    });

    const agent = new BgAgent({
      bridge,
      pollInterval: 10,
      stagnationThreshold: 2,
      maxPolls: 100,
      autoCleanup: true,
    });
    await agent.start('task');
    try {
      await agent.waitForCompletion();
    } catch {
      // StagnationError
    }

    assert.ok(stopCalled, 'bridge.stop should have been called on stagnation');
  });
});
