import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EN_DEMOS, localizedCover, localizedDemoUrl } from './template-demos-en.js';

// jsdom 环境下 import.meta.url 不是 file://，按 web 工作区目录定位
const dir = `${resolve(process.cwd(), 'public/templates')}/`;

/** 4 个小游戏（3.24.2 拆成独立 game 分类）也必须有英文版演示页与英文封面。 */
const GAME_IDS = ['game-sky-courier', 'game-neon-survivor', 'game-star-defense', 'game-mushroom-td'] as const;

/** 与 scripts/check-demo-en.mjs 同一套口径：CJK 标点 / 汉字 / 全角符号都算中文残留。 */
const CJK = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;

/** 从 index.en.html 里取它引用的本地 js/css（英文版必须引用 .en.js，不能回落到中文 bundle）。 */
function localRefs(html: string): string[] {
  return [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)]
    .map((match) => match[1]!)
    .filter((ref) => !ref.startsWith('http') && !ref.startsWith('/'));
}

describe('示例站英文版', () => {
  it('EN_DEMOS 与磁盘上的 index.en.html / <id>.en.webp 一一对应', () => {
    const onDisk = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(`${dir}${e.name}/index.en.html`)).map((e) => e.name).sort();
    expect([...EN_DEMOS].sort()).toEqual(onDisk);
    for (const id of EN_DEMOS) expect(existsSync(`${dir}${id}.en.webp`), id).toBe(true);
  });

  it('英文界面换成英文版，中文界面和没有英文版的保持原样', () => {
    expect(localizedDemoUrl('/templates/cafe-warm/', 'en')).toBe('/templates/cafe-warm/index.en.html');
    expect(localizedDemoUrl('/templates/cafe-warm/', 'zh')).toBe('/templates/cafe-warm/');
    expect(localizedDemoUrl('/templates/deck-pitch/', 'en')).toBe('/templates/deck-pitch/');
    expect(localizedCover('/templates/cafe-warm.webp', 'en')).toBe('/templates/cafe-warm.en.webp');
    expect(localizedCover('/templates/cafe-warm.webp', 'zh')).toBe('/templates/cafe-warm.webp');
    expect(localizedCover('/templates/deck-pitch.webp', 'en')).toBe('/templates/deck-pitch.webp');
  });

  it('4 个小游戏都注册在 EN_DEMOS 里，并解析到各自的英文演示页与英文封面', () => {
    for (const id of GAME_IDS) {
      expect(EN_DEMOS.has(id), id).toBe(true);
      expect(localizedDemoUrl(`/templates/${id}/`, 'en')).toBe(`/templates/${id}/index.en.html`);
      expect(localizedDemoUrl(`/templates/${id}/`, 'zh')).toBe(`/templates/${id}/`);
      expect(localizedCover(`/templates/${id}.webp`, 'en')).toBe(`/templates/${id}.en.webp`);
      expect(localizedCover(`/templates/${id}.webp`, 'zh')).toBe(`/templates/${id}.webp`);
    }
  });
});

describe('小游戏英文版的文件内容（2026-12）', () => {
  it('4 个 index.en.html 与 .en.webp 都真实存在', () => {
    for (const id of GAME_IDS) {
      expect(existsSync(`${dir}${id}/index.en.html`), `${id}/index.en.html`).toBe(true);
      expect(existsSync(`${dir}${id}.en.webp`), `${id}.en.webp`).toBe(true);
      // 中文版必须保留，英文只是并列新增
      expect(existsSync(`${dir}${id}/index.html`), `${id}/index.html`).toBe(true);
    }
  });

  it('英文版页面：lang="en"、没有残留中文，引用的本地脚本/样式都存在且是 .en.js', () => {
    for (const id of GAME_IDS) {
      const html = readFileSync(`${dir}${id}/index.en.html`, 'utf8');
      expect(html, id).toMatch(/<html[^>]*lang="en"/);
      expect(CJK.test(html), `${id}/index.en.html 不应有中文字符`).toBe(false);

      for (const ref of localRefs(html)) {
        const path = `${dir}${id}/${ref.replace(/^\.\//, '')}`;
        expect(existsSync(path), `${id} 引用的 ${ref} 必须存在`).toBe(true);
        // 只要中文 bundle 里含中文，英文版就必须引用同名 .en.js（否则英文界面里会露出中文文案）
        if (ref.endsWith('.js')) {
          const zhPath = path.replace(/\.en\.js$/, '.js');
          const zhCode = existsSync(zhPath) ? readFileSync(zhPath, 'utf8') : '';
          if (CJK.test(zhCode)) {
            expect(ref, `${id} 英文版应引用 .en.js 而不是中文 bundle`).toMatch(/\.en\.js$/);
            expect(CJK.test(readFileSync(path, 'utf8')), `${ref} 里不应有中文字符`).toBe(false);
          }
        }
      }
    }
  });

  it('英文封面是 1200×750 的 WebP（规格与中文封面一致）', () => {
    for (const id of GAME_IDS) {
      const bytes = readFileSync(`${dir}${id}.en.webp`);
      expect(bytes.toString('ascii', 0, 4), `${id}.en.webp RIFF 头`).toBe('RIFF');
      expect(bytes.toString('ascii', 8, 12), `${id}.en.webp WEBP 标识`).toBe('WEBP');
      const chunk = bytes.toString('ascii', 12, 16);
      let width: number;
      let height: number;
      if (chunk === 'VP8X') {
        width = bytes.readUIntLE(24, 3) + 1;
        height = bytes.readUIntLE(27, 3) + 1;
      } else if (chunk === 'VP8L') {
        const bits = bytes.readUInt32LE(21);
        width = (bits & 0x3fff) + 1;
        height = ((bits >> 14) & 0x3fff) + 1;
      } else {
        width = bytes.readUInt16LE(26) & 0x3fff;
        height = bytes.readUInt16LE(28) & 0x3fff;
      }
      expect([width, height], `${id}.en.webp 尺寸`).toEqual([1200, 750]);
    }
  });
});
