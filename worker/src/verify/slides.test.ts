import { describe, expect, it } from 'vitest';
import { buildFixPrompt, summarize, type BrowserVerifyReport } from './report.js';
import {
  checksForSlides,
  isBlankPgm,
  parsePageRequirement,
  parsePdfFonts,
  parsePdfPages,
  parsePgm,
  parseRequestedPages,
  parseSlideCount,
  parseSlideRatio,
  resolveSlidesPath,
  type PgmImage,
} from './slides.js';

const pgm = (width: number, height: number, fill: number, draw?: (pixels: Uint8Array) => void): Uint8Array => {
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii');
  const pixels = new Uint8Array(width * height).fill(fill);
  draw?.(pixels);
  return new Uint8Array(Buffer.concat([header, Buffer.from(pixels)]));
};

const goodInput = {
  pptxSlides: 6,
  pdfPages: 6,
  requestedPages: 6,
  blankPages: [] as number[],
  fonts: ['NotoSansCJKsc-Regular'],
  hasChineseText: true,
  hasNotoInPptx: true,
  ratio: 16 / 9,
  pdfReady: true,
  previewReady: true,
};

describe('slides 纯函数：页数 / 尺寸 / 字体', () => {
  it('从 prompt 解析「约 N 页」的各种措辞；没有数字返回 null', () => {
    expect(parseRequestedPages('帮我做一套约 6 页的 PPT')).toBe(6);
    expect(parseRequestedPages('10 页左右，讲季度复盘')).toBe(10);
    expect(parseRequestedPages('做成 8 页')).toBe(8);
    expect(parseRequestedPages('共 6 页')).toBe(6);
    expect(parseRequestedPages('不超过 12 页')).toBeNull();
    expect(parseRequestedPages('做一个 16:9 的演示文稿')).toBeNull();
    expect(parseRequestedPages('没有页数要求')).toBeNull();
  });

  it('「第 N 页」不是总页数；「不超过」是上限而不是目标', () => {
    expect(parsePageRequirement('第 1 页是封面，总共 10 页')).toEqual({ target: 10, max: null });
    expect(parsePageRequirement('第 1 页封面，约 6 页')).toEqual({ target: 6, max: null });
    expect(parsePageRequirement('第 3 页放图表，共 8 页')).toEqual({ target: 8, max: null });
    expect(parsePageRequirement('不超过 12 页')).toEqual({ target: null, max: 12 });
    expect(parsePageRequirement('最多 10 页')).toEqual({ target: null, max: 10 });
    expect(parsePageRequirement('第 3 页放图表')).toEqual({ target: null, max: null });
  });

  it('ppt/presentation.xml 里 <p:sldId> 的数量；不把 sldIdLst 算进去', () => {
    const xml = '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst>';
    expect(parseSlideCount(xml)).toBe(2);
    expect(parseSlideCount('<p:sldIdLst></p:sldIdLst>')).toBe(0);
  });

  it('16:9 比例解析（pptxgenjs LAYOUT_16x9 = 10 x 5.625 英寸）', () => {
    expect(parseSlideRatio('<p:sldSz cx="9144000" cy="5143500"/>')).toBeCloseTo(16 / 9, 3);
    expect(parseSlideRatio('<p:sldSz cx="9144000" cy="6858000"/>')).toBeCloseTo(4 / 3, 3);
    expect(parseSlideRatio('nope')).toBeNull();
  });

  it('pdfinfo 页数与 pdffonts 字体解析', () => {
    expect(parsePdfPages('Title: x\nPages:          6\nPage size: 1x1')).toBe(6);
    expect(parsePdfPages('Title: x')).toBeNull();
    const fonts = parsePdfFonts([
      'name                                 type              encoding         emb sub uni object ID',
      '------------------------------------ ----------------- ---------------- --- --- --- ---------',
      'NotoSansCJKsc-Regular                CID TrueType      Identity-H       yes yes yes      4  0',
      'ABCDEE+Arial                         TrueType          WinAnsi          yes no  no       5  0',
    ].join('\n'));
    expect(fonts).toContain('NotoSansCJKsc-Regular');
    expect(fonts).toContain('ABCDEE+Arial');
  });
});

