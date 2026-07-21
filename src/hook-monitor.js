/**
 * HookMonitor - Hook 事件监控与分类器
 *
 * 从 Claude Code stream-json 输出中提取并分类 hook 生命周期事件，
 * 提供类型化回调接口和统计能力。
 *
 * 架构文档演进方向（短期）第一条：
 *   "封装 HookMonitor 类：自动解析 stream-json，分类 hook 事件，
 *    提供 onPreToolUse(cb) / onPostToolUse(cb) 等回调接口"
 *
 * Hook 事件来源：
 *   --include-hook-events --verbose 模式下，stream-json 输出中会出现
 *   hook_started / hook_response 类型的消息，包含 hook_event_name 字段
 *   标识具体事件类型（SessionStart, PreToolUse, PostToolUse, Stop）。
 *
 * 使用方式：
 *   const monitor = new HookMonitor();
 *   monitor.onPreToolUse((e) => console.log('工具调用前:', e.toolName));
 *   monitor.onPostToolUse((e) => console.log('工具调用后:', e.toolName, e.duration + 'ms'));
 *   for (const msg of streamJsonMessages) {
 *     monitor.feed(msg);
 *   }
 *   console.log(monitor.getStats());
 */

// ── Hook 事件类别 ─────────────────────────────────────────

export const HOOK_CATEGORIES = {
  SESSION_START: 'sessionStart',
  PRE_TOOL_USE: 'preToolUse',
  POST_TOOL_USE: 'postToolUse',
  STOP: 'stop',
  UNKNOWN: 'unknown',
};

// ── 主类 ───────────────────────────────────────────────────

export class HookMonitor {
  constructor() {
    this._callbacks = {
      [HOOK_CATEGORIES.SESSION_START]: [],
      [HOOK_CATEGORIES.PRE_TOOL_USE]: [],
      [HOOK_CATEGORIES.POST_TOOL_USE]: [],
      [HOOK_CATEGORIES.STOP]: [],
      [HOOK_CATEGORIES.UNKNOWN]: [],
    };
    this._timeline = [];
    this._stats = this._emptyStats();
    // 跟踪未配对的 hook_started，用于计算 duration
    this._pending = new Map();
  }

  // ── 公开 API ────────────────────────────────────────────

  /**
   * 喂入一条 stream-json 消息，如果是 hook 事件则分类并触发回调。
   * @param {object} msg - stream-json NDJSON 解析后的消息对象
   * @returns {object|null} 分类后的事件对象，非 hook 消息返回 null
   */
  feed(msg) {
    const extracted = this._extractHookInfo(msg);
    if (!extracted) return null;

    const { hookType, category, toolName, isStart, isResponse, raw } = extracted;

    // 尝试配对 started/response 计算耗时
    let duration = null;
    const pairKey = `${category}:${toolName || '*'}`;

    if (isStart) {
      this._pending.set(pairKey, { timestamp: Date.now(), category, toolName });
    } else if (isResponse) {
      const pending = this._pending.get(pairKey);
      if (pending) {
        duration = Date.now() - pending.timestamp;
        this._pending.delete(pairKey);
      }
    }

    const event = {
      category,
      hookType,
      toolName,
      isStart,
      isResponse,
      duration,
      raw,
      timestamp: Date.now(),
    };

    this._timeline.push(event);
    this._stats.total++;
    this._stats[category]++;

    // 触发回调
    for (const cb of this._callbacks[category]) {
      cb(event);
    }

    return event;
  }

  /**
   * 批量喂入消息。
   * @param {Iterable<object>} messages
   * @returns {object[]} 所有被识别为 hook 事件的结果
   */
  feedAll(messages) {
    const events = [];
    for (const msg of messages) {
      const event = this.feed(msg);
      if (event) events.push(event);
    }
    return events;
  }

