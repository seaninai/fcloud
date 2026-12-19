// 高审美网页设计系统预设（2026-12，调研报告模块 1）。
//
// 为什么要有这个文件：调研报告的结论是「抬高审美下限性价比最高的做法是固定 token +
// 负面清单」，而不是堆大段「要漂亮」的提示词。真正起作用的是**受限调色板 + 明确禁止项**。
//
// 三条硬约束（从调研报告抄下来的，全部零外网依赖、无授权风险）：
//   1. 纯原创。**不引入 Aceternity UI / React Bits / unDraw**——前两者授权不允许再分发
//      组件本体，unDraw 明确禁止打包分发，与本文件「内置 token」的做法直接冲突。
//   2. 只用系统字体与通用 CSS，不引外链字体 / CDN / 图标库；中文走系统字体栈，
//      不依赖 Noto 分片（沙箱镜像里不一定有）。
//   3. 反「通用紫蓝渐变 AI 味」：禁紫蓝渐变背景、禁纯黑纯白硬切、禁三列均分大卡片套娃。
//      这三条在每套预设的 `avoid` 里都要出现（调研报告指出：没有仓库明说禁「紫蓝色相」，
//      所以这里把它写成可执行的负面清单，而不是抽象的「要好看」）。
//
// token 预算：每套预设 ≤1.5k token（按 CJK 1 字 ≈ 1 token、其余 4 字符 ≈ 1 估算）。
// 全量预设不进 system prompt——只在模型调 `apply_design` 时**按需注入一套**。
//
// 值一律用十六进制 / rem / px 这类通用写法，不依赖 OKLCH（沙箱里的浏览器版本不确定）；
// 需要深浅两套时直接给两个变量，不在 media query 里改 token（那是 Tailwind v4 的坑）。
import type { AgentTool } from './index.js';

/** 设计预设的语义结构（与调研报告 1.3 节 bolt.diy 的 11 语义角色对齐）。 */
export interface DesignPreset {
  /** 预设 id（`apply_design` 的 preset 参数值）。 */
  id: DesignPresetId;
  /** 中文展示名。 */
  label: string;
  /** 英文展示名（`list` 输出与页面 `<title>` 用得上）。 */
  labelEn: string;
  /** 一句话风格定位（list 时只给这一行）。 */
  tagline: string;
  /** 适合什么类型的页面。 */
  bestFor: string;
  /** 完整 `:root` CSS 变量块（可直接落盘到 :root 里）。 */
  cssVars: string;
  /** 中英文字体栈（无外网依赖）。 */
  fontStack: string;
  /** 字号阶梯（5 档）。 */
  typeScale: string;
  /** 间距与网格节奏。 */
  rhythm: string;
  /** 圆角与阴影档位。 */
  depth: string;
  /** 5 条「不要做」，每条都是可执行的判断。 */
  avoid: readonly string[];
  /** 图表配色（仅 data-report 需要；其它预设为 null）。 */
  chartPalette: readonly string[] | null;
}

export const DESIGN_PRESET_IDS = [
  'editorial-paper',
  'warm-craft',
  'swiss-grid',
  'dark-studio',
  'data-report',
  'playful-pop',
] as const;

export type DesignPresetId = (typeof DESIGN_PRESET_IDS)[number];

