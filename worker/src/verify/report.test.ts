// 验收报告与人话错误映射的单测（issue #40）。
// 纯逻辑，不碰浏览器和网络，CI 里跑。
import { describe, expect, it } from 'vitest';
import {
  buildFixPrompt,
  checkPriority,
  checksForLinks,
  checksForMedia,
  checksForViewport,
  dedupeEvidence,
  describeFailedRequest,
  humanizeError,
  infraFailureReport,
  shortPath,
  sortChecksByPriority,
  summarize,
  truncate,
  verifyFailureDetail,
  FIX_PROMPT_BUDGET,
  MAX_EVIDENCE_LINES,
  READY_TIMEOUT_TEXT,
  VERIFY_CHECK_PRIORITY,
  type BrowserVerifyReport,
  type ViewportReport,
} from './report.js';
import { SandboxReadyTimeoutError } from '../sandbox/errors.js';

const viewport = (over: Partial<ViewportReport> = {}): ViewportReport => ({
  name: 'desktop',
  width: 1440,
  height: 900,
  consoleErrors: [],
  failedRequests: [],
  overflowPx: 0,
  ...over,
});

describe('checksForViewport：把人话写进 detail', () => {
  it('干净页面：四项全 ok', () => {
    const checks = checksForViewport(viewport());
    expect(checks.map((c) => c.name)).toEqual([
      'verify.desktop.open',
      'verify.desktop.console',
      'verify.desktop.network',
      'verify.desktop.overflow',
    ]);
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(checks.find((c) => c.name.endsWith('.overflow'))?.detail).toBe('没有横向溢出');
  });

  it('手机横向溢出：detail 写清像素数和「手机宽度」（issue 要求的原话）', () => {
    const checks = checksForViewport(viewport({ name: 'mobile', width: 390, height: 844, overflowPx: 120 }));
    const overflow = checks.find((c) => c.name === 'verify.mobile.overflow')!;
    expect(overflow.ok).toBe(false);
    expect(overflow.detail).toContain('手机宽度（390px）');
    expect(overflow.detail).toContain('横向溢出 120px');
    expect(overflow.detail).not.toContain('scrollWidth'); // 不能是原始字段名
  });

  it('console 报错：detail 带第一条内容（压成一行并截断）', () => {
    const checks = checksForViewport(
      viewport({ consoleErrors: [{ text: 'Uncaught TypeError: cannot read\n  property of undefined' }] }),
    );
    const c = checks.find((x) => x.name === 'verify.desktop.console')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('1 条报错');
    expect(c.detail).toContain('Uncaught TypeError');
    expect(c.detail).not.toContain('\n'); // 折行已压平
  });

  it('资源 404：detail 说「不存在（404）」而不是英文原文', () => {
    const checks = checksForViewport(viewport({ failedRequests: [{ url: 'http://x/assets/logo.png', status: 404 }] }));
    const c = checks.find((x) => x.name === 'verify.desktop.network')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('/assets/logo.png');
    expect(c.detail).toContain('不存在（404）');
  });
});

describe('verifyFailureDetail：把「为什么失败」压进 task_ops.detail', () => {
  const report = (over: Partial<BrowserVerifyReport> = {}): BrowserVerifyReport => ({
    ok: true,
    checks: [],
    viewports: [],
    summary: '通过',
    ...over,
  });

  it('通过 → null（不往库里塞无用信息）', () => {
    expect(verifyFailureDetail(report(), null)).toBeNull();
  });

  it('工具抛错优先：返回异常文本（含 exit 码），不是报告的 summary', () => {
    expect(verifyFailureDetail(report(), new Error('验收脚本执行失败（exit 1）：VERIFY_ERROR: boom')))
      .toBe('验收脚本执行失败（exit 1）：VERIFY_ERROR: boom');
    // 非 Error 也压成字符串
    expect(verifyFailureDetail(undefined, 'chromium 没能启动')).toBe('chromium 没能启动');
  });

  it('页面不合格 → 第一条 failed check 的 name（checks 顺序即优先级）', () => {
    const out = verifyFailureDetail(
      report({
        ok: false,
        checks: [
          { name: 'verify.desktop.open', ok: true },
          { name: 'verify.mobile.overflow', ok: false },
          { name: 'verify.links', ok: false },
        ],
        summary: '验收没通过：手机宽度下页面横向溢出 120px（还有 1 项问题）',
      }),
      null,
    );
    expect(out).toBe('verify.mobile.overflow');
  });

  it('没有 checks 但不 ok → 退化成 summary（不能返回空）', () => {
    const out = verifyFailureDetail(report({ ok: false, checks: [], summary: '没有可验收的视频文件' }), null);
    expect(out).toBe('没有可验收的视频文件');
  });

  it('返回值形状不认识（null / 字符串）→ null，不抛', () => {
    expect(verifyFailureDetail(null, null)).toBeNull();
    expect(verifyFailureDetail('报告', null)).toBeNull();
  });
});

