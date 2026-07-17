/**
 * Level 4 Demo - 后台任务 + 持久化 Agent 验证
 *
 * 运行：node src/demo-level4.js
 *
 * 这个 demo 展示 Claude Code 的后台任务与跨恢复的会话持久化能力：
 *   Part 1: claude --bg 启动后台任务，给 src/scheduler.js 添加 getMetrics() 方法，
 *           从输出捕获返回的 session ID（短 id，如 3614618c）
 *   Part 2: 每 3 秒轮询 claude agents --json，找到匹配 session，等待其完成
 *           （state=done 或 worktree 文件已含 getMetrics），然后验证 scheduler.js
 *           确实新增了 getMetrics；同时捕获完整 sessionId（供 Part 3 使用）
 *   Part 3: 先 claude stop 释放后台 session，再用 claude --resume <sessionId> -p
 *           --output-format json 询问"添加了什么方法"，验证响应提及 getMetrics，
 *           证明会话上下文跨 --resume 持久化
 *
 * 核心验证：后台任务执行 + 会话上下文跨 --resume 持久化。
 *
 * 注意：
 *   - 所有 claude CLI 命令通过 run() 执行，自动前缀 NVM_INIT（nvm 环境）。
 *   - 使用 execSync 同步执行（ESM import）。
 *   - claude --bg 的后台任务会在 git worktree 中编辑文件（.claude/worktrees/<name>/），
 *     故 Part 2 验证的是 worktree 内的 src/scheduler.js（由 agents --json 的 cwd 字段定位）。
 *   - 后台编辑任务通常 90-120s 完成（worktree 创建 + 多轮工具调用），3s×20=60s 不够，
 *     故轮询上限放宽到 50 次（150s）；用 --model haiku-4-5 加速，默认 Opus 过慢。
 */

import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');
const NVM_INIT = 'source ~/.nvm/nvm.sh && nvm use 22 >/dev/null 2>&1';
const BG_MODEL = 'claude-haiku-4-5-20251001'; // 快速模型；默认 Opus 在轮询窗口内无法完成
const MAX_POLLS = 50; // 后台编辑任务约 90-120s，3s×50=150s 留足余量
const POLL_INTERVAL = 3000;
const PART_TIMEOUT = 180000; // 每个 Part 最多 180s

// ── ANSI 颜色 ──────────────────────────────────────────────
const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const GRAY = '\x1b[90m';

// 跨 Part 共享的后台 session 信息
const session = {
  shortId: null,     // claude --bg 返回的短 id（如 3614618c）
  sessionId: null,   // 完整 UUID（claude --resume -p 需要）
  worktreeCwd: null, // 后台任务工作目录（worktree 路径，由 agents --json 的 cwd 字段给出）
};

// ── 工具函数 ───────────────────────────────────────────────
function ts() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function banner(text) {
  const line = '═'.repeat(60);
  console.log(`\n${CYAN}╔${line}╗${RESET}`);
  const pad = Math.max(0, 58 - [...text].length);
  console.log(`${CYAN}║  ${BOLD}${text}${RESET}${CYAN}${' '.repeat(pad)}  ║${RESET}`);
  console.log(`${CYAN}╚${line}╝${RESET}`);
}

