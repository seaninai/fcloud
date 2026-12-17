// 验收脚本生成的单测（issue #40）。
// 生成的脚本要能直接在沙箱里跑，所以这里做两件事：
//   1) 断言生成的是合法 JS（用 node --check 真跑一次语法检查）
//   2) 断言配置正确注入（子路径挂载、视口、截图目录、结果前缀）
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  VERIFY_PORT,
  VERIFY_RESULT_PREFIX,
  VERIFY_SCRIPT_PATH,
  VERIFY_SHOT_DIR,
  SHOT_MAX_HEIGHT,
  SHOT_SCALE,
  buildVerifyScript,
} from './script.js';

const run = promisify(execFile);
const T = 60_000;

const opts = {
  port: VERIFY_PORT,
  basePath: '/p/abc123',
  page: '/index.html',
  viewports: [
    { name: 'desktop' as const, width: 1440, height: 900 },
    { name: 'mobile' as const, width: 390, height: 844 },
  ],
  checkLinks: true,
};

describe('buildVerifyScript', () => {
  it('生成的是合法 JS（node --check 通过）', { timeout: T }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fcloud-script-'));
    const file = join(dir, 'verify.mjs');
    await writeFile(file, buildVerifyScript(opts));
    // node --check 只做语法检查，不执行
    await run('node', ['--check', file]);
    await rm(dir, { recursive: true, force: true });
  });

  it('配置正确注入：子路径、两个视口、截图目录、结果前缀', () => {
    const src = buildVerifyScript(opts);
    expect(src).toContain('/p/abc123');
    expect(src).toContain('1440');
    expect(src).toContain('390');
    expect(src).toContain(VERIFY_SHOT_DIR);
    expect(src).toContain(VERIFY_RESULT_PREFIX);
  });

  it('不含 TypeScript 语法（script 是纯 JS 模板）', () => {
    const src = buildVerifyScript(opts);
    // 去掉注释后不该有类型注解痕迹
    expect(src).not.toMatch(/^import type /m);
    expect(src).not.toMatch(/:\s*Array<[^>]+>\s*=/);
    expect(src).not.toMatch(/\bas unknown\b/);
  });

  it('用 CDP 驱动 chromium，且不依赖 playwright / puppeteer（沙箱里没装）', () => {
    const src = buildVerifyScript(opts);
    expect(src).toContain('remote-debugging-port');
    expect(src).toContain('CHROME_PATH');
    expect(src).not.toContain('playwright');
    expect(src).not.toContain('puppeteer');
  });

  it('用固定路径常量，worker 与脚本对得上', () => {
    expect(VERIFY_SCRIPT_PATH).toBe('/tmp/.fcloud-verify.mjs');
    expect(VERIFY_SHOT_DIR).toBe('/tmp/.fcloud-shots');
    expect(VERIFY_RESULT_PREFIX).toBe('VERIFY_RESULT:');
  });

  it('静态服务只认子路径前缀（绝对路径的 /assets 会 404，才能抓出根路径问题）', () => {
    const src = buildVerifyScript(opts);
    expect(src).toContain('not under base path');
    // 前缀判断用的是 BASE，而不是原始 '/'
    expect(src).toMatch(/pathname !== BASE/);
  });

  it('设备指标里 mobile 必须是 false（mobile:true 会让横向溢出恒为 0，验收形同虚设）', () => {
    const src = buildVerifyScript(opts);
    // 实测：mobile:true 时 Chromium 走 980px 虚拟宽度，clientWidth=980，overflowPx 永远 0
    expect(src).toContain('mobile: false');
    expect(src).not.toContain('mobile: vp.name === \'mobile\'');
  });
});

