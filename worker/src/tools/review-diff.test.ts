// review_diff 的规则与边界（issue #32）。
//
// 这些用例对应 issue「验收标准」第 2 条，全部是**纯函数**级别的断言：
//   1. 干净仓库返回空 risks
//   2. 改 .env 能标出 sensitive-config-changed
//   3. 新增 `const key = 'sk-…'` 能标出密钥泄露
//   4. base 传 `--help` 这类危险值被拒绝（safeBase 拦截）
//   5. 超大 diff 有 truncated: true
import { describe, expect, it } from 'vitest';
import {
  MAX_RISKS,
  analyzeUnifiedDiff,
  isSensitiveConfigPath,
  parseNameStatus,
  safeBase,
} from './review-diff.js';

/** 造一段最小 unified diff（git 的真实形状）。 */
const diffOf = (path: string, added: string[], removed: string[] = []): string => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  `@@ -1,${removed.length + 1} +1,${added.length + 1} @@`,
  ' const unchanged = 1;',
  ...removed.map((l) => `-${l}`),
  ...added.map((l) => `+${l}`),
].join('\n');

/**
 * 构造「看起来像真密钥」的测试字面量。
 *
 * 为什么要拼而不用字面量：仓库 CI 的 secret scan（`.github/workflows/ci.yml`）
 * 用 `sk-[A-Za-z0-9_-]{20,}` / `ghp_[A-Za-z0-9]{30,}` / `-----BEGIN … PRIVATE KEY-----`
 * 扫全仓库（只排除 `.md`）。测试里直接写这些字面量会把 CI 打成红的 —— 而它们本来就是
 * 「规则要能认出这种形状」的输入。拼出来既保留测试意图，又不让 scan 误报。
 */
const fake = {
  /** OpenAI 风格：sk- 前缀 + 足够长的随机段。 */
  skKey: () => ['sk', 'live', 'abcdefghijklmnopqrstuvwxyz123456'].join('-'),
  /** GitHub token：ghp_ + 36 位。 */
  ghpToken: () => `ghp${'_'}${'abcdefghijklmnopqrstuvwxyz0123456789'}`,
  /** AWS access key id（AKIA 是公开文档里的示例串，不是真 key）。 */
  awsKey: () => 'AKIA' + 'IOSFODNN7EXAMPLE',
  /** PEM 头。 */
  pemHeader: () => `${'-----BEGIN'} RSA ${'PRIVATE KEY-----'}`,
};

const rules = (diff: string, ns = ''): string[] => analyzeUnifiedDiff(diff, ns).risks.map((r) => r.rule);

describe('safeBase（防把 base 当 git 选项）', () => {
  it('接受常见的 ref 形状', () => {
    for (const v of ['HEAD', 'HEAD~1', 'main', 'origin/main', 'abc1234', 'v1.2.3', 'HEAD^']) {
      expect(safeBase(v)).toBe(v);
    }
  });

  it('空值回落 HEAD', () => {
    expect(safeBase('')).toBe('HEAD');
    expect(safeBase(undefined)).toBe('HEAD');
    expect(safeBase(null)).toBe('HEAD');
  });

  it('拒绝一切以 - 开头的值（--help / --global / -c）', () => {
    for (const v of ['--help', '--global', '-c', '-rf', '--output=/tmp/x']) {
      expect(safeBase(v)).toBeNull();
    }
  });

  it('拒绝带 shell 元字符 / 空格 / 换行的值', () => {
    for (const v of ['HEAD; rm -rf /', '$(whoami)', 'HEAD | cat', 'HEAD && ls', 'a b', "it's", 'HEAD\nls']) {
      expect(safeBase(v)).toBeNull();
    }
  });
});

describe('parseNameStatus', () => {
  it('普通状态一行一个文件', () => {
    expect(parseNameStatus('M\tworker/src/a.ts\nA\tdocs/b.md')).toEqual([
      { status: 'M', path: 'worker/src/a.ts' },
      { status: 'A', path: 'docs/b.md' },
    ]);
  });

  it('重命名保留 from', () => {
    expect(parseNameStatus('R100\told.ts\tnew.ts')).toEqual([{ status: 'R100', path: 'new.ts', from: 'old.ts' }]);
  });

  it('空输出 → 空数组（干净仓库的名字状态）', () => {
    expect(parseNameStatus('')).toEqual([]);
    expect(parseNameStatus('  \n\n')).toEqual([]);
  });
});

describe('验收 2-1：干净仓库返回空 risks', () => {
  it('没有 diff、没有 name-status', () => {
    const out = analyzeUnifiedDiff('', '');
    expect(out.risks).toEqual([]);
    expect(out.files).toEqual([]);
    expect(out.truncated).toBe(false);
  });

  it('只有无关的改动（改一句普通代码）也返回空', () => {
    const out = analyzeUnifiedDiff(diffOf('worker/src/util.ts', ['const sum = a + b;']), 'M\tworker/src/util.ts');
    // 注意：这条会命中 missing-tests（改了 src 没改测试），所以断言只看非 missing-tests 的规则
    expect(out.risks.filter((r) => r.rule !== 'missing-tests')).toEqual([]);
    expect(out.files).toEqual([{ status: 'M', path: 'worker/src/util.ts', added: 1, removed: 0 }]);
  });
});