describe('describeFailedRequest / shortPath', () => {
  it('按状态码给人话', () => {
    expect(describeFailedRequest({ url: 'http://a/b', status: 404 })).toContain('不存在（404）');
    expect(describeFailedRequest({ url: 'http://a/b', status: 403 })).toContain('没有访问权限（403）');
    expect(describeFailedRequest({ url: 'http://a/b', status: 500 })).toContain('服务端出错（500）');
    expect(describeFailedRequest({ url: 'http://a/b', reason: 'net::ERR_ABORTED' })).toContain('net::ERR_ABORTED');
  });

  it('只留路径，去掉域名和超长部分', () => {
    expect(shortPath('http://127.0.0.1:9000/p/abc/index.html?x=1')).toBe('/p/abc/index.html?x=1');
    expect(shortPath(`http://a/${'x'.repeat(200)}`).length).toBeLessThanOrEqual(60);
  });
});

describe('checksForLinks / checksForMedia', () => {
  it('没有断链：报检查数量', () => {
    const [c] = checksForLinks({ checked: 7, broken: [] });
    expect(c!.ok).toBe(true);
    expect(c!.detail).toContain('7 个站内链接');
  });

  it('有断链：报个数 + 第一例', () => {
    const [c] = checksForLinks({ checked: 7, broken: [{ url: 'http://a/missing', status: 404 }] });
    expect(c!.ok).toBe(false);
    expect(c!.detail).toContain('1 个站内链接打不开');
    expect(c!.detail).toContain('/missing');
  });

  it('links 为 undefined 时不产出这一项（视频任务没有链接检查）', () => {
    expect(checksForLinks(undefined)).toEqual([]);
  });

  it('视频可解码：detail 写时长', () => {
    const [c] = checksForMedia({ ok: true, durationSeconds: 1.2 });
    expect(c!.ok).toBe(true);
    expect(c!.detail).toContain('1.2 秒');
  });

  it('视频不可解码：用人话', () => {
    const [c] = checksForMedia({ ok: false, detail: '视频文件无法解码（可能没有 moov atom）' });
    expect(c!.ok).toBe(false);
    expect(c!.detail).toContain('无法解码');
  });
});

describe('summarize：一句话结论', () => {
  it('全部通过', () => {
    const r = summarize(checksForViewport(viewport()));
    expect(r.ok).toBe(true);
    expect(r.summary).toContain('FinalCheck 验收通过');
  });

  it('多条失败时挑最严重那条（溢出优先于 console），并说明还有几项', () => {
    const checks = [
      ...checksForViewport(viewport({ consoleErrors: [{ text: 'boom' }], overflowPx: 30, name: 'mobile' })),
    ];
    const r = summarize(checks);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('横向溢出 30px'); // 溢出优先
    expect(r.summary).toContain('还有'); // 说明还有其它问题
  });

  it('只有一条失败时不写「还有 0 项」', () => {
    const r = summarize([{ name: 'verify.desktop.console', ok: false, detail: '控制台有 1 条报错：boom' }]);
    expect(r.summary).not.toContain('还有 0 项');
  });

  it('文档类（docx/xlsx）不套用网页的「桌面和手机都能打开」文案', () => {
    const docx = summarize([{ name: 'verify.docx.parse', ok: true, detail: 'Word 文件可以正常打开（12 个段落）' }]);
    expect(docx.ok).toBe(true);
    expect(docx.summary).toContain('文件能正常打开');
    expect(docx.summary).not.toContain('手机');

    const xlsx = summarize([
      { name: 'verify.xlsx.sheets', ok: true, detail: 'Excel 文件可以正常打开（1 个工作表）' },
      { name: 'verify.xlsx.errors', ok: true, detail: '没有公式错误值' },
    ]);
    expect(xlsx.summary).toContain('文件能正常打开');
  });
});

