const tasks = [
  ["OR-027", "In progress", "Page structure", "Map the three key paths a first-time visitor takes, and move the project entry points somewhere easier to find.", "Design", "18 April", "Delivery posted review notes", "Today · 10:24"],
  ["OR-028", "Done", "Empty-state copy", "Write the copy for project lists, search and empty boards, so members know where to start.", "Content", "19 April", "Design confirmed the final copy", "Today · 09:18"],
  ["OR-031", "In progress", "Mobile review notes", "Check the first screen and task detail on common devices, and flag anything that has to be fixed before release.", "QA", "21 April", "QA added two review notes", "Yesterday · 16:40"],
  ["OR-032", "To do", "Accessibility review", "Walk through the components in keyboard order, and confirm input labels, focus and important messages.", "Research", "23 April", "Delivery added the sign-off steps", "Yesterday · 14:36"],
  ["OR-036", "To do", "Release checklist", "Confirm the release order, who to notify and the rollback conditions, then schedule the observation window for the day.", "Product", "24 April", "Product created the release checklist", "Yesterday · 11:05"],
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
  const label = paused ? "Resume auto-advance" : "Pause auto-advance";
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
      element.textContent = "€" + rate;
      if (index > 0) {
        const amountSaved = (priceByPeriod.monthly[index] - rate) * 12;
        savings[index].textContent = annual ? "€" + rate * 12 + " billed yearly, €" + amountSaved + " saved per seat" : "Billed monthly";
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
