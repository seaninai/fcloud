const terminal = document.querySelector('.terminal');
const typed = document.getElementById('typed-command');
const command = typed.textContent;
const output = [...document.querySelectorAll('#term-output li')];
const progressFill = document.getElementById('progress-fill');
const progressValue = document.getElementById('progress-value');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let terminalVisible = false;
let playing = false;
let sequenceTimer = 0;

function setProgress(percent) {
  progressFill.style.transform = 'scaleX(' + percent / 100 + ')';
  progressValue.textContent = percent + '%';
}

function showResult() {
  typed.textContent = command;
  for (const row of output) row.hidden = false;
  setProgress(100);
}

function stopSequence() {
  clearTimeout(sequenceTimer);
  playing = false;
  showResult();
}

function scheduleReplay() {
  if (!document.hidden && terminalVisible && !reducedMotion.matches) {
    sequenceTimer = setTimeout(play, 5200);
  }
}

function play() {
  stopSequence();
  if (reducedMotion.matches || document.hidden) return;
  playing = true;

  const steps = [];
  for (let i = 1; i <= command.length; i++) {
    steps.push({ wait: 32, run: () => { typed.textContent = command.slice(0, i); } });
  }
  for (const row of output.slice(0, 4)) {
    steps.push({ wait: 105, run: () => { row.hidden = false; } });
  }
  for (const percent of [24, 58, 83, 100]) {
    steps.push({ wait: 110, run: () => setProgress(percent) });
  }
  steps.push({ wait: 120, run: () => { output[4].hidden = false; } });

  function runStep(index) {
    const step = steps[index];
    if (!step) {
      playing = false;
      scheduleReplay();
      return;
    }
    sequenceTimer = setTimeout(() => {
      step.run();
      runStep(index + 1);
    }, step.wait);
  }

  typed.textContent = '';
  for (const row of output) row.hidden = true;
  setProgress(0);
  runStep(0);
}

function refreshSequence() {
  stopSequence();
  scheduleReplay();
}

document.getElementById('replay').addEventListener('click', play);
new IntersectionObserver(([entry]) => {
  terminalVisible = entry.isIntersecting;
  if (!terminalVisible || !playing) refreshSequence();
}).observe(terminal);
reducedMotion.addEventListener('change', refreshSequence);
document.addEventListener('visibilitychange', refreshSequence);

for (const button of document.querySelectorAll('[data-copy]')) {
  const group = button.closest('.install');
  const commandElement = group.querySelector('code');
  const status = group.parentElement.querySelector('.copy-status');
  const installCommand = commandElement.lastChild.textContent.trim();
  let resetLabel = 0;

  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(installCommand);
      status.textContent = 'Install command copied.';
      button.querySelector('span').textContent = 'Copied';
      clearTimeout(resetLabel);
      resetLabel = setTimeout(() => {
        button.querySelector('span').textContent = 'Copy';
      }, 2000);
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(commandElement.lastChild);
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = 'Automatic copy is unavailable. The command is selected, so you can copy it manually.';
    }
  });
}

const resourceDialog = document.getElementById('resource-dialog');
const resources = {
  source: ['Repository', 'Stackflow is a fictional CLI. This page shows the command output and config format; there is no public repository yet.'],
  docs: ['Documentation', 'Start with stackflow diff --env preview to inspect the data diff, then run stackflow push --env preview to sync. The features section shows the config and snapshot restore examples.'],
  community: ['Community', 'This is a local demo and there is no community yet. The changelog shows how the sample versions changed.']
};
document.querySelectorAll('[data-resource]').forEach((button) => {
  button.addEventListener('click', () => {
    const [title, description] = resources[button.dataset.resource];
    document.getElementById('resource-title').textContent = title;
    document.getElementById('resource-description').textContent = description;
    resourceDialog.showModal();
  });
});
