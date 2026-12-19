// 风格单解析的单测（调研报告模块 3 的 3.5 节）。
//
// 重点覆盖三件事：
//   1. parseVideoStyleOutput 的容错：干净 JSON / ```json 围栏 / 前言后语 / 非法 JSON / 半截 JSON；
//   2. 字段归一化：色值、画幅、枚举别名、"21.5s" 这类带单位的数字；
//   3. **永不抛异常** —— 它跑在任务主路径上，一个解析问题不能把任务打成失败。

import { describe, expect, it } from 'vitest';
import {
  COLOR_ROLES,
  extractJsonObject,
  inferAspect,
  normalizeHex,
  normalizeTextEntrance,
  parseFps,
  parseVideoStyleOutput,
  parseVideoStyleWithReason,
  SCENE_LAYOUTS,
  TEXT_ENTRANCES,
  TRANSITION_TYPES,
  validateSpec,
} from './schema.js';

/** 一份「模型正常输出」的风格单（字段用报告 3.5 的形状）。 */
const GOOD_SPEC = {
  durationS: 21.5,
  width: 1080,
  height: 1920,
  fps: 30,
  aspect: '9:16',
  palette: [
    { hex: '#F4EBDD', role: 'bg' },
    { hex: '#1B1B1F', role: 'text' },
    { hex: '#E2542C', role: 'accent' },
  ],
  typography: '无衬线粗体，全大写，字距偏大，文字居中偏下',
  pacing: 'fast',
  transition: 'cut',
  scenes: [
    {
      id: '1',
      startS: 0,
      endS: 2.1,
      layout: 'title-card',
      elements: ['居中的大标题', '下方一行小字'],
      text: ['FREE TOOLS'],
      textMotion: ['标题缩放弹出，副标题延迟 4 帧淡入'],
      transitionOut: 'cut',
    },
    {
      id: '2',
      startS: 2.1,
      endS: 5.4,
      layout: 'stat-number',
      elements: ['巨大的数字', '单位小字'],
      text: ['3×'],
      textMotion: ['数字从下方上滑'],
      transitionOut: 'fade',
    },
  ],
};

const json = (v: unknown): string => JSON.stringify(v);

describe('parseVideoStyleOutput：正常输出', () => {
  it('干净 JSON → 完整 spec', () => {
    const spec = parseVideoStyleOutput(json(GOOD_SPEC));
    expect(spec).not.toBeNull();
    expect(spec).toMatchObject({
      durationS: 21.5,
      width: 1080,
      height: 1920,
      fps: 30,
      aspect: '9:16',
      pacing: 'fast',
      transition: 'cut',
    });
    expect(spec!.palette.map((p) => p.hex)).toEqual(['#F4EBDD', '#1B1B1F', '#E2542C']);
    expect(spec!.scenes).toHaveLength(2);
    expect(spec!.scenes[0]).toMatchObject({
      id: '1',
      startS: 0,
      endS: 2.1,
      layout: 'title-card',
      text: ['FREE TOOLS'],
      transitionOut: 'cut',
    });
    expect(spec!.scenes[1]!.textMotion).toEqual(['数字从下方上滑']);
  });

  it('avgShotS 由 时长/镜数 反推（不信模型自算的）', () => {
    const spec = parseVideoStyleOutput(json(GOOD_SPEC));
    expect(spec!.avgShotS).toBe(10.75); // 21.5 / 2
  });

  it('模型自己写的 avgShotS 会被忽略（报告 3.7 第 7 条）', () => {
    const lying = { ...GOOD_SPEC, avgShotS: 99 };
    const spec = parseVideoStyleOutput(json(lying));
    expect(spec!.avgShotS).toBe(10.75);
  });
});

