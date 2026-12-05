(() => {
  const stage = document.querySelector('[data-stage]');
  const slides = [...stage.querySelectorAll('[data-slide]')];
  const prev = document.querySelector('[data-prev]');
  const next = document.querySelector('[data-next]');
  const count = document.querySelector('[data-count]');
  const interactive = 'a, button, input, select, textarea, summary, [contenteditable], [role="button"], [data-no-advance]';
  let page = 1;
  let touchStart;
  let lastSwipe = -Infinity;

  function showPage() {
    const requested = Number(/^#\/(\d+)$/.exec(location.hash)?.[1]) || 1;
    page = Math.min(requested, slides.length);
    const hash = `#/${page}`;
    if (location.hash !== hash) history.replaceState(null, '', hash);

    for (const [index, slide] of slides.entries()) {
      slide.hidden = index !== page - 1;
    }
    prev.disabled = page === 1;
    next.disabled = page === slides.length;
    count.textContent = `${String(page).padStart(2, '0')} / ${String(slides.length).padStart(2, '0')}`;
  }

  function move(delta) {
    const destination = page + delta;
    if (destination < 1 || destination > slides.length) return;
    location.hash = `/${destination}`;
    showPage();
  }

  prev.addEventListener('click', () => move(-1));
  next.addEventListener('click', () => move(1));
  window.addEventListener('hashchange', showPage);
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.target.closest('input, textarea, select, [contenteditable]')) return;
    const isSpace = event.code === 'Space';
    if (isSpace && event.target.closest(interactive)) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && !isSpace) return;
    event.preventDefault();
    move(event.key === 'ArrowLeft' || (isSpace && event.shiftKey) ? -1 : 1);
  });
  stage.addEventListener('click', (event) => {
    if (performance.now() - lastSwipe < 400 || event.target.closest(interactive) || getSelection()?.toString()) return;
    move(1);
  });
  stage.addEventListener('touchstart', (event) => {
    lastSwipe = -Infinity;
    touchStart = event.touches.length === 1 && !event.target.closest(interactive) ? event.touches[0] : null;
  }, { passive: true });
  stage.addEventListener('touchend', (event) => {
    if (!touchStart) return;
    const touch = [...event.changedTouches].find((item) => item.identifier === touchStart.identifier);
    const dx = touch ? touch.clientX - touchStart.clientX : 0;
    const dy = touch ? touch.clientY - touchStart.clientY : 0;
    touchStart = null;
    if (Math.abs(dx) < 42 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
    lastSwipe = performance.now();
    move(dx < 0 ? 1 : -1);
  }, { passive: true });
  stage.addEventListener('touchcancel', () => { touchStart = null; });
  showPage();
})();
