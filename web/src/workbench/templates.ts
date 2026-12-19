// 模板库。点一个模板 → 提示词填进输入框，[方括号] 是让用户替换的变量。
// 机制参考了 vibefather.ai 的「简介 + 设计规范 + 变量」写法。
// 置顶的 8 个网页模板参考 VibeFather 的免费模板（CC BY-NC 4.0）：版式与设计规范作参考，
// 提示词全部重写为中文，素材改为纯 CSS/SVG/Canvas 绘制（交付纯静态，不依赖构建链或外部 CDN）；
// 演示站与预览图都是我们自己实现的静态页，放在 sites bucket 的 tpl-<id>/ 下经 fcloud-files 展示。
// 商用需另行取得 VibeFather Pro 授权。
// 设计规范见 styles.ts（改编自 MIT 开源的 awesome-claude-design / awesome-design-md，已去品牌化）。
//
// 提示词控制在一两千字内：说清楚给谁用、有哪些区块、长什么样、怎么验收，模型更容易照做。

import { styleSpec, type StyleId } from './styles.js';
import { PROMPTS_EN } from './templates-en.js';

export type TemplateKind = 'site' | 'game' | 'slides' | 'video' | 'docx' | 'xlsx';

export interface Template {
  id: string;
  kind: TemplateKind;
  name: string;
  /** 英文名 / 英文简介（语言切到 en 时展示；prompt 始终保留中文，避免破坏产物里的中文字体与文案要求）。 */
  nameEn?: string;
  descEn?: string;
  desc: string;
  /** 缩略图配色：背景、面板、强调色、文字 */
  palette: [string, string, string, string];
  /** 缩略图版式 */
  layout: 'hero' | 'grid' | 'split' | 'dash' | 'doc' | 'sheet' | 'deck' | 'list' | 'film';
  /** 设计风格（网页 / PPT） */
  style?: StyleId;
  /** 真实渲染的预览截图（web/public/templates/<id>.webp） */
  image?: string;
  /**
   * 演示站地址：我们自己的静态演示，随 web 镜像发布在 `/templates/<id>/`，同域新窗口打开。
   */
  demoUrl?: string;
  /** 视频模板的画幅（issue #79）：竖屏封面在 16:10 的方格里要按 contain 显示 */
  aspect?: 'portrait' | 'landscape';
  prompt: string;
}

export const KIND_META: Record<TemplateKind, {
  label: string; action: string; hint: string; ready: boolean;
  labelEn: string; actionEn: string; hintEn: string;
}> = {
  site: {
    label: '网页', action: '做网页', hint: '能直接访问的网站', ready: true,
    labelEn: 'Web', actionEn: 'Make a site', hintEn: 'A site you can visit',
  },
  // 3.24.2：小游戏单独一个分类（与「网页」分开）；后端任务类型仍是 site，只是模板分栏不同。
  game: {
    label: '小游戏', action: '做小游戏', hint: '能直接玩的网页游戏', ready: true,
    labelEn: 'Games', actionEn: 'Make a game', hintEn: 'A browser game you can play',
  },
  slides: {
    label: 'PPT', action: '做 PPT', hint: '可下载的 .pptx（同时生成 PDF）', ready: true,
    labelEn: 'PPT', actionEn: 'Make slides', hintEn: 'Downloadable .pptx (plus PDF)',
  },
  // issue #79：视频已上线（Remotion 渲染 mp4，页面可播放）
  video: {
    label: '视频', action: '做视频', hint: '可播放的 .mp4', ready: true,
    labelEn: 'Video', actionEn: 'Make a video', hintEn: 'Playable .mp4',
  },
  // issue #44 已落地：docx / xlsx 能真实生成、验收并下载，这里随之开放
  docx: {
    label: '文档', action: '写文档', hint: '可下载的 .docx', ready: true,
    labelEn: 'Doc', actionEn: 'Write a doc', hintEn: 'Downloadable .docx',
  },
  xlsx: {
    label: '表格', action: '做表格', hint: '可下载的 .xlsx', ready: true,
    labelEn: 'Sheet', actionEn: 'Make a sheet', hintEn: 'Downloadable .xlsx',
  },
};

/** 模板名的当前语言版本（英文缺失时回退中文，老模板不会变成空白）。 */
export const templateName = (template: Template, lang: 'zh' | 'en'): string =>
  lang === 'en' && template.nameEn ? template.nameEn : template.name;

export const templateDesc = (template: Template, lang: 'zh' | 'en'): string =>
  lang === 'en' && template.descEn ? template.descEn : template.desc;

const COMMON_SITE = `
通用要求：
- 纯静态站点，产物放在 dist/（入口 dist/index.html），所有资源用相对路径，不依赖外部 CDN；图片用 CSS/SVG 绘制或纯色占位，不要盗用网图。
- 桌面 1440 与手机 390 都要好看：手机下单列、无横向滚动，字号 ≥ 14px，按钮可点区域 ≥ 40px。
- 中文排版：字体用系统中文字体栈，正文行高 1.7，标题字重 600–700。
- 动效克制：只用 transform/opacity，尊重 prefers-reduced-motion。
- 文案全部按我给的变量重写成自然的中文，不要留英文占位或 Lorem ipsum。`;

const COMMON_SLIDES = `
通用要求：
- 交付一个真实的 PowerPoint 文件（.pptx，16:9），不是网页：每页标题 + 2~5 条要点；有数据时用表格或图表，不要整页塞满文字。
- 中文字体用 Noto Sans CJK SC；文案按我给的变量写成正式、简洁的中文，不要留英文占位。
- 「约 N 页」允许 ±1 页；版式最多调 1 轮，不要为了正好 N 页反复微调。
- 第一页是封面；总页数包含封面与结束页。`;

// issue #79：和 worker/src/agent/prompts.ts 的 VIDEO_SYSTEM_PROMPT 对齐——
// 720p、30fps、交付 dist/video.mp4、Noto Sans CJK SC、不联网取素材。
// 这里只写用户视角的「我要什么样的片子」，工程步骤由系统提示词负责，别在模板里重复发号施令。
const COMMON_VIDEO = `
通用要求：
- 交付一个真实的 mp4（H.264，30fps），放在 dist/video.mp4；网页动画、GIF 都不算。
- 分辨率只用 720p：竖屏 720×1280 或横屏 1280×720，按上面写明的画幅。
- 中文字体用 Noto Sans CJK SC，不要从网络加载字体、图片或音乐；画面里的图形元素全部用代码画。
- 所有动画由帧驱动：每幕的进出场都要有明确的起始帧和结束帧，不要在幕中间突然跳变。
- 结尾停住 0.3–0.5 秒再结束，别让最后一幕被切断。`;

// 3.21：网页游戏模板共用的要求（流程、帧率无关、触屏、合成音效、分步构建、自测）。
const COMMON_GAME = `
通用要求（网页游戏）：
- 纯静态单页，产物放在 dist/（入口 dist/index.html），相对路径，不依赖外部 CDN 或网络字体；画面、角色、特效全部用代码绘制（Canvas / SVG / WebGL），不用网图。需要库就用 npm 装好打包进 dist。
- 完整的游戏流程：开始界面（游戏名、一句玩法、操作说明、开始按钮）→ 游戏中（HUD：分数 / 生命 / 进度）→ 暂停（Esc 或 P，失焦自动暂停）→ 结算（本局成绩、最高分、再来一局）。最高分存 localStorage。
- 主循环用 requestAnimationFrame + 帧间隔 dt 计算，速度与刷新率无关；dt 上限 50ms，切回标签页时不会瞬移。
- 桌面键盘 + 手机触屏都能玩：手机上有虚拟摇杆或按钮，画面按屏幕自适应、不出现滚动条；横竖屏都不变形。
- 音效用 Web Audio 现场合成（不加载音频文件），右上角有静音开关，首次点击后才发声。
- 难度循序渐进：前 30 秒让新手能上手，之后逐步加压；每局 2–5 分钟。
- 尊重 prefers-reduced-motion：关掉屏幕震动和闪屏。
- 分步做：先做出能玩的最小版本（能开始、能操作、能结束）并构建进 dist，之后每加一块功能就重新构建一次，避免做到一半时间用完却什么都交不出。
- 交付前自己实际玩一遍：开始、操作、得分、失败、重开都要能走通，控制台没有报错。`;

