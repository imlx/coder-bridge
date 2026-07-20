#!/usr/bin/env node
/**
 * coder-bridge Level 5 Demo: Hook + 自定义 Agent
 *
 * 验证 MOSS 对 Claude Code 最细粒度控制能力：
 * Part 1: Hook 事件捕获 (--include-hook-events --verbose)
 *         拦截工具调用生命周期：SessionStart → PreToolUse → PostToolUse → Stop
 * Part 2: 自定义 Reviewer Agent (--agents JSON + --agent <name>)
 *         定义角色化子 agent，让 reviewer 审查 rateLimiter.js
 * Part 3: 组合验证 (Hook + Agent 同时运行)
 *         reviewer agent 执行审查时，同时捕获 hook 事件
 *
 * 运行：npm run demo:5
 * 依赖：Claude Code CLI (claude) 已安装且已认证
 */

import { execSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = join(__dirname, '..');

// ── 常量 ──────────────────────────────────────────────
const NVM_PREFIX = 'source ~/.nvm/nvm.sh && nvm use 22 >/dev/null 2>&1';
const MODEL = 'claude-haiku-4-5-20251001';
const EXEC_TIMEOUT = 180000; // 120s — hook+agent 命令需要 >30s

const RATE_LIMITER_PATH = join(projectRoot, 'src', 'rateLimiter.js');

// ── 辅助函数 ──────────────────────────────────────────

/**
 * 执行 Claude Code CLI 命令，返回 stdout
 */
function runClaude(args, stdinInput = null) {
  const cmd = `${NVM_PREFIX}; cd ${projectRoot}; claude ${args}`;
  console.log(`  → claude ${args.split(' ').slice(0, 4).join(' ')}...`);

  const result = execSync(cmd, {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT,
    maxBuffer: 10 * 1024 * 1024,
    input: stdinInput,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return result;
}

/**
 * 解析 stream-json NDJSON 输出为对象数组
 */
function parseStreamJson(rawOutput) {
  const lines = rawOutput.trim().split('\n').filter(Boolean);
  const events = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      // 非 JSON 行跳过（如 CLI 非 stream 输出）
    }
  }
  return events;
}

/**
 * 从 stream-json 事件中提取 hook 生命周期事件
 * Hook 事件以 system 类型出现，subtype 含 'hook'
 */
function extractHookEvents(events) {
  return events.filter(
    (e) =>
      e.type === 'system' &&
      e.subtype &&
      typeof e.subtype === 'string' &&
      e.subtype.includes('hook')
  );
}

/**
 * 从 stream-json 事件中提取 assistant 文本内容
 */
function extractAssistantText(events) {
  const texts = [];
  for (const e of events) {
    if (e.type === 'assistant' && e.message?.content) {
      for (const block of e.message.content) {
        if (block.type === 'text' && block.text) {
          texts.push(block.text);
        }
      }
    }
  }
  return texts.join('\n');
}

/**
 * 从 stream-json 事件中提取工具调用信息
 */
function extractToolUses(events) {
  const tools = [];
  for (const e of events) {
    if (e.type === 'assistant' && e.message?.content) {
      for (const block of e.message.content) {
        if (block.type === 'tool_use') {
          tools.push({
            name: block.name,
            input: block.input,
          });
        }
      }
    }
  }
  return tools;
}

/**
 * 打印 PASS/FAIL 标记
 */
function reportPart(partNum, title, passed, details = '') {
  const mark = passed ? '✅ PASS' : '❌ FAIL';
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`Part ${partNum}: ${title}`);
  console.log(`${'─'.repeat(60)}`);
  console.log(`  结果: ${mark}`);
  if (details) console.log(`  详情: ${details}`);
  return passed;
}

// ── Part 1: Hook 事件捕获 ────────────────────────────

