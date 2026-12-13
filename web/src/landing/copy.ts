// 首页文案（3.6.0 中英双语）。页面结构在 pages/Landing.tsx，这里只放字。
// 英文按英文读者重写，不逐字翻译；两种语言的字段必须一一对应（类型保证）。
import type { Lang } from '../i18n.js';

export interface LandingCopy {
  /** 浏览器标签页标题。 */
  docTitle: string;
  homeAria: string;
  nav: { gallery: string; products: string; finalcheck: string; how: string; login: string; register: string };
  stages: { queued: string; running: string; verifying: string; done: string };
  tries: readonly string[];
  /** 点「试试」时填进输入框的句子。 */
  tryPrompt: (label: string) => string;
  defaultPrompt: string;
  defaultResultTitle: string;
  hero: {
    pillTag: string;
    pill: string;
    titleA: string;
    titleB: string;
    titleEm: string;
    titleEnd: string;
    ledeA: string;
    ledeB: string;
    ledeC: string;
    label: string;
    placeholder: string;
    go: string;
    try: string;
    pass: string;
    demoNote: string;
    again: string;
  };
  facts: ReadonlyArray<{ big: string; unit: string; text: string }>;
  gallery: { eyebrow: string; titleA: string; titleB: string; sub: string; alt: (name: string) => string; names: Record<string, string> };
  products: { eyebrow: string; title: string };
  site: { title: string; desc: string; spec: ReadonlyArray<{ dt: string; dd: string; code?: boolean }> };
  more: {
    eyebrow: string;
    titleA: string;
    titleB: string;
    items: Record<'slides' | 'docx' | 'xlsx' | 'video', { title: string; desc: string }>;
    alt: (title: string) => string;
    reviewNote: string;
    reviewTitle: string;
    reviewDesc: string;
  };
  engine: { titleA: string; titleB: string; desc: string; checks: readonly string[]; state: string };
  how: { eyebrow: string; title: string; steps: ReadonlyArray<{ title: string; desc: string; code: string; tail: string }> };
  cta: { title: string; desc: string; register: string; login: string };
  footer: {
    about: string;
    product: string;
    site: string;
    gallery: string;
    office: string;
    videoReview: string;
    learn: string;
    finalcheck: string;
    how: string;
    desktop: string;
    account: string;
    register: string;
    login: string;
    base: string;
  };
  langSwitch: string;
}

const SITE_URL = 'fcloud-files.cncloud.uk/p/<id>/';

