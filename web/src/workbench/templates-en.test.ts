import { describe, expect, it } from 'vitest';
import { STYLES, type StyleId } from './styles.js';
import { STYLE_SPECS_EN } from './styles-en.js';
import { TEMPLATES } from './templates.js';
import { COMMON_SITE_EN, COMMON_SLIDES_EN, COMMON_VIDEO_EN, PROMPTS_EN } from './templates-en.js';

/** 中文字符与中文标点（全角 ASCII 也一起挡掉）。 */
const CJK = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;
/** 和前台抽变量的正则保持一致。 */
const VAR = /\[([^\]\n]{1,60})\]/g;

const vars = (text: string): string[] => {
  const found = new Set<string>();
  for (const match of text.matchAll(VAR)) found.add(match[1] as string);
  return [...found];
};

describe('模板英文提示词', () => {
  it('每个模板都有英文提示词，且没有多余的 key', () => {
    const ids = TEMPLATES.map((template) => template.id);
    expect(Object.keys(PROMPTS_EN).sort()).toEqual([...ids].sort());
    for (const id of ids) expect(PROMPTS_EN[id]?.trim()).toBeTruthy();
  });

  it('key 的顺序和 TEMPLATES 一致（对照原文便于维护）', () => {
    expect(Object.keys(PROMPTS_EN)).toEqual(TEMPLATES.map((template) => template.id));
  });

  it('英文里没有任何中文字符或中文标点', () => {
    const offenders = Object.entries({ ...PROMPTS_EN, COMMON_SITE_EN, COMMON_SLIDES_EN, COMMON_VIDEO_EN })
      .filter(([, text]) => CJK.test(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  it('变量个数（去重后）和中文原文一致', () => {
    for (const template of TEMPLATES) {
      const zh = vars(template.prompt);
      const en = vars(PROMPTS_EN[template.id] as string);
      expect(en.length, `${template.id }: zh ${zh.join('/')} vs en ${en.join('/')}`).toBe(zh.length);
    }
  });

  it('变量出现次数也一致（同一变量每处都写了，不会漏掉某个引用）', () => {
    for (const template of TEMPLATES) {
      const count = (text: string) => [...text.matchAll(VAR)].length;
      expect(count(PROMPTS_EN[template.id] as string), template.id).toBe(count(template.prompt));
    }
  });

  it('变量文本不超过 60 字符，不含换行', () => {
    for (const template of TEMPLATES) {
      for (const name of vars(PROMPTS_EN[template.id] as string)) {
        expect(name.length, `${template.id }: ${name}`).toBeLessThanOrEqual(60);
      }
    }
  });

  it('COMMON 段的接法和中文原文一致（原文接了才接）', () => {
    // 中文模板本身就把 COMMON 拼进了 prompt，所以用「通用要求」这个段首标记判断它接没接。
    const ZH_COMMON = '\n通用要求：';
    for (const template of TEMPLATES) {
      const en = PROMPTS_EN[template.id] as string;
      const zh = template.prompt;
      expect(en.endsWith(COMMON_SITE_EN), `${template.id} site`).toBe(zh.endsWith(COMMON_SITE_ZH));
      expect(en.endsWith(COMMON_SLIDES_EN), `${template.id} slides`).toBe(zh.endsWith(COMMON_SLIDES_ZH));
      expect(en.endsWith(COMMON_VIDEO_EN), `${template.id} video`).toBe(zh.endsWith(COMMON_VIDEO_ZH));
      expect(zh.includes(ZH_COMMON), `${template.id} 中文原文里应该有 COMMON 段`).toBe(
        en.endsWith(COMMON_SITE_EN) || en.endsWith(COMMON_SLIDES_EN) || en.endsWith(COMMON_VIDEO_EN),
      );
    }
  });
});

/** 中文原文里 COMMON 段的尾部特征（中文模板本身就把 COMMON 拼在自己的 prompt 里）。 */
const COMMON_SITE_ZH = '不要留英文占位或 Lorem ipsum。';
const COMMON_SLIDES_ZH = '总页数包含封面与结束页。';
const COMMON_VIDEO_ZH = '别让最后一幕被切断。';

describe('设计规范英文版', () => {
  it('每个风格都有英文规范，没有多余的 key', () => {
    const ids = Object.keys(STYLES) as StyleId[];
    expect(Object.keys(STYLE_SPECS_EN).sort()).toEqual([...ids].sort());
    for (const id of ids) expect(STYLE_SPECS_EN[id].trim()).toBeTruthy();
  });

  it('英文规范里没有中文字符', () => {
    const offenders = (Object.keys(STYLE_SPECS_EN) as StyleId[]).filter((id) => CJK.test(STYLE_SPECS_EN[id]));
    expect(offenders).toEqual([]);
  });

  it('原文的每个 hex 色值都在英文里（色板不能变）', () => {
    const hexes = (text: string) => (text.match(/#[0-9a-fA-F]{3,8}/g) ?? []).sort();
    for (const id of Object.keys(STYLES) as StyleId[]) {
      expect(hexes(STYLE_SPECS_EN[id]), id).toEqual(hexes(STYLES[id].spec));
    }
  });

  it('英文规范不含中文字体栈', () => {
    for (const id of Object.keys(STYLE_SPECS_EN) as StyleId[]) {
      expect(STYLE_SPECS_EN[id], id).not.toMatch(/PingFang|Noto Sans SC|Noto Serif SC|Songti SC|Microsoft YaHei/);
    }
  });
});
