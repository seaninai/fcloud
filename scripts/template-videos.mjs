// 生成 4 个新增视频模板的演示片（真实 mp4，1280×720 / 30fps / H.264）。
// 做法：用 Chromium 逐帧渲染一段 HTML 动画，把帧交给 ffmpeg 合成。
// 只用于仓库内的演示素材，不依赖 Remotion 或任何在线素材。
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const OUT = 'web/public/templates';
const TMP = '.shots/frames';
const FPS = 30;

/** 每段片子的帧数、尺寸、以及一个按 t∈[0,1] 返回样式的场景函数。 */
const SCENES = {
  // 20s 功能演示：界面框架常驻，三步焦点变化
  'video-feature-tour': { w: 1280, h: 720, seconds: 20, accent: '#7c8cff', build: featureTour },
  // 15s 客户见证：前后对比 + 评价
  'video-testimonial': { w: 1280, h: 720, seconds: 15, accent: '#2f6f5e', build: testimonial },
  // 12s 地图路线：路线生长
  'video-map-route': { w: 1280, h: 720, seconds: 12, accent: '#ffb347', build: route },
  // 10s 倒计时开场
  'video-countdown-launch': { w: 1280, h: 720, seconds: 10, accent: '#ff4d6d', build: countdown },
};

const ease = (t) => t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
/** 把全局时间映射到某一幕内的 0..1 进度。 */
const stage = (t, from, to) => clamp01((t - from) / (to - from));

function featureTour() {
  const steps = ['选中要导出的条目', '勾选 3 条记录', '导出完成'];
  return (t, s) => {
    const ui = `<div class="tour-ui" style="transform:scale(${0.94 + 0.06 * ease(stage(t, 0, 0.15))});opacity:${stage(t, 0, 0.12)}">
      <div class="bar"><span>导出中心</span><div class="dot"></div></div>
      <div class="body">
        <div class="side">
          <div class="nav ${t > 0.15 && t < 0.25 ? 'focus' : ''}">批量导出</div>
          <div class="nav">历史记录</div>
          <div class="nav">设置</div>
        </div>
        <div class="main">
          ${[0, 1, 2, 3].map((i) => {
            const on = t > 0.25 && t < 0.75 && i < 3;
            const appear = t > 0.25 ? 1 : 0;
            return `<div class="row" style="opacity:${appear};transform:translateX(${appear ? 0 : -8}px)">
              <div class="chk ${on ? 'on' : ''}" style="transition:none">${on ? '✓' : ''}</div>
              <div class="txt">记录 ${i + 1}</div></div>`;
          }).join('')}
          <div class="prog" style="opacity:${t > 0.6 ? 1 : 0}"><div class="fill" style="width:${stage(t, 0.6, 0.75) * 100}%"></div></div>
        </div>
      </div>
      <div class="stepcounter">${t < 0.15 ? '1 / 3' : t < 0.25 ? '1 / 3' : t < 0.6 ? '2 / 3' : t < 0.75 ? '3 / 3' : ''}</div>
    </div>
    <div class="toast" style="opacity:${stage(t, 0.75, 0.85)};transform:scale(${0.92 + 0.08 * ease(stage(t, 0.75, 0.88))})">
      ✓ 已导出 3 个文件</div>
    <div class="title" style="opacity:${1 - stage(t, 0.72, 0.8)}">功能演示</div>
    <div class="label" style="opacity:${stage(t, 0.75, 0.85)};transform:translateY(${(1 - ease(stage(t, 0.75, 0.9))) * 10}px)">
      ${steps[2]}<br><span class="sub">一次点击，省掉一下午</span></div>`;
    return ui;
  };
}

