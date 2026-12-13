const projects = [
  {
    name: "City Signals", kind: "Event identity", year: "2025", art: "signal",
    background: "A festival of urban sound wanted to bring the unnoticed noises of the neighbourhood into the gallery. The key visual had to be recognisable on a poster and on a phone screen alike.",
    role: "I drew a stepped form from crossing signals and recording waveforms, built the identity on two colours, then applied the same rule to the programme, tickets and street signage.",
    result: "The key visual breaks down into a set of adaptable blocks, so during the festival the organisers can update listings and directions themselves using one shared layout.",
  },
  {
    name: "Everyday Errors", kind: "Book & editorial design", year: "2024", art: "error",
    background: "The author spent three years collecting handwritten notes left around the city, and wanted a book that paired the images with the corners where they briefly appeared.",
    role: "I set the trim size, type scale and binding. Notes are reproduced at their original size, and the margins carry a scale marking the routes a reader can walk again.",
    result: "The book splits into eight walking chapters, with loose plates that can be read against the main text. Every cover keeps a little of the misregistration from the press run.",
  },
  {
    name: "Drift Coffee", kind: "Brand identity", year: "2024", art: "coffee",
    background: "A small café at the end of an alley wanted passers-by to walk twenty metres further, and needed a menu that stays easy to maintain as the seasons change.",
    role: "I drew an arrow that always points half a beat off, then built the rules for signs, menus, cup sleeves and in-store stickers around it.",
    result: "Staff can print the weekly bean list themselves from an arrow template, and mark the temporary entrance at the alley mouth with the same sticker set.",
  },
  {
    name: "Plant Exchange", kind: "Exhibition wayfinding", year: "2023", art: "plant",
    background: "A neighbourhood exhibition traced how pot plants move between stairwells, roof terraces and street stalls, and needed signs that could move as the day went on.",
    role: "I generated the markers from two overlapping leaf shapes, and laid out reading order, zone numbers and care notes as swappable panels.",
    result: "Volunteers can rearrange the signs between stalls on site, so they guide visitors and still leave room for plants that join the exhibition late.",
  },
  {
    name: "Before Clocking Off", kind: "Type experiment", year: "2022", art: "type",
    background: "This set of letterforms starts from messages left on office glass at the end of the day, looking at how strokes loosen as the hour approaches.",
    role: "I first copied the original notes by hand, then reduced three speeds of the same stroke into a display alphabet and a set of numerals.",
    result: "The study became a folded type specimen: opened out it is a digital clock, folded up it sits on a desk as a calendar.",
  },
];

const clock = document.querySelector("#clock");
const clockFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
function updateClock() {
  const now = new Date();
  clock.textContent = clockFormat.format(now);
  clock.dateTime = now.toISOString();
}
updateClock();
setInterval(updateClock, 1000);

const dialog = document.querySelector("#project-detail");
const hoverArt = document.querySelector("#hover-art");
const artTemplate = document.querySelector("#artwork");

function artwork(project, number) {
  if (project.art === "signal") return document.querySelector(".featured .art").cloneNode(true);
  const art = artTemplate.content.firstElementChild.cloneNode(true);
  art.classList.add(`art-${project.art}`);
  art.querySelector(".art-number").textContent = number;
  art.querySelector(".art-title").textContent = project.name;
  art.querySelector(".art-year").textContent = project.year;
  return art;
}

function movePreview(event) {
  const offset = 16;
  const width = hoverArt.offsetWidth;
  const height = hoverArt.offsetHeight;
  const left = event.clientX + offset + width <= innerWidth ? event.clientX + offset : event.clientX - offset - width;
  const top = event.clientY + offset + height <= innerHeight ? event.clientY + offset : event.clientY - offset - height;
  hoverArt.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, top)}px)`;
}

for (const trigger of document.querySelectorAll("[data-open-project]")) {
  const index = Number(trigger.dataset.openProject);
  const project = projects[index];
  const number = String(index + 1).padStart(2, "0");

  if (trigger.classList.contains("project")) {
    trigger.addEventListener("pointerenter", (event) => {
      if (event.pointerType !== "mouse") return;
      hoverArt.replaceChildren(artwork(project, number));
      hoverArt.hidden = false;
      movePreview(event);
    });
    trigger.addEventListener("pointermove", (event) => {
      if (!hoverArt.hidden) movePreview(event);
    });
    trigger.addEventListener("pointerleave", () => { hoverArt.hidden = true; });
  }
  trigger.addEventListener("click", () => {
    hoverArt.hidden = true;
    document.querySelector("#detail-number").textContent = `Project ${number} / ${projects.length}`;
    document.querySelector("#detail-title").textContent = project.name;
    document.querySelector("#detail-meta").textContent = `${project.kind} / ${project.year}`;
    document.querySelector("#detail-background").textContent = project.background;
    document.querySelector("#detail-role").textContent = project.role;
    document.querySelector("#detail-result").textContent = project.result;
    document.querySelector("#detail-art").replaceChildren(artwork(project, number));
    dialog.showModal();
    dialog.scrollTop = 0;
  });
}

document.querySelector("#copy-email").addEventListener("click", async () => {
  const address = document.querySelector("#email-address");
  const status = document.querySelector("#copy-status");
  try {
    await navigator.clipboard.writeText(address.textContent);
    status.textContent = "Email address copied.";
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(address);
    selection.removeAllRanges();
    selection.addRange(range);
    if (document.execCommand("copy")) {
      selection.removeAllRanges();
      status.textContent = "Email address copied.";
    } else {
      status.textContent = "Email address selected. Copy it manually.";
    }
  }
});
