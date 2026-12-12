import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import '../landing/landing.css';
import type { ParticleMode, ParticleSkyHandle } from '../landing/particles.js';

// 字体自托管（不走 Google Fonts：国内访问不稳定）。只装用到的字重。
// 中文字体不打包（太大），用原型里的回退栈：Noto Serif SC → Songti SC → STSong → serif。
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/cormorant-garamond/500-italic.css';
import '@fontsource/cormorant-garamond/600-italic.css';

/** 状态机的四个阶段（原型 #states）。 */
const STAGES = [
  { key: 'queued', label: '排队中' },
  { key: 'running', label: '运行中' },
  { key: 'verifying', label: 'FinalCheck 验收中' },
  { key: 'done', label: '已完成' },
] as const;
type StageKey = (typeof STAGES)[number]['key'];

const TRIES = ['咖啡店介绍页', '个人作品集', '社团招新页', 'Q3 复盘 PPT'] as const;

/**
 * 作品墙：都是 fcloud 做出来的真网页，随 web 镜像发布在 /templates/<id>/，点开就能看。
 * 两行反向滚动；封面是真实渲染截图（web/public/templates/<id>.webp）。
 */
const GALLERY: ReadonlyArray<readonly [string, string]> = [
  ['hot-air-balloon-rides-website', '黎明热气球'],
  ['perfume-product-page', '香水单品页'],
  ['portfolio-brutal', '设计师作品集'],
  ['sushi-omakase-restaurant-website', '寿司 Omakase'],
  ['cafe-warm', '街角咖啡馆'],
  ['techno-club-night-event-page', 'Techno 酸性之夜'],
  ['ai-launch', 'AI 产品发布'],
  ['blog-glass', '个人主页'],
  ['3d-photo-gallery', '3D 摄影走廊'],
  ['event-playful', '活动报名页'],
  ['snow-globe-toy', '雪景球玩具'],
  ['dashboard-data', '数据仪表盘'],
  ['y2k-chrome-fashion-drop-page', 'Y2K 铬色发售'],
  ['saas-swiss', 'SaaS 官网'],
  ['3d-cathedral-light-tour', '哥特教堂光之旅'],
  ['app-glass', 'App 落地页'],
  ['shop-swiss', '小店电商'],
  ['explainer-cinema', '互动科普页'],
];
const GALLERY_ROWS = [GALLERY.slice(0, 9), GALLERY.slice(9)] as const;

/** 网页之外也能做的五样（真实封面）。 */
const MORE = [
  { key: 'slides', kind: 'Slides', title: 'PPT', desc: '汇报、路演、课件。可编辑的 .pptx，同时给一份 PDF。', ext: '.pptx', img: '/templates/deck-pitch.webp' },
  { key: 'docx', kind: 'Word', title: 'Word 文档', desc: '周报、方案、简历、会议纪要，排版好直接能交。', ext: '.docx', img: '/templates/doc-proposal.webp' },
  { key: 'xlsx', kind: 'Excel', title: 'Excel 表格', desc: '预算、进度、库存、考勤。公式和图表都是活的。', ext: '.xlsx', img: '/templates/xls-sales.webp' },
  { key: 'video', kind: 'Video', title: '讲解视频', desc: '知识讲解、产品演示、片头片尾，渲染成 mp4。', ext: '.mp4', img: '/templates/video-explainer.webp' },
] as const;

/** 主打：网页（粒子在这一节拼出浏览器窗口）。 */
const PRODUCTS = [
  {
    shape: 'site',
    kind: 'Website',
    title: '好看的网页，外加一个网址。',
    desc: '介绍页、活动页、作品集、小店官网。做完自动托管上线，你拿到的是一个链接 —— 发到群里、贴进简历、印成二维码，手机电脑都能直接打开。',
    spec: [
      { dt: '地址', dd: 'fcloud-files.cncloud.uk/p/<id>/', code: true },
      { dt: '交付', dd: '托管上线，不用买服务器' },
      { dt: '修改', dd: '接着说一句就改，每一版都有自己的网址' },
    ],
    cap: 'SITE · 1280 × 800',
  },
] as const;

