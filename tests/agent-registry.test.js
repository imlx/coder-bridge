import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRegistry, BUILTIN_AGENTS, RegistryError } from '../src/agent-registry.js';

// ── Mock ClaudeBridge ──────────────────────────────────────

function mockBridge() {
  const agents = {};
  return {
    _agents: agents,
    withAgent(name, config) {
      agents[name] = config;
      return this;
    },
  };
}

// ── 测试 ───────────────────────────────────────────────────

describe('AgentRegistry - 构造', () => {
  it('默认加载 5 个内置角色', () => {
    const reg = new AgentRegistry();
    assert.equal(reg.list().length, 5);
    assert.ok(reg.has('reviewer'));
    assert.ok(reg.has('fixer'));
    assert.ok(reg.has('tester'));
    assert.ok(reg.has('architect'));
    assert.ok(reg.has('coder'));
  });

  it('builtins=false 时不加载内置角色', () => {
    const reg = new AgentRegistry({ builtins: false });
    assert.equal(reg.list().length, 0);
  });
});

describe('AgentRegistry - register / unregister', () => {
  it('注册自定义角色', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('debugger', {
      description: '调试专家',
      prompt: 'You are a debugger.',
    });
    assert.ok(reg.has('debugger'));
    assert.equal(reg.get('debugger').prompt, 'You are a debugger.');
  });

  it('同名注册覆盖更新', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('worker', { prompt: 'v1' });
    reg.register('worker', { prompt: 'v2' });
    assert.equal(reg.get('worker').prompt, 'v2');
  });

  it('register 链式返回', () => {
    const reg = new AgentRegistry({ builtins: false });
    const result = reg.register('a', { prompt: 'x' });
    assert.strictEqual(result, reg);
  });

  it('register 校验 name 非空', () => {
    const reg = new AgentRegistry({ builtins: false });
    assert.throws(() => reg.register('', { prompt: 'x' }), RegistryError);
    assert.throws(() => reg.register(null, { prompt: 'x' }), RegistryError);
  });

  it('register 校验 prompt 必填', () => {
    const reg = new AgentRegistry({ builtins: false });
    assert.throws(() => reg.register('x', {}), RegistryError);
    assert.throws(() => reg.register('x', { prompt: 123 }), RegistryError);
  });

  it('unregister 已存在角色返回 true', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('temp', { prompt: 'x' });
    assert.equal(reg.unregister('temp'), true);
    assert.ok(!reg.has('temp'));
  });

  it('unregister 不存在角色返回 false', () => {
    const reg = new AgentRegistry({ builtins: false });
    assert.equal(reg.unregister('ghost'), false);
  });

  it('register 可携带 model 和 tools', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('special', {
      prompt: 'x',
      model: 'claude-sonnet-4',
      tools: ['Read', 'Write'],
    });
    const agent = reg.get('special');
    assert.equal(agent.model, 'claude-sonnet-4');
    assert.deepEqual(agent.tools, ['Read', 'Write']);
  });
});

describe('AgentRegistry - get / list / has', () => {
  it('get 返回副本，修改不影响内部', () => {
    const reg = new AgentRegistry();
    const agent = reg.get('reviewer');
    agent.prompt = 'modified';
    assert.notEqual(reg.get('reviewer').prompt, 'modified');
  });

  it('get 不存在返回 null', () => {
    const reg = new AgentRegistry();
    assert.equal(reg.get('nonexistent'), null);
  });

  it('list 返回角色名数组', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('a', { prompt: 'x' });
    reg.register('b', { prompt: 'y' });
    assert.deepEqual(reg.list().sort(), ['a', 'b']);
  });
});

describe('AgentRegistry - toJSON / toObject', () => {
  it('toJSON 返回有效 JSON 字符串', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('worker', { prompt: 'Do work.' });
    const json = reg.toJSON();
    const parsed = JSON.parse(json);
    assert.ok(parsed.worker);
    assert.equal(parsed.worker.prompt, 'Do work.');
  });

  it('toJSON 包含所有注册角色', () => {
    const reg = new AgentRegistry();
    const parsed = JSON.parse(reg.toJSON());
    for (const name of ['reviewer', 'fixer', 'tester', 'architect']) {
      assert.ok(parsed[name], `Missing ${name}`);
    }
  });

  it('toObject 返回纯对象副本', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('x', { prompt: 'p' });
    const obj = reg.toObject();
    assert.ok(obj.x);
    obj.x.prompt = 'changed';
    assert.notEqual(reg.get('x').prompt, 'changed');
  });
});

describe('AgentRegistry - select', () => {
  it('select 已注册角色返回名称', () => {
    const reg = new AgentRegistry();
    assert.equal(reg.select('reviewer'), 'reviewer');
  });

  it('select 未注册角色抛 RegistryError', () => {
    const reg = new AgentRegistry();
    assert.throws(() => reg.select('ghost'), RegistryError);
  });

  it('select 错误信息包含可用角色列表', () => {
    const reg = new AgentRegistry();
    try {
      reg.select('ghost');
      assert.fail('should have thrown');
    } catch (err) {
      assert.ok(err.message.includes('reviewer'));
    }
  });
});

