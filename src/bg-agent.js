/**
 * BgAgent - 后台 Agent 生命周期管理
 *
 * 封装 ClaudeBridge 的 Level 4 原语（runBackground / pollSession / resume / stop）
 * 为有状态的生命周期管理器。
 *
 * 状态机：
 *   PENDING → RUNNING → DONE
 *                    ↘ ERROR
 *                    ↘ STOPPED
 *                    ↘ TIMEOUT
 *
 * 核心能力：
 *   - 状态机：每次操作前校验合法迁移，非法迁移抛 StateError
 *   - 自动轮询：waitForCompletion() 按间隔轮询，到达 done/timeout/stagnation 终止
 *   - 停滞检测：连续 N 次轮询 state 不变且无文件变化 -> 判定停滞（源自 07-15 教训）
 *   - 事件回调：onStart / onComplete / onError / onStagnation / onStop
 *   - 会话元数据：shortId, sessionId, cwd, startTime, endTime, duration
 *   - 自动清理：可选 autoCleanup=true 时，完成/出错后自动 stop
 *
 * 设计原则：
 *   - 依赖注入：bridge 可替换，测试时注入 mock
 *   - 非阻塞：轮询用 async，不阻塞事件循环
 *   - 可观测：每次状态迁移记录日志，getMetrics() 返回完整快照
 *
 * 运行：import { BgAgent } from './bg-agent.js'
 */

import { existsSync, statSync } from 'fs';
import { join } from 'path';

// ── 状态常量 ───────────────────────────────────────────────

export const AgentState = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  ERROR: 'error',
  STOPPED: 'stopped',
  TIMEOUT: 'timeout',
});

// 合法状态迁移表
const TRANSITIONS = {
  [AgentState.PENDING]: [AgentState.RUNNING],
  [AgentState.RUNNING]: [AgentState.DONE, AgentState.ERROR, AgentState.STOPPED, AgentState.TIMEOUT],
  [AgentState.DONE]: [],
  [AgentState.ERROR]: [],
  [AgentState.STOPPED]: [],
  [AgentState.TIMEOUT]: [],
};

// ── 错误类型 ───────────────────────────────────────────────

export class StateError extends Error {
  constructor(from, to) {
    super(`Illegal state transition: ${from} → ${to}`);
    this.name = 'StateError';
    this.from = from;
    this.to = to;
  }
}

export class StagnationError extends Error {
  constructor(sessionId, stagnationCount) {
    super(`Agent ${sessionId} stagnated after ${stagnationCount} consecutive polls with no progress`);
    this.name = 'StagnationError';
    this.sessionId = sessionId;
  }
}

// ── 主类 ───────────────────────────────────────────────────

export class BgAgent {
  /**
   * @param {object} opts
   * @param {object} opts.bridge - ClaudeBridge 实例（依赖注入）
   * @param {number} opts.pollInterval - 轮询间隔 ms，默认 3000
   * @param {number} opts.maxPolls - 最大轮询次数，默认 50
   * @param {number} opts.stagnationThreshold - 停滞判定阈值（连续不变次数），默认 10
   * @param {boolean} opts.autoCleanup - 完成后自动 stop，默认 false
   * @param {object} opts.callbacks - 事件回调 { onStart, onComplete, onError, onStagnation, onStop }
   */
  constructor({
    bridge,
    pollInterval = 3000,
    maxPolls = 50,
    stagnationThreshold = 10,
    autoCleanup = false,
    callbacks = {},
  } = {}) {
    if (!bridge) throw new Error('BgAgent requires a bridge instance');

    this.bridge = bridge;
    this.pollInterval = pollInterval;
    this.maxPolls = maxPolls;
    this.stagnationThreshold = stagnationThreshold;
    this.autoCleanup = autoCleanup;

    // 事件回调
    this._callbacks = {
      onStart: callbacks.onStart || (() => {}),
      onComplete: callbacks.onComplete || (() => {}),
      onError: callbacks.onError || (() => {}),
      onStagnation: callbacks.onStagnation || (() => {}),
      onStop: callbacks.onStop || (() => {}),
    };

    // 状态
    this.state = AgentState.PENDING;

    // 会话元数据
    this.session = {
      shortId: null,
      sessionId: null,
      cwd: null,
      startTime: null,
      endTime: null,
      prompt: null,
    };

    // 轮询统计
    this._pollCount = 0;
    this._lastState = null;
    this._stagnationCount = 0;
    this._lastFileMtime = null;
    this._pollHistory = [];
  }

