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

const TRIES = ['咖啡店介绍页', 'Q3 复盘幻灯片', '30 秒产品短片'] as const;

/** 四种产物（原型 products 区）。文案逐字照抄。 */
const PRODUCTS = [
  {
    shape: 'site',
    kind: 'Website',
    title: '网站',
    desc: '介绍页、活动页、作品集。做完直接托管，发链接给别人就能看。',
    spec: [
      { dt: '地址', dd: 'fcloud-files.cncloud.uk/p/<id>/', code: true },
      { dt: '交付', dd: '静态托管，打开即用' },
    ],
    cap: 'SITE · 1280 × 800',
  },
  {
    shape: 'slides',
    kind: 'Slides',
    title: '幻灯片',
    desc: '给一个主题或一段材料，得到一套可下载、可编辑的 .pptx 演示文稿（同时生成 PDF）。',
    spec: [
      { dt: '比例', dd: '16:9' },
      { dt: '交付', dd: '.pptx + PDF' },
    ],
    cap: 'SLIDES · 16 : 9',
  },
  {
    shape: 'video',
    kind: 'Video',
    title: '视频',
    desc: '短片、产品演示、讲解动画。用网页做画面，渲染成能播放的视频文件。',
    spec: [
      { dt: '流程', dd: 'HTML 合成 → 渲染' },
      { dt: '格式', dd: 'mp4', code: true },
    ],
    cap: 'VIDEO · 03:10',
  },
  {
    shape: 'review',
    kind: 'Code review',
    title: '代码审查',
    desc: '贴一个仓库或改动，agent 逐条指出问题，说明为什么错、怎么改。',
    spec: [
      { dt: '每一条', dd: '问题 · 位置 · 修复建议' },
      { dt: '输入', dd: '仓库链接或一段 diff' },
    ],
    cap: 'REVIEW · 8 处改动',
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
              得到一个<em>验收过</em>的网站。
            </h1>
            <p className="lede">
              fcloud 的 agent 内核来自 <b>FinalCheck</b>。它在隔离沙箱里写代码、跑起来，交付前自己打开页面逐项验收，通过了才给你链接。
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
                <button key={label} type="button" onClick={() => setPrompt(`做一个${label}`)}>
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
              4<small>种产物</small>
            </b>
            <span>网站、幻灯片、视频、代码审查</span>
          </div>
          <div>
            <b>
              1:1<small>沙箱</small>
            </b>
            <span>每个任务一个隔离环境，用完即删</span>
          </div>
          <div>
            <b>
              ≤3<small>次尝试</small>
            </b>
            <span>失败自动重来，不用你盯着</span>
          </div>
          <div>
            <b>
              100%<small>验收</small>
            </b>
            <span>每个产物交付前都过 FinalCheck</span>
          </div>
        </div>

        <div className="intro" id="products">
          <div className="eyebrow">产品</div>
          <h2>一句话进去，四种东西出来。</h2>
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
          <h2>现在是邀请制。</h2>
          <p>有邀请码就可以注册，额度够用来试几个想法。</p>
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
              <p className="f-about">说一句话，得到一个验收过的产物。agent 内核来自 FinalCheck。</p>
            </div>
            <div>
              <h4>产品</h4>
              <ul>
                <li>
                  <a href="#products">网站</a>
                </li>
                <li>
                  <a href="#products">幻灯片</a>
                </li>
                <li>
                  <a href="#products">视频</a>
                </li>
                <li>
                  <a href="#products">代码审查</a>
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
