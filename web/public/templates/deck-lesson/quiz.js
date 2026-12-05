for (const quiz of document.querySelectorAll("[data-quiz]")) {
  const options = quiz.querySelectorAll("button[data-feedback]");
  const feedback = quiz.querySelector("[data-feedback-output]");
  for (const option of options) {
    option.addEventListener("click", () => {
      for (const item of options) item.setAttribute("aria-pressed", String(item === option));
      feedback.dataset.result = option.hasAttribute("data-correct") ? "correct" : "incorrect";
      feedback.textContent = option.dataset.feedback;
    });
  }
}
