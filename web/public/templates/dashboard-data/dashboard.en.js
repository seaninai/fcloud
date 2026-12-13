"use strict";

const $ = (selector) => document.querySelector(selector);
const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const integer = new Intl.NumberFormat("en-GB");
const byText = new Intl.Collator("en", { numeric: true });
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const metricAnimations = new WeakMap();
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const channelColors = ["--accent", "--warn", "--ok", "--bad", "--violet", "--orange", "--sky"];
const pageSize = 8;
const metricFormat = { sales: money.format, orders: integer.format, average: money.format, rate: (value) => (value * 100).toFixed(2) + "%" };
const trend = $("#trend");
const trendTooltip = $("#trend-tooltip");
const heat = $("#heat");
const heatTooltip = $("#heat-tooltip");
const showPrevious = $("#show-previous");
const controls = [...document.querySelectorAll("[data-days]")];
const sortButtons = [...document.querySelectorAll("[data-sort]")];
const state = { days: 30, search: "", page: 1, sort: "date", ascending: false, orders: [], metrics: null };
let trendChart = null;
let trendIndex = -1;

function svgElement(name, attributes = {}, label) {
  const shape = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [attribute, value] of Object.entries(attributes)) shape.setAttribute(attribute, value);
  if (label !== undefined) shape.textContent = label;
  return shape;
}

function totals(days) {
  let sales = 0;
  let orders = 0;
  let sessions = 0;
  days.forEach((day) => {
    sales += day.sales;
    orders += day.paidOrders;
    sessions += day.sessions;
  });
  return { sales, orders, average: sales / orders, rate: orders / sessions };
}

function groupSeries(days, step) {
  const series = [];
  for (let index = 0; index < days.length; index += step) {
    const group = days.slice(index, index + step);
    series.push({ ...totals(group), date: group[0].date, end: group.at(-1).date });
  }
  return series;
}

function dateFull(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10).replaceAll("-", ".");
}

function dateShort(timestamp) {
  return dateFull(timestamp).slice(5).replace(".", "/");
}

function pointsFor(values, toX, toY) {
  return values.map((value, index) => [toX(index), toY(value)]);
}

function pointPath(points) {
  return points.map(([x, y], index) => (index ? "L" : "M") + x.toFixed(2) + " " + y.toFixed(2)).join(" ");
}

function areaPath(points, baseline) {
  return pointPath(points) + " L" + points.at(-1)[0] + " " + baseline + " H" + points[0][0] + " Z";
}

function displayMetric(label, value, format) {
  const prior = metricAnimations.get(label);
  if (prior) cancelAnimationFrame(prior.frame);
  const animation = { value, frame: 0 };
  metricAnimations.set(label, animation);

  if (!prior || reducedMotion.matches || prior.value === value) {
    label.textContent = format(value);
    return;
  }

  const from = prior.value;
  const start = performance.now();
  function count(timestamp) {
    const progress = Math.min(1, (timestamp - start) / 300);
    const eased = 1 - (1 - progress) ** 3;
    animation.value = from + (value - from) * eased;
    label.textContent = format(animation.value);
    if (progress < 1) animation.frame = requestAnimationFrame(count);
  }
  animation.value = from;
  animation.frame = requestAnimationFrame(count);
}

function renderMetrics(currentDays, previousDays) {
  const current = totals(currentDays);
  const previous = totals(previousDays);
  const sparkSeries = groupSeries(currentDays, Math.max(1, Math.ceil(state.days / 13)));
  document.querySelectorAll("[data-metric]").forEach((valueLabel) => {
    const key = valueLabel.dataset.metric;
    const change = (current[key] / previous[key] - 1) * 100;
    const roundedChange = Number(change.toFixed(1));
    displayMetric(valueLabel, current[key], metricFormat[key]);
    valueLabel.classList.remove("updated");
    void valueLabel.offsetWidth;
    valueLabel.classList.add("updated");
    const badge = valueLabel.parentElement.querySelector(".metric-change span");
    badge.className = roundedChange < 0 ? "negative" : "positive";
    badge.textContent = (roundedChange < 0 ? "↓ " : roundedChange > 0 ? "↑ " : "— ") + Math.abs(roundedChange).toFixed(1) + "%";

    const values = sparkSeries.map((period) => period[key]);
    const low = Math.min(...values);
    const scale = Math.max(...values) - low || 1;
    const points = pointsFor(values, (i) => 2 + i * (100 / (values.length - 1)), (v) => 32 - (v - low) / scale * 27);
    valueLabel.parentElement.querySelector(".spark").replaceChildren(
      svgElement("path", { class: "spark-fill", d: areaPath(points, 38) }),
      svgElement("path", { class: "spark-line", d: pointPath(points) }),
    );
  });
}

