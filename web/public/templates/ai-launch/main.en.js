const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const canvas = document.getElementById('lightfield');
const context = canvas.getContext('2d');

if (context) {
  const grain = document.createElement('canvas');
  grain.width = grain.height = 192;
  const grainContext = grain.getContext('2d');
  const pixels = grainContext.createImageData(grain.width, grain.height);
  let seed = 193;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let i = 0; i < pixels.data.length; i += 4) {
    const tone = random() < .47 ? 0 : 255;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = tone;
    pixels.data[i + 3] = random() * 27;
  }
  grainContext.putImageData(pixels, 0, 0);
  const grainPattern = context.createPattern(grain, 'repeat');
  const particles = Array.from({ length: 240 }, () => [random(), random(), random(), random()]);
  const palette = getComputedStyle(document.documentElement);
  const magenta = palette.getPropertyValue('--accent').trim();
  const purple = palette.getPropertyValue('--purple').trim();
  const cyan = palette.getPropertyValue('--accent-2').trim();
  const ink = palette.getPropertyValue('--ink').trim();
  let width = 0;
  let height = 0;
  let frame = 0;
  let lastFrame = 0;
  let visible = true;

  function draw(time) {
    const compact = width < 761;
    const centerX = width * (compact ? .52 : .715);
    const centerY = height * (compact ? .38 : .51);
    const scale = compact ? Math.min(width * .56, height * .38) : Math.min(width * .34, height * .55);
    context.globalAlpha = 1;
    context.globalCompositeOperation = 'source-over';
    const background = context.createRadialGradient(centerX, centerY, 1, centerX, centerY, scale * 1.65);
    background.addColorStop(0, '#170c26');
    background.addColorStop(.59, '#0b0818');
    background.addColorStop(1, '#000000');
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);

    context.globalCompositeOperation = 'screen';
    const clouds = [
      [-.68, -.2, 1.02, magenta, '.19'],
      [.11, .13, 1.18, purple, '.24'],
      [.66, -.36, .86, cyan, '.15']
    ];
    for (const [offsetX, offsetY, radius, color, opacity] of clouds) {
      const x = centerX + (offsetX + Math.sin(time + offsetY) * .06) * scale;
      const y = centerY + offsetY * scale;
      const alpha = Math.round(Number(opacity) * 255).toString(16).padStart(2, '0');
      const cloud = context.createRadialGradient(x, y, 0, x, y, radius * scale);
      cloud.addColorStop(0, color + alpha);
      cloud.addColorStop(1, color + '00');
      context.fillStyle = cloud;
      context.fillRect(x - radius * scale, y - radius * scale, radius * scale * 2, radius * scale * 2);
    }

    const gradient = context.createLinearGradient(centerX - scale, centerY + scale * .4, centerX + scale, centerY - scale * .55);
    gradient.addColorStop(0, magenta);
    gradient.addColorStop(.37, magenta);
    gradient.addColorStop(.62, purple);
    gradient.addColorStop(.9, cyan);
    gradient.addColorStop(1, cyan);
    context.strokeStyle = gradient;
    context.lineCap = 'round';
    for (let line = 0; line < 63; line++) {
      const fraction = line / 62;
      const side = fraction * 2 - 1;
      context.beginPath();
      for (let point = 0; point <= 170; point++) {
        const angle = point / 170 * Math.PI * 2;
        const twist = angle * 1.52 + time * .46;
        const radius = .75 + .14 * Math.cos(angle * 2 + time) + side * (.14 + .08 * Math.cos(twist));
        const x = Math.cos(angle) * radius * 1.19 + .18 * Math.sin(angle * 2 + .55);
        const y = Math.sin(angle) * radius * .59 + .23 * Math.sin(angle * 2 + 1.05) + side * .17 * Math.sin(twist);
        const px = centerX + (x * .9 + y * .44) * scale;
        const py = centerY + (y * .9 - x * .44) * scale;
        if (point === 0) context.moveTo(px, py);
        else context.lineTo(px, py);
      }
      context.globalAlpha = line % 8 === 0 ? .43 : .15;
      context.lineWidth = line % 8 === 0 ? 1.35 : .72;
      context.stroke();
    }
    for (const [x, y, strength, phase] of particles) {
      const px = centerX + (x - .5) * scale * 2.45;
      const py = centerY + (y - .5) * scale * 2.02;
      context.fillStyle = phase < .3 ? cyan : phase > .67 ? magenta : ink;
      context.globalAlpha = strength * (.18 + .16 * Math.sin(time + phase * 7));
      context.fillRect(px, py, strength > .94 ? 2 : 1, strength > .94 ? 2 : 1);
    }
    if (grainPattern) {
      context.globalCompositeOperation = 'soft-light';
      context.globalAlpha = .58;
      context.fillStyle = grainPattern;
      context.fillRect(0, 0, width, height);
    }
  }

  function play(timestamp) {
    if (timestamp - lastFrame > 30) {
      draw(timestamp * .00021);
      lastFrame = timestamp;
    }
    frame = requestAnimationFrame(play);
  }

  function syncMotion() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (visible && !document.hidden && !reducedMotion.matches) frame = requestAnimationFrame(play);
  }

  function resize() {
    const bounds = canvas.getBoundingClientRect();
    width = Math.max(1, bounds.width);
    height = Math.max(1, bounds.height);
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    draw(reducedMotion.matches ? 0 : lastFrame * .00021);
  }

  resize();
  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncMotion();
  }).observe(canvas);
  reducedMotion.addEventListener('change', () => {
    draw(0);
    syncMotion();
  });
  document.addEventListener('visibilitychange', syncMotion);
}

