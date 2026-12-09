// F✓C 标志 —— 直接采用 FinalCheck 官网（https://finalcheck.cncloud.uk/）的官方矢量源
// （/favicon.svg 与 /logo.svg 内容相同，512×512 画布）。
//
// 关键几何：F 在左侧；C 是「开口朝右」的弧，对勾落在开口里（= Final Check）。
// 上一版把它画成完整封闭圆环，是从 client icon.png 栅格图目视判读错了 —— 官方是开口 C。
//
// 抽成组件是为了让 SiteHeader / 工作台 / favicon / index.html 用同一份路径数据。

/** F：竖笔 + 横笔（官方坐标）。 */
export const FC_MARK_F = [
  'M140 362 V196 q0 -44 44 -44 H226',
  'M140 258 H208',
] as const;

/** C：开口朝右的弧 + 开口里的对勾（官方坐标）。 */
export const FC_MARK_C = 'M392 200 A88 88 0 1 0 374 338';
export const FC_MARK_CHECK = 'M356 272 L384 300 L436 240';

/** 内容包围盒（官方 g 的 translate(-14 0) 之后再收一点，供无底色顶栏使用）。 */
export const FC_MARK_VIEWBOX = '96 122 372 270';

/** 官方描边宽度（512 画布上是 30，这里等比放大到上面的 viewBox）。 */
export const FC_MARK_STROKE = 33;

/** 官网的金色渐变（三档：#f0d29c → #d9a95c → #b8843e）。 */
export const FC_MARK_GOLD = '#d9a95c';

export function FcMark({ className = 'h-6 w-6' }: { className?: string }): React.JSX.Element {
  return (
    <svg viewBox={FC_MARK_VIEWBOX} className={`fc-mark ${className}`} aria-hidden="true" fill="none">
      <g
        stroke="currentColor"
        strokeWidth={FC_MARK_STROKE}
        strokeLinecap="round"
        strokeLinejoin="round"
        transform="translate(-14 0)"
      >
        {FC_MARK_F.map((d) => <path key={d} d={d} />)}
        <path d={FC_MARK_C} />
        <path d={FC_MARK_CHECK} />
      </g>
    </svg>
  );
}

/** 页面 title（issue #34 要求与首页一致）。 */
export const SITE_TITLE = 'fcloud — 说一句话，得到一个验收过的网站';

/**
 * favicon 的 SVG 源码 —— 与 FinalCheck 官网 /favicon.svg 同款：
 * 圆角深底（竖向渐变 #2a2a30→#151518）+ 左上柔光 + 1px 内描边 + 鎏金标志。
 * 用 data URL 内联到 <link rel="icon">，省一个静态文件请求。
 * 这里用「静态金色」代替官网的三档渐变：16px 下渐变几乎看不出来，纯色反而更清晰。
 */
export function faviconDataUrl(): string {
  const stroke = FC_MARK_STROKE;
  const mark =
    FC_MARK_F.map((d) => `<path d="${d}"/>`).join('') +
    `<path d="${FC_MARK_C}"/><path d="${FC_MARK_CHECK}"/>`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">` +
    `<defs>` +
    `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="#2a2a30"/><stop offset="1" stop-color="#151518"/>` +
    `</linearGradient>` +
    `<radialGradient id="glow" cx="0.3" cy="0.15" r="0.9">` +
    `<stop offset="0" stop-color="#ffffff" stop-opacity="0.10"/>` +
    `<stop offset="0.6" stop-color="#ffffff" stop-opacity="0"/>` +
    `</radialGradient>` +
    `</defs>` +
    `<rect x="16" y="16" width="480" height="480" rx="112" fill="url(#bg)"/>` +
    `<rect x="16" y="16" width="480" height="480" rx="112" fill="url(#glow)"/>` +
    `<rect x="17.5" y="17.5" width="477" height="477" rx="110.5" fill="none" ` +
    `stroke="#ffffff" stroke-opacity="0.09" stroke-width="3"/>` +
    `<g fill="none" stroke="${FC_MARK_GOLD}" stroke-width="${stroke}" ` +
    `stroke-linecap="round" stroke-linejoin="round" transform="translate(-14 0)">${mark}</g>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
