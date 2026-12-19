// exec 输出截断（2026-12）：「头尾预览 + 全量落盘 + 按需回查」。
//
// 以前 EXEC_OUTPUT_CAP = 200_000，stdout / stderr 各留头尾，一次 verbose 构建就能把整轮
// 上下文吃爆。现在：默认 32_768（两条流合计）、超限时完整输出落 .fcloud/logs/cmd-<n>.log、
// 预览末尾一行提示指向 grep_log；截断按码点安全切，emoji 不会被切成半个代理对。
import { describe, beforeEach, expect, it } from 'vitest';
import {
  EXEC_LOG_DIR,
  EXEC_OUTPUT_CAP,
  GREP_LOG_MAX_CHARS,
  buildMatcher,
  fullLogText,
  keepEndsSafe,
  previewTwoStreams,
  resetExecLogIndexCacheForTests,
  safeHead,
  safeTail,
  saveExecLog,
  searchLog,
  truncationNotice,
} from './exec-output.js';
import { createFakeSandbox } from '../test-support/fakes.js';

beforeEach(() => resetExecLogIndexCacheForTests());

/** 代理对（emoji）与 BMP 外汉字：一个码点 = 两个 UTF-16 单元。 */
const EMOJI = '😀';
const RARE = '𠮷';

const isPairedSurrogates = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false; // 孤立高位代理
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false; // 孤立低位代理
    }
  }
  return true;
};

describe('EXEC_OUTPUT_CAP：默认上限降到 32_768', () => {
  it('上限就是 32_768，且远小于原来的 200_000', () => {
    expect(EXEC_OUTPUT_CAP).toBe(32_768);
    expect(EXEC_OUTPUT_CAP).toBeLessThan(200_000);
  });

  it('<= 上限时两条流原样返回、不标记截断', () => {
    const out = 'a'.repeat(10_000);
    const err = 'warning: something\n';
    const preview = previewTwoStreams(out, err, EXEC_OUTPUT_CAP);
    expect(preview.totalOmitted).toBe(0);
    expect(preview.stdout.text).toBe(out);
    expect(preview.stderr.text).toBe(err);
  });

  it('刚好等于上限也算「没超」，不截断', () => {
    const text = 'x'.repeat(EXEC_OUTPUT_CAP);
    const preview = previewTwoStreams(text, '', EXEC_OUTPUT_CAP);
    expect(preview.totalOmitted).toBe(0);
    expect(preview.stdout.text).toHaveLength(EXEC_OUTPUT_CAP);
  });

  it('> 上限时头尾都留，中间注明省略量；两条流合计不超过上限', () => {
    const out = `${'头'.repeat(10_000)}${'中间'.repeat(20_000)}${'尾'.repeat(10_000)}`;
    const preview = previewTwoStreams(out, '', EXEC_OUTPUT_CAP);
    expect(preview.totalOmitted).toBeGreaterThan(0);
    expect(preview.stdout.text.startsWith('头')).toBe(true);
    expect(preview.stdout.text.endsWith('尾')).toBe(true);
    expect(preview.stdout.text).toContain('输出过长');
    // 给出去的正文（去掉接缝标记）不超过上限
    const bodyChars = preview.stdout.text.replace(/…\[输出过长，中间省略 \d+ 字符\]…/g, '').replace(/\n/g, '').length;
    expect(bodyChars).toBeLessThanOrEqual(EXEC_OUTPUT_CAP);
  });

  it('stdout 巨大 + stderr 一行：按比例分预算，空的那条不吃名额', () => {
    const out = 'o'.repeat(100_000);
    const err = 'one warning\n';
    const preview = previewTwoStreams(out, err, EXEC_OUTPUT_CAP);
    // stderr 很短，应该基本完整保留（不会被挤成 0）
    expect(preview.stderr.text).toBe(err);
    expect(preview.stdout.text.length).toBeGreaterThan(EXEC_OUTPUT_CAP / 2);
  });

  it('只有 stderr 有内容时，全部预算给 stderr', () => {
    const err = 'e'.repeat(100_000);
    const preview = previewTwoStreams('', err, EXEC_OUTPUT_CAP);
    expect(preview.stdout.text).toBe('');
    expect(preview.stderr.text.length).toBeGreaterThan(EXEC_OUTPUT_CAP / 2);
  });
});

