import { test } from 'node:test';
import assert from 'node:assert';
import { HookMonitor, HOOK_CATEGORIES } from '../src/hook-monitor.js';

// ── 测试数据工厂 ───────────────────────────────────────────

/** 生成 hook_started 消息 */
function hookStart(hookEventName, toolName = null) {
  const msg = { type: 'hook_started', hook_event_name: hookEventName };
  if (toolName) msg.tool_name = toolName;
  return msg;
}

/** 生成 hook_response 消息 */
function hookResponse(hookEventName, toolName = null) {
  const msg = { type: 'hook_response', hook_event_name: hookEventName };
  if (toolName) msg.tool_name = toolName;
  return msg;
}

/** 生成非 hook 消息（如 assistant 文本） */
function nonHookMessage(content = 'hello') {
  return { type: 'assistant', message: { role: 'assistant', content } };
}

// ── 基本分类 ───────────────────────────────────────────────

test('HookMonitor - SessionStart 事件分类', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('SessionStart'));
  assert.strictEqual(event.category, HOOK_CATEGORIES.SESSION_START);
  assert.strictEqual(event.isStart, true);
  assert.strictEqual(event.isResponse, false);
});

test('HookMonitor - PreToolUse 事件分类', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('PreToolUse', 'Write'));
  assert.strictEqual(event.category, HOOK_CATEGORIES.PRE_TOOL_USE);
  assert.strictEqual(event.toolName, 'Write');
});

test('HookMonitor - PostToolUse 事件分类', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('PostToolUse', 'Read'));
  assert.strictEqual(event.category, HOOK_CATEGORIES.POST_TOOL_USE);
  assert.strictEqual(event.toolName, 'Read');
});

test('HookMonitor - Stop 事件分类', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('Stop'));
  assert.strictEqual(event.category, HOOK_CATEGORIES.STOP);
});

test('HookMonitor - 未知 hook 类型归入 unknown', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('SomeCustomHook'));
  assert.strictEqual(event.category, HOOK_CATEGORIES.UNKNOWN);
});

// ── 非 hook 消息 ───────────────────────────────────────────

test('HookMonitor - 非 hook 消息返回 null', () => {
  const m = new HookMonitor();
  const result = m.feed(nonHookMessage('thinking...'));
  assert.strictEqual(result, null);
  assert.strictEqual(m.getStats().total, 0);
});

test('HookMonitor - null/undefined 输入安全处理', () => {
  const m = new HookMonitor();
  assert.strictEqual(m.feed(null), null);
  assert.strictEqual(m.feed(undefined), null);
  assert.strictEqual(m.feed('string'), null);
  assert.strictEqual(m.feed(42), null);
});

// ── 回调 ───────────────────────────────────────────────────

test('HookMonitor - onPreToolUse 回调触发', () => {
  const m = new HookMonitor();
  let called = null;
  m.onPreToolUse((e) => { called = e; });

  m.feed(hookStart('PreToolUse', 'Bash'));
  assert.ok(called);
  assert.strictEqual(called.toolName, 'Bash');
});

test('HookMonitor - onPostToolUse 回调触发', () => {
  const m = new HookMonitor();
  let called = null;
  m.onPostToolUse((e) => { called = e; });

  m.feed(hookStart('PostToolUse', 'Edit'));
  assert.ok(called);
  assert.strictEqual(called.toolName, 'Edit');
});

test('HookMonitor - onSessionStart 回调触发', () => {
  const m = new HookMonitor();
  let called = false;
  m.onSessionStart(() => { called = true; });

  m.feed(hookStart('SessionStart'));
  assert.ok(called);
});

test('HookMonitor - onStop 回调触发', () => {
  const m = new HookMonitor();
  let called = false;
  m.onStop(() => { called = true; });

  m.feed(hookStart('Stop'));
  assert.ok(called);
});

test('HookMonitor - 多个回调链式注册', () => {
  const m = new HookMonitor();
  const calls = [];
  m.onPreToolUse((e) => calls.push(`first:${e.toolName}`))
   .onPreToolUse((e) => calls.push(`second:${e.toolName}`));

  m.feed(hookStart('PreToolUse', 'Write'));
  assert.deepStrictEqual(calls, ['first:Write', 'second:Write']);
});

test('HookMonitor - onAny 对所有 hook 事件触发', () => {
  const m = new HookMonitor();
  const calls = [];
  m.onAny((e) => calls.push(e.category));

  m.feed(hookStart('SessionStart'));
  m.feed(hookStart('PreToolUse', 'Write'));
  m.feed(hookStart('PostToolUse', 'Write'));
  m.feed(hookStart('Stop'));

  assert.strictEqual(calls.length, 4);
  assert.ok(calls.includes(HOOK_CATEGORIES.SESSION_START));
  assert.ok(calls.includes(HOOK_CATEGORIES.PRE_TOOL_USE));
  assert.ok(calls.includes(HOOK_CATEGORIES.POST_TOOL_USE));
  assert.ok(calls.includes(HOOK_CATEGORIES.STOP));
});

