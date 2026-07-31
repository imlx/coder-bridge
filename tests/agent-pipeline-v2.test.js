/**
 * AgentPipeline v2 测试
 *
 * 覆盖 v2 增强功能：条件路由(when)、失败重试(retry)、错误恢复(onError)、步骤跳转(goto)
 * 使用 mock registry 和 mock bridge，不依赖真实 Claude Code。
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AgentPipeline } from '../src/agent-pipeline.js';

// --- Mock helpers ---

function createMockRegistry(agents = {}) {
  const names = Object.keys(agents);
  return {
    has: (name) => names.includes(name),
    get: (name) => agents[name] || null,
    list: () => names
  };
}

function createMockBridge(responses = {}) {
  const callLog = [];
  return {
    callLog,
    runAs: async (agentName, task) => {
      callLog.push({ agentName, task });
      const fn = responses[agentName];
      if (fn) return fn(task);
      return task;
    }
  };
}

// --- Tests ---

describe('AgentPipeline v2', () => {
  let registry;
  let bridge;

  beforeEach(() => {
    registry = createMockRegistry({
      'analyst': {},
      'writer': {},
      'reviewer': {}
    });
    bridge = createMockBridge();
  });

  describe('线性流水线', () => {
    it('前一步输出作为后一步输入', async () => {
      bridge = createMockBridge({
        'analyst': () => '分析结果',
        'writer': (task) => `基于"${task}"写完`
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input)
        .step('writer', (input) => input);

      const result = await pipeline.run(bridge, '需求文档');

      assert.equal(result.success, true);
      assert.equal(result.final, '基于"分析结果"写完');
      assert.equal(result.completedCount, 2);
      assert.equal(result.skippedCount, 0);
      assert.equal(bridge.callLog.length, 2);
      assert.equal(bridge.callLog[0].agentName, 'analyst');
      assert.equal(bridge.callLog[1].agentName, 'writer');
    });

    it('单步骤流水线', async () => {
      bridge = createMockBridge({
        'analyst': () => '完成'
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input);

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, true);
      assert.equal(result.final, '完成');
      assert.equal(result.completedCount, 1);
    });
  });

  describe('条件路由 (when)', () => {
    it('when 返回 false 时跳过步骤', async () => {
      bridge = createMockBridge({
        'analyst': () => '分析结果',
        'reviewer': () => '审核通过'
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input, { name: 'analyze' })
        .step('reviewer', (input) => input, { name: 'review', when: () => false })
        .step('analyst', (input) => input, { name: 'finalize' });

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, true);
      assert.equal(result.completedCount, 2);
      assert.equal(result.skippedCount, 1);

      const reviewStep = result.steps.find(s => s.name === 'review');
      assert.equal(reviewStep.status, 'skipped');
      assert.ok(reviewStep.skippedReason);
    });

    it('when 返回 true 时正常执行', async () => {
      bridge = createMockBridge({
        'analyst': () => '分析结果',
        'reviewer': () => '审核通过'
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input)
        .step('reviewer', (input) => input, { when: () => true });

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, true);
      assert.equal(result.completedCount, 2);
      assert.equal(result.skippedCount, 0);
    });
  });

  describe('失败重试 (retry)', () => {
    it('步骤失败后自动重试，最终成功标记 recovered', async () => {
      let callCount = 0;
      bridge = createMockBridge({
        'analyst': () => {
          callCount++;
          if (callCount < 3) throw new Error('临时失败');
          return '第三次成功';
        }
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input, { retry: 3, retryDelay: 10 });

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, true);
      assert.equal(result.final, '第三次成功');
      assert.equal(callCount, 3);

      const step = result.steps[0];
      assert.equal(step.status, 'done');
    });

    it('重试耗尽后标记为 error', async () => {
      bridge = createMockBridge({
        'analyst': () => { throw new Error('永久失败'); }
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input, { retry: 2, retryDelay: 10 });

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, false);
      assert.equal(result.completedCount, 0);

      const step = result.steps[0];
      assert.equal(step.status, 'error');
    });
  });

  describe('错误恢复 (onError)', () => {
    it('onError 提供 fallback 输出，流水线继续', async () => {
      bridge = createMockBridge({
        'analyst': () => { throw new Error('失败'); },
        'writer': (task) => `基于"${task}"写完`
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input, { onError: () => '兜底分析结果' })
        .step('writer', (input) => input);

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, true);
      assert.equal(result.final, '基于"兜底分析结果"写完');

      const analyzeStep = result.steps[0];
      assert.equal(analyzeStep.status, 'done');
      assert.equal(analyzeStep.recovered, true);
    });
  });

  describe('步骤跳转 (goto)', () => {
    it('goto 跳过中间步骤直接到达目标', async () => {
      bridge = createMockBridge({
        'analyst': () => '分析完成',
        'reviewer': () => '审核完成',
        'writer': (task) => `写完:${task}`
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => input, { name: 'analyze', goto: () => 'write' })
        .step('reviewer', (input) => input, { name: 'review' })
        .step('writer', (input) => input, { name: 'write' });

      const result = await pipeline.run(bridge, '需求');

      assert.equal(result.success, true);
      assert.equal(result.final, '写完:分析完成');
      assert.equal(result.completedCount, 2);
      assert.equal(result.skippedCount, 0);

      const reviewStep = result.steps.find(s => s.name === 'review');
      assert.equal(reviewStep.status, 'pending');
    });
  });

  describe('函数式步骤', () => {
    it('task 为函数时用其返回值作为 bridge 的 task 参数', async () => {
      bridge = createMockBridge({
        'analyst': (task) => task.toUpperCase(),
        'writer': (task) => `[${task}]`
      });

      const pipeline = new AgentPipeline(registry)
        .step('analyst', (input) => `处理:${input}`)
        .step('writer', (input) => input);

      const result = await pipeline.run(bridge, 'hello');

      assert.equal(result.success, true);
      assert.equal(result.final, '[处理:HELLO]');
      assert.equal(bridge.callLog.length, 2);
      assert.equal(bridge.callLog[0].agentName, 'analyst');
      assert.equal(bridge.callLog[1].agentName, 'writer');
    });
  });
});