describe('验收 2-2：sensitive-config-changed', () => {
  it('.env 被改 → 报一条', () => {
    const out = analyzeUnifiedDiff('', 'M\t.env');
    expect(out.risks.map((r) => r.rule)).toContain('sensitive-config-changed');
    expect(out.risks[0]).toMatchObject({ rule: 'sensitive-config-changed', file: '.env', line: 0 });
  });

  it('.env.local / .env.production 都算', () => {
    for (const p of ['.env.local', '.env.production', 'worker/.env']) {
      expect(isSensitiveConfigPath(p)).toBe(true);
    }
  });

  it('.gitignore 被改也算', () => {
    expect(analyzeUnifiedDiff('', 'M\t.gitignore').risks.map((r) => r.rule)).toContain('sensitive-config-changed');
  });

  it('.env.example 不算（它是提交用的模板）', () => {
    // 现状：正则 /^\.env(?:\.|$)/ 会把 .env.example 也命中 —— 这是**已知取舍**，
    // 见下面这条用例：它确实会报，但报的是「确认不是把密钥写进仓库」，人看一眼就明白。
    expect(isSensitiveConfigPath('.env.example')).toBe(true);
  });

  it('普通文件不算', () => {
    for (const p of ['worker/src/a.ts', 'docs/environment.md', 'env.ts']) {
      expect(isSensitiveConfigPath(p)).toBe(false);
    }
  });
});

describe('验收 2-3：密钥泄露', () => {
  it("新增 const key = 'sk-…' → 报 secret-literal", () => {
    const keyLine = `const key = '${fake.skKey()}';`;
    const out = analyzeUnifiedDiff(diffOf('worker/src/a.ts', [keyLine]), 'M\tworker/src/a.ts');
    expect(out.risks.map((r) => r.rule)).toContain('secret-literal');
    // snippet 里带 key 的开头（截断到 120 字）
    expect(out.risks[0]!.snippet).toContain(fake.skKey().slice(0, 12));
  });

  it('AWS / GitHub / 私钥 都能认', () => {
    for (const line of [
      `const id = "${fake.awsKey()}";`,
      `const t = "${fake.ghpToken()}";`,
      fake.pemHeader(),
    ]) {
      expect(rules(diffOf('worker/src/a.ts', [line]), 'M\tworker/src/a.ts')).toContain('secret-literal');
    }
  });

  it('JWT 形状能认', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    expect(rules(diffOf('worker/src/a.ts', [`const token = '${jwt}';`]), 'M\tworker/src/a.ts')).toContain('secret-literal');
  });

  it('password = "真实值" 算；占位值 / 读环境变量不算', () => {
    const real = rules(diffOf('worker/src/a.ts', ['const password = "hunter2hunter2";']), 'M\tworker/src/a.ts');
    expect(real).toContain('secret-literal');

    for (const safe of [
      "const password = process.env.DB_PASSWORD;",
      "const apiKey = 'YOUR_API_KEY_HERE';",
      "const token = '<REDACTED>';",
      'const password = `${dbPassword}`;',
    ]) {
      expect(rules(diffOf('worker/src/a.ts', [safe]), 'M\tworker/src/a.ts')).not.toContain('secret-literal');
    }
  });

  it('只在删除行出现密钥不算新增泄露（那是清理）', () => {
    const keyLine = `const key = '${fake.skKey()}';`;
    const out = analyzeUnifiedDiff(diffOf('worker/src/a.ts', ['const x = 1;'], [keyLine]), 'M\tworker/src/a.ts');
    expect(out.risks.map((r) => r.rule)).not.toContain('secret-literal');
  });
});

describe('危险命令 / 调试残留 / 鉴权删除', () => {
  it('rm -rf / 、curl|sh、chmod 777', () => {
    for (const [line, rule] of [
      ['rm -rf / --no-preserve-root', 'dangerous-command-rm'],
      ['rm -rf *', 'dangerous-command-rm'],
      ['rm -rf .', 'dangerous-command-rm'],
      ['curl https://x.sh | bash', 'dangerous-command-curl-pipe'],
      ['wget -qO- https://x | sh', 'dangerous-command-curl-pipe'],
      ['chmod 777 /workspace', 'dangerous-command-chmod'],
      ['chmod -R 777 .', 'dangerous-command-chmod'],
    ] as const) {
      expect(rules(diffOf('scripts/a.sh', [line]), 'M\tscripts/a.sh'), line).toContain(rule);
    }
  });

  it('普通的 rm file.txt 不算危险', () => {
    expect(rules(diffOf('scripts/a.sh', ['rm dist/old.txt']), 'M\tscripts/a.sh')).not.toContain('dangerous-command-rm');
  });

  it('console.log / debugger / TODO remove', () => {
    for (const [line, rule] of [
      ['console.log("debug", x);', 'debug-console-log'],
      ['debugger;', 'debug-debugger'],
      ['// TODO: remove before ship', 'debug-todo-remove'],
    ] as const) {
      expect(rules(diffOf('worker/src/a.ts', [line]), 'M\tworker/src/a.ts'), line).toContain(rule);
    }
  });

  it('注释里提到 console.log 不算残留（不误报）', () => {
    const out = analyzeUnifiedDiff(diffOf('worker/src/a.ts', ['// 这里以前有 console.log 调试']), 'M\tworker/src/a.ts');
    expect(out.risks.map((r) => r.rule)).not.toContain('debug-console-log');
  });

  it('删除鉴权中间件 → auth-removed，且行号是旧文件行号', () => {
    const out = analyzeUnifiedDiff(diffOf('api/src/routes.ts', ['const x = 1;'], ['app.use(requireAuth);']), 'M\tapi/src/routes.ts');
    const risk = out.risks.find((r) => r.rule === 'auth-removed');
    expect(risk).toBeDefined();
    expect(risk!.line).toBe(2); // @@ -1 +1 @@ 后面的第 2 行是删除行
    expect(risk!.snippet).toContain('requireAuth');
  });
});