const films = [
  { style: 'orbit', title: 'Tomorrow Orbit', caption: 'A ring of light grazes the edge of a planet as the camera creeps forward.' },
  { style: 'dunes', title: 'Last Afterglow', caption: 'Past the valley, the sun holds on at the horizon for one last moment.' },
  { style: 'wave', title: 'Deep Water Echo', caption: 'The camera sinks with the current, following ripples as they fade.' },
  { style: 'horizon', title: 'Beyond the Horizon', caption: 'Shapes emerge slowly over a sea of misted violet.' }
];
const dialog = document.getElementById('screening-dialog');
let currentFilm = 0;

function showFilm(index) {
  const film = films[index];
  currentFilm = index;
  document.getElementById('dialog-title').textContent = film.title;
  document.getElementById('dialog-caption').textContent = film.caption;
  document.getElementById('dialog-shot').className = 'shot moving shot-' + film.style;
}

document.querySelectorAll('[data-watch]').forEach((button) => {
  button.addEventListener('click', () => {
    showFilm(Number(button.dataset.watch || 0));
    dialog.showModal();
  });
});
document.getElementById('dialog-next').addEventListener('click', () => {
  showFilm((currentFilm + 1) % films.length);
});

const strip = document.getElementById('film-strip');
for (const [id, direction] of [['film-prev', -1], ['film-next', 1]]) {
  document.getElementById(id).addEventListener('click', () => {
    const gap = Number.parseFloat(getComputedStyle(strip).columnGap);
    const distance = strip.firstElementChild.getBoundingClientRect().width + gap;
    strip.scrollBy({ left: direction * distance, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  });
}

const signup = document.getElementById('signup');
const signupStatus = document.getElementById('signup-status');
const storageKey = 'nightfall-waitlist';
try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (saved && typeof saved.email === 'string') {
    signup.elements.email.value = saved.email;
    signup.elements.purpose.value = saved.purpose;
    signupStatus.textContent = 'This browser already has a saved entry.';
  }
} catch {
  // The form stays usable when local storage is unavailable or malformed.
}

signup.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!signup.reportValidity()) return;
  const entry = {
    email: signup.elements.email.value.trim(),
    purpose: signup.elements.purpose.value
  };
  try {
    localStorage.setItem(storageKey, JSON.stringify(entry));
    signupStatus.textContent = 'You\'re on the list — saved in this browser.';
  } catch {
    signupStatus.textContent = 'This browser can\'t save your entry. Check your storage settings and try again.';
  }
});