function renderTrend() {
  const { currentSeries, previousSeries } = state.metrics;
  const width = Math.max(252, Math.round(trend.clientWidth));
  const height = 207;
  const mobile = width < 410;
  const frame = { left: mobile ? 43 : 47, right: width - 18, top: 12, bottom: 174 };
  const maxValue = Math.max(...currentSeries.map((period) => period.sales), ...previousSeries.map((period) => period.sales));
  const step = Math.ceil(maxValue / 4000) * 1000;
  const yMax = step * 4;
  const toX = (i) => frame.left + i * (frame.right - frame.left) / (currentSeries.length - 1);
  const toY = (value) => frame.bottom - value / yMax * (frame.bottom - frame.top);
  const currentPoints = pointsFor(currentSeries.map((period) => period.sales), toX, toY);
  const previousPoints = pointsFor(previousSeries.map((period) => period.sales), toX, toY);
  trend.setAttribute("viewBox", "0 0 " + width + " " + height);
  trend.replaceChildren();

  for (let index = 0; index <= 4; index += 1) {
    const amount = index * step;
    const y = toY(amount);
    trend.append(
      svgElement("line", { class: "trend-gridline", x1: frame.left, x2: frame.right, y1: y, y2: y }),
      svgElement("text", { class: "trend-axis", x: frame.left - 7, y: y + 4, "text-anchor": "end" }, amount ? "€" + amount / 1000 + "k" : "0"),
    );
  }

  const intervals = Math.min(mobile ? 4 : 7, currentSeries.length);
  for (let stepIndex = 0; stepIndex < intervals; stepIndex += 1) {
    const index = Math.round(stepIndex * (currentSeries.length - 1) / (intervals - 1));
    trend.append(svgElement("text", { class: "trend-axis", x: toX(index), y: frame.bottom + 22, "text-anchor": "middle" }, dateShort(currentSeries[index].date)));
  }

  const defs = svgElement("defs");
  const clip = svgElement("clipPath", { id: "trend-reveal" });
  clip.append(svgElement("rect", { class: "chart-reveal", x: frame.left - 3, y: frame.top - 4, width: frame.right - frame.left + 6, height: frame.bottom - frame.top + 6 }));
  defs.append(clip);
  const seriesGroup = svgElement("g", { "clip-path": "url(#trend-reveal)" });
  seriesGroup.append(svgElement("path", { class: "trend-area", d: areaPath(currentPoints, frame.bottom) }));
  if (showPrevious.checked) seriesGroup.append(svgElement("path", { class: "trend-previous", d: pointPath(previousPoints) }));
  seriesGroup.append(svgElement("path", { class: "trend-line", d: pointPath(currentPoints) }));
  const cursor = svgElement("g", { visibility: "hidden", "pointer-events": "none" });
  const guide = svgElement("line", { class: "trend-cross", y1: frame.top, y2: frame.bottom });
  const point = svgElement("circle", { class: "trend-point", r: 4.3 });
  cursor.append(guide, point);
  trend.append(defs, seriesGroup, cursor);
  trendChart = { width, frame, currentPoints, cursor, guide, point };
  $("#previous-key").hidden = !showPrevious.checked;
  clearTrend();
}

function clearTrend() {
  trendIndex = -1;
  trendChart?.cursor.setAttribute("visibility", "hidden");
  trendTooltip.hidden = true;
}

function focusTrend(index) {
  const { width, currentPoints, cursor, guide, point } = trendChart;
  trendIndex = Math.max(0, Math.min(currentPoints.length - 1, index));
  const [x, y] = currentPoints[trendIndex];
  const period = state.metrics.currentSeries[trendIndex];
  const previous = state.metrics.previousSeries[trendIndex];
  cursor.setAttribute("visibility", "visible");
  guide.setAttribute("x1", x);
  guide.setAttribute("x2", x);
  point.setAttribute("cx", x);
  point.setAttribute("cy", y);
  trendTooltip.querySelector("time").textContent = period.date === period.end ? dateFull(period.date) : dateShort(period.date) + " — " + dateShort(period.end);
  trendTooltip.querySelector("b").textContent = money.format(period.sales);
  const compareValue = trendTooltip.querySelector("small");
  compareValue.textContent = "Prev. period " + money.format(previous.sales);
  compareValue.hidden = !showPrevious.checked;
  trendTooltip.hidden = false;
  const tooltipWidth = trendTooltip.offsetWidth;
  trendTooltip.style.left = Math.max(0, Math.min(width - tooltipWidth, x + (x > width * 0.62 ? -tooltipWidth - 10 : 10))) + "px";
  trendTooltip.style.top = "10px";
}