describe('infraFailureReport：验收工具坏了 ≠ 页面有问题（review 意见）', () => {
  it('ok=true（任务照常 done）、infra=true、checks 里只有一条 verify.infra', () => {
    const r = infraFailureReport('验收用的浏览器没能启动');
    expect(r.ok).toBe(true); // 关键：不要因此判任务失败或触发重试
    expect(r.infra).toBe(true);
    expect(r.checks).toHaveLength(1);
    expect(r.checks[0]!.name).toBe('verify.infra');
    expect(r.checks[0]!.ok).toBe(false);
    expect(r.checks[0]!.detail).toContain('这次没能完成自动验收');
    expect(r.checks[0]!.detail).toContain('浏览器');
    expect(r.summary).toContain('这次没能完成自动验收');
    // 没有截图、也没有别的 checks 混进来
    expect(r.viewports).toEqual([]);
  });

  it('人话原因直接拼进 detail（调用方传 humanizeError 的结果）', () => {
    const r = infraFailureReport('步骤超时，已停止');
    expect(r.checks[0]!.detail).toBe('这次没能完成自动验收（步骤超时，已停止）');
  });
});

describe('buildFixPrompt：喂回 agent 的提示', () => {
  it('只列失败项，并给出明确约束', () => {
    const report: BrowserVerifyReport = {
      ok: false,
      summary: 'x',
      viewports: [],
      checks: [
        { name: 'verify.mobile.overflow', ok: false, detail: '手机宽度（390px）下页面横向溢出 120px' },
        { name: 'verify.desktop.console', ok: true, detail: '控制台没有报错' },
      ],
    };
    const prompt = buildFixPrompt(report);
    expect(prompt).toContain('手机宽度（390px）下页面横向溢出 120px');
    expect(prompt).not.toContain('控制台没有报错'); // 通过的项不往里塞
    expect(prompt).toContain('390');
    expect(prompt).toContain('不要重写整个项目');
  });
});

describe('VERIFY_CHECK_PRIORITY：优先级表', () => {
  it('下标顺序与约定一致（overflow 最严重，visual 最后）', () => {
    expect([...VERIFY_CHECK_PRIORITY]).toEqual([
      'overflow',
      'network',
      'links',
      'video',
      'blank',
      'font',
      'pages',
      'pdf',
      'aspect',
      'preview',
      'console',
      'open',
      'visual',
    ]);
  });

  it('按后缀匹配检查项名；不认识的排最后', () => {
    expect(checkPriority('verify.mobile.overflow')).toBe(0);
    expect(checkPriority('verify.desktop.console')).toBe(10);
    expect(checkPriority('verify.visual')).toBe(VERIFY_CHECK_PRIORITY.length - 1);
    expect(checkPriority('verify.something-unknown')).toBe(VERIFY_CHECK_PRIORITY.length);
  });

  it('排序稳定：同优先级保持输入顺序，未知项排在最后', () => {
    const sorted = sortChecksByPriority([
      { name: 'verify.desktop.console' },
      { name: 'verify.whatever' },
      { name: 'verify.mobile.overflow' },
      { name: 'verify.links' },
      { name: 'verify.desktop.open' },
    ]);
    expect(sorted.map((c) => c.name)).toEqual([
      'verify.mobile.overflow',
      'verify.links',
      'verify.desktop.console',
      'verify.desktop.open',
      'verify.whatever',
    ]);
  });
});

describe('dedupeEvidence：同类报错去重 + 折叠', () => {
  it('保留前 3 条不同的，重复与超出上限的折叠成一个计数', () => {
    const out = dedupeEvidence(['a', 'a', 'b', 'c', 'd', 'b']);
    expect(out.kept).toEqual(['a', 'b', 'c']);
    expect(out.omitted).toBe(3); // a 重复 1 + d 超限 1 + b 重复 1
  });

  it('完全相同但换行 / 多空格算同一条', () => {
    const out = dedupeEvidence(['Uncaught TypeError: x\n  is undefined', 'Uncaught TypeError:  x   is undefined']);
    expect(out.kept).toHaveLength(1);
    expect(out.omitted).toBe(1);
  });

  it('空串条目直接跳过，不算省略', () => {
    const out = dedupeEvidence(['', '   ', 'real']);
    expect(out.kept).toEqual(['real']);
    expect(out.omitted).toBe(0);
  });

  it('limit 可调，且每条都压成一行、截断到 90 字', () => {
    const out = dedupeEvidence(['a', 'b', 'c', 'd'], 1);
    expect(out.kept).toHaveLength(1);
    expect(out.omitted).toBe(3);
    const long = dedupeEvidence([`${'x'.repeat(200)}\n尾巴`]);
    expect(long.kept[0]).not.toContain('\n');
    expect(long.kept[0]!.length).toBeLessThanOrEqual(90);
  });
});