describe('AgentRegistry - fromTask', () => {
  it('review 关键词匹配 reviewer', () => {
    const reg = new AgentRegistry();
    const result = reg.fromTask('Please review this code for bugs');
    assert.equal(result.name, 'reviewer');
    assert.ok(result.score > 0);
    assert.ok(result.matched.length > 0);
  });

  it('fix 关键词匹配 fixer', () => {
    const reg = new AgentRegistry();
    const result = reg.fromTask('Fix the null pointer bug in scheduler');
    assert.equal(result.name, 'fixer');
  });

  it('test 关键词匹配 tester', () => {
    const reg = new AgentRegistry();
    const result = reg.fromTask('Write tests for the rate limiter edge cases');
    assert.equal(result.name, 'tester');
  });

  it('design 关键词匹配 architect', () => {
    const reg = new AgentRegistry();
    const result = reg.fromTask('Refactor the module design for better abstraction');
    assert.equal(result.name, 'architect');
  });

  it('中文关键词匹配', () => {
    const reg = new AgentRegistry();
    assert.equal(reg.fromTask('请审查这段代码').name, 'reviewer');
    assert.equal(reg.fromTask('修复这个 bug').name, 'fixer');
    assert.equal(reg.fromTask('为这个模块写测试').name, 'tester');
    assert.equal(reg.fromTask('重构架构设计').name, 'architect');
  });

  it('无匹配关键词默认 reviewer', () => {
    const reg = new AgentRegistry();
    const result = reg.fromTask('Calculate fibonacci numbers');
    assert.equal(result.name, 'reviewer');
    assert.equal(result.score, 0);
  });

  it('多角色匹配取最高分', () => {
    const reg = new AgentRegistry();
    // "fix" 和 "test" 都出现，但 "fix" 出现两次 (fix + bug)，"test" 出现一次
    const result = reg.fromTask('Fix the test bug and run the fix again');
    assert.equal(result.name, 'fixer');
    assert.ok(result.score >= 2);
  });

  it('空输入返回默认角色', () => {
    const reg = new AgentRegistry();
    assert.equal(reg.fromTask('').name, 'reviewer');
    assert.equal(reg.fromTask(null).name, 'reviewer');
    assert.equal(reg.fromTask(undefined).name, 'reviewer');
  });

  it('builtins=false 且无角色时返回 null', () => {
    const reg = new AgentRegistry({ builtins: false });
    const result = reg.fromTask('review this code');
    assert.equal(result.name, null);
  });
});

describe('AgentRegistry - applyTo (ClaudeBridge 集成)', () => {
  it('applyTo 将所有角色注入 bridge', () => {
    const reg = new AgentRegistry();
    const bridge = mockBridge();
    reg.applyTo(bridge);

    assert.ok(bridge._agents.reviewer);
    assert.ok(bridge._agents.fixer);
    assert.ok(bridge._agents.tester);
    assert.ok(bridge._agents.architect);
  });

  it('applyTo 返回 bridge（链式）', () => {
    const reg = new AgentRegistry();
    const bridge = mockBridge();
    const result = reg.applyTo(bridge);
    assert.strictEqual(result, bridge);
  });

  it('applyTo 校验 bridge 有 withAgent 方法', () => {
    const reg = new AgentRegistry();
    assert.throws(() => reg.applyTo({}), RegistryError);
    assert.throws(() => reg.applyTo(null), RegistryError);
  });

  it('applyTo 只注入已注册角色', () => {
    const reg = new AgentRegistry({ builtins: false });
    reg.register('custom', { prompt: 'x' });
    const bridge = mockBridge();
    reg.applyTo(bridge);

    assert.ok(bridge._agents.custom);
    assert.ok(!bridge._agents.reviewer);
  });
});

describe('BUILTIN_AGENTS', () => {
  it('每个内置角色都有 description 和 prompt', () => {
    for (const [name, config] of Object.entries(BUILTIN_AGENTS)) {
      assert.ok(config.description, `${name} missing description`);
      assert.ok(config.prompt, `${name} missing prompt`);
      assert.ok(typeof config.prompt === 'string', `${name} prompt not string`);
      assert.ok(config.prompt.length > 50, `${name} prompt too short`);
    }
  });

  it('内置角色 prompt 包含行为约束', () => {
    // reviewer 应该提到审查规则
    assert.ok(BUILTIN_AGENTS.reviewer.prompt.includes('bug') || BUILTIN_AGENTS.reviewer.prompt.includes('审查'));
    // fixer 应该提到最小改动
    assert.ok(BUILTIN_AGENTS.fixer.prompt.includes('minimal') || BUILTIN_AGENTS.fixer.prompt.includes('最小'));
    // tester 应该提到边界条件
    assert.ok(BUILTIN_AGENTS.tester.prompt.includes('boundary') || BUILTIN_AGENTS.tester.prompt.includes('边界'));
    // architect 应该提到抽象
    assert.ok(BUILTIN_AGENTS.architect.prompt.includes('abstract') || BUILTIN_AGENTS.architect.prompt.includes('抽象'));
  });
});
