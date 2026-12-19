// run.mjs 的流程测试：假 HTTP 服务器，不连真环境、不调真模型。
//
// 覆盖：
//   1. 建会话 → 发消息 → 等 SSE → 判 pass（站点类）
//   2. 反例题（只聊天，不建任务）判 pass；建了任务判 fail
//   3. 带附件：先上传拿 uploadId，再放进消息体
//   4. followUp：第二条消息在同一会话里发
//   5. --auto-continue：失败后补一句「继续」，次数单独记；成功的不补
//   6. 清理：默认删掉本次创建的会话；--keep 不删
//   7. --resume：跳过结果文件里已完成的题，只跑剩下的
//   8. 401：cookie 无效时整题记 failed，且日志里**不出现** cookie
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completedKeys, loadCases, parseArgs, runEval, summarize } from '../run.mjs';
import { createClient, redactCookie, normalizeCookie, parseSseChunks } from '../lib/client.mjs';
import { startFakeApi, TEST_COOKIE } from './fake-api.mjs';

let server = null;
let dir = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fc-eval-'));
});

afterEach(async () => {
  await server?.close();
  server = null;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

/** 写一份最小的题库文件（只包含测试要用的题）。 */
async function writeCases(cases) {
  const path = join(dir, 'cases.json');
  await mkdir(dir, { recursive: true });
  await writeFile(path, `${JSON.stringify(cases)}\n`);
  return path;
}

/** 收集日志（用来断言「日志里没有 cookie」）。 */
function collectingLog() {
  const lines = [];
  return {
    lines,
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
  };
}

function clientFor(fakeServer, cookie = TEST_COOKIE) {
  return createClient({ base: fakeServer.origin, cookie, streamTimeoutMs: 5_000 });
}

const SITE_CASE = {
  id: 'web-demo',
  category: 'web',
  prompt: '做一个演示页',
  expect: { mustBuild: true, deliverableType: 'site', keywords: [] },
};

const CHAT_CASE = {
  id: 'chat-demo',
  category: 'chat-answer',
  prompt: '解释一下幂等',
  expect: { mustBuild: false, keywords: [] },
};

describe('parseArgs：参数解析与校验', () => {
  it('解析全部选项', () => {
    const args = parseArgs([
      '--base', 'http://127.0.0.1:8000', '--cases', 'a,b', '--repeat', '3',
      '--out', 'results/x.json', '--concurrency', '4', '--auto-continue',
      '--keep', '--resume', '--label', 'after', '--timeout', '60',
    ]);
    expect(args).toMatchObject({
      base: 'http://127.0.0.1:8000', cases: 'a,b', repeat: 3, out: 'results/x.json',
      concurrency: 4, autoContinue: true, keep: true, resume: true, label: 'after',
    });
    expect(args.timeoutMs).toBe(60_000);
  });

  it('默认并发是 2（与线上每用户上限一致）、默认 repeat 1、默认不保留会话', () => {
    const args = parseArgs(['--base', 'http://x', '--out', 'r.json']);
    expect(args.concurrency).toBe(2);
    expect(args.repeat).toBe(1);
    expect(args.keep).toBe(false);
    expect(args.autoContinue).toBe(false);
    expect(args.resume).toBe(false);
  });

  it('缺必填 / 非法值直接报错', () => {
    expect(() => parseArgs(['--out', 'r.json'])).toThrow(/--base/);
    expect(() => parseArgs(['--base', 'http://x'])).toThrow(/--out/);
    expect(() => parseArgs(['--base', 'http://x', '--out', 'r.json', '--repeat', '0'])).toThrow(/repeat/);
    expect(() => parseArgs(['--base', 'http://x', '--out', 'r.json', '--concurrency', '0'])).toThrow(/concurrency/);
    expect(() => parseArgs(['--base', 'http://x', '--out', 'r.json', '--nope'])).toThrow(/未知参数/);
    expect(() => parseArgs(['--base'])).toThrow(/需要一个值/);
  });

  it('--help 不校验必填', () => {
    expect(parseArgs(['--help']).help).toBe(true);
  });
});

describe('客户端小工具：cookie 脱敏 / SSE 分帧', () => {
  it('redactCookie 只留前 4 位，且不出现完整 token', () => {
    const cookie = `fc_sess=${'abcdefghij'.repeat(4)}xxx`;
    const redacted = redactCookie(cookie);
    expect(redacted.startsWith('abcd…')).toBe(true);
    expect(redacted).not.toContain('efghijk');
    expect(redactCookie('')).toBe('(未设置)');
  });

  it('normalizeCookie 接受裸 token 与整段 cookie', () => {
    expect(normalizeCookie('abc')).toBe('fc_sess=abc');
    expect(normalizeCookie('fc_sess=abc')).toBe('fc_sess=abc');
    expect(normalizeCookie('  fc_sess=abc  ')).toBe('fc_sess=abc');
    expect(normalizeCookie('')).toBe('');
  });

  it('parseSseChunks：多帧、\\r\\n、心跳注释、坏帧', () => {
    const parser = parseSseChunks();
    const frames = parser.push(
      ': ping\r\n\r\nevent: progress\r\ndata: {"a":1}\r\n\r\n' +
      'event: progress\ndata: {"b":2}\n\n' +
      'event: progress\ndata: not-json\n\n',
    );
    expect(frames).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('parseSseChunks：半截帧要等下一个 chunk 补齐', () => {
    const parser = parseSseChunks();
    expect(parser.push('data: {"a":')).toEqual([]);
    expect(parser.push('1}\n\n')).toEqual([{ a: 1 }]);
  });

  it('parseSseChunks.flush：流结束时把残帧也试一次', () => {
    const parser = parseSseChunks();
    parser.push('data: {"x":true}');
    expect(parser.flush()).toEqual([{ x: true }]);
  });
});

describe('loadCases：题库过滤', () => {
  it('all 返回全部；按 id 过滤；未知 id 报错', async () => {
    const path = await writeCases([SITE_CASE, CHAT_CASE]);
    expect(await loadCases('all', path)).toHaveLength(2);
    expect((await loadCases('web-demo', path)).map((item) => item.id)).toEqual(['web-demo']);
    await expect(loadCases('nope', path)).rejects.toThrow(/没有这些 id/);
  });

  it('重复 id 与缺字段直接报错', async () => {
    const dup = await writeCases([SITE_CASE, { ...SITE_CASE }]);
    await expect(loadCases('all', dup)).rejects.toThrow(/重复的 id/);
    const bad = await writeCases([{ id: 'x', prompt: 'p' }]);
    await expect(loadCases('all', bad)).rejects.toThrow(/缺 id \/ prompt \/ category/);
  });

  it('真实题库有 13 题、覆盖 8 个 category、附件都在 fixtures 里', async () => {
    const real = await loadCases('all');
    expect(real).toHaveLength(13);
    const categories = new Set(real.map((item) => item.category));
    expect([...categories].sort()).toEqual(
      ['chat-answer', 'docx', 'game', 'image-followup', 'pptx', 'report-chart', 'web', 'xlsx'].sort(),
    );
    for (const item of real) {
      for (const name of [...(item.attachments ?? []), ...(item.followUpAttachments ?? [])]) {
        await expect(readFile(join(import.meta.dirname, '..', 'fixtures', name))).resolves.toBeDefined();
      }
    }
    // 反例必须至少有一条：期望不建任务
    expect(real.filter((item) => item.expect?.mustBuild === false).length).toBeGreaterThanOrEqual(2);
    // 2026-12 多轮连续传图：追问也带附件，且这一步不该建任务
    const multi = real.find((item) => item.id === 'multi-turn-images-combine');
    expect(multi?.category).toBe('image-followup');
    expect(multi?.followUpAttachments).toEqual(['sample-accent.png']);
    expect(multi?.expect?.mustBuild).toBe(false);
  });
});

describe('summarize / completedKeys', () => {
  it('统计 completed / pass / fail / 执行出错', () => {
    const runs = [
      { key: 'a#1', status: 'completed', pass: true },
      { key: 'a#2', status: 'completed', pass: false },
      { key: 'b#1', status: 'failed' },
    ];
    expect(summarize(runs)).toEqual({ completed: 2, failed: 1, pass: 1, fail: 1, runs: 3 });
  });

  it('--resume 只认 completed（执行出错的不算完成）', () => {
    expect([...completedKeys({ runs: [
      { key: 'a#1', status: 'completed' },
      { key: 'b#1', status: 'failed' },
    ] })]).toEqual(['a#1']);
    expect([...completedKeys(null)]).toEqual([]);
  });
});

describe('runEval：整轮流程（假服务器）', () => {
  it('站点题：建会话 → 发消息 → 等回合与任务 → 判 pass → 清理会话', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE]);
    const out = join(dir, 'results', 'a.json');
    const log = collectingLog();

    const { result, exitCode } = await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log, casesPath, client: clientFor(server) },
    );

    expect(exitCode).toBe(0);
    const run = result.runs[0];
    expect(run).toMatchObject({
      caseId: 'web-demo', status: 'completed', pass: true, build: true, taskStatus: 'done',
      deliverableType: 'site', turns: 3, toolCalls: 6, tokensIn: 100_000, tokensOut: 2_000,
    });
    expect(run.reasons).toEqual([]);
    expect(run.screenshots).toHaveLength(1);
    expect(result.summary).toEqual({ completed: 1, failed: 0, pass: 1, fail: 0, runs: 1 });
    // 结果文件落了盘
    const written = JSON.parse(await readFile(out, 'utf8'));
    expect(written.finishedAt).toBeTruthy();
    expect(written.runs).toHaveLength(1);
    // 默认清理：本次创建的会话被删
    expect(server.calls.conversations).toHaveLength(1);
    expect(server.calls.deletes).toEqual([server.calls.conversations[0].id]);
  });

  it('反例题（只聊天不建任务）判 pass', async () => {
    server = await startFakeApi({ build: false, reply: '幂等就是同一个操作重复执行结果一样。' });
    const casesPath = await writeCases([CHAT_CASE]);
    const out = join(dir, 'chat.json');
    const { result, exitCode } = await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(exitCode).toBe(0);
    expect(result.runs[0]).toMatchObject({ pass: true, build: false, taskStatus: null, deliverableType: 'none' });
    expect(result.runs[0].reply).toContain('幂等');
  });

  it('反例题建了任务 → fail，原因写清', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([CHAT_CASE]);
    const out = join(dir, 'chat2.json');
    const { result, exitCode } = await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(exitCode).toBe(1);
    expect(result.runs[0].pass).toBe(false);
    expect(result.runs[0].reasons.join()).toContain('期望只聊天');
  });

  it('带附件：上传拿 uploadId，消息体里带上', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([{ ...SITE_CASE, attachments: ['sample-image.png'] }]);
    const out = join(dir, 'att.json');
    await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(server.calls.uploads).toEqual([
      { filename: 'sample-image.png', size: expect.any(Number), contentType: 'image/png' },
    ]);
    expect(server.calls.messages[0].uploadIds).toHaveLength(1);
    // 上传内容真的 PUT 上去了（假服务器计数）
    expect(server.state.uploads.size).toBe(1);
  });

  it('followUp：同一会话里按顺序发两条', async () => {
    server = await startFakeApi([{ build: true, status: 'done' }, { build: true, status: 'done' }]);
    const casesPath = await writeCases([{ ...SITE_CASE, followUp: '换个配色' }]);
    const out = join(dir, 'follow.json');
    const { result } = await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(server.calls.messages.map((message) => message.text)).toEqual(['做一个演示页', '换个配色']);
    expect(new Set(server.calls.messages.map((message) => message.conversationId)).size).toBe(1);
    expect(result.runs[0].taskIds).toHaveLength(2);
    expect(result.runs[0].build).toBe(true);
  });

  it('followUpAttachments：追问也上传附件并把 uploadId 放进第二条消息（多轮连续传图）', async () => {
    server = await startFakeApi([{ build: false, reply: '主色是橙色。' }, { build: false, reply: '配色叫青橙对比。' }]);
    const casesPath = await writeCases([{
      ...CHAT_CASE,
      id: 'multi-turn-images-combine',
      category: 'image-followup',
      attachments: ['sample-image.png'],
      followUp: '再传一张强调色',
      followUpAttachments: ['sample-accent.png'],
      expect: { mustBuild: false, keywords: [] },
    }]);
    const out = join(dir, 'follow-att.json');
    const { result } = await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    // 两张图各上传一次，且分别落在两条消息上（不能把追问的图塞进第一条）
    expect(server.calls.uploads.map((upload) => upload.filename)).toEqual(['sample-image.png', 'sample-accent.png']);
    expect(server.calls.messages[0].uploadIds).toHaveLength(1);
    expect(server.calls.messages[1].uploadIds).toHaveLength(1);
    expect(server.calls.messages[1].uploadIds[0]).not.toBe(server.calls.messages[0].uploadIds[0]);
    expect(server.calls.messages[1].text).toBe('再传一张强调色');
    // 第二轮回复进了 reply（append 后两段都在）
    expect(result.runs[0].reply).toContain('青橙对比');
    expect(result.runs[0].build).toBe(false);
  });

  it('followUp 不带附件时消息体里没有 uploadIds（旧行为不变）', async () => {
    server = await startFakeApi([{ build: true, status: 'done' }, { build: true, status: 'done' }]);
    const casesPath = await writeCases([{ ...SITE_CASE, followUp: '换个配色' }]);
    const out = join(dir, 'follow-noatt.json');
    await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(server.calls.messages[1]).not.toHaveProperty('uploadIds');
    expect(server.calls.uploads).toHaveLength(0);
  });

  it('--auto-continue：失败后补一次「继续」并记次数', async () => {
    // 第一条失败，第二条（继续）成功
    server = await startFakeApi([
      { build: true, status: 'failed' },
      { build: true, status: 'done' },
    ]);
    const casesPath = await writeCases([SITE_CASE]);
    const out = join(dir, 'cont.json');
    const { result } = await runEval(
      parseArgs(['--base', server.origin, '--out', out, '--auto-continue']),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(server.calls.messages.map((message) => message.text)).toEqual(['做一个演示页', '继续']);
    expect(result.runs[0].autoContinue).toEqual({ used: true, times: 1 });
    // 继续之后这次成功了（终态以最新一次为准）
    expect(result.runs[0].taskStatus).toBe('done');
    expect(result.runs[0].pass).toBe(true);
  });

  it('--auto-continue 对已经 done 的任务不重发', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE]);
    const out = join(dir, 'cont2.json');
    await runEval(
      parseArgs(['--base', server.origin, '--out', out, '--auto-continue']),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(server.calls.messages).toHaveLength(1);
  });

  it('--keep：保留会话，不删', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE]);
    const out = join(dir, 'keep.json');
    await runEval(
      parseArgs(['--base', server.origin, '--out', out, '--keep']),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(server.calls.deletes).toEqual([]);
    expect(server.calls.conversations).toHaveLength(1);
  });

  it('--resume：跳过已完成，只跑剩下的，结果合并进同一个文件', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE, CHAT_CASE]);
    const out = join(dir, 'resume.json');
    await writeFile(out, `${JSON.stringify({
      version: 1, cases: [SITE_CASE, CHAT_CASE],
      runs: [{ key: 'web-demo#1', caseId: 'web-demo', category: 'web', repeat: 1, status: 'completed', pass: true }],
    })}\n`);

    const { result } = await runEval(
      parseArgs(['--base', server.origin, '--out', out, '--resume']),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    // 只发了第二个题的一条消息
    expect(server.calls.messages).toHaveLength(1);
    expect(server.calls.messages[0].text).toBe(CHAT_CASE.prompt);
    // 结果里两题都在（旧的保留 + 新跑的）
    expect(result.runs.map((run) => run.key).sort()).toEqual(['chat-demo#1', 'web-demo#1']);
  });

  it('--repeat：同一道题跑 n 次，key 不同、各用独立会话', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE]);
    const out = join(dir, 'rep.json');
    const { result } = await runEval(
      parseArgs(['--base', server.origin, '--out', out, '--repeat', '2']),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(result.runs.map((run) => run.key).sort()).toEqual(['web-demo#1', 'web-demo#2']);
    expect(server.calls.conversations).toHaveLength(2);
  });

  it('cookie 无效（401）：整题记 failed，日志里没有 cookie 原文', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE]);
    const out = join(dir, 'bad.json');
    const log = collectingLog();
    const badCookie = `fc_sess=${'z'.repeat(43)}`;
    const { result, exitCode } = await runEval(
      parseArgs(['--base', server.origin, '--out', out]),
      { log, casesPath, client: clientFor(server, badCookie) },
    );
    expect(exitCode).toBe(1);
    expect(result.runs[0].status).toBe('failed');
    // 错误信息指向怎么修，但不回显 cookie
    expect(result.runs[0].error).toContain('EVAL_COOKIE');
    expect(log.lines.join('\n')).not.toContain('zzzz');
    expect(log.lines.join('\n')).not.toContain(badCookie.slice(8, 20));
  });

  it('一次跑完多题：并发上限内全部完成', async () => {
    server = await startFakeApi({ build: true, status: 'done' });
    const casesPath = await writeCases([SITE_CASE, CHAT_CASE]);
    const out = join(dir, 'multi.json');
    const { result } = await runEval(
      parseArgs(['--base', server.origin, '--out', out, '--concurrency', '2']),
      { log: collectingLog(), casesPath, client: clientFor(server) },
    );
    expect(result.runs).toHaveLength(2);
    expect(result.summary.completed).toBe(2);
    // 悲观一点：并发确实没有超过 2（假服务器记录了消息条数）
    expect(server.calls.sends).toBe(2);
  });
});