// ── 统计 ───────────────────────────────────────────────────

test('HookMonitor - 统计计数正确', () => {
  const m = new HookMonitor();
  m.feed(hookStart('SessionStart'));
  m.feed(hookStart('PreToolUse', 'Write'));
  m.feed(hookResponse('PreToolUse', 'Write'));
  m.feed(hookStart('PreToolUse', 'Read'));
  m.feed(hookResponse('PreToolUse', 'Read'));
  m.feed(hookStart('PostToolUse', 'Write'));
  m.feed(hookStart('Stop'));

  const stats = m.getStats();
  assert.strictEqual(stats.total, 7);
  assert.strictEqual(stats.sessionStart, 1);
  assert.strictEqual(stats.preToolUse, 4);  // 2 started + 2 response
  assert.strictEqual(stats.postToolUse, 1);
  assert.strictEqual(stats.stop, 1);
  assert.strictEqual(stats.unknown, 0);
});

// ── Timeline ──────────────────────────────────────────────

test('HookMonitor - timeline 保留顺序', () => {
  const m = new HookMonitor();
  m.feed(hookStart('SessionStart'));
  m.feed(hookStart('PreToolUse', 'Write'));
  m.feed(hookStart('Stop'));

  const tl = m.getTimeline();
  assert.strictEqual(tl.length, 3);
  assert.strictEqual(tl[0].category, HOOK_CATEGORIES.SESSION_START);
  assert.strictEqual(tl[1].category, HOOK_CATEGORIES.PRE_TOOL_USE);
  assert.strictEqual(tl[2].category, HOOK_CATEGORIES.STOP);
});

// ── 工具名提取 ─────────────────────────────────────────────

test('HookMonitor - 从 tool_name 提取工具名', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('PreToolUse', 'Bash'));
  assert.strictEqual(event.toolName, 'Bash');
});

test('HookMonitor - 无工具名时 toolName 为 null', () => {
  const m = new HookMonitor();
  const event = m.feed(hookStart('SessionStart'));
  assert.strictEqual(event.toolName, null);
});

test('HookMonitor - 从 payload.tool_name 提取工具名', () => {
  const m = new HookMonitor();
  const event = m.feed({
    type: 'hook_started',
    hook_event_name: 'PreToolUse',
    payload: { tool_name: 'Grep' },
  });
  assert.strictEqual(event.toolName, 'Grep');
});

// ── Started/Response 配对 ──────────────────────────────────

test('HookMonitor - started/response 配对计算 duration', () => {
  const m = new HookMonitor();
  m.feed(hookStart('PreToolUse', 'Write'));
  m.feed(hookResponse('PreToolUse', 'Write'));

  const tl = m.getTimeline();
  const responseEvent = tl.find((e) => e.isResponse);
  assert.ok(responseEvent);
  assert.strictEqual(typeof responseEvent.duration, 'number');
  assert.ok(responseEvent.duration >= 0);
});

test('HookMonitor - 无配对的 response duration 为 null', () => {
  const m = new HookMonitor();
  const event = m.feed(hookResponse('PreToolUse', 'Write'));
  assert.strictEqual(event.duration, null);
});

// ── feedAll ───────────────────────────────────────────────

test('HookMonitor - feedAll 批量处理', () => {
  const m = new HookMonitor();
  const messages = [
    nonHookMessage('thinking...'),
    hookStart('SessionStart'),
    hookStart('PreToolUse', 'Write'),
    nonHookMessage('assistant text'),
    hookResponse('PreToolUse', 'Write'),
    hookStart('Stop'),
  ];

  const events = m.feedAll(messages);
  assert.strictEqual(events.length, 4); // 4 hook 事件，2 非 hook 被跳过
  assert.strictEqual(m.getStats().total, 4);
});

// ── feedNDJSON ────────────────────────────────────────────

test('HookMonitor - feedNDJSON 从原始字符串解析', () => {
  const m = new HookMonitor();
  const ndjson = [
    JSON.stringify({ type: 'assistant', message: { content: 'hi' } }),
    JSON.stringify(hookStart('SessionStart')),
    JSON.stringify(hookStart('PreToolUse', 'Write')),
    '',
    JSON.stringify(hookStart('Stop')),
  ].join('\n');

  const events = m.feedNDJSON(ndjson);
  assert.strictEqual(events.length, 3);
  assert.strictEqual(m.getStats().sessionStart, 1);
  assert.strictEqual(m.getStats().preToolUse, 1);
  assert.strictEqual(m.getStats().stop, 1);
});

