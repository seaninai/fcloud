const home = document.getElementById('home');
const articleView = document.getElementById('article');
const homeLink = document.querySelector('[data-home-link]');
const essaysLink = document.querySelector('[data-essays-link]');
let activeArticle = null;

function articleHash(article, section) {
  return `#/article/${article.slug}${section ? `/${section}` : ''}`;
}

function metadata(article) {
  const date = article.date.replaceAll('-', '.');
  return `<div class="post-meta">
    <time datetime="${article.date}">${date}</time>
    <span>${article.minutes} 分钟阅读</span>
    <span class="tag">${article.tag}</span>
  </div>`;
}

const yearGroups = new Map();
for (const article of articles) {
  const year = article.date.slice(0, 4);
  if (!yearGroups.has(year)) yearGroups.set(year, []);
  yearGroups.get(year).push(article);
}

document.getElementById('article-list').innerHTML = Array.from(yearGroups, ([year, posts]) => `
  <section class="year-group" aria-labelledby="year-${year}">
    <h3 id="year-${year}">${year}</h3>
    <ul>${posts.map((post) => `<li>
      <a class="post-link" href="${articleHash(post)}">
        <h4>${post.title}</h4>
        <p>${post.summary}</p>
        ${metadata(post)}
      </a>
    </li>`).join('')}</ul>
  </section>
`).join('');

function neighbor(article, direction, label) {
  return article ? `<a class="${direction}" href="${articleHash(article)}">
    <span>${label}</span>${article.title}</a>` : '';
}

function articleMarkup(article) {
  const index = articles.indexOf(article);
  return `
    <header class="article-head">
      <a class="article-back" href="#essays"><span aria-hidden="true">←</span> 返回文章列表</a>
      <h1 id="article-title" tabindex="-1">${article.title}</h1>
      <p>${article.summary}</p>
      ${metadata(article)}
    </header>
    <div class="article-layout">
      <div class="article-copy">
        ${article.sections.map(({ id, title, content }) => `
          <section class="article-section" id="section-${id}" aria-labelledby="heading-${id}">
            <h2 tabindex="-1" id="heading-${id}">${title}</h2>${content}
          </section>`).join('')}
        <nav class="article-neighbors" aria-label="相邻文章">
          ${neighbor(articles[index - 1], 'previous', '上一篇')}
          ${neighbor(articles[index + 1], 'next', '下一篇')}
        </nav>
      </div>
      <nav class="toc" aria-label="本文目录">
        <h2>目录</h2>
        <ol>${article.sections.map(({ id, title }) => `
          <li><a href="${articleHash(article, id)}">${title}</a></li>`).join('')}</ol>
      </nav>
    </div>`;
}

function renderRoute(event) {
  const hash = location.hash;
  const [, route, slug, section] = hash.split('/');
  const selectedArticle = route === 'article' ? articles.find((item) => item.slug === slug) : null;
  const isArticle = Boolean(selectedArticle);
  home.hidden = isArticle;
  articleView.hidden = !isArticle;
  homeLink.removeAttribute('aria-current');
  essaysLink.removeAttribute('aria-current');

  if (selectedArticle) {
    essaysLink.setAttribute('aria-current', 'location');
    if (activeArticle !== selectedArticle) articleView.innerHTML = articleMarkup(selectedArticle);
    document.title = `${selectedArticle.title} · 页边手记`;
    activeArticle = selectedArticle;
    for (const link of articleView.querySelectorAll('.toc a')) {
      if (link.hash === hash) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }

    const activeSection = selectedArticle.sections.find((item) => item.id === section);
    if (activeSection) {
      document.getElementById(`section-${section}`).scrollIntoView();
      if (event) document.getElementById(`heading-${section}`).focus({ preventScroll: true });
    } else {
      window.scrollTo(0, 0);
      if (event) document.getElementById('article-title').focus({ preventScroll: true });
    }
    return;
  }

  activeArticle = null;
  document.title = '林照禾 · 页边手记';
  const anchor = ['#essays', '#projects', '#notebook', '#subscribe'].includes(hash)
    ? document.getElementById(hash.substring(1))
    : null;
  const currentLink = hash === '#essays' ? essaysLink : homeLink;
  currentLink.setAttribute('aria-current', hash === '#essays' ? 'location' : 'page');
  if (anchor) anchor.scrollIntoView();
  else window.scrollTo(0, 0);
}

window.addEventListener('hashchange', renderRoute);
renderRoute();

const form = document.getElementById('subscribe-form');
const email = document.getElementById('email');
const subscribeStatus = document.getElementById('subscribe-status');
const subscriptionKey = 'fcloud-template-blog-glass-email';

try {
  const saved = localStorage.getItem(subscriptionKey);
  if (saved) {
    email.value = saved;
    subscribeStatus.textContent = '此浏览器已有订阅记录。';
  }
} catch {
  subscribeStatus.textContent = '当前浏览器无法读取订阅记录。';
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  try {
    localStorage.setItem(subscriptionKey, email.value.trim());
    subscribeStatus.textContent = '已在当前浏览器保存订阅。';
  } catch {
    subscribeStatus.textContent = '当前浏览器无法保存订阅。';
  }
});

const shareStatus = document.getElementById('share-status');
document.getElementById('share-profile').addEventListener('click', async () => {
  const profile = new URL('#/', location.href).href;
  try {
    await navigator.clipboard.writeText(profile);
    shareStatus.textContent = '主页链接已复制。';
  } catch {
    const previousFocus = document.activeElement;
    const copyField = document.createElement('textarea');
    copyField.value = profile;
    copyField.readOnly = true;
    copyField.style.position = 'fixed';
    copyField.style.opacity = '0';
    document.body.append(copyField);
    copyField.select();
    const copied = document.execCommand('copy');
    copyField.remove();
    previousFocus.focus();
    shareStatus.textContent = copied ? '主页链接已复制。' : '可从浏览器地址栏复制主页链接。';
  }
});