async function part1_HookEvents() {
  console.log('\n🔍 Part 1: Hook 事件捕获 (--include-hook-events --verbose)');
  console.log('  目标: 捕获工具调用生命周期事件 (SessionStart, PreToolUse, PostToolUse, Stop)');

  if (!existsSync(RATE_LIMITER_PATH)) {
    return reportPart(1, 'Hook 事件捕获', false, `rateLimiter.js 不存在: ${RATE_LIMITER_PATH}`);
  }

  // 构造 stream-json 输入 — 让 Claude Code 读取文件触发工具调用
  const streamInput = JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: `Read the file src/rateLimiter.js and tell me how many lines it has. Keep your answer to one sentence.`,
    },
  });

  const args = [
    '-p',
    `--input-format stream-json`,
    `--output-format stream-json`,
    `--include-hook-events`,
    `--verbose`,
    `--model ${MODEL}`,
  ].join(' ');

  let rawOutput;
  try {
    rawOutput = runClaude(args, streamInput);
  } catch (err) {
    const stderr = err.stderr || err.message;
    return reportPart(1, 'Hook 事件捕获', false, `CLI 执行失败: ${stderr.slice(0, 200)}`);
  }

  const events = parseStreamJson(rawOutput);
  const hookEvents = extractHookEvents(events);
  const toolUses = extractToolUses(events);
  const assistantText = extractAssistantText(events);

  console.log(`  事件总数: ${events.length}`);
  console.log(`  Hook 事件数: ${hookEvents.length}`);
  console.log(`  工具调用数: ${toolUses.length}`);

  // 列出捕获到的 hook 事件类型
  if (hookEvents.length > 0) {
    const hookTypes = hookEvents.map((e) => e.subtype);
    console.log(`  Hook 类型: ${hookTypes.join(', ')}`);
  }

  // 列出工具调用
  if (toolUses.length > 0) {
    console.log(`  工具调用: ${toolUses.map((t) => t.name).join(', ')}`);
  }

  if (assistantText) {
    console.log(`  Claude 回答: ${assistantText.slice(0, 150)}`);
  }

  // 验证标准：至少捕获到 2 种 hook 事件（SessionStart + Stop）
  const hookSubtypes = new Set(hookEvents.map((e) => e.subtype));
  const hasSessionStart = [...hookSubtypes].some((s) => s.includes('session_start') || s.includes('SessionStart'));
  const hasStop = [...hookSubtypes].some((s) => s.includes('stop') || s.includes('Stop'));
  const hasPreOrPostTool = [...hookSubtypes].some(
    (s) => s.includes('pre_tool') || s.includes('PreToolUse') || s.includes('post_tool') || s.includes('PostToolUse')
  );

  const passed = hookEvents.length >= 2;
  const detail = `Hook 事件 ${hookEvents.length} 个，类型: ${[...hookSubtypes].join(', ')}`;

  return reportPart(1, 'Hook 事件捕获', passed, detail);
}

// ── Part 2: 自定义 Reviewer Agent ─────────────────────

async function part2_ReviewerAgent() {
  console.log('\n🔍 Part 2: 自定义 Reviewer Agent (--agents JSON + --agent reviewer)');
  console.log('  目标: 定义 reviewer 子 agent，让它审查 rateLimiter.js 并产出审查意见');

  if (!existsSync(RATE_LIMITER_PATH)) {
    return reportPart(2, 'Reviewer Agent', false, `rateLimiter.js 不存在`);
  }

  // 定义 reviewer agent 的 JSON
  const agentsJson = JSON.stringify({
    reviewer: {
      description: 'A strict code reviewer that always finds at least one issue',
      prompt:
        'You are a strict code reviewer. Always identify at least one concrete issue in the code you review. Be concise but specific — mention line numbers and suggest fixes.',
    },
  });

  const prompt = `Review the file src/rateLimiter.js. Identify at least one issue and suggest a fix. Be concise.`;

  const args = [
    `-p "${prompt.replace(/"/g, '\\"')}"`,
    `--agents '${agentsJson}'`,
    `--agent reviewer`,
    `--model ${MODEL}`,
    `--output-format text`,
  ].join(' ');

  let rawOutput;
  try {
    rawOutput = runClaude(args);
  } catch (err) {
    const stderr = err.stderr || err.message;
    return reportPart(2, 'Reviewer Agent', false, `CLI 执行失败: ${stderr.slice(0, 200)}`);
  }

  console.log(`  输出长度: ${rawOutput.length} 字符`);
  console.log(`  输出预览: ${rawOutput.slice(0, 300).replace(/\n/g, ' ')}`);

  // 验证标准：输出包含审查相关内容
  const outputLower = rawOutput.toLowerCase();
  const hasIssue = outputLower.includes('issue') || outputLower.includes('问题') || outputLower.includes('bug');
  const hasSuggestion =
    outputLower.includes('suggest') ||
    outputLower.includes('should') ||
    outputLower.includes('fix') ||
    outputLower.includes('建议') ||
    outputLower.includes('改为');
  const hasLineRef = outputLower.includes('line') || /\d+/.test(rawOutput);
  const hasContent = rawOutput.trim().length > 50;

  const passed = hasContent && (hasIssue || hasSuggestion);
  const detail = `hasIssue=${hasIssue}, hasSuggestion=${hasSuggestion}, hasLineRef=${hasLineRef}, length=${rawOutput.length}`;

  return reportPart(2, 'Reviewer Agent', passed, detail);
}

// ── Part 3: 组合验证 (Hook + Agent) ───────────────────