const zh: LandingCopy = {
  docTitle: 'fcloud — 说一句话，网站就上线了',
  homeAria: 'fcloud 首页',
  nav: { gallery: '作品', products: '产品', finalcheck: 'FinalCheck 验收', how: '工作方式', login: '登录', register: '用邀请码注册' },
  stages: { queued: '排队中', running: '运行中', verifying: 'FinalCheck 验收中', done: '已完成' },
  tries: ['咖啡店介绍页', '个人作品集', '社团招新页', 'Q3 复盘 PPT'],
  tryPrompt: (label) => `帮我做一个${label}`,
  defaultPrompt: '给我的咖啡店做一个介绍页',
  defaultResultTitle: '咖啡店介绍页',
  hero: {
    pillTag: 'BETA',
    pill: '邀请制内测进行中',
    titleA: '说一句话，',
    titleB: '网站',
    titleEm: '就上线了',
    titleEnd: '。',
    ledeA: '描述你想要的页面，fcloud 写好、跑起来、自己验收一遍，然后给你一个',
    ledeB: '能直接分享的网址',
    ledeC: '。PPT、Word、Excel 和讲解视频也一样，一句话就够。',
    label: '你想要什么',
    placeholder: '描述你想要的东西…',
    go: '生成',
    try: '试试',
    pass: '验收通过',
    demoNote: '首页动效演示，没有真的提交任务。',
    again: '再说一句',
  },
  facts: [
    { big: '1', unit: '个网址', text: '做完即上线，发给谁都能打开' },
    { big: '50+', unit: '模板', text: '挑一个、填几个空，就能开做' },
    { big: '6', unit: '种产物', text: '网页、PPT、Word、Excel、视频、代码审查' },
    { big: '100%', unit: '验收', text: '每份交付前都过 FinalCheck' },
  ],
  gallery: {
    eyebrow: '作品',
    titleA: '这些，',
    titleB: '都是一句话做出来的。',
    sub: '不是设计稿 —— 每一张都是能点开的真网页。',
    alt: (name) => `${name}（fcloud 生成的网页）`,
    names: {
      'hot-air-balloon-rides-website': '黎明热气球',
      'perfume-product-page': '香水单品页',
      'portfolio-brutal': '设计师作品集',
      'sushi-omakase-restaurant-website': '寿司 Omakase',
      'cafe-warm': '街角咖啡馆',
      'techno-club-night-event-page': 'Techno 酸性之夜',
      'ai-launch': 'AI 产品发布',
      'blog-glass': '个人主页',
      '3d-photo-gallery': '3D 摄影走廊',
      'event-playful': '活动报名页',
      'snow-globe-toy': '雪景球玩具',
      'dashboard-data': '数据仪表盘',
      'y2k-chrome-fashion-drop-page': 'Y2K 铬色发售',
      'saas-swiss': 'SaaS 官网',
      '3d-cathedral-light-tour': '哥特教堂光之旅',
      'app-glass': 'App 落地页',
      'shop-swiss': '小店电商',
      'explainer-cinema': '互动科普页',
    },
  },
  products: { eyebrow: '产品', title: '最拿手的，是做网页。' },
  site: {
    title: '好看的网页，外加一个网址。',
    desc: '介绍页、活动页、作品集、小店官网。做完自动托管上线，你拿到的是一个链接 —— 发到群里、贴进简历、印成二维码，手机电脑都能直接打开。',
    spec: [
      { dt: '地址', dd: SITE_URL, code: true },
      { dt: '交付', dd: '托管上线，不用买服务器' },
      { dt: '修改', dd: '接着说一句就改，每一版都有自己的网址' },
    ],
  },
  more: {
    eyebrow: '也能做',
    titleA: '作业、汇报、表格，',
    titleB: '顺手的事。',
    items: {
      slides: { title: 'PPT', desc: '汇报、路演、课件。可编辑的 .pptx，同时给一份 PDF。' },
      docx: { title: 'Word 文档', desc: '周报、方案、简历、会议纪要，排版好直接能交。' },
      xlsx: { title: 'Excel 表格', desc: '预算、进度、库存、考勤。公式和图表都是活的。' },
      video: { title: '讲解视频', desc: '知识讲解、产品演示、片头片尾，渲染成 mp4。' },
    },
    alt: (title) => `${title}示例`,
    reviewNote: '↳ 赋值写成了比较，永远为假',
    reviewTitle: '代码审查',
    reviewDesc: '贴一个仓库或改动，逐条指出问题：哪里错、为什么、怎么改。',
  },
  engine: {
    titleA: '交付之前，',
    titleB: '先过 FinalCheck。',
    desc: '写完不等于做完。每个产物在给你之前，agent 都要自己验一遍：',
    checks: ['打开页面，确认能访问、没有报错', '对照你的原话，逐项检查有没有漏', '没通过就自动重来，一个任务最多跑三次'],
    state: '状态',
  },
  how: {
    eyebrow: '工作方式',
    title: '一个任务是怎么跑完的',
    steps: [
      { title: '你说清楚要什么', desc: '一句话就够。任务进入队列，状态是', code: 'queued', tail: '。' },
      { title: 'agent 在沙箱里动手', desc: '每个任务一个隔离环境，写代码、装依赖、跑起来。状态 ', code: 'running', tail: '。' },
      { title: 'FinalCheck 验收后交付', desc: '打开页面检查结果，通过后才给链接。', code: 'verifying → done', tail: '' },
    ],
  },
  cta: {
    title: '来做你的第一个网页。',
    desc: '现在是邀请制内测，有邀请码就能注册，额度够你试好几个想法。',
    register: '用邀请码注册',
    login: '已有账号，登录',
  },
  footer: {
    about: '说一句话，网站就上线了。agent 内核来自 FinalCheck。',
    product: '产品',
    site: '网站',
    gallery: '作品',
    office: 'PPT / Word / Excel',
    videoReview: '视频与代码审查',
    learn: '了解',
    finalcheck: 'FinalCheck 验收',
    how: '工作方式',
    desktop: 'FinalCheck 桌面版',
    account: '账户',
    register: '注册',
    login: '登录',
    base: '© 2026 fcloud · 运行在 k3s 上 · agent 内核',
  },
  langSwitch: 'EN',
};