function testimonial() {
  return (t) => {
    const before = stage(t, 0, 0.12) * (1 - stage(t, 0.33, 0.45));
    const after = stage(t, 0.33, 0.45) * (1 - stage(t, 0.73, 0.8));
    const quote = stage(t, 0.73, 0.85);
    const beforeNum = Math.round(ease(stage(t, 0.05, 0.3)) * 300);
    const afterNum = Math.round(300 - 243 * ease(stage(t, 0.45, 0.68)));
    return `
      <div class="side-left" style="opacity:${before};transform:translateY(${(1 - before) * 12}px)">
        <div class="stack">${[0,1,2,3,4].map((i)=>`<div class="box" style="bottom:${i*34}px;opacity:${clamp01(before*1.6 - i*0.1)}"></div>`).join('')}</div>
        <div class="cap">使用前</div>
        <div class="num">${beforeNum}<span class="unit">条/周</span></div>
      </div>
      <div class="side-right" style="opacity:${after};transform:translateY(${(1 - after) * 12}px)">
        <div class="list">${['自动汇总','自动校验','一键导出'].map((x,i)=>`<div class="li" style="opacity:${clamp01(after*2 - i*0.2)}">✓ ${x}</div>`).join('')}</div>
        <div class="cap">使用后</div>
        <div class="num small">${afterNum}<span class="unit">条/周</span></div>
        <div class="save" style="opacity:${stage(t,0.6,0.7)}">↓ 每周节省 9 小时</div>
      </div>
      <div class="quote" style="opacity:${quote};transform:translateY(${(1 - quote) * 14}px)">
        <div class="q">「终于不用加班对表了」</div>
        <div class="who">— 某制造企业 运营负责人</div>
        <div class="ul" style="width:${ease(stage(t, 0.85, 0.93)) * 40}%"></div>
      </div>`;
  };
}

