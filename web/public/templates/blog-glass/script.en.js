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
    <span>${article.minutes} min read</span>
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
      <a class="article-back" href="#essays"><span aria-hidden="true">←</span> Back to all essays</a>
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
        <nav class="article-neighbors" aria-label="Neighbouring essays">
          ${neighbor(articles[index - 1], 'previous', 'Previous')}
          ${neighbor(articles[index + 1], 'next', 'Next')}
        </nav>
      </div>
      <nav class="toc" aria-label="Contents of this essay">
        <h2>Contents</h2>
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
    document.title = `${selectedArticle.title} · Marginalia`;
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
  document.title = 'Lin Zhao · Marginalia';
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
    subscribeStatus.textContent = 'You already have a subscription in this browser.';
  }
} catch {
  subscribeStatus.textContent = 'This browser cannot read your subscription.';
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  try {
    localStorage.setItem(subscriptionKey, email.value.trim());
    subscribeStatus.textContent = 'Subscription saved in this browser.';
  } catch {
    subscribeStatus.textContent = 'This browser cannot save your subscription.';
  }
});

const shareStatus = document.getElementById('share-status');
document.getElementById('share-profile').addEventListener('click', async () => {
  const profile = new URL('#/', location.href).href;
  try {
    await navigator.clipboard.writeText(profile);
    shareStatus.textContent = 'Link to this page copied.';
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
    shareStatus.textContent = copied ? 'Link to this page copied.' : 'Copy the page link from the address bar.';
  }
});