  // ── 状态管理 ─────────────────────────────────────────────

  /**
   * 校验并执行状态迁移。
   * @private
   */
  _transition(to) {
    const allowed = TRANSITIONS[this.state] || [];
    if (!allowed.includes(to)) {
      throw new StateError(this.state, to);
    }
    const from = this.state;
    this.state = to;
    this._log(`state: ${from} → ${to}`);
  }

  _log(msg) {
    if (this._callbacks.onLog) {
      this._callbacks.onLog(`[BgAgent ${this.session.shortId || '?'}] ${msg}`);
    }
  }

  // ── 生命周期 ─────────────────────────────────────────────

  /**
   * 启动后台任务。
   * @param {string} prompt - 任务描述
   * @param {object} opts - { model, timeout }
   * @returns {Promise<{shortId: string, sessionId: string}>}
   */
  async start(prompt, { model, timeout } = {}) {
    this._transition(AgentState.RUNNING);
    this.session.prompt = prompt;
    this.session.startTime = Date.now();

    const result = await this.bridge.runBackground(prompt, { model, timeout });
    this.session.shortId = result.shortId;
    this.session.sessionId = result.sessionId;

    this._callbacks.onStart(this.getMetrics());
    this._log(`started: ${result.shortId}`);

    return result;
  }

  /**
   * 执行一次轮询，更新内部状态。
   * @returns {Promise<{state: string, cwd: string, changed: boolean}>}
   */
  async poll() {
    if (this.state !== AgentState.RUNNING) {
      throw new StateError(this.state, 'poll');
    }

    this._pollCount++;
    const pollResult = await this.bridge.pollSession(this.session.sessionId);

    // 更新 cwd
    if (pollResult.cwd) {
      this.session.cwd = pollResult.cwd;
    }

    // 停滞检测：state 不变 + 文件无变化
    const fileChanged = this._checkFileChange();
    if (this._lastState === pollResult.state && !fileChanged) {
      this._stagnationCount++;
    } else {
      this._stagnationCount = 0;
    }
    this._lastState = pollResult.state;

    // 记录轮询历史
    this._pollHistory.push({
      poll: this._pollCount,
      state: pollResult.state,
      stagnation: this._stagnationCount,
      fileChanged,
      timestamp: Date.now(),
    });

    // 检测完成
    if (pollResult.state === 'done' || pollResult.state === 'completed') {
      this._markDone();
    }

    // 检测错误
    if (pollResult.state === 'error' || pollResult.state === 'failed') {
      this._markError(`Agent reported state: ${pollResult.state}`);
    }

    return {
      state: pollResult.state,
      cwd: pollResult.cwd,
      changed: fileChanged,
    };
  }

  /**
   * 轮询直到完成、超时或停滞。
   * @returns {Promise<{state: string, pollCount: number, duration: number}>}
   */
  async waitForCompletion() {
    while (this.state === AgentState.RUNNING && this._pollCount < this.maxPolls) {
      await this.poll();

      if (this.state !== AgentState.RUNNING) break;

      // 停滞检测
      if (this._stagnationCount >= this.stagnationThreshold) {
        this._callbacks.onStagnation(this.getMetrics());
        const err = new StagnationError(this.session.sessionId, this._stagnationCount);
        if (this.autoCleanup) {
          await this._safeStop();
        }
        this._transition(AgentState.ERROR);
        this.session.endTime = Date.now();
        throw err;
      }

      // 等待下次轮询
      if (this.state === AgentState.RUNNING) {
        await this._sleep(this.pollInterval);
      }
    }

    // 超时：达到最大轮询次数仍未完成
    if (this.state === AgentState.RUNNING) {
      this._transition(AgentState.TIMEOUT);
      this.session.endTime = Date.now();
      if (this.autoCleanup) {
        await this._safeStop();
      }
      return {
        state: AgentState.TIMEOUT,
        pollCount: this._pollCount,
        duration: this.session.endTime - this.session.startTime,
      };
    }

    return {
      state: this.state,
      pollCount: this._pollCount,
      duration: (this.session.endTime || Date.now()) - this.session.startTime,
    };
  }