describe('buildFixPrompt：结构化格式', () => {
  const report = (over: Partial<BrowserVerifyReport> = {}): BrowserVerifyReport => ({
    ok: false,
    summary: 'x',
    viewports: [],
    checks: [],
    ...over,
  });

  it('每条失败项输出：检查项名 + FAIL / 现象 / 定位 / 修复', () => {
    const prompt = buildFixPrompt(
      report({
        viewports: [viewport({ name: 'mobile', width: 390, overflowPx: 120 })],
        checks: [
          { name: 'verify.mobile.overflow', ok: false, detail: '手机宽度（390px）下页面横向溢出 120px（用户要左右拖动才能看全）' },
        ],
      }),
    );
    expect(prompt).toContain('[1] verify.mobile.overflow · FAIL');
    expect(prompt).toContain('  现象：手机宽度（390px）下页面横向溢出 120px');
    expect(prompt).toContain('  定位：/workspace/dist/index.html（390px 视口）');
    expect(prompt).toContain('  修复：');
    // 修复动作要指向真正要改的 CSS，而不是泛泛的「修一下」
    expect(prompt).toContain('max-width:100%');
    // 裁剪遮盖是禁止项（不是建议做法）
    expect(prompt).toContain('不要用 overflow-x:hidden');
  });

  it('按优先级排序：overflow 在前，console / visual 在后（即使输入顺序相反）', () => {
    const prompt = buildFixPrompt(
      report({
        checks: [
          { name: 'verify.visual', ok: false, detail: '视觉检查发现：卡片重叠' },
          { name: 'verify.desktop.console', ok: false, detail: '控制台有 1 条报错：boom' },
          { name: 'verify.mobile.overflow', ok: false, detail: '手机宽度（390px）下页面横向溢出 40px' },
        ],
      }),
    );
    const at = (needle: string): number => prompt.indexOf(needle);
    expect(at('verify.mobile.overflow · FAIL')).toBeGreaterThan(-1);
    expect(at('verify.mobile.overflow · FAIL')).toBeLessThan(at('verify.desktop.console · FAIL'));
    expect(at('verify.desktop.console · FAIL')).toBeLessThan(at('verify.visual · FAIL'));
    // 编号按渲染顺序连续
    expect(prompt).toContain('[1] verify.mobile.overflow · FAIL');
    expect(prompt).toContain('[3] verify.visual · FAIL');
  });

  it('console：前 3 条不同错误 + 折叠其余；只带对应视口的报错', () => {
    const prompt = buildFixPrompt(
      report({
        viewports: [
          viewport({
            name: 'desktop',
            consoleErrors: [
              { text: 'Err A' },
              { text: 'Err A' },
              { text: 'Err B' },
              { text: 'Err C' },
              { text: 'Err D' },
            ],
          }),
          viewport({ name: 'mobile', consoleErrors: [{ text: 'MobileOnly' }] }),
        ],
        checks: [{ name: 'verify.desktop.console', ok: false, detail: '控制台有 5 条报错：Err A' }],
      }),
    );
    expect(prompt).toContain('· Err A');
    expect(prompt).toContain('· Err B');
    expect(prompt).toContain('· Err C');
    expect(prompt).not.toContain('· Err D');
    expect(prompt).toContain('...另省略 2 条同类报错'); // Err A 重复 1 + Err D 超限 1
    expect(prompt).not.toContain('MobileOnly'); // 桌面这一项不能串到手机的报错
  });

  it('network / links：按人话列表去重，且带定位', () => {
    const prompt = buildFixPrompt(
      report({
        viewports: [viewport({ failedRequests: [
          { url: 'http://x/assets/a.png', status: 404 },
          { url: 'http://x/assets/a.png', status: 404 },
        ] })],
        links: { checked: 3, broken: [{ url: 'http://x/missing.html', status: 404 }] },
        checks: [
          { name: 'verify.desktop.network', ok: false, detail: '2 个资源加载失败，例如 /assets/a.png 不存在（404）' },
          { name: 'verify.links', ok: false, detail: '1 个站内链接打不开，例如 /missing.html 不存在（404）' },
        ],
      }),
    );
    expect(prompt).toContain('· /assets/a.png 不存在（404）');
    expect(prompt).toContain('...另省略 1 条同类报错');
    expect(prompt).toContain('/missing.html 不存在（404）');
    expect(prompt).toContain('  定位：/workspace/dist 下的页面与链接目标');
    expect(prompt).toMatch(/修复：.*删掉死链/);
  });

  it('slides：每条都引导回 /opt/pptx/build.mjs，且不再提 390px / 浏览器', () => {
    const prompt = buildFixPrompt(
      report({
        checks: [
          { name: 'verify.slides.blank', ok: false, detail: '第 3、5 页是空白页' },
          { name: 'verify.slides.pages', ok: false, detail: '共 9 页（要求约 6 页，允许 ±1）' },
        ],
      }),
    );
    expect(prompt).toContain('[1] verify.slides.blank · FAIL');
    expect(prompt).toContain('第 3、5 页对应的 slide'); // 页码进定位行
    expect(prompt).toContain('[2] verify.slides.pages · FAIL');
    expect(prompt).toContain('node /opt/pptx/build.mjs');
    expect(prompt).toContain('±1');
    expect(prompt).not.toContain('390px');
  });

  it('docx / xlsx：指向沙箱预装生成器，不教手写 XML', () => {
    const prompt = buildFixPrompt(
      report({
        checks: [
          { name: 'verify.docx.parse', ok: false, detail: 'Word 文件打不开：bad zip' },
          { name: 'verify.xlsx.errors', ok: false, detail: '有 2 个公式错误值（#REF!）' },
        ],
      }),
    );
    expect(prompt).toContain('/opt/xlsx/build.mjs');
    expect(prompt).toContain('/opt/office/template.mjs');
    expect(prompt).toMatch(/不要手写 (XML|OOXML)/);
  });

  it('视觉失败项：定位到截图路径并提示先用 view_image', () => {
    const prompt = buildFixPrompt(
      report({ checks: [{ name: 'verify.visual', ok: false, detail: '视觉检查发现：卡片重叠' }] }),
    );
    expect(prompt).toContain('/tmp/.fcloud-shots/desktop.png');
    expect(prompt).toContain('view_image');
    expect(prompt).toContain('只修严重的');
  });

  it('没有失败项时不给「请修好」的空指令', () => {
    const prompt = buildFixPrompt(report({ ok: true, checks: [{ name: 'verify.desktop.open', ok: true }] }));
    expect(prompt).toContain('没有发现必须修的问题');
    expect(prompt).not.toContain('FAIL');
  });
});

