// 首页粒子画布：移植自 docs/design/landing-prototype.html 的 <script> 段（设计已定稿，动效以原型为准）。
//
// 与原型的行为差异只有这些（issue #25 的要求，不是设计改动）：
// - three.js 从 npm 包引入，不再走 CDN（因此这个模块必须懒加载，别拖慢 /login、/app）。
// - 卸载时彻底释放：renderer.dispose、geometry/material dispose、移除全部监听、
//   cancelAnimationFrame、断开 ResizeObserver。
// - 进入 `prefers-reduced-motion` 时只渲染静态一帧（原型也是这样，这里保持）。
//
// 保留的原型行为：滚动切换粒子形状、鼠标斥力、切后台暂停、WebGL 不可用走 CSS 兜底、
// 手机宽度粒子数 9000。
import * as THREE from 'three';

/** 原型里的形状名。hero 区块用 'nebula' | 'gather' | 'collapse' | 'site' | 'logo'。 */
export type ParticleMode = 'nebula' | 'gather' | 'collapse' | 'site' | 'logo';

/** 区块形状（对应原型的 data-shape）。 */
export type SectionShape = 'hero' | 'site' | 'slides' | 'video' | 'review' | 'logo' | 'nebula';

export interface ParticleSkyHandle {
  /** 切 hero 的模式（原型的 heroMode）。 */
  setMode(mode: ParticleMode): void;
  /** 输入框敲字时把附近粒子推开（原型的 kick）。 */
  kick(): void;
  /** 重新测量并重绘（窗口尺寸变化后的静态帧）。 */
  redraw(): void;
  /** 彻底释放。重复调用安全。 */
  dispose(): void;
}

export interface ParticleSkyOptions {
  canvas: HTMLCanvasElement;
  /** 首页根节点：用来找 [data-shape] 区块与 hero 舞台。 */
  root: HTMLElement;
  heroStage: HTMLElement;
  /** 输入框外层容器：'gather' 模式的落点。 */
  askBox: HTMLElement;
  /** 生成按钮：'collapse' 模式的落点。 */
  goButton: HTMLElement;
}

const NEAR = 120;
const NEAR2 = NEAR * NEAR;

/** 建立一个二维画布取样器，把描边形状转成粒子目标点（与原型一致）。 */
function makeSampler() {
  const SW = 400;
  const SH = 250;
  return function sample(draw: (g: CanvasRenderingContext2D) => void): Float32Array {
    const c = document.createElement('canvas');
    c.width = SW;
    c.height = SH;
    const g = c.getContext('2d');
    if (!g) return new Float32Array(0);
    g.strokeStyle = '#fff';
    g.fillStyle = '#fff';
    g.lineWidth = 2.4;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    draw(g);
    const d = g.getImageData(0, 0, SW, SH).data;
    const pts: number[] = [];
    for (let y = 0; y < SH; y++) {
      for (let x = 0; x < SW; x++) {
        if (d[(y * SW + x) * 4 + 3]! > 110) pts.push(x, y);
      }
    }
    return Float32Array.from(pts);
  };
}

/** 原型里的 rr / line 两个绘图辅助。 */
function rr(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
  g.stroke();
}
function line(g: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  g.beginPath();
  g.moveTo(x1, y1);
  g.lineTo(x2, y2);
  g.stroke();
}

/**
 * 挂上粒子画布。返回控制句柄。
 *
 * 失败（WebGL 不可用 / 上下文创建失败）时返回 `null`：调用方据此加 `no-webgl` class
 * 走 CSS 兜底。这里不抛错——jsdom 下也必须能安全跑通。
 */
