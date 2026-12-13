const startTime = new Date(document.getElementById('event-date').dateTime).getTime();
const countdownCaption = document.getElementById('countdown-caption');
const units = new Map(
  Array.from(document.querySelectorAll('[data-unit]'), (node) => [node.dataset.unit, node]),
);

function updateCountdown() {
  const seconds = Math.max(0, Math.ceil((startTime - Date.now()) / 1000));
  const values = {
    days: Math.floor(seconds / 86400),
    hours: Math.floor((seconds % 86400) / 3600),
    minutes: Math.floor((seconds % 3600) / 60),
    seconds: seconds % 60,
  };
  for (const [unit, node] of units) {
    const text = String(values[unit]).padStart(2, '0');
    if (node.textContent !== text) node.textContent = text;
  }
  if (seconds === 0) countdownCaption.textContent = 'The day has started';
  return seconds > 0;
}

if (updateCountdown()) {
  const tick = window.setInterval(() => {
    if (!updateCountdown()) window.clearInterval(tick);
  }, 1000);
}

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

const form = document.getElementById('event-form');
const formError = document.getElementById('form-error');
const success = document.getElementById('success');
const successTitle = document.getElementById('success-title');
const successNote = document.getElementById('success-note');
const storageKey = 'fcloud-template-event-playful-registration';

function showSuccess(entry, focus = false) {
  form.hidden = true;
  success.hidden = false;
  successNote.textContent = `${entry.name}, check in at the Round Timber Workshop on 17 April at 09:00.`;
  if (focus) successTitle.focus();
}

try {
  const entry = JSON.parse(localStorage.getItem(storageKey));
  if (entry && ['name', 'phone', 'company', 'role'].every((field) => typeof entry[field] === 'string')) {
    for (const field of ['name', 'phone', 'company', 'role']) form.elements[field].value = entry[field];
    showSuccess(entry);
  }
} catch {
  // The form stays available if browser storage cannot be read.
}

form.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
});
form.addEventListener('input', (event) => {
  event.target.setCustomValidity('');
  formError.textContent = '';
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const entry = Object.fromEntries(Array.from(new FormData(form), ([key, value]) => [key, value.trim()]));
  for (const [name, message] of [['name', 'Please enter your name.'], ['company', 'Please enter a company or organisation — enter “Individual” if you are coming on your own.']]) {
    if (entry[name]) continue;
    const field = form.elements[name];
    field.setCustomValidity(message);
    field.reportValidity();
    return;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(entry));
    showSuccess(entry, true);
  } catch {
    formError.textContent = 'This browser cannot save your registration.';
  }
});

document.getElementById('edit-entry').addEventListener('click', () => {
  success.hidden = true;
  form.hidden = false;
  form.elements.name.focus();
});
