import { STYLE_SPECS_EN } from './styles-en.js';
// 设计风格库：模板提示词里附带的「设计规范」。
//
// 来源与授权：风格描述改编自两个 MIT 授权的开源仓库——
//   rohitg00/awesome-claude-design（按审美家族整理的 DESIGN.md）
//   VoltAgent/awesome-design-md
// 原文是从真实品牌官网反推的；这里只保留抽象的风格（色板、字体层级、组件与布局规则），
// 去掉了所有品牌名和品牌专有元素，避免生成「冒充某品牌」的页面。许可证全文见 docs/THIRD_PARTY.md。
//
// 字体：沙箱里没有商业字体也不能走 CDN，统一用系统字体栈（中文靠 Noto CJK）。

export type StyleId =
  | 'warm-editorial' | 'swiss-minimal' | 'cinematic-dark' | 'neon-brutalist' | 'terminal-core'
  | 'data-dense' | 'warm-glass' | 'soft-glass' | 'playful-color' | 'trust-paper';

const SANS = `"Inter", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif`;
const SERIF = `"Iowan Old Style", "Noto Serif SC", "Songti SC", Georgia, serif`;
const MONO = `"JetBrains Mono", "SF Mono", Consolas, monospace`;

export const STYLES: Record<StyleId, { name: string; nameEn: string; spec: string }> = {
  'warm-editorial': {
    name: '温暖杂志', nameEn: 'Warm Editorial',
    spec: `风格：温暖杂志感。像一本精心排版的杂志跨页，有手工感；不冷、不像科技公司模板。关键词：从容、真诚、有质感。
色板（CSS 变量）：--bg #f4f3ee（奶油纸色）；--bg-2 #eeede6；--ink #191817；--ink-2 #5a554e；--muted #8a847a；--accent #c96442（陶土红）；--accent-soft #e89268；--line #d8d3c8；反色区块用 #191817。
规则：每一屏只出现一个强调色；正文永远不用强调色。
字体：标题用衬线 ${SERIF}，字重 500，字距 -1.5%；正文用 ${SANS}，行高 1.7，每行 30–36 个汉字；眉标（小标题上方的分类）用小号字 +2% 字距。字号阶梯 13/15/17/21/26/32/40/50/62。标题 text-wrap: balance。
组件：主按钮实心陶土红、圆角 8px；次按钮 1px 描边；卡片用 --bg-2 底、无阴影、1px --line 边；图片/插画圆角 12px，用 CSS 画的有机形状（圆、弧、纸片叠层）。
布局：最大宽度 1120px，大留白（区块上下 120px），左右不对称排版（文字 7 栏 + 留白 5 栏），偶尔一个深色反色区块制造节奏。
动效：滚动时元素轻微上移淡入（16px、500ms），不要弹跳。
不要：渐变背景、玻璃拟态、霓虹色、满屏卡片网格。`,
  },
  'swiss-minimal': {
    name: '瑞士极简', nameEn: 'Swiss Minimal',
    spec: `风格：瑞士平面设计 × 现代 SaaS。克制、精准、每个像素都有理由。关键词：精确、迅速、安静的自信。
色板：--bg #ffffff；--bg-2 #fafafa；--surface #f4f4f5；--ink #0f0f14；--muted #6b6b76；--dim #a0a0ab；--line #e4e4e7；--accent #5e6ad2（只用在主按钮、链接下划线、焦点环）。深色区块 #0f0f14 / #1a1a20。
规则：强调色只给主操作，绝不做背景。
字体：全部 ${SANS}，字重 400/500/600，大标题字距 -0.5% ~ -2%；数据和代码用 ${MONO}。字号阶梯 11/13/14/16/18/22/28/36/48/64。不用衬线，不用斜体，强调用 600 字重。
组件：按钮高 36px、圆角 6px；卡片 1px --line 边、圆角 8px、几乎无阴影；产品界面示意用 HTML/CSS 搭（侧栏、列表、看板），细线条、灰阶，强调色点缀。
布局：12 栏网格、最大宽度 1200px、严格对齐；首屏大标题左对齐，下面一张大的产品界面图；功能区用 2×3 网格，每格一个线性图标 + 标题 + 两行说明。
动效：200ms 以内的微动效；界面示意里可以有一条光标/列表项缓慢移动。
不要：渐变、插画人物、圆润卡通风、超过一种强调色。`,
  },
  'cinematic-dark': {
    name: '电影感暗色', nameEn: 'Cinematic Dark',
    spec: `风格：电影海报式暗色。页面就是一张海报：字号巨大、有动感、画面是主角。关键词：氛围、高级、动感。
色板：--bg #000000；--bg-2 #0a0a0a；--surface #141414；--ink #f5f5f5；--muted #a8a8a8；--dim #6a6a6a；--line #2a2a2a；--accent #ff2d8e（洋红）；--accent-2 #00e5ff（电光青）；渐变 linear-gradient(135deg,#ff2d8e,#a855f7 50%,#00e5ff)。
规则：渐变是允许且被期待的，但每屏只用一处大面积渐变。
字体：展示标题 ${SANS} 字重 500、字距 -3%，字号要大（桌面 96–140px，手机 48–64px）；正文 16–18px；时间码、参数、注释用 ${MONO} 小号大写。字号阶梯 14/16/18/24/40/64/96/140。
组件：主按钮白底黑字胶囊形；次按钮描边胶囊；媒体卡片 16:9、圆角 4px、悬停放大 1.03；用 Canvas 或 CSS 做一块会缓慢流动的渐变光斑/噪点作为首屏「画面」。
布局：全屏首屏（100vh）+ 标题压在画面上；之后是横向滚动的作品带、左右交错的大图文区块、超大号数字。
动效：首屏光斑持续缓慢变化；标题逐行上滑出现；全部尊重 prefers-reduced-motion。
不要：浅色背景、小字号标题、圆润可爱的图标、密集的信息表格。`,
  },
  'neon-brutalist': {
    name: '新野兽派', nameEn: 'Neon Brutalist',
    spec: `风格：霓虹野兽派。硬边、粗黑线、故意混搭的字体、超大号数字，一个饱和色扛起全部。关键词：果断、有态度、不道歉。
色板：--bg #ffffff；--ink #000000；--inverse-bg #000000；--inverse-ink #ffffff；--accent #ff6600。只有一个强调色 + 一对黑白。
字体：展示标题 ${SANS} 字重 800、字距 -2%，桌面 120–168px；引文用衬线 ${SERIF} 斜体；日期和编号超大、宽字距、等宽数字。字号阶梯 13/16/20/28/44/68/108/168。衬线与无衬线激烈混搭就是风格本身。
组件：2–3px 纯黑实线分隔与边框，直角（圆角 0）；按钮黑底白字，悬停变橙色；卡片是带粗边框的方块，悬停整体位移 4px 并出现黑色硬投影（box-shadow: 6px 6px 0 #000）；标签是橙底黑字的小方块。
布局：报纸式多栏网格，标题可以跨栏、可以被线切断；首屏用一个巨大的词 + 一块橙色色块；列表用编号 01/02/03。
动效：几乎不用缓动，用硬切（steps）或瞬间变色。
不要：渐变、阴影模糊、圆角、柔和配色、玻璃效果。`,
  },
  'terminal-core': {
    name: '终端科技', nameEn: 'Terminal Core',
    spec: `风格：终端美学，但不苦行——像一个学会了设计的命令行。关键词：技术、动感、有主见。
色板：--bg #0b0d14；--bg-2 #11141d；--surface #161a25；--surface-2 #1e2331；--ink #f1f1f4；--muted #9aa1b3；--dim #5f6580；--line #232838；--accent #16d5e6（青，主操作）；--warm #ff7a59（珊瑚，警示/状态）；--ok #5ee78a；--bad #ff4d6d。
规则：青色给操作，珊瑚给状态变化，两者不同时出现在同一个元素上。
字体：界面文字 ${SANS}；代码、数字、快捷键、标签值全部 ${MONO}，等宽数字。字号阶梯 11/12/13/15/17/20/26/34/44/56。
组件：首屏放一个逼真的终端窗口（三个圆点标题栏、提示符、逐字打出的命令和彩色输出，光标闪烁）；按钮圆角 6px，主按钮青底深字；快捷键用 <kbd> 样式小方块；代码块带行号和语法色。
布局：深色全站，最大宽度 1180px；功能区左边说明、右边代码/终端示意；底部有一个「复制安装命令」的命令行条，点击复制并提示。
动效：打字机效果、光标闪烁、列表逐行出现，节奏快（每行 60–120ms）。
不要：浅色背景、衬线字体、卡通插画、大面积渐变。`,
  },
  'data-dense': {
    name: '数据密集', nameEn: 'Data Dense',
    spec: `风格：数据是主角，但外框温暖、略带俏皮——像一个请了设计师的监控面板。关键词：务实、有活力、有一点调皮。
色板：--bg #ffffff；--bg-2 #f3f4ef；--surface #eeefe9；--ink #000000；--muted #5f5e5b；--line #d0d1c9；--accent #1d4aff（钴蓝，操作）；--warn #f9bd2b；--ok #29dbbb；--bad #db3707。图表分类色按顺序使用：#1d4aff #f9bd2b #29dbbb #db3707 #621da6 #ff9d3a #36a2eb。
字体：${SANS}，标题字重 700、字距 -1.5%；所有指标数字 ${MONO} 等宽。字号阶梯 11/12/13/14/16/18/22/28/36/48。
组件：指标卡 = 小标签 + 大数字 + 环比箭头 + 迷你折线；图表全部手写 SVG（折线、柱状、环形、热力格），悬停有十字线和数值浮层；表格行高 36px、可排序、斑马纹极淡；筛选条用分段按钮。
布局：左侧窄导航 + 顶部时间范围切换；内容区 12 栏网格，卡片间距 16px，信息密度高但对齐严格。
动效：数字切换时滚动计数；图表加载时线条描绘出来（stroke-dashoffset），300ms。
不要：大留白营销风、渐变背景、装饰性插画。`,
  },
  'warm-glass': {
    name: '温暖玻璃', nameEn: 'Warm Glass',
    spec: `风格：温暖的磨砂玻璃。编辑感衬线 + 奶油底上的柔和半透明面板，像一本高级纸质笔记本。关键词：平静、讲究、独立精品感。
色板：--bg #faf8f2；背景加两团暖色光晕 radial-gradient(at 30% 0%, #fff4e0, transparent 50%), radial-gradient(at 80% 20%, #f4e4d4, transparent 60%)；--surface rgba(255,251,244,.7)；--ink #1a1814；--muted #6a5f52；--line rgba(26,24,20,.08)；--accent #b45837；--accent-soft #e4b894。
字体：标题衬线 ${SERIF} 字重 400–500；正文 ${SANS} 16–17px、行高 1.75。整体字重偏轻，不超过 600。字号阶梯 13/15/17/20/26/36/52。
组件：面板 backdrop-filter: blur(16px)、1px --line 边、圆角 18px、柔和大阴影；按钮圆角 10px，主按钮陶土色；用 CSS 画「纸张」叠层和手写感的下划线强调。
布局：窄阅读栏（最大 720px）+ 偶尔出现的宽幅区块；大量留白；时间线、引用块、卡片列表都要有呼吸感。
动效：慢（600ms）且柔和的淡入；悬停时面板轻轻浮起。
不要：纯黑、霓虹色、硬边框、高饱和渐变。`,
  },
  'soft-glass': {
    name: '柔和玻璃', nameEn: 'Soft Glass',
    spec: `风格：玻璃拟态 × 柔和未来感。层层半透明、背景模糊、粉彩径向渐变，像握着 2035 年的科技产品。关键词：高级消费品、乐观、有触感。
色板：--bg #fafaff；背景固定三团渐变 radial-gradient(at 20% 0%, #ffe0f0, transparent 50%), radial-gradient(at 80% 30%, #d4e4ff, transparent 50%), radial-gradient(at 50% 100%, #e0d4ff, transparent 50%)；--surface rgba(255,255,255,.6)；--surface-strong rgba(255,255,255,.85)；--ink #0f0f14；--muted #5a5a68；--line rgba(255,255,255,.5)；--accent #8b5cf6；--accent-soft #c4b5fd。
字体：${SANS}，标题字重 500，正文 16px。字号阶梯 13/15/17/20/26/36/52/72。
组件：所有面板 backdrop-filter: blur(20px) saturate(160%)、1px 白色半透明边、内高光 inset 0 1px 0 rgba(255,255,255,.6)、圆角 16–24px；顶部导航是悬浮的胶囊；主按钮紫色带内高光；首屏放一个用 CSS 搭的手机 App 界面，悬浮、带柔和投影。
布局：最大宽度 1200px，背景渐变固定，内容在上面滚动；圆角都很大方（12–24px）。
动效：面板轻微视差；悬停时高光移动。
不要：纯黑背景、硬边框、直角、饱和度过高的颜色。`,
  },
  'playful-color': {
    name: '多彩活泼', nameEn: 'Playful Color',
    spec: `风格：多彩活泼。多种颜色共存就是身份；圆角、插画点缀、友好的文案。关键词：欢迎、有表现力、慷慨。
色板：--bg #ffffff；--bg-2 #fafafa；--ink #0f0f14；--muted #6e6e78；--line #e5e5ea；五个同等地位的品牌色：绿 #0acf83、橙 #f24e1e、紫 #a259ff、珊瑚 #ff7262、蓝 #1abcfe。每个区块挑一个做主色，全站轮换。
字体：标题 ${SANS} 字重 700、字距 -1.5%；正文 16px。字号阶梯 13/15/17/20/24/32/44/64/88。
组件：大圆角（16–28px）彩色卡片；按钮胶囊形；用 CSS/SVG 画几何贴纸（圆、半圆、星形、波浪线）散落在标题周围并缓慢漂浮；标签是浅色底 + 同色深字的小胶囊。
布局：首屏大标题 + 一组彩色几何拼贴；之后用不同主色的整块区块轮换；网格卡片 3 列，手机 1 列。
动效：贴纸缓慢漂浮旋转；按钮悬停轻微放大 1.04；有一点弹性（cubic-bezier(.34,1.56,.64,1)），但幅度小。
不要：全黑背景、单一冷色、密集小字、严肃的企业腔。`,
  },
  'trust-paper': {
    name: '信赖纸感', nameEn: 'Trust Paper',
    spec: `风格：用编辑式的克制建立信任。页面是纸，不是塑料。关键词：可信、审慎、现代、不慌不忙。
色板：--bg #f6f5f2（暖画布）；--bg-2 #ebe8e0；--bg-3 #ded9ca；--surface #ffffff；--ink #2a2924；--ink-2 #5a5548；--muted #8a8478；--line #ded9ca；--accent #5266eb（靛蓝，唯一饱和色，只给主按钮和链接）；--ok #2f7d57；--bad #b54a3a。
字体：标题衬线 ${SERIF} 字重 400、字距 -1%；正文与界面 ${SANS} 字重 400/500、行高 1.6；金额与表格数字一律等宽数字（font-variant-numeric: tabular-nums）。字号阶梯 13/14/16/18/22/28/36/48/72。
组件：白色卡片 + 1px --line 边、圆角 12px、极淡阴影；数据表格清爽、右对齐数字；主按钮靛蓝实心、圆角 8px；用 HTML 搭一张精致的「账户/报表」界面示意作为首屏配图。
布局：最大宽度 1160px，首屏左文右图；区块之间用细线分隔；信息密度中等，排版像年报。
动效：克制，只有淡入和数字滚动。
不要：花哨渐变、卡通插画、多种强调色、夸张动效。`,
  },
};

export const styleSpec = (id: StyleId, lang: 'zh' | 'en' = 'zh'): string =>
  lang === 'en' && STYLE_SPECS_EN[id]
    ? `\n\n[Design spec · ${STYLES[id].nameEn ?? id}]\n${STYLE_SPECS_EN[id]}`
    : `\n\n【设计规范 · ${STYLES[id].name}】\n${STYLES[id].spec}`;
