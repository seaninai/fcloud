const tabs = Array.from(document.querySelectorAll('[role="tab"]'));

function selectTab(active) {
  for (const tab of tabs) {
    const selected = tab === active;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const index = tabs.indexOf(tab);
    const next = {
      ArrowLeft: tabs[(index - 1 + tabs.length) % tabs.length],
      ArrowRight: tabs[(index + 1) % tabs.length],
      Home: tabs[0],
      End: tabs[tabs.length - 1],
    }[event.key];
    if (!next) return;
    event.preventDefault();
    selectTab(next);
    next.focus();
  });
}

const today = document.querySelector(`.hours [data-day="${new Date().getDay()}"]`);
today.classList.add('today');
today.setAttribute('aria-current', 'date');
const todayLabel = document.createElement('span');
todayLabel.className = 'today-tag';
todayLabel.textContent = 'Today';
today.querySelector('th').append(todayLabel);

const address = document.getElementById('address');
const copyButton = document.getElementById('copy-address');
const copyStatus = document.getElementById('copy-status');
copyButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(address.textContent.trim());
    copyStatus.textContent = 'Address copied.';
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(address);
    selection.removeAllRanges();
    selection.addRange(range);
    const copied = document.execCommand('copy');
    if (copied) selection.removeAllRanges();
    copyStatus.textContent = copied ? 'Address copied.' : 'Address selected — copy it by hand.';
  }
});

if ('IntersectionObserver' in window) {
  const revealObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('appear');
      revealObserver.unobserve(entry.target);
    }
  }, { threshold: .12 });

  document.querySelectorAll('.reveal').forEach((section) => revealObserver.observe(section));
}