trend.addEventListener("pointermove", (event) => {
  const { frame, currentPoints, width } = trendChart;
  const bounds = trend.getBoundingClientRect();
  const x = (event.clientX - bounds.left) * width / bounds.width;
  focusTrend(Math.round((x - frame.left) * (currentPoints.length - 1) / (frame.right - frame.left)));
});
trend.addEventListener("pointerleave", clearTrend);
trend.addEventListener("focus", () => focusTrend(0));
trend.addEventListener("blur", clearTrend);
trend.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    clearTrend();
    return;
  }
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  event.preventDefault();
  focusTrend(trendIndex + (event.key === "ArrowRight" ? 1 : -1));
});

function renderChannels(orders) {
  const sales = dashboardData.channels.map(() => 0);
  orders.forEach((order) => {
    if (order.status !== "Refunded") sales[order.channelIndex] += order.amount;
  });
  const total = sales.reduce((sum, amount) => sum + amount, 0);
  const donut = $("#donut");
  const legend = $("#channel-legend");
  const radius = 52;
  const length = Math.PI * radius * 2;
  let offset = 0;
  donut.replaceChildren(svgElement("circle", { cx: 74, cy: 74, r: radius, fill: "none", stroke: "var(--surface)", "stroke-width": 20 }));
  legend.replaceChildren();
  $("#channel-count").textContent = sales.filter(Boolean).length;

  sales.forEach((amount, index) => {
    const share = amount / total;
    const shareLabel = (share * 100).toFixed(1) + "%";
    const color = "var(" + channelColors[index] + ")";
    const segmentLength = length * share;
    const circle = svgElement("circle", {
      cx: 74, cy: 74, r: radius, fill: "none", stroke: color,
      "stroke-width": 20, "stroke-dasharray": Math.max(0, segmentLength - 2.5) + " " + length,
      "stroke-dashoffset": -offset, transform: "rotate(-90 74 74)",
    });
    offset += segmentLength;
    circle.append(svgElement("title", {}, dashboardData.channels[index] + " " + shareLabel + " · " + money.format(amount)));
    donut.append(circle);

    const row = document.createElement("li");
    const swatch = document.createElement("i");
    swatch.style.backgroundColor = color;
    swatch.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.textContent = dashboardData.channels[index];
    const shareValue = document.createElement("b");
    shareValue.textContent = shareLabel;
    row.append(swatch, name, shareValue);
    legend.append(row);
  });
}

function hourLabel(hour) {
  return String(hour).padStart(2, "0") + ":00";
}

function renderHeat(days) {
  const bins = Array.from({ length: 7 }, () => Array(24).fill(0));
  days.forEach((day) => day.orders.forEach((order) => { bins[day.weekday][order.hour] += 1; }));
  const max = Math.max(...bins.flat());
  let peak = "";
  heat.replaceChildren();
  bins.forEach((row, weekday) => row.forEach((count, hour) => {
    const label = weekdays[weekday] + " " + hourLabel(hour);
    if (count === max && !peak) peak = label;
    const level = count ? Math.ceil(Math.pow(count / max, 0.85) * 5) : 0;
    heat.append(svgElement("rect", {
      class: "heat-cell", x: hour * 20 + .7, y: weekday * 15 + .7, width: 18.5, height: 13.5,
      rx: 1.4, fill: "var(--heat-" + level + ")", "data-label": label + " · " + count + (count === 1 ? " order" : " orders"),
    }));
  }));
  $("#peak-time").textContent = peak;
  $("#peak-count").textContent = max + " orders in this slot";
  heat.setAttribute("aria-label", "Order activity heatmap for one week by hour. Peak is " + peak + " with " + max + " orders.");
}

heat.addEventListener("pointermove", (event) => {
  const label = event.target.getAttribute("data-label");
  if (!label) {
    heatTooltip.hidden = true;
    return;
  }
  heatTooltip.textContent = label;
  heatTooltip.hidden = false;
  const bounds = $("#heat-chart").getBoundingClientRect();
  const tooltipX = event.clientX - bounds.left + 9;
  heatTooltip.style.left = Math.max(0, Math.min(tooltipX, bounds.width - heatTooltip.offsetWidth)) + "px";
  heatTooltip.style.top = Math.max(0, event.clientY - bounds.top - 36) + "px";
});
heat.addEventListener("pointerleave", () => { heatTooltip.hidden = true; });

