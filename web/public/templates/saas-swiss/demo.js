const tasks = [
  ["XC-027", "进行中", "新版首页信息架构", "梳理首次访问的三条关键路径，把项目入口移到更容易找到的位置。", "设计组", "4 月 18 日", "交付组提交了评审意见", "今天 · 10:24"],
  ["XC-028", "已完成", "补齐空状态文案", "给项目列表、搜索和空白看板补齐文案，告诉成员可以先从哪里开始。", "内容组", "4 月 19 日", "设计组确认了最终文案", "今天 · 09:18"],
  ["XC-031", "进行中", "移动端走查与标注", "检查常用机型的首屏和任务详情，标注需要在发布前修复的问题。", "测试组", "4 月 21 日", "测试组新增了两条走查记录", "昨天 · 16:40"],
  ["XC-032", "待处理", "交付前无障碍检查", "按键盘访问顺序走查组件，核对输入标签、焦点和重要提示。", "研究组", "4 月 23 日", "交付组补充了验收步骤", "昨天 · 14:36"],
  ["XC-036", "待处理", "整理版本发布清单", "核对发布顺序、通知对象和回退条件，安排当日观察窗口。", "产品组", "4 月 24 日", "产品组创建了发布清单", "昨天 · 11:05"],
];

const rows = [...document.querySelectorAll("[data-task]")];
const detailFields = ["id", "status", "title", "description", "owner", "date"].map((key) => document.getElementById("detail-" + key));
const activity = document.getElementById("detail-activity");
const cycle = document.getElementById("cycle");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let selected = 0;
let paused = reducedMotion.matches;
let cycleTimer;

function selectTask(index) {
  selected = index;
  rows.forEach((row, rowIndex) => {
    row.classList.toggle("active", rowIndex === selected);
    row.setAttribute("aria-pressed", String(rowIndex === selected));
  });
  const task = tasks[index];
  detailFields.forEach((field, valueIndex) => { field.textContent = task[valueIndex]; });
  const time = document.createElement("small");
  time.textContent = task[7];
  activity.replaceChildren(task[6], time);
}

function scheduleCycle() {
  clearInterval(cycleTimer);
  if (!paused && !document.hidden) {
    cycleTimer = setInterval(() => {
      if (!document.activeElement?.closest("#task-list")) {
        selectTask((selected + 1) % tasks.length);
      }
    }, 4200);
  }
}

function updateCycleButton() {
  const label = paused ? "开始自动切换" : "暂停自动切换";
  cycle.setAttribute("aria-label", label);
  cycle.setAttribute("aria-pressed", String(paused));
  cycle.querySelector("span").textContent = label;
  cycle.querySelector("use").setAttribute("href", paused ? "#i-play" : "#i-pause");
  scheduleCycle();
}

rows.forEach((row, index) => {
  row.addEventListener("click", () => {
    selectTask(index);
    scheduleCycle();
  });
});
cycle.addEventListener("click", () => {
  paused = !paused;
  updateCycleButton();
});
reducedMotion.addEventListener("change", (event) => {
  paused = event.matches;
  updateCycleButton();
});
document.addEventListener("visibilitychange", scheduleCycle);
updateCycleButton();

const periods = [...document.querySelectorAll("[data-period]")];
const prices = [...document.querySelectorAll("[data-price]")];
const savings = [...document.querySelectorAll("[data-saving]")];
const priceByPeriod = { monthly: [0, 39, 79], annual: [0, 29, 59] };

periods.forEach((control) => {
  control.addEventListener("click", () => {
    const period = control.dataset.period;
    const annual = period === "annual";
    periods.forEach((item) => item.setAttribute("aria-pressed", String(item === control)));
    prices.forEach((element, index) => {
      const rate = priceByPeriod[period][index];
      element.textContent = "¥" + rate;
      if (index > 0) {
        const amountSaved = (priceByPeriod.monthly[index] - rate) * 12;
        savings[index].textContent = annual ? "年付 ¥" + rate * 12 + "，每席省 ¥" + amountSaved : "按月支付";
      }
    });
  });
});

const dialog = document.getElementById("entry-dialog");
const dialogTitle = document.getElementById("entry-title");
document.querySelectorAll("[data-dialog]").forEach((button) => {
  button.addEventListener("click", () => {
    dialogTitle.textContent = button.dataset.dialog;
    dialog.returnValue = "";
    dialog.showModal();
  });
});
dialog.addEventListener("close", () => {
  if (dialog.returnValue === "preview") {
    document.getElementById("preview").scrollIntoView();
    rows[selected].focus({ preventScroll: true });
  }
});
