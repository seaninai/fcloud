const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const showcase = document.querySelector("#showcase");
const phone = document.querySelector(".phone-mover");

function resetTilt() {
  phone.style.removeProperty("--tilt-x");
  phone.style.removeProperty("--tilt-y");
}

showcase.addEventListener("pointermove", (event) => {
  if (reducedMotion.matches || event.pointerType !== "mouse") return;
  const bounds = showcase.getBoundingClientRect();
  const x = (event.clientX - bounds.left) / bounds.width - .5;
  const y = (event.clientY - bounds.top) / bounds.height - .5;
  phone.style.setProperty("--tilt-x", `${x * 14}deg`);
  phone.style.setProperty("--tilt-y", `${y * -11}deg`);
});
showcase.addEventListener("pointerleave", resetTilt);
reducedMotion.addEventListener("change", resetTilt);

const habits = [...document.querySelectorAll(".habit")];
const progressValue = document.querySelector("#progress-value");
const progressCopy = document.querySelector("#progress-copy");
const progressRing = document.querySelector("#progress-ring");

for (const habit of habits) {
  habit.addEventListener("click", () => {
    habit.setAttribute("aria-pressed", String(habit.getAttribute("aria-pressed") !== "true"));
    const finished = habits.filter((item) => item.getAttribute("aria-pressed") === "true").length;
    progressValue.textContent = `${finished} / ${habits.length}`;
    progressRing.style.setProperty("--progress", `${finished / habits.length * 100}%`);
    progressCopy.textContent = finished === habits.length ? "That's everything for today." : "Keep your own pace.";
  });
}

const tabs = document.querySelectorAll(".phone-tabs button");
for (const tab of tabs) {
  tab.addEventListener("click", () => {
    for (const item of tabs) {
      const selected = item === tab;
      item.setAttribute("aria-pressed", String(selected));
      document.getElementById(item.getAttribute("aria-controls")).hidden = !selected;
    }
  });
}

const track = document.querySelector("#review-track");
const previous = document.querySelector(".review-prev");
const next = document.querySelector(".review-next");
function updateReviewControls() {
  previous.disabled = track.scrollLeft < 2;
  next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 2;
}
function moveReviews(direction) {
  const [first, second] = track.children;
  track.scrollBy({
    left: direction * (second.offsetLeft - first.offsetLeft),
    behavior: reducedMotion.matches ? "instant" : "smooth",
  });
}
previous.addEventListener("click", () => moveReviews(-1));
next.addEventListener("click", () => moveReviews(1));
track.addEventListener("scroll", updateReviewControls, { passive: true });
new ResizeObserver(updateReviewControls).observe(track);
updateReviewControls();

const downloadDialog = document.querySelector(".download-dialog");
const downloadPlatform = document.querySelector("#download-platform");
const downloadGuide = document.querySelector("#download-guide");
const downloads = {
  phone: { platform: "Phone guide", file: "./phone-guide.en.txt" },
  tablet: { platform: "Tablet guide", file: "./tablet-guide.en.txt" },
};

for (const button of document.querySelectorAll("[data-download]")) {
  button.addEventListener("click", () => {
    const product = downloads[button.dataset.download];
    downloadPlatform.textContent = product.platform;
    downloadGuide.href = product.file;
    downloadDialog.showModal();
  });
}