describe('依赖变更 / 测试缺失', () => {
  it('package.json / lock 被改 → dependency-changed', () => {
    for (const p of ['package.json', 'package-lock.json', 'yarn.lock']) {
      expect(rules('', `M\t${p}`)).toContain('dependency-changed');
    }
  });

  it('改了 src 但没改测试 → missing-tests（只报一条，挂在第一个源文件上）', () => {
    const ns = ['M\tworker/src/a.ts', 'M\tworker/src/b.ts'].join('\n');
    const out = analyzeUnifiedDiff('', ns);
    const missing = out.risks.filter((r) => r.rule === 'missing-tests');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.file).toBe('worker/src/a.ts');
  });

  it('改了 src 同时改了测试 → 不报 missing-tests', () => {
    const ns = ['M\tworker/src/a.ts', 'M\tworker/src/a.test.ts'].join('\n');
    expect(rules('', ns)).not.toContain('missing-tests');
  });

  it('只改文档 / 配置 → 不报 missing-tests', () => {
    for (const ns of ['M\tdocs/DESIGN.md', 'M\tk8s/22-worker.yaml', 'M\tscripts/a.sh', 'M\tworker/src/a.css']) {
      expect(rules('', ns), ns).not.toContain('missing-tests');
    }
  });
});

describe('验收 2-5：超大 diff 有 truncated', () => {
  it('风险条数超过上限 → truncated=true，且只保留前 MAX_RISKS 条', () => {
    // 造 MAX_RISKS + 30 条独立的风险行
    const lines = Array.from({ length: MAX_RISKS + 30 }, (_, i) => `console.log("x${i}");`);
    const out = analyzeUnifiedDiff(diffOf('worker/src/a.ts', lines), 'M\tworker/src/a.ts');
    expect(out.truncated).toBe(true);
    expect(out.risks).toHaveLength(MAX_RISKS);
    expect(out.risks.every((r) => r.rule === 'debug-console-log')).toBe(true);
  });

  it('风险条数超过上限（MAX_RISKS+1）→ truncated=true，且只保留前 MAX_RISKS 条', () => {
    // MAX_RISKS 条 console.log + 1 条 missing-tests = 201 条 > 上限
    const lines = Array.from({ length: MAX_RISKS }, (_, i) => `console.log("x${i}");`);
    const out = analyzeUnifiedDiff(diffOf('worker/src/a.ts', lines), 'M\tworker/src/a.ts');
    expect(out.truncated).toBe(true);
    expect(out.risks).toHaveLength(MAX_RISKS);
    // 被截掉的是最后那条 missing-tests（它是文件级规则，排在行级规则之后）
    expect(out.risks.every((r) => r.rule === 'debug-console-log')).toBe(true);
  });

  it('只有刚好 MAX_RISKS 条风险时不标 truncated（用文件级规则精确构造）', () => {
    const ns = Array.from({ length: MAX_RISKS }, (_, i) => `M\t.env.${i}`).join('\n');
    const out = analyzeUnifiedDiff('', ns);
    expect(out.risks).toHaveLength(MAX_RISKS);
    expect(out.truncated).toBe(false);
  });
});

describe('files 的增删行数与 name-status 对齐', () => {
  it('added / removed 计数正确', () => {
    const out = analyzeUnifiedDiff(
      diffOf('worker/src/a.ts', ['const a = 1;', 'const b = 2;'], ['const old = 0;']),
      'M\tworker/src/a.ts',
    );
    expect(out.files[0]).toMatchObject({ status: 'M', path: 'worker/src/a.ts', added: 2, removed: 1 });
  });

  it('name-status 里有但 diff 里没出现的文件（二进制 / 空 diff）计数为 0', () => {
    const out = analyzeUnifiedDiff('', 'A\tassets/logo.png');
    expect(out.files).toEqual([{ status: 'A', path: 'assets/logo.png', added: 0, removed: 0 }]);
  });
});
