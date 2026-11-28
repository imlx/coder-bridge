/**
 * AgentPipeline - 多 Agent 流水线编排
 *
 * 将多个 Agent 角色串联成一条流水线，前一步的输出作为后一步的输入。
 * 这是 Level 5 架构文档演进计划中期的第一步："多 agent 流水线"。
 *
 * 增强功能（v2）：
 *   - 条件路由 (when)：根据条件跳过步骤
 *   - 失败重试 (retry)：步骤失败时自动重试
 *   - 错误恢复 (onError)：提供 fallback 输出，不中断流水线
 *   - 步骤跳转 (goto)：执行完成后跳转到指定命名步骤
 *   - 执行报告 (report)：详细的执行状态报告
 *
 * 典型用法：
 *   const pipeline = new AgentPipeline(registry)
 *     .step('architect', (input) => `设计方案: ${input}`)
 *     .step('coder', (input) => `实现: ${input}`, {
 *       retry: 2,                    // 失败重试 2 次
 *       onError: (err) => 'fallback' // 错误恢复
 *     })
 *     .step('reviewer', (input) => `审查: ${input}`, {
 *       when: (input) => input.length > 10  // 条件执行
 *     });
 *
 *   const { results, final } = await pipeline.run(bridge, '用户需求描述');
 *
 * 设计原则：
 *   - 声明式编排：step() 只记录"谁做什么"，不执行
 *   - 模板函数：每步的 task 是 (prevOutput) => string，支持上下文传递
 *   - 可中断：run() 返回所有步骤结果，失败步骤标记 error
 *   - 与 AgentRegistry + ClaudeBridge 解耦：Pipeline 只管编排顺序和上下文传递
 *   - 向后兼容：step(agent, task) 无 options 时行为与 v1 完全一致
 *
 * 运行：import { AgentPipeline } from './agent-pipeline.js'
 */

import { RegistryError } from './agent-registry.js';

/**
 * @typedef {Object} PipelineStep
 * @property {string} agent - 角色名称
 * @property {function(string): string} taskFn - 任务模板函数
 * @property {string} [status] - 运行时状态：pending|running|done|error|skipped
 * @property {*} [result] - 执行结果
 * @property {string} [error] - 错误信息
 * @property {string|null} [name] - 步骤名称（用于 goto 跳转）
 * @property {function|null} [when] - 条件谓词，返回 false 时跳过该步
 * @property {number} [retry] - 失败重试次数（0=不重试）
 * @property {number} [retryDelay] - 重试间隔（毫秒）
 * @property {function|null} [onError] - 错误恢复函数，返回值作为该步输出
 * @property {function|null} [goto] - 步骤完成后跳转到指定命名步骤
 * @property {number} [attempts] - 实际尝试次数
 * @property {string|null} [skippedReason] - 跳过原因
 * @property {boolean} [recovered] - 是否通过 onError 恢复
 */

/**
 * @typedef {Object} PipelineResult
 * @property {PipelineStep[]} steps - 每步的执行状态和结果
 * @property {*} final - 最后一步的输出（失败时为最后成功步的输出）
 * @property {boolean} success - 是否全部步骤成功（无 error 状态）
 * @property {number} completedCount - 成功完成的步骤数
 * @property {number} skippedCount - 跳过的步骤数
 */

/** goto 循环保护：最大迭代次数 */
const MAX_ITERATIONS = 1000;

export class AgentPipeline {
  /**
   * 创建一条流水线。
   * @param {object} registry - AgentRegistry 实例（用于验证角色存在性）
   */
  constructor(registry) {
    if (!registry || typeof registry.has !== 'function' || typeof registry.get !== 'function') {
      throw new RegistryError('AgentPipeline requires an AgentRegistry instance');
    }
    this._registry = registry;
    /** @type {PipelineStep[]} */
    this._steps = [];
  }

  /**
   * 添加一个流水线步骤。
   * @param {string} agentName - 角色名称（必须在 registry 中已注册）
   * @param {function|string} task - 任务模板。函数则接收前一步输出；字符串则固定不变
   * @param {object} [options]
   * @param {string} [options.name] - 步骤名称（用于 goto 跳转目标）
   * @param {function(*, object): boolean} [options.when] - 条件谓词，返回 false 时跳过
   * @param {number} [options.retry=0] - 失败重试次数
   * @param {number} [options.retryDelay=0] - 重试间隔（毫秒）
   * @param {function(Error, *, object): *} [options.onError] - 错误恢复，返回值作为该步输出
   * @param {function(*, object): (string|null)} [options.goto] - 完成后跳转到命名步骤
   * @returns {AgentPipeline} this（链式）
   * @throws {RegistryError} 角色未注册
   */
  step(agentName, task, options = {}) {
    if (!this._registry.has(agentName)) {
      throw new RegistryError(
        `Agent not registered: ${agentName}. Available: ${this._registry.list().join(', ')}`
      );
    }

    const taskFn = typeof task === 'function' ? task : () => task;

    this._steps.push({
      agent: agentName,
      taskFn,
      status: 'pending',
      // 增强配置
      name: options.name || null,
      when: options.when || null,
      retry: options.retry || 0,
      retryDelay: options.retryDelay || 0,
      onError: options.onError || null,
      goto: options.goto || null,
      // 运行时状态
      attempts: 0,
      skippedReason: null,
      recovered: false,
    });

    return this;
  }

