// 改动审查的**纯函数**部分（issue #32）。
//
// 从 FinalCheck 的 `src/review-diff.mjs` 移植，改造点：
//   - 原文在宿主机 spawn('git') 读本机仓库；fcloud 的 worker 只能通过 Sandbox.exec 操作沙箱，
//     所以「跑 git」放在 ./review-diff-tool.ts，这里只留与 IO 无关的解析与规则。
//   - 规则集按 issue 要求补厚（原文只有 sensitive-config-changed 一条真正生效的路径规则）。
//
// 安全边界（继承 FC，不可放宽）：
//   - 只读 git diff；绝不 add / commit / checkout / push
//   - 禁 --ext-diff / --textconv（防 .gitattributes / git config 里藏命令执行）
//   - 不执行被审代码
//   - 规则只做**确定性文本匹配**，不做「AI 猜测式审查」
//
// 为什么把规则放纯函数：验收要求「干净仓库返回空 risks」「改 .env 能标出来」这类断言
// 必须能直接喂文本验证，不依赖真 git 与真仓库。

/** base 允许的形状：ref 名 / 相对 ref / sha。为空或带 `-` 一律拒绝（防把 base 当 git 选项）。 */
const SAFE_BASE_RE = /^[A-Za-z0-9._/~^@{}+\-]+$/;

/** 单条风险的截图片段上限（与 FC 一致）。 */
export const SNIPPET_MAX = 120;
/** 风险条数上限；超了标 truncated（与 FC 一致）。 */
export const MAX_RISKS = 200;

export interface DiffFile {
  /** git --name-status 的状态字母：M / A / D / R100 / C… */
  status: string;
  path: string;
  /** 重命名 / 复制时的原路径。 */
  from?: string;
  added: number;
  removed: number;
}

export interface DiffRisk {
  /** 规则名（稳定标识，前端与测试都按它断言）。 */
  rule: string;
  file: string;
  /** 新文件里的行号；删除行是旧文件的行号；整文件级规则（配置/依赖/测试）为 0。 */
  line: number;
  /** 给人看的一句话（≤ 80 字）。 */
  message: string;
  /** 触发的那一行（去掉 +/- 前缀，≤ 120 字）。 */
  snippet: string;
}

export interface DiffAnalysis {
  files: DiffFile[];
  risks: DiffRisk[];
  truncated: boolean;
}

/**
 * 校验 base。返回 null = 不合法。
 *
 * 注意这里**不做任何转义**：不合法就拒绝。原实现的做法（拒绝以 `-` 开头 + 白名单字符）
 * 是对的 —— 转义在 shell 层面可以做，但在「参数是不是 git 选项」这件事上没用。
 */
export function safeBase(value: unknown): string | null {
  const s = String(value ?? 'HEAD').trim();
  if (s === '') return 'HEAD';
  if (s.startsWith('-')) return null;
  if (!SAFE_BASE_RE.test(s)) return null;
  return s;
}

/** 解析 `git diff --name-status` 的输出。 */
export function parseNameStatus(text: string): Array<{ status: string; path: string; from?: string }> {
  const files: Array<{ status: string; path: string; from?: string }> = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line === '') continue;
    const parts = line.split('\t');
    const status = parts[0] ?? '';
    if (status === '') continue;
    if ((status.startsWith('R') || status.startsWith('C')) && parts.length >= 3) {
      files.push({ status, path: parts[2]!, from: parts[1]! });
    } else if (parts.length >= 2) {
      files.push({ status, path: parts[1]! });
    }
  }
  return files;
}

/** 从 `diff --git a/x b/y` 里取 b 侧路径。 */
function headerPath(line: string): string | null {
  const idx = line.lastIndexOf(' b/');
  return idx >= 0 ? line.slice(idx + 3) : null;
}

/** 从 `+++ b/x` / `--- a/x` 里取路径（`/dev/null` 返回 null）。 */
function prefixedPath(line: string, prefix: string): string | null {
  const rest = line.slice(4).trim();
  if (rest === '' || rest === '/dev/null') return null;
  return rest.startsWith(prefix) ? rest.slice(prefix.length) : rest;
}

const snippetOf = (line: string): string => String(line ?? '').replace(/^[+\- ]/, '').trim().slice(0, SNIPPET_MAX);

// ---------- 规则 ----------

