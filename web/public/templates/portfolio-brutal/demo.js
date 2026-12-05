const projects = [
  {
    name: "城市信号", kind: "活动视觉", year: "2025", art: "signal",
    background: "城市声音艺术节想把街区里不易察觉的声音带进展场。主视觉要在海报和手机屏幕上都能迅速被认出。",
    role: "我从路口的信号灯和录音软件的波形里提取出阶梯图形，用两种色彩建立主视觉，再把同一规则用于场刊、票券和路牌。",
    result: "主视觉被拆成一组可变形的图块。展期里，组织者能用统一的版式自行更新节目单和活动指引。",
  },
  {
    name: "日常误差", kind: "书籍与编辑设计", year: "2024", art: "error",
    background: "作者收集了三年间遗落在城市里的手写便条，想把图像和它们短暂出现的街角写成一本书。",
    role: "我负责书籍尺寸、内页字级和装帧。便条按原尺寸影印，页边用刻度标注读者能重走的路线。",
    result: "书分成八个步行章节，散页和正文可交错阅读。每本的封面都保留印刷套色留下的一点偏差。",
  },
  {
    name: "偏航咖啡", kind: "品牌识别", year: "2024", art: "coffee",
    background: "一家开在巷子尽头的小店，希望路过的人愿意多走二十米，也希望菜单随季节变化时方便维护。",
    role: "我画了一支方向总差半拍的箭头，围绕它做出招牌、菜单、杯套和店内贴纸的应用规则。",
    result: "店员可以用箭头模板自己印刷每周豆单，也能用同一组贴纸在巷口标记临时入口。",
  },
  {
    name: "植物租界", kind: "展览导视", year: "2023", art: "plant",
    background: "一个社区展览记录盆栽怎样在楼梯间、晒台和街边摊之间流转，需要能随一天里的变化移动的指引。",
    role: "我用两片互相叠合的叶形生成路标，把阅读顺序、展区编号和植物照看说明排成可替换的牌面。",
    result: "现场志愿者能在不同摊位之间重新安排路标，既能引路，也能给临时加入展览的植物留座。",
  },
  {
    name: "下班之前", kind: "字体实验", year: "2022", art: "type",
    background: "这组字形以写在办公室玻璃上的下班留言为起点，观察临近结束时笔画如何变得潦草。",
    role: "我先临写原始字条，再把同一笔画的三种速度提炼为一套标题字和一组数字。",
    result: "试验成果被编进一张折叠字样表，展开是数字时钟，折起来可以当办公桌上的日历。",
  },
];

const clock = document.querySelector("#clock");
const clockFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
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
    document.querySelector("#detail-number").textContent = `作品 ${number} / ${projects.length}`;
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
    status.textContent = "已复制邮箱地址。";
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(address);
    selection.removeAllRanges();
    selection.addRange(range);
    if (document.execCommand("copy")) {
      selection.removeAllRanges();
      status.textContent = "已复制邮箱地址。";
    } else {
      status.textContent = "已选中邮箱，请手动复制。";
    }
  }
});