/** 6 套预设。顺序即 `list` 的顺序（先「最不容易做错」的两个）。 */
export const DESIGN_PRESETS: readonly DesignPreset[] = [
  {
    id: 'editorial-paper',
    label: '报刊编辑纸感',
    labelEn: 'Editorial Paper',
    tagline: '米白纸底 + 衬线标题 + 细黑分隔线，像一份排得讲究的周日报纸。',
    bestFor: '长文阅读页、博客、产品故事、季报封面',
    cssVars: [
      ':root {',
      '  --bg: #f7f4ec;         /* 纸底：偏黄，不用纯白 */',
      '  --bg-deep: #efe9db;    /* 次级底色，用来分栏 */',
      '  --ink: #14110e;        /* 正文墨色：近黑但非 #000 */',
      '  --ink-soft: #4a443c;   /* 次级文字 */',
      '  --ink-faint: #857c6f;  /* 注释 / 时间戳 */',
      '  --rule: #14110e;       /* 分隔线：与正文同色，1px */',
      '  --rule-soft: #d8d1c2;',
      '  --accent: #9a2e1f;     /* 强调色：旧印刷红 */',
      '  --accent-ink: #f7f4ec;',
      '  --surface: #fffdf8;    /* 卡面：比纸底亮一档 */',
      '  --border: 1px solid var(--rule-soft);',
      '  --radius: 2px;         /* 报刊不圆角 */',
      '  --shadow: 0 1px 0 rgba(20,17,14,.06);',
      '}',
    ].join('\n'),
    fontStack: "font-family: 'Iowan Old Style', 'Palatino Linotype', Georgia, 'Songti SC', 'SimSun', serif;",
    typeScale: '正文 18px/行高 1.65；导语 21px；小节标题 26px；大标题 48–64px 衬线、字距 -0.02em；图注 14px。',
    rhythm: '单列为主，正文栏宽 62–68ch；段距 1.5em；节与节用 1px 横线 + 2.5em 留白；不要多于两列。',
    depth: '圆角 2px（近直角）；阴影只做贴纸感，1px 偏移、透明度 ≤6%；不要外发光。',
    avoid: [
      '不要用渐变背景或渐变文字（纸感来自纯色 + 细线 + 留白）。',
      '不要用纯黑 #000 正文或纯白 #fff 背景硬切（用 --ink / --bg）。',
      '不要用紫蓝 / 靛蓝 / 品红当主色（主色是印刷红 --accent）。',
      '不要三列均分大卡片套娃（报刊是单栏长文，卡片最多横排一条「相关阅读」）。',
      '不要圆角药丸按钮 + 外发光 + 玻璃拟态这套 SaaS 落地页组合。',
    ],
    chartPalette: null,
  },

  {
    id: 'warm-craft',
    label: '暖调手作品牌',
    labelEn: 'Warm Craft',
    tagline: '奶油底 + 陶土橙 + 手感圆角，像一家做实木家居的小店官网。',
    bestFor: '手作品牌、餐饮、家居、工作室介绍、商品页',
    cssVars: [
      ':root {',
      '  --bg: #fbf6ef;         /* 奶油底 */',
      '  --bg-deep: #f2e8db;',
      '  --ink: #2b211a;        /* 深棕墨色 */',
      '  --ink-soft: #6b5a4a;',
      '  --ink-faint: #a2907c;',
      '  --accent: #c0562f;     /* 陶土橙 */',
      '  --accent-deep: #97411f;',
      '  --accent-ink: #fbf6ef;',
      '  --surface: #ffffff;    /* 白只出现在商品卡，面积 ≤30% */',
      '  --border: 1px solid #e4d5c3;',
      '  --radius: 14px;        /* 手感圆角，不是药丸 */',
      '  --shadow: 0 6px 18px rgba(43,33,26,.08);',
      '}',
    ].join('\n'),
    fontStack: "font-family: 'Nunito', 'Avenir Next', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;",
    typeScale: '正文 17px/行高 1.7；商品名 22px 半粗；价格 18px 等宽数字；大标题 44px 字重 600。',
    rhythm: '卡片间距 24px、内边距 28px；版块留白 5rem；图文比约 4:6，图片不要满宽出血。',
    depth: '圆角 14px（卡片）/ 999px（仅小标签）；阴影柔和偏暖；hover 只抬 2px 不加发光。',
    avoid: [
      '不要用紫蓝渐变当主视觉（暖调靠 --accent 陶土橙 + 纸底）。',
      '不要把纯黑 #000 正文或纯白 #fff 铺满整屏（白只留给商品卡，主体用 --bg）。',
      '不要三列均分大卡片套娃（商品最多两列，第三列改一句话推荐或留白）。',
      '不要冷灰阴影（阴影要带棕，见 --shadow）。',
      '不要堆 emoji 当图标（用 1px 线描 SVG 或纯文字标签）。',
    ],
    chartPalette: null,
  },

  {
    id: 'swiss-grid',
    label: '瑞士网格极简',
    labelEn: 'Swiss Grid',
    tagline: '纯灰阶 + 严格 12 栏 + 超大字号对比，像国际主义风格的展览海报。',
    bestFor: '作品集、机构介绍、展览页、定价页',
    cssVars: [
      ':root {',
      '  --bg: #ffffff;',
      '  --ink: #111111;        /* 近黑，配白底靠字号与字重拉层次 */',
      '  --ink-soft: #555555;',
      '  --ink-faint: #999999;',
      '  --rule: #111111;',
      '  --rule-soft: #e3e3e3;',
      '  --accent: #d81f26;     /* 只有一处红：标注 / 强调数字 */',
      '  --accent-ink: #ffffff;',
      '  --surface: #f5f5f5;',
      '  --border: 1px solid var(--rule-soft);',
      '  --radius: 0px;         /* 直角是识别点 */',
      '  --shadow: none;        /* 不用阴影，用线 */',
      '}',
    ].join('\n'),
    fontStack: "font-family: 'Helvetica Neue', Helvetica, Arial, 'PingFang SC', 'Microsoft YaHei', sans-serif;",
    typeScale: '正文 16px；说明 13px 全大写 + 字距 0.12em；标题 96px 与 20px 并置；数字用 tabular-nums。',
    rhythm: '12 栏网格、槽宽 24px；内容尽量贴栏线；版心不超过视口 2/3；区块用 1px 线分，不用卡片。',
    depth: '直角 0 圆角；无阴影；层次靠字号、字重与 1px 线。',
    avoid: [
      '不要加任何圆角或胶囊按钮（直角是这套的识别特征）。',
      '不要用紫蓝渐变、玻璃拟态、外发光（会立刻破坏极简感）。',
      '不要用纯黑 #000 配纯白 #fff 硬切，也不要灰底灰字（对比要 ≥4.5:1）。',
      '不要三列均分大卡片套娃（用网格排文字与图，不用卡片矩阵）。',
      '不要用超过一个强调色（红色只出现 1–2 处）。',
    ],
    chartPalette: null,
  },

  {
    id: 'dark-studio',
    label: '暗黑工作室高对比',
    labelEn: 'Dark Studio',
    tagline: '炭灰底 + 单一霓虹强调 + 大留白，像一间做视觉外包的工作室官网。',
    bestFor: '工作室官网、影音作品集、产品发布页、暗色仪表盘',
    cssVars: [
      ':root {',
      '  --bg: #121316;         /* 炭灰，不是 #000 */',
      '  --bg-deep: #0b0c0e;',
      '  --surface: #1b1d21;    /* 卡面：比底亮两档 */',
      '  --ink: #f2f3f5;        /* 近白，不是 #fff */',
      '  --ink-soft: #a8adb6;',
      '  --ink-faint: #6f757e;',
      '  --border: 1px solid #2a2d33;',
      '  --accent: #d6ff3f;     /* 酸绿：唯一高饱和色 */',
      '  --accent-ink: #121316;',
      '  --radius: 6px;',
      '  --shadow: 0 10px 30px rgba(0,0,0,.45);',
      '}',
    ].join('\n'),
    fontStack: "font-family: 'Inter', 'SF Pro Text', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;",
    typeScale: '正文 16px/行高 1.6 用 --ink-soft；标题 40–56px 字重 600；数据 72px；小标签 12px 全大写字距 0.14em。',
    rhythm: '卡片间距 20px；版块留白 6rem；8px 基数网格；大面积暗色里只留一处亮色焦点。',
    depth: '圆角 6px；阴影深而散（黑底上几乎看不见，作用是让卡片边缘分离）；强调元素可加 1px 内描边。',
    avoid: [
      '不要用 #000 纯黑做背景（用 --bg，否则卡片与背景没有层次）。',
      '不要用 #fff 纯白做正文（用 --ink，减少刺眼）。',
      '不要用紫蓝渐变 / 霓虹光晕铺底（唯一高饱和色是 --accent 酸绿）。',
      '不要同时出现两种以上高饱和强调色。',
      '不要三列均分大卡片套娃（优先大图 + 短文案的错落排布）。',
    ],
    chartPalette: null,
  },

  {
    id: 'data-report',
    label: '数据报告 / 图表专用',
    labelEn: 'Data Report',
    tagline: '冷白底 + 单色系图表 + 强网格线，为 report-chart 这类任务准备。',
    bestFor: '数据报告页、运营周报、仪表盘、带图表的落地页',
    cssVars: [
      ':root {',
      '  --bg: #f8f9fb;',
      '  --surface: #ffffff;',
      '  --ink: #1a1d23;',
      '  --ink-soft: #555c66;',
      '  --ink-faint: #8b929c;',
      '  --border: 1px solid #e6e9ee;',
      '  --rule-soft: #eef1f5;',
      '  --accent: #1f6f8b;     /* 主色：钢青（不是紫蓝） */',
      '  --accent-ink: #ffffff;',
      '  --pos: #2f8f5b;        /* 正向变化 */',
      '  --neg: #b8483a;        /* 负向变化 */',
      '  --radius: 8px;',
      '  --shadow: 0 2px 8px rgba(26,29,35,.06);',
      '}',
    ].join('\n'),
    fontStack: "font-family: 'Inter', 'SF Pro Text', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;",
    typeScale: '正文 15px；轴标签 12px；关键数字 40–56px 用 tabular-nums；结论句 18px 字重 500（放图表上方）。',
    rhythm: '先结论后图表（结论一句 + 2rem 留白 + 图表）；图表宽高比 16:9 或 4:3；每屏最多两个图；卡片内边距 20px。',
    depth: '圆角 8px；阴影极轻（数据页靠对齐与留白）；网格线 1px --rule-soft，不画背景网格块。',
    avoid: [
      '不要用紫蓝渐变或彩虹色阶做数据色（--accent + --pos + --neg 三色足够）。',
      '不要三列均分大卡片套娃式图表排布（一屏最多两个图，留白 ≥40%）。',
      '不要 3D 饼图 / 阴影柱 / 渐变填充柱（扁平单色 + 网格线）。',
      '不要在图表里用纯黑 #000 轴线，也不要用纯白 #fff 底块盖住网格（用 --ink-faint / --bg）。',
      '不要把数字写成居中大卡片套娃（数字左对齐，与结论句同一左边界）。',
    ],
    chartPalette: ['#1f6f8b', '#4e9bb8', '#8fc1d2', '#2f8f5b', '#b8483a', '#8b929c'],
  },

  {
    id: 'playful-pop',
    label: '轻快互动',
    labelEn: 'Playful Pop',
    tagline: '亮黄底 + 粗描边 + 硬投影，像童年贴纸册和小游戏界面。',
    bestFor: '小游戏、活动页、儿童教育、测验互动',
    cssVars: [
      ':root {',
      '  --bg: #fff4d6;         /* 亮黄油底 */',
      '  --surface: #ffffff;',
      '  --ink: #20180f;        /* 粗描边色 */',
      '  --ink-soft: #5c4b35;',
      '  --ink-faint: #9a8664;',
      '  --accent: #ff6b3d;     /* 橙红 */',
      '  --accent-2: #2fb8a0;   /* 青绿点缀 */',
      '  --accent-ink: #20180f;',
      '  --border: 3px solid var(--ink);   /* 粗描边是识别点 */',
      '  --radius: 16px;',
      '  --shadow: 4px 4px 0 var(--ink);   /* 硬投影，无模糊 */',
      '}',
    ].join('\n'),
    fontStack: "font-family: 'Baloo 2', 'Nunito', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif;",
    typeScale: '正文 17px 字重 600；按钮 18px 短句；标题 40px 字距 0；数字 32px；不用细体。',
    rhythm: '8px 网格；卡片间距 20px；按钮最小 44×44px 触控区；版块之间 4rem 留白。',
    depth: '圆角 16px；阴影是硬投影 4px 无模糊（hover 移到 2px 模拟按下）；不用模糊外发光。',
    avoid: [
      '不要用紫蓝渐变做背景（亮色靠 --bg + --accent + --accent-2 三色块拼接）。',
      '不要用纯黑 #000 做描边，也不要用纯白 #fff 铺卡片面（用 --ink / --surface）。',
      '不要三列均分大卡片套娃（用大小不一的贴纸排布，卡片可旋转 ±2°）。',
      '不要在同一个页面出现超过三组高饱和色。',
      '不要柔和模糊阴影（硬投影是这套的识别特征）。',
    ],
    chartPalette: null,
  },
];