  /**
   * 从 NDJSON 字符串批量解析并喂入。
   * @param {string} ndjson - stream-json 原始输出（每行一个 JSON）
   * @returns {object[]} 所有被识别为 hook 事件的结果
   */
  feedNDJSON(ndjson) {
    const events = [];
    for (const line of ndjson.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        const event = this.feed(msg);
        if (event) events.push(event);
      } catch {
        // 非 JSON 行跳过
      }
    }
    return events;
  }

  // ── 回调注册（链式） ────────────────────────────────────

  onSessionStart(cb) { this._callbacks.sessionStart.push(cb); return this; }
  onPreToolUse(cb) { this._callbacks.preToolUse.push(cb); return this; }
  onPostToolUse(cb) { this._callbacks.postToolUse.push(cb); return this; }
  onStop(cb) { this._callbacks.stop.push(cb); return this; }
  onUnknown(cb) { this._callbacks.unknown.push(cb); return this; }

  /**
   * 注册通用回调，对所有 hook 事件触发。
   * @param {function} cb - (event) => void
   * @returns {HookMonitor} this
   */
  onAny(cb) {
    for (const cat of Object.values(HOOK_CATEGORIES)) {
      this._callbacks[cat].push(cb);
    }
    return this;
  }

  // ── 查询 ────────────────────────────────────────────────

  getStats() {
    return { ...this._stats };
  }

  getTimeline() {
    return this._timeline.map((e) => ({ ...e }));
  }

  /**
   * 获取指定类别的事件。
   * @param {string} category - HOOK_CATEGORIES 之一
   * @returns {object[]}
   */
  getByCategory(category) {
    return this._timeline.filter((e) => e.category === category).map((e) => ({ ...e }));
  }

  /**
   * 获取所有涉及指定工具的事件。
   * @param {string} toolName
   * @returns {object[]}
   */
  getByTool(toolName) {
    return this._timeline
      .filter((e) => e.toolName === toolName)
      .map((e) => ({ ...e }));
  }

  /**
   * 获取已配对（有 duration）的工具调用事件。
   * @returns {object[]} postToolUse 事件中 duration !== null 的
   */
  getCompletedToolCalls() {
    return this._timeline
      .filter((e) => e.category === HOOK_CATEGORIES.POST_TOOL_USE && e.duration !== null)
      .map((e) => ({ ...e }));
  }

  // ── 重置 ────────────────────────────────────────────────

  reset() {
    this._timeline = [];
    this._stats = this._emptyStats();
    this._pending.clear();
  }

  // ── 内部方法 ────────────────────────────────────────────

  _emptyStats() {
    return {
      total: 0,
      sessionStart: 0,
      preToolUse: 0,
      postToolUse: 0,
      stop: 0,
      unknown: 0,
    };
  }

  /**
   * 从各种可能的 message 格式中提取 hook 信息。
   * @private
   */
  _extractHookInfo(msg) {
    if (!msg || typeof msg !== 'object') return null;

    let hookType = null;
    let isStart = false;
    let isResponse = false;

    // 格式 1: type === 'hook_started' | 'hook_response'
    // Claude Code --include-hook-events 输出的标准格式
    if (msg.type === 'hook_started') {
      isStart = true;
      hookType = msg.hook_event_name || msg.hook_type || null;
    } else if (msg.type === 'hook_response') {
      isResponse = true;
      hookType = msg.hook_event_name || msg.hook_type || null;
    }
    // 格式 2: type === 'system', subtype 包含 'hook'
    else if (msg.type === 'system' && typeof msg.subtype === 'string' && msg.subtype.includes('hook')) {
      hookType = msg.subtype;
      isStart = msg.subtype.includes('start') || msg.subtype.includes('pre');
      isResponse = msg.subtype.includes('response') || msg.subtype.includes('post');
    }
    // 格式 3: 直接有 hook_event_name 字段
    else if (msg.hook_event_name) {
      hookType = msg.hook_event_name;
      isStart = !msg.hook_response;
      isResponse = !!msg.hook_response;
    }
    // 非 hook 消息
    else {
      return null;
    }

    if (!hookType) return null;

    const category = this._classify(hookType);
    const toolName = this._extractToolName(msg);

    return { hookType, category, toolName, isStart, isResponse, raw: msg };
  }

  /**
   * 将 hook 类型字符串分类为标准类别。
   * @private
   */
  _classify(hookType) {
    const lower = String(hookType).toLowerCase();
    if (lower.includes('session_start') || lower === 'sessionstart') {
      return HOOK_CATEGORIES.SESSION_START;
    }
    if (lower.includes('pre_tool') || lower === 'pretooluse') {
      return HOOK_CATEGORIES.PRE_TOOL_USE;
    }
    if (lower.includes('post_tool') || lower === 'posttooluse') {
      return HOOK_CATEGORIES.POST_TOOL_USE;
    }
    if (lower.includes('stop')) {
      return HOOK_CATEGORIES.STOP;
    }
    return HOOK_CATEGORIES.UNKNOWN;
  }

  /**
   * 从 hook 消息中提取工具名称。
   * @private
   */
  _extractToolName(msg) {
    // PreToolUse/PostToolUse 事件通常包含工具名
    if (msg.tool_name) return msg.tool_name;
    if (msg.toolName) return msg.toolName;
    if (msg.tool) return msg.tool;
    if (msg.payload?.tool_name) return msg.payload.tool_name;
    if (msg.payload?.tool) return msg.payload.tool;
    // 有些格式把工具名放在 hook_event_name 之外
    if (msg.data?.tool_name) return msg.data.tool_name;
    return null;
  }
}