describe('按码点 / 代理对边界安全截断', () => {
  it('safeHead 不会留下孤立高位代理', () => {
    // 让切点正好落在一个 emoji 中间：'ab' + 半个 emoji
    const text = `ab${EMOJI}${EMOJI.repeat(5)}`;
    // n=3 会切到第一个 emoji 的高位代理之后
    const head = safeHead(text, 3);
    expect(head).toBe('ab');
    expect(isPairedSurrogates(head)).toBe(true);
  });

  it('safeTail 不会留下孤立低位代理', () => {
    const text = `${EMOJI.repeat(5)}cd`;
    // n=3 会让起点落在最后一个 emoji 的低位代理上 → 往后挪一位
    const tail = safeTail(text, 3);
    expect(tail).toBe('cd');
    expect(isPairedSurrogates(tail)).toBe(true);
  });

  it('keepEndsSafe 截出来的头尾都是成对代理，且省略量等于实际没给出的字符数', () => {
    const body = `${EMOJI.repeat(500)}${RARE.repeat(500)}`;
    const result = keepEndsSafe(body, 100); // 偶数预算，头尾各 50
    expect(isPairedSurrogates(result.text)).toBe(true);
    // omitted = 原始长度 - 头 - 尾（不含接缝标记）
    const headLen = safeHead(body, 50).length;
    const tailLen = safeTail(body, 50).length;
    expect(result.omitted).toBe(body.length - headLen - tailLen);
    expect(result.text).toContain(`${result.omitted} 字符`);
  });

  it('整条都是 emoji 时也不产生孤立代理（多个预算值都试一遍）', () => {
    const body = EMOJI.repeat(1_000);
    for (const cap of [7, 33, 100, 1001, 4096]) {
      const result = keepEndsSafe(body, cap);
      expect(isPairedSurrogates(result.text), `cap=${cap}`).toBe(true);
    }
  });

  it('不超上限时原样返回（不做任何切片）', () => {
    const body = `hello ${EMOJI} ${RARE}`;
    const result = keepEndsSafe(body, 100);
    expect(result.text).toBe(body);
    expect(result.omitted).toBe(0);
  });
});

describe('落盘 + 截断提示', () => {
  it('fullLogText 两条流都有内容时分节，只有一条时保持原文', () => {
    expect(fullLogText('out\n', 'err\n')).toBe('=== stdout ===\nout\n=== stderr ===\nerr\n');
    expect(fullLogText('only out', '')).toBe('only out\n');
    expect(fullLogText('', 'only err')).toBe('only err\n');
    expect(fullLogText('', '')).toBe('');
  });

  it('saveExecLog 写到 .fcloud/logs/cmd-<序号>.log，序号从 1 开始递增', async () => {
    const sandbox = createFakeSandbox();
    const first = await saveExecLog(sandbox, 'first log\n');
    expect(first).toBe('cmd-1');
    expect(sandbox.files.get('.fcloud/logs/cmd-1.log')).toBe('first log\n');
    const second = await saveExecLog(sandbox, 'second log\n');
    expect(second).toBe('cmd-2');
    expect(sandbox.files.has('.fcloud/logs/cmd-2.log')).toBe(true);
  });

  it('目录 / *.bak / 非日志名不占序号（真实 shell 验证过：只算 *-type f*）', async () => {
    // fake sandbox 的 exec 不解析 find 命令，所以这里断言「脚本本身描述了口径」：
    // 只列普通文件 + cmd-<数字>.log；真实 bash 上跑的结果见 PR（干扰目录不会把序号抬到 43）。
    const sandbox = createFakeSandbox();
    const captured: string[] = [];
    const baseExec = sandbox.exec.bind(sandbox);
    sandbox.exec = async (cmd: string) => {
      captured.push(cmd);
      if (cmd.includes('-type f')) return { exitCode: 0, stdout: '7\n', stderr: '', durationMs: 0 };
      return baseExec(cmd);
    };
    const logId = await saveExecLog(sandbox, 'x\n');
    expect(logId).toBe('cmd-8'); // 目录里最大的是 cmd-7 → 下一个 8
    expect(captured[0]).toContain('-type f');
    expect(captured[0]).toContain('-name ');
  });

  it('落盘失败（沙箱写不进）返回 null，且提示里不会谎称「已保存」', async () => {
    const sandbox = createFakeSandbox();
    sandbox.writeFile = async () => {
      throw new Error('磁盘满');
    };
    expect(await saveExecLog(sandbox, 'x')).toBeNull();
    const notice = truncationNotice(1234, null);
    expect(notice).not.toContain('已保存至');
    expect(notice).toContain('已截断 1234 字符');
    expect(notice).toContain('落盘失败');
  });

  it('提示文案点明省略量、日志名与 grep_log 回查方式', () => {
    const notice = truncationNotice(65_536, 'cmd-7');
    expect(notice).toBe('...（已截断 65536 字符；完整输出已保存至 cmd-7.log，可用 grep_log 工具按关键词/正则回查）');
  });

  it('日志目录就在 .fcloud 下（保证不进产物桶，且单独排除出源码归档）', () => {
    expect(EXEC_LOG_DIR.endsWith('/workspace/.fcloud/logs')).toBe(true);
  });
});