function compareOrders(first, second) {
  const left = first[state.sort];
  const right = second[state.sort];
  const order = typeof left === "number" ? left - right : byText.compare(left, right);
  return (state.ascending ? order : -order) || second.date - first.date;
}

function appendCell(row, value, className = "") {
  const cell = row.insertCell();
  if (className) cell.className = className;
  cell.textContent = value;
  return cell;
}

function renderOrders() {
  const query = state.search.toLowerCase();
  const filtered = state.orders.filter((order) => [order.id, order.product, order.channel, order.status].some((value) => value.toLowerCase().includes(query)));
  filtered.sort(compareOrders);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  state.page = Math.min(state.page, pages);
  const start = (state.page - 1) * pageSize;
  const body = $("#order-body");
  body.replaceChildren();

  filtered.slice(start, start + pageSize).forEach((order) => {
    const row = body.insertRow();
    const timestamp = new Date(order.date).toISOString();
    appendCell(row, order.id);
    appendCell(row, order.product);
    appendCell(row, order.channel);
    appendCell(row, dateShort(order.date) + " " + timestamp.slice(11, 16), "order-date");
    appendCell(row, money.format(order.amount), "amount");
    const status = document.createElement("span");
    status.className = "order-status" + (order.status === "Refunded" ? " refunded" : order.status === "Awaiting dispatch" ? " pending" : "");
    status.textContent = order.status;
    row.insertCell().append(status);
  });
  if (!filtered.length) {
    const cell = appendCell(body.insertRow(), "No matching orders", "empty");
    cell.colSpan = sortButtons.length;
  }

  sortButtons.forEach((button) => {
    const active = button.dataset.sort === state.sort;
    button.querySelector("span").textContent = active ? state.ascending ? "↑" : "↓" : "↕";
    if (active) button.parentElement.setAttribute("aria-sort", state.ascending ? "ascending" : "descending");
    else button.parentElement.removeAttribute("aria-sort");
  });
  $("#order-range").textContent = filtered.length ? "Showing " + integer.format(start + 1) + "–" + integer.format(Math.min(start + pageSize, filtered.length)) + " of " + integer.format(filtered.length) + " orders" : "0 orders";
  $("#page-number").textContent = state.page + " / " + pages;
  $("#page-prev").disabled = state.page <= 1;
  $("#page-next").disabled = state.page >= pages;
}

function updateRange() {
  const currentDays = dashboardData.days.slice(-state.days);
  const previousDays = dashboardData.days.slice(-2 * state.days, -state.days);
  const step = Math.max(1, Math.ceil(state.days / 30));
  state.metrics = { currentSeries: groupSeries(currentDays, step), previousSeries: groupSeries(previousDays, step) };
  state.orders = currentDays.flatMap((day) => day.orders);
  $("#date-range").textContent = dateFull(currentDays[0].date) + " — " + dateFull(currentDays.at(-1).date);
  trend.setAttribute("aria-label", "Revenue line chart, " + (step > 1 ? "each point covers three days" : "each point is one day") + ". Focus it and use the arrow keys to step through points.");
  controls.forEach((button) => button.setAttribute("aria-pressed", String(Number(button.dataset.days) === state.days)));
  renderMetrics(currentDays, previousDays);
  renderTrend();
  renderChannels(state.orders);
  renderHeat(currentDays);
  renderOrders();
}

controls.forEach((button) => button.addEventListener("click", () => {
  state.days = Number(button.dataset.days);
  state.page = 1;
  updateRange();
}));
sortButtons.forEach((button) => button.addEventListener("click", () => {
  const sort = button.dataset.sort;
  state.ascending = state.sort === sort ? !state.ascending : sort !== "amount" && sort !== "date";
  state.sort = sort;
  state.page = 1;
  renderOrders();
}));
$("#order-search").addEventListener("input", (event) => {
  state.search = event.target.value.trim();
  state.page = 1;
  renderOrders();
});
$("#page-prev").addEventListener("click", () => { state.page -= 1; renderOrders(); });
$("#page-next").addEventListener("click", () => { state.page += 1; renderOrders(); });
$("#settings-open").addEventListener("click", () => $("#settings").showModal());
showPrevious.addEventListener("change", renderTrend);

const links = [...document.querySelectorAll(".navigation a")];
function updateNavigation() {
  const active = links.find((link) => link.hash === location.hash) || links[0];
  links.forEach((link) => {
    if (link === active) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
}
window.addEventListener("hashchange", updateNavigation);
updateNavigation();
updateRange();

new ResizeObserver(() => {
  if (Math.round(trend.clientWidth) !== trendChart.width) renderTrend();
}).observe(trend);
