"use strict";

const dashboardData = (() => {
  const endDate = Date.UTC(2026, 4, 30);
  const dayMs = 864e5;
  const channels = ["Mobile app", "Web store", "Editorial picks", "Marketplace", "Community"];
  const channelCuts = [0.41, 0.68, 0.84, 0.94, 1];
  const products = [
    { name: "Mist Pour-Over Dripper", price: 58 }, { name: "Rainline Travel Tumbler", price: 52 },
    { name: "Mistseed Mug", price: 28 }, { name: "Ripple Brass Bookmark", price: 13 },
    { name: "Leafcatch Desk Tray", price: 40 }, { name: "Beech Canvas Tote", price: 64 },
    { name: "Valley Glass Jar", price: 21 }, { name: "Slate Linen Coaster", price: 9 },
    { name: "Mist Blue Ceramic Set", price: 88 }, { name: "Cedar Travel Incense Case", price: 45 },
    { name: "Stonewell Linen Tablecloth", price: 70 }, { name: "Corner Valley Basket", price: 58 },
  ];
  const hourlyWeights = [1, 0.9, 0.5, 0.4, 0.6, 1.2, 1.7, 2.8, 3.8, 4.4, 4.2, 5.2, 5.9, 5.1, 4.2, 3.7, 4.2, 5.8, 7.5, 9.5, 11.6, 10.1, 7.1, 3.2];
  const hourlyTotal = hourlyWeights.reduce((sum, weight) => sum + weight, 0);
  let seed = 164273789;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  const days = Array.from({ length: 180 }, (_, index) => {
    const date = endDate - (179 - index) * dayMs;
    const weekday = (new Date(date).getUTCDay() + 6) % 7;
    const profile = 39 + index * 0.14 + 8 * Math.sin(index * 0.41) + 5 * Math.cos(index * 1.22);
    const orderCount = Math.round(profile + 3 * weekday + 12 * random());
    const conversion = 0.032 + 0.006 * Math.cos(index * 0.18) + 0.005 * random();
    const orders = Array.from({ length: orderCount }, (_, sequence) => {
      const product = products[Math.floor(random() * products.length)];
      const channelRoll = random();
      const channelIndex = channelCuts.findIndex((limit) => channelRoll < limit);
      const hourRoll = random() * hourlyTotal;
      let hour = 0;
      let accumulated = hourlyWeights[0];
      while (accumulated < hourRoll && hour < 23) {
        hour += 1;
        accumulated += hourlyWeights[hour];
      }

      const statusRoll = random();
      const status = statusRoll < 0.035 ? "Refunded" : index > 176 && statusRoll < 0.49 ? "Awaiting dispatch" : "Completed";
      const fullPrice = product.price * (random() < 0.14 ? 2 : 1);
      const discountChance = index > 149 ? 0.47 : 0.22;
      const amount = fullPrice - Math.round(fullPrice * (random() < discountChance ? 0.15 : 0));
      const dateCode = new Date(date).toISOString().slice(5, 10).replace("-", "");
      const timestamp = date + (hour * 3600 + Math.floor(random() * 3600)) * 1000;

      return {
        id: "MS-" + dateCode + "-" + String(sequence + 1).padStart(3, "0"),
        product: product.name,
        channel: channels[channelIndex],
        channelIndex,
        date: timestamp,
        amount,
        status,
        hour,
      };
    });
    const sales = orders.reduce((sum, order) => sum + (order.status === "Refunded" ? 0 : order.amount), 0);
    const paidOrders = orders.filter((order) => order.status !== "Refunded").length;
    return { date, weekday, orders, sales, paidOrders, sessions: Math.round(paidOrders / conversion) };
  });

  return { days, channels };
})();