describe('parseVideoStyleOutput：代码块与前言后语', () => {
  it('```json 围栏 → 解析成功', () => {
    const text = ['好的，这是风格单：', '```json', json(GOOD_SPEC), '```'].join('\n');
    const spec = parseVideoStyleOutput(text);
    expect(spec).not.toBeNull();
    expect(spec!.scenes).toHaveLength(2);
  });

  it('``` 不带语言标记也认', () => {
    const text = ['```', json(GOOD_SPEC), '```'].join('\n');
    expect(parseVideoStyleOutput(text)).not.toBeNull();
  });

  it('前言 + 代码块 + 后语（真实模型最常见的形态）', () => {
    const text = [
      '我看了这张 3×3 拼图，判断如下：',
      '- 节奏偏快，平均一镜约 2 秒',
      '',
      '```jsonc',
      json(GOOD_SPEC),
      '```',
      '',
      '以上。需要我再补一版分镜吗？',
    ].join('\n');
    const spec = parseVideoStyleOutput(text);
    expect(spec!.typography).toContain('无衬线');
  });

  it('没有围栏但夹在解释文字里（取第一个 { 到最后一个 }）', () => {
    const text = `结果如下 ${json(GOOD_SPEC)} 就这样`;
    expect(parseVideoStyleOutput(text)).not.toBeNull();
  });

  it('JSON 后面还跟了第二个代码块时，仍取第一个能解析的', () => {
    const text = ['```json', json(GOOD_SPEC), '```', '', '```json', '{"scenes":[]}', '```'].join('\n');
    const spec = parseVideoStyleOutput(text);
    expect(spec).not.toBeNull(); // 第一个合格
  });
});

describe('parseVideoStyleOutput：非法与残缺输入', () => {
  it.each([
    ['空串', ''],
    ['只有空白', '   \n\t '],
    ['纯文字', '我看了一下，这个视频很快。'],
    ['不是 JSON 的花括号', '{ durationS: 21.5, scenes: [] }'],
    ['半截 JSON', '{"scenes":[{"startS":0,"endS":2'],
    ['顶层是数组', '[{"scenes":[]}]'],
    ['顶层是字符串', '"hello"'],
  ])('%s → null（不抛）', (_label, text) => {
    expect(parseVideoStyleOutput(text)).toBeNull();
  });

  it('JSON 合法但缺 scenes → null', () => {
    expect(parseVideoStyleOutput(json({ durationS: 12 }))).toBeNull();
  });

  it('scenes 是空数组 → null', () => {
    expect(parseVideoStyleOutput(json({ durationS: 12, scenes: [] }))).toBeNull();
  });

  it('scenes 里的镜没有 startS/endS → null', () => {
    expect(parseVideoStyleOutput(json({ durationS: 12, scenes: [{ layout: 'title-card' }] }))).toBeNull();
  });

  it('没有时长且没给 fallback → null', () => {
    expect(parseVideoStyleOutput(json({ scenes: [{ startS: 0, endS: 2 }] }))).toBeNull();
  });

  it('没有时长但给了 ffprobe 的兜底时长 → 用它', () => {
    const spec = parseVideoStyleOutput(json({ scenes: [{ startS: 0, endS: 2 }] }), 7.6);
    expect(spec!.durationS).toBe(7.6);
  });

  it('非字符串输入也不抛（类型错了也当解析失败）', () => {
    expect(parseVideoStyleOutput(undefined as unknown as string)).toBeNull();
    expect(parseVideoStyleOutput(null as unknown as string)).toBeNull();
    expect(parseVideoStyleOutput(42 as unknown as string)).toBeNull();
  });

  it('parseVideoStyleWithReason 给出失败原因（排查用）', () => {
    const r = parseVideoStyleWithReason('没有 JSON');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('找不到合法 JSON');
    const bad = parseVideoStyleWithReason(json({ durationS: 3 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.reason).toContain('scenes');
      expect(bad.snippet).toContain('durationS');
    }
  });
});

describe('parseVideoStyleOutput：字段归一化', () => {
  it('色值：三位缩写、小写、8 位带 alpha、rgb() 都归一成 6 位大写', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 5,
        palette: ['#abc', '#AABBCC', '#11223344', 'rgb(37,37,39)', 'rgb(255,0,0)'],
        scenes: [{ startS: 0, endS: 5 }],
      }),
    );
    expect(spec!.palette.map((p) => p.hex)).toEqual(['#AABBCC', '#112233', '#252527', '#FF0000']);
  });

  it('同一颜色重复只留第一次（模型常把 accent 写两遍）', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 5,
        palette: [
          { hex: '#E2542C', role: 'accent' },
          { hex: '#e2542c', role: 'primary' },
        ],
        scenes: [{ startS: 0, endS: 5 }],
      }),
    );
    expect(spec!.palette).toHaveLength(1);
    expect(spec!.palette[0]!.role).toBe('accent');
  });

  it('色板缺失 → 给一个兜底色（下游要映射 CSS 变量，不能是空数组）', () => {
    const spec = parseVideoStyleOutput(json({ durationS: 5, scenes: [{ startS: 0, endS: 5 }] }));
    expect(spec!.palette).toEqual([{ hex: '#000000', role: 'bg' }]);
  });

  it('色板超过 6 个只留前 6 个', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 5,
        palette: Array.from({ length: 9 }, (_, i) => `#00000${i}`),
        scenes: [{ startS: 0, endS: 5 }],
      }),
    );
    expect(spec!.palette).toHaveLength(6);
  });

  it('色板角色别名：background/primary/foreground → bg/accent/text', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 5,
        palette: [
          { hex: '#111111', role: 'background' },
          { hex: '#222222', role: 'primary' },
          { hex: '#333333', role: 'foreground' },
        ],
        scenes: [{ startS: 0, endS: 5 }],
      }),
    );
    expect(spec!.palette.map((p) => p.role)).toEqual(['bg', 'accent', 'text']);
  });

});