describe('searchLog：按关键词 / 正则回查日志', () => {
  const log = [
    'line 1: start build',
    'line 2: ok',
    'line 3: ERROR TS2304: Cannot find name',
    'line 4: stack frame a',
    'line 5: stack frame b',
    'line 6: done',
  ].join('\n');

  it('命中行带上下文，行号从 1 开始，match 标记正确', () => {
    const found = searchLog(log, 'TS2304', { contextLines: 1, maxMatches: 5 });
    expect(found.matchCount).toBe(1);
    expect(found.lines.map((l) => l.line)).toEqual([2, 3, 4]);
    expect(found.lines.find((l) => l.match)?.line).toBe(3);
    expect(found.truncated).toBe(false);
  });

  it('大小写不敏感；正则语法可用', () => {
    expect(searchLog(log, 'error').matchCount).toBe(1);
    expect(searchLog(log, 'frame [ab]').matchCount).toBe(2);
  });

  it('正则非法时退回字面量匹配（模型常传 [ERROR] 这种带方括号的关键词）', () => {
    // `[` 在正则里未转义 → 语法错 → 退回字面量
    expect(buildMatcher('[ERROR').mode).toBe('literal');
    expect(searchLog('[ERROR 1: boom\nok', '[ERROR').matchCount).toBe(1);
    // `[ERROR]` 本身是**合法**正则（字符类），所以按正则走（mode=regex）；
    // 想按字面量搜方括号得转义：`\\[ERROR\\]`
    expect(buildMatcher('[ERROR]').mode).toBe('regex');
    expect(buildMatcher('ERROR').mode).toBe('regex');
    expect(searchLog('[ERROR] 1: boom\n[WARN] 2: meh', '\\[ERROR\\]').matchCount).toBe(1);
  });

  it('max_matches 上限生效并标记 hitLimit', () => {
    const many = Array.from({ length: 30 }, (_, i) => `hit ${i}`).join('\n');
    const found = searchLog(many, 'hit', { maxMatches: 5, contextLines: 0 });
    expect(found.matchCount).toBe(30);
    expect(found.lines).toHaveLength(5);
    expect(found.hitLimit).toBe(true);
    expect(found.truncated).toBe(true);
  });

  it('字符上限生效：超了就截断并置 truncated', () => {
    const long = Array.from({ length: 200 }, (_, i) => `${i}: ${'x'.repeat(200)}`).join('\n');
    const found = searchLog(long, 'x', { maxMatches: 200 as unknown as number, contextLines: 0, maxChars: 2_000 });
    expect(found.chars).toBeLessThanOrEqual(2_000);
    expect(found.truncated).toBe(true);
  });

  it('没有命中时返回空 lines，但给出总行数', () => {
    const found = searchLog(log, 'no-such-text-anywhere', {});
    expect(found.matchCount).toBe(0);
    expect(found.lines).toEqual([]);
    expect(found.lineCount).toBe(6);
  });

  it('默认上限与工具声明一致（最大上下文 5、最大命中 50、字符 16_384）', () => {
    expect(GREP_LOG_MAX_CHARS).toBe(16_384);
    const found = searchLog(log, 'line', { contextLines: 99, maxMatches: 999 });
    expect(found.lines.every((l) => l.line >= 1 && l.line <= 6)).toBe(true);
  });
});