/**
 * token 预算上限（每套预设）。
 *
 * 调研报告 1.4 节给的是「每次注入 ≤1.5k token」，估算口径与 worker `agent/compact.ts`
 * 的 estimateTokens 一致：CJK 1 字符 ≈ 1 token，其余 4 字符 ≈ 1。
 */
export const PRESET_TOKEN_BUDGET = 1_500;

const isCjkCode = (c: number): boolean =>
  (c >= 0x2e80 && c <= 0x303f) ||
  (c >= 0x3040 && c <= 0x30ff) ||
  (c >= 0x3400 && c <= 0x4dbf) ||
  (c >= 0x4e00 && c <= 0x9fff) ||
  (c >= 0xf900 && c <= 0xfaff) ||
  (c >= 0xff00 && c <= 0xffef) ||
  (c >= 0xac00 && c <= 0xd7af);

/** 与 worker `agent/compact.ts` 的 estimateTokens 同一口径（CJK 1 字 ≈ 1 token，其余 4 字符 ≈ 1）。 */
export function estimateTokens(text: string): number {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i += 1) if (isCjkCode(s.charCodeAt(i))) cjk += 1;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

/**
 * 把一套预设渲染成给模型看的文本（`apply_design` 指定 preset 时的返回值）。
 *
 * 结构固定为 6 段，每段都有小标题——模型按段读比读一大坨更容易照做：
 *   ① 风格定位 ② :root CSS 变量 ③ 字体栈 ④ 字号阶梯 ⑤ 间距与圆角阴影 ⑥ 不要做
 */