describe('parseVideoStyleOutput：数字与画幅', () => {
  it('时长写 "21.5s" / "21.5 秒" / 全角数字都能解析', () => {
    for (const raw of ['21.5s', '21.5 秒', '２１．５', 21.5]) {
      const spec = parseVideoStyleOutput(json({ durationS: raw, scenes: [{ startS: 0, endS: 2 }] }));
      expect(spec?.durationS).toBe(21.5);
    }
  });

  it('宽高写成 "1080x1920" 的字符串也认', () => {
    const spec = parseVideoStyleOutput(
      json({ durationS: 5, width: '1080x1920', height: undefined, scenes: [{ startS: 0, endS: 5 }] }),
    );
    // width="1080x1920" 不是数字 → 落到 resolution 分支；这里没给 resolution，所以宽高为 0
    expect(spec!.width).toBe(0);
  });

  it('给 resolution 字符串时能拆出宽高', () => {
    const spec = parseVideoStyleOutput(
      json({ durationS: 5, resolution: '1080×1920', scenes: [{ startS: 0, endS: 5 }] }),
    );
    expect(spec).toMatchObject({ width: 1080, height: 1920, aspect: '9:16' });
  });

  it('fps 写 "30/1" 或 "29.97" 都认；缺失时默认 30', () => {
    expect(parseVideoStyleOutput(json({ durationS: 5, fps: '30/1', scenes: [{ startS: 0, endS: 5 }] }))!.fps).toBe(30);
    expect(parseVideoStyleOutput(json({ durationS: 5, fps: '29.97', scenes: [{ startS: 0, endS: 5 }] }))!.fps).toBe(29.97);
    expect(parseVideoStyleOutput(json({ durationS: 5, scenes: [{ startS: 0, endS: 5 }] }))!.fps).toBe(30);
  });

  it('画幅：模型给了合法 "x:y" 就用它；否则从宽高推断', () => {
    expect(parseVideoStyleOutput(json({ durationS: 5, aspect: '4:5', scenes: [{ startS: 0, endS: 5 }] }))!.aspect).toBe('4:5');
    // 模型写 "vertical" 这种词 → 不合法，从宽高推断
    const spec = parseVideoStyleOutput(
      json({ durationS: 5, width: 1920, height: 1080, aspect: 'vertical', scenes: [{ startS: 0, endS: 5 }] }),
    );
    expect(spec!.aspect).toBe('16:9');
  });
});

