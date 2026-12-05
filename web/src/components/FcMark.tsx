// F✓C 标志（来源：docs/design/landing-prototype.html 的 <symbol id="fc">）。
// 抽成组件是为了让 SiteHeader 和 favicon 用同一份路径数据，不各写一遍。

/** 标志的四条路径（viewBox 110 130 350 260）。favicon 也引用这份常量。 */
export const FC_MARK_PATHS = [
  'M140 362 V196 q0 -44 44 -44 H226',
  'M140 258 H208',
  'M392 200 A88 88 0 1 0 374 338',
  'M356 272 L384 300 L436 240',
] as const;

export const FC_MARK_VIEWBOX = '110 130 350 260';

export function FcMark({ className = 'h-6 w-6' }: { className?: string }): React.JSX.Element {
  return (
    <svg viewBox={FC_MARK_VIEWBOX} className={`fc-mark ${className}`} aria-hidden="true" fill="none">
      <g
        stroke="currentColor"
        strokeWidth="30"
        strokeLinecap="round"
        strokeLinejoin="round"
        transform="translate(-14 0)"
      >
        {FC_MARK_PATHS.map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
    </svg>
  );
}

/** 页面 title（issue #34 要求与首页一致）。 */
export const SITE_TITLE = 'fcloud — 说一句话，得到一个验收过的网站';

/**
 * favicon 的 SVG 源码（深色底 + 鎏金标志）。
 * 用 data URL 内联到 <link rel="icon">，避免多一个静态文件请求。
 * 颜色写死：#111113 底、#d6a85c 描边（深色主题下的金，放在深底上对比度最好）。
 */
export function faviconDataUrl(): string {
  const paths = FC_MARK_PATHS.map(
    (d) => `<path d="${d}" stroke="#d6a85c" stroke-width="30" stroke-linecap="round" stroke-linejoin="round"/>`,
  ).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect width="64" height="64" rx="12" fill="#111113"/>` +
    `<g transform="translate(-6.9 8.4) scale(0.088)" fill="none">${paths}</g>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
