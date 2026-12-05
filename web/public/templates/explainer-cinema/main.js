(() => {
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const SVG = 'http://www.w3.org/2000/svg';
  const W = 600;
  const H = 220;
  const MID = H / 2;
  const SCALE = 78;

  /* ---------- 首屏：缓慢流动的声压线 ---------- */
  const canvas = document.getElementById('wavefield');
  const ctx = canvas.getContext('2d');
  let width = 0;
  let height = 0;
  let visible = true;
  let frame = 0;

  function resize() {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    draw(performance.now());
  }

  function draw(now) {
    const t = reduceMotion ? 0 : now / 1000;
    ctx.clearRect(0, 0, width, height);
    const lines = 26;
    for (let i = 0; i < lines; i += 1) {
      const k = i / (lines - 1);
      const base = height * (0.18 + k * 0.7);
      const amp = height * 0.05 * Math.sin(Math.PI * k) + 6;
      const hue = 190 + k * 130;
      ctx.beginPath();
      for (let x = 0; x <= width; x += 6) {
        const u = x / width;
        const envelope = Math.sin(Math.PI * u) ** 1.4;
        const y = base
          + amp * envelope * Math.sin(u * 9 + t * 0.9 + k * 2.2)
          + amp * 0.45 * envelope * Math.sin(u * 23 - t * 1.3 + k * 5);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `hsla(${hue}, 90%, 66%, ${0.1 + 0.32 * Math.sin(Math.PI * k)})`;
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
  }

  function loop(now) {
    if (visible) draw(now);
    frame = requestAnimationFrame(loop);
  }

  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }).observe(canvas);
  if (!reduceMotion) frame = requestAnimationFrame(loop);
  document.addEventListener('visibilitychange', () => {
    if (reduceMotion) return;
    if (document.hidden) cancelAnimationFrame(frame);
    else frame = requestAnimationFrame(loop);
  });

  /* ---------- 实验图 ---------- */
  function makePlot(name) {
    const host = document.querySelector(`[data-plot="${name}"]`);
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const grid = document.createElementNS(SVG, 'path');
    let d = `M0 ${MID}H${W}`;
    for (let x = 60; x < W; x += 60) d += `M${x} 8V${H - 8}`;
    grid.setAttribute('d', d);
    grid.setAttribute('class', 'grid');
    svg.append(grid);
    host.append(svg);
    const paths = {};
    return (series) => {
      for (const [cls, fn] of Object.entries(series)) {
        if (!paths[cls]) {
          paths[cls] = document.createElementNS(SVG, 'path');
          paths[cls].setAttribute('class', cls);
          paths[cls].setAttribute('vector-effect', 'non-scaling-stroke');
          svg.append(paths[cls]);
        }
        let p = '';
        for (let x = 0; x <= W; x += 3) {
          const y = MID - fn(x / W) * SCALE;
          p += `${x === 0 ? 'M' : 'L'}${x} ${y.toFixed(1)}`;
        }
        paths[cls].setAttribute('d', p);
      }
    };
  }

  const TAU = Math.PI * 2;
  const bind = (id, render) => {
    const input = document.getElementById(id);
    const output = document.getElementById(`${id}-value`);
    const update = () => render(Number(input.value), output);
    input.addEventListener('input', update);
    update();
    return input;
  };

  const frequencyPlot = makePlot('frequency');
  bind('frequency', (f, out) => {
    out.textContent = `${f} 个周期`;
    frequencyPlot({ 'wave-a': (u) => 0.9 * Math.sin(TAU * f * u) });
  });

  const amplitudePlot = makePlot('amplitude');
  bind('amplitude', (v, out) => {
    out.textContent = `${v}%`;
    amplitudePlot({
      'wave-ref': (u) => 0.3 * Math.sin(TAU * 3 * u),
      'wave-a': (u) => (v / 100) * Math.sin(TAU * 3 * u),
    });
  });

  const phasePlot = makePlot('phase');
  const phaseNote = document.getElementById('phase-note');
  const phaseInput = bind('phase', (deg, out) => {
    out.textContent = `${deg}°`;
    const phi = (deg / 180) * Math.PI;
    phasePlot({
      'wave-a': (u) => 0.5 * Math.sin(TAU * 2 * u),
      'wave-b': (u) => 0.5 * Math.sin(TAU * 2 * u + phi),
      'wave-sum': (u) => 0.5 * Math.sin(TAU * 2 * u) + 0.5 * Math.sin(TAU * 2 * u + phi),
    });
    const ratio = Math.abs(2 * Math.cos(phi / 2));
    phaseNote.textContent = ratio < 0.01
      ? '峰正对谷：叠加结果是一条直线，两道波完全抵消。'
      : `叠加后的振幅是单道波的 ${ratio.toFixed(2)} 倍。`;
  });
  document.getElementById('opposite-phase').addEventListener('click', () => {
    phaseInput.value = '180';
    phaseInput.dispatchEvent(new Event('input'));
  });

  // 以 100 Hz 单频噪声为例：一个周期 10 ms，图上画 20 ms
  const NOISE_HZ = 100;
  const latencyPlot = makePlot('latency');
  const latencyNote = document.getElementById('latency-note');
  bind('latency', (ms, out) => {
    out.textContent = `${ms} ms`;
    const shift = TAU * NOISE_HZ * (ms / 1000);
    const cycles = 2;
    latencyPlot({
      'wave-a': (u) => 0.5 * Math.sin(TAU * cycles * u),
      'wave-b': (u) => -0.5 * Math.sin(TAU * cycles * u - shift),
      'wave-sum': (u) => 0.5 * Math.sin(TAU * cycles * u) - 0.5 * Math.sin(TAU * cycles * u - shift),
    });
    const residual = Math.abs(2 * Math.sin(shift / 2));
    const degrees = Math.round((shift / Math.PI) * 180) % 360;
    latencyNote.textContent = ms === 0
      ? '没有延迟：反相声波正好对准，模型里残余噪声为零。'
      : `以 100 Hz 噪声为例，相位偏了 ${degrees}°，残余约为原噪声的 ${Math.round(residual * 100)}%${residual > 1 ? '，比不降噪还响' : ''}。`;
  });

  /* ---------- 小测 ---------- */
  const answers = {
    frequency: ['frequency', '对。相同时间里波峰更多，说明振动更快，也就是频率更高。', '不对。振幅变大是波峰变高，波峰数量不会变。'],
    phase: ['opposite', '对。峰正对谷时，两道波每一刻的声压都相反，加起来为零。', '不对。峰对峰会叠得更高，声音更响。'],
    latency: ['timing', '对。晚到的反相波会和噪声错开，峰谷对不上就抵消不干净。', '不对。声速基本不变，问题出在反相波到达的时机。'],
  };
  for (const fieldset of document.querySelectorAll('[data-question]')) {
    const [correct, yes, no] = answers[fieldset.dataset.question];
    const feedback = fieldset.querySelector('.feedback');
    fieldset.addEventListener('change', (event) => {
      const ok = event.target.value === correct;
      fieldset.dataset.state = ok ? 'correct' : 'wrong';
      feedback.textContent = ok ? yes : no;
    });
  }
})();