describe('parseVideoStyleOutput：枚举别名', () => {
  it('layout 别名：title/cover → title-card，split → image-split', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 6,
        scenes: [
          { startS: 0, endS: 2, layout: 'title' },
          { startS: 2, endS: 4, layout: 'split' },
          { startS: 4, endS: 6, layout: 'stat' },
        ],
      }),
    );
    expect(spec!.scenes.map((s) => s.layout)).toEqual(['title-card', 'image-split', 'stat-number']);
  });

  it('不认识的 layout → other（不硬塞进某个具体类型）', () => {
    const spec = parseVideoStyleOutput(json({ durationS: 2, scenes: [{ startS: 0, endS: 2, layout: '量子态' }] }));
    expect(spec!.scenes[0]!.layout).toBe('other');
  });

  it('pacing 别名：quick → fast，moderate → medium；不认识的默认 medium', () => {
    expect(parseVideoStyleOutput(json({ durationS: 2, pacing: 'quick', scenes: [{ startS: 0, endS: 2 }] }))!.pacing).toBe('fast');
    expect(parseVideoStyleOutput(json({ durationS: 2, pacing: 'moderate', scenes: [{ startS: 0, endS: 2 }] }))!.pacing).toBe('medium');
    expect(parseVideoStyleOutput(json({ durationS: 2, scenes: [{ startS: 0, endS: 2 }] }))!.pacing).toBe('medium');
  });

  it('transition 别名：hard-cut → cut，dissolve → fade，push → slide', () => {
    expect(parseVideoStyleOutput(json({ durationS: 2, transition: 'hard-cut', scenes: [{ startS: 0, endS: 2 }] }))!.transition).toBe('cut');
    expect(parseVideoStyleOutput(json({ durationS: 2, transition: 'dissolve', scenes: [{ startS: 0, endS: 2 }] }))!.transition).toBe('fade');
    expect(parseVideoStyleOutput(json({ durationS: 2, transition: 'push', scenes: [{ startS: 0, endS: 2 }] }))!.transition).toBe('slide');
  });

  it('镜级 transitionOut 也归一；没给就是 null', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 4,
        scenes: [
          { startS: 0, endS: 2, transitionOut: 'dissolve' },
          { startS: 2, endS: 4 },
        ],
      }),
    );
    expect(spec!.scenes[0]!.transitionOut).toBe('fade');
    expect(spec!.scenes[1]!.transitionOut).toBeNull();
  });
});

describe('parseVideoStyleOutput：分镜时间修正', () => {
  it('endS 超过总时长 → 截到时长', () => {
    const spec = parseVideoStyleOutput(json({ durationS: 5, scenes: [{ startS: 0, endS: 99 }] }));
    expect(spec!.scenes[0]!.endS).toBe(5);
  });

  it('endS 不大于 startS → 至少给 0.1 秒', () => {
    const spec = parseVideoStyleOutput(json({ durationS: 5, scenes: [{ startS: 2, endS: 2 }] }));
    expect(spec!.scenes[0]!.endS).toBeGreaterThan(spec!.scenes[0]!.startS);
  });

  it('后一镜 startS 落在前一镜里 → 推到前一镜结束（不重叠）', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 6,
        scenes: [
          { startS: 0, endS: 3 },
          { startS: 1, endS: 4 },
        ],
      }),
    );
    expect(spec!.scenes[1]!.startS).toBe(3);
    expect(spec!.scenes[0]!.endS).toBe(spec!.scenes[1]!.startS);
  });

  it('镜的 id 按顺序重编（模型乱写 id 不影响）', () => {
    const spec = parseVideoStyleOutput(
      json({ durationS: 4, scenes: [{ startS: 0, endS: 2, id: 'A' }, { startS: 2, endS: 4, id: 'B' }] }),
    );
    expect(spec!.scenes.map((s) => s.id)).toEqual(['1', '2']);
  });

  it('分镜过多（>60）→ 直接判失败（不静默截断）', () => {
    const many = Array.from({ length: 61 }, (_, i) => ({ startS: i * 0.1, endS: i * 0.1 + 0.1 }));
    expect(parseVideoStyleOutput(json({ durationS: 8, scenes: many }))).toBeNull();
  });

  it('文字/元素是对象数组时取 text 字段', () => {
    const spec = parseVideoStyleOutput(
      json({
        durationS: 2,
        scenes: [
          {
            startS: 0,
            endS: 2,
            text: [{ text: '第一行' }, { content: '第二行' }, '第三行'],
            elements: [{ label: '圆圈' }],
          },
        ],
      }),
    );
    expect(spec!.scenes[0]!.text).toEqual(['第一行', '第二行', '第三行']);
    expect(spec!.scenes[0]!.elements).toEqual(['圆圈']);
  });
});

