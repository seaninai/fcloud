const byId = (id) => document.getElementById(id);
const itemById = new Map(items.map((item) => [item.id, item]));
const categories = { lighting: '照明', storage: '收纳', stationery: '文具' };
const price = (amount) => '¥' + amount.toLocaleString('zh-CN');
const products = byId('products');
const productDialog = byId('product-dialog');
const productForm = byId('product-form');
const productSpec = byId('product-spec');
const productQuantity = byId('product-quantity');
const cartDialog = byId('cart-dialog');
const cartItems = byId('cart-items');
const checkoutDialog = byId('checkout-dialog');
const checkoutForm = byId('checkout-form');
const storageKey = 'form-index-cart';
let category = 'all';
let selectedItem = items[0];
let cart = {};

function lineItems() {
  return Object.entries(cart).map(([key, quantity]) => {
    const [itemId, index] = key.split(':');
    const item = itemById.get(itemId);
    const [spec, extra] = item.specs[Number(index)];
    return { key, item, spec, quantity, total: quantity * (item.price + extra) };
  });
}

function renderCatalog() {
  const filtered = items.filter((item) => category === 'all' || item.category === category);
  const sort = byId('sort-order').value;
  if (sort === 'asc') filtered.sort((a, b) => a.price - b.price);
  if (sort === 'desc') filtered.sort((a, b) => b.price - a.price);
  byId('catalog-count').textContent = filtered.length + ' 件商品';
  products.innerHTML = filtered.map((item) => `
    <article class="product">
      <button class="product-picture artboard" type="button" data-details="${item.id}" aria-label="查看${item.name}详情">${productArt(item.id)}</button>
      <div class="product-copy">
        <p>${categories[item.category]}</p>
        <h3><button type="button" class="product-name" data-details="${item.id}">${item.name}</button></h3>
        <div class="product-buy"><strong>${price(item.price)}</strong><button class="button secondary" type="button" data-details="${item.id}" aria-label="加入购物车：${item.name}">加入购物车</button></div>
      </div>
    </article>
  `).join('');
}

function updateProductPrice() {
  const quantity = Number(productQuantity.value);
  const total = (selectedItem.price + selectedItem.specs[Number(productSpec.value)][1]) * Math.max(1, quantity);
  byId('product-price').textContent = price(total);
}

function openProduct(item) {
  selectedItem = item;
  byId('product-name').textContent = item.name;
  byId('product-description').textContent = item.description;
  byId('product-art').innerHTML = productArt(item.id);
  productSpec.replaceChildren(...item.specs.map(([label, extra], index) => {
    const text = extra ? label + '（+' + price(extra) + '）' : label;
    return new Option(text, index);
  }));
  productQuantity.value = 1;
  updateProductPrice();
  productDialog.showModal();
}

function saveCart() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(cart));
  } catch {
    byId('shop-notice').textContent = '此浏览器无法保存购物车，刷新后将清空。';
  }
}

function renderCart() {
  const lines = lineItems();
  const count = lines.reduce((sum, line) => sum + line.quantity, 0);
  byId('cart-count').textContent = count;
  byId('open-cart').setAttribute('aria-label', '打开购物车，' + count + ' 件商品');
  byId('cart-total').textContent = price(lines.reduce((sum, line) => sum + line.total, 0));
  byId('cart-empty').hidden = lines.length > 0;
  byId('open-checkout').disabled = lines.length === 0;
  cartItems.innerHTML = lines.map(({ key, item, spec, quantity, total }) => `
    <article class="cart-row">
      <div class="cart-picture artboard">${productArt(item.id)}</div>
      <div>
        <h3>${item.name}</h3>
        <p>${spec}</p>
        <div class="quantity-control">
          <button type="button" data-line="${key}" data-action="minus" aria-label="减少${item.name}（${spec}）数量" ${quantity === 1 ? 'disabled' : ''}>−</button>
          <span aria-label="数量">${quantity}</span>
          <button type="button" data-line="${key}" data-action="plus" aria-label="增加${item.name}（${spec}）数量" ${quantity === 99 ? 'disabled' : ''}>＋</button>
        </div>
      </div>
      <div class="cart-line-price"><strong>${price(total)}</strong><button type="button" data-line="${key}" data-action="remove" aria-label="删除${item.name}（${spec}）">删除</button></div>
    </article>
  `).join('');
}

function restoreCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    for (const [key, quantity] of Object.entries(saved || {})) {
      const [id, index, tail] = key.split(':');
      if (tail === undefined && /^[0-9]+$/.test(index) && itemById.get(id)?.specs[Number(index)] && Number.isInteger(quantity) && quantity > 0) {
        cart[id + ':' + Number(index)] = Math.min(99, quantity);
      }
    }
  } catch {
    // Missing or malformed saved data starts with an empty cart.
  }
}

document.querySelectorAll('[data-category]').forEach((button) => {
  button.addEventListener('click', () => {
    category = button.dataset.category;
    document.querySelectorAll('[data-category]').forEach((tab) => tab.setAttribute('aria-pressed', String(tab === button)));
    renderCatalog();
  });
});
byId('sort-order').addEventListener('change', renderCatalog);
products.addEventListener('click', (event) => {
  const button = event.target.closest('[data-details]');
  if (button) openProduct(itemById.get(button.dataset.details));
});
productForm.addEventListener('input', updateProductPrice);
productForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!productForm.reportValidity()) return;
  const key = selectedItem.id + ':' + productSpec.value;
  cart[key] = Math.min(99, Number(productQuantity.value) + (cart[key] || 0));
  saveCart();
  renderCart();
  productDialog.close();
  cartDialog.showModal();
});

byId('open-cart').addEventListener('click', () => cartDialog.showModal());
cartItems.addEventListener('click', (event) => {
  const button = event.target.closest('[data-line]');
  if (!button) return;
  const { line, action } = button.dataset;
  if (action === 'remove') delete cart[line];
  if (action === 'minus') cart[line] = Math.max(1, cart[line] - 1);
  if (action === 'plus') cart[line] = Math.min(99, cart[line] + 1);
  saveCart();
  renderCart();
  const replacement = [...cartItems.querySelectorAll('[data-line]')].find((candidate) =>
    candidate.dataset.line === line && candidate.dataset.action === action && !candidate.disabled
  );
  (replacement || cartItems.querySelector('button:not(:disabled)') || cartDialog.querySelector('.close')).focus();
});

byId('open-checkout').addEventListener('click', () => {
  byId('order-complete').hidden = true;
  byId('checkout-content').hidden = false;
  const lines = lineItems();
  byId('checkout-items').innerHTML = lines.map(({ item, spec, quantity, total }) => `
    <div class="checkout-line"><span>${item.name} · ${spec} × ${quantity}</span><strong>${price(total)}</strong></div>
  `).join('');
  byId('checkout-total').textContent = price(lines.reduce((sum, line) => sum + line.total, 0));
  cartDialog.close();
  checkoutDialog.showModal();
});

checkoutForm.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
});
checkoutForm.addEventListener('input', (event) => event.target.setCustomValidity(''));
checkoutForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const recipient = checkoutForm.elements.recipient;
  const address = checkoutForm.elements.address;
  recipient.setCustomValidity(recipient.value.trim().length < 2 ? '请输入至少两个字符的收货人姓名。' : '');
  address.setCustomValidity(address.value.trim().length < 5 ? '请输入至少五个字符的演示地址。' : '');
  if (!checkoutForm.reportValidity() || !lineItems().length) return;
  cart = {};
  saveCart();
  renderCart();
  checkoutForm.reset();
  byId('checkout-content').hidden = true;
  byId('order-complete').hidden = false;
  byId('success-title').focus();
});

restoreCart();
renderCatalog();
renderCart();