/**
 * 密钥 / 口令字面量（issue #32 第 2 条）。
 *
 * 三层，任一命中即报：
 *   1. 赋值形：`api_key = "…"` / `password: '…'`（键名在白名单里且值 ≥ 8 字）
 *   2. 已知格式：`sk-` 开头的 OpenAI 风格 key、`AKIA…`（AWS）、GitHub 的 ghp_/gho_/ghs_、`BEGIN … PRIVATE KEY`
 *   3. JWT 形状：`eyJ…` 三段 base64url
 *
 * **占位值要放过**：`password = 'YOUR_PASSWORD'` / `apiKey: process.env.X` / `token: '<REDACTED>'`
 * 都只是在读环境变量或写占位，不是泄露。所以第 1 层额外要求「值看起来不像占位」。
 */
const SECRET_ASSIGN_RE = /(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token)\b\s*[:=]\s*["'`][^"'`\s]{8,}/i;
const SECRET_LITERAL_RE = new RegExp(
  [
    String.raw`sk-(?:ant-|proj-)?[A-Za-z0-9_\-]{16,}`, // OpenAI / Anthropic 风格
    String.raw`\bAKIA[0-9A-Z]{16}\b`, // AWS access key id
    String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}\b`, // GitHub token
    String.raw`-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----`,
  ].join('|'),
);
/** JWT：三段 base64url，头两段以 eyJ 开头（`{"` 的 base64）。 */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
/**
 * 占位值的特征：读环境变量 / 明显是占位词 / 纯变量插值。
 *
 * `${dbPassword}` 这类**模板字符串插值**也要放过：它只是把变量拼进字符串，值不在源码里。
 * 漏了这条会把 `const password = `${x}`;` 误报成泄露。
 */
const PLACEHOLDER_RE = /process\.env|os\.environ|getenv|ENV\[|YOUR_|REDACTED|EXAMPLE|placeholder|changeme|<[A-Za-z_]+>|xxx+|TODO|\$\{/i;

function looksLikeSecret(body: string): boolean {
  if (SECRET_LITERAL_RE.test(body) || JWT_RE.test(body)) return true;
  if (SECRET_ASSIGN_RE.test(body)) {
    // 赋值形：值里不能是占位
    return !PLACEHOLDER_RE.test(body);
  }
  return false;
}

/** 危险命令（issue #32 第 3 条）：删库式 rm、curl|sh、chmod 777。 */
const DANGEROUS_CMD_RES: Array<{ rule: string; re: RegExp; message: string }> = [
  {
    rule: 'dangerous-command-rm',
    // `rm -rf /`、`rm -rf .`、`rm -rf *`、`rm -fr ~`
    re: /\brm\s+(?:-[A-Za-z]*[rf][A-Za-z]*\s+)*(?:\/|\.|~|\*|\$HOME)/,
    message: '新增了危险删除命令（rm -rf 指向根目录 / 当前目录 / 通配）',
  },
  {
    rule: 'dangerous-command-curl-pipe',
    // curl/wget 的输出直接喂给 shell
    re: /\b(?:curl|wget)\s+[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python|node)\b/,
    message: '新增了「下载即执行」（curl/wget 管道给 shell）',
  },
  {
    rule: 'dangerous-command-chmod',
    re: /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx)\b/,
    message: '新增了 chmod 777（放开全部权限）',
  },
];

/** 调试残留（issue #32 第 4 条）：只认新增行，且要求是「语句级」而不是注释里的提及。 */
const DEBUG_RES: Array<{ rule: string; re: RegExp; message: string }> = [
  {
    rule: 'debug-console-log',
    re: /\bconsole\s*\.\s*(?:log|debug|trace|dir)\s*\(/,
    message: '新增了 console.log / debug 调试输出（交付前应清掉）',
  },
  { rule: 'debug-debugger', re: /\bdebugger\s*;?\s*$/i, message: '新增了 debugger 断点' },
  {
    rule: 'debug-todo-remove',
    // 「待删除」类 TODO。注释里写也算 —— 这**正是**它的目标（提醒交付前清掉）。
    // 所以这条不受 isCommentLine 保护，见下面调用处。
    re: /(?:TODO|FIXME|XXX)\s*[：:]?\s*(?:remove|delete|删掉|移除)/i,
    message: '新增了「待删除」类 TODO',
  },
];

/**
 * 这条新增行是不是注释。
 *
 * 为什么要判：规则的目的是抓「调试残留」，注释里写 `// console.log 调试用的` 不算残留；
 * 不改代码只改注释也不该报。这条是**确定性**判断（行首是 // 、# 、* 、<!-- ），不是猜测。
 */
function isCommentLine(body: string): boolean {
  const t = body.trim();
  return t.startsWith('//') || t.startsWith('#') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('<!--');
}

/** 改动文件里把最后一段扩展名去掉，作为「模块名」。 */
function moduleStem(p: string): string {
  const base = p.split('/').pop() ?? '';
  return base.replace(/[.](?:test|spec)\.[a-z]+$/i, '').replace(/\.[a-z]+$/i, '');
}

/**
 * 测试文件判定。要覆盖仓库里真实存在的几种命名：
 *   - `a.test.ts` / `a.spec.ts`（最常见）
 *   - `tests/a.int.test.ts`、`__tests__/a.ts`（目录）
 *   - Python 风格 `a_test.py`
 *
 * 用 endsWith 收尾而不是 `$`：`a.int.test.ts` 有多个点，正则要允许中间的 `.int`。
 */
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?)\/|(?:^|\/)[^/]+\.[a-z0-9.]*(?:test|spec)\.[a-z]+$|(?:^|\/)[^/]+_(?:test|spec)\.[a-z]+$/i;
/** 源码目录前缀（用于「改了源码没改测试」）。 */
const SRC_PATH_RE = /(?:^|\/)(?:src|worker\/src|api\/src|web\/src)\//;
/** 配置 / 文档类路径：改它们不需要配测试。 */
const NOT_SOURCE_RE = /(?:^|\/)(?:docs?|k8s|nginx|scripts|db\/migrations|\.github)\/|\.(?:md|json|yml|yaml|sql|css|html|svg|png|jpg|lock)$/i;

/**
 * 依赖变更文件（issue #32 第 5 条）：package.json / lock 变动要单独提醒。
 *
 * `package.json` 只在**依赖段**变动时才有意义，但 diff 里看不出上下文，
 * 所以这条按文件级报 —— 一条「提醒审查依赖」，不做「有没有真的加依赖」的猜测。
 */
const DEPENDENCY_FILES = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);

function isDependencyFile(p: string): boolean {
  const base = p.split('/').pop() ?? '';
  return DEPENDENCY_FILES.has(base);
}

/** `.env` / `.gitignore` 类敏感配置（与 FC 一致）。 */
export function isSensitiveConfigPath(p: string): boolean {
  const base = String(p ?? '').split(/[\\/]/).pop() ?? '';
  return /^\.env(?:\.|$)/.test(base) || base === '.gitignore';
}

const SQL_START_RE = /(?:^|[^A-Za-z])(?:select\s+.*\bfrom\b|insert\s+into\b|update\s+\S+\s+set\b|delete\s+from\b|where\b|values\s*\()/i;
/** 新增行是否像 SQL 拼接（疑似注入面）。 */
function isSqlConcat(s: string): boolean {
  if (!SQL_START_RE.test(s)) return false;
  return /\+\s*(?:[A-Za-z_$]|["'`])/.test(s) || /\$\{/.test(s) || /\.\s*\$[A-Za-z_]/.test(s);
}

/** 命令执行调用（新增即提示，不含「调用子进程」以外的推断）。 */
const COMMAND_EXEC_RE = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|popen|system|eval)\s*\(|\bchild_process\b|\bRuntime\.getRuntime\(\)\.exec\b|\bsubprocess\./i;

/** 删除行里出现鉴权中间件 / 守卫 → 可能是把鉴权拆掉了。 */
const AUTH_DELETED_RE = /(?:\.use\s*\(\s*(?:auth|authenticate|jwt|passport|requireAuth|requireLogin|isAuthenticated)|\brequireAuth\b|\brequireLogin\b|\bisAuthenticated\b|\bensureLoggedIn\b|\bensureAuthenticated\b|\bpassport\.authenticate\b|@PreAuthorize|\bUseGuards\s*\(|\blogin_required\b|\bauth_required\b|\bauthMiddleware\b|\bverifyToken\b|\bcheckAuth\b)/i;

/**
 * 纯函数：从统一 diff 文本 + name-status 输出算出 files / risks。
 *
 * 传参都是文本，所以「干净仓库返回空」这类断言可以直接构造输入来测，不需要真仓库。
 */
export function analyzeUnifiedDiff(diffText: string, nameStatusText = ''): DiffAnalysis {
  const filesFromStatus = parseNameStatus(nameStatusText);
  const counts = new Map<string, { added: number; removed: number }>();
  const risks: DiffRisk[] = [];
  const lines = String(diffText ?? '').split(/\r?\n/);
  let file: string | null = null;
  let oldLine = 0;
  let newLine = 0;
  /** 本 diff 里出现过的新增行文本（按文件），给「测试缺失」判定用。 */
  const touched = filesFromStatus.map((f) => f.path);

  const ensureCount = (f: string): { added: number; removed: number } => {
    if (!counts.has(f)) counts.set(f, { added: 0, removed: 0 });
    return counts.get(f)!;
  };
  const pushRisk = (rule: string, message: string, snippet: string, line: number): void => {
    if (file === null) return;
    risks.push({ rule, file, line, message, snippet: snippetOf(snippet) });
  };

  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      file = headerPath(raw);
      oldLine = 0;
      newLine = 0;
      if (file !== null) ensureCount(file);
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const p = prefixedPath(raw, 'b/');
      if (p !== null) file = p;
      if (file !== null) ensureCount(file);
      continue;
    }
    if (raw.startsWith('--- ')) {
      const p = prefixedPath(raw, 'a/');
      if (p !== null && file === null) file = p;
      if (file !== null) ensureCount(file);
      continue;
    }
    if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      continue;
    }
    if (file === null || raw === '') continue;

    const ch = raw[0];
    if (ch === '+') {
      const c = ensureCount(file);
      c.added += 1;
      const body = raw.slice(1);
      const inComment = isCommentLine(body);

      if (isSqlConcat(body)) pushRisk('sql-concat', '新增了 SQL 字符串拼接（疑似注入面）', body, newLine);
      if (COMMAND_EXEC_RE.test(body)) pushRisk('command-exec', '新增了命令执行调用', body, newLine);
      if (looksLikeSecret(body)) pushRisk('secret-literal', '新增了疑似密钥 / 口令字面量', body, newLine);

      // 危险命令：注释里也可能写（比如文档示例），但那是给人看的，不执行，不报。
      if (!inComment) {
        for (const r of DANGEROUS_CMD_RES) {
          if (r.re.test(body)) pushRisk(r.rule, r.message, body, newLine);
        }
      }
      // 调试残留：注释里提到 console.log 不算残留（那是说明，不是残留）；
      // 但 TODO-remove 例外 —— 它的目标就是让你看见「注释里写着待删除」。
      for (const r of DEBUG_RES) {
        if (inComment && r.rule !== 'debug-todo-remove') continue;
        if (r.re.test(body)) pushRisk(r.rule, r.message, body, newLine);
      }
      newLine += 1;
    } else if (ch === '-') {
      const c = ensureCount(file);
      c.removed += 1;
      const body = raw.slice(1);
      if (AUTH_DELETED_RE.test(body)) pushRisk('auth-removed', '删除了鉴权中间件 / 守卫', body, oldLine);
      oldLine += 1;
    } else if (ch === ' ') {
      oldLine += 1;
      newLine += 1;
    }
  }

  // 文件级规则（不看行）
  for (const f of filesFromStatus) {
    if (isSensitiveConfigPath(f.path)) {
      risks.push({
        rule: 'sensitive-config-changed',
        file: f.path,
        line: 0,
        message: '敏感配置文件被修改（.env / .gitignore）',
        snippet: f.path.slice(0, SNIPPET_MAX),
      });
    }
    if (isDependencyFile(f.path)) {
      risks.push({
        rule: 'dependency-changed',
        file: f.path,
        line: 0,
        message: '依赖清单 / lock 文件被修改，请确认依赖变更是有意的',
        snippet: f.path.slice(0, SNIPPET_MAX),
      });
    }
  }

  // 测试缺失（issue #32 第 6 条）：改了源码，但同一次改动里没有任何测试文件。
  // 只提醒一次（挂在第一个改动过的源文件上），不逐文件刷屏。
  const changedSource = touched.filter((p) => SRC_PATH_RE.test(p) && !NOT_SOURCE_RE.test(p) && !TEST_FILE_RE.test(p));
  const changedTests = touched.filter((p) => TEST_FILE_RE.test(p));
  if (changedSource.length > 0 && changedTests.length === 0) {
    const first = changedSource[0]!;
    risks.push({
      rule: 'missing-tests',
      file: first,
      line: 0,
      message: `改了 ${changedSource.length} 个源文件但没有对应的测试改动，请确认是否需要补测试`,
      snippet: first.slice(0, SNIPPET_MAX),
    });
  }

  const truncated = risks.length > MAX_RISKS;
  const files: DiffFile[] = filesFromStatus.map((f) => {
    const c = counts.get(f.path) ?? { added: 0, removed: 0 };
    return { status: f.status, path: f.path, ...(f.from ? { from: f.from } : {}), added: c.added, removed: c.removed };
  });

  return { files, risks: risks.slice(0, MAX_RISKS), truncated };
}

/**
 * 只保留指定模块的测试（给单测用的小工具，也是「测试缺失」判定的可读化）。
 *
 * 不做复杂匹配：只要求「有测试文件被改动」，模块是否对得上由人看。
 * 这里保留 moduleStem 是因为最初想按模块对账，实测会把 `worker/src/a/b.ts` 与
 * `worker/src/a/b.test.ts` 之外的结构（比如 `tests/b.int.test.ts`）误判为缺失，
 * 所以**不用它做判定**，只导出给测试断言用。
 */
export function stemsOf(paths: string[]): string[] {
  return paths.map(moduleStem);
}
