import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import '../landing/landing.css';
import type { ParticleMode, ParticleSkyHandle } from '../landing/particles.js';
import { LANDING_COPY } from '../landing/copy.js';
import { I18nProvider, useI18n } from '../i18n.js';
import { localizedCover, localizedDemoUrl } from '../workbench/template-demos-en.js';

// 字体自托管（不走 Google Fonts：国内访问不稳定）。只装用到的字重。
// 中文字体不打包（太大），用原型里的回退栈：Noto Serif SC → Songti SC → STSong → serif。
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/cormorant-garamond/500-italic.css';
import '@fontsource/cormorant-garamond/600-italic.css';

/** 状态机的四个阶段（原型 #states）。文案在 landing/copy.ts。 */
const STAGES = ['queued', 'running', 'verifying', 'done'] as const;
type StageKey = (typeof STAGES)[number];

/**
 * 作品墙：都是 fcloud 做出来的真网页，随 web 镜像发布在 /templates/<id>/，点开就能看。
 * 两行反向滚动；封面是真实渲染截图（web/public/templates/<id>.webp）。
 */
const GALLERY: readonly string[] = [
  'hot-air-balloon-rides-website', 'perfume-product-page', 'portfolio-brutal', 'sushi-omakase-restaurant-website',
  'cafe-warm', 'techno-club-night-event-page', 'ai-launch', 'blog-glass', '3d-photo-gallery',
  'event-playful', 'snow-globe-toy', 'dashboard-data', 'y2k-chrome-fashion-drop-page', 'saas-swiss',
  '3d-cathedral-light-tour', 'app-glass', 'shop-swiss', 'explainer-cinema',
];
const GALLERY_ROWS = [GALLERY.slice(0, 9), GALLERY.slice(9)] as const;

/** 网页之外也能做的五样（真实封面）。 */
const MORE = [
  { key: 'slides', kind: 'Slides', ext: '.pptx', img: '/templates/deck-pitch.webp' },
  { key: 'docx', kind: 'Word', ext: '.docx', img: '/templates/doc-proposal.webp' },
  { key: 'xlsx', kind: 'Excel', ext: '.xlsx', img: '/templates/xls-sales.webp' },
  { key: 'video', kind: 'Video', ext: '.mp4', img: '/templates/video-explainer.webp' },
] as const;


const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function LandingPage(): React.JSX.Element {
  return <I18nProvider><LandingInner /></I18nProvider>;
}

