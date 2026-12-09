// 生成模板高清封面 webp：2.5.0 的 8 个（4 视频 + 4 PPT），2.8.0 补 6 个文档 / 表格。
// 封面是专门为缩略图设计的一帧：大字、少元素，缩到选择器卡片尺寸也看得清。
// 用法：node scripts/template-posters.mjs [id ...]（不带参数 = 全部；需要 playwright 与 ffmpeg）。
import { chromium } from 'playwright';
import { spawnSync } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const OUT = 'web/public/templates';
const TMP = '.shots/posters';
const FONT = `"Segoe UI Variable Display","Segoe UI","PingFang SC","Microsoft YaHei UI","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif`;
const MONO = `"Cascadia Mono","JetBrains Mono",Consolas,monospace`;

const base = (w, h, bg, ink, css, body) => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${w}px;height:${h}px;overflow:hidden}
body{background:${bg};color:${ink};font-family:${FONT};-webkit-font-smoothing:antialiased;position:relative}
${css}</style></head><body>${body}</body></html>`;

// 幻灯片封面：和老模板封面一致——浅/深底上放一张 16:9 的页面
const deck = (bg, page, ink, css, slide) => base(1200, 750, bg, ink, `
.page{position:absolute;left:60px;top:42px;width:1080px;height:607.5px;background:${page};border-radius:18px;overflow:hidden;box-shadow:0 30px 70px rgba(0,0,0,.28),0 0 0 1px rgba(127,127,127,.12)}
.nav{position:absolute;left:60px;right:60px;bottom:30px;display:flex;align-items:center;justify-content:space-between;font-size:15px;opacity:.6;font-variant-numeric:tabular-nums}
.nav b{display:inline-grid;place-items:center;width:34px;height:30px;border:1.5px solid currentColor;border-radius:8px;margin-left:8px;font-weight:500}
${css}`, `<div class="page">${slide}</div><div class="nav"><span>← → 翻页</span><span>01 / 10<b>→</b></span></div>`);


// 文档封面：桌面底色上一张竖版 A4（下沿出画），右侧大字标题 + .docx 标
const doc = (bg, accent, ink, title, sub, page) => base(1200, 750, bg, ink, `
.a4{position:absolute;left:96px;top:70px;width:520px;height:735px;background:#fff;border-radius:10px 10px 0 0;box-shadow:0 30px 80px rgba(20,24,40,.22),0 0 0 1px rgba(0,0,0,.05);padding:54px 56px;color:#1d2230}
.a4 h2{font-size:34px;font-weight:800;letter-spacing:.01em}
.a4 .meta{font-size:15px;color:#7b8190;margin-top:10px}
.a4 .rule{height:4px;width:84px;background:${accent};border-radius:2px;margin:22px 0 26px}
.a4 h3{font-size:19px;font-weight:700;margin:22px 0 12px;display:flex;align-items:center;gap:10px}
.a4 h3 i{width:6px;height:19px;border-radius:3px;background:${accent}}
.a4 p,.a4 li{font-size:16px;line-height:1.75;color:#4a5060}
.a4 ul{list-style:none}
.a4 li{display:flex;gap:10px}
.a4 li:before{content:"";width:7px;height:7px;border-radius:50%;background:${accent};margin-top:10px;flex-shrink:0}
.a4 .ln{height:9px;border-radius:5px;background:#e8eaef;margin:11px 0}
.side{position:absolute;left:690px;right:70px;top:210px}
.tag{display:inline-flex;align-items:center;gap:8px;font-size:20px;font-weight:700;letter-spacing:.08em;color:${accent};background:${accent}1a;border-radius:10px;padding:8px 16px}
.side h1{font-size:104px;line-height:1.05;font-weight:800;letter-spacing:-.02em;margin-top:26px}
.side .sub{font-size:26px;line-height:1.5;color:${ink}99;margin-top:22px}`,
`<div class="a4">${page}</div><div class="side"><span class="tag">DOCX · 可下载</span><h1>${title}</h1><div class="sub">${sub}</div></div>`);

// 表格封面：一扇电子表格窗口（列头 A–F、冻结表头、图表），左上角大字标题
const sheet = (bg, accent, tint, ink, title, sub, grid, chart) => base(1200, 750, bg, ink, `
.t{position:absolute;left:70px;top:58px}
.t .tag{display:inline-flex;font-size:18px;font-weight:700;letter-spacing:.08em;color:${accent};background:${accent}1a;border-radius:9px;padding:6px 14px}
.t h1{font-size:76px;line-height:1.05;font-weight:800;letter-spacing:-.02em;margin-top:16px}
.t .sub{font-size:23px;color:${ink}99;margin-top:12px}
.win{position:absolute;left:70px;right:70px;top:300px;bottom:-30px;background:#fff;border-radius:18px 18px 0 0;box-shadow:0 30px 80px rgba(20,30,25,.18),0 0 0 1px rgba(0,0,0,.05);overflow:hidden}
.fx{height:46px;display:flex;align-items:center;gap:14px;padding:0 18px;border-bottom:1px solid #e6e8ec;font-size:16px;color:#6b7280;font-family:${MONO}}
.fx b{color:${accent};font-weight:700}
table{border-collapse:collapse;width:100%;font-size:18px;font-variant-numeric:tabular-nums}
th{background:#f5f6f8;color:#8a909c;font-weight:500;font-size:14px;height:30px;border:1px solid #e6e8ec}
td{height:44px;border:1px solid #eceef1;padding:0 14px;color:#2a2f3a;white-space:nowrap}
td.h{background:${tint};font-weight:700;color:${ink}}
td.n{text-align:right}
td.rn{width:44px;background:#f5f6f8;color:#8a909c;font-size:14px;text-align:center;padding:0}
.chart{position:absolute;right:28px;top:66px;width:330px;height:300px;background:#fff;border-radius:14px;box-shadow:0 14px 40px rgba(0,0,0,.12),0 0 0 1px rgba(0,0,0,.05);padding:18px 20px}
.chart b{font-size:16px;color:#2a2f3a}`,
`<div class="t"><span class="tag">XLSX · 带公式与图表</span><h1>${title}</h1><div class="sub">${sub}</div></div>
<div class="win"><div class="fx"><b>fx</b>${grid.fx}</div><table>${grid.html}</table><div class="chart">${chart}</div></div>`);

const rows = (cols, data) => '<tr><th></th>' + cols.map((c) => `<th>${c}</th>`).join('') + '</tr>'
  + data.map((r, i) => `<tr><td class="rn">${i + 1}</td>${r.map((c) => `<td class="${i === 0 ? 'h' : /^[-¥0-9.,%+]+$/.test(c) ? 'n' : ''}">${c}</td>`).join('')}</tr>`).join('');
const bars = (vals, color, labels) => `<svg viewBox="0 0 290 230" width="290" height="230" style="margin-top:10px">${vals.map((v, i) => `<rect x="${14 + i * (260 / vals.length)}" y="${200 - v * 1.8}" width="${260 / vals.length - 14}" height="${v * 1.8}" rx="5" fill="${color}" opacity="${0.45 + 0.55 * v / Math.max(...vals)}"/><text x="${14 + i * (260 / vals.length) + (260 / vals.length - 14) / 2}" y="222" font-size="13" fill="#8a909c" text-anchor="middle">${labels[i]}</text>`).join('')}</svg>`;

const POSTERS = {
  'video-feature-tour': base(1280, 720, 'radial-gradient(120% 90% at 80% 10%,#1d2540 0%,#0f1420 60%)', '#f2f5ff', `
    .l{position:absolute;left:84px;top:150px;width:470px}
    .eb{font-size:22px;letter-spacing:.18em;color:#9aa6ff;font-weight:600}
    h1{font-size:96px;line-height:1.08;font-weight:800;letter-spacing:-.02em;margin-top:22px}
    .sub{font-size:26px;color:#aab3d6;margin-top:26px}
    .win{position:absolute;right:76px;top:120px;width:600px;height:440px;border-radius:22px;background:#1b2333;box-shadow:0 40px 90px rgba(0,0,0,.5),inset 0 0 0 1.5px rgba(255,255,255,.07);overflow:hidden}
    .tb{height:56px;display:flex;align-items:center;padding:0 24px;gap:9px;border-bottom:1.5px solid rgba(255,255,255,.06)}
    .tb i{width:12px;height:12px;border-radius:50%;background:#3a4560}
    .tb span{margin-left:14px;font-size:19px;color:#c9d0f0;font-weight:600}
    .pill{margin-left:auto;font-size:17px;font-weight:700;color:#0f1420;background:#7c8cff;border-radius:999px;padding:5px 14px}
    .rows{padding:26px 28px;display:flex;flex-direction:column;gap:14px}
    .row{height:56px;border-radius:13px;background:#232d45;display:flex;align-items:center;gap:16px;padding:0 20px;font-size:21px;color:#dfe4ff}
    .ck{width:28px;height:28px;border-radius:8px;background:#7c8cff;display:grid;place-items:center;color:#0f1420;font-weight:900;font-size:18px}
    .ck.off{background:transparent;box-shadow:inset 0 0 0 2px #46527a}
    .bar{margin:6px 28px 0;height:10px;border-radius:6px;background:#7c8cff}
    .toast{position:absolute;right:150px;top:470px;background:#f2f5ff;color:#141a2c;border-radius:16px;padding:18px 26px;font-size:24px;font-weight:700;box-shadow:0 24px 60px rgba(0,0,0,.45)}
    .toast b{color:#5b6cff}`, `
    <div class="l"><div class="eb">功能演示 · 3 步</div><h1>批量导出<br>一次搞定</h1><div class="sub">选中 → 勾选 → 导出完成</div></div>
    <div class="win"><div class="tb"><i></i><i></i><i></i><span>导出中心</span><em class="pill">3 / 3</em></div>
      <div class="rows">${[1, 2, 3].map((n) => `<div class="row"><span class="ck">✓</span>记录 ${n}</div>`).join('')}<div class="row"><span class="ck off"></span>记录 4</div></div>
      <div class="bar"></div></div>
    <div class="toast"><b>✓</b> 已导出 3 个文件</div>`),

  'video-testimonial': base(1280, 720, '#fdf8f2', '#26211c', `
    .q{position:absolute;left:96px;top:150px;font-size:88px;line-height:1.18;font-weight:800;letter-spacing:-.01em}
    .q span{color:#2f6f5e}
    .line{position:absolute;left:100px;top:390px;width:330px;height:6px;border-radius:3px;background:#2f6f5e}
    .who{position:absolute;left:100px;top:420px;font-size:26px;color:#7a6f63}
    .card{position:absolute;right:96px;top:140px;width:390px;border-radius:26px;background:#f1e6d8;padding:38px 40px}
    .cap{font-size:22px;color:#7a6f63;letter-spacing:.06em}
    .num{font-size:96px;font-weight:800;color:#2f6f5e;line-height:1.05;margin-top:6px;font-variant-numeric:tabular-nums}
    .num small{font-size:28px;font-weight:600;color:#7a6f63;margin-left:8px}
    .was{font-size:28px;color:#a1968a;text-decoration:line-through;margin-top:4px}
    .save{margin-top:24px;display:inline-block;background:#2f6f5e;color:#fdf8f2;border-radius:999px;padding:10px 22px;font-size:24px;font-weight:700}`, `
    <div class="q">「终于不用<br>加班<span>对表</span>了」</div><div class="line"></div>
    <div class="who">— 某制造企业 · 运营负责人</div>
    <div class="card"><div class="cap">使用后 · 每周</div><div class="num">57<small>条</small></div><div class="was">使用前 300 条</div><div class="save">↓ 每周省 9 小时</div></div>`),

  'video-map-route': base(1280, 720, '#0a1219', '#f2f7fa', `
    svg{position:absolute;inset:0}
    .tag{position:absolute;left:912px;top:142px;background:#ffb347;color:#1a1208;border-radius:18px;padding:16px 26px;font-size:34px;font-weight:800;box-shadow:0 20px 50px rgba(255,179,71,.3)}
    .km{position:absolute;left:918px;top:226px;font-size:84px;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
    .km small{font-size:34px;color:#9fb2c2;margin-left:6px}
    .t{position:absolute;left:84px;bottom:58px}
    .t b{display:block;font-size:64px;font-weight:800;letter-spacing:-.01em}
    .t span{display:block;margin-top:10px;font-size:26px;color:#9fb2c2}
    .lb{position:absolute;font-size:22px;color:#cfe0ea;font-weight:600}`, `
    <svg viewBox="0 0 1280 720"><g stroke="#16283a" stroke-width="26" fill="none">
      <path d="M0 140H1280M0 330H1280M0 520H1280M230 0V720M520 0V720M780 0V720M1080 0V720"/></g>
      <path d="M170 430 C300 430 330 330 520 330 S700 250 780 250 S840 236 880 232" stroke="#ffb347" stroke-width="12" stroke-linecap="round" fill="none"/>
      <circle cx="170" cy="430" r="22" fill="#ffb347"/><circle cx="170" cy="430" r="40" fill="#ffb347" opacity=".2"/>
      <circle cx="520" cy="330" r="15" fill="#0a1219" stroke="#ffb347" stroke-width="7"/>
      <circle cx="780" cy="250" r="15" fill="#0a1219" stroke="#ffb347" stroke-width="7"/>
      <circle cx="880" cy="232" r="20" fill="#ffb347"/></svg>
    <div class="lb" style="left:206px;top:446px">高铁站</div><div class="lb" style="left:540px;top:350px">滨江路</div><div class="lb" style="left:736px;top:274px">商业街</div>
    <div class="tag">终点 · 我们门店</div><div class="km">1.7<small>km</small></div>
    <div class="t"><b>从高铁站到门店</b><span>路线一路生长 · 途经点依次点亮</span></div>`),

  'video-countdown-launch': base(1280, 720, 'radial-gradient(60% 70% at 50% 52%,#4a1023 0%,#22101c 45%,#12060f 100%)', '#ffe9ee', `
    .top{position:absolute;top:66px;left:0;right:0;text-align:center;font-size:26px;letter-spacing:.32em;color:#ff9fb2;font-weight:600}
    .n{position:absolute;left:0;right:0;top:92px;text-align:center;font-size:440px;line-height:1;font-weight:900;color:#fff;letter-spacing:-.04em;text-shadow:0 0 80px rgba(255,77,109,.65),0 0 24px rgba(255,77,109,.5)}
    .ring{position:absolute;left:50%;top:50%;width:560px;height:560px;margin:-270px 0 0 -280px;border-radius:50%;border:3px solid rgba(255,77,109,.35)}
    .ring.b{width:660px;height:660px;margin:-320px 0 0 -330px;border-color:rgba(255,77,109,.14)}
    .bot{position:absolute;bottom:62px;left:0;right:0;text-align:center;font-size:34px;font-weight:700}
    .bot span{color:#ff4d6d}`, `
    <div class="ring b"></div><div class="ring"></div>
    <div class="top">年度发布会 · 2027 春季</div><div class="n">3</div>
    <div class="bot">今晚 <span>8:00</span> 准时开始</div>`),

  'deck-data-review': deck('#0b0e13', '#0d1117', '#e6edf3', `
    .s{position:absolute;inset:0;padding:56px 64px;color:#e6edf3}
    .eb{font-size:17px;letter-spacing:.16em;color:#2f81f7;font-weight:600}
    h1{font-size:76px;line-height:1.08;font-weight:800;margin-top:18px;letter-spacing:-.02em}
    .kp{position:absolute;left:64px;right:64px;bottom:60px;display:grid;grid-template-columns:repeat(3,1fr);gap:18px}
    .k{background:#161b22;border-radius:16px;padding:22px 24px;box-shadow:inset 0 0 0 1.5px #21262d}
    .k span{font-size:17px;color:#8b949e}
    .k b{display:block;font-size:46px;font-weight:800;margin-top:6px;font-variant-numeric:tabular-nums}
    .k em{font-style:normal;font-size:18px;font-weight:700}
    .dn{color:#f85149}.up{color:#3fb950}
    svg{position:absolute;right:64px;top:56px;width:430px;height:200px}`, `<div class="s">
    <div class="eb">数据分析 · 2026 Q3</div><h1>渠道转化<br>复盘</h1>
    <svg viewBox="0 0 430 200"><g stroke="#21262d" stroke-width="1.5"><path d="M0 50H430M0 100H430M0 150H430"/></g>
      <path d="M0 40 L70 52 L140 46 L210 88 L280 120 L350 138 L430 150" stroke="#2f81f7" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M0 40 L70 52 L140 46 L210 88 L280 120 L350 138 L430 150 V200 H0Z" fill="#2f81f7" opacity=".12"/>
      <circle cx="430" cy="150" r="9" fill="#2f81f7"/></svg>
    <div class="kp"><div class="k"><span>转化率</span><b>3.2%</b><em class="dn">↓ 0.8pt</em></div>
      <div class="k"><span>页面停留</span><b>41s</b><em class="dn">↓ 38%</em></div>
      <div class="k"><span>新增线索</span><b>1,284</b><em class="up">↑ 12%</em></div></div></div>`),

  'deck-onboarding': deck('#efece4', '#fbfaf7', '#22201c', `
    .s{position:absolute;inset:0;padding:60px 66px}
    .eb{font-size:17px;letter-spacing:.16em;color:#3d6b4a;font-weight:700}
    h1{font-size:80px;line-height:1.1;font-weight:800;margin-top:20px;letter-spacing:-.02em}
    .sub{font-size:24px;color:#6e675c;margin-top:22px}
    .list{position:absolute;right:66px;top:92px;width:420px;display:flex;flex-direction:column;gap:14px}
    .it{display:flex;align-items:center;gap:16px;background:#f2efe8;border-radius:16px;padding:18px 22px;font-size:22px}
    .it i{flex:none;width:34px;height:34px;border-radius:50%;background:#3d6b4a;color:#fff;display:grid;place-items:center;font-style:normal;font-weight:800;font-size:18px}
    .it.todo i{background:transparent;box-shadow:inset 0 0 0 2.5px #3d6b4a;color:#3d6b4a}
    .it small{margin-left:auto;font-size:17px;color:#8f8778}`, `<div class="s">
    <div class="eb">新人培训 · 第一周</div><h1>欢迎加入<br>前端团队</h1><div class="sub">照着做，五天上手</div>
    <div class="list"><div class="it"><i>✓</i>开通账号与权限<small>周一</small></div><div class="it"><i>✓</i>跑通本地环境<small>周二</small></div>
      <div class="it todo"><i>3</i>第一次代码评审<small>周三</small></div><div class="it todo"><i>4</i>独立修一个小 bug<small>周四</small></div></div></div>`),

  'deck-brand': deck('#e9e0d3', '#f6f1ea', '#2b2620', `
    .s{position:absolute;inset:0;padding:60px 66px}
    .eb{font-size:17px;letter-spacing:.16em;color:#b5654a;font-weight:700}
    h1{font-size:120px;line-height:1.02;font-weight:800;margin-top:18px;letter-spacing:-.03em}
    .sub{font-size:24px;color:#7b6f62;margin-top:26px}
    .sw{position:absolute;right:70px;top:84px;display:flex;flex-direction:column;gap:18px;align-items:flex-end}
    .row{display:flex;gap:18px}
    .c{width:118px;height:118px;border-radius:50%}
    .w{position:absolute;right:70px;bottom:70px;display:flex;gap:14px}
    .w span{font-size:24px;font-weight:700;border-radius:999px;padding:10px 24px;background:#e9e0d3}
    .w span:first-child{background:#b5654a;color:#fff}`, `<div class="s">
    <div class="eb">品牌提案 · 2027</div><h1>品牌<br>提案</h1><div class="sub">一个人住，也要好好过</div>
    <div class="sw"><div class="row"><div class="c" style="background:#b5654a"></div><div class="c" style="background:#2b2620"></div></div>
      <div class="row"><div class="c" style="background:#d9c7ae"></div><div class="c" style="background:#8a9a7b"></div></div></div>
    <div class="w"><span>克制</span><span>耐久</span><span>自在</span></div></div>`),

  'deck-quarterly-plan': deck('#070a08', '#0b0f0d', '#dfe9e3', `
    .s{position:absolute;inset:0;padding:58px 64px;font-family:${MONO}}
    .eb{font-size:18px;color:#38e07b}
    h1{font-family:${FONT};font-size:84px;line-height:1.08;font-weight:800;margin-top:20px;letter-spacing:-.02em}
    h1 span{color:#38e07b}
    .tl{position:absolute;left:64px;right:64px;bottom:76px}
    .track{height:8px;border-radius:4px;background:#1c2a22;position:relative}
    .fill{position:absolute;left:0;top:0;bottom:0;width:58%;border-radius:4px;background:#38e07b}
    .ms{display:flex;justify-content:space-between;margin-top:22px}
    .m{font-size:19px;color:#8fa699}
    .m b{display:block;font-size:26px;color:#dfe9e3;margin-bottom:6px}
    .m.on b{color:#38e07b}
    .dots{position:absolute;left:0;right:0;top:-9px;display:flex;justify-content:space-between}
    .dots i{width:26px;height:26px;border-radius:50%;background:#0b0f0d;box-shadow:inset 0 0 0 4px #38e07b}
    .dots i.off{box-shadow:inset 0 0 0 4px #2c3d33}
    .pr{position:absolute;right:64px;top:70px;font-size:20px;color:#8fa699;text-align:right;line-height:1.7}
    .pr b{color:#38e07b;font-size:56px;display:block;line-height:1}`, `<div class="s">
    <div class="eb">$ plan --quarter 2027Q1</div><h1>季度规划<br><span>2027 Q1</span></h1>
    <div class="pr"><b>58%</b>主目标进度</div>
    <div class="tl"><div class="track"><div class="fill"></div><div class="dots"><i></i><i></i><i class="off"></i></div></div>
      <div class="ms"><div class="m on"><b>M1 · 1 月</b>接口联调</div><div class="m on" style="text-align:center"><b>M2 · 2 月</b>灰度上线</div><div class="m" style="text-align:right"><b>M3 · 3 月</b>全量 + 复盘</div></div></div></div>`),
  'doc-weekly': doc('linear-gradient(135deg,#e9effb,#f6f8fc)', '#2b5fd9', '#1f2430', '工作<br>周报', '本周完成 · 关键数据<br>问题 · 下周计划', `
    <h2>产品部 · 第 49 周周报</h2><div class="meta">2026.12.01 – 12.07 · 汇报人 林一</div><div class="rule"></div>
    <h3><i></i>本周完成</h3><ul><li>新版注册流程上线，转化 +12%</li><li>完成 3 场用户访谈并整理纪要</li></ul>
    <h3><i></i>关键数据</h3><div class="ln" style="width:92%"></div><div class="ln" style="width:78%"></div>
    <h3><i></i>下周计划</h3><div class="ln" style="width:88%"></div><div class="ln" style="width:64%"></div>`),
  'doc-proposal': doc('linear-gradient(135deg,#f1ebe0,#faf7f1)', '#8a5a14', '#22201c', '项目<br>方案书', '背景 · 目标 · 方案<br>排期 · 预算', `
    <h2>门店数字化升级方案</h2><div class="meta">版本 v1.2 · 2026 年 12 月</div><div class="rule"></div>
    <h3><i></i>一、项目背景</h3><div class="ln" style="width:94%"></div><div class="ln" style="width:86%"></div>
    <h3><i></i>二、目标</h3><ul><li>3 个月内 20 家门店接入</li><li>排队时长降低 30%</li></ul>
    <h3><i></i>三、排期与预算</h3><div class="ln" style="width:90%"></div><div class="ln" style="width:58%"></div>`),
  'doc-notice': doc('linear-gradient(135deg,#f6e9e7,#fcf8f7)', '#c0392b', '#1f1f1f', '通知<br>公文', '规范格式 · 红头标题<br>事由 · 时间 · 要求', `
    <div style="text-align:center;color:#c0392b;font-size:36px;font-weight:800;letter-spacing:.18em">示例单位文件</div>
    <div style="height:3px;background:#c0392b;margin:18px 0 6px"></div><div style="height:1px;background:#c0392b;margin-bottom:30px"></div>
    <h2 style="text-align:center;font-size:28px">关于举办年终总结会的通知</h2>
    <p style="margin-top:24px">各部门：</p><div class="ln" style="width:96%"></div><div class="ln" style="width:90%"></div><div class="ln" style="width:72%"></div>
    <h3><i></i>时间地点</h3><div class="ln" style="width:84%"></div>
    <h3><i></i>参会要求</h3><div class="ln" style="width:88%"></div><div class="ln" style="width:60%"></div>`),
  'xls-budget': sheet('linear-gradient(135deg,#e6f2ea,#f5faf6)', '#1f8a4c', '#e3f2e8', '#1c2420', '月度预算', '收入 · 支出分类 · 自动合计', {
    fx: '=SUM(C3:C7)',
    html: rows(['A', 'B', 'C', 'D'], [['分类', '预算', '实际', '差额'], ['房租', '4,500', '4,500', '0'], ['餐饮', '2,000', '1,760', '+240'], ['交通', '600', '820', '-220'], ['娱乐', '800', '540', '+260'], ['储蓄', '3,000', '3,000', '0']]),
  }, '<b>支出构成</b>' + bars([45, 18, 8, 5, 30], '#1f8a4c', ['房租', '餐饮', '交通', '娱乐', '储蓄'])),
  'xls-tracker': sheet('linear-gradient(135deg,#e7ecfa,#f6f8fd)', '#3557c5', '#e5ebfa', '#1b2030', '项目进度表', '任务 · 负责人 · 状态 · 甘特条', {
    fx: '=NETWORKDAYS(D3,E3)',
    html: rows(['A', 'B', 'C', 'D'], [['任务', '负责人', '状态', '进度'], ['需求评审', '周宁', '已完成', '100%'], ['接口开发', '陈默', '进行中', '65%'], ['联调测试', '李想', '进行中', '30%'], ['灰度上线', '王一', '未开始', '0%'], ['复盘', '周宁', '未开始', '0%']]),
  }, `<b>甘特图 · 12 月</b><svg viewBox="0 0 290 230" width="290" height="230" style="margin-top:10px">${[[0, 70, 1], [50, 120, .85], [110, 90, .6], [190, 60, .35], [240, 40, .25]].map(([x, w, o], i) => `<rect x="${10 + x * .95}" y="${16 + i * 42}" width="${w * .95}" height="24" rx="6" fill="#3557c5" opacity="${o}"/>`).join('')}<line x1="150" y1="6" x2="150" y2="226" stroke="#e5484d" stroke-width="2" stroke-dasharray="4 4"/></svg>`),
  'xls-sales': sheet('linear-gradient(135deg,#fbeadb,#fdf7f1)', '#d9711f', '#fcebdc', '#26201a', '销售统计', '按月 / 按产品汇总 · 排名', {
    fx: '=SUMIFS(D:D,B:B,"Q1")',
    html: rows(['A', 'B', 'C', 'D'], [['产品', '1 月', '2 月', '3 月'], ['旗舰款', '128,400', '142,900', '168,300'], ['轻享款', '86,200', '91,500', '97,800'], ['礼盒装', '42,600', '88,100', '51,700'], ['配件', '18,900', '20,300', '22,600'], ['合计', '276,100', '342,800', '340,400']]),
  }, '<b>月度销售额（万）</b>' + bars([27.6, 34.3, 34.0, 38.2, 41.5, 45.1], '#d9711f', ['1月', '2月', '3月', '4月', '5月', '6月'])),
};

const only = process.argv.slice(2);
await rm(TMP, { recursive: true, force: true });
await mkdir(TMP, { recursive: true });
const browser = await chromium.launch();
for (const [id, html] of Object.entries(POSTERS)) {
  if (only.length && !only.includes(id)) continue;
  const [w, h] = id.startsWith('video-') ? [1280, 720] : [1200, 750];
  // 2 倍渲染再缩回原尺寸：边缘更干净，缩略图里小字不糊
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  await page.setContent(html, { waitUntil: 'load' });
  const png = join(TMP, `${id}.png`);
  await page.screenshot({ path: png });
  await page.close();
  const out = join(OUT, `${id}.webp`);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', png, '-vf', `scale=${w}:${h}:flags=lanczos`, '-c:v', 'libwebp', '-quality', '90', out]);
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${id}: ${r.stderr}`);
  console.log('wrote', out);
}
await browser.close();