function route() {
  const pts = [[260,470],[430,380],[620,300],[830,250],[1040,200]];
  // polyline 的 points 属性配 dashoffset 在各浏览器不一致，改用 path 的 d 属性保证生长动画稳定。
  const d = `M ${pts.map(([x, y]) => `${x} ${y}`).join(' L ')}`;
  return (t) => {
    const grow = stage(t, 0.22, 0.72);
    const zoom = 0.94 + 0.06 * ease(stage(t, 0, 0.25));
    return `
      <div class="map" style="transform:scale(${zoom})">
        <svg viewBox="0 0 1280 720" width="1280" height="720">
          <rect width="1280" height="720" fill="#0a1219"/>
          ${[[0,120,1280,26],[160,0,28,720],[520,0,30,720],[900,0,26,720]].map(([x,y,w,h])=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#16283a" rx="6"/>`).join('')}
          ${[[0,300,1280,22],[0,560,1280,22]].map(([x,y,w,h])=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#16283a" rx="6"/>`).join('')}
          <path d="${d}" fill="none" stroke="#ffb347" stroke-width="6" stroke-linecap="round"
            stroke-dasharray="1000" stroke-dashoffset="${1000 - 1000 * grow}" opacity="${grow > 0 ? 1 : 0}"/>
          ${pts.slice(1, 4).map(([x,y], i) => {
            const lit = grow > (i + 1) / 4;
            return `<g opacity="${lit ? 1 : 0}"><circle cx="${x}" cy="${y}" r="14" fill="#ffb347"/>
              <text x="${x + 22}" y="${y + 5}" fill="#f2f7fa" font-size="17">途经点 ${i + 1}</text></g>`;
          }).join('')}
          <g opacity="${stage(t, 0.05, 0.12)}"><circle cx="${pts[0][0]}" cy="${pts[0][1]}" r="${14 + Math.sin(t * 20) * 2}" fill="#ffb347"/>
            <text x="${pts[0][0] - 10}" y="${pts[0][1] + 42}" fill="#f2f7fa" font-size="17">起点</text></g>
        </svg>
      </div>
      <div class="dest" style="opacity:${stage(t, 0.72, 0.82)};transform:scale(${0.92 + 0.08*ease(stage(t,0.72,0.84))})">
        <div class="pill">终点 · 我们门店</div>
        <div class="meta">从高铁站到门店</div>
        <div class="km">${(1.8 * ease(stage(t, 0.78, 0.95))).toFixed(1)} km</div>
      </div>`;
  };
}

function countdown() {
  return (t) => {
    const n = t < 0.2 ? null : t < 0.4 ? 3 : t < 0.6 ? 2 : t < 0.8 ? 1 : null;
    const seg = t < 0.2 ? null : Math.floor((t - 0.2) / 0.2);
    const local = t < 0.2 ? 0 : ((t - 0.2) % 0.2) / 0.2;
    const flash = n && local < 0.35 ? 0.18 * (1 - local / 0.35) : 0;
    const start = stage(t, 0.8, 0.92);
    // 倒计时一开始（t≥0.2），开场标题必须先退场，否则会和中央的大数字叠在一起。
    const opener = 1 - stage(t, 0.18, 0.25);
    return `
      <div class="flash" style="opacity:${flash}"></div>
      <div class="topbar">年度发布会 · 2027 春季</div>
      <div class="title" style="opacity:${stage(t, 0, 0.12) * opener};transform:scaleX(${0.2 + 0.8 * ease(stage(t, 0.02, 0.12))})">
        年度发布会</div>
      <div class="sub" style="opacity:${stage(t, 0.08, 0.18) * opener}">今晚只讲一件事</div>
      ${n ? `<div class="count" style="transform:scale(${1.6 - 0.6 * ease(clamp01(local * 2.2))});opacity:${local > 0.85 ? 0 : 1}">${n}</div>` : ''}
      <div class="start" style="opacity:${start};transform:translateY(${(1 - ease(start)) * 16}px)">现在开始</div>
      <div class="timebar" style="opacity:${stage(t, 0.1, 0.2)}">今晚 8:00</div>`;
  };
}

/** 每个场景共用的 HTML 外壳（颜色、字体、布局都在这里）。 */
function shell(w, h, accent, background) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: ${w}px; height: ${h}px; overflow: hidden;
      font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
      background: ${background}; color: #f2f5ff; }
    .stage { position: relative; width: ${w}px; height: ${h}px; }
    .accent { color: ${accent}; }
  </style></head><body><div class="stage">`;
}

const SHELLS = {
  'video-feature-tour': (w, h, a) => shell(w, h, a, '#0f1420') + `<style>
    .tour-ui { position:absolute; inset:120px 200px 150px; background:#1b2333; border-radius:18px; border:1px solid #2a3450; overflow:hidden; }
    .bar { height:52px; display:flex; align-items:center; justify-content:space-between; padding:0 22px; border-bottom:1px solid #2a3450; font-size:17px; color:#aab4d4; }
    .bar .dot { width:8px; height:8px; border-radius:50%; background:${a}; }
    .body { display:flex; height:calc(100% - 52px); }
    .side { width:190px; padding:16px; border-right:1px solid #2a3450; display:flex; flex-direction:column; gap:8px; }
    .nav { padding:11px 13px; border-radius:9px; font-size:15px; color:#8d98ba; border:1px solid transparent; }
    .nav.focus { color:#fff; background:#232d47; border-color:${a}; transform:scale(1.06); }
    .main { flex:1; padding:22px; display:flex; flex-direction:column; gap:10px; }
    .row { display:flex; align-items:center; gap:12px; padding:13px 15px; background:#212b45; border-radius:10px; font-size:16px; }
    .chk { width:22px; height:22px; border-radius:6px; border:1.5px solid #3c4a6e; display:flex; align-items:center; justify-content:center; font-size:13px; color:#fff; }
    .chk.on { background:${a}; border-color:${a}; }
    .prog { height:8px; border-radius:4px; background:#232d47; margin-top:8px; overflow:hidden; }
    .fill { height:100%; background:${a}; }
    .stepcounter { position:absolute; top:18px; right:22px; font-size:15px; color:${a}; letter-spacing:.08em; }
    .toast { position:absolute; left:50%; top:52%; transform-origin:center; translate:-50% -50%; background:#232d47; border:1.5px solid ${a}; border-radius:12px; padding:16px 26px; font-size:19px; color:#fff; }
    .title { position:absolute; left:0; right:0; top:44px; text-align:center; font-size:40px; font-weight:700; letter-spacing:.04em; }
    .label { position:absolute; left:0; right:0; bottom:44px; text-align:center; font-size:22px; }
    .sub { font-size:15px; color:#8d98ba; display:inline-block; margin-top:8px; }
  </style></div></body></html>`,
  'video-testimonial': (w, h, a) => shell(w, h, a, '#fdf8f2') + `<style>
    html, body { color: #26211c; }
    .side-left, .side-right { position:absolute; left:110px; width:400px; top:150px; }
    .side-right { left:auto; right:110px; }
    .stack { position:relative; height:200px; }
    .box { position:absolute; left:0; width:120px; height:26px; border-radius:6px; background:#efe2d0; border:1px solid #dfceb6; }
    .cap { font-size:15px; color:#8b7f70; letter-spacing:.1em; margin-top:14px; }
    .num { font-size:46px; font-weight:700; color:${a}; margin-top:6px; }
    .num .unit { font-size:17px; color:#8b7f70; font-weight:400; margin-left:6px; }
    .num.small { font-size:46px; }
    .list { display:flex; flex-direction:column; gap:12px; height:200px; justify-content:center; }
    .li { font-size:17px; color:#33291f; background:#f1e6d8; border-radius:9px; padding:13px 16px; }
    .save { margin-top:10px; font-size:16px; color:${a}; }
    .quote { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:14px; }
    .q { font-size:36px; font-weight:700; }
    .who { font-size:16px; color:#8b7f70; }
    .ul { height:3px; background:${a}; border-radius:2px; }
  </style></div></body></html>`,
  'video-map-route': (w, h, a) => shell(w, h, a, '#0a1219') + `<style>
    .map { position:absolute; inset:0; transform-origin:center; }
    .dest { position:absolute; right:78px; top:120px; text-align:right; }
    .pill { display:inline-block; background:${a}; color:#0a1219; font-size:19px; font-weight:700; padding:12px 20px; border-radius:12px; }
    .meta { margin-top:10px; font-size:15px; color:#a9bccb; }
    .km { margin-top:6px; font-size:26px; color:#fff; font-weight:600; }
  </style></div></body></html>`,
  'video-countdown-launch': (w, h, a) => shell(w, h, a, '#12060f') + `<style>
    .flash { position:absolute; inset:0; background:${a}; }
    .topbar { position:absolute; top:44px; left:0; right:0; text-align:center; font-size:16px; color:#8d7580; letter-spacing:.14em; }
    .title { position:absolute; top:270px; left:0; right:0; text-align:center; font-size:56px; font-weight:700; letter-spacing:.06em; transform-origin:center; }
    .sub { position:absolute; top:352px; left:0; right:0; text-align:center; font-size:20px; color:#c9a8b4; }
    .count { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:200px; font-weight:700; color:#fff; }
    .start { position:absolute; top:300px; left:0; right:0; text-align:center; font-size:52px; font-weight:700; letter-spacing:.1em; }
    .timebar { position:absolute; bottom:56px; left:0; right:0; text-align:center; font-size:17px; color:#c9a8b4; letter-spacing:.12em; }
  </style></div></body></html>`,
};

async function render(id, cfg) {
  const frames = Math.round(cfg.seconds * FPS);
  const dir = join(TMP, id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: cfg.w, height: cfg.h }, deviceScaleFactor: 1 });
  const head = SHELLS[id](cfg.w, cfg.h, cfg.accent);
  // build() 返回的函数每帧只产出中间内容，外壳只装一次
  const body = cfg.build();
  for (let i = 0; i < frames; i += 1) {
    const t = i / frames;
    await page.setContent(head.replace('</div></body></html>', `${body(t, cfg)}</div></body></html>`));
    await page.screenshot({ path: join(dir, `f${String(i).padStart(4, '0')}.png`) });
  }
  await browser.close();
  return { frames, dir };
}

async function encode(id, dir, frames) {
  const out = join(OUT, `${id}.mp4`);
  await new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-framerate', String(FPS), '-i', join(dir, 'f%04d.png'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'medium',
      '-movflags', '+faststart', out,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr.on('data', (d) => { err += d.toString(); });
    ff.on('close', (code) => code === 0 ? resolve() : reject(new Error(err.slice(-800))));
  });
  // 封面：取片子正中间一帧
  const mid = join(dir, `f${String(Math.floor(frames / 2)).padStart(4, '0')}.png`);
  await new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-y', '-i', mid, '-vf', 'scale=640:-1', '-quality', '80', join(OUT, `${id}.webp`)], { stdio: 'ignore' });
    ff.on('close', (code) => code === 0 ? resolve() : reject(new Error('webp failed')));
  });
}

(async () => {
  await mkdir(TMP, { recursive: true });
  for (const [id, cfg] of Object.entries(SCENES)) {
    const { frames, dir } = await render(id, cfg);
    await encode(id, dir, frames);
    console.log(`${id}: ${frames} frames, ${cfg.w}x${cfg.h}`);
  }
  await rm(TMP, { recursive: true, force: true });
  console.log('done');
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
