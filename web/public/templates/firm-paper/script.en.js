const counters = document.querySelectorAll('[data-count]');
const formatter = new Intl.NumberFormat('en-GB');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

if ('IntersectionObserver' in window && !reducedMotion.matches) {
  const observer = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      if (reducedMotion.matches) continue;

      const final = Number(target.dataset.count);
      const started = performance.now();
      function frame(now) {
        const progress = Math.min(1, (now - started) / 650);
        const eased = 1 - (1 - progress) ** 3;
        target.textContent = formatter.format(Math.round(eased * final));
        if (progress < 1) window.requestAnimationFrame(frame);
      }
      window.requestAnimationFrame(frame);
    }
  }, { threshold: .55 });

  counters.forEach((counter) => observer.observe(counter));
}

const form = document.getElementById('consult-form');
const formError = document.getElementById('form-error');
const success = document.getElementById('success');
const successTitle = document.getElementById('success-title');
const successNote = document.getElementById('success-note');
const storageKey = 'fcloud-template-firm-paper-appointment';
const fields = ['name', 'phone', 'service', 'time'];

function showSuccess(entry, focus = false) {
  form.hidden = true;
  success.hidden = false;
  const slot = new Intl.DateTimeFormat('en-GB', {
    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date(entry.time));
  successNote.textContent = `${entry.name}, your "${entry.service}" consultation request is saved for ${slot}.`;
  if (focus) successTitle.focus();
}

try {
  const entry = JSON.parse(localStorage.getItem(storageKey));
  if (entry && fields.every((field) => typeof entry[field] === 'string') && Number.isFinite(Date.parse(entry.time))) {
    for (const field of fields) form.elements[field].value = entry[field];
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
  const phone = entry.phone.replace(/[\s()-]/g, '');
  const invalid = [
    [!entry.name, 'name', 'Please enter your name.'],
    [!/^(?:\+86)?1[3-9]\d{9}$|^0\d{9,11}$/.test(phone), 'phone', 'Please enter a valid phone number.'],
    [Date.parse(entry.time) <= Date.now(), 'time', 'The preferred time must be later than now.'],
  ].find(([failed]) => failed);
  if (invalid) {
    const [, name, message] = invalid;
    form.elements[name].setCustomValidity(message);
    form.elements[name].reportValidity();
    return;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(entry));
    showSuccess(entry, true);
  } catch {
    formError.textContent = 'This browser cannot save the booking.';
  }
});

document.getElementById('edit-entry').addEventListener('click', () => {
  success.hidden = true;
  form.hidden = false;
  form.elements.name.focus();
});
