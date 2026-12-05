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