const STEPS = [
  { title: '你说清楚要什么', desc: '一句话就够。任务进入队列，状态是', code: 'queued', tail: '。' },
  { title: 'agent 在沙箱里动手', desc: '每个任务一个隔离环境，写代码、装依赖、跑起来。状态 ', code: 'running', tail: '。' },
  { title: 'FinalCheck 验收后交付', desc: '打开页面检查结果，通过后才给链接。', code: 'verifying → done', tail: '', last: true },
] as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function LandingPage(): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const heroStageRef = useRef<HTMLDivElement>(null);
  const askRef = useRef<HTMLFormElement>(null);
  const goRef = useRef<HTMLButtonElement>(null);
  const skyRef = useRef<ParticleSkyHandle | null>(null);
  const navRef = useRef<HTMLElement>(null);

  const [prompt, setPrompt] = useState('');
  const [stage, setStage] = useState<StageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [resultVisible, setResultVisible] = useState(false);
  const [resultIn, setResultIn] = useState(false);
  const [resultTitle, setResultTitle] = useState('咖啡店介绍页');
  const [resultUrl, setResultUrl] = useState('fcloud-files.cncloud.uk/p/');

  /** 卸载时的清理句柄（动效里用到）。 */
  const timersRef = useRef<number[]>([]);

  // ---------- 粒子画布：动态 import，只在首页加载 ----------
  useEffect(() => {
    let cancelled = false;
    let handle: ParticleSkyHandle | null = null;
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // 动态 import 让 three 单独成为一个 chunk：/login、/app 不会下载它（issue #25 要求）
    void import('../landing/particles.js')
      .then(async ({ mountParticleSky }) => {
        if (cancelled) return;
        const root = rootRef.current;
        const canvas = canvasRef.current;
        const heroStage = heroStageRef.current;
        const askBox = askRef.current;
        const goButton = goRef.current;
        if (!root || !canvas || !heroStage || !askBox || !goButton) return;

        try {
          handle = await mountParticleSky({ canvas, root, heroStage, askBox, goButton });
        } catch {
          handle = null;
        }
        if (cancelled) {
          handle?.dispose();
          return;
        }
        // WebGL 不可用时挂 no-webgl，走 CSS 渐变兜底（原型的 .no-webgl）
        if (!handle) root.classList.add('no-webgl');
        skyRef.current = handle;

        // 初始 hero 模式（原型的 step(true) 之前就是 nebula）
        if (!reduce && handle) handle.setMode('nebula');
      })
      .catch(() => {
        // 动态 import 失败（离线 / chunk 404）：同样走 CSS 兜底，不要让整页崩掉
        if (!cancelled) rootRef.current?.classList.add('no-webgl');
      });

    return () => {
      cancelled = true;
      handle?.dispose();
      skyRef.current = null;
    };
  }, []);

  // 原型的 idle()：输入框有内容且聚焦 → gather，否则 nebula
  useEffect(() => {
    if (resultVisible || busy) return;
    const text = prompt.trim();
    const focused = document.activeElement === document.getElementById('prompt');
    skyRef.current?.setMode(focused && text ? 'gather' : 'nebula');
  }, [prompt, busy, resultVisible]);

  // 导航栏滚动后加 .scrolled（原型的 onScroll）
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onScroll = (): void => {
      nav.classList.toggle('scrolled', window.scrollY > 8);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // 快捷键：「/」聚焦输入框（原型的 keydown）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const el = document.activeElement;
      const tag = el?.tagName ?? '';
      if (e.key === '/' && el !== document.getElementById('prompt') && !/INPUT|TEXTAREA/.test(tag)) {
        e.preventDefault();
        document.getElementById('prompt')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 卸载时清掉所有定时器，避免在 /app 上还残留状态更新
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.length = 0;
    };
  }, []);

  const wait = (ms: number): Promise<void> => sleep(ms);

  /** 生成演示（原型 form submit 的完整流程；仍是演示，不接真实接口）。 */
  async function onGenerate(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setResultIn(false);
    setResultVisible(false);
    const text = prompt.trim() || '给我的咖啡店做一个介绍页';
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const ms = (v: number): number => (reduce ? 0 : v);

    skyRef.current?.setMode('collapse');
    setStage('queued');
    await wait(ms(800));
    skyRef.current?.setMode('site');
    setStage('running');
    await wait(ms(1600));
    skyRef.current?.setMode('logo');
    setStage('verifying');
    await wait(ms(1700));
    skyRef.current?.setMode('site');
    await wait(ms(700));

    const id = Math.random().toString(36).slice(2, 10);
    const full = `fcloud-files.cncloud.uk/p/${id}/`;
    setResultTitle(text);
    setResultUrl(reduce ? full : '');
    setResultVisible(true);
    requestAnimationFrame(() => setResultIn(true));

    if (!reduce) {
      for (let i = 0; i <= full.length; i++) {
        setResultUrl(full.slice(0, i));
        await wait(20);
      }
    }
    setStage('done');
    setBusy(false);
  }

  function onAgain(): void {
    setResultIn(false);
    setResultVisible(false);
    setStage(null);
    setPrompt('');
    skyRef.current?.setMode('nebula');
    document.getElementById('prompt')?.focus();
  }

  return (
    <div className="landing" ref={rootRef}>
      <canvas className="sky" ref={canvasRef} aria-hidden="true" />

      {/* F✓C 标志与箭头（原型的 svg symbol） */}
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
        <defs>
          <linearGradient id="au" gradientUnits="userSpaceOnUse" x1="130" y1="130" x2="440" y2="390">
            <stop offset="0" stopColor="#f0d29c" />
            <stop offset=".55" stopColor="#d9a95c" />
            <stop offset="1" stopColor="#b8843e" />
          </linearGradient>
          <symbol id="fc" viewBox="110 130 350 260">
            <g
              fill="none"
              stroke="url(#au)"
              strokeWidth="30"
              strokeLinecap="round"
              strokeLinejoin="round"
              transform="translate(-14 0)"
            >
              <path d="M140 362 V196 q0 -44 44 -44 H226" />
              <path d="M140 258 H208" />
              <path d="M392 200 A88 88 0 1 0 374 338" />
              <path d="M356 272 L384 300 L436 240" />
            </g>
          </symbol>
          <symbol id="arrow" viewBox="0 0 14 14">
            <path
              d="M2 7h9.5M7.5 3l4 4-4 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </symbol>
        </defs>
      </svg>

      <nav className="nav" ref={navRef}>
        <div className="nav-in">
          <a className="mark" href="#top" aria-label="fcloud 首页">
            <svg aria-hidden="true">
              <use href="#fc" />
            </svg>
            fcloud
          </a>
          <div className="links">
            <a href="#gallery">作品</a>
            <a href="#products">产品</a>
            <a href="#finalcheck">FinalCheck 验收</a>
            <a href="#how">工作方式</a>
          </div>
          <div className="nav-r">
            <Link className="plain" to="/login">
              登录
            </Link>
            <Link className="nav-cta" to="/register">
              用邀请码注册
            </Link>
          </div>
        </div>
      </nav>

      <div className="wrap" id="top">
        <header className="hero" data-shape="hero">
          <div>
            <Link className="pill" to="/register">
              <b>BETA</b>邀请制内测进行中<span>→</span>
            </Link>
            <h1>
              说一句话，
              <br />
              网站<em>就上线了</em>。
            </h1>
            <p className="lede">
              描述你想要的页面，fcloud 写好、跑起来、自己验收一遍，然后给你一个<b>能直接分享的网址</b>。PPT、Word、Excel 和讲解视频也一样，一句话就够。
            </p>
            <form className="ask" ref={askRef} onSubmit={(e) => void onGenerate(e)} autoComplete="off">
              <label htmlFor="prompt" hidden>
                你想要什么
              </label>
              <input
                id="prompt"
                name="prompt"
                maxLength={80}
                placeholder="描述你想要的东西…"
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  skyRef.current?.kick();
                }}
                onFocus={() => skyRef.current?.setMode(prompt.trim() ? 'gather' : 'nebula')}
                onBlur={() => skyRef.current?.setMode('nebula')}
              />
              <kbd>/</kbd>
              <button className="go" ref={goRef} type="submit" disabled={busy}>
                生成
                <svg aria-hidden="true">
                  <use href="#arrow" />
                </svg>
              </button>
            </form>
            <div className="tries">
              <span>试试</span>
              {TRIES.map((label) => (
                <button key={label} type="button" onClick={() => setPrompt(`帮我做一个${label}`)}>
                  {label}
                </button>
              ))}
            </div>
            <ol className="states" aria-live="polite">
              {STAGES.map((s) => {
                // 原型的 mark()：当前项 .on，当前项之前的都是 .past
                const currentIndex = stage ? STAGES.findIndex((x) => x.key === stage) : -1;
                const index = STAGES.findIndex((x) => x.key === s.key);
                const className = index === currentIndex ? 'on' : currentIndex >= 0 && index < currentIndex ? 'past' : undefined;
                return (
                  <li key={s.key} data-s={s.key} className={className}>
                    {s.label}
                  </li>
                );
              })}
            </ol>
          </div>
          <div className="stage" ref={heroStageRef} data-cap="PREVIEW · 1280 × 800">
            <div className={`result${resultIn ? ' in' : ''}`} hidden={!resultVisible}>
              <div className="bar">
                <i />
                <i />
                <i />
                <span className="url">{resultUrl}</span>
                <span className="pass">
                  <svg viewBox="0 0 12 12" aria-hidden="true">
                    <path
                      d="M2 6.5l2.6 2.6L10 3.5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  验收通过
                </span>
              </div>
              <div className="site">
                <h3>{resultTitle}</h3>
                <p>首页动效演示，没有真的提交任务。</p>
                <div className="blocks">
                  <span />
                  <span />
                  <span />
                </div>
                <button className="again" type="button" onClick={onAgain}>
                  再说一句
                </button>
              </div>
            </div>
          </div>
        </header>

        <div className="facts">
          <div>
            <b>
              1<small>个网址</small>
            </b>
            <span>做完即上线，发给谁都能打开</span>
          </div>
          <div>
            <b>
              50+<small>模板</small>
            </b>
            <span>挑一个、填几个空，就能开做</span>
          </div>
          <div>
            <b>
              6<small>种产物</small>
            </b>
            <span>网页、PPT、Word、Excel、视频、代码审查</span>
          </div>
          <div>
            <b>
              100%<small>验收</small>
            </b>
            <span>每份交付前都过 FinalCheck</span>
          </div>
        </div>

        <section className="gallery" id="gallery" data-shape="nebula" aria-labelledby="gallery-h">
          <div className="intro">
            <div className="eyebrow">作品</div>
            <h2 id="gallery-h">
              这些，
              <br />
              都是一句话做出来的。
            </h2>
            <p className="sub">不是设计稿 —— 每一张都是能点开的真网页。</p>
          </div>
          {GALLERY_ROWS.map((row, r) => (
            <div className={`marquee${r ? ' rev' : ''}`} key={r}>
              <ul>
                {[...row, ...row].map(([id, name], i) => (
                  <li key={`${id}-${i}`} aria-hidden={i >= row.length ? true : undefined}>
                    <a href={`/templates/${id}/`} target="_blank" rel="noreferrer" tabIndex={i >= row.length ? -1 : undefined}>
                      <span className="chrome">
                        <i />
                        <i />
                        <i />
                        <span>{name}</span>
                      </span>
                      <img src={`/templates/${id}.webp`} alt={`${name}（fcloud 生成的网页）`} loading="lazy" decoding="async" width={480} height={300} />
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>

        <div className="intro" id="products">
          <div className="eyebrow">产品</div>
          <h2>最拿手的，是做网页。</h2>
        </div>

        {PRODUCTS.map((p) => (
          <section className="product" key={p.shape} data-shape={p.shape}>
            <div className="copy">
              <div className="kind">{p.kind}</div>
              <h3>{p.title}</h3>
              <p>{p.desc}</p>
              <dl className="spec">
                {p.spec.map((row) => (
                  <div key={row.dt}>
                    <dt>{row.dt}</dt>
                    <dd>{'code' in row && row.code ? <code>{row.dd}</code> : row.dd}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <div className="stage" data-cap={p.cap} />
          </section>
        ))}

        <section className="more" data-shape="nebula" aria-labelledby="more-h">
          <div className="intro">
            <div className="eyebrow">也能做</div>
            <h2 id="more-h">
              作业、汇报、表格，
              <br />
              顺手的事。
            </h2>
          </div>
          <ul className="more-grid">
            {MORE.map((m) => (
              <li key={m.key}>
                <div className="cover">
                  <img src={m.img} alt={`${m.title}示例`} loading="lazy" decoding="async" width={600} height={375} />
                  <span className="ext">{m.ext}</span>
                </div>
                <div className="kind">{m.kind}</div>
                <h3>{m.title}</h3>
                <p>{m.desc}</p>
              </li>
            ))}
            <li className="review">
              <pre className="cover code" aria-hidden="true">
                <span className="del">- if (user = null) return</span>
                {'\n'}
                <span className="add">+ if (user === null) return</span>
                {'\n\n'}
                <span className="note">↳ 赋值写成了比较，永远为假</span>
              </pre>
              <div className="kind">Code review</div>
              <h3>代码审查</h3>
              <p>贴一个仓库或改动，逐条指出问题：哪里错、为什么、怎么改。</p>
            </li>
          </ul>
        </section>

        <section className="product engine" id="finalcheck" data-shape="logo" data-verify="1">
          <div className="copy">
            <div className="kind">The final check</div>
            <h3>
              交付之前，
              <br />
              先过 FinalCheck。
            </h3>
            <p>写完不等于做完。每个产物在给你之前，agent 都要自己验一遍：</p>
            <ul className="checks">
              <li>打开页面，确认能访问、没有报错</li>
              <li>对照你的原话，逐项检查有没有漏</li>
              <li>没通过就自动重来，一个任务最多跑三次</li>
            </ul>
            <dl className="spec">
              <div>
                <dt>状态</dt>
                <dd>
                  <code>running → verifying → done</code>
                </dd>
              </div>
            </dl>
          </div>
          <div className="stage" data-cap="FINALCHECK · PASS" />
        </section>

        <section className="how" id="how" data-shape="nebula">
          <div className="eyebrow">工作方式</div>
          <h2>一个任务是怎么跑完的</h2>
          <ol className="steps">
            {STEPS.map((s) => (
              <li key={s.title}>
                <b>{s.title}</b>
                <span>
                  {s.desc}
                  <code>{s.code}</code>
                  {s.tail}
                </span>
              </li>
            ))}
          </ol>
        </section>

        <section className="cta" data-shape="nebula">
          <h2>来做你的第一个网页。</h2>
          <p>现在是邀请制内测，有邀请码就能注册，额度够你试好几个想法。</p>
          <div className="btns">
            <Link className="btn primary" to="/register">
              用邀请码注册
              <svg aria-hidden="true">
                <use href="#arrow" />
              </svg>
            </Link>
            <Link className="btn" to="/login">
              已有账号，登录
            </Link>
          </div>
        </section>

        <footer data-shape="nebula">
          <div className="f-grid">
            <div>
              <a className="mark" href="#top">
                <svg aria-hidden="true">
                  <use href="#fc" />
                </svg>
                fcloud
              </a>
              <p className="f-about">说一句话，网站就上线了。agent 内核来自 FinalCheck。</p>
            </div>
            <div>
              <h4>产品</h4>
              <ul>
                <li>
                  <a href="#products">网站</a>
                </li>
                <li>
                  <a href="#gallery">作品</a>
                </li>
                <li>
                  <a href="#more-h">PPT / Word / Excel</a>
                </li>
                <li>
                  <a href="#more-h">视频与代码审查</a>
                </li>
              </ul>
            </div>
            <div>
              <h4>了解</h4>
              <ul>
                <li>
                  <a href="#finalcheck">FinalCheck 验收</a>
                </li>
                <li>
                  <a href="#how">工作方式</a>
                </li>
                <li>
                  <a href="https://github.com/seaninai/finalcheck">FinalCheck 桌面版</a>
                </li>
              </ul>
            </div>
            <div>
              <h4>账户</h4>
              <ul>
                <li>
                  <Link to="/register">注册</Link>
                </li>
                <li>
                  <Link to="/login">登录</Link>
                </li>
              </ul>
            </div>
          </div>
          <div className="wordmark" aria-hidden="true">
            fcloud
          </div>
          <div className="f-base">
            <span>
              © 2026 fcloud · 运行在 k3s 上 · agent 内核 <b>FinalCheck</b>
            </span>
          </div>
        </footer>
      </div>
    </div>
  );
}