function log(icon, msg) {
  console.log(`  ${GRAY}[${ts()}]${RESET} ${icon} ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function bufToStr(v) {
  if (v == null) return '';
  return Buffer.isBuffer(v) ? v.toString('utf-8') : String(v);
}

// ── 命令执行（execSync，所有 claude 命令前缀 NVM_INIT）──────
/**
 * 同步执行 shell 命令：自动前缀 NVM_INIT 并 cd 到项目根目录。
 * @param {string} cmd - 要执行的命令
 * @param {number} timeoutMs - 超时
 * @returns {{ ok: boolean, stdout: string, stderr: string }}
 */
function run(cmd, timeoutMs = PART_TIMEOUT) {
  const fullCmd = `${NVM_INIT} && cd ${projectRoot} && ${cmd}`;
  try {
    const stdout = execSync(fullCmd, {
      encoding: 'utf-8',
      shell: '/bin/bash',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: bufToStr(err.stdout),
      stderr: bufToStr(err.stderr) || err.message,
    };
  }
}

/** 文件是否包含 getMetrics 方法定义 */
function fileHasGetMetrics(filePath) {
  try {
    return /getMetrics\s*\(/.test(readFileSync(filePath, 'utf-8'));
  } catch {
    return false;
  }
}

// ── Part 1: claude --bg 启动后台任务，捕获 session ID ───────
/**
 * 用 claude --bg 在后台启动任务：给 src/scheduler.js 添加 getMetrics() 方法。
 * --bg 立即返回，输出形如 "backgrounded · <shortId>"，从中解析短 id。
 */
async function part1() {
  console.log(`\n  ${GRAY}── Part 1: claude --bg 启动后台任务 ──${RESET}\n`);

  const prompt =
    'Add a getMetrics() method to the Scheduler class in src/scheduler.js. ' +
    'It should return { running: this.running, queueSize: this.queue.size(), ' +
    'availableTokens: this.limiter.getAvailable(), capacity: this.limiter.capacity }. ' +
    'Place it immediately after the existing getStats() method. ' +
    'Use the Edit tool. Only add this one method; do not modify anything else.';

  const cmd = `claude --bg --model ${BG_MODEL} '${prompt}'`;
  log('🎯', `${CYAN}启动后台任务：给 scheduler.js 添加 getMetrics()${RESET}`);
  console.log(`  ${GRAY}$ claude --bg --model ${BG_MODEL} '...'{RESET}`);

  const result = run(cmd, 30000);
  if (!result.ok) {
    log('❌', `${RED}claude --bg 启动失败${RESET}`);
    console.log(`  ${GRAY}${result.stderr.slice(0, 300)}${RESET}`);
    return false;
  }

  // "backgrounded · 3614618c" 可能在 stdout 或 stderr，合并搜索更稳健
  const combined = `${result.stdout}\n${result.stderr}`;
  const line = combined.split('\n').find((l) => l.includes('backgrounded'));
  const m = line && line.match(/([a-f0-9]{8,})/i);
  const shortId = m && m[1];
  if (!shortId) {
    log('❌', `${RED}未能从 --bg 输出解析 session ID${RESET}`);
    console.log(`  ${GRAY}${combined.slice(0, 400)}${RESET}`);
    return false;
  }

  session.shortId = shortId;
  log('✓', `${GREEN}后台任务已启动${RESET} shortId=${CYAN}${shortId}${RESET}`);
  return true;
}

// ── Part 2: 轮询 claude agents --json，等待完成，验证 getMetrics ─
/**
 * 每 3 秒轮询 claude agents --json，找到匹配 shortId 的 session，等待其完成
 * （state=done 或 worktree 内 scheduler.js 已含 getMetrics），然后显式验证文件。
 * 同时捕获完整 sessionId 与 worktree cwd，供 Part 3 使用。
 */
async function part2() {
  console.log(`\n  ${GRAY}── Part 2: 轮询 claude agents --json 等待完成 ──${RESET}\n`);

  if (!session.shortId) {
    log('❌', `${RED}缺少 session ID，跳过 Part 2${RESET}`);
    return false;
  }

  let finished = false;
  let lastState = 'unknown';

  for (let i = 1; i <= MAX_POLLS; i++) {
    const result = run('claude agents --json', 20000);
    let agent = null;
    if (result.ok) {
      try {
        const arr = JSON.parse(result.stdout.trim());
        agent = (Array.isArray(arr) ? arr : []).find(
          (a) => a && (a.id === session.shortId ||
                       (a.sessionId || '').startsWith(session.shortId))
        );
      } catch { /* JSON 解析失败，当本轮未找到 */ }
    }

    if (agent) {
      // 捕获完整 sessionId 与工作目录（worktree 创建后 cwd 会变）
      session.sessionId = agent.sessionId || session.sessionId;
      if (agent.cwd) session.worktreeCwd = agent.cwd;
      lastState = agent.state || agent.status || 'unknown';

      const schedulerPath = join(session.worktreeCwd || projectRoot, 'src', 'scheduler.js');
      const fileDone = fileHasGetMetrics(schedulerPath);
      const stateDone = String(agent.state).toLowerCase() === 'done';
      const done = fileDone || stateDone;

      log(done ? '✓' : '…',
        `第 ${i}/${MAX_POLLS} 轮：state=${CYAN}${lastState}${RESET} ` +
        `getMetrics=${fileDone ? GREEN + 'yes' + RESET : GRAY + 'no' + RESET}`);
      if (done) { finished = true; break; }
    } else {
      // session 不在列表中：可能已完成被移除，回退检查最近已知 cwd 的文件
      const fallbackPath = join(session.worktreeCwd || projectRoot, 'src', 'scheduler.js');
      const fileDone = fileHasGetMetrics(fallbackPath);
      log(fileDone ? '✓' : '…',
        `第 ${i}/${MAX_POLLS} 轮：未找到 session ${GRAY}(可能已完成)${RESET}`);
      if (fileDone) { finished = true; break; }
    }
    await sleep(POLL_INTERVAL);
  }

  if (!finished) {
    log('⚠', `${YELLOW}轮询 ${MAX_POLLS} 次后未确认完成，仍做最终文件验证${RESET}`);
  }

  // 最终验证：worktree（或主项目）scheduler.js 是否真的新增了 getMetrics
  const verifyPath = join(session.worktreeCwd || projectRoot, 'src', 'scheduler.js');
  const ok = fileHasGetMetrics(verifyPath);
  log(ok ? '✓' : '✗',
    `scheduler.js 包含 getMetrics：${ok ? GREEN + '是' + RESET : RED + '否' + RESET}`);
  if (ok) {
    log('📍', `${GRAY}验证路径：${verifyPath}${RESET}`);
    try {
      const src = readFileSync(verifyPath, 'utf-8');
      const idx = src.indexOf('getMetrics');
      const snippet = src.slice(idx, idx + 120).replace(/\s+/g, ' ').trim();
      console.log(`  ${GRAY}片段：${snippet}${RESET}`);
    } catch { /* noop */ }
  } else if (session.sessionId) {
    log('ℹ', `${GRAY}完整 sessionId=${session.sessionId}${RESET}`);
  }
  return ok;
}

// ── Part 3: claude --resume 恢复会话，验证上下文持久化 ──────
/**
 * 后台 session 仍在运行时无法直接 resume，需先 claude stop 释放。
 * 再用 claude --resume <sessionId> -p --output-format json 询问"添加了什么方法"。
 * 若响应提及 getMetrics，证明后台任务的上下文在 --resume 后仍然持久存在。
 */
async function part3() {
  console.log(`\n  ${GRAY}── Part 3: claude --resume 验证上下文持久化 ──${RESET}\n`);

  if (!session.shortId || !session.sessionId) {
    log('❌', `${RED}缺少 session ID，跳过 Part 3${RESET}`);
    return false;
  }

  // 后台 session 仍在运行时 resume 会报 "currently running as a background agent"，需先 stop
  log('⏹', `${CYAN}先 stop 后台 session 以便 resume${RESET} shortId=${CYAN}${session.shortId}${RESET}`);
  const stopRes = run(`claude stop ${session.shortId}`, 15000);
  log(stopRes.ok ? '✓' : '⚠',
    `stop 结果：${stopRes.ok ? GREEN + 'ok' + RESET : YELLOW + stopRes.stderr.slice(0, 120) + RESET}`);
  await sleep(2000);

  const question = 'What method did you add to src/scheduler.js in this session? Answer with just the method name.';
  const cmd = `claude --resume ${session.sessionId} -p '${question}' --output-format json`;
  log('🎯', `${CYAN}恢复会话并提问${RESET} sessionId=${CYAN}${session.sessionId}${RESET}`);
  console.log(`  ${GRAY}$ claude --resume <session-id> -p '...' --output-format json${RESET}`);

  const result = run(cmd, 90000);
  if (!result.ok) {
    log('❌', `${RED}claude --resume 执行失败${RESET}`);
    console.log(`  ${GRAY}${result.stderr.slice(0, 300)}${RESET}`);
    return false;
  }

  // --output-format json 输出 { result: "...", is_error: false, session_id, ... }
  let answerText = result.stdout;
  let isErr = false;
  try {
    const obj = JSON.parse(result.stdout.trim());
    isErr = !!obj.is_error;
    answerText = typeof obj.result === 'string' ? obj.result : JSON.stringify(obj);
  } catch { /* 非 JSON，按纯文本处理 */ }

  const mentions = /getmetrics/i.test(answerText);
  log(mentions && !isErr ? '✓' : '✗',
    `响应提及 getMetrics：${mentions ? GREEN + '是' + RESET : RED + '否' + RESET}`);
  if (answerText) console.log(`  ${GRAY}响应：${answerText.slice(0, 300)}${RESET}`);
  return mentions && !isErr;
}

// ── 清理：移除后台任务创建的 worktree ──────────────────────
/** best-effort 移除 Part 1 后台任务创建的 git worktree，保持项目可重复运行。 */
function cleanup() {
  if (!session.worktreeCwd) return;
  const wtPath = session.worktreeCwd;
  const branch = `worktree-${basename(wtPath)}`;
  log('🧹', `${GRAY}清理 worktree：${wtPath}${RESET}`);
  run(
    `git worktree unlock "${wtPath}" 2>/dev/null; ` +
    `git worktree remove --force "${wtPath}" 2>/dev/null; ` +
    `git branch -D ${branch} 2>/dev/null; true`,
    20000
  );
  log('✓', `${GRAY}worktree 清理完成${RESET}`);
}

// ── 主流程 ─────────────────────────────────────────────────
async function main() {
  console.log('\n');
  banner('coder-bridge · Level 4 后台与持久化 Agent 验证');
  console.log(`  ${GRAY}验证目标：后台任务执行 + 会话上下文跨 --resume 持久化${RESET}`);
  console.log(`  ${GRAY}Part 1：claude --bg 启动后台任务，捕获 session ID${RESET}`);
  console.log(`  ${GRAY}Part 2：轮询 claude agents --json 等待完成，验证 getMetrics 已写入${RESET}`);
  console.log(`  ${GRAY}Part 3：claude --resume 恢复会话，验证上下文提及 getMetrics${RESET}`);
  console.log(`  ${GRAY}时间：${new Date().toISOString()}${RESET}`);
  console.log(`  ${GRAY}项目：${projectRoot}${RESET}`);

  const results = [];

  // Part 1
  const t1 = Date.now();
  let p1Ok = false;
  try { p1Ok = await part1(); }
  catch (err) { log('❌', `${RED}Part 1 出错：${err.message}${RESET}`); }
  results.push({ name: 'Part 1: claude --bg 启动后台任务', duration: Date.now() - t1, ok: p1Ok });

  // Part 2
  const t2 = Date.now();
  let p2Ok = false;
  try { p2Ok = await part2(); }
  catch (err) { log('❌', `${RED}Part 2 出错：${err.message}${RESET}`); }
  results.push({ name: 'Part 2: 轮询等待完成 + 验证 getMetrics', duration: Date.now() - t2, ok: p2Ok });

  // Part 3
  const t3 = Date.now();
  let p3Ok = false;
  try { p3Ok = await part3(); }
  catch (err) { log('❌', `${RED}Part 3 出错：${err.message}${RESET}`); }
  results.push({ name: 'Part 3: claude --resume 上下文持久化', duration: Date.now() - t3, ok: p3Ok });

  // 清理 worktree（best-effort，不影响验证结果）
  try { cleanup(); } catch { /* noop */ }

  // ── 总结 ─────────────────────────────────────────────────
  console.log('\n');
  banner('Level 4 后台与持久化 Agent 验证总结');

  const allOk = results.every((r) => r.ok);
  if (allOk) {
    console.log(`  ${GREEN}${BOLD}✓ 后台任务 + 持久化会话链路全部验证通过${RESET}\n`);
  } else {
    console.log(`  ${YELLOW}${BOLD}⚠ 部分验证未通过${RESET}\n`);
  }

  // 总结表
  console.log(`  ${GRAY}${'─'.repeat(60)}${RESET}`);
  for (const r of results) {
    const dur = (r.duration / 1000).toFixed(1) + 's';
    const status = r.ok ? `${GREEN}✓ PASS${RESET}` : `${RED}✗ FAIL${RESET}`;
    const pad = Math.max(2, 40 - r.name.length);
    console.log(`  ${BOLD}${r.name}${RESET}${' '.repeat(pad)}${GRAY}${dur.padStart(7)}${RESET}  ${status}`);
  }
  console.log(`  ${GRAY}${'─'.repeat(60)}${RESET}`);

  const totalDur = results.reduce((s, r) => s + r.duration, 0);
  const passCount = results.filter((r) => r.ok).length;
  console.log(
    `\n  ${BOLD}总耗时：${RESET}${GRAY}${(totalDur / 1000).toFixed(1)}s  ` +
    `${RESET}${BOLD}通过：${RESET}${GRAY}${passCount}/${results.length}${RESET}`
  );

  console.log(`\n  ${BOLD}验证内容：${RESET}${GRAY}Part 1 用 claude --bg 在后台启动任务，给 scheduler.js 添加 getMetrics()；${RESET}`);
  console.log(`  ${GRAY}Part 2 轮询 claude agents --json 等待任务完成并验证文件确实被改；${RESET}`);
  console.log(`  ${GRAY}Part 3 用 claude --resume 恢复同一会话，确认其记得添加过 getMetrics，证明上下文持久化。${RESET}\n`);

  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n  ${RED}Demo 运行出错：${err.message}${RESET}\n`);
  try { cleanup(); } catch { /* noop */ }
  process.exit(1);
});