function LandingInner(): React.JSX.Element {
  const { lang, setLang } = useI18n();
  const c = LANDING_COPY[lang];
  useEffect(() => { document.title = c.docTitle; }, [c]);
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
  const [resultTitle, setResultTitle] = useState(c.defaultResultTitle);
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
    const text = prompt.trim() || c.defaultPrompt;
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
          <a className="mark" href="#top" aria-label={c.homeAria}>
            <svg aria-hidden="true">
              <use href="#fc" />
            </svg>
            fcloud
          </a>
          <div className="links">
            <a href="#gallery">{c.nav.gallery}</a>
            <a href="#products">{c.nav.products}</a>
            <a href="#finalcheck">{c.nav.finalcheck}</a>
            <a href="#how">{c.nav.how}</a>
          </div>
          <div className="nav-r">
            <button type="button" className="lang-switch" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}>
              {c.langSwitch}
            </button>
            <Link className="plain" to="/login">
              {c.nav.login}
            </Link>
            <Link className="nav-cta" to="/register">
              {c.nav.register}
            </Link>
          </div>
        </div>
      </nav>

      <div className="wrap" id="top">
        <header className="hero" data-shape="hero">
          <div>
            <Link className="pill" to="/register">
              <b>{c.hero.pillTag}</b>{c.hero.pill}<span>→</span>
            </Link>
            <h1>
              {c.hero.titleA}
              <br />
              {c.hero.titleB}<em>{c.hero.titleEm}</em>{c.hero.titleEnd}
            </h1>
            <p className="lede">
              {c.hero.ledeA}<b>{c.hero.ledeB}</b>{c.hero.ledeC}
            </p>
            <form className="ask" ref={askRef} onSubmit={(e) => void onGenerate(e)} autoComplete="off">
              <label htmlFor="prompt" hidden>
                {c.hero.label}
              </label>
              <input
                id="prompt"
                name="prompt"
                maxLength={80}
                placeholder={c.hero.placeholder}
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
                {c.hero.go}
                <svg aria-hidden="true">
                  <use href="#arrow" />
                </svg>
              </button>
            </form>
            <div className="tries">
              <span>{c.hero.try}</span>
              {c.tries.map((label) => (
                <button key={label} type="button" onClick={() => setPrompt(c.tryPrompt(label))}>
                  {label}
                </button>
              ))}
            </div>
            <ol className="states" aria-live="polite">
              {STAGES.map((s) => {
                // 原型的 mark()：当前项 .on，当前项之前的都是 .past
                const currentIndex = stage ? STAGES.indexOf(stage) : -1;
                const index = STAGES.indexOf(s);
                const className = index === currentIndex ? 'on' : currentIndex >= 0 && index < currentIndex ? 'past' : undefined;
                return (
                  <li key={s} data-s={s} className={className}>
                    {c.stages[s]}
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
                  {c.hero.pass}
                </span>
              </div>
              <div className="site">
                <h3>{resultTitle}</h3>
                <p>{c.hero.demoNote}</p>
                <div className="blocks">
                  <span />
                  <span />
                  <span />
                </div>
                <button className="again" type="button" onClick={onAgain}>
                  {c.hero.again}
                </button>
              </div>
            </div>
          </div>
        </header>

        <div className="facts">
          {c.facts.map((fact) => (
            <div key={fact.big}>
              <b>
                {fact.big}<small>{fact.unit}</small>
              </b>
              <span>{fact.text}</span>
            </div>
          ))}
        </div>

        <section className="gallery" id="gallery" data-shape="nebula" aria-labelledby="gallery-h">
          <div className="intro">
            <div className="eyebrow">{c.gallery.eyebrow}</div>
            <h2 id="gallery-h">
              {c.gallery.titleA}
              <br />
              {c.gallery.titleB}
            </h2>
            <p className="sub">{c.gallery.sub}</p>
          </div>
          {GALLERY_ROWS.map((row, r) => (
            <div className={`marquee${r ? ' rev' : ''}`} key={r}>
              <ul>
                {[...row, ...row].map((id, i) => { const name = c.gallery.names[id] ?? id; return (
                  <li key={`${id}-${i}`} aria-hidden={i >= row.length ? true : undefined}>
                    <a href={localizedDemoUrl(`/templates/${id}/`, lang)} target="_blank" rel="noreferrer" tabIndex={i >= row.length ? -1 : undefined}>
                      <span className="chrome">
                        <i />
                        <i />
                        <i />
                        <span>{name}</span>
                      </span>
                      <img src={localizedCover(`/templates/${id}.webp`, lang)} alt={c.gallery.alt(name)} loading="lazy" decoding="async" width={480} height={300} />
                    </a>
                  </li>
                ); })}
              </ul>
            </div>
          ))}
        </section>

        <div className="intro" id="products">
          <div className="eyebrow">{c.products.eyebrow}</div>
          <h2>{c.products.title}</h2>
        </div>

        <section className="product" data-shape="site">
          <div className="copy">
            <div className="kind">Website</div>
            <h3>{c.site.title}</h3>
            <p>{c.site.desc}</p>
            <dl className="spec">
              {c.site.spec.map((row) => (
                <div key={row.dt}>
                  <dt>{row.dt}</dt>
                  <dd>{row.code ? <code>{row.dd}</code> : row.dd}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div className="stage" data-cap="SITE · 1280 × 800" />
        </section>

        <section className="more" data-shape="nebula" aria-labelledby="more-h">
          <div className="intro">
            <div className="eyebrow">{c.more.eyebrow}</div>
            <h2 id="more-h">
              {c.more.titleA}
              <br />
              {c.more.titleB}
            </h2>
          </div>
          <ul className="more-grid">
            {MORE.map((m) => (
              <li key={m.key}>
                <div className="cover">
                  <img src={m.img} alt={c.more.alt(c.more.items[m.key].title)} loading="lazy" decoding="async" width={600} height={375} />
                  <span className="ext">{m.ext}</span>
                </div>
                <div className="kind">{m.kind}</div>
                <h3>{c.more.items[m.key].title}</h3>
                <p>{c.more.items[m.key].desc}</p>
              </li>
            ))}
            <li className="review">
              <pre className="cover code" aria-hidden="true">
                <span className="del">- if (user = null) return</span>
                {'\n'}
                <span className="add">+ if (user === null) return</span>
                {'\n\n'}
                <span className="note">{c.more.reviewNote}</span>
              </pre>
              <div className="kind">Code review</div>
              <h3>{c.more.reviewTitle}</h3>
              <p>{c.more.reviewDesc}</p>
            </li>
          </ul>
        </section>

        <section className="product engine" id="finalcheck" data-shape="logo" data-verify="1">
          <div className="copy">
            <div className="kind">The final check</div>
            <h3>
              {c.engine.titleA}
              <br />
              {c.engine.titleB}
            </h3>
            <p>{c.engine.desc}</p>
            <ul className="checks">
              {c.engine.checks.map((line) => <li key={line}>{line}</li>)}
            </ul>
            <dl className="spec">
              <div>
                <dt>{c.engine.state}</dt>
                <dd>
                  <code>running → verifying → done</code>
                </dd>
              </div>
            </dl>
          </div>
          <div className="stage" data-cap="FINALCHECK · PASS" />
        </section>

        <section className="how" id="how" data-shape="nebula">
          <div className="eyebrow">{c.how.eyebrow}</div>
          <h2>{c.how.title}</h2>
          <ol className="steps">
            {c.how.steps.map((s) => (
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
          <h2>{c.cta.title}</h2>
          <p>{c.cta.desc}</p>
          <div className="btns">
            <Link className="btn primary" to="/register">
              {c.cta.register}
              <svg aria-hidden="true">
                <use href="#arrow" />
              </svg>
            </Link>
            <Link className="btn" to="/login">
              {c.cta.login}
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
              <p className="f-about">{c.footer.about}</p>
            </div>
            <div>
              <h4>{c.footer.product}</h4>
              <ul>
                <li>
                  <a href="#products">{c.footer.site}</a>
                </li>
                <li>
                  <a href="#gallery">{c.footer.gallery}</a>
                </li>
                <li>
                  <a href="#more-h">{c.footer.office}</a>
                </li>
                <li>
                  <a href="#more-h">{c.footer.videoReview}</a>
                </li>
              </ul>
            </div>
            <div>
              <h4>{c.footer.learn}</h4>
              <ul>
                <li>
                  <a href="#finalcheck">{c.footer.finalcheck}</a>
                </li>
                <li>
                  <a href="#how">{c.footer.how}</a>
                </li>
                <li>
                  <a href="https://github.com/seaninai/finalcheck">{c.footer.desktop}</a>
                </li>
              </ul>
            </div>
            <div>
              <h4>{c.footer.account}</h4>
              <ul>
                <li>
                  <Link to="/register">{c.footer.register}</Link>
                </li>
                <li>
                  <Link to="/login">{c.footer.login}</Link>
                </li>
              </ul>
            </div>
          </div>
          <div className="wordmark" aria-hidden="true">
            fcloud
          </div>
          <div className="f-base">
            <span>
              {c.footer.base} <b>FinalCheck</b>
            </span>
          </div>
        </footer>
      </div>
    </div>
  );
}
