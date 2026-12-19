// issue #79：模板库的「视频」标签与视频模板（2026-12 扩到 8 个）。
//
// 这组测试盯的是用户能看到、能点到的东西：
//   1. 选择器里有「视频」标签，切过去正好 8 个模板；
//   2. 每个视频模板的「看演示」就地播 <video controls>（不新窗口、不 iframe），
//      并且 src 指向仓库里真实存在的 mp4；
//   3. 点模板卡片仍然是把提示词填进输入框（和网页 / PPT 一致的行为）。
// 素材是否真实存在用 import.meta.glob 查，避免测试和 public/ 里的文件脱节。
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TemplatePicker } from './panels.js';
import { KIND_META, TEMPLATES, fullPrompt, templatesOf, type TemplateKind } from './templates.js';
import { TEMPLATE_VIDEO_DEMOS, videoDemoSrc } from './template-demos.js';

/** public/templates 下真实存在的文件（webp 封面 + mp4 演示片）——用构建期 glob 查，避免和 public/ 脱节。 */
const PUBLIC_FILES = Object.keys(import.meta.glob('../../public/templates/*.{webp,mp4}')).map((path) =>
  path.replace(/^.*\/public/, ''),
);

// vitest 配了 globals:false，testing-library 不会自动 cleanup；同一个文件里多次 render 会叠在一起。
afterEach(cleanup);

const VIDEO_IDS = [
  'video-promo-vertical', 'video-intro-title', 'video-data-story', 'video-explainer',
  'video-feature-tour', 'video-testimonial', 'video-map-route', 'video-countdown-launch',
];

describe('模板库的视频标签（#79）', () => {
  it('KIND_META 里有「视频」，且已就绪', () => {
    expect(KIND_META.video).toEqual({
      label: '视频', action: '做视频', hint: '可播放的 .mp4', ready: true,
      labelEn: 'Video', actionEn: 'Make a video', hintEn: 'Playable .mp4',
    });
    // 标签顺序里「视频」排在 PPT 后面、文档前面，用户扫一眼就能看到
    // 3.24.2：小游戏从「网页」里拆出来，紧跟 site 后面。
    expect(Object.keys(KIND_META)).toEqual(['site', 'game', 'slides', 'video', 'docx', 'xlsx']);
  });

  it('视频标签下正好 8 个模板，id 与预期一致', () => {
    expect(templatesOf('video').map((template) => template.id)).toEqual(VIDEO_IDS);
    // 每个模板都声明了属于自己的 kind，而不是复制了一份网页模板
    for (const template of TEMPLATES) {
      if (VIDEO_IDS.includes(template.id)) expect(template.kind).toBe('video');
    }
  });

  it('每个视频模板都有封面和演示片两件真实素材', () => {
    for (const id of VIDEO_IDS) {
      expect(TEMPLATE_VIDEO_DEMOS.has(id)).toBe(true);
      expect(PUBLIC_FILES).toContain(`/templates/${id}.webp`);
      expect(PUBLIC_FILES).toContain(`/templates/${id}.mp4`);
    }
  });

  it('提示词写清了分镜：画幅、时长、逐幕描述，并带上通用视频要求', () => {
    const requirements: Array<[string, RegExp[]]> = [
      ['video-promo-vertical', [/720×1280/, /15 秒/, /0–3s/, /12–15s/]],
      ['video-intro-title', [/1280×720/, /6 秒/, /0–2s/]],
      ['video-data-story', [/1280×720/, /12 秒/, /柱/]],
      ['video-explainer', [/1280×720/, /18 秒/, /4 幕/]],
    ];
    for (const [id, patterns] of requirements) {
      const template = TEMPLATES.find((item) => item.id === id)!;
      for (const pattern of patterns) expect(template.prompt).toMatch(pattern);
      // 通用要求：720p、30fps、dist/video.mp4、中文字体、不联网取素材（与 worker 的 VIDEO_SYSTEM_PROMPT 一致）
      expect(template.prompt).toContain('dist/video.mp4');
      expect(template.prompt).toContain('30fps');
      expect(template.prompt).toContain('Noto Sans CJK SC');
      expect(template.prompt).toContain('竖屏 720×1280 或横屏 1280×720');
    }
  });

  it('模板提示词里的每个 [变量] 都成对出现（用户要能替换）', () => {
    for (const template of TEMPLATES) {
      const opens = (template.prompt.match(/\[/g) ?? []).length;
      const closes = (template.prompt.match(/\]/g) ?? []).length;
      expect(opens, `${template.id} 的 [ 与 ] 数量不一致`).toBe(closes);
      expect(opens, `${template.id} 应该带可替换变量`).toBeGreaterThan(0);
    }
  });
});

