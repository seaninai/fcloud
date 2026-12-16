// 3.15.5 SEO：给爬虫的文件要真的存在（以前 /robots.txt、/sitemap.xml 被单页兜底吞成首页 HTML）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const pub = join(__dirname, '..', 'public');
const read = (name: string): string => readFileSync(join(pub, name), 'utf8');

describe('SEO 文件', () => {
  it('robots.txt 放行首页、挡住登录后的页面，并指向 sitemap', () => {
    const robots = read('robots.txt');
    expect(robots).toContain('Allow: /');
    expect(robots).toContain('Disallow: /app');
    expect(robots).toContain('Disallow: /api/');
    expect(robots).toContain('Sitemap: https://fcloud.finalcheck.app/sitemap.xml');
  });
  it('sitemap.xml 列出首页和模板演示页', () => {
    const sitemap = read('sitemap.xml');
    expect(sitemap).toContain('<loc>https://fcloud.finalcheck.app/</loc>');
    expect(sitemap).toMatch(/<loc>https:\/\/fcloud\.finalcheck\.app\/templates\/[a-z0-9-]+\/<\/loc>/);
  });
  it('index.html 有 canonical、分享卡片和结构化数据，favicon 是能抓取的文件', () => {
    const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
    expect(html).toContain('<link rel="canonical" href="https://fcloud.finalcheck.app/" />');
    expect(html).toContain('property="og:image" content="https://fcloud.finalcheck.app/og.png"');
    expect(html).toContain('application/ld+json');
    expect(html).toContain('href="/favicon.svg"');
    expect(html).not.toContain('href="data:image/svg');
  });
});
