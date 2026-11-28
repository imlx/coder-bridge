/**
 * AgentPipeline parallel() 测试
 * 
 * 测试多 agent 并发处理同一输入，结果合并为数组传给下一步。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { AgentPipeline } from '../src/agent-pipeline.js';

// ── Mock bridge: records calls, returns configurable results ──
function createMockBridge(responses = {}) {
  const calls = [];
  const bridge = {
    async runAs(agentName, taskText) {
      calls.push({ agentName, taskText });
      // Allow per-agent custom responses
      if (responses[agentName]) {
        const resp = responses[agentName];
        if (resp instanceof Error) throw resp;
        return typeof resp === 'function' ? resp(taskText) : resp;
      }
      return `${agentName} processed: ${taskText}`;
    },
    calls
  };
  return bridge;
}

// ── Mock registry ──
function createMockRegistry(agentNames = ['analyst', 'writer', 'reviewer', 'translator', 'summarizer']) {
  const agents = new Map();
  for (const name of agentNames) {
    agents.set(name, { name, description: `Mock agent ${name}` });
  }
  return {
    has: (name) => agents.has(name),
    get: (name) => agents.get(name),
    list: () => Array.from(agents.values())
  };
}

describe('AgentPipeline parallel()', () => {

  test('基础并行：多个 agent 并发处理同一输入，结果为数组', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge({
      analyst: '分析结果A',
      writer: '写作结果B',
      reviewer: '审查结果C'
    });

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer', 'reviewer'], '处理这段文本');

    const result = await pipeline.run(bridge, '输入文本');

    assert.strictEqual(result.success, true);
    assert.ok(Array.isArray(result.final), 'parallel result should be an array');
    assert.strictEqual(result.final.length, 3);
    assert.strictEqual(result.final[0], '分析结果A');
    assert.strictEqual(result.final[1], '写作结果B');
    assert.strictEqual(result.final[2], '审查结果C');
    // Each agent received the same input
    assert.strictEqual(bridge.calls.length, 3);
    assert.ok(bridge.calls.every(c => c.taskText === '处理这段文本'));
  });

  test('并行 + 串行混合：并行结果作为数组传给后续串行步骤', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge({
      analyst: '分析A',
      writer: '写作B',
      summarizer: (input) => `总结: ${input}`
    });

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '分析这段文本')
      .step('summarizer', (input) => `总结: ${Array.isArray(input) ? input.join('|') : input}`);

    const result = await pipeline.run(bridge, '输入文本');

    assert.strictEqual(result.success, true);
    // 串行步骤必须真的收到并行结果组成的数组
    const summarizerCall = bridge.calls.find((c) => c.agentName === 'summarizer');
    assert.ok(summarizerCall, 'summarizer should be called');
    assert.strictEqual(summarizerCall.taskText, '总结: 分析A|写作B');
    assert.strictEqual(result.final, '总结: 总结: 分析A|写作B');
    // 3 calls total: 2 parallel + 1 serial
    assert.strictEqual(bridge.calls.length, 3);
  });

  test('并行步骤的 when 条件跳过', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge();

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '处理文本', {
        when: (input) => false  // always skip
      })
      .step('reviewer', '审查');

    const result = await pipeline.run(bridge, '输入文本');

    assert.strictEqual(result.success, true);
    // Parallel step skipped, only reviewer runs
    assert.strictEqual(bridge.calls.length, 1);
    assert.strictEqual(bridge.calls[0].agentName, 'reviewer');
    // 跳过的并行步骤计入 skippedCount
    assert.strictEqual(result.skippedCount, 1);
    assert.strictEqual(result.steps[0].status, 'skipped');
  });

  test('并行步骤的 retry 重试恢复', async () => {
    const registry = createMockRegistry();
    let callCount = 0;
    const bridge = createMockBridge({
      analyst: '分析A',
      writer: (input) => {
        callCount++;
        if (callCount < 3) throw new Error('writer failed');
        return '写作B';
      },
      reviewer: '审查C'
    });

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer', 'reviewer'], '处理文本', {
        retry: 3,
        retryDelay: 0
      });

    const result = await pipeline.run(bridge, '输入文本');

    assert.strictEqual(result.success, true);
    assert.ok(Array.isArray(result.final));
    assert.strictEqual(result.final.length, 3);
  });

  test('并行步骤的 onError 兜底', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge({
      analyst: '分析A',
      writer: () => { throw new Error('writer always fails'); },
      reviewer: '审查C'
    });

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer', 'reviewer'], '处理文本', {
        retry: 0,
        onError: (err, input) => ['分析A', 'FALLBACK', '审查C']
      });

    const result = await pipeline.run(bridge, '输入文本');

    assert.strictEqual(result.success, true);
    assert.ok(Array.isArray(result.final));
    // onError provides fallback array
    assert.strictEqual(result.final[1], 'FALLBACK');
  });

  test('空 agents 数组抛出错误', () => {
    const registry = createMockRegistry();
    assert.throws(
      () => new AgentPipeline(registry).parallel([], 'task'),
      /non-empty agents array/
    );
  });

  test('report 包含并行步骤信息', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge();

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '处理文本', { name: 'parallel-step' })
      .step('reviewer', '审查');

    const result = await pipeline.run(bridge, '输入文本');
    assert.strictEqual(result.success, true);

    const report = pipeline.report();
    assert.strictEqual(report.totalSteps, 2);
    assert.strictEqual(report.completedCount, 2);
    const parallelStep = report.steps[0];
    assert.ok(Array.isArray(parallelStep.agent), 'parallel step agent should be array');
    assert.strictEqual(parallelStep.agent.length, 2);
    assert.strictEqual(parallelStep.parallel, true);
    assert.strictEqual(report.steps[1].parallel, false);
  });

  test('函数式 task 在并行步骤中工作', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge();

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], (input) => `fn:${input}`);

    const result = await pipeline.run(bridge, '测试输入');

    assert.strictEqual(result.success, true);
    assert.ok(Array.isArray(result.final));
    // Both agents' taskFn should execute
    assert.strictEqual(result.final.length, 2);
  });

  test('并行是真正的并发：所有 agent 都在任一完成前启动', async () => {
    const registry = createMockRegistry();
    const started = [];
    let releaseAll;
    const gate = new Promise((resolve) => { releaseAll = resolve; });

    const bridge = {
      calls: [],
      async runAs(agentName, taskText) {
        this.calls.push({ agentName, taskText });
        started.push(agentName);
        await gate; // 卡住，直到测试放行
        return `${agentName} done`;
      },
    };

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '并发任务');

    const runPromise = pipeline.run(bridge, '输入');

    // 等两个 agent 都进入 runAs：若实现是顺序执行，这里只会看到 1 个
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(started.length, 2, '两个 agent 应同时处于 in-flight');

    releaseAll();
    const result = await runPromise;
    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.final, ['analyst done', 'writer done']);
  });

  test('并行步骤的 retryDelay 生效', async () => {
    const registry = createMockRegistry();
    const times = [];
    let writerAttempts = 0;

    const bridge = {
      calls: [],
      async runAs(agentName, taskText) {
        this.calls.push({ agentName, taskText });
        if (agentName === 'writer') {
          writerAttempts++;
          times.push(Date.now());
          if (writerAttempts < 2) throw new Error('writer failed once');
        }
        return `${agentName} ok`;
      },
    };

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '任务', { retry: 1, retryDelay: 60 });

    const result = await pipeline.run(bridge, '输入');

    assert.strictEqual(result.success, true);
    assert.strictEqual(writerAttempts, 2, 'writer 应执行两次');
    assert.ok(times[1] - times[0] >= 55, `重试应等待 retryDelay，实际 ${times[1] - times[0]}ms`);
  });

  test('并行步骤支持 goto 跳转到命名步骤', async () => {
    const registry = createMockRegistry();
    const bridge = createMockBridge({
      analyst: 'A',
      writer: 'B',
      reviewer: 'R',
      summarizer: 'S',
    });

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '并行', { name: 'fanout', goto: () => 'collect' })
      .step('reviewer', '审查', { name: 'review' })
      .step('summarizer', (input) => `汇总:${Array.isArray(input) ? input.join('+') : input}`, {
        name: 'collect',
      });

    const result = await pipeline.run(bridge, '输入');

    assert.strictEqual(result.success, true);
    // 并行后直接跳到 collect，reviewer 不应被调用
    assert.ok(!bridge.calls.some((c) => c.agentName === 'reviewer'), 'reviewer 应被跳过');
    const summarizerCall = bridge.calls.find((c) => c.agentName === 'summarizer');
    assert.ok(summarizerCall, 'summarizer 应被调用');
    assert.strictEqual(summarizerCall.taskText, '汇总:A+B');
  });

  test('并行重试等待所有 in-flight agent 落定后再重试（无重叠）', async () => {
    const registry = createMockRegistry();
    const analystStart = [];
    let writerAttempts = 0;

    const bridge = {
      calls: [],
      async runAs(agentName, taskText) {
        this.calls.push({ agentName, taskText });
        if (agentName === 'analyst') {
          analystStart.push(Date.now());
          await new Promise((r) => setTimeout(r, 30));
          return 'A';
        }
        writerAttempts++;
        if (writerAttempts < 2) throw new Error('writer fail');
        return 'B';
      },
    };

    const pipeline = new AgentPipeline(registry)
      .parallel(['analyst', 'writer'], '任务', { retry: 1, retryDelay: 0 });

    const result = await pipeline.run(bridge, '输入');

    assert.strictEqual(result.success, true);
    assert.deepStrictEqual(result.final, ['A', 'B']);
    assert.strictEqual(analystStart.length, 2, 'analyst 应执行两次');
    // Promise.all：writer 立即 reject → 重试立刻开始，差值接近 0
    // allSettled：第一次的 analyst 30ms 后才落定 → 差值 >= 30ms
    assert.ok(
      analystStart[1] - analystStart[0] >= 25,
      `重试不应与上一次尝试重叠，实际间隔 ${analystStart[1] - analystStart[0]}ms`
    );
  });
});