export async function mountParticleSky(opts: ParticleSkyOptions): Promise<ParticleSkyHandle | null> {
  const { canvas, root, heroStage, askBox, goButton } = opts;

  const reduce =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let W = window.innerWidth;
  let H = window.innerHeight;
  const cores = navigator.hardwareConcurrency || 4;
  const N = W < 700 ? 9000 : cores <= 4 ? 15000 : 24000;
  const A = Math.floor(N * 0.74);

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  } catch {
    return null;
  }

  const DPR = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(DPR);
  renderer.setSize(W, H, false);
  renderer.setClearColor(0x111113, 1);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-W / 2, W / 2, H / 2, -H / 2, -10, 10);

  const P = new Float32Array(N * 3);
  const V = new Float32Array(N * 2);
  const K = new Float32Array(A);
  const C = new Float32Array(N * 3);
  const S = new Float32Array(N);
  const RL = new Float32Array(N);
  const R = new Float32Array(N);
  const gR = new Float32Array(A);
  const gT = new Float32Array(A);
  const drift = new Float32Array((N - A) * 2);
  const depth = new Float32Array(N - A);

  const deep = [0.62, 0.47, 0.24];
  const gold = [0.84, 0.66, 0.36];
  const hi = [0.94, 0.82, 0.61];
  const ivory = [1, 0.96, 0.88];
  const mix = (a: number[], b: number[], t: number): number[] => [
    a[0]! + (b[0]! - a[0]!) * t,
    a[1]! + (b[1]! - a[1]!) * t,
    a[2]! + (b[2]! - a[2]!) * t,
  ];
  const gauss = (): number => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;

  for (let i = 0; i < N; i++) {
    P[i * 3] = (Math.random() - 0.5) * W;
    P[i * 3 + 1] = (Math.random() - 0.5) * H;
    const t = Math.random();
    const spark = Math.random() < 0.03;
    const c = spark ? ivory : t < 0.5 ? mix(deep, gold, t * 2) : mix(gold, hi, (t - 0.5) * 2);
    let b = i < A ? 0.42 + Math.random() * 0.4 : 0;
    if (i >= A) {
      const d = Math.random();
      depth[i - A] = d;
      b = 0.1 + d * 0.3;
    }
    C[i * 3] = c[0]! * b;
    C[i * 3 + 1] = c[1]! * b;
    C[i * 3 + 2] = c[2]! * b;
    S[i] = spark ? 2.8 : i < A ? 0.9 + Math.random() * 1.7 : 0.6 + depth[i - A]! * 1.6;
    RL[i] = i < A ? 1 : 0;
    R[i] = Math.random();
    if (i < A) {
      K[i] = 0.012 + Math.random() * 0.035;
      const arm = i % 3;
      const r = Math.pow(Math.random(), 0.62);
      gR[i] = r;
      gT[i] = arm * 2.094 + r * 4.4 + gauss() * 0.42 * (1 - r * 0.35);
    } else {
      const j = (i - A) * 2;
      drift[j] = (Math.random() - 0.5) * 0.1;
      drift[j + 1] = (Math.random() - 0.5) * 0.1;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(P, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(C, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(S, 1));
  geo.setAttribute('aRole', new THREE.BufferAttribute(RL, 1));

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uDpr: { value: DPR },
      uVerify: { value: 0 },
      uJade: { value: new THREE.Vector3(0.36, 0.72, 0.54) },
    },
    vertexShader: `attribute vec3 aColor;attribute float aSize;attribute float aRole;uniform float uDpr;uniform float uVerify;uniform vec3 uJade;varying vec3 vC;
    void main(){float l=dot(aColor,vec3(.35,.45,.2));vC=mix(aColor,uJade*l*1.9,uVerify*aRole);
    gl_PointSize=aSize*uDpr*2.2;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
    fragmentShader: `varying vec3 vC;void main(){float d=length(gl_PointCoord-.5);float a=smoothstep(.5,0.,d);a*=a;gl_FragColor=vec4(vC*a,a);}`,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const points = new THREE.Points(geo, mat);
  scene.add(points);

  // ---------- 形状取样（与原型逐字对应） ----------
  const sample = makeSampler();

  const SHAPES: Record<'site' | 'slides' | 'video' | 'review' | 'logo', Float32Array> = {
    site: sample((g) => {
      rr(g, 8, 8, 384, 234, 14);
      line(g, 8, 40, 392, 40);
      [26, 42, 58].forEach((x) => {
        g.beginPath();
        g.arc(x, 24, 4, 0, 7);
        g.fill();
      });
      rr(g, 86, 16, 220, 16, 8);
      g.lineWidth = 7;
      line(g, 36, 78, 250, 78);
      line(g, 36, 98, 190, 98);
      g.lineWidth = 2.4;
      line(g, 36, 118, 300, 118);
      rr(g, 36, 132, 84, 22, 11);
      [36, 146, 256].forEach((x) => rr(g, x, 170, 108, 58, 9));
    }),
    slides: sample((g) => {
      rr(g, 70, 14, 280, 172, 10);
      rr(g, 48, 32, 290, 182, 10);
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(28, 50, 300, 186);
      g.globalCompositeOperation = 'source-over';
      rr(g, 28, 50, 300, 186, 12);
      g.lineWidth = 8;
      line(g, 56, 90, 240, 90);
      g.lineWidth = 2.4;
      [124, 148, 172].forEach((y, i) => {
        g.beginPath();
        g.arc(62, y, 3.5, 0, 7);
        g.fill();
        line(g, 76, y, [250, 220, 190][i]!, y);
      });
      [160, 176, 192].forEach((x, i) => {
        g.beginPath();
        g.arc(x, 218, i === 0 ? 4 : 3, 0, 7);
        if (i === 0) g.fill();
        else g.stroke();
      });
      g.beginPath();
      g.moveTo(352, 120);
      g.lineTo(372, 135);
      g.lineTo(352, 150);
      g.stroke();
    }),
    video: sample((g) => {
      rr(g, 10, 10, 380, 230, 14);
      g.beginPath();
      g.arc(200, 108, 46, 0, 7);
      g.stroke();
      g.beginPath();
      g.moveTo(186, 84);
      g.lineTo(224, 108);
      g.lineTo(186, 132);
      g.closePath();
      g.stroke();
      g.lineWidth = 4;
      line(g, 36, 198, 364, 198);
      g.lineWidth = 6;
      line(g, 36, 198, 170, 198);
      g.lineWidth = 2.4;
      g.beginPath();
      g.arc(170, 198, 7, 0, 7);
      g.fill();
      g.font = '500 13px monospace';
      g.fillText('01:24 / 03:10', 36, 224);
      for (let x = 300; x < 364; x += 9) {
        const h = 4 + ((x * 7) % 13);
        line(g, x, 226 - h, x, 226);
      }
    }),
    review: sample((g) => {
      rr(g, 10, 10, 300, 230, 12);
      g.font = 'bold 15px monospace';
      const rows: Array<[string, number]> = [
        ['', 190],
        ['-', 150],
        ['+', 210],
        ['+', 120],
        ['', 170],
        ['', 90],
        ['-', 200],
        ['+', 160],
      ];
      rows.forEach(([m, w], i) => {
        const y = 40 + i * 25;
        if (m) g.fillText(m, 22, y + 5);
        line(g, 44, y, 44 + w * 0.95, y);
      });
      rr(g, 40, 108, 250, 24, 6);
      rr(g, 250, 150, 136, 64, 12);
      g.beginPath();
      g.moveTo(270, 214);
      g.lineTo(262, 232);
      g.lineTo(286, 214);
      g.stroke();
      line(g, 266, 172, 368, 172);
      line(g, 266, 190, 340, 190);
      g.beginPath();
      g.arc(352, 52, 24, 0, 7);
      g.stroke();
      g.lineWidth = 4;
      g.beginPath();
      g.moveTo(340, 52);
      g.lineTo(349, 61);
      g.lineTo(365, 43);
      g.stroke();
    }),
    logo: sample((g) => {
      const s = 0.8;
      g.setTransform(s, 0, 0, s, 200 - 274 * s, 125 - 257 * s);
      g.lineWidth = 26;
      [
        'M140 362 V196 q0 -44 44 -44 H226',
        'M140 258 H208',
        'M392 200 A88 88 0 1 0 374 338',
        'M356 272 L384 300 L436 240',
      ].forEach((d) => g.stroke(new Path2D(d)));
      g.setTransform(1, 0, 0, 1, 0, 0);
    }),
  };

  // 把绝对坐标的形状换算成 -0.5..0.5 的相对点（原型在 sample 里做，这里分开便于复用）
  const shapesRel: Record<keyof typeof SHAPES, Float32Array> = {} as never;
  const SW = 400;
  const SH = 250;
  for (const key of Object.keys(SHAPES) as Array<keyof typeof SHAPES>) {
    const pts = SHAPES[key];
    const n = pts.length / 2;
    const out = new Float32Array(A * 2);
    for (let i = 0; i < A; i++) {
      const k = ((Math.random() * n) | 0) * 2;
      out[i * 2] = (pts[k]! + Math.random() - 0.5) / SW - 0.5;
      out[i * 2 + 1] = 0.5 - (pts[k + 1]! + Math.random() - 0.5) / SH;
    }
    shapesRel[key] = out;
  }

  // ---------- 交互状态 ----------
  let mx = -1e5;
  let my = -1e5;
  let t = 0;
  let heroMode: ParticleMode = 'nebula';
  let kick = 0;
  let verify = 0;
  let lastY = window.scrollY;

  const sections = Array.from(root.querySelectorAll<HTMLElement>('[data-shape]'));

  function rectOf(el: Element): { x: number; y: number; w: number; h: number } {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2 - W / 2, y: H / 2 - (r.top + r.height / 2), w: r.width, h: r.height };
  }

  function active(): HTMLElement | null {
    let best: HTMLElement | null = sections[0] ?? null;
    let bd = 1e9;
    for (const s of sections) {
      const r = s.getBoundingClientRect();
      const d = Math.abs(r.top + r.height / 2 - H * 0.5);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  function step(snap: boolean): void {
    const sec = active();
    const kind = (sec?.dataset.shape ?? 'nebula') as SectionShape | string;
    let mode = 'nebula';
    let st: { x: number; y: number; w: number; h: number };
    let shape: Float32Array | null = null;
    let vT = 0;

    if (kind === 'hero') {
      mode = heroMode;
      st = rectOf(heroStage);
      if (mode === 'site') shape = shapesRel.site;
      if (mode === 'logo') {
        shape = shapesRel.logo;
        vT = 1;
      }
    } else if (kind in shapesRel) {
      shape = shapesRel[kind as keyof typeof shapesRel];
      const stageEl = sec?.querySelector('.stage');
      st = rectOf(stageEl ?? sec!);
      vT = sec?.dataset.verify ? 1 : 0;
    } else {
      mode = 'nebula';
      st = rectOf(sec ?? root);
      st.x += W < 960 ? 0 : W * 0.12;
      if (st.h > H) {
        st.y = 0;
        st.h = H;
      }
    }
    if (shape) mode = 'shape';

    verify = snap ? vT : verify + (vT - verify) * 0.05;
    mat.uniforms.uVerify!.value = verify;

    const ir =
      mode === 'gather' || mode === 'collapse'
        ? rectOf(mode === 'gather' ? askBox : goButton)
        : null;
    const gRad = Math.max(st.w * 0.62, Math.min(W, H) * 0.42);
    const tilt = -0.38;
    const ct = Math.cos(tilt);
    const sn = Math.sin(tilt);
    const mouse = !reduce;
    const dy = window.scrollY - lastY;
    lastY = window.scrollY;

    for (let i = 0; i < A; i++) {
      let tx: number;
      let ty: number;
      if (mode === 'shape' && shape) {
        tx = st.x + shape[i * 2]! * st.w + Math.sin(t * 1.3 + i) * 0.8;
        ty = st.y + shape[i * 2 + 1]! * st.h + Math.cos(t * 1.1 + i * 0.7) * 0.8;
      } else if (mode === 'gather' && ir) {
        const u = (i / A + t * 0.04) % 1;
        const pw = ir.w + 28;
        const ph = ir.h + 28;
        let d = u * 2 * (pw + ph);
        let px: number;
        let py: number;
        if (d < pw) {
          px = -pw / 2 + d;
          py = ph / 2;
        } else if ((d -= pw) < ph) {
          px = pw / 2;
          py = ph / 2 - d;
        } else if ((d -= ph) < pw) {
          px = pw / 2 - d;
          py = -ph / 2;
        } else {
          d -= pw;
          px = -pw / 2;
          py = -ph / 2 + d;
        }
        const j = R[i]! * R[i]! * 46 * (1 + kick * 0.6);
        tx = ir.x + px + (R[i]! - 0.5) * j * 1.4;
        ty = ir.y + py + (R[(i * 7) % N]! - 0.5) * j;
      } else if (mode === 'collapse' && ir) {
        const a = R[i]! * 6.283 + t * 3;
        const r = 4 + R[(i * 3) % N]! * 16;
        tx = ir.x + Math.cos(a) * r;
        ty = ir.y + Math.sin(a) * r;
      } else {
        const r = gR[i]!;
        const ang = gT[i]! + (t * 0.07) / (0.28 + r);
        const rx = Math.cos(ang) * r * gRad;
        const ry = Math.sin(ang) * r * gRad * 0.5;
        tx = st.x + rx * ct - ry * sn;
        ty = st.y + rx * sn + ry * ct;
      }

      let x = P[i * 3]!;
      let y = P[i * 3 + 1]!;
      if (snap) {
        x = tx;
        y = ty;
        V[i * 2] = 0;
        V[i * 2 + 1] = 0;
      } else {
        let vx = V[i * 2]! + (tx - x) * K[i]!;
        let vy = V[i * 2 + 1]! + (ty - y) * K[i]!;
        if (mouse) {
          const ddx = x - mx;
          const ddy = y - my;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < NEAR2) {
            const f = ((1 - d2 / NEAR2) * 2.6) / Math.sqrt(d2 + 1);
            vx += ddx * f;
            vy += ddy * f;
          }
        }
        vx *= 0.84;
        vy *= 0.84;
        x += vx;
        y += vy;
        V[i * 2] = vx;
        V[i * 2 + 1] = vy;
      }
      P[i * 3] = x;
      P[i * 3 + 1] = y;
    }

    // 星尘：按深度做滚动视差，近处的跟得快
    const hw = W / 2 + 20;
    const hh = H / 2 + 20;
    const sdy = Math.max(-60, Math.min(60, dy));
    for (let i = A; i < N; i++) {
      const j = (i - A) * 2;
      let x = P[i * 3]!;
      let y = P[i * 3 + 1]!;
      let vx = V[i * 2]!;
      let vy = V[i * 2 + 1]!;
      if (!snap && mouse) {
        const ddx = x - mx;
        const ddy = y - my;
        const d2 = ddx * ddx + ddy * ddy;
        if (d2 < NEAR2) {
          const f = ((1 - d2 / NEAR2) * 1.4) / Math.sqrt(d2 + 1);
          vx += ddx * f;
          vy += ddy * f;
        }
      }
      vx *= 0.9;
      vy *= 0.9;
      x += vx + drift[j]!;
      y += vy + drift[j + 1]! + sdy * (0.05 + depth[i - A]! * 0.35);
      if (x > hw) x = -hw;
      else if (x < -hw) x = hw;
      if (y > hh) y = -hh;
      else if (y < -hh) y = hh;
      P[i * 3] = x;
      P[i * 3 + 1] = y;
      V[i * 2] = vx;
      V[i * 2 + 1] = vy;
    }

    kick *= 0.92;
    geo.attributes.position!.needsUpdate = true;
    renderer.render(scene, camera);
  }

  // ---------- 动画循环 ----------
  let raf = 0;
  const loop = (): void => {
    t += 1 / 60;
    step(false);
    raf = requestAnimationFrame(loop);
  };
  const start = (): void => {
    if (!raf && !reduce) raf = requestAnimationFrame(loop);
  };
  const stop = (): void => {
    cancelAnimationFrame(raf);
    raf = 0;
  };
  const redraw = (): void => {
    if (reduce) step(true);
    else step(false);
  };

  // ---------- 事件监听（全部登记起来，卸载时逐个移除） ----------
  const cleanups: Array<() => void> = [];
  const on = <K extends keyof WindowEventMap>(
    target: Window | Document,
    type: K | string,
    handler: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions,
  ): void => {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  };

  const onResize = (): void => {
    W = window.innerWidth;
    H = window.innerHeight;
    renderer.setSize(W, H, false);
    camera.left = -W / 2;
    camera.right = W / 2;
    camera.top = H / 2;
    camera.bottom = -H / 2;
    camera.updateProjectionMatrix();
    redraw();
  };
  on(window, 'resize', onResize);

  const onPointerMove = (e: Event): void => {
    const pe = e as PointerEvent;
    mx = pe.clientX - W / 2;
    my = H / 2 - pe.clientY;
  };
  on(window, 'pointermove', onPointerMove, { passive: true });

  const onPointerLeave = (): void => {
    mx = my = -1e5;
  };
  on(document, 'pointerleave', onPointerLeave);

  const onScroll = (): void => {
    if (reduce) step(true);
    else redraw();
  };
  on(window, 'scroll', onScroll, { passive: true });

  // 切到后台标签页暂停动画（issue #25 要求）
  const onVisibility = (): void => {
    if (document.hidden) stop();
    else start();
  };
  on(document, 'visibilitychange', onVisibility);

  // 首帧 + 开始
  step(true);
  start();

  let disposed = false;
  return {
    setMode(mode: ParticleMode): void {
      if (disposed) return;
      heroMode = mode;
      redraw();
    },
    kick(): void {
      if (disposed || reduce) return;
      kick = 1;
      const ir = rectOf(askBox);
      for (let n = 0; n < 500; n++) {
        const i = (Math.random() * A) | 0;
        const dx = P[i * 3]! - ir.x;
        const dy = P[i * 3 + 1]! - ir.y;
        const d = Math.hypot(dx, dy) + 1;
        if (d < 260) {
          V[i * 2] = V[i * 2]! + (dx / d) * (2 + Math.random() * 4);
          V[i * 2 + 1] = V[i * 2 + 1]! + (dy / d) * (2 + Math.random() * 4);
        }
      }
    },
    redraw,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      stop();
      for (const fn of cleanups.splice(0)) fn();
      // 释放 GPU 资源：不释放的话 / 与 /login 来回切会把显存吃满
      scene.remove(points);
      geo.dispose();
      mat.dispose();
      renderer.dispose();
    },
  };
}
