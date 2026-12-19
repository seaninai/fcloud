// 示例站的英文版（3.8.0）：同目录下的 index.en.html + 英文封面 <id>.en.webp。
// 英文界面打开示例、看封面时用英文版；中文界面不变。
// 单独放一个文件：scripts/template-shots.mjs 会把 template-demos.ts 里出现的所有 id 当成「已发布的演示」。
import type { Lang } from '../i18n.js';

/** 有英文版的示例站（与 web/public/templates/<id>/index.en.html 一一对应，测试会核对）。 */
export const EN_DEMOS: ReadonlySet<string> = new Set([
  '3d-cathedral-light-tour', '3d-photo-gallery', 'ai-launch', 'app-glass', 'blog-glass',
  'cafe-warm', 'dashboard-data', 'devtool-terminal', 'event-playful', 'explainer-cinema',
  'firm-paper', 'hot-air-balloon-rides-website', 'perfume-product-page', 'portfolio-brutal',
  'saas-swiss', 'shop-swiss', 'snow-globe-toy', 'sushi-omakase-restaurant-website',
  'techno-club-night-event-page', 'y2k-chrome-fashion-drop-page',
  // 3.24.2 的 4 个小游戏（game 分类）：英文版演示页与英文封面
  'game-sky-courier', 'game-neon-survivor', 'game-star-defense', 'game-mushroom-td',
]);

const idFromDemoPath = (path: string): string | null => path.match(/^\/templates\/([\w-]+)\/$/)?.[1] ?? null;
const idFromCover = (path: string): string | null => path.match(/^\/templates\/([\w-]+)\.webp$/)?.[1] ?? null;

/** 示例站地址：英文界面且有英文版 → /templates/<id>/index.en.html。 */
export function localizedDemoUrl(path: string, lang: Lang): string {
  const id = idFromDemoPath(path);
  return lang === 'en' && id && EN_DEMOS.has(id) ? `${path}index.en.html` : path;
}

/** 封面图：英文界面且有英文版 → /templates/<id>.en.webp。 */
export function localizedCover(path: string, lang: Lang): string {
  const id = idFromCover(path);
  return lang === 'en' && id && EN_DEMOS.has(id) ? `/templates/${id}.en.webp` : path;
}
