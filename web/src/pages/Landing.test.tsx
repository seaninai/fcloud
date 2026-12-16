import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LandingPage } from './Landing.js';

// 首页渲染测试（issue #25 要求）。
// jsdom 里没有 WebGL：three 的 WebGLRenderer 拿不到 context，首页必须走 no-webgl 兜底
// 而不能崩。粒子模块是动态 import 的，所以这里同时验证「懒加载路径不影响首屏渲染」。

function renderLanding(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <LandingPage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('首页渲染', () => {
  it('渲染核心文案与分节，不抛错', () => {
    renderLanding();
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent).toContain('说一句话');
    expect(h1.textContent).toContain('就上线了');
    expect(screen.getByText('最拿手的，是做网页。')).toBeTruthy();
    expect(document.getElementById('gallery-h')?.textContent).toContain('都是一句话做出来的');
    expect(screen.getByText('能直接分享的网址')).toBeTruthy();
    expect(screen.getByText('一个任务是怎么跑完的')).toBeTruthy();
  });

  it('WebGL 不可用时加 no-webgl 兜底 class（jsdom 环境走这条分支）', async () => {
    const { container } = renderLanding();
    const root = container.querySelector('.landing');
    expect(root).toBeTruthy();
    // 粒子模块动态 import + mountParticleSky 失败后才会挂这个 class。
    // 超时给足：测试环境里要先把 three 那个 chunk 编译进来。
    await waitFor(
      () => {
        expect(root?.classList.contains('no-webgl')).toBe(true);
      },
      { timeout: 20000 },
    );
  }, 30000);

  it('注册 / 登录链接指向站内路由（不是外链）', () => {
    renderLanding();
    const links = Array.from(document.querySelectorAll('a')) as HTMLAnchorElement[];
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/register');
    expect(hrefs).toContain('/login');
    // 原型里的绝对地址必须全部换掉
    expect(hrefs.some((h) => /^https:\/\/fcloud\.(cncloud\.uk|finalcheck\.app)/.test(h ?? ''))).toBe(false);
  });

  it('删掉了「设计原型」字样（issue #25 第 8 条）', () => {
    renderLanding();
    expect(document.body.textContent).not.toContain('设计原型');
  });

  it('生成按钮与状态条存在，初始结果卡片是隐藏的', () => {
    renderLanding();
    expect(screen.getByRole('button', { name: /生成/ })).toBeTruthy();
    for (const label of ['排队中', '运行中', 'FinalCheck 验收中', '已完成']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    // 结果卡片在 DOM 里（原型用 hidden 属性），但不是可见状态
    const pass = document.querySelector('.result');
    expect(pass?.hasAttribute('hidden')).toBe(true);
  });

  it('作品墙链接到同域真网页，复制的那一份不进 Tab 顺序', () => {
    renderLanding();
    const tiles = Array.from(document.querySelectorAll<HTMLAnchorElement>('.marquee a'));
    expect(tiles.length).toBe(36);
    expect(tiles.every((a) => /^\/templates\/[\w-]+\/$/.test(a.getAttribute('href') ?? ''))).toBe(true);
    expect(tiles.filter((a) => a.tabIndex === -1).length).toBe(18);
  });

  it('卸载后不残留监听（来回切页面不泄漏）', () => {
    const { unmount } = renderLanding();
    const removed = vi.spyOn(window, 'removeEventListener');
    unmount();
    // 首页自己加的 scroll / keydown / pointermove 等要在卸载时移除
    expect(removed).toHaveBeenCalled();
    removed.mockRestore();
  });
});