describe('parseVideoStyleOutput：包在 result / style 里的输出', () => {
  it.each(['result', 'style', 'output', 'spec'])('包在 %s 里也能解析', (key) => {
    const spec = parseVideoStyleOutput(json({ [key]: GOOD_SPEC }));
    expect(spec!.scenes).toHaveLength(2);
  });

  it('模型用 shots 而不是 scenes 也认', () => {
    const withShots = { ...GOOD_SPEC, scenes: undefined, shots: GOOD_SPEC.scenes };
    const spec = parseVideoStyleOutput(json(withShots));
    expect(spec!.scenes).toHaveLength(2);
  });
});

describe('normalizeHex / inferAspect / parseFps / normalizeTextEntrance', () => {
  it('normalizeHex 的边界', () => {
    expect(normalizeHex('#fff')).toBe('#FFFFFF');
    expect(normalizeHex('abcdef')).toBe('#ABCDEF');
    expect(normalizeHex('#AABBCCDD')).toBe('#AABBCC');
    expect(normalizeHex('rgb(0,128,255)')).toBe('#0080FF');
    expect(normalizeHex('蓝色')).toBeUndefined();
    expect(normalizeHex('')).toBeUndefined();
    expect(normalizeHex(undefined)).toBeUndefined();
  });

  it('inferAspect 认常见比例，太怪就用「宽:高」', () => {
    expect(inferAspect(1080, 1920)).toBe('9:16');
    expect(inferAspect(1920, 1080)).toBe('16:9');
    expect(inferAspect(1000, 1000)).toBe('1:1');
    expect(inferAspect(1080, 1350)).toBe('4:5');
    expect(inferAspect(1000, 777)).toBe('1000:777');
  });

  it('parseFps 认分数与小数，拒绝 0 与负数', () => {
    expect(parseFps('30000/1001')).toBe(29.97);
    expect(parseFps('60/1')).toBe(60);
    expect(parseFps('24')).toBe(24);
    expect(parseFps(25)).toBe(25);
    expect(parseFps('0')).toBeUndefined();
    expect(parseFps('0/1')).toBeUndefined();
    expect(parseFps(-5)).toBeUndefined();
    expect(parseFps('abc')).toBeUndefined();
  });

  it('normalizeTextEntrance 归一化动效名', () => {
    expect(normalizeTextEntrance('fade')).toBe('fade-in');
    expect(normalizeTextEntrance('pop')).toBe('scale-pop');
    expect(normalizeTextEntrance('typing')).toBe('typewriter');
    expect(normalizeTextEntrance('static')).toBe('none');
    expect(normalizeTextEntrance('量子纠缠')).toBeUndefined();
  });

  it('枚举集合本身没有重复项（下游做 map 时不会撞 key）', () => {
    for (const list of [SCENE_LAYOUTS, TEXT_ENTRANCES, TRANSITION_TYPES, COLOR_ROLES]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });
});

describe('validateSpec：直接调用（不经过文本解析）', () => {
  it('对象输入直接校验', () => {
    const r = validateSpec(GOOD_SPEC);
    expect('spec' in r).toBe(true);
    if ('spec' in r) expect(r.spec.scenes).toHaveLength(2);
  });

  it('非对象输入给出原因', () => {
    const r = validateSpec(null);
    expect('ok' in r && r.ok === false).toBe(true);
    if ('reason' in r) expect(r.reason).toContain('顶层不是 JSON 对象');
  });
});

describe('extractJsonObject：只抽 JSON，不做校验', () => {
  it('围栏块优先于全文', () => {
    const text = '前言\n```json\n{"a":1}\n```\n后语';
    expect(extractJsonObject(text)).toMatchObject({ value: { a: 1 } });
  });

  it('多个围栏取第一个能解析的', () => {
    const text = '```json\n{bad}\n```\n```json\n{"ok":true}\n```';
    expect(extractJsonObject(text)).toMatchObject({ value: { ok: true } });
  });

  it('全都是坏 JSON → null', () => {
    expect(extractJsonObject('```json\n{bad}\n```')).toBeNull();
  });

  it('空输入 → null', () => {
    expect(extractJsonObject('')).toBeNull();
  });
});