export function renderPreset(preset: DesignPreset, opts: { includeChartPalette?: boolean } = {}): string {
  const parts = [
    `## ${preset.label}（${preset.labelEn}）`,
    `风格：${preset.tagline}`,
    `适合：${preset.bestFor}`,
    '',
    '### :root CSS 变量（直接写进项目样式表最前面）',
    '```css',
    preset.cssVars,
    '```',
    '',
    '### 字体栈（无外网依赖，只用系统字体）',
    '```css',
    preset.fontStack,
    '```',
    '',
    `### 字号阶梯\n${preset.typeScale}`,
    '',
    `### 版式节奏与圆角/阴影\n${preset.rhythm}\n${preset.depth}`,
    '',
    '### 不要做（逐条对照，宁可少做一个也不要犯这些）',
    ...preset.avoid.map((item, i) => `${i + 1}. ${item}`),
  ];
  if (opts.includeChartPalette && preset.chartPalette) {
    parts.push(
      '',
      '### 图表配色（按顺序取，最多 6 色；正负变化用 --pos / --neg）',
      preset.chartPalette.map((hex, i) => `${i + 1}. ${hex}`).join('  '),
    );
  }
  return parts.join('\n');
}

/** `list` 模式：6 套预设各一行（省 token，让模型先挑再取完整定义）。 */
export function renderPresetList(): string {
  return [
    `可用设计预设（共 ${DESIGN_PRESETS.length} 套，选定后调 apply_design 传 preset 取完整 token）：`,
    ...DESIGN_PRESETS.map((p) => `- ${p.id}（${p.label} / ${p.labelEn}）：${p.tagline} 适合：${p.bestFor}`),
    '',
    '拿不准就选 editorial-paper（最不容易做错）或 data-report（带图表时）。',
  ].join('\n');
}