describe('slides 纯函数：空白页（PGM）', () => {
  it('解析 P5 PGM 并区分空白 / 有内容 / 暗色主题', () => {
    const white = parsePgm(pgm(100, 50, 255));
    expect(white).toMatchObject({ width: 100, height: 50 });
    expect(white && isBlankPgm(white)).toBe(true);

    const text = parsePgm(pgm(100, 50, 255, (pixels) => {
      for (let y = 20; y < 30; y += 1) for (let x = 10; x < 90; x += 1) pixels[y * 100 + x] = 0;
    }));
    expect(text && isBlankPgm(text)).toBe(false);

    // 暗色背景 + 一小块浅色文字，不应因为背景不是白色而误判空白
    const dark = parsePgm(pgm(100, 50, 20, (pixels) => {
      for (let y = 20; y < 25; y += 1) for (let x = 10; x < 60; x += 1) pixels[y * 100 + x] = 240;
    }));
    expect(dark && isBlankPgm(dark)).toBe(false);
  });

  it('坏 PGM 返回 null', () => {
    expect(parsePgm(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(parsePgm(Buffer.from('P5\n10 10\n255\n'))).toBeNull();
  });
});

describe('slides checks', () => {
  it('6 页正常稿：全部通过，成功文案不是站点/文档文案', () => {
    const checks = checksForSlides(goodInput);
    expect(checks.every((check) => check.ok)).toBe(true);
    const { ok, summary } = summarize(checks);
    expect(ok).toBe(true);
    expect(summary).toContain('PPTX');
    expect(summary).not.toContain('页面在桌面和手机上');
  });

  it('页数 ±1 通过；超出 ±1 失败；PDF 与 PPTX 页数不一致失败', () => {
    expect(checksForSlides({ ...goodInput, pptxSlides: 7, pdfPages: 7 }).find((c) => c.name === 'verify.slides.pages')?.ok).toBe(true);
    expect(checksForSlides({ ...goodInput, pptxSlides: 5, pdfPages: 5 }).find((c) => c.name === 'verify.slides.pages')?.ok).toBe(true);
    expect(checksForSlides({ ...goodInput, pptxSlides: 8, pdfPages: 8 }).find((c) => c.name === 'verify.slides.pages')?.ok).toBe(false);
    expect(checksForSlides({ ...goodInput, pptxSlides: 7, pdfPages: 6 }).find((c) => c.name === 'verify.slides.pages')?.ok).toBe(false);
    // 「不超过 N 页」：N 通过，N+1 失败
    const maxOk = checksForSlides({ ...goodInput, requestedPages: null, maxPages: 6, pptxSlides: 6, pdfPages: 6 });
    expect(maxOk.find((c) => c.name === 'verify.slides.pages')?.ok).toBe(true);
    const maxBad = checksForSlides({ ...goodInput, requestedPages: null, maxPages: 6, pptxSlides: 7, pdfPages: 7 });
    expect(maxBad.find((c) => c.name === 'verify.slides.pages')?.ok).toBe(false);
  });

  it('空白页 / 字体 / 4:3 / PDF / 预览失败都能定位', () => {
    const checks = checksForSlides({
      ...goodInput,
      blankPages: [3],
      fonts: ['Arial'],
      ratio: 4 / 3,
      pdfReady: false,
      previewReady: false,
      hasNotoInPptx: false,
    });
    const failed = checks.filter((check) => !check.ok).map((check) => check.name);
    expect(failed).toEqual(expect.arrayContaining([
      'verify.slides.blank',
      'verify.slides.font',
      'verify.slides.aspect',
      'verify.slides.pdf',
      'verify.slides.preview',
    ]));
    expect(checks.find((c) => c.name === 'verify.slides.blank')?.detail).toContain('第 3 页');
  });

  it('修复提示走 slides 口径，不再提 390px / 浏览器', () => {
    const report: BrowserVerifyReport = {
      ok: false,
      checks: [{ name: 'verify.slides.pages', ok: false, detail: '共 9 页（要求约 6 页）' }],
      viewports: [],
      summary: 'x',
    };
    const prompt = buildFixPrompt(report);
    expect(prompt).toContain('/opt/pptx/build.mjs');
    expect(prompt).toContain('±1');
    expect(prompt).not.toContain('390px');
  });
});

describe('slides 文件名安全', () => {
  it('允许中文和中文标点；拒绝路径分隔符 / 控制字符', () => {
    expect(resolveSlidesPath('/workspace/dist', '季度复盘《Q3》.pptx')).toBe('/workspace/dist/季度复盘《Q3》.pptx');
    for (const bad of ['../x.pptx', 'a/b.pptx', 'a\\b.pptx', 'x\n.pptx', '', '..']) {
      expect(() => resolveSlidesPath('/workspace/dist', bad)).toThrow();
    }
  });
});

// 类型层面确保 PgmImage 被使用，避免测试文件只依赖推断。
const _typecheck: PgmImage | null = null;
void _typecheck;