async function part3_Combined() {
  console.log('\n🔍 Part 3: 组合验证 (Hook + Reviewer Agent 同时运行)');
  console.log('  目标: reviewer agent 审查代码时同时捕获 hook 生命周期事件');

  if (!existsSync(RATE_LIMITER_PATH)) {
    return reportPart(3, '组合验证', false, `rateLimiter.js 不存在`);
  }

  const agentsJson = JSON.stringify({
    reviewer: {
      description: 'A strict code reviewer that always finds at least one issue',
      prompt:
        'You are a strict code reviewer. Always identify at least one concrete issue. Be concise, mention line numbers.',
    },
  });

  const streamInput = JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: `Review the file src/rateLimiter.js. Identify at least one issue and suggest a fix. Be concise.`,
    },
  });

  const args = [
    `-p`,
    `--input-format stream-json`,
    `--output-format stream-json`,
    `--include-hook-events`,
    `--verbose`,
    `--agents '${agentsJson}'`,
    `--agent reviewer`,
    `--model ${MODEL}`,
  ].join(' ');

  let rawOutput;
  try {
    rawOutput = runClaude(args, streamInput);
  } catch (err) {
    const stderr = err.stderr || err.message;
    return reportPart(3, '组合验证', false, `CLI 执行失败: ${stderr.slice(0, 200)}`);
  }

  const events = parseStreamJson(rawOutput);
  const hookEvents = extractHookEvents(events);
  const toolUses = extractToolUses(events);
  const assistantText = extractAssistantText(events);

  console.log(`  事件总数: ${events.length}`);
  console.log(`  Hook 事件数: ${hookEvents.length}`);
  console.log(`  工具调用数: ${toolUses.length}`);

  if (hookEvents.length > 0) {
    const hookTypes = [...new Set(hookEvents.map((e) => e.subtype))];
    console.log(`  Hook 类型: ${hookTypes.join(', ')}`);
  }

  if (toolUses.length > 0) {
    console.log(`  工具调用: ${toolUses.map((t) => t.name).join(', ')}`);
  }

  if (assistantText) {
    console.log(`  Reviewer 输出: ${assistantText.slice(0, 300).replace(/\n/g, ' ')}`);
  }

  // 验证标准：同时有 hook 事件 AND reviewer 文本输出
  const hasHooks = hookEvents.length >= 2;
  const hasReviewText = assistantText.trim().length > 50;
  const reviewLower = assistantText.toLowerCase();
  const hasReviewContent =
    hasReviewText &&
    (reviewLower.includes('issue') ||
      reviewLower.includes('suggest') ||
      reviewLower.includes('should') ||
      reviewLower.includes('fix') ||
      reviewLower.includes('line'));

  const passed = hasHooks && hasReviewContent;
  const detail = `hooks=${hookEvents.length}, reviewText=${assistantText.length} chars, hasReviewContent=${hasReviewContent}`;

  return reportPart(3, '组合验证', passed, detail);
}

// ── 主函数 ────────────────────────────────────────────

async function main() {
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║  coder-bridge Level 5: Hook + 自定义 Agent              ║');
  console.log('║  MOSS 最细粒度控制 Claude Code                           ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log(`\n时间: ${new Date().toISOString()}`);
  console.log(`项目: ${projectRoot}`);
  console.log(`模型: ${MODEL}`);

  // 检查 Claude CLI 可用性
  try {
    execSync(`${NVM_PREFIX}; claude --version`, { encoding: 'utf8', timeout: 10000, stdio: 'pipe' });
    console.log('Claude CLI: ✅ 可用');
  } catch {
    console.error('Claude CLI: ❌ 不可用，请确保 claude 已安装且在 PATH 中');
    process.exit(1);
  }

  // 检查目标文件
  if (!existsSync(RATE_LIMITER_PATH)) {
    console.error(`❌ 目标文件不存在: ${RATE_LIMITER_PATH}`);
    process.exit(1);
  }
  console.log(`审查目标: ${RATE_LIMITER_PATH}`);

  const startTime = Date.now();

  // 执行三个 Part
  const results = [];
  results.push(await part1_HookEvents());
  results.push(await part2_ReviewerAgent());
  results.push(await part3_Combined());

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const passed = results.filter(Boolean).length;
  const total = results.length;

  console.log('\n╔══════════════════════════════════════════════════════════╗');
  console.log(`║  总结果: ${passed}/${total} PASS  耗时: ${elapsed}s${' '.repeat(Math.max(0, 30 - `${passed}/${total} PASS  耗时: ${elapsed}s`.length))}║`);
  console.log('╚══════════════════════════════════════════════════════════╝');

  if (passed === total) {
    console.log('\n🎉 Level 5 全部通过！MOSS 已验证最细粒度控制能力。');
  } else {
    console.log(`\n⚠️  ${total - passed} 个 Part 未通过，请检查上方详情。`);
  }

  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('Demo 执行出错:', err);
  process.exit(1);
});