export const TEMPLATES: Template[] = [
  // ---- 3.21 网页游戏（fcloud 自己做的成品当演示；玩法是社区里 AI 最常做的几类，设计全部原创） ----
  {
    id: 'game-sky-courier', kind: 'game', name: '云海信使', desc: '3D 飞行：黄昏云海里开纸飞机穿圆环、躲浮空岛', nameEn: 'Cloud Courier', descEn: '3D flight: steer a paper plane through rings among floating islands at dusk',
    palette: ['#2a1838', '#f08a4b', '#ffd27a', '#fff4e6'], layout: 'hero', image: '/templates/game-sky-courier.webp',
    demoUrl: '/templates/game-sky-courier/',
    prompt: `帮我做一个 3D 飞行网页游戏《[游戏名，例如 云海信使]》。

玩法：玩家驾驶一架纸飞机，在黄昏的云海与浮空岛之间穿梭送信。每局 3 分钟，穿过发光的圆环得分并加时，撞到岛屿或掉进云海下方就损失一颗心（共 3 颗）。
- 关卡：程序生成的浮空岛群（低多边形、顶上有草和小灯塔），圆环沿一条蜿蜒航线排开；越往后圆环越小、航线越陡。
- 飞行手感：W/S 或 ↑/↓ 俯仰，A/D 或 ←/→ 转向（自动侧倾），空格加速（加速条会耗尽并缓慢恢复）；飞机有惯性和平滑的镜头跟随（第三人称，转弯时镜头轻微滞后）。手机上左半屏拖动控制方向，右下角按住加速。
- 连续穿环有连击倍数（×2 / ×3），HUD 显示分数、剩余时间、心、连击；屏幕边缘有指向下一个圆环的箭头。
- 收集品：偶尔出现的「信封」额外加分。

视觉：用 three.js（npm 安装打包），暖橙到深紫的黄昏天空渐变、体积感的云层（多层半透明平面或粒子即可）、雾效让远处岛屿变淡；飞机后面有一条渐隐的拖尾。整体低多边形 + 柔和光照，帧率优先，在普通笔记本上保持 60fps（控制面数，岛屿合并几何体）。${COMMON_GAME}`,
  },
  {
    id: 'game-neon-survivor', kind: 'game', name: '霓虹幸存者', desc: '割草生存：自动攻击、升级三选一、同屏数百个怪', nameEn: 'Neon Survivor', descEn: 'Survivor-like: auto-attacks, pick-one-of-three upgrades, hundreds of enemies',
    palette: ['#070a14', '#0f1830', '#2ef2e0', '#ff4fd8'], layout: 'grid', image: '/templates/game-neon-survivor.webp',
    demoUrl: '/templates/game-neon-survivor/',
    prompt: `帮我做一个俯视角割草生存网页游戏《[游戏名，例如 霓虹幸存者]》。

玩法：玩家在霓虹城市的广场里坚持 5 分钟。只需要移动，武器自动攻击；怪物从屏幕外成群涌来，越来越多、越来越硬。
- 移动：WASD / 方向键；手机上任意位置按下出现虚拟摇杆。
- 武器（自动开火）：初始是朝最近敌人发射的能量弹；升级后可解锁环绕光刃、范围脉冲、追踪飞弹、穿透激光，每种最多 5 级。
- 成长：敌人掉落经验晶体，靠近自动吸附；升级时暂停并弹出「三选一」卡片（新武器 / 武器升级 / 被动：移速、拾取范围、生命恢复、冷却缩减），键盘 1/2/3 或点击选择。
- 敌人：至少 4 种（慢而肉的、快而脆的、远程吐弹的、会分裂的），每分钟出一个精英，第 5 分钟出 Boss；同屏数百个敌人也要流畅（对象池 + 空间网格做碰撞）。
- 受伤有短暂无敌帧和红色闪边；HUD：生命条、经验条与等级、计时、击杀数。结算显示存活时间、击杀数、选过的升级。

视觉：Canvas 2D，深蓝黑地面上的霓虹网格，角色与敌人用发光的几何形状（描边 + shadowBlur 辉光），子弹有拖尾，击杀时迸出粒子；镜头跟随玩家，地图无限平铺。${COMMON_GAME}`,
  },
  {
    id: 'game-star-defense', kind: 'game', name: '星环防线', desc: '竖版射击：9 波编队、3 个多阶段 Boss、擦弹加分', nameEn: 'Star Ring Defense', descEn: 'Vertical shooter: 9 waves, 3 multi-phase bosses, graze scoring',
    palette: ['#05060f', '#141a3a', '#7c5cff', '#e8ecff'], layout: 'film', image: '/templates/game-star-defense.webp',
    demoUrl: '/templates/game-star-defense/',
    prompt: `帮我做一个竖版太空射击网页游戏《[游戏名，例如 星环防线]》。

玩法：玩家驾驶战机守护星环空间站，抵挡 9 波敌军，每 3 波一个 Boss。
- 操作：方向键 / WASD 移动，自动连射；空格释放清屏炸弹（每局 2 颗）；Shift 按住进入精确移动（变慢并显示判定点）。手机上手指拖动战机（战机在手指上方一点，不被遮挡），双击放炸弹。
- 敌人编队：直线俯冲、正弦蛇形、环绕包抄、停住扇形射击的炮台；子弹要有清晰的颜色和形状，玩家判定点小于机身。
- Boss：三个不同的 Boss，各有 2–3 个阶段（血量过半换弹幕），有血条和入场提示。
- 道具：火力升级（单发 → 双发 → 散射 → 激光，最多 4 级，中弹掉一级）、护盾、炸弹补给。
- 分数：击坠得分，擦弹（子弹擦身而过）额外加分并累积倍率。HUD：分数、倍率、生命（3 条）、炸弹、波次。

视觉：Canvas 2D，深空背景三层视差星空 + 缓慢漂过的星云；战机与敌机用几何造型 + 发光描边，爆炸是粒子 + 冲击波圆环 + 轻微屏幕震动；Boss 出场时背景变暗、警告条滚动。${COMMON_GAME}`,
  },
  {
    id: 'game-mushroom-td', kind: 'game', name: '蘑菇森林保卫战', desc: '塔防：4 种塔各 3 级、12 波、绘本画风', nameEn: 'Mushroom Forest Defense', descEn: 'Tower defense: 4 towers with 3 levels each, 12 waves, storybook art',
    palette: ['#cfe3a6', '#f6efd9', '#d9773a', '#3b2a1f'], layout: 'split', image: '/templates/game-mushroom-td.webp',
    demoUrl: '/templates/game-mushroom-td/',
    prompt: `帮我做一个塔防网页游戏《[游戏名，例如 蘑菇森林保卫战]》。

玩法：一条蜿蜒的林间小路穿过地图，小怪沿路走向村庄；玩家在路边空地造塔阻挡，共 12 波，漏掉的怪会扣村庄生命（20 点）。
- 塔（至少 4 种，各 3 级，可升级和出售返还 70%）：单体快速的弓箭塔、范围溅射的炮塔、减速的冰霜塔、对一条直线造成伤害的雷电塔。选中塔时显示射程圈和升级花费。
- 敌人：普通、快速、重甲（物理减伤）、飞行（无视地形，只有部分塔能打）、Boss（最后一波）；每种有血条。
- 经济：击杀得金币，每波开始前可以「提前召唤」拿额外金币；下一波的敌人构成提前预告。
- 操作：鼠标 / 触屏点击空地弹出造塔菜单，点击塔弹出升级 / 出售；可 1× / 2× 倍速，空格暂停。手机上菜单按钮至少 44px。
- 结算：通关显示星级（按剩余生命 3/2/1 星），失败显示坚持到第几波。

视觉：Canvas 2D 俯视角，温暖的手绘绘本风——草地有斑驳的色块和小花，小路是土黄色带边缘，塔和怪物用圆润的几何造型（蘑菇屋、木塔、小史莱姆、小蝙蝠）；投射物有轨迹，命中有数字飘字。${COMMON_GAME}`,
  },
  // ---- VibeFather 免费模板（置顶 8 个；CC BY-NC 4.0，中文重写 + 代码重绘素材） ----
  {
    id: 'perfume-product-page', kind: 'site', name: '香水单品页', desc: '腮红与琥珀的香氛页：香调金字塔、尺寸选择、体验装', nameEn: 'Perfume Product Page', descEn: 'Blush and amber fragrance page: scent pyramid, sizes, discovery set',
    palette: ['#f7e4e0', '#fdf8f5', '#c9863b', '#4a3833'], layout: 'hero', image: '/templates/perfume-product-page.webp',
    demoUrl: '/templates/perfume-product-page/',
    prompt: `帮我做一个香水单品官网（单页）。

品牌：[品牌]
香水名：[香水名]
一句香调描述：[例如 琥珀与鸢尾，靠近才闻得到]
10ml 价格：[10ml 价格]
50ml 价格：[50ml 价格]
100ml 价格：[100ml 价格]
三支体验装价格：[体验装价格]

视觉方向：腮红粉与琥珀金的柔感编辑风，像一本香水杂志的跨页。所有画面都用 CSS/SVG 画，不要外链图片。
色板：背景 #F7E4E0，浅底 #FDF8F5，深一档 #EFCFC9，主强调 #C9863B，浅金 #E0B273，次强调 #9C7F96，正文 #4A3833，次要文字 #A98F88。不要纯黑、不要霓虹、不要玻璃拟态。
字体：标题用衬线系统字体栈（"Songti SC", "Noto Serif CJK SC", Georgia, serif），斜体用在香水名；正文用无衬线系统栈；小标签 11–12px、大写、字距 0.18em。
圆角：按钮和标签用 999px 胶囊，面板 / 图片 18px；页面里没有直角卡片。

页面结构：
1. 顶栏 64px：左侧衬线品牌字标；右侧四个锚点（香调 / 前中后调 / 怎么喷 / 谁在用）+ 琥珀色胶囊「买一瓶」。滚动 80px 后加 85% 浅底、模糊和一条浅粉细线。
2. 首屏左右分栏：左侧小标签、香水名（超大衬线斜体，clamp 4rem–7rem）、一句香调描述、两段短文案、两个按钮；右侧用 CSS 画一瓶琥珀色香水：矩形玻璃瓶身用多层 linear-gradient 做玻璃高光与琥珀透光，深琥珀瓶盖，空白米色标签，放在用 radial/conic-gradient 画出的粉绸褶皱上。瓶子随滚动轻微视差（0.06），加载时从 1.03 缓慢回到 1。
3. 情绪条：一行三张 CSS 画的静物小卡（粉绸、琥珀树脂、鸢尾花），同一暖调，配 12px 说明。
4. 香调金字塔：inline SVG 画一个三角，分三层（前调 / 中调 / 后调），颜色从粉到琥珀；滚动到视口 40% 时三层依次从左向右展开（scaleX 0→1，900ms），每层旁的 2 个香材胶囊随后滑入，并用 1px 金线连到对应层；左侧三句诗性说明随激活层变亮。
5. 怎么喷：两条细线隔开的建议，衬线 22px + 无衬线 14px 解释。
6. 选规格：三枚胶囊（10ml / 50ml / 100ml，分别显示 [10ml 价格] / [50ml 价格] / [100ml 价格]），点击切换价格（衬线 32px，300ms 交叉淡化）；「加入购物袋（演示）」点击后就地显示一行小字「演示按钮，没有结账」。旁边一张 1:1 瓶盖特写（CSS 画）和一张体验装卡片（三支小瓶 + [体验装价格]），同样有演示提示。
7. 用户评价：三条衬线斜体短评，细线分隔，署名用小号无衬线；标注「示例评价」。
8. 页脚：品牌字标 + 一句「虚构品牌，文案与价格均为示例」。

动效只用 transform/opacity，尊重 prefers-reduced-motion。文案全部按变量写成自然中文，不要留英文占位。
（版式参考 VibeFather 免费模板 Perfume Product Page，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: 'sushi-omakase-restaurant-website', kind: 'site', name: '寿司 Omakase', desc: '暗色静谧的板前寿司：当季八贯、主厨故事、选座预订', nameEn: 'Sushi Omakase', descEn: 'Quiet, dark omakase counter: seasonal eight pieces, chef story, seat booking',
    palette: ['#0d0b09', '#171310', '#c8873a', '#ede6db'], layout: 'hero', image: '/templates/sushi-omakase-restaurant-website.webp',
    demoUrl: '/templates/sushi-omakase-restaurant-website/',
    prompt: `帮我做一个高端板前寿司（omakase）的预约型官网（单页）。

店名：[店名]
城市与地址：[城市、地址]
座位数：[座位数]
主厨：[主厨名]
人均价格：[人均价格]

视觉方向：漆器黑 + 雪松木 + 一点琥珀金的「安静的奢侈」。克制、留白、只用细线与光线分隔；不要大圆角卡片、不要发光渐变、不要插画人物。所有食物画面都用 CSS/SVG 画，不要外链照片。
色板：页面底 #0D0B09（带暖棕的近黑，不要纯黑），实底 #171310，细线 #6B4A2F（45% 透明），木色 #A9805B，唯一强调 #C8873A，悬停 #E3A85C，正文 #EDE6DB，次要文字 #9A8F83。
字体：标题用衬线系统栈（"Songti SC", "Noto Serif CJK SC", Georgia, serif），正文用无衬线系统栈；小标签 12px、大写、字距 0.18em。圆角几乎为 0：控件 2px，图片 0。

页面结构：
1. 顶栏 72px：品牌字标（衬线，字距略宽）+ 四个锚点（本店 / 当季 / 主厨 / 到店）+ 细线「预订」。滚动 80px 后加深色实底、模糊和雪松细线。
2. 首屏满屏：整屏用炭黑到透明的斜向遮罩，背景用 CSS 画出深色木台和一束从左上打下的暖光；画面下方放两贯用 CSS/SVG 画的握寿司（醋饭椭圆 + 金枪鱼/白身鱼切片，带少量高光），位置偏右。文字在左下：小标签「[座位数] 席的板前」、超大衬线标题（例如「八席。一季一味。」）、一段 46 字以内的介绍、两个链接。加载时背景从 1.06 缓到 1，文字逐行上浮 120ms。
3. 本店：左文右「景」——右侧用 CSS 画一条木质吧台、两盏低灯和墙面，向视口右缘出血；左侧标题「安静才是奢侈」+ 两段短文 + 一组小数据（座位数 / 每晚两轮 / 主厨年资）。
4. 当季：标题「八贯，一贯一贯地上」。左侧一条 sticky 竖向进度线 + 8 个小方块刻度；右侧 8 道菜纵向排列（编号、衬线菜名、一句说明），滚动到视口 25% 时淡入上移 28px；最接近视口 40% 的刻度变琥珀色，已经过的刻度保持 50% 琥珀。每道菜右边配一个用 CSS/SVG 画的小型食材/寿司示意。
5. 主厨：镜像布局，左侧用 CSS 画一双手捏寿司的剪影（抽象几何即可），右侧标题「[主厨] 捏每一贯」+ 两段经历 + 一句衬线引文。
6. 预订：标题「选一个吧台座位」。左侧说明两轮时间（17:30 / 20:00）、[人均价格]、提前 72 小时可取消；右侧三步：日期胶囊（未来 5 天，横向可滚）、两轮时间胶囊、按 [座位数] 生成 44px 座位方块（默认 8 个，一排 4 个换行；已占用显示为暗木色且不可点）。选中座位后，下方淡入一张确认卡：日期、时间、座位号、人数、价格。纯前端状态，不提交后端。
7. 到店：三列信息（地址 / 营业时间 / 联系邮箱），每列一个细线图标；下面 3 条常开的小问答（不用手风琴）。
8. 页脚：雪松细线 + 品牌字标 + 一句「[座位数] 席，只做当季」+ 锚点。全部文案按变量写，不要留英文占位。
（版式参考 VibeFather 免费模板 Sushi Omakase Restaurant Website，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: '3d-photo-gallery', kind: 'site', name: '3D 摄影走廊', desc: '无尽走廊里的 24 幅老照片：四间展厅、索引、灯箱', nameEn: '3D Photo Gallery', descEn: '24 vintage photos in an endless corridor: four rooms, index, lightbox',
    palette: ['#0b0a09', '#15130f', '#c99a5b', '#ece4d6'], layout: 'grid', image: '/templates/3d-photo-gallery.webp',
    demoUrl: '/templates/3d-photo-gallery/',
    prompt: `帮我做一个沉浸式线上摄影展（单页）。

档案馆名：[档案馆名]
展览名：[展览名]
四间展厅名：[展厅 1]、[展厅 2]、[展厅 3]、[展厅 4]
藏品说明：[一句话，例如 1841–1900 年的早期摄影]

视觉方向：漆黑的走廊、装裱好的老照片、博物馆墙标式的排版。照片全部在浏览器里用 Canvas 程序化生成（棕褐/蓝晒色调的抽象风景与纹理，带颗粒），不要外链任何图片；不要人物、不要品牌。
色板：背景 #0B0A09，面板 #15130F，画框 #2A241D，主文字 #ECE4D6，次要 #8F877A，细线 rgba(236,228,214,0.14)，唯一强调 #C99A5B（进度、光标、激活编号）。
字体：标题用衬线系统栈（"Songti SC", "Noto Serif CJK SC", Georgia, serif），正文用无衬线系统栈，编号/标签用等宽系统栈；小标签 11px 大写、字距 0.16em。圆角 0，只有胶囊按钮例外。

实现方式：用 Canvas 2D + 透视投影做走廊，不要 three.js / WebGL。
- 24 幅作品，分 4 间展厅、每间 6 幅。每幅预生成一张 640×480 左右的 offscreen canvas（同一套棕褐/蓝晒色调与颗粒），宽高比略有差异。
- 相机只沿 z 前进：滚轮/拖拽/触摸滑动写入目标位置，当前值用阻尼追随（lambda≈5），松手后保留一点惯性。
- 每帧对每幅作品计算相对 z（用长度 L 取模，形成无限循环），按 f/z 做透视缩放与水平偏移，按深度排序后绘制画框、照片和墙标；近处清晰、远处更暗更小。
- 四间展厅的标题浮在走廊里（大号衬线斜体 + 等宽小字），随相对深度淡入淡出。
- 角落 HUD：左上品牌 + 展览名；顶部中间「当前展厅」滚动数字；右上「索引」「关于」；底部 140px 进度线 + 滚动提示（走够 6 个单位后永久淡出）。

页面元素：
1. 索引面板（右侧滑入，440px，移动端全宽）：四组作品列表，编号 + 标题 + 年份；点一行相机飞到那幅作品前。
2. 关于面板：同样从右侧滑入，一段档案馆介绍 + 一句版权说明。
3. 作品详情：点画面中的照片，相机 1.2s 飞到它面前；上下各一条 8vh 黑边，左侧文字栏（展厅/编号、衬线大标题、作者、年代、工艺、馆藏与授权），底部「看原图」。
4. 灯箱：全屏 96% 黑底，图片 contain，底部等宽说明；左右方向键切换 24 幅，Esc 关闭，点击图片 2 倍缩放（再点还原）。
5. 移动端：HUD 收窄到 18px 内边距，详情文字压在照片下方的渐变上；触摸左右滑动看，上下滑动走走廊。

动效只用 Canvas 每帧重绘和少量 opacity/transform；尊重 prefers-reduced-motion（关闭惯性与自动走动，相机改为 0.35s 交叉淡化，颗粒静止）。所有文字用中文，作品标题/作者/年代可以虚构但标注「示例藏品」。
（版式参考 VibeFather 免费模板 3D Photo Gallery，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: 'techno-club-night-event-page', kind: 'site', name: 'Techno 酸性之夜', desc: '酸性绿与电紫的 techno 之夜：合成试听、阵容、票务与入场须知', nameEn: 'Techno Acid Night', descEn: 'Acid green and electric violet techno night: synth preview, lineup, tickets, entry rules',
    palette: ['#080808', '#c6ff00', '#8b00ff', '#ffffff'], layout: 'hero', image: '/templates/techno-club-night-event-page.webp',
    demoUrl: '/templates/techno-club-night-event-page/',
    prompt: `帮我做一个虚构的 techno 周五夜店活动页（单页，不卖真票）。

活动名：[活动名]
场地与城市：[场地、城市]
时间：[例如 每周五 22:00–04:00]
阵容：[4 位虚构 DJ 名]

视觉方向：酸性海报。荧光酸绿 + 电紫 + 黑，巨大压缩字重标题，铬色圆环，像一张贴在地铁站的丝网印刷海报。所有图形用 CSS/SVG/Canvas 画，不要照片、不要真实艺人、不要品牌。
色板：酸绿 #C6FF00（大面积底色，黑字），电紫 #8B00FF（大面积底，白字），黑 #080808（海报底、酸绿上的字），白 #FFFFFF（紫/黑上的字），铬 #C5D0DB（只做装饰金属带，不放正文）。文字必须落在实底上，保证对比度。
字体：标题用超粗系统无衬线栈（"Arial Black", "Microsoft YaHei", sans-serif，字重 900、字距 -0.03em），正文/标签用等宽系统栈；正文 16px、行高 1.6，标题桌面 120–144px、手机 64–72px，分三行排。圆角：大块 0，控件 6px，装饰圆环 999px。

页面结构（左右分屏海报式）：
1. 首屏：左侧 45% 酸绿，右侧 55% 电紫，整块黑底。左侧顶部品牌 + 四个锚点；下面小标签（每周五 / 22:00–04:00 / 18+）、三行巨大标题（例如「让房间 / 找到 / 它的脉搏」）、一句介绍、两个按钮。右侧用 CSS 画一组交叉的铬色椭圆环与波形环（conic/linear-gradient + 旋转 + 遮罩），下面叠一个黑色播放面板。
2. 播放面板（重点）：不加载任何音频文件。用 Web Audio API 现场合成一段 132 BPM 的 8 秒循环（底鼓 + 低频锯齿波 + 轻噪声 hi-hat），默认暂停，用户点「播放 loop」才创建 AudioContext 并播放；旁边有音量滑块、时间进度、波形/频谱二选一。用 AnalyserNode 的数据驱动 Canvas 波形，暂停时波形拉平。明确写「合成试听，非真实曲目」。
3. 阵容：整块酸绿底黑字。四行大表格：巨大描边编号、时间标签、DJ 名、一句风格说明、一个用紫色几何图形画的「信号徽章」；行悬停整行右移 3px 并出下划线。
4. 场地：电紫底白字。左侧用 SVG 画一张简化平面图（入口 / 主舞池 / 饮水点 / 安静室 / 无障碍路线，5 个可点区域）；点一个区域，右侧说明卡切换名称、位置、提示。选中区域用酸绿填充 + 黑字。
5. 票务估算：黑底白字。三档票（早鸟 / 标准 / 现场）用酸绿、紫、铬三种色块；选中一档后右侧抽屉打开：数量 1–6 的步进器、单价、总计、一句「演示，不产生真实订单」。抽屉可关闭，焦点要回到触发按钮。
6. 入场须知：酸绿大色块 + 黑字，四条硬规则（18+、同意、禁止物品、闪光灯）；下面是 4 条可展开问答（原生 details 即可）。
7. 页脚：黑底，品牌、一句「虚构活动，无真实售票」、锚点。

动效：铬环只随播放缓慢旋转；波形只随真实音频数据变化；没有自动闪烁/频闪。全部尊重 prefers-reduced-motion（冻结装饰、波形显示稳定电平）。
（版式参考 VibeFather 免费模板 Techno Club Night Event Page，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: '3d-cathedral-light-tour', kind: 'site', name: '哥特教堂光之旅', desc: '第一人称走进哥特中殿，六个建筑站点随日光改变', nameEn: 'Gothic Cathedral Light Tour', descEn: 'First-person walk through a gothic nave, six stops shifting with daylight',
    palette: ['#12110f', '#1b1916', '#d8b26e', '#f2ece1'], layout: 'split', image: '/templates/3d-cathedral-light-tour.webp',
    demoUrl: '/templates/3d-cathedral-light-tour/',
    prompt: `帮我做一个第一人称的哥特教堂建筑导览（单页）。

品牌 / 项目名：[品牌]
建筑名：[建筑名]
建筑类型：[例如 哥特式主教座堂]
读者：[例如 对建筑感兴趣但没基础的人]

视觉方向：一座由代码绘制的哥特中殿，一天的光在石头上移动。全部用 Canvas 2D 透视绘制 + inline SVG，不要 three.js、不要贴图、不要照片、不要人物。
色板：背景与最深阴影 #12110F，面板 #1B1916，主文字 #F2ECE1，石材 #B8AA93，次要文字 #A69B8B，唯一操作强调 #D8B26E（激活站点、滑块、按钮、光线），彩窗四色 #A83B4B / #3D628E / #4C8078 / #D9A44A（只用于玻璃与地面投影）。
字体：标题用衬线系统栈（"Songti SC", "Noto Serif CJK SC", Georgia, serif），正文用无衬线系统栈，编号/时间/尺寸用等宽系统栈；正文 16–17px，行高 1.65。圆角：按钮 2px，说明卡 6px，大区块 0。

实现：
- 滚动壳 500vh，里面 sticky 一个 100vh 的舞台；Canvas 全屏铺底，左侧加一层从左到右的黑到透明渐变保证文字可读。
- 用 Canvas 2D 画一个可前进的中殿：地面透视网格、两侧成排的束柱、尖拱连拱、肋拱顶、尽头的彩色柳叶窗。所有几何用多边形/路径 + 透视缩放，按 z 排序绘制；不要追求真实 3D 引擎。
- 把滚动进度 0 / 0.2 / 0.4 / 0.6 / 0.8 / 1 映射到 6 个相机站点（例如 门槛 → 中殿 → 束柱 → 拱顶 → 柳叶窗 → 地面光斑），插值相机位置与朝向，不要用定时器漂移；不劫持滚轮、不做滚动吸附。
- 每站左侧一个说明卡：编号、衬线标题、两段短说明、一个「继续」按钮（滚到下一站）；卡片随站点切换淡入上移。
- 顶部固定导航：品牌、建筑类型小标、锚点（导览 / 光 / 笔记）。底部一条 140px 进度线 + 当前站点编号。

页面其他区块：
1. 光研究：一个时间滑块 06:00–20:00（15 分钟步进）+ 三个预设（清晨 / 正午 / 黄昏）。同一个时间值同时改变天空色、彩窗亮度、地面彩色投影多边形和右侧 SVG 剖面图的阳光角度；数字立即更新，视觉变化 180ms 过渡。滑块和剖面图并排，不放进玻璃卡片。
2. 建筑笔记：六行（束柱 / 尖拱 / 肋拱 / 柳叶窗 / 侧廊 / 地坪），每行：编号、术语 + 一个示例尺寸、两句解释、「回到导览」按钮。滚动到对应站点时高亮。
3. 收尾：「沿着一条光，读完整个房间」+ 重新开始按钮（时间回到 16:30、视角复位）。
4. 页脚：品牌、建筑名、一句「虚构建筑，尺寸为示例」。

动效只做 160–220ms 的 opacity / 最多 6px 位移；Canvas 只在滚动或滑块变化时重绘。prefers-reduced-motion 时关闭入场动画与尘埃，滚动直接切换六个离散视角。文案按变量写成自然中文。
（版式参考 VibeFather 免费模板 3D Cathedral Light Tour，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: 'snow-globe-toy', kind: 'site', name: '雪景球玩具', desc: '拖拽摇晃的雪景球：三座小世界、黄铜铭牌留言', nameEn: 'Snow Globe Toy', descEn: 'A drag-to-shake snow globe: three tiny worlds and a brass nameplate',
    palette: ['#0b1917', '#132b26', '#d2a85f', '#f3efe3'], layout: 'split', image: '/templates/snow-globe-toy.webp',
    demoUrl: '/templates/snow-globe-toy/',
    prompt: `帮我做一个可以在浏览器里摇的雪景球玩具（单页）。

品牌：[品牌]
系列名：[系列名]
主标题：[例如 摇出一点小奇迹]
三座小世界：[世界 1]、[世界 2]、[世界 3]

视觉方向：深松绿房间里的一件手工摆件。玻璃球、胡桃木底座、黄铜铭牌；安静、触感、精确。不要照片、不要生成的位图；球体、底座、三座小世界全部用 CSS/SVG/Canvas 画，不引 three.js。
色板：房间底 #0B1917，实底 #132B26，抬升面 #1B3932，细线 #315047，主文字/雪 #F3EFE3，次要 #B8C8BE，黄铜 #D2A85F，胡桃木 #5C3828，冰蓝 #C4E7E9，暖窗 #F2C477，暗红 #9A4A44（只做灯塔条纹与门）。
字体：标题/小世界名用衬线系统栈（"Songti SC", "Noto Serif CJK SC", Georgia, serif），正文/控件用无衬线系统栈；圆角：舞台与工作台 18px，弹窗 12px，按钮 10px，场景选择 8px。

布局（桌面三栏）：左栏介绍（系列名小标、超大 H1、一段玩法说明、三行编号提示），中间是舞台（至少 560px 高，深色径向渐变，球体占约 88% 高），右栏是工作台。手机：压缩介绍 → 340px 舞台 → 工作台依次排列，可纵向滚动。

球体实现：
- 一个圆形的「玻璃球」容器：radial-gradient 做玻璃厚度与高光，边缘 1px 冰蓝描边，内部放当前小世界，外面叠一层被球体裁剪的 Canvas 雪粒子。
- 三座小世界都用 CSS/SVG 搭出不同轮廓：木屋（坡屋顶、暖窗、烟囱）、礁石灯塔（条纹塔身、旋转光束、浪花）、小城（高低楼块、窗点、路灯）。切换时 240ms 交叉淡化 + 0.97→1 缩放，玻璃和底座不动。
- 底座：胡桃木渐变圆台 + 黄铜环 + 正面铭牌（用 canvas 或 DOM 文本显示留言，最多 28 字）。
- 拖拽球体时按指针位移倾斜（最多 ±18°），松手用阻尼弹簧回正；拖拽速度传给雪粒子。雪粒子用 Canvas：约 220 片，重力 + 轻微横向扰动 + 球内壁碰撞，4–8 秒落定。
- 「摇一摇」按钮：1.1 秒内给三次递减的冲量，按钮文字临时变「正在摇…」；「让雪落下」立即给粒子一个向下的速度。键盘聚焦球体时按 S 也能摇。

工作台：
- 「选择世界」三个 64px 的选择按钮，每个一枚 inline SVG 缩略图 + 名称 + 类型小字；选中态用 2px 黄铜描边 + 抬升底色 + 勾选图标（不只靠颜色）。
- 「底座留言」输入框，初始值「愿你今晚好梦」，实时写进铭牌；超出 28 字截断并显示计数。
- 「怎么玩」按钮打开对话框：三步（摇一摇 / 换世界 / 留言），Esc 关闭、焦点陷阱、关闭后焦点回到按钮。
- 页脚一行：「虚构的雪景球，所有画面由代码绘制」。

动效：按钮/输入 120–160ms 颜色变化；场景切换 240ms；尊重 prefers-reduced-motion（关闭自动飘雪、光束旋转与弹簧回正，只保留颜色变化）。
（版式参考 VibeFather 免费模板 Snow Globe Toy，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: 'hot-air-balloon-rides-website', kind: 'site', name: '黎明热气球', desc: '黎明热气球：飞行时间线、套餐、礼券与预约表单', nameEn: 'Dawn Balloon Rides', descEn: 'Dawn hot-air balloon rides: flight timeline, packages, gift cards, booking form',
    palette: ['#ffc9b3', '#fff9f3', '#ee8a63', '#46365b'], layout: 'hero', image: '/templates/hot-air-balloon-rides-website.webp',
    demoUrl: '/templates/hot-air-balloon-rides-website/',
    prompt: `帮我做一个热气球黎明飞行的预约型官网（单页）。

品牌：[品牌]
飞行地区：[地区]
每篮最多人数：[人数]
共享飞行价格：[价格]
礼券价格：[礼券价格]

视觉方向：黎明前 20 分钟的桃粉到淡紫天空，轻、软、有一点点诗。所有画面用 CSS/SVG 画（天空渐变、云、山脊、热气球、草地），不要外链照片；气球不印任何真实品牌。
色板：Dawn Peach #FFC9B3 渐变顶部，Dawn Lilac #C9A8E0 渐变底部，Sky Cream #FFF9F3 页面底/卡片，Dusk Plum #46365B 标题/正文/细线，Apricot #EE8A63 主按钮/焦点/气球纹样，Morning Gold #F2C94C 点缀（时间、星星、礼券丝带）。
字体：标题用衬线系统栈（"Songti SC", "Noto Serif CJK SC", Georgia, serif），正文/UI 用无衬线系统栈；正文行高 1.8。圆角：卡片/画框 24px，按钮/胶囊 999px，输入框 12px。

页面结构：
1. 顶栏 80px 绝对定位在首屏上：左侧衬线品牌字标，中间四个锚点（飞行 / 套餐 / 天气 / 礼券），右侧杏色胶囊「预约一次飞行」；滚动 24px 后加半透明奶油底、模糊和一条紫色细线；手机折成菜单抽屉。
2. 首屏满屏：固定的一层超大桃粉→淡紫渐变（32s 缓慢漂移背景位置），上面用 CSS/SVG 画 4–5 只大小不一的热气球（球体用 radial-gradient、吊篮用小方块、绳索用细线），两只小幅上下浮动。底部用山脊/雾带的 SVG 过渡到页面底色。左下角文字块：小标「[地区] 的黎明飞行」、两行大标题（例如「在太阳之前 / 慢慢升空」）、一段说明、两个按钮、一枚今日风向小卡。
3. 飞行时间线：一条 1px 紫色横线贯穿四步（05:30 集合 / 05:50 充气 / 06:20 升空 / 07:10 落地举杯），每步上方一个 CSS 画的小图、时间用金色小字；滚动进入时横线从左画到右，四步 100ms 错开上浮。
4. 套餐：三张奶油卡片（共享黎明 / 双人私篮 / 山谷探索），中间一张上移 16px、淡紫描边 +「最多人选择」丝带；每张写价格、时长、包含项和「选这个」按钮，点了滚到表单并预选套餐。
5. 礼券：一张整体旋转 -1° 的分栏卡，左侧用 CSS 画气球与地平线，上面一条金色丝带写「送一场日出」；右侧写 [礼券价格]、可打印、全年可用，一个「选礼券」按钮。
6. 天气说明：标题「什么样的早晨适合飞」。四张卡 + 四个手绘线性 SVG 图标（风、干燥、能见度、云底），每张一句人话；底部小字「示例条件，起飞前一夜会电话确认」。
7. 预约表单：标题「预约一个飞行早晨」。表单上方显示已选套餐/礼券的胶囊（可移除）；字段：姓名、邮箱、人数步进器（1–[人数]）、月份胶囊（4–10 月，可多选，最多 3 个）、晨次（首缕光 / 日出后）。提交后存 localStorage，显示一张确认卡（不真正发送）。
8. 问答：4 条手风琴（穿什么 / 儿童 / 天气取消 / 取消政策）。
9. 页脚：渐变收向淡紫，品牌、地址、一句「演示站的预约只存在浏览器里」、锚点。

动效只用 transform/opacity，尊重 prefers-reduced-motion（渐变静止、气球不浮动、滚动揭示改为直接显示）。
（版式参考 VibeFather 免费模板 Hot Air Balloon Rides Website，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  {
    id: 'y2k-chrome-fashion-drop-page', kind: 'site', name: 'Y2K 铬色发售', desc: '液态金属字标与倒计时：限量四款、尺码、等待名单', nameEn: 'Y2K Chrome Drop', descEn: 'Liquid-metal wordmark and countdown: four limited pieces, sizes, waitlist',
    palette: ['#07060d', '#160b36', '#27f2ff', '#f2f5fc'], layout: 'hero', image: '/templates/y2k-chrome-fashion-drop-page.webp',
    demoUrl: '/templates/y2k-chrome-fashion-drop-page/',
    prompt: `帮我做一个 Y2K 风格的限量服装发售页（单页，纯前端演示）。

品牌：[品牌]
本季发售名：[发售名]
发售时间：[例如 本周五 17:00]
每款件数：[件数]
所在地：[所在地]

视觉方向：黑底上的液态铬字标 + 青/粉/淡紫光晕 + 贴纸拼贴。响亮、光滑、有点拽；所有服装与装饰都用 CSS/SVG/Canvas 画，不要外链照片、不要真实品牌。
色板：Void #07060D 页面底，Ultraviolet #160B36 详情/规则底，Electric Cyan #27F2FF、Hot Pink #FF2FB3、Lilac #B79CFF、Acid Yellow #E8FF3A（只做小面积贴纸），Chrome Light #F2F5FC 主文字，Steel #A9B0C6 次要文字。全息渐变 = cyan → lilac → pink → acid。
字体：标题/字标用超粗系统无衬线栈（"Arial Black", "Microsoft YaHei", sans-serif，字重 900），正文用无衬线系统栈，倒计时/价格/尺码/标签用等宽系统栈；标签 12px 大写、字距 0.08em。圆角：按钮/胶囊 999px，商品卡 28px，输入框 16px。

页面结构：
1. 浮动胶囊顶栏（距顶 16px，居中，最大 1120px，高 56px）：左侧青色像素星 + 品牌；中间四个锚点（单品 / 尺码 / 造型 / 规则）；右侧等宽倒计时（天:时:分:秒）+ 全息「加入」按钮。滚动 80px 后缩到 48px；手机只留品牌 + 加入。
2. 首屏：满屏黑底，上面三层径向光晕（青在左上、粉在右下、淡紫在中上，18s 缓慢漂移）+ 下半部一条淡紫透视地板网格。中间是液态铬字标：用多层 text-shadow / background-clip:text 的全息渐变 + 轻微斜切做出金属挤出感，指针移动时按 ±0.14 rad 倾斜，触屏用 sin 缓慢摆动。字标下是本季发售名、一句「四款，每款 [件数] 件，卖完不补」、四枚倒计时胶囊（天/时/分/秒，数字变化时从 -12px 滑入）。周围散落 4–6 枚像素星与贴纸（CSS 画，悬停弹一下）。
3. 走马灯条：全息底、黑字、旋转 -1.5°，内容循环「发售名 · 1 OF [件数] · 不补货 · 周五 17:00 · 上一季 4 分 12 秒售罄」；28s 线性滚动，悬停暂停，reduced-motion 静止。
4. 单品轮播：标题「四款。一批。不补货。」四张 3:4 卡片（用 CSS 画外套/裙/包/帽的抽象剪影，青粉轮廓光），每张有贴纸、名称、等宽价格、一句面料说明、库存行（青点「有货」/ 粉点「仅剩 2 件」）。支持鼠标拖拽横滚、箭头按钮、scroll-snap；卡片随指针 ±6° 倾斜并有全息扫光。
5. 单品详情 + 尺码：紫外底。左侧大图放在带标题栏的胶囊窗口里（标题栏写商品 slug + .view），下方四张 64px 缩略图切换商品；右侧等宽「PIECE 0X / 04」、商品名、价格、描述、四条规格、尺码胶囊（XS–XL，缺货划掉），选中后弹出 1.08 倍再回弹；底部「加入等待名单」滚到表单。切换商品时图片 240ms 交叉淡化、文字 12px 滑动。
6. 造型条：横排四块（两块 CSS 服装场景、一块青色色块 + 线框地球 + 等宽注解、一块粉色色块 + 像素星），桌面 560px 高、手机 420px 高，横向滚动。
7. 等待名单：全息渐变底 + 黑色像素星。左侧大标题「在倒计时归零前排上队」+ 一句「已有 3482 人在你前面」；右侧一个 480px 的黑色胶囊窗口，顶部标题栏 join_the_line，里面显示已选单品缩略图、名称、尺码、价格；填邮箱、勾选「我知道这是演示」，提交后生成一张带队列号（例如 #3483）和发售时间的票据，存 localStorage，票据从 -24px 落下 + 轻微旋转 + 像素星爆开（reduced-motion 不爆）。
8. 规则：紫外底，左侧标题 + 线框地球，右侧 4 条手风琴（何时开售 / 能否多买 / 尺码 / 取货），首条默认展开，按钮有 aria-expanded。
9. 页脚：顶部一条全息细线，超大字标用描边空心（-webkit-text-stroke 1.5px 铬色，透明填充）铺满宽度；下面三列（工作室地址 / 联系邮箱纯文本 / 取货时间）+ 一句「演示站，不产生真实订单」。

动效只用 transform/opacity/背景位置；尊重 prefers-reduced-motion（字标静止、走马灯静止、数字直接切换、光晕不漂移）。
（版式参考 VibeFather 免费模板 Y2K Chrome Fashion Drop Page，CC BY-NC 4.0（https://creativecommons.org/licenses/by-nc/4.0/）；已改写为中文并用代码重绘素材。）${COMMON_SITE}`,
  },
  // ---------------- 网页 ----------------
  {
    id: 'cafe-warm', kind: 'site', style: 'warm-editorial', name: '街角咖啡馆', desc: '门店故事、菜单、营业时间与到店路线', nameEn: 'Corner Cafe', descEn: 'Store story, menu, opening hours, and directions',
    palette: ['#f4f3ee', '#eeede6', '#c96442', '#191817'], layout: 'hero', image: '/templates/cafe-warm.webp',
    prompt: `帮我做一个咖啡馆的介绍网站。

店名：[店名]
城市 / 地址：[地址]
招牌饮品：[2–3 个招牌]
营业时间：[营业时间]

页面结构（单页，顶部导航锚点跳转）：
1. 首屏：店名用大号衬线字 + 一句有温度的标语 +「看菜单」「到店路线」两个按钮；右侧用 CSS 画一杯咖啡和升起的蒸汽（缓慢飘动）。
2. 我们的故事：三段短文（豆子从哪来、怎么烘焙、店里的空间），配一条手绘感时间线。
3. 菜单：「咖啡 / 茶饮 / 甜点」页签切换；每项名称、一句风味描述、价格，招牌项加「店长推荐」。
4. 营业时间与位置：今天那一行高亮；地址卡片 +「复制地址」按钮（复制后提示）。
5. 深色反色区块：一句顾客留言作为大号引文。
6. 页脚。${COMMON_SITE}`,
  },
  {
    id: 'saas-swiss', kind: 'site', style: 'swiss-minimal', name: 'SaaS 产品官网', desc: '卖点、产品界面、功能网格、价格方案、FAQ', nameEn: 'SaaS Product Site', descEn: 'Value props, product UI, feature grid, pricing, FAQ',
    palette: ['#ffffff', '#f4f4f5', '#5e6ad2', '#0f0f14'], layout: 'hero', image: '/templates/saas-swiss.webp',
    prompt: `帮我做一个 SaaS 产品官网。

产品名：[产品名]
一句话定位：[它帮谁解决什么问题]
三个核心功能：[功能 1]、[功能 2]、[功能 3]
价格：[免费版 / 专业版 / 团队版 的价格和差异]

页面结构：
1. 顶部导航（logo、产品、价格、文档、登录、「免费开始」）。
2. 首屏：左对齐超大标题 + 一行副标题 + 两个按钮；下方一整幅用 HTML/CSS 搭的产品界面（侧栏、列表、详情面板），里面的条目缓慢自动切换选中态。
3. 客户墙：6 个文字 logo，灰色。
4. 功能：2×3 网格，每格线性 SVG 图标 + 标题 + 两行说明；再加一个左右分栏的深度功能介绍。
5. 价格：三档卡片，中间推荐；月付 / 年付切换显示节省金额。
6. FAQ：6 条可展开。
7. 底部行动区 + 页脚（四列链接）。${COMMON_SITE}`,
  },
  {
    id: 'ai-launch', kind: 'site', style: 'cinematic-dark', name: 'AI 产品发布', desc: '电影海报式首屏、能力展示、作品带、等候名单', nameEn: 'AI Product Launch', descEn: 'Cinematic hero, capability showcase, work strip, waitlist',
    palette: ['#000000', '#141414', '#ff2d8e', '#f5f5f5'], layout: 'hero', image: '/templates/ai-launch.webp',
    prompt: `帮我做一个 AI 产品的发布页。

产品名：[产品名]
它能做什么：[一句话，例如 用一句话生成电影级短片]
三项能力：[能力 1]、[能力 2]、[能力 3]

页面结构：
1. 全屏首屏：Canvas 画一团缓慢流动的洋红—紫—青渐变光斑 + 细噪点；产品名超大号压在画面上，下面一行说明和「加入等候名单」「观看演示」。
2. 数字区：三个超大号数字（例如 4K / 12 秒 / 60 帧），等宽小字注释。
3. 能力：三个左右交错的大区块，每块一个 16:9 的「画面」（用 CSS 渐变 + 动画模拟生成中的画面）配标题和说明。
4. 作品带：横向滚动的一排 16:9 卡片，悬停放大。
5. 等候名单表单：邮箱 + 用途下拉，前端校验，提交后显示成功并存 localStorage。
6. 页脚。${COMMON_SITE}`,
  },
  {
    id: 'portfolio-brutal', kind: 'site', style: 'neon-brutalist', name: '设计师作品集', desc: '超大字号、粗线网格、作品编号列表', nameEn: 'Designer Portfolio', descEn: 'Huge type, thick-line grid, numbered work list',
    palette: ['#ffffff', '#ffffff', '#ff6600', '#000000'], layout: 'grid', image: '/templates/portfolio-brutal.webp',
    prompt: `帮我做一个个人作品集网站。

名字：[你的名字]
身份：[例如 平面设计师 / 品牌设计师 / 摄影师]
精选作品：[4–6 个作品名 + 年份 + 一句话]
联系方式：[邮箱 / 社交账号]

页面结构：
1. 首屏：名字用巨大字号铺满一行（可以被粗黑线截断），旁边一块橙色方块写身份；右上角当前时间（等宽、每秒更新）。
2. 作品：编号列表 01/02/03…，每行是作品名 + 类型 + 年份，悬停时整行变黑底白字并在鼠标旁浮出作品色块预览。
3. 作品详情：点开全屏弹层，左侧大色块「图片」，右侧背景 / 我的角色 / 结果三段。
4. 关于：一段自述 + 一句衬线斜体引文。
5. 联系：超大号邮箱地址，点击复制。${COMMON_SITE}`,
  },
  {
    id: 'devtool-terminal', kind: 'site', style: 'terminal-core', name: '开发者工具', desc: '终端演示、安装命令、功能对比、更新日志', nameEn: 'Developer Tool', descEn: 'Terminal demo, install command, comparison, changelog',
    palette: ['#0b0d14', '#161a25', '#16d5e6', '#f1f1f4'], layout: 'split', image: '/templates/devtool-terminal.webp',
    prompt: `帮我做一个开发者工具的官网。

工具名：[工具名]
它做什么：[一句话，例如 让本地数据库一键同步到云端]
安装命令：[例如 npm i -g 工具名]
三个卖点：[卖点 1]、[卖点 2]、[卖点 3]

页面结构：
1. 首屏：左侧标题 + 说明 +「复制安装命令」命令条；右侧一个逼真的终端窗口，循环演示：逐字输入命令 → 彩色输出（进度条、成功打勾、耗时）。
2. 卖点：三栏，每栏一个小代码片段（带行号和语法色）+ 说明。
3. 对比表：我们 vs 传统做法（速度、配置量、价格），用 ✓ / ✗ 和等宽数字。
4. 更新日志：版本号 + 日期 + 变更列表（新增 / 修复 / 破坏性变更用不同颜色标签）。
5. 页脚：GitHub、文档、社区链接。${COMMON_SITE}`,
  },
  {
    id: 'dashboard-data', kind: 'site', style: 'data-dense', name: '数据仪表盘', desc: '指标卡、趋势图、构成图、可排序明细', nameEn: 'Data Dashboard', descEn: 'Metric cards, trend and composition charts, sortable detail',
    palette: ['#ffffff', '#f3f4ef', '#1d4aff', '#000000'], layout: 'dash', image: '/templates/dashboard-data.webp',
    prompt: `帮我做一个数据仪表盘网页（用模拟数据）。

业务：[例如 网店运营 / 门店销售 / 课程报名]
关键指标：[4 个指标名，例如 销售额、订单数、客单价、转化率]

页面结构：
1. 左侧导航（概览 / 渠道 / 用户 / 设置）；顶部时间范围分段按钮（7 天 / 30 天 / 90 天），切换后全部数据和图表跟着变。
2. 4 张指标卡：数值 + 环比（绿涨红跌）+ 迷你折线。
3. 趋势图：手写 SVG 折线 + 面积，悬停十字线和数值浮层。
4. 渠道构成：SVG 环形图 + 图例；一周 × 24 小时的活跃热力格。
5. 明细表：可排序、可搜索、分页。
数据在 data.js 里用固定种子生成，保证每次打开一样；不引任何图表库。${COMMON_SITE}`,
  },
  {
    id: 'blog-glass', kind: 'site', style: 'warm-glass', name: '个人主页 / 博客', desc: '自我介绍、文章列表、阅读页、订阅', nameEn: 'Personal Site / Blog', descEn: 'Intro, article list, reading pages, subscribe',
    palette: ['#faf8f2', '#fff4e0', '#b45837', '#1a1814'], layout: 'list', image: '/templates/blog-glass.webp',
    prompt: `帮我做一个个人主页兼博客。

名字：[你的名字]
一句话介绍：[我是谁、在做什么]
文章：[3–5 篇文章标题 + 一句摘要]（没有的话按我的身份编几篇合理的）

页面结构：
1. 首页：衬线大标题的自我介绍 + 头像（姓名首字的圆形）+ 社交链接；下面「最近在做」三张磨砂卡片。
2. 文章列表：标题、日期、阅读时长、标签，按年份分组。
3. 文章页（点列表进入，hash 路由）：窄栏阅读、目录浮在右侧、引用块和代码块样式、文末「上一篇 / 下一篇」。
4. 订阅框：邮箱输入，提交后存 localStorage 并提示。${COMMON_SITE}`,
  },
  {
    id: 'app-glass', kind: 'site', style: 'soft-glass', name: '手机 App 落地页', desc: '悬浮手机界面、功能亮点、用户评价、下载', nameEn: 'Mobile App Landing', descEn: 'Floating phone UI, highlights, reviews, downloads',
    palette: ['#fafaff', '#e0d4ff', '#8b5cf6', '#0f0f14'], layout: 'split', image: '/templates/app-glass.webp',
    prompt: `帮我做一个手机 App 的落地页。

App 名：[App 名]
它帮用户做什么：[一句话]
三个亮点：[亮点 1]、[亮点 2]、[亮点 3]

页面结构：
1. 悬浮胶囊导航。
2. 首屏：左侧标题 + 说明 + App Store / 安卓下载两个按钮（玻璃质感）；右侧用 HTML/CSS 搭一部手机，里面是 App 首页界面（卡片、进度环、底部标签栏），随鼠标轻微倾斜。
3. 亮点：三张玻璃卡片，每张一个小界面片段。
4. 使用流程：三步，带连接线。
5. 用户评价：横向滑动的评价卡（头像首字、星级、评价）。
6. 下载区 + 页脚。${COMMON_SITE}`,
  },
  {
    id: 'event-playful', kind: 'site', style: 'playful-color', name: '活动报名页', desc: '倒计时、亮点数字、日程、嘉宾、报名表', nameEn: 'Event Signup', descEn: 'Countdown, highlight numbers, agenda, speakers, signup form',
    palette: ['#ffffff', '#fafafa', '#a259ff', '#0f0f14'], layout: 'hero', image: '/templates/event-playful.webp',
    prompt: `帮我做一个活动报名页。

活动名：[活动名]
时间地点：[日期、时间、地点 / 线上]
主题：[一句话主题]
嘉宾：[2–4 位嘉宾的名字和头衔]

页面结构：
1. 首屏：活动名大字 + 主题 + 时间地点 + 实时倒计时（天 / 时 / 分 / 秒）+「立即报名」；周围漂浮彩色几何贴纸。
2. 亮点：三个数字（参会人数 / 分享场次 / 时长），每个一种品牌色。
3. 日程：时间轴，上午 / 下午切换。
4. 嘉宾：彩色圆形头像（姓名首字）、名字、头衔、分享题目。
5. 报名表单：姓名、手机号、公司、身份（下拉），前端校验；提交后显示成功卡片并存 localStorage。${COMMON_SITE}`,
  },
  {
    id: 'firm-paper', kind: 'site', style: 'trust-paper', name: '专业服务公司官网', desc: '业务介绍、案例数据、团队、预约咨询', nameEn: 'Professional Services', descEn: 'Services, case numbers, team, consultation booking',
    palette: ['#f6f5f2', '#ffffff', '#5266eb', '#2a2924'], layout: 'split', image: '/templates/firm-paper.webp',
    prompt: `帮我做一个专业服务公司的官网（例如 会计 / 法律 / 咨询 / 理财规划）。

公司名：[公司名]
业务：[主要服务 3–4 项]
城市：[城市]
关键数字：[例如 服务客户数、从业年限、管理资产]

页面结构：
1. 首屏：左侧衬线大标题 + 说明 +「预约咨询」；右侧一张用 HTML 搭的精致报表界面（数字等宽、小折线）。
2. 服务：四个白色卡片，每个一句价值 + 三条要点。
3. 数据：三个大数字 + 简短说明（数字滚动出现）。
4. 案例：两个案例，问题 → 做法 → 结果（结果用数字）。
5. 团队：4 位成员（首字头像、职位、资质）。
6. 预约表单：姓名、电话、需求类型、期望时间；提交后提示并存 localStorage。${COMMON_SITE}`,
  },
  {
    id: 'shop-swiss', kind: 'site', style: 'swiss-minimal', name: '小店电商', desc: '商品网格、筛选排序、详情、购物车', nameEn: 'Small Shop Store', descEn: 'Product grid, filters and sorting, details, cart',
    palette: ['#ffffff', '#f4f4f5', '#5e6ad2', '#0f0f14'], layout: 'grid', image: '/templates/shop-swiss.webp',
    prompt: `帮我做一个小店的电商网站（演示用，不接真实支付）。

店名：[店名]
卖什么：[商品类别]
商品：[6–9 个商品名 + 价格]

功能：
1. 首页：品牌横幅 + 分类入口 + 商品网格（CSS/SVG 画的商品图、名称、价格、「加入购物车」）。
2. 筛选与排序：按分类筛选，按价格排序。
3. 商品详情弹层：大图、描述、规格选择、数量。
4. 购物车侧滑面板：增减、删除、合计；存 localStorage，刷新不丢。
5. 结算页：收货信息表单 + 订单摘要，提交后显示「下单成功（演示）」。${COMMON_SITE}`,
  },
  {
    id: 'explainer-cinema', kind: 'site', style: 'cinematic-dark', name: '互动科普页', desc: '滚动讲清一个概念，每章一个可动手的演示', nameEn: 'Interactive Explainer', descEn: 'Scroll to learn a concept, one hands-on demo per chapter',
    palette: ['#000000', '#141414', '#00e5ff', '#f5f5f5'], layout: 'list', image: '/templates/explainer-cinema.webp',
    prompt: `帮我做一个互动科普网页，把一个概念讲清楚。

主题：[要讲的概念，例如 复利 / 黑洞 / 光合作用]
读者：[读者是谁，例如 高中生 / 完全不懂的大人]

结构：
1. 首屏：一个反常识的问题作为超大标题，背景是与主题相关的 Canvas 动画。
2. 4–6 个章节滚动推进：每章一段通俗解释 + 一个可以动手的小演示（滑块调参数、点按钮看变化），用 Canvas 或 SVG。
3. 每章结尾一句「一句话记住」。
4. 结尾：3 道选择题小测（选完立即显示对错和解释）+ 延伸阅读。${COMMON_SITE}`,
  },

  // ---------------- PPT ----------------
  {
    id: 'deck-report', kind: 'slides', style: 'swiss-minimal', name: '工作汇报', desc: '季度 / 月度复盘，10 页左右', nameEn: 'Work Report', descEn: 'Quarterly or monthly review, about 10 slides',
    palette: ['#ffffff', '#f4f4f5', '#5e6ad2', '#0f0f14'], layout: 'deck', image: '/templates/deck-report.webp',
    prompt: `帮我做一套工作汇报 PPT。

汇报主题：[例如 2026 Q3 业务复盘]
汇报人 / 部门：[姓名、部门]
关键数据：[3–5 个核心数字]
主要成果：[3 条]
问题与下一步：[2–3 条]

页面：封面 → 目录 → 核心数据（表格）→ 成果 3 页（每页一条，配图表）→ 问题分析 → 下一步计划（时间轴用要点表达）→ 需要的支持 → 结束页。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-pitch', kind: 'slides', style: 'cinematic-dark', name: '创业路演', desc: '问题、方案、市场、商业模式、团队、融资', nameEn: 'Startup Pitch', descEn: 'Problem, solution, market, business model, team, fundraising',
    palette: ['#000000', '#141414', '#ff2d8e', '#f5f5f5'], layout: 'deck', image: '/templates/deck-pitch.webp',
    prompt: `帮我做一套创业路演 PPT。

项目名：[项目名]
一句话介绍：[我们为谁做了什么]
要解决的问题：[痛点]
市场规模：[数字]
商业模式：[怎么赚钱]
团队：[核心成员]
融资需求：[金额与用途]

页面：封面 → 问题 → 解决方案 → 产品演示（要点 + 表格描述界面）→ 市场规模（图表）→ 商业模式 → 竞品对比（表格）→ 进展与数据 → 团队 → 融资计划 → 联系方式。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-lesson', kind: 'slides', style: 'warm-editorial', name: '课程课件', desc: '知识讲解 + 例题 + 课堂小测', nameEn: 'Lesson Deck', descEn: 'Knowledge walkthrough, worked examples, quick quiz',
    palette: ['#f4f3ee', '#eeede6', '#c96442', '#191817'], layout: 'deck', image: '/templates/deck-lesson.webp',
    prompt: `帮我做一套课程课件。

课程：[课程名与章节]
学生：[年级 / 背景]
知识点：[3–4 个知识点]

页面：封面 → 学习目标 → 每个知识点 2 页（讲解页 + 例题页）→ 课堂小测 2 页（题目与答案要点）→ 小结 → 课后作业。图示用表格或图表。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-launch', kind: 'slides', style: 'neon-brutalist', name: '产品发布会', desc: '新品亮点、参数、价格与上市时间', nameEn: 'Product Launch', descEn: 'Highlights, specs, pricing, and availability',
    palette: ['#ffffff', '#ffffff', '#ff6600', '#000000'], layout: 'deck', image: '/templates/deck-launch.webp',
    prompt: `帮我做一套产品发布会 PPT。

产品名：[产品名]
核心卖点：[3 个]
关键参数：[参数列表]
价格与上市时间：[价格、日期]

页面：开场（产品名 + 一句副标题）→ 为什么做它 → 三个卖点各一页（大标题 + 要点）→ 参数对比表 → 使用场景 → 价格与版本 → 上市时间 → 结束页。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-data-review', kind: 'slides', style: 'data-dense', name: '数据分析', desc: '指标看板、趋势对比、结论建议', nameEn: 'Data Review', descEn: 'Metric dashboard, trend comparison, findings and recommendations',
    palette: ['#0d1117', '#161b22', '#2f81f7', '#e6edf3'], layout: 'deck', image: '/templates/deck-data-review.webp',
    prompt: `帮我做一套数据分析汇报 PPT。

分析主题：[例如 2026 年 9 月渠道转化率下滑原因]
分析周期：[例如 2026-08-01 至 2026-09-30]
核心指标：[指标 1]、[指标 2]、[指标 3]
初步结论：[一句话，例如 短视频渠道的落地页停留时间下降 38%]

页面：封面 → 本次分析的三个问题 → 指标总览（表格：指标 / 本期 / 上期 / 变化幅度）→ 趋势图（按周或按日，用表格描述走势即可）→ 分渠道对比（表格）→ 两个可能原因各一页（每页一个图表 + 支持证据）→ 排除掉的其他假设 → 结论 → 行动建议（按优先级，带负责人与时间）→ 结束页。
要求：每个结论后面必须跟一条支撑它的数据；没有数据支撑的推测单独标成「待验证」，不要混在结论里。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-onboarding', kind: 'slides', style: 'trust-paper', name: '新人培训', desc: '入职指引、流程规范、常见问题', nameEn: 'Onboarding Guide', descEn: 'First-week guide, processes, and FAQs',
    palette: ['#fbfaf7', '#f2efe8', '#3d6b4a', '#22201c'], layout: 'deck', image: '/templates/deck-onboarding.webp',
    prompt: `帮我做一套新人入职培训 PPT。

公司 / 部门：[名称]
岗位：[例如 前端工程师]
入职第一周要做的事：[3–5 项]
必须知道的流程：[例如 代码评审、请假、报销]

页面：欢迎页（一句欢迎语 + 新人姓名）→ 我们的业务是什么（一页讲清给谁做什么）→ 团队与协作方式 → 第一周任务清单（按天排，用表格）→ 日常流程 3 页（每页一个流程，用编号步骤）→ 常用工具与账号申请 → 常见问题 6 条（问答对照表）→ 遇到问题找谁（按事情类型列出对接人角色）→ 结束页（一句鼓励的话）。
语气友好、不要官腔；流程步骤要写成「谁先做什么」，能让新人照着做。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-brand', kind: 'slides', style: 'warm-glass', name: '品牌提案', desc: '品牌定位、视觉方向、传播节奏', nameEn: 'Brand Proposal', descEn: 'Positioning, visual direction, and launch rhythm',
    palette: ['#f6f1ea', '#e9e0d3', '#b5654a', '#2b2620'], layout: 'deck', image: '/templates/deck-brand.webp',
    prompt: `帮我做一套品牌提案 PPT。

品牌 / 产品名：[名称]
目标人群：[例如 25–35 岁的一线城市独居青年]
想给人的感觉：[关键词 1]、[关键词 2]、[关键词 3]
预算与周期：[例如 3 个月、XX 万]

页面：封面（品牌名 + 一句话定位）→ 我们现在在哪（现状与问题，用表格对比现状 / 期望）→ 目标人群画像（一页三个特征 + 一句原话式引用）→ 品牌定位（一句话 + 三个支撑词）→ 视觉方向 2 页（各一页：色彩与字体建议、图形与摄影风格，用色块和文字描述代替贴图）→ 语言风格（该怎么说 / 不该怎么说，对照表）→ 传播节奏（三个月分阶段，用时间轴表格）→ 预算分配（表格）→ 衡量指标 → 结束页。
提案要能让人一眼看出「这个品牌想变成什么样」，避免形容词堆砌，每页只讲一个判断。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-quarterly-plan', kind: 'slides', style: 'terminal-core', name: '季度规划', desc: '目标拆解、里程碑、资源与风险', nameEn: 'Quarterly Plan', descEn: 'Goal breakdown, milestones, resources, and risks',
    palette: ['#0b0f0d', '#121a16', '#38e07b', '#dfe9e3'], layout: 'deck', image: '/templates/deck-quarterly-plan.webp',
    prompt: `帮我做一套季度规划 PPT。

团队 / 项目：[名称]
季度：[例如 2027 Q1]
季度目标：[1 个主目标 + 2 个次要目标]
可用人力：[例如 4 名工程师、1 名设计]
已知限制：[例如 依赖上游接口 3 月才上线]

页面：封面 → 上季度回顾（达成 / 未达成，用表格）→ 本季度主目标（一句话 + 衡量标准）→ 目标拆解（主目标拆成 3 个可交付结果，用表格：结果 / 负责人 / 完成标准）→ 里程碑时间轴（按月或双周，用表格表达）→ 资源与人力分配（表格）→ 依赖与风险（每条风险配一条应对方案）→ 本季度不做的事（明确列出 3 件）→ 结束页。
要求：每条目标都要有可验证的完成标准（数字或可检查的状态），不要写「持续优化」这类无法验收的话。${COMMON_SLIDES}`,
  },

  // ---------------- 文档（#44 支持后开放） ----------------
  {
    id: 'doc-weekly', kind: 'docx', name: '周报', desc: '本周完成、数据、问题、下周计划', nameEn: 'Weekly Report', descEn: 'What was done, metrics, issues, next week',
    palette: ['#ffffff', '#f4f6f9', '#2b5fd9', '#1f2430'], layout: 'doc', image: '/templates/doc-weekly.webp',
    prompt: `帮我写一份 Word 周报。

姓名 / 部门：[姓名、部门]
周期：[日期范围]
本周完成：[要点]
关键数据：[数字]
遇到的问题：[问题]
下周计划：[计划]

格式：标题 + 基本信息表格；「本周完成 / 数据 / 问题与风险 / 下周计划」四个二级标题；数据用表格；整体 2 页以内，宋体/微软雅黑，正文小四。`,
  },
  {
    id: 'doc-proposal', kind: 'docx', name: '方案书', desc: '背景、目标、方案、排期、预算', nameEn: 'Proposal', descEn: 'Background, goals, plan, schedule, budget',
    palette: ['#ffffff', '#f6f4ef', '#8a5a14', '#22201c'], layout: 'doc', image: '/templates/doc-proposal.webp',
    prompt: `帮我写一份项目方案书（Word）。

项目：[项目名]
背景：[为什么要做]
目标：[可衡量的目标]
预算范围：[金额]
时间：[起止时间]

结构：封面 → 目录 → 背景与现状 → 目标 → 方案（分模块）→ 实施排期（表格）→ 预算明细（表格）→ 风险与应对 → 附录。标题分级清晰，表格有表头底色。`,
  },
  {
    id: 'doc-notice', kind: 'docx', name: '通知 / 公文', desc: '规范格式的通知或说明', nameEn: 'Notice / Memo', descEn: 'A formal notice or announcement',
    palette: ['#ffffff', '#fbf7f7', '#c0392b', '#1f1f1f'], layout: 'doc', image: '/templates/doc-notice.webp',
    prompt: `帮我写一份通知（Word）。

发文单位：[单位]
事由：[通知什么事]
时间地点：[时间、地点]
要求：[参加对象和要求]

格式：红色发文单位标题 + 编号；正文按「一、二、三」分条；落款单位与日期右对齐；仿宋正文、黑体小标题，一页内。`,
  },
  {
    id: 'doc-minutes', kind: 'docx', name: '会议纪要', desc: '议题、结论、待办与负责人', nameEn: 'Meeting Minutes', descEn: 'Topics, decisions, action items and owners',
    palette: ['#ffffff', '#f1f6f8', '#127c8a', '#1b2428'], layout: 'doc', image: '/templates/doc-minutes.webp',
    prompt: `帮我写一份会议纪要（Word）。

会议名称：[会议名称]
时间地点：[时间、地点 / 线上]
参会人：[参会人]
讨论内容：[议题与讨论要点，可以直接粘贴速记]

格式：标题 + 基本信息表格（时间、地点、主持、记录、参会、缺席）；「议题与讨论 / 会议结论 / 待办事项」三个二级标题；待办做成表格（事项、负责人、截止日期、状态）；结论加粗；一到两页，微软雅黑正文小四。`,
  },
  {
    id: 'doc-resume', kind: 'docx', name: '个人简历', desc: '一页纸，经历量化、重点突出', nameEn: 'Résumé', descEn: 'One page, quantified experience, clear focus',
    palette: ['#ffffff', '#f4f4f6', '#3a3f8f', '#1d1e26'], layout: 'doc', image: '/templates/doc-resume.webp',
    prompt: `帮我写一份一页纸的个人简历（Word）。

姓名：[姓名]
求职意向：[例如 高级前端工程师]
联系方式：[电话、邮箱、城市]
工作经历：[公司、职位、时间、做过的事]
教育背景：[学校、专业、学历、时间]
技能与证书：[技能、证书]

要求：顶部姓名大字 + 求职意向 + 联系方式一行；「工作经历 / 项目经历 / 教育背景 / 技能」分区，左侧细色条做分区标记；每段经历 2–4 条要点，用「动词 + 做了什么 + 量化结果」写；严格一页 A4，窄边距，不放照片。`,
  },
  {
    id: 'doc-contract', kind: 'docx', name: '合作协议', desc: '甲乙方、条款、付款、违约、签章', nameEn: 'Service Agreement', descEn: 'Parties, terms, payment, breach, signatures',
    palette: ['#ffffff', '#f5f3ee', '#5b4a2e', '#211d17'], layout: 'doc', image: '/templates/doc-contract.webp',
    prompt: `帮我起草一份合作协议（Word）。

甲方：[甲方名称]
乙方：[乙方名称]
合作内容：[服务或交付内容]
金额与付款方式：[金额、分几期、什么节点付]
合作期限：[起止时间]

结构：标题 → 甲乙双方信息 → 鉴于条款 → 第一条起按「第 X 条」编号：合作内容、双方权利义务、交付与验收、费用与支付（表格列出付款节点）、保密、知识产权、违约责任、争议解决、其他 → 签章区（甲乙双方并排：单位盖章、代表签字、日期）。宋体正文，条款标题加粗。文末注明「本模板仅供参考，正式签署前请咨询专业律师」。`,
  },
  {
    id: 'doc-retro', kind: 'docx', name: '项目复盘', desc: '目标回顾、过程、得失、改进', nameEn: 'Project Retrospective', descEn: 'Goals vs results, what went well, what to improve',
    palette: ['#ffffff', '#f7f2fb', '#7a3fb0', '#221a2a'], layout: 'doc', image: '/templates/doc-retro.webp',
    prompt: `帮我写一份项目复盘报告（Word）。

项目：[项目名]
周期：[起止时间]
目标：[当初定的目标]
结果：[实际结果与数据]
过程中的关键事件：[关键事件]

结构：「一、目标回顾」用表格对比目标 vs 实际（达成 / 未达成用颜色区分）；「二、过程回顾」按时间线写关键节点；「三、做得好的」「四、待改进的」各 3–5 条，写清原因；「五、改进行动」做成表格（行动、负责人、截止时间）。两到三页，标题分级清晰。`,
  },

  // ---------------- 表格（#44 支持后开放） ----------------
  {
    id: 'xls-budget', kind: 'xlsx', name: '月度预算', desc: '收入支出分类、合计与图表', nameEn: 'Monthly Budget', descEn: 'Income and expense categories, totals, charts',
    palette: ['#ffffff', '#eef6f0', '#1f8a4c', '#1c2420'], layout: 'sheet', image: '/templates/xls-budget.webp',
    prompt: `帮我做一个月度预算 Excel。

月份：[月份]
收入项：[收入来源与金额]
支出分类：[例如 房租、餐饮、交通、娱乐、储蓄]

要求：「收支明细」表（日期、类别、说明、金额，带数据验证下拉）；「汇总」表用公式按类别求和、算结余和各类占比；预算 vs 实际对比并用条件格式标红超支；冻结首行、设置列宽和千分位格式；附一张支出构成饼图。`,
  },
  {
    id: 'xls-tracker', kind: 'xlsx', name: '项目进度表', desc: '任务、负责人、状态、甘特条', nameEn: 'Project Tracker', descEn: 'Tasks, owners, status, Gantt bars',
    palette: ['#ffffff', '#eef2fb', '#3557c5', '#1b2030'], layout: 'sheet', image: '/templates/xls-tracker.webp',
    prompt: `帮我做一个项目进度跟踪 Excel。

项目：[项目名]
任务：[任务列表、负责人、开始和结束日期]

要求：任务表（编号、任务、负责人、开始、结束、工期公式、状态下拉、完成度百分比）；状态用条件格式上色；右侧用条件格式画简易甘特条；顶部汇总完成率、延期任务数（公式）；冻结表头。`,
  },
  {
    id: 'xls-sales', kind: 'xlsx', name: '销售统计', desc: '按月 / 按产品汇总与排名', nameEn: 'Sales Report', descEn: 'Monthly and per-product rollups with ranking',
    palette: ['#ffffff', '#fdf3ea', '#d9711f', '#26201a'], layout: 'sheet', image: '/templates/xls-sales.webp',
    prompt: `帮我做一个销售统计 Excel。

产品：[产品列表]
时间范围：[例如 2026 年 1–6 月]
（没有真实数据就生成合理的示例数据，并在表头注明「示例数据」）

要求：「明细」表（日期、产品、地区、数量、单价、金额公式）；「月度汇总」用 SUMIFS 按月按产品汇总；「排名」表用公式排出产品销售额排名；条件格式数据条；一张月度趋势折线图。`,
  },
  {
    id: 'xls-timetable', kind: 'xlsx', name: '课程表', desc: '一周课表，按科目自动上色', nameEn: 'Class Timetable', descEn: 'A weekly timetable, colored by subject',
    palette: ['#ffffff', '#fff7e6', '#e0a100', '#2a2416'], layout: 'sheet', image: '/templates/xls-timetable.webp',
    prompt: `帮我做一个课程表 Excel。

适用对象：[例如 初二（3）班 / 我自己]
作息时间：[每天几节课、每节起止时间]
课程安排：[周一到周五每天的课，没给就按常见课表生成示例]

要求：「课表」表：行是节次（含时间），列是周一到周五，午休单独一行合并单元格；不同科目用条件格式自动上不同的浅色；「科目统计」表用 COUNTIF 统计每门课每周节数；打印设置为一页 A4 横向；冻结首行首列。`,
  },
  {
    id: 'xls-inventory', kind: 'xlsx', name: '库存管理', desc: '出入库流水、实时库存、低库存预警', nameEn: 'Inventory', descEn: 'Stock in/out log, live stock, low-stock alerts',
    palette: ['#ffffff', '#eaf4fb', '#1d6fa5', '#18222b'], layout: 'sheet', image: '/templates/xls-inventory.webp',
    prompt: `帮我做一个库存管理 Excel。

商品：[商品列表，含规格和单价]
安全库存：[每种商品的最低库存]
（没有真实数据就生成合理的示例数据，并在表头注明「示例数据」）

要求：「商品」表（编号、名称、规格、单价、安全库存）；「出入库流水」表（日期、编号下拉、类型下拉 入库/出库、数量、经手人）；「库存」表用 SUMIFS 算每种商品当前库存和库存金额，低于安全库存的整行标红并显示「需补货」；顶部汇总商品数、库存总额、需补货数量。`,
  },
  {
    id: 'xls-okr', kind: 'xlsx', name: 'OKR 目标', desc: '目标、关键结果、进度自动汇总', nameEn: 'OKR Tracker', descEn: 'Objectives, key results, rolled-up progress',
    palette: ['#ffffff', '#eef7f4', '#13886b', '#17241f'], layout: 'sheet', image: '/templates/xls-okr.webp',
    prompt: `帮我做一个 OKR 跟踪 Excel。

团队 / 个人：[团队或姓名]
周期：[例如 2027 Q1]
目标：[1–3 个目标，每个目标下 2–4 个关键结果]

要求：OKR 表（目标、关键结果、负责人、起始值、目标值、当前值、进度公式 =(当前-起始)/(目标-起始)、信心指数下拉 1–10、备注）；目标行的进度用关键结果进度的平均值；进度用条件格式数据条，低于 30% 标红、高于 70% 标绿；「周更新」表记录每周进展；一张目标进度条形图。`,
  },
  {
    id: 'xls-attendance', kind: 'xlsx', name: '考勤统计', desc: '月度打卡、迟到缺勤自动统计', nameEn: 'Attendance', descEn: 'Monthly check-ins with lateness and absence totals',
    palette: ['#ffffff', '#f9eef1', '#b8325a', '#2a1a20'], layout: 'sheet', image: '/templates/xls-attendance.webp',
    prompt: `帮我做一个月度考勤统计 Excel。

部门：[部门]
月份：[例如 2027 年 1 月]
人员：[员工名单]
上班时间：[例如 9:00–18:00]
（没有真实数据就生成合理的示例数据，并在表头注明「示例数据」）

要求：「打卡记录」表（日期、姓名、上班打卡、下班打卡）；「月度汇总」表按人统计：应出勤天数（NETWORKDAYS）、实际出勤、迟到次数、早退次数、缺勤天数、加班小时；「考勤日历」表：行是人、列是 1–31 日，用符号 √ / 迟 / 缺 / 假 表示并按类型上色；周末列灰底。`,
  },

  // ---------------- 视频（issue #79） ----------------
  {
    id: 'video-promo-vertical', kind: 'video', name: '竖屏产品宣传', desc: '15 秒 9:16，手机上一眼看完的卖点', nameEn: 'Vertical Product Promo', descEn: '15s 9:16, the selling points at a glance on a phone',
    palette: ['#0b0b10', '#16161f', '#f5c451', '#ffffff'], layout: 'film', aspect: 'portrait',
    image: '/templates/video-promo-vertical.webp',
    prompt: `帮我做一支竖屏产品宣传短片。

产品名：[产品名]
一句话卖点：[它给谁解决什么问题]
三个关键词：[关键词 1]、[关键词 2]、[关键词 3]
品牌色：[例如 暖金 #f5c451]

画幅 720×1280（9:16），总长 15 秒，分 4 幕：
1. 0–3s 开场：深色底上产品名从下方快速升到画面中部（加速进入、末尾轻微回弹），名字下面一条品牌色细线从左往右展开到 60%，右上角小字「[产品名]」淡入。
2. 3–7s 卖点：屏幕中央依次出现三个关键词，每个停留约 1.1 秒——关键词从右侧滑入、上一枚向左滑出并淡出；每个关键词下方跟一枚品牌色小圆点，点会随关键词切换跳动一次。
3. 7–12s 画面演示：一个手机屏幕形状的圆角矩形从 0.8 倍放大到 1 倍并稳定居中，屏幕里用纯色块和圆角卡片模拟产品界面，界面内的进度条在 4 秒内从 0 走到 100%，数字从 0 递增到 100。
4. 12–15s 收尾：画面轻微缩暗、产品名与品牌色横条从中间合拢，最后定格在居中的 logo 文字 + 一行小字「[一句话卖点]」。
节奏要快、切口干净；文字不要超过两行。${COMMON_VIDEO}`,
  },
  {
    id: 'video-intro-title', kind: 'video', name: '片头 / 片尾', desc: '6 秒 16:9，栏目、课程、播客开场', nameEn: 'Intro / Outro Title', descEn: '6s 16:9 opener for shows, courses, podcasts',
    palette: ['#05070c', '#101826', '#59c6ff', '#eaf6ff'], layout: 'film', aspect: 'landscape',
    image: '/templates/video-intro-title.webp',
    prompt: `帮我做一支横屏片头，可以直接用在视频开头。

栏目名：[栏目名]
副标题：[一句话说明，例如 每周一更的独立开发者访谈]
品牌色：[例如 青蓝 #59c6ff]

画幅 1280×720（16:9），总长 6 秒，分 3 幕：
1. 0–2s：纯深色底，一条品牌色横线从画面左端扫到右端（匀速、带一点拖尾感），线经过的地方背景稍微提亮。
2. 2–4.5s：栏目名用大号粗体从居中位置「展开」出现——先是很细的横向拉伸状态，再在 0.5 秒内撑到正常比例；副标题在栏目名下方 6 帧后淡入，字距稍宽。
3. 4.5–6s：横线收回到画面中线、缩短消失；画面四角出现细边框（从四角向中间生长），最后定格 0.4 秒。
整体克制、不要花哨特效；最好能让人感觉「这是一个专业栏目」。${COMMON_VIDEO}`,
  },
  {
    id: 'video-data-story', kind: 'video', name: '数据动画', desc: '12 秒 16:9，数字滚动 + 图表生长', nameEn: 'Data Animation', descEn: '12s 16:9, rolling numbers and growing charts',
    palette: ['#06111c', '#0e2233', '#37d3a0', '#e9fbf5'], layout: 'film', aspect: 'landscape',
    image: '/templates/video-data-story.webp',
    prompt: `帮我做一支数据动画短片，把一组数字讲清楚。

主题：[例如 2026 年上半年门店销售]
主指标名称：[例如 总销售额] 主指标数值：[例如 1286 万元]
三个对比项：[名称 1] [数值 1]、[名称 2] [数值 2]、[名称 3] [数值 3]
强调色：[例如 薄荷绿 #37d3a0]

画幅 1280×720（16:9），总长 12 秒，分 3 幕：
1. 0–4s 主数字：画面中央的指标名先淡入，随后数值从 0 快速滚动到目标值（数字跳动要均匀，末尾减速停住），数字下方补一行小字「同比 +[涨幅]%」；背景有一条极淡的强调色光晕在缓慢呼吸。
2. 4–9s 柱状图：三根柱子从左到右依次生长（每根约 0.8 秒，先快后慢），柱顶的数字同步从 0 涨到各自数值；柱子用强调色的不同透明度，柱底依次出现对比项名称。
3. 9–12s 折线：柱状图整体淡出到 15% 透明度，一条折线从左到右描出来，折线末端停着一枚强调色圆点和最终数值；标题在左上角固定显示主题。
不要用外部图表库，图形全部手绘；数字用等宽字体样式，避免滚动时抖动。${COMMON_VIDEO}`,
  },
  {
    id: 'video-explainer', kind: 'video', name: '知识讲解', desc: '18 秒 16:9，四幕图文讲清一个概念', nameEn: 'Explainer', descEn: '18s 16:9, four scenes to explain one idea',
    palette: ['#fbf9f4', '#efeade', '#b4582f', '#221c15'], layout: 'film', aspect: 'landscape',
    image: '/templates/video-explainer.webp',
    prompt: `帮我做一支知识讲解短片，用四幕把一个概念讲清楚。

主题：[例如 什么是「复利」]
受众：[例如 刚开始理财的年轻人]
四个要点：[要点 1]、[要点 2]、[要点 3]、[要点 4]
风格：[例如 米白纸张质感 + 赭红强调色]

画幅 1280×720（16:9），总长 18 秒，分 4 幕（每幕约 4 秒，幕间用 8 帧的横向擦除过渡）：
1. 每幕结构：左侧一个用代码画的示意图（矩形、圆、箭头、简单折线，不要贴图），右侧一个大标题 + 两行说明，标题和说明逐行淡入并上移 8px。
2. 示意图要跟着讲的内容动：比如讲「时间」时一条线延长，讲「增长」时曲线往上抬；每幕只做一个小动画，不要同时动所有元素。
3. 第 1 幕标题上方先出现一行小字「[受众]」做背景说明，之后各幕保持在左上角。
4. 最后一幕结束后，画面把四个要点缩成四行小字居中排开，停留 0.6 秒收尾。
画面要干净、留白充足，一屏最多 3 个视觉元素；说明文字每行不超过 18 个汉字。${COMMON_VIDEO}`,
  },
  {
    id: 'video-feature-tour', kind: 'video', name: '功能演示', desc: '20 秒 16:9，三步走完一个功能', nameEn: 'Feature Tour', descEn: '20s 16:9, one feature in three steps',
    palette: ['#0f1420', '#1b2333', '#7c8cff', '#f2f5ff'], layout: 'film', aspect: 'landscape', image: '/templates/video-feature-tour.webp',
    prompt: `帮我做一支功能演示短片，把一个功能讲清楚。

产品名：[产品名]
功能名：[例如 批量导出]
三步操作：[第一步]、[第二步]、[第三步]
强调色：[例如 靛蓝 #7c8cff]

画幅 1280×720（16:9），总长 20 秒，分 4 幕：
1. 0–3s 开场：产品名从上方落下并轻微回弹，下方一行小字「功能名」，右上角出现强调色的步骤计数「1 / 3」。
2. 3–15s 三步演示：每步 4 秒，同一个界面框架始终留在画面里（圆角矩形 + 顶部标题栏 + 侧边栏），只让焦点变化：
   - 第一步：侧边栏里对应的按钮放大到 1.06 倍并描一圈强调色边框，鼠标形状的光标移过去并点击（按下时按钮缩到 0.96 倍）。
   - 第二步：界面里出现一个勾选列表，逐行勾上（每行间隔 0.4 秒），右侧计数从 0 涨到实际条数。
   - 第三步：底部进度条从 0 走到 100%，完成后中间弹出一个圆角提示卡片（强调色描边），卡片里一行「已导出 [文件数] 个文件」。
   每步切换时，右上角的计数跟着变成 2/3、3/3，界面其他部分保持不动，避免整屏重绘。
3. 15–18s 收束：所有 UI 元素同时淡出到 25%，画面中央留下功能名和一个勾选图标，图标先放大 1.2 倍再回落到 1 倍。
4. 18–20s 定格：底部出现一行小字「[一句话说明这个功能省了多少事]」，停住收尾。
节奏平稳、不要炫技；让人看完就知道这三步怎么点。${COMMON_VIDEO}`,
  },
  {
    id: 'video-testimonial', kind: 'video', name: '客户见证', desc: '15 秒 16:9，一句痛点和一句结果', nameEn: 'Testimonial', descEn: '15s 16:9, one pain point and one result',
    palette: ['#fdf8f2', '#f1e6d8', '#2f6f5e', '#26211c'], layout: 'film', aspect: 'landscape', image: '/templates/video-testimonial.webp',
    prompt: `帮我做一支客户见证短片，用一前一后讲清效果。

客户 / 公司：[名称]
使用前：[例如 每周要手工整理 300 条工单]
使用后：[例如 每周节省 9 小时]
一句评价：[客户原话，例如 「终于不用加班对表了」]
强调色：[例如 墨绿 #2f6f5e]

画幅 1280×720（16:9），总长 15 秒，分 3 幕：
1. 0–5s 使用前：米白底，左侧出现一堆叠起来的方框（表示积压的任务），方框逐层叠高到 5 层，右侧出现文字「使用前」和一个数字从 0 涨到 [使用前数值]，数字用强调色。
2. 5–11s 使用后：方框整体快速收拢并消失（收进左下角），同一位置出现一个整齐的三行列表（每行前有一个强调色的勾）；右侧文字切换成「使用后」，数字从 [使用前数值] 快速降到 [使用后数值]，并出现一条向下的箭头 + 「节省 [差额]」。
3. 11–15s 评价：画面中央淡入客户名与一句评价，字号比正文大一号；评价文字下方一条强调色横线从左往右展开到 40%，最后 0.5 秒定格。
文字按中文习惯断行，一句评价最多两行；不需要出现人物照片或公司 logo。${COMMON_VIDEO}`,
  },
  {
    id: 'video-map-route', kind: 'video', name: '地图路线', desc: '12 秒 16:9，起点到终点的过程', nameEn: 'Route Intro', descEn: '12s 16:9, a path from start to finish',
    palette: ['#0a1219', '#12202c', '#ffb347', '#f2f7fa'], layout: 'film', aspect: 'landscape', image: '/templates/video-map-route.webp',
    prompt: `帮我做一支路线介绍短片，适合门店指引、物流、旅行路线。

主题：[例如 从高铁站到我们门店]
起点：[地点 A]
终点：[地点 B]
途经：[3 个途经点，按顺序]
强调色：[例如 暖橙 #ffb347]

画幅 1280×720（16:9），总长 12 秒，分 3 幕：
1. 0–3s：深色底上铺一张极简示意地图（用几条折线和圆角矩形表示道路与街区，不要贴真实地图截图），地图整体从 0.94 倍放大到 1 倍，起点位置出现一枚强调色圆点并跳动两下。
2. 3–9s：一条强调色路线从起点开始「生长」到终点（匀速，途经点依次被点亮，每个途经点放大到 1.3 倍再回落，旁边浮出小字名称）；路线经过的地方，地图上对应的一条道路稍微提亮。
3. 9–12s：终点变成一个圆角标签，标签里写「[终点]」，标签下方一行小字「[主题]」；路线整体淡到 40% 透明度，起点到终点的直线距离数字从 0 涨到实际值，最后定位在标签上方。
所有地名用中文，最多 6 个字；地图元素只用线条和色块，不要出现图钉、罗盘这类装饰图标。${COMMON_VIDEO}`,
  },
  {
    id: 'video-countdown-launch', kind: 'video', name: '倒计时开场', desc: '10 秒 16:9，倒数三秒开场', nameEn: 'Countdown Opener', descEn: '10s 16:9, a three-second count-in',
    palette: ['#12060f', '#22101c', '#ff4d6d', '#ffe9ee'], layout: 'film', aspect: 'landscape', image: '/templates/video-countdown-launch.webp',
    prompt: `帮我做一支倒计时开场，用在直播、发布会、课程开始前。

活动名：[活动名]
开场时间：[例如 今晚 8:00]
一句铺垫：[例如 今晚只讲一件事]
强调色：[例如 玫红 #ff4d6d]

画幅 1280×720（16:9），总长 10 秒，分 3 幕：
1. 0–2s 铺垫：深色底，活动名从画面中部用「由细到正常的横向拉伸」出现（先横向压缩到 20%，再在 0.6 秒内撑开），下方一行小字「[一句铺垫]」淡入。
2. 2–8s 倒计时：画面中央依次出现 3、2、1 三个数字，每个停留 2 秒：
   - 数字从 1.6 倍缩到 1 倍并轻微回弹，落地时整个画面背景闪一下强调色（闪的透明度峰值不超过 18%，不要刺眼）。
   - 上一枚数字在下一枚出现时向上移出并淡出，不要同时出现两个大数字。
   - 倒计时期间，顶部固定显示「[活动名]」，底部固定显示「[开场时间]」。
3. 8–10s 收尾：三个数字全部消失，画面中央出现一行大号文字「现在开始」，通过 0.4 秒的快速上移 + 淡入出现，背景光晕缓慢扩散开，最后定格。
不要用爆炸、粒子特效那类夸张效果；整体要显得沉住气。${COMMON_VIDEO}`,
  },
];

/**
 * 发给模型的完整提示词 = 场景 + 设计规范。输入框里也显示完整内容，用户能看到、能改。
 *
 * slides 不追加网页 CSS 规范（styleSpec）：PPTX 的版式由 worker 的 helper 固定，
 * 再塞 HTML/CSS 规则只会把模型带回「做网页」的老路；只保留模板的强调色。
 */
export const fullPrompt = (template: Template, lang: 'zh' | 'en' = 'zh'): string => {
  // 3.6.0：英文界面用 PROMPTS_EN（#49）；缺了就回退中文，不会出现空白模板
  const en = lang === 'en' ? PROMPTS_EN[template.id]?.trim() : undefined;
  const prompt = en || template.prompt.trim();
  const english = Boolean(en);
  if (template.kind === 'slides') {
    return english
      ? `${prompt}\n\nAccent colour: ${template.palette[2]} (put it in deck.json theme.accent, without the #).`
      : `${prompt}\n\n配色强调色：${template.palette[2]}（写进 deck.json 的 theme.accent，不带 #）。`;
  }
  return template.style ? `${prompt}${styleSpec(template.style, english ? 'en' : 'zh')}` : prompt;
};

export const templatesOf = (kind: TemplateKind): Template[] => TEMPLATES.filter((template) => template.kind === kind);

// ---------- 2.9.0：模板搜索 + 最近使用 ----------
const RECENT_KEY = 'fcloud.recentTemplates';
const RECENT_MAX = 8;

/** 最近用过的模板（新的在前，最多 8 个；读不到 localStorage 时返回空）。 */
export function recentTemplates(): Template[] {
  try {
    const ids = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    if (!Array.isArray(ids)) return [];
    return ids.flatMap((id) => TEMPLATES.filter((template) => template.id === id));
  } catch {
    return [];
  }
}

export function rememberTemplate(id: string): void {
  try {
    const ids = recentTemplates().map((template) => template.id).filter((item) => item !== id);
    localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...ids].slice(0, RECENT_MAX)));
  } catch {
    // 隐私模式 / 存储满：最近使用只是锦上添花，忽略
  }
}

/** 按名称、简介（中英文）搜索全部模板；多个关键词用空格分开，需全部命中。 */
export function searchTemplates(query: string): Template[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  // 名称命中的排前面（搜「表」先出表格模板，再出简介里带「表单」的网页模板）
  const scored = TEMPLATES.flatMap((template) => {
    const name = [template.name, template.nameEn ?? '', KIND_META[template.kind].label, KIND_META[template.kind].labelEn].join(' ').toLowerCase();
    const hay = `${name} ${template.desc} ${template.descEn ?? ''}`.toLowerCase();
    if (!words.every((word) => hay.includes(word))) return [];
    return [{ template, score: words.filter((word) => name.includes(word)).length }];
  });
  return scored.sort((x, y) => y.score - x.score).map((item) => item.template);
}
