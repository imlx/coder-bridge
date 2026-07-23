/**
 * AgentPipeline - 多 Agent 流水线编排
 *
 * 将多个 Agent 角色串联成一条流水线，前一步的输出作为后一步的输入。
 * 这是 Level 5 架构文档演进计划中期的第一步："多 agent 流水线"。
 *
 * 典型用法：
 *   const pipeline = new AgentPipeline(registry)
 *     .step('architect', (input) => `设计方案: ${input}`)
 *     .step('coder', (input) => `实现以下设计: ${input}`)
 *     .step('reviewer', (input) => `审查以下代码: ${input}`)
 *     .step('fixer', (input) => `修复审查发现的问题: ${input}`);
 *
 *   const { results, final } = await pipeline.run(bridge, '用户需求描述');
 *
 * 设计原则：
 *   - 声明式编排：step() 只记录"谁做什么"，不执行
 *   - 模板函数：每步的 task 是 (prevOutput) => string，支持上下文传递
 *   - 可中断：run() 返回所有步骤结果，失败步骤标记 error
 *   - 与 AgentRegistry + ClaudeBridge 解耦：Pipeline 只管编排顺序和上下文传递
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
 */

/**
 * @typedef {Object} PipelineResult
 * @property {PipelineStep[]} steps - 每步的执行状态和结果
 * @property {*} final - 最后一步的输出（失败时为最后成功步的输出）
 * @property {boolean} success - 是否全部步骤成功
 * @property {number} completedCount - 成功完成的步骤数
 */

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
   * @returns {AgentPipeline} this（链式）
   * @throws {RegistryError} 角色未注册
   */
  step(agentName, task) {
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
   * 默认遇错继续（continueOnError=false 时遇错停止）。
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
    let lastSuccessOutput = initialInput;
    let hasError = false;

    for (const step of this._steps) {
      if (hasError && !continueOnError) {
        step.status = 'skipped';
        continue;
      }

      step.status = 'running';
      try {
        const taskText = step.taskFn(currentInput);
        const result = await bridge.runAs(step.agent, taskText);

        step.result = result;
        step.status = 'done';
        currentInput = result;
        lastSuccessOutput = result;
        completedCount++;
      } catch (err) {
        step.status = 'error';
        step.error = err.message || String(err);
        hasError = true;

        if (!continueOnError) {
          // 后续步骤在下一轮循环中会被标记为 skipped
        }
      }
    }

    return {
      steps: this._steps.map((s) => ({ ...s })),
      final: lastSuccessOutput,
      success: completedCount === this._steps.length,
      completedCount,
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
    }
    return this;
  }

  /**
   * 返回流水线的字符串描述（用于日志/调试）。
   * @returns {string}
   */
  describe() {
    if (this._steps.length === 0) return 'AgentPipeline(empty)';
    const chain = this._steps.map((s, i) => `${i + 1}.${s.agent}`).join(' -> ');
    return `AgentPipeline[${this._steps.length}]: ${chain}`;
  }
}