const en: LandingCopy = {
  docTitle: 'fcloud — Say one sentence, your site is live',
  homeAria: 'fcloud home',
  nav: { gallery: 'Gallery', products: 'Products', finalcheck: 'FinalCheck', how: 'How it works', login: 'Log in', register: 'Sign up with invite' },
  stages: { queued: 'Queued', running: 'Running', verifying: 'FinalCheck verifying', done: 'Done' },
  tries: ['café landing page', 'portfolio', 'club recruitment page', 'Q3 review deck'],
  tryPrompt: (label) => `Make me a ${label}`,
  defaultPrompt: 'Make a landing page for my café',
  defaultResultTitle: 'Café landing page',
  hero: {
    pillTag: 'BETA',
    pill: 'Invite-only beta is open',
    titleA: 'Say one sentence.',
    titleB: 'Your site is ',
    titleEm: 'live',
    titleEnd: '.',
    ledeA: 'Describe the page you want. fcloud writes it, runs it, checks its own work, and hands you ',
    ledeB: 'a link you can share right away',
    ledeC: '. Slides, Word, Excel and explainer videos work the same way: one sentence is enough.',
    label: 'What do you want?',
    placeholder: 'Describe what you want…',
    go: 'Generate',
    try: 'Try',
    pass: 'Verified',
    demoNote: 'Homepage animation only. No task was actually submitted.',
    again: 'Try another',
  },
  facts: [
    { big: '1', unit: 'link', text: 'Live as soon as it is done, opens for anyone' },
    { big: '50+', unit: 'templates', text: 'Pick one, fill a few blanks, go' },
    { big: '6', unit: 'outputs', text: 'Sites, slides, Word, Excel, video, code review' },
    { big: '100%', unit: 'verified', text: 'Everything passes FinalCheck before delivery' },
  ],
  gallery: {
    eyebrow: 'Gallery',
    titleA: 'Every one of these',
    titleB: 'came from a single sentence.',
    sub: 'Not mock-ups: each one is a real page you can open.',
    alt: (name) => `${name} (a page generated by fcloud)`,
    names: {
      'hot-air-balloon-rides-website': 'Dawn Balloon Rides',
      'perfume-product-page': 'Perfume Product Page',
      'portfolio-brutal': 'Designer Portfolio',
      'sushi-omakase-restaurant-website': 'Sushi Omakase',
      'cafe-warm': 'Corner Café',
      'techno-club-night-event-page': 'Techno Acid Night',
      'ai-launch': 'AI Product Launch',
      'blog-glass': 'Personal Homepage',
      '3d-photo-gallery': '3D Photo Gallery',
      'event-playful': 'Event Sign-up',
      'snow-globe-toy': 'Snow Globe Toy',
      'dashboard-data': 'Data Dashboard',
      'y2k-chrome-fashion-drop-page': 'Y2K Chrome Drop',
      'saas-swiss': 'SaaS Website',
      '3d-cathedral-light-tour': 'Gothic Cathedral Light Tour',
      'app-glass': 'App Landing Page',
      'shop-swiss': 'Small Online Shop',
      'explainer-cinema': 'Interactive Explainer',
    },
  },
  products: { eyebrow: 'Products', title: 'What it does best: websites.' },
  site: {
    title: 'A good-looking site, plus a link.',
    desc: 'Landing pages, event pages, portfolios, small-business sites. It is hosted the moment it is done, so what you get is a link: drop it in a group chat, add it to your CV, print it as a QR code. It opens on phones and laptops alike.',
    spec: [
      { dt: 'URL', dd: SITE_URL, code: true },
      { dt: 'Delivery', dd: 'Hosted for you, no server to buy' },
      { dt: 'Changes', dd: 'Ask for a change in one sentence; every version gets its own link' },
    ],
  },
  more: {
    eyebrow: 'Also',
    titleA: 'Assignments, reports, spreadsheets:',
    titleB: 'easy wins.',
    items: {
      slides: { title: 'Slide decks', desc: 'Reports, pitches, lectures. An editable .pptx, plus a PDF.' },
      docx: { title: 'Word documents', desc: 'Weekly reports, proposals, CVs, meeting notes, formatted and ready to hand in.' },
      xlsx: { title: 'Excel sheets', desc: 'Budgets, schedules, inventory, attendance. Formulas and charts stay live.' },
      video: { title: 'Explainer videos', desc: 'Explainers, product demos, intros and outros, rendered to mp4.' },
    },
    alt: (title) => `${title} example`,
    reviewNote: '↳ assignment instead of comparison: always false',
    reviewTitle: 'Line-by-line review',
    reviewDesc: 'Share a repo or a change and get each issue spelled out: what is wrong, why, and how to fix it.',
  },
  engine: {
    titleA: 'Before delivery,',
    titleB: 'it passes FinalCheck.',
    desc: 'Written is not the same as done. Before anything reaches you, the agent checks its own work:',
    checks: [
      'Opens the page and confirms it loads without errors',
      'Goes through your request point by point to catch anything missed',
      'Starts over automatically if it fails, up to three runs per task',
    ],
    state: 'Status',
  },
  how: {
    eyebrow: 'How it works',
    title: 'How a task gets done',
    steps: [
      { title: 'You say what you want', desc: 'One sentence is enough. The task joins the queue with status ', code: 'queued', tail: '.' },
      { title: 'The agent works in a sandbox', desc: 'Each task gets its own isolated environment to write code, install dependencies and run it. Status ', code: 'running', tail: '.' },
      { title: 'Delivered after FinalCheck', desc: 'It opens the result and checks it; you only get the link once it passes. ', code: 'verifying → done', tail: '' },
    ],
  },
  cta: {
    title: 'Build your first page.',
    desc: 'We are in invite-only beta. With an invite code you can sign up, and the free allowance covers several ideas.',
    register: 'Sign up with invite',
    login: 'I have an account',
  },
  footer: {
    about: 'Say one sentence and your site is live. The agent core comes from FinalCheck.',
    product: 'Product',
    site: 'Websites',
    gallery: 'Gallery',
    office: 'Slides / Word / Excel',
    videoReview: 'Video & code review',
    learn: 'Learn',
    finalcheck: 'FinalCheck',
    how: 'How it works',
    desktop: 'FinalCheck desktop',
    account: 'Account',
    register: 'Sign up',
    login: 'Log in',
    base: '© 2026 fcloud · runs on k3s · agent core',
  },
  langSwitch: '中文',
};

export const LANDING_COPY: Record<Lang, LandingCopy> = { zh, en };