describe('buildFixPrompt：字符预算', () => {
  const many = (n: number, detail: string): BrowserVerifyReport => ({
    ok: false,
    summary: 'x',
    viewports: [
      viewport({
        name: 'desktop',
        consoleErrors: Array.from({ length: 40 }, (_, i) => ({ text: `同样的报错 ${i % 2 === 0 ? 'A' : 'B'} ${'x'.repeat(300)}` })),
      }),
    ],
    checks: Array.from({ length: n }, (_, i) => ({ name: `verify.desktop.c${i}`, ok: false, detail })),
  });

  it('十几条失败项 + 几十条重复报错，整体不超过预算', () => {
    const checks = [
      { name: 'verify.mobile.overflow', ok: false, detail: `溢出 ${'a'.repeat(400)}` },
      { name: 'verify.desktop.console', ok: false, detail: `报错 ${'b'.repeat(400)}` },
      { name: 'verify.links', ok: false, detail: `断链 ${'c'.repeat(400)}` },
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ name: `verify.slides.k${i}`, ok: false, detail: `问题 ${'d'.repeat(400)}` })),
    ];
    const prompt = buildFixPrompt({ ...many(0, 'x'), checks });
    expect(prompt.length).toBeLessThanOrEqual(FIX_PROMPT_BUDGET);
    // 最严重的两项一定还在
    expect(prompt).toContain('verify.mobile.overflow · FAIL');
    expect(prompt).toContain('verify.desktop.console · FAIL');
  });

  it('超预算时低优先级项被折叠成一行，并说明省略了几项', () => {
    const checks = Array.from({ length: 30 }, (_, i) => ({ name: `verify.unknown.check-${i}`, ok: false, detail: `问题 ${'z'.repeat(300)}` }));
    const prompt = buildFixPrompt({ ok: false, summary: 'x', viewports: [], checks });
    expect(prompt.length).toBeLessThanOrEqual(FIX_PROMPT_BUDGET);
    expect(prompt).toMatch(/另有 \d+ 项问题因长度限制省略/);
  });

  it('同一视口几十条重复报错：去重后只剩有限的几条，整体仍在预算内', () => {
    // many() 造的是 40 条「A / B 交替」的报错（每条 300 字），再加一条 console 失败项
    const report: BrowserVerifyReport = {
      ...many(0, 'x'),
      checks: [{ name: 'verify.desktop.console', ok: false, detail: '控制台有 40 条报错：同样的报错 A' }],
    };
    expect(MAX_EVIDENCE_LINES).toBe(3);
    const p = buildFixPrompt(report);
    expect(p).toContain('...另省略');
    expect(p.length).toBeLessThanOrEqual(FIX_PROMPT_BUDGET);
    // 长报错被截到 90 字，不会把 300 字原文整段塞进去
    expect(p).not.toContain('x'.repeat(120));
  });
});

