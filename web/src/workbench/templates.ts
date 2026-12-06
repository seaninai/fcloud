// 模板库（原创）。点一个模板 → 提示词填进输入框，[方括号] 是让用户替换的变量。
// 机制参考了 vibefather.ai 的「简介 + 设计规范 + 变量」写法（不复制其内容：CC BY-NC 且条款禁止搬运）。
// 设计规范见 styles.ts（改编自 MIT 开源的 awesome-claude-design / awesome-design-md，已去品牌化）。
//
// 提示词控制在一两千字内：说清楚给谁用、有哪些区块、长什么样、怎么验收，模型更容易照做。

import { styleSpec, type StyleId } from './styles.js';

export type TemplateKind = 'site' | 'slides' | 'video' | 'docx' | 'xlsx';

export interface Template {
  id: string;
  kind: TemplateKind;
  name: string;
  desc: string;
  /** 缩略图配色：背景、面板、强调色、文字 */
  palette: [string, string, string, string];
  /** 缩略图版式 */
  layout: 'hero' | 'grid' | 'split' | 'dash' | 'doc' | 'sheet' | 'deck' | 'list' | 'film';
  /** 设计风格（网页 / PPT） */
  style?: StyleId;
  /** 真实渲染的预览截图（web/public/templates/<id>.webp） */
  image?: string;
  /** 视频模板的画幅（issue #79）：竖屏封面在 16:10 的方格里要按 contain 显示 */
  aspect?: 'portrait' | 'landscape';
  prompt: string;
}

export const KIND_META: Record<TemplateKind, { label: string; action: string; hint: string; ready: boolean }> = {
  site: { label: '网页', action: '做网页', hint: '能直接访问的网站', ready: true },
  slides: { label: 'PPT', action: '做 PPT', hint: '可下载的 .pptx（同时生成 PDF）', ready: true },
  // issue #79：视频已上线（Remotion 渲染 mp4，页面可播放）
  video: { label: '视频', action: '做视频', hint: '可播放的 .mp4', ready: true },
  // issue #44 已落地：docx / xlsx 能真实生成、验收并下载，这里随之开放
  docx: { label: '文档', action: '写文档', hint: '可下载的 .docx', ready: true },
  xlsx: { label: '表格', action: '做表格', hint: '可下载的 .xlsx', ready: true },
};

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

