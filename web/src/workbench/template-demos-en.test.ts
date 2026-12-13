import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EN_DEMOS, localizedCover, localizedDemoUrl } from './template-demos-en.js';

// jsdom 环境下 import.meta.url 不是 file://，按 web 工作区目录定位
const dir = `${resolve(process.cwd(), 'public/templates')}/`;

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
});