  /**
   * 恢复会话，发送新 prompt。
   * 仅在 DONE 或 STOPPED 状态下可调用。
   * @param {string} prompt - 新 prompt
   * @returns {Promise<{content: string, raw: object}>}
   */
  async resume(prompt) {
    // resume 不走状态机迁移，它是会话上下文复用
    if (this.state !== AgentState.DONE && this.state !== AgentState.STOPPED) {
      throw new StateError(this.state, 'resume');
    }
    return this.bridge.resume(this.session.sessionId, prompt);
  }

  /**
   * 停止后台任务。
   */
  async stop() {
    if (this.state === AgentState.DONE || this.state === AgentState.STOPPED) {
      return; // 已终止，幂等
    }
    await this._safeStop();
    if (this.state === AgentState.RUNNING) {
      this._transition(AgentState.STOPPED);
      this.session.endTime = Date.now();
      this._callbacks.onStop(this.getMetrics());
    }
  }

  // ── 内部方法 ─────────────────────────────────────────────

  /**
   * 安全停止：忽略 stop 本身的错误。
   * @private
   */
  async _safeStop() {
    try {
      await this.bridge.stop(this.session.sessionId);
    } catch {
      // stop 失败不阻塞流程
      this._log('stop failed (ignored)');
    }
  }

  /**
   * 标记完成。
   * @private
   */
  _markDone() {
    this._transition(AgentState.DONE);
    this.session.endTime = Date.now();
    this._callbacks.onComplete(this.getMetrics());
  }

  /**
   * 标记错误。
   * @private
   */
  _markError(reason) {
    this._transition(AgentState.ERROR);
    this.session.endTime = Date.now();
    this._callbacks.onError(this.getMetrics(), reason);
  }

  /**
   * 检测工作目录文件变化。
   * @private
   * @returns {boolean} 文件是否有变化
   */
  _checkFileChange() {
    if (!this.session.cwd) return false;

    // 检查 cwd 下最近修改的文件
    try {
      // 简化实现：检查 cwd 目录本身或已知文件
      // 实际场景中可对比 git diff 或文件 mtime
      const markerPath = join(this.session.cwd, 'src', 'scheduler.js');
      if (!existsSync(markerPath)) return false;

      const mtime = statSync(markerPath).mtimeMs;
      if (this._lastFileMtime === null) {
        this._lastFileMtime = mtime;
        return false;
      }
      if (mtime > this._lastFileMtime) {
        this._lastFileMtime = mtime;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * @private
   */
  _sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // ── 查询 ─────────────────────────────────────────────────

  /**
   * 返回完整指标快照。
   * @returns {object}
   */
  getMetrics() {
    return {
      state: this.state,
      shortId: this.session.shortId,
      sessionId: this.session.sessionId,
      cwd: this.session.cwd,
      prompt: this.session.prompt,
      startTime: this.session.startTime,
      endTime: this.session.endTime,
      duration: (this.session.endTime || Date.now()) - (this.session.startTime || Date.now()),
      pollCount: this._pollCount,
      stagnationCount: this._stagnationCount,
      stagnationThreshold: this.stagnationThreshold,
      pollHistory: [...this._pollHistory],
    };
  }

  /**
   * 是否已终止（任何终态）。
   */
  isTerminal() {
    return [AgentState.DONE, AgentState.ERROR, AgentState.STOPPED, AgentState.TIMEOUT].includes(
      this.state
    );
  }
}