describe('视频模板在选择器里的行为', () => {
  it('切到「视频」标签能看到 8 个模板卡片', () => {
    const onKind = vi.fn();
    const { rerender } = render(<TemplatePicker kind="site" onKind={onKind} onChoose={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('tab', { name: '视频' }));
    expect(onKind).toHaveBeenCalledWith('video');

    rerender(<TemplatePicker kind={'video' as TemplateKind} onKind={onKind} onChoose={vi.fn()} onClose={vi.fn()} />);
    const cards = screen.getAllByRole('button', { name: /^使用模板：/ });
    expect(cards).toHaveLength(VIDEO_IDS.length);
    expect(screen.getByRole('tab', { name: '视频' }).getAttribute('aria-selected')).toBe('true');
    // 未就绪的提示不该出现（视频已经能真跑）
    expect(screen.queryByText(/还在接入中/)).toBeNull();
  });

  it('「看演示」打开 <video controls>，src 指向真实 mp4，且不是 iframe / 新窗口', () => {
    render(<TemplatePicker kind="video" onKind={vi.fn()} onChoose={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '看演示：竖屏产品宣传' }));

    const video = screen.getByLabelText('演示：竖屏产品宣传');
    expect(video.tagName).toBe('VIDEO');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('src')).toBe('/templates/video-promo-vertical.mp4');
    expect(video.getAttribute('poster')).toBe('/templates/video-promo-vertical.webp');
    // 关键约束：不是 iframe，也不是新窗口链接
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.queryByRole('link', { name: /看演示：竖屏产品宣传/ })).toBeNull();
    // 播完能回到模板列表
    fireEvent.click(screen.getByRole('button', { name: '返回模板' }));
    expect(screen.queryByLabelText('演示：竖屏产品宣传')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^使用模板：/ })).toHaveLength(VIDEO_IDS.length);
  });

  it('每个视频模板的演示地址都不同，且都落在仓库里', () => {
    const sources = VIDEO_IDS.map(videoDemoSrc);
    expect(new Set(sources).size).toBe(VIDEO_IDS.length);
    for (const src of sources) expect(PUBLIC_FILES).toContain(src);
  });

  it('点视频模板卡片把提示词填进输入框（不会顺手开始播放）', () => {
    const onChoose = vi.fn();
    render(<TemplatePicker kind="video" onKind={vi.fn()} onChoose={onChoose} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '使用模板：竖屏产品宣传' }));
    expect(onChoose).toHaveBeenCalledTimes(1);
    const chosen = onChoose.mock.calls[0]?.[0] as { id: string };
    expect(chosen.id).toBe('video-promo-vertical');
    expect(document.querySelector('video')).toBeNull();
  });

  it('网页模板的「看演示」仍是新窗口链接（视频改动没有波及它们）', () => {
    render(<TemplatePicker kind="site" onKind={vi.fn()} onChoose={vi.fn()} onClose={vi.fn()} />);
    const link = screen.getByRole('link', { name: '看演示：街角咖啡馆（新窗口）' });
    expect(link.getAttribute('href')).toBe('/templates/cafe-warm/');
    expect(link.getAttribute('target')).toBe('_blank');
    const tile = link.closest('.wb-tile') as HTMLElement;
    // 这个模板的卡片本身还在，并且点它选的是模板
    expect(within(tile).getByRole('button', { name: '使用模板：街角咖啡馆' })).toBeTruthy();
  });
});

describe('视频模板的完整提示词', () => {
  it('fullPrompt 不追加网页设计规范（video 模板没有 style）', () => {
    for (const template of templatesOf('video')) {
      expect(template.style).toBeUndefined();
      expect(fullPrompt(template)).toBe(template.prompt.trim());
    }
  });
});