  /**
   * 添加一个并行步骤：多个 agent 用同一份输入并发执行，结果按顺序合并为数组传给下一步。
   * @param {string[]} agents - 并行执行的 agent 名称数组（必须在 registry 中已注册）
   * @param {function|string} task - 任务模板。函数则接收前一步输出；字符串则固定不变
   * @param {object} [options] - 与 step() 相同的选项（name/when/retry/retryDelay/onError/goto）
   *   注意：并行步骤的 retry 是整步重试——任一个 agent 失败时，先等所有 agent 落定，再重新执行全部 agent。
   * @returns {AgentPipeline} this（链式）
   * @throws {RegistryError} agents 为空数组，或角色未注册
   */
  parallel(agents, task, options = {}) {
    if (!Array.isArray(agents) || agents.length === 0) {
      throw new RegistryError('parallel() requires a non-empty agents array');
    }

    for (const agentName of agents) {
      if (!this._registry.has(agentName)) {
        throw new RegistryError(
          `Agent not registered: ${agentName}. Available: ${this._registry.list().join(', ')}`
        );
      }
    }

    const taskFn = typeof task === 'function' ? task : () => task;

    this._steps.push({
      agent: [...agents],
      taskFn,
      status: 'pending',
      // 增强配置
      name: options.name || null,
      when: options.when || null,
      retry: options.retry || 0,
      retryDelay: options.retryDelay || 0,
      onError: options.onError || null,
      goto: options.goto || null,
      // 运行时状态
      attempts: 0,
      skippedReason: null,
      recovered: false,
      parallel: true,
    });

    return this;
  }

  /**
   * 获取当前步骤数。
   * @returns {number}
   */
  get length() {
    return this._steps.length;
  }

  /**
   * 列出所有步骤的角色名称。
   * @returns {string[]}
   */
  agents() {
    return this._steps.map((s) => s.agent);
  }

