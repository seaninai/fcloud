"use strict";

const dashboardData = (() => {
  const endDate = Date.UTC(2026, 4, 30);
  const dayMs = 864e5;
  const channels = ["小程序", "自营商城", "内容精选", "市集联营", "社群"];
  const channelCuts = [0.41, 0.68, 0.84, 0.94, 1];
  const products = [
    { name: "青岚手冲滤杯", price: 119 }, { name: "雨线随行杯", price: 149 },
    { name: "岚籽马克杯", price: 89 }, { name: "水纹黄铜书签", price: 49 },
    { name: "拾叶桌面托盘", price: 109 }, { name: "山榉帆布手袋", price: 169 },
    { name: "谷光玻璃密封罐", price: 69 }, { name: "灰石棉麻杯垫", price: 39 },
    { name: "雾蓝陶瓷套装", price: 229 }, { name: "薄杉便携香盒", price: 129 },
    { name: "石井亚麻桌布", price: 189 }, { name: "角谷收纳篮", price: 159 },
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
      const status = statusRoll < 0.035 ? "已退款" : index > 176 && statusRoll < 0.49 ? "待发货" : "已完成";
      const fullPrice = product.price * (random() < 0.14 ? 2 : 1);
      const discountChance = index > 149 ? 0.47 : 0.22;
      const amount = fullPrice - (random() < discountChance ? 10 + Math.floor(random() * 4) * 5 : 0);
      const dateCode = new Date(date).toISOString().slice(5, 10).replace("-", "");
      const timestamp = date + (hour * 3600 + Math.floor(random() * 3600)) * 1000;

      return {
        id: "LZ-" + dateCode + "-" + String(sequence + 1).padStart(3, "0"),
        product: product.name,
        channel: channels[channelIndex],
        channelIndex,
        date: timestamp,
        amount,
        status,
        hour,
      };
    });
    const sales = orders.reduce((sum, order) => sum + (order.status === "已退款" ? 0 : order.amount), 0);
    const paidOrders = orders.filter((order) => order.status !== "已退款").length;
    return { date, weekday, orders, sales, paidOrders, sessions: Math.round(paidOrders / conversion) };
  });

  return { days, channels };
})();