export const TEMPLATES: Template[] = [
  // ---------------- 网页 ----------------
  {
    id: 'cafe-warm', kind: 'site', style: 'warm-editorial', name: '街角咖啡馆', desc: '门店故事、菜单、营业时间与到店路线',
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
    id: 'saas-swiss', kind: 'site', style: 'swiss-minimal', name: 'SaaS 产品官网', desc: '卖点、产品界面、功能网格、价格方案、FAQ',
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
    id: 'ai-launch', kind: 'site', style: 'cinematic-dark', name: 'AI 产品发布', desc: '电影海报式首屏、能力展示、作品带、等候名单',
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
    id: 'portfolio-brutal', kind: 'site', style: 'neon-brutalist', name: '设计师作品集', desc: '超大字号、粗线网格、作品编号列表',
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
    id: 'devtool-terminal', kind: 'site', style: 'terminal-core', name: '开发者工具', desc: '终端演示、安装命令、功能对比、更新日志',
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
    id: 'dashboard-data', kind: 'site', style: 'data-dense', name: '数据仪表盘', desc: '指标卡、趋势图、构成图、可排序明细',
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
    id: 'blog-glass', kind: 'site', style: 'warm-glass', name: '个人主页 / 博客', desc: '自我介绍、文章列表、阅读页、订阅',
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
    id: 'app-glass', kind: 'site', style: 'soft-glass', name: '手机 App 落地页', desc: '悬浮手机界面、功能亮点、用户评价、下载',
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
    id: 'event-playful', kind: 'site', style: 'playful-color', name: '活动报名页', desc: '倒计时、亮点数字、日程、嘉宾、报名表',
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
    id: 'firm-paper', kind: 'site', style: 'trust-paper', name: '专业服务公司官网', desc: '业务介绍、案例数据、团队、预约咨询',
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
    id: 'shop-swiss', kind: 'site', style: 'swiss-minimal', name: '小店电商', desc: '商品网格、筛选排序、详情、购物车',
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
    id: 'explainer-cinema', kind: 'site', style: 'cinematic-dark', name: '互动科普页', desc: '滚动讲清一个概念，每章一个可动手的演示',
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
    id: 'deck-report', kind: 'slides', style: 'swiss-minimal', name: '工作汇报', desc: '季度 / 月度复盘，10 页左右',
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
    id: 'deck-pitch', kind: 'slides', style: 'cinematic-dark', name: '创业路演', desc: '问题、方案、市场、商业模式、团队、融资',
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
    id: 'deck-lesson', kind: 'slides', style: 'warm-editorial', name: '课程课件', desc: '知识讲解 + 例题 + 课堂小测',
    palette: ['#f4f3ee', '#eeede6', '#c96442', '#191817'], layout: 'deck', image: '/templates/deck-lesson.webp',
    prompt: `帮我做一套课程课件。

课程：[课程名与章节]
学生：[年级 / 背景]
知识点：[3–4 个知识点]

页面：封面 → 学习目标 → 每个知识点 2 页（讲解页 + 例题页）→ 课堂小测 2 页（题目与答案要点）→ 小结 → 课后作业。图示用表格或图表。${COMMON_SLIDES}`,
  },
  {
    id: 'deck-launch', kind: 'slides', style: 'neon-brutalist', name: '产品发布会', desc: '新品亮点、参数、价格与上市时间',
    palette: ['#ffffff', '#ffffff', '#ff6600', '#000000'], layout: 'deck', image: '/templates/deck-launch.webp',
    prompt: `帮我做一套产品发布会 PPT。

产品名：[产品名]
核心卖点：[3 个]
关键参数：[参数列表]
价格与上市时间：[价格、日期]

页面：开场（产品名 + 一句副标题）→ 为什么做它 → 三个卖点各一页（大标题 + 要点）→ 参数对比表 → 使用场景 → 价格与版本 → 上市时间 → 结束页。${COMMON_SLIDES}`,
  },

  // ---------------- 文档（#44 支持后开放） ----------------
  {
    id: 'doc-weekly', kind: 'docx', name: '周报', desc: '本周完成、数据、问题、下周计划',
    palette: ['#ffffff', '#f4f6f9', '#2b5fd9', '#1f2430'], layout: 'doc',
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
    id: 'doc-proposal', kind: 'docx', name: '方案书', desc: '背景、目标、方案、排期、预算',
    palette: ['#ffffff', '#f6f4ef', '#8a5a14', '#22201c'], layout: 'doc',
    prompt: `帮我写一份项目方案书（Word）。

项目：[项目名]
背景：[为什么要做]
目标：[可衡量的目标]
预算范围：[金额]
时间：[起止时间]

结构：封面 → 目录 → 背景与现状 → 目标 → 方案（分模块）→ 实施排期（表格）→ 预算明细（表格）→ 风险与应对 → 附录。标题分级清晰，表格有表头底色。`,
  },
  {
    id: 'doc-notice', kind: 'docx', name: '通知 / 公文', desc: '规范格式的通知或说明',
    palette: ['#ffffff', '#fbf7f7', '#c0392b', '#1f1f1f'], layout: 'doc',
    prompt: `帮我写一份通知（Word）。

发文单位：[单位]
事由：[通知什么事]
时间地点：[时间、地点]
要求：[参加对象和要求]

格式：红色发文单位标题 + 编号；正文按「一、二、三」分条；落款单位与日期右对齐；仿宋正文、黑体小标题，一页内。`,
  },

  // ---------------- 表格（#44 支持后开放） ----------------
  {
    id: 'xls-budget', kind: 'xlsx', name: '月度预算', desc: '收入支出分类、合计与图表',
    palette: ['#ffffff', '#eef6f0', '#1f8a4c', '#1c2420'], layout: 'sheet',
    prompt: `帮我做一个月度预算 Excel。

月份：[月份]
收入项：[收入来源与金额]
支出分类：[例如 房租、餐饮、交通、娱乐、储蓄]

要求：「收支明细」表（日期、类别、说明、金额，带数据验证下拉）；「汇总」表用公式按类别求和、算结余和各类占比；预算 vs 实际对比并用条件格式标红超支；冻结首行、设置列宽和千分位格式；附一张支出构成饼图。`,
  },
  {
    id: 'xls-tracker', kind: 'xlsx', name: '项目进度表', desc: '任务、负责人、状态、甘特条',
    palette: ['#ffffff', '#eef2fb', '#3557c5', '#1b2030'], layout: 'sheet',
    prompt: `帮我做一个项目进度跟踪 Excel。

项目：[项目名]
任务：[任务列表、负责人、开始和结束日期]

要求：任务表（编号、任务、负责人、开始、结束、工期公式、状态下拉、完成度百分比）；状态用条件格式上色；右侧用条件格式画简易甘特条；顶部汇总完成率、延期任务数（公式）；冻结表头。`,
  },
  {
    id: 'xls-sales', kind: 'xlsx', name: '销售统计', desc: '按月 / 按产品汇总与排名',
    palette: ['#ffffff', '#fdf3ea', '#d9711f', '#26201a'], layout: 'sheet',
    prompt: `帮我做一个销售统计 Excel。

产品：[产品列表]
时间范围：[例如 2026 年 1–6 月]
（没有真实数据就生成合理的示例数据，并在表头注明「示例数据」）

要求：「明细」表（日期、产品、地区、数量、单价、金额公式）；「月度汇总」用 SUMIFS 按月按产品汇总；「排名」表用公式排出产品销售额排名；条件格式数据条；一张月度趋势折线图。`,
  },

  // ---------------- 视频（issue #79） ----------------
  {
    id: 'video-promo-vertical', kind: 'video', name: '竖屏产品宣传', desc: '15 秒 9:16，手机上一眼看完的卖点',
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
    id: 'video-intro-title', kind: 'video', name: '片头 / 片尾', desc: '6 秒 16:9，栏目、课程、播客开场',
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
    id: 'video-data-story', kind: 'video', name: '数据动画', desc: '12 秒 16:9，数字滚动 + 图表生长',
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
    id: 'video-explainer', kind: 'video', name: '知识讲解', desc: '18 秒 16:9，四幕图文讲清一个概念',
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
];

/**
 * 发给模型的完整提示词 = 场景 + 设计规范。输入框里也显示完整内容，用户能看到、能改。
 *
 * slides 不追加网页 CSS 规范（styleSpec）：PPTX 的版式由 worker 的 helper 固定，
 * 再塞 HTML/CSS 规则只会把模型带回「做网页」的老路；只保留模板的强调色。
 */
export const fullPrompt = (template: Template): string => {
  if (template.kind === 'slides') {
    return `${template.prompt.trim()}\n\n配色强调色：${template.palette[2]}（写进 deck.json 的 theme.accent，不带 #）。`;
  }
  return template.style ? `${template.prompt.trim()}${styleSpec(template.style)}` : template.prompt.trim();
};

export const templatesOf = (kind: TemplateKind): Template[] => TEMPLATES.filter((template) => template.kind === kind);