  /**
   * 执行流水线。
   *
   * 依次执行每一步，前一步的输出作为后一步 taskFn 的输入。
   * 支持条件路由 (when)、失败重试 (retry)、错误恢复 (onError)、步骤跳转 (goto)。
   * 默认遇错停止（continueOnError=false 时遇错停止）。
   *
   * @param {object} bridge - ClaudeBridge 实例（需有 runAs 方法）
   * @param {string} initialInput - 初始输入（传给第一步的 taskFn）
   * @param {object} [options]
   * @param {boolean} [options.continueOnError=false] - 遇错是否继续后续步骤
   * @returns {Promise<PipelineResult>}
   */
  async run(bridge, initialInput, options = {}) {
    if (!bridge || typeof bridge.runAs !== 'function') {
      throw new RegistryError('Expected a ClaudeBridge instance with runAs() method');
    }

    const { continueOnError = false } = options;

    let currentInput = initialInput;
    let completedCount = 0;
    let skippedCount = 0;
    let lastSuccessOutput = initialInput;
    let hasError = false;

    /** @type {object} 执行上下文，供 when/onError/goto 回调使用 */
    const ctx = {
      initialInput,
      completedCount: 0,
      hasError: false,
    };

    let i = 0;
    let iterations = 0;

    while (i < this._steps.length) {
      // 循环保护
      if (++iterations > MAX_ITERATIONS) {
        throw new RegistryError(
          `Pipeline exceeded max iterations (${MAX_ITERATIONS}), possible goto loop`
        );
      }

      const step = this._steps[i];

      // 遇错停止逻辑
      if (hasError && !continueOnError) {
        step.status = 'skipped';
        step.skippedReason = 'previous-error';
        skippedCount++;
        i++;
        continue;
      }

      // 条件路由：when 为 false 时跳过
      if (step.when && !step.when(currentInput, ctx)) {
        step.status = 'skipped';
        step.skippedReason = 'when-condition-false';
        skippedCount++;
        i++;
        continue;
      }

      step.status = 'running';
      step.attempts = 0;

      let stepResult = null;
      let stepError = null;

      // 执行（含重试）
      const maxAttempts = step.retry + 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        step.attempts = attempt + 1;
        try {
          const taskText = step.taskFn(currentInput);
          if (step.parallel) {
            // 并行步骤：所有 agent 共用同一份输入并发执行，结果按 agents 顺序合并为数组。
            // 用 allSettled 而非 all：任一 agent 失败时先等其他 agent 落定再整步重试，
            // 避免上一次尝试的慢 agent 与下一次尝试重叠、造成重复副作用。
            const settled = await Promise.allSettled(
              step.agent.map((agentName) => bridge.runAs(agentName, taskText))
            );
            const failed = settled.find((r) => r.status === 'rejected');
            if (failed) throw failed.reason;
            stepResult = settled.map((r) => r.value);
          } else {
            stepResult = await bridge.runAs(step.agent, taskText);
          }
          stepError = null;
          break; // 成功，退出重试循环
        } catch (err) {
          stepError = err;
          // 非最后一次重试时等待
          if (attempt < maxAttempts - 1 && step.retryDelay > 0) {
            await new Promise((resolve) => setTimeout(resolve, step.retryDelay));
          }
        }
      }

      if (stepError) {
        // 所有重试耗尽
        if (step.onError) {
          // 错误恢复
          try {
            const fallback = step.onError(stepError, currentInput, ctx);
            step.result = fallback;
            step.status = 'done';
            step.error = null;
            step.recovered = true;
            currentInput = fallback;
            lastSuccessOutput = fallback;
            completedCount++;
          } catch (_recoveryErr) {
            step.status = 'error';
            step.error = stepError.message || String(stepError);
            hasError = true;
            ctx.hasError = true;
          }
        } else {
          step.status = 'error';
          step.error = stepError.message || String(stepError);
          hasError = true;
          ctx.hasError = true;
        }
      } else {
        step.result = stepResult;
        step.status = 'done';
        currentInput = stepResult;
        lastSuccessOutput = stepResult;
        completedCount++;
      }

      ctx.completedCount = completedCount;

      // 步骤跳转：goto 返回目标步骤名称时跳转
      if (step.status === 'done' && step.goto) {
        const targetName = step.goto(step.result, ctx);
        if (targetName) {
          const targetIndex = this._steps.findIndex((s) => s.name === targetName);
          if (targetIndex >= 0) {
            i = targetIndex;
            continue;
          }
          // 目标不存在时正常继续
        }
      }

      i++;
    }

    const hasAnyError = this._steps.some((s) => s.status === 'error');

    return {
      steps: this._steps.map((s) => ({ ...s })),
      final: lastSuccessOutput,
      success: !hasAnyError,
      completedCount,
      skippedCount,
    };
  }

  /**
   * 重置所有步骤状态（不删除步骤定义）。
   * 用于重新执行同一条流水线。
   * @returns {AgentPipeline} this
   */
  reset() {
    for (const step of this._steps) {
      step.status = 'pending';
      delete step.result;
      delete step.error;
      step.attempts = 0;
      step.skippedReason = null;
      step.recovered = false;
    }
    return this;
  }

  /**
   * 返回流水线的字符串描述（用于日志/调试）。
   * 增强版：标注条件(?)、重试(×N)、命名步骤(name)。
   * @returns {string}
   */
  describe() {
    if (this._steps.length === 0) return 'AgentPipeline(empty)';
    const chain = this._steps
      .map((s, i) => {
        const agentLabel = Array.isArray(s.agent) ? `[${s.agent.join('+')}]` : s.agent;
        let label = `${i + 1}.${agentLabel}`;
        if (s.name) label += `(${s.name})`;
        if (s.when) label += '?';
        if (s.retry) label += `x${s.retry + 1}`;
        return label;
      })
      .join(' -> ');
    return `AgentPipeline[${this._steps.length}]: ${chain}`;
  }

  /**
   * 生成详细执行报告（run() 调用后使用）。
   * @returns {object} 报告对象
   */
  report() {
    const steps = this._steps.map((s, i) => ({
      index: i,
      agent: s.agent,
      parallel: Array.isArray(s.agent),
      name: s.name,
      status: s.status,
      attempts: s.attempts || 0,
      recovered: s.recovered || false,
      error: s.error || null,
      skippedReason: s.skippedReason || null,
      hasResult: !!s.result,
    }));

    return {
      totalSteps: this._steps.length,
      steps,
      completedCount: steps.filter((s) => s.status === 'done').length,
      skippedCount: steps.filter((s) => s.status === 'skipped').length,
      errorCount: steps.filter((s) => s.status === 'error').length,
      recoveredCount: steps.filter((s) => s.recovered).length,
      success: steps.every((s) => s.status !== 'error'),
    };
  }
}