// 2026-12-06 内存调查：截图是浏览器验收里最大的单块内存（整页位图），
// 而验收判定完全不看图，所以要封顶；同时给渲染进程的 JS 堆加上限。
describe('截图降峰（内存顶格调查）', () => {
  it('高度封顶与缩放经 CONFIG 注进脚本（不是写死 8000 / scale 1）', () => {
    const src = buildVerifyScript(opts);
    // 参数从 CONFIG 读：脚本里不能引用 TS 常量
    expect(src).toContain('CONFIG.shotMaxHeight');
    expect(src).toContain('CONFIG.shotScale');
    // 写死的 8000 与 scale: 1 都要消失
    expect(src).not.toContain('Math.min(size.height, 8000)');
    expect(src).not.toMatch(/scale:\s*1\s*[,}]/);
  });

  it('CONFIG 里带上实际值（3000 / 0.5）', () => {
    const src = buildVerifyScript(opts);
    expect(src).toContain(`"shotMaxHeight":${SHOT_MAX_HEIGHT}`);
    expect(src).toContain(`"shotScale":${SHOT_SCALE}`);
    expect(SHOT_MAX_HEIGHT).toBe(3000);
    expect(SHOT_SCALE).toBe(0.5);
  });

  it('横向溢出判定仍只看 scrollWidth - clientWidth（与截图尺寸无关）', () => {
    const src = buildVerifyScript(opts);
    expect(src).toContain('document.documentElement.scrollWidth');
    expect(src).toContain('document.documentElement.clientWidth');
    // 溢出计算不能依赖截图参数
    const overflowLine = src.split('\n').find((l) => l.includes('overflowPx = Math.max')) ?? '';
    expect(overflowLine).not.toContain('shotScale');
    expect(overflowLine).not.toContain('shotMaxHeight');
  });

  it('chromium 带 --js-flags=--max-old-space-size=192（渲染进程 JS 堆封顶）', () => {
    const src = buildVerifyScript(opts);
    expect(src).toContain('--js-flags=--max-old-space-size=192');
  });
});

describe('截图前滚动（3.10.3）', () => {
  it('先关掉平滑滚动、用 instant 跳转，并等回到顶部再截图', () => {
    const src = buildVerifyScript({ basePath: '/x', page: 'index.html', viewports: [{ name: 'd', width: 1440, height: 900 }], checkLinks: false } as never);
    expect(src).toContain('"scroll-behavior", "auto", "important"');
    expect(src).toContain('behavior: "instant"');
    expect(src).toContain('scrollY !== 0');
    const line = src.split('\n').find((l) => l.includes("expression: '(async () => { const sleep"))!;
    const CONFIG = { shotMaxHeight: 3000 };
    // eslint-disable-next-line no-new-func
    expect(() => new Function('CONFIG', 'return ' + line.trim().replace(/^expression: /, '').replace(/,$/, ''))(CONFIG)).not.toThrow();
  });
});

describe('3.21 试玩（网页游戏点开始后才崩的情况）', () => {
  const src = buildVerifyScript({ port: 8123, basePath: '/p/t', page: '/index.html', viewports: [{ name: 'desktop', width: 1440, height: 900 }], checkLinks: false });
  it('只对「有大画布 + 开始按钮」的页面试玩：找开始 / Start / Play，再按方向键、WASD、空格', () => {
    expect(src).toContain('async function smokePlay(cdp, sid, consoleErrors)');
    expect(src).toContain("r.width >= 300 && r.height >= 200");
    expect(src).toContain("const sel = big ? 'button, [role=button], a, .btn' : 'button';");
    expect(src).toContain('/^(开始|開始|start|play)/i');
    for (const code of ['ArrowUp', 'KeyW', 'Space']) expect(src).toContain(`'${code}'`);
    expect(src).toContain("Input.dispatchKeyEvent");
  });
  it('试玩期间的报错并进 consoleErrors，并标明是点了哪个按钮之后', () => {
    expect(src).toContain("'（点「' + target.text + '」试玩后）' + consoleErrors[i].text");
    expect(src).toContain('const smoke = await smokePlay(cdp, page.sid, consoleErrors);');
    expect(src).toContain('screenshotPath, smoke,');
  });
  it('生成的脚本语法正确', () => {
    expect(() => new Function(src.replace(/^import .*$/gm, ''))).not.toThrow();
  });
});