const isPresetId = (value: string): value is DesignPresetId =>
  (DESIGN_PRESET_IDS as readonly string[]).includes(value);

/**
 * `apply_design(preset, include_chart_palette?)`：按需注入一套设计 token。
 *
 * 为什么要按需：6 套全量进 system prompt 约 9k token，而一次任务只用一套。
 * 所以 system prompt 里只留工具栏里的这一条 schema，具体 token 在模型调用时才返回。
 */
export const applyDesignTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'apply_design',
      description: [
        '取一套高审美网页设计 token（CSS 变量 + 字体栈 + 字号/间距节奏 + 5 条「不要做」）。',
        '不传 preset 或传 "list" 时只列 6 套预设的一行简介；传具体 id 时返回该套完整定义。',
        '写页面样式前先调一次，再把返回的 :root 变量原样写进样式表最前面，按负面清单自查。',
        '预设是纯原创 token（零外网依赖、无授权风险），不要另外引入 UI 组件库或图标库。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          preset: {
            type: 'string',
            description: `预设 id；不传或 "list" 时只列表。可选：${DESIGN_PRESET_IDS.join(' / ')}`,
          },
          include_chart_palette: {
            type: 'boolean',
            description: '可选：带图表时传 true，额外返回图表配色（目前只有 data-report 有）',
          },
        },
      },
    },
  },
  async run(input) {
    const raw = typeof input.preset === 'string' ? input.preset.trim() : '';
    // 不传 / list：只给一行简介
    if (raw === '' || raw === 'list') {
      return {
        ok: true,
        summary: `apply_design list → ${DESIGN_PRESETS.length} 套预设`,
        content: JSON.stringify({
          presets: DESIGN_PRESETS.map((p) => ({ id: p.id, label: p.label, labelEn: p.labelEn })),
          hint: renderPresetList(),
        }),
      };
    }

    if (!isPresetId(raw)) {
      // 非法 id 不抛错，而是把合法清单回给模型——它自己会改一次调用，比让 runner 判失败划算。
      return {
        ok: false,
        summary: `apply_design 未知预设 ${raw.slice(0, 40)}`,
        content: JSON.stringify({
          error: `未知设计预设：${JSON.stringify(raw.slice(0, 60))}。可选：${DESIGN_PRESET_IDS.join(' / ')}`,
          presets: [...DESIGN_PRESET_IDS],
        }),
      };
    }

    const preset = DESIGN_PRESETS.find((p) => p.id === raw)!;
    const includeChartPalette = input.include_chart_palette === true;
    const text = renderPreset(preset, { includeChartPalette });
    return {
      ok: true,
      summary: `apply_design ${preset.id}（${preset.label}）· 约 ${estimateTokens(text)} token`,
      content: JSON.stringify({
        preset: preset.id,
        label: preset.label,
        labelEn: preset.labelEn,
        css: preset.cssVars,
        fontStack: preset.fontStack,
        typeScale: preset.typeScale,
        rhythm: preset.rhythm,
        depth: preset.depth,
        avoid: [...preset.avoid],
        ...(includeChartPalette && preset.chartPalette ? { chartPalette: [...preset.chartPalette] } : {}),
        // 纯文本版：模型照着抄最省事（也方便它一次性看全）
        brief: text,
        estimatedTokens: estimateTokens(text),
      }),
    };
  },
};
