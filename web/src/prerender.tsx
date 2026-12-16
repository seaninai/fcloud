// 构建期预渲染首页（3.15.5 SEO）：把首页渲染成真正的 HTML 写进 dist/index.html。
// 搜索引擎和 AI 爬虫不跑 JS 也能看到完整内容；浏览器里 main.tsx 照常 createRoot 接管。
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { LandingPage } from './pages/Landing.js';

export function render(): string {
  return renderToString(
    <MemoryRouter initialEntries={['/']}>
      <LandingPage />
    </MemoryRouter>,
  );
}
