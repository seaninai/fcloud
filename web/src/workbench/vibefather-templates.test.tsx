// 置顶的 8 个 VibeFather 免费模板：用户要能在模板库第一屏看到它们。
//
// 盯的是可点、可见的东西：
//   1. 网页标签下前 8 个就是这 8 个模板，顺序固定；
//   2. 每张卡都有仓库里真实存在的预览图（不靠外链）；
//   3. 「看演示」指向我们自己放到 S3 的演示站，点它不会误选模板；
//   4. 提示词带可替换变量、通用网页要求和 CC BY-NC 署名。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TemplatePicker } from './panels.js';
import { TEMPLATE_DEMOS } from './template-demos.js';
import { TEMPLATES, fullPrompt, templatesOf, type Template } from './templates.js';

const PUBLIC_FILES = Object.keys(import.meta.glob(['../../public/templates/*.webp', '../../public/templates/game-*/index.html'])).map((path) =>
  path.replace(/^.*\/public/, ''),
);

const IDS = [
  'perfume-product-page',
  'sushi-omakase-restaurant-website',
  '3d-photo-gallery',
  'techno-club-night-event-page',
  '3d-cathedral-light-tour',
  'snow-globe-toy',
  'hot-air-balloon-rides-website',
  'y2k-chrome-fashion-drop-page',
];

afterEach(cleanup);

const byId = (id: string): Template => TEMPLATES.find((template) => template.id === id)!;

describe('置顶的 VibeFather 免费模板', () => {
  it('网页分类：先是这 8 个 VibeFather 模板，顺序固定（3.24.2 起游戏已拆到独立分类）', () => {
    const ids = templatesOf('site').map((template) => template.id);
    // 3.21 时 4 个网页游戏排在网页分类最前面；3.24.2 把它们拆到「小游戏」分类，
    // 所以网页分类现在直接从这 8 个 VibeFather 模板开始。
    expect(ids.slice(0, IDS.length)).toEqual(IDS);
    for (const id of IDS) expect(byId(id).kind).toBe('site');
    // 游戏不再混在网页分类里
    for (const id of ['game-sky-courier', 'game-neon-survivor', 'game-star-defense', 'game-mushroom-td']) {
      expect(ids).not.toContain(id);
      expect(byId(id).kind).toBe('game');
    }
  });

  it('每个模板都有仓库里真实存在的预览图，且不是外链', () => {
    for (const id of IDS) {
      const template = byId(id);
      expect(template.image).toBe(`/templates/${id}.webp`);
      expect(PUBLIC_FILES).toContain(template.image);
    }
  });

  it('「看演示」打开我们自建并随 web 发布的演示页，不会误选模板', () => {
    const onChoose = vi.fn();
    render(<TemplatePicker kind="site" onKind={vi.fn()} onChoose={onChoose} onClose={vi.fn()} />);
    for (const id of IDS) {
      const template = byId(id);
      const link = screen.getByRole('link', { name: `看演示：${template.name}（新窗口）` });
      expect(template.demoUrl).toBe(`/templates/${id}/`);
      expect(link.getAttribute('href')).toBe(template.demoUrl);
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
      expect(link.textContent).toContain('看演示');
      expect(link.closest('button')).toBeNull();
      link.addEventListener('click', (event) => event.preventDefault());
      fireEvent.click(link);
    }
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '使用模板：香水单品页' }));
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ id: 'perfume-product-page' }));
  });

  it('预览图直接显示，不依赖本地演示目录', () => {
    const { container } = render(<TemplatePicker kind="site" onKind={vi.fn()} onChoose={vi.fn()} onClose={vi.fn()} />);
    for (const id of IDS) {
      // 这 8 个模板的演示站在 S3，不在 web 的 /templates/<id>/ 目录，缩略图仍必须显示
      expect(TEMPLATE_DEMOS.has(id)).toBe(false);
      expect(container.querySelector(`img[src="/templates/${id}.webp"]`)).not.toBeNull();
    }
  });

  it('没有 style 的模板，fullPrompt 不追加任何风格规范', () => {
    for (const id of IDS) {
      const template = byId(id);
      expect(template.style).toBeUndefined();
      expect(fullPrompt(template)).toBe(template.prompt.trim());
    }
  });

  it('提示词是中文、带变量、带通用要求和 CC BY-NC 署名', () => {
    for (const id of IDS) {
      const prompt = byId(id).prompt;
      expect(prompt).toContain('通用要求：');
      expect(prompt).toContain('CC BY-NC 4.0');
      expect(prompt).toContain('VibeFather');
      expect(prompt).toMatch(/\[[^\]]+\]/);
      expect(prompt).toContain('dist/index.html');
      // 素材必须代码绘制：不能要求模型下载图片或装 npm 包
      expect(prompt).toContain('CSS');
      expect(prompt).not.toContain('npm install');
      expect(prompt).not.toContain('https://media.vibefather.ai');
    }
  });
});

describe('3.21 网页游戏模板', () => {
  const games = ['game-sky-courier', 'game-neon-survivor', 'game-star-defense', 'game-mushroom-td'];
  it('每个游戏都有真实存在的预览图和演示页（fcloud 自己做的成品，随 web 发布）', () => {
    for (const id of games) {
      const template = byId(id);
      expect(template.image).toBe(`/templates/${id}.webp`);
      expect(PUBLIC_FILES).toContain(template.image);
      expect(template.demoUrl).toBe(`/templates/${id}/`);
      expect(PUBLIC_FILES).toContain(`/templates/${id}/index.html`);
    }
  });
  it('中英文提示词都带上游戏通用要求，变量一一对应', async () => {
    const { PROMPTS_EN } = await import('./templates-en.js');
    for (const id of games) {
      const zh = byId(id).prompt;
      const en = PROMPTS_EN[id] ?? '';
      expect(zh).toContain('通用要求（网页游戏）');
      expect(zh).toContain('分步做');
      expect(en).toContain('Common requirements (web game)');
      expect(en).toContain('Build in steps');
      expect((zh.match(/\[[^\]]+\]/g) ?? []).length).toBe((en.match(/\[[^\]]+\]/g) ?? []).length);
    }
  });
});

describe('模板搜索', () => {
  it('按空白切词（以前的正则是 /s+/，会把「saas」切成「aa」）', async () => {
    const { searchTemplates } = await import('./templates.js');
    expect(searchTemplates('saas').map((t) => t.id)).toContain('saas-swiss');
    expect(searchTemplates('塔防 蘑菇').map((t) => t.id)).toEqual(['game-mushroom-td']);
  });
});