describe('humanizeError：原始英文不能直接给用户', () => {
  it('等运行环境超时 → 「运行环境准备超时，请稍后重试」，不暴露 Pod 相位（issue #66）', () => {
    const e = new SandboxReadyTimeoutError(
      '沙箱 120 秒内未就绪（Pending/ContainerCreating，共等待 120s，拉镜像=false）',
    );
    expect(humanizeError(e)).toBe(READY_TIMEOUT_TEXT);
    expect(humanizeError(e)).toBe('运行环境准备超时，请稍后重试');
    // 原始原因里的运维词汇一个字都不能漏出去
    expect(humanizeError(e)).not.toContain('ContainerCreating');
    expect(humanizeError(e)).not.toContain('120');
    // 拉镜像超时同样一句话，不区分两种原因（用户也分不清）
    const pull = new SandboxReadyTimeoutError('沙箱 镜像下载超过 900s 仍未完成（正在拉取镜像（Pulling），拉镜像=true）');
    expect(humanizeError(pull)).toBe(READY_TIMEOUT_TEXT);
  });

  it('普通错误不会被误判成「运行环境准备超时」', () => {
    // 只按错误类型判断，不按文案匹配：普通超时仍然是「步骤超时」
    expect(humanizeError(new Error('request timed out'))).toBe('步骤超时，已停止');
    expect(humanizeError(new Error('沙箱启动失败：ErrImagePull'))).not.toBe(READY_TIMEOUT_TEXT);
  });

  it('常见错误都有中文话术', () => {
    expect(humanizeError(new Error('tar: .: Cannot utime: Operation not permitted'))).not.toMatch(/tar/i);
    expect(humanizeError(new Error('ECONNRESET'))).toBe('网络请求失败');
    expect(humanizeError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe('步骤超时，已停止');
    expect(humanizeError(new Error('chromium exited unexpectedly'))).toContain('浏览器');
    expect(humanizeError(new Error('ffprobe: moov atom not found'))).toContain('视频');
    expect(humanizeError(new Error('EACCES: permission denied'))).toContain('没有权限');
    expect(humanizeError(new Error('ENOENT: no such file or directory'))).toContain('缺少需要的文件');
  });

  it('ECONNRESET 不会被误判成文件缺失（回归：网络类要先判）', () => {
    expect(humanizeError(new Error('read ECONNRESET'))).toBe('网络请求失败');
  });

  it('未知错误压成一行、不超过 80 字，且不带换行', () => {
    const long = 'something\nweird happened '.repeat(20);
    const out = humanizeError(new Error(long));
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out).not.toContain('\n');
  });
});

describe('truncate', () => {
  it('压平换行并截断', () => {
    expect(truncate('a\nb\nc', 10)).toBe('a b c');
    expect(truncate('x'.repeat(50), 10)).toHaveLength(10);
  });
});