test('HookMonitor - feedNDJSON 跳过非 JSON 行', () => {
  const m = new HookMonitor();
  const ndjson = 'not json\n' + JSON.stringify(hookStart('Stop')) + '\n  \n';
  const events = m.feedNDJSON(ndjson);
  assert.strictEqual(events.length, 1);
});

// ── 查询方法 ───────────────────────────────────────────────

test('HookMonitor - getByCategory 过滤', () => {
  const m = new HookMonitor();
  m.feed(hookStart('SessionStart'));
  m.feed(hookStart('PreToolUse', 'Write'));
  m.feed(hookStart('PreToolUse', 'Read'));
  m.feed(hookStart('Stop'));

  const preToolEvents = m.getByCategory(HOOK_CATEGORIES.PRE_TOOL_USE);
  assert.strictEqual(preToolEvents.length, 2);
});

test('HookMonitor - getByTool 过滤', () => {
  const m = new HookMonitor();
  m.feed(hookStart('PreToolUse', 'Write'));
  m.feed(hookStart('PreToolUse', 'Read'));
  m.feed(hookStart('PostToolUse', 'Write'));

  const writeEvents = m.getByTool('Write');
  assert.strictEqual(writeEvents.length, 2);
});

// ── reset ─────────────────────────────────────────────────

test('HookMonitor - reset 清空所有状态', () => {
  const m = new HookMonitor();
  m.feed(hookStart('SessionStart'));
  m.feed(hookStart('PreToolUse', 'Write'));
  assert.strictEqual(m.getStats().total, 2);

  m.reset();
  assert.strictEqual(m.getStats().total, 0);
  assert.strictEqual(m.getTimeline().length, 0);
});

// ── 格式兼容性 ─────────────────────────────────────────────

test('HookMonitor - system+subtype 格式兼容', () => {
  const m = new HookMonitor();
  const event = m.feed({
    type: 'system',
    subtype: 'hook_pre_tool_use',
  });
  assert.ok(event);
  assert.strictEqual(event.category, HOOK_CATEGORIES.PRE_TOOL_USE);
});

test('HookMonitor - 直接 hook_event_name 字段格式兼容', () => {
  const m = new HookMonitor();
  const event = m.feed({
    hook_event_name: 'PostToolUse',
    tool: 'Bash',
  });
  assert.ok(event);
  assert.strictEqual(event.category, HOOK_CATEGORIES.POST_TOOL_USE);
  assert.strictEqual(event.toolName, 'Bash');
});

// ── 模拟真实 stream-json 场景 ──────────────────────────────

test('HookMonitor - 模拟完整工具调用生命周期', () => {
  const m = new HookMonitor();
  const log = [];

  m.onSessionStart(() => log.push('session_start'));
  m.onPreToolUse((e) => log.push(`pre:${e.toolName}`));
  m.onPostToolUse((e) => log.push(`post:${e.toolName}`));
  m.onStop(() => log.push('stop'));

  // 模拟 Claude Code 一次工具调用的完整 stream-json 输出
  // 生命周期：SessionStart -> PreToolUse -> [执行] -> PostToolUse -> Stop
  const messages = [
    hookStart('SessionStart'),
    { type: 'assistant', message: { role: 'assistant', content: 'Let me read the file.' } },
    hookStart('PreToolUse', 'Read'),
    hookResponse('PreToolUse', 'Read'),
    { type: 'assistant', message: { role: 'assistant', content: 'I see the issue.' } },
    hookStart('PostToolUse', 'Read'),
    hookResponse('PostToolUse', 'Read'),
    { type: 'assistant', message: { role: 'assistant', content: 'Now let me fix it.' } },
    hookStart('PreToolUse', 'Write'),
    hookResponse('PreToolUse', 'Write'),
    hookStart('PostToolUse', 'Write'),
    hookResponse('PostToolUse', 'Write'),
    { type: 'assistant', message: { role: 'assistant', content: 'Fixed.' } },
    hookStart('Stop'),
  ];

  m.feedAll(messages);

  // PreToolUse/PostToolUse 的 started 和 response 都触发各自类别的回调
  assert.deepStrictEqual(log, [
    'session_start',
    'pre:Read', 'pre:Read',       // started + response
    'post:Read', 'post:Read',      // started + response
    'pre:Write', 'pre:Write',      // started + response
    'post:Write', 'post:Write',    // started + response
    'stop',
  ]);

  const stats = m.getStats();
  // SessionStart(1) + PreToolUse Read(2) + PostToolUse Read(2) + 
  // PreToolUse Write(2) + PostToolUse Write(2) + Stop(1) = 10
  assert.strictEqual(stats.total, 10);
  assert.strictEqual(stats.sessionStart, 1);
  assert.strictEqual(stats.preToolUse, 4);   // 2 tools × (started + response)
  assert.strictEqual(stats.postToolUse, 4);  // 2 tools × (started + response)
  assert.strictEqual(stats.stop, 1);
});
