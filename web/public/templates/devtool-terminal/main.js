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
      status.textContent = '已复制安装命令。';
      button.querySelector('span').textContent = '已复制';
      clearTimeout(resetLabel);
      resetLabel = setTimeout(() => {
        button.querySelector('span').textContent = '复制';
      }, 2000);
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(commandElement.lastChild);
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = '自动复制不可用，命令已选中，可手动复制。';
    }
  });
}

const resourceDialog = document.getElementById('resource-dialog');
const resources = {
  source: ['代码仓库', '栈流是虚构 CLI。本页演示了命令输出和配置格式，尚无公开代码仓库。'],
  docs: ['使用文档', '先用 stackflow diff --env preview 查看数据差异，再用 stackflow push --env preview 运行同步。可在能力区查看配置和恢复快照的示例。'],
  community: ['社区', '这是一份本地演示，尚未开放社区。你可以通过更新日志查看示例版本的改动。']
};
document.querySelectorAll('[data-resource]').forEach((button) => {
  button.addEventListener('click', () => {
    const [title, description] = resources[button.dataset.resource];
    document.getElementById('resource-title').textContent = title;
    document.getElementById('resource-description').textContent = description;
    resourceDialog.showModal();
  });
});
