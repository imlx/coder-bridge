/**
 * AgentPipeline 测试
 *
 * 使用 mock registry 和 mock bridge，不依赖真实 Claude Code。
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AgentPipeline } from '../src/agent-pipeline.js';
import { AgentRegistry } from '../src/agent-registry.js';

// ── Mock 工厂 ─────────────────────────────────────────────

function createMockBridge(callLog = []) {
  return {
    runAs(agentName, task) {
      callLog.push({ agent: agentName, task });
      // 模拟 agent 处理：返回角色名 + 任务摘要
      return Promise.resolve(`[${agentName}] done: ${task.slice(0, 20)}...`);
    },
  };
}

function createFailingBridge(failOnAgent, callLog = []) {
  return {
    runAs(agentName, task) {
      callLog.push({ agent: agentName, task });
      if (agentName === failOnAgent) {
        return Promise.reject(new Error(`Simulated failure for ${agentName}`));
      }
      return Promise.resolve(`[${agentName}] done: ${task.slice(0, 20)}...`);
    },
  };
}

// ── 测试 ─────────────────────────────────────────────────

describe('AgentPipeline', () => {
  let registry;

  beforeEach(() => {
    registry = new AgentRegistry();
  });

  describe('constructor', () => {
    it('应该接受有效的 AgentRegistry 实例', () => {
      const pipeline = new AgentPipeline(registry);
      assert.ok(pipeline);
      assert.equal(pipeline.length, 0);
    });

    it('应该拒绝非 registry 对象', () => {
      assert.throws(() => new AgentPipeline(null), /requires an AgentRegistry/);
      assert.throws(() => new AgentPipeline({}), /requires an AgentRegistry/);
      assert.throws(() => new AgentPipeline({ has: () => {} }), /requires an AgentRegistry/);
    });
  });

  describe('step()', () => {
    it('应该添加已注册的角色作为步骤', () => {
      const pipeline = new AgentPipeline(registry);
      pipeline.step('reviewer', '审查代码');
      assert.equal(pipeline.length, 1);
      assert.deepEqual(pipeline.agents(), ['reviewer']);
    });

    it('应该支持链式调用', () => {
      const pipeline = new AgentPipeline(registry)
        .step('architect', '设计')
        .step('coder', '实现')
        .step('reviewer', '审查');
      assert.equal(pipeline.length, 3);
      assert.deepEqual(pipeline.agents(), ['architect', 'coder', 'reviewer']);
    });

    it('应该拒绝未注册的角色', () => {
      const pipeline = new AgentPipeline(registry);
      assert.throws(() => pipeline.step('nonexistent', 'task'), /not registered/);
    });

    it('应该支持函数作为任务模板', () => {
      const pipeline = new AgentPipeline(registry);
      pipeline.step('reviewer', (prev) => `审查: ${prev}`);
      assert.equal(pipeline.length, 1);
    });
  });

  describe('run() - 正常流程', () => {
    it('应该按顺序执行所有步骤', async () => {
      const callLog = [];
      const bridge = createMockBridge(callLog);

      const pipeline = new AgentPipeline(registry)
        .step('architect', (input) => `设计: ${input}`)
        .step('coder', (input) => `实现: ${input}`)
        .step('reviewer', (input) => `审查: ${input}`);

      const result = await pipeline.run(bridge, '用户需求');

      assert.equal(result.success, true);
      assert.equal(result.completedCount, 3);
      assert.equal(callLog.length, 3);

      // 第一步收到的应该是初始输入经过 taskFn 处理后的结果
      assert.ok(callLog[0].task.includes('设计: 用户需求'));
      // 第二步应该收到第一步的输出
      assert.ok(callLog[1].task.includes('实现: [architect]'));
      // 第三步应该收到第二步的输出
      assert.ok(callLog[2].task.includes('审查: [coder]'));
    });

    it('应该将前一步输出作为后一步输入', async () => {
      const callLog = [];
      const bridge = createMockBridge(callLog);

      const pipeline = new AgentPipeline(registry)
        .step('reviewer', (input) => `审查 ${input}`)
        .step('fixer', (input) => `修复 ${input}`);

      await pipeline.run(bridge, '代码');

      // fixer 的 taskFn 接收的是 reviewer 的 runAs 返回值
      assert.ok(callLog[1].task.includes('修复 [reviewer]'));
    });

    it('所有步骤状态应为 done', async () => {
      const bridge = createMockBridge();
      const pipeline = new AgentPipeline(registry)
        .step('reviewer', '审查')
        .step('fixer', '修复');

      const result = await pipeline.run(bridge, 'input');

      assert.equal(result.steps[0].status, 'done');
      assert.equal(result.steps[1].status, 'done');
      assert.ok(result.steps[0].result);
      assert.ok(result.steps[1].result);
    });

    it('final 应为最后一步的输出', async () => {
      const bridge = createMockBridge();
      const pipeline = new AgentPipeline(registry).step('reviewer', '审查');

      const result = await pipeline.run(bridge, 'input');

      assert.ok(result.final.includes('[reviewer]'));
    });

    it('单步流水线应该正常工作', async () => {
      const bridge = createMockBridge();
      const pipeline = new AgentPipeline(registry).step('reviewer', '审查');

      const result = await pipeline.run(bridge, 'code');

      assert.equal(result.success, true);
      assert.equal(result.completedCount, 1);
    });
  });

  describe('run() - 错误处理', () => {
    it('默认遇错停止，后续步骤标记为 skipped', async () => {
      const bridge = createFailingBridge('coder');

      const pipeline = new AgentPipeline(registry)
        .step('architect', '设计')
        .step('coder', '实现')
        .step('reviewer', '审查');

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, false);
      assert.equal(result.completedCount, 1);
      assert.equal(result.steps[0].status, 'done');
      assert.equal(result.steps[1].status, 'error');
      assert.equal(result.steps[2].status, 'skipped');
      assert.ok(result.steps[1].error.includes('Simulated failure'));
    });

    it('continueOnError=true 时遇错继续执行', async () => {
      const bridge = createFailingBridge('coder');

      const pipeline = new AgentPipeline(registry)
        .step('architect', (i) => i)
        .step('coder', (i) => i)
        .step('reviewer', (i) => i);

      const result = await pipeline.run(bridge, '需求', { continueOnError: true });

      assert.equal(result.success, false);
      assert.equal(result.completedCount, 2); // architect + reviewer 成功，coder 失败
      assert.equal(result.steps[0].status, 'done');
      assert.equal(result.steps[1].status, 'error');
      assert.equal(result.steps[2].status, 'done');
    });

    it('final 应为最后成功步骤的输出', async () => {
      const bridge = createFailingBridge('coder');

      const pipeline = new AgentPipeline(registry)
        .step('architect', '设计')
        .step('coder', '实现');

      const result = await pipeline.run(bridge, '需求');

      // coder 失败，final 应为 architect 的输出
      assert.ok(result.final.includes('[architect]'));
    });

    it('应该拒绝无效的 bridge', async () => {
      const pipeline = new AgentPipeline(registry).step('reviewer', '审查');
      await assert.rejects(() => pipeline.run(null, 'input'), /runAs/);
      await assert.rejects(() => pipeline.run({}, 'input'), /runAs/);
    });
  });

  describe('reset()', () => {
    it('应该清除所有步骤的运行时状态', async () => {
      const bridge = createMockBridge();
      const pipeline = new AgentPipeline(registry).step('reviewer', '审查');

      await pipeline.run(bridge, 'input');
      assert.equal(pipeline._steps[0].status, 'done');

      pipeline.reset();
      assert.equal(pipeline._steps[0].status, 'pending');
      assert.equal(pipeline._steps[0].result, undefined);
      assert.equal(pipeline._steps[0].error, undefined);
    });

    it('reset 后可以重新执行', async () => {
      const callLog = [];
      const bridge = createMockBridge(callLog);
      const pipeline = new AgentPipeline(registry).step('reviewer', '审查');

      await pipeline.run(bridge, 'first');
      pipeline.reset();
      await pipeline.run(bridge, 'second');

      assert.equal(callLog.length, 2);
    });
  });

  describe('describe()', () => {
    it('应该返回可读的流水线描述', () => {
      const pipeline = new AgentPipeline(registry)
        .step('architect', '设计')
        .step('coder', '实现')
        .step('reviewer', '审查');

      const desc = pipeline.describe();
      assert.ok(desc.includes('architect'));
      assert.ok(desc.includes('coder'));
      assert.ok(desc.includes('reviewer'));
      assert.ok(desc.includes('->'));
    });

    it('空流水线应返回 empty 标记', () => {
      const pipeline = new AgentPipeline(registry);
      assert.equal(pipeline.describe(), 'AgentPipeline(empty)');
    });
  });

  describe('与 AgentRegistry 自定义角色集成', () => {
    it('应该支持注册自定义角色后在流水线中使用', () => {
      registry.register('security-auditor', {
        description: '安全审计',
        prompt: 'You are a security auditor.',
      });

      const pipeline = new AgentPipeline(registry)
        .step('reviewer', '代码审查')
        .step('security-auditor', '安全审计');

      assert.equal(pipeline.length, 2);
      assert.deepEqual(pipeline.agents(), ['reviewer', 'security-auditor']);
    });
  });

  describe('边界情况', () => {
    it('空流水线 run 应返回 success=true', async () => {
      const bridge = createMockBridge();
      const pipeline = new AgentPipeline(registry);

      const result = await pipeline.run(bridge, 'input');

      assert.equal(result.success, true);
      assert.equal(result.completedCount, 0);
      assert.equal(result.steps.length, 0);
      assert.equal(result.final, 'input');
    });

    it('字符串任务模板应该不依赖前一步输出', async () => {
      const callLog = [];
      const bridge = createMockBridge(callLog);

      const pipeline = new AgentPipeline(registry)
        .step('reviewer', '固定任务')
        .step('fixer', '另一个固定任务');

      await pipeline.run(bridge, 'whatever');

      assert.equal(callLog[0].task, '固定任务');
      assert.equal(callLog[1].task, '另一个固定任务');
    });
  });
});
