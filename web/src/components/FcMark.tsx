// F✓C 标志（换用 FinalCheck 客户端图标：完整圆环 + 环内对勾 + 左侧 F）。
// 抽成组件是为了让 SiteHeader 和 favicon 用同一份路径数据，不各写一遍。
//
// 几何参照 desktop/build/icon.png（512×512 画布）：F 竖笔在左侧、圆环占右侧大半、
// 对勾落在圆环中心。这里只取线条部分，viewBox 裁到内容边界，供无底色的顶栏使用；
// 副作用是描边比例比旧版更粗（与原图标一致）。

/** 标志的路径（viewBox 80 100 430 340）。favicon 也引用这份常量。 */
export const FC_MARK_PATHS = [
  'M118 400 V196 q0 -58 58 -58 H204',
  'M118 286 H186',
  'M288 266 L324 302 L398 226',
] as const;

/** 圆环单独列出来：favicon 需要用 <circle> 才能保证正圆。 */
export const FC_MARK_RING = { cx: 338, cy: 268, r: 132 } as const;

export const FC_MARK_VIEWBOX = '80 100 430 340';

/** 各段描边宽度（按原图标比例，相对上面 430×340 的 viewBox）。 */
export const FC_MARK_STROKE = { f: 54, ring: 48, check: 44 } as const;

export function FcMark({ className = 'h-6 w-6' }: { className?: string }): React.JSX.Element {
  return (
    <svg viewBox={FC_MARK_VIEWBOX} className={`fc-mark ${className}`} aria-hidden="true" fill="none">
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        {/* F：竖笔 + 横笔 */}
        <path d={FC_MARK_PATHS[0]} strokeWidth={FC_MARK_STROKE.f} />
        <path d={FC_MARK_PATHS[1]} strokeWidth={FC_MARK_STROKE.f} />
        {/* C：完整圆环 */}
        <circle
          cx={FC_MARK_RING.cx} cy={FC_MARK_RING.cy} r={FC_MARK_RING.r}
          strokeWidth={FC_MARK_STROKE.ring}
        />
        {/* ✓：环内对勾 */}
        <path d={FC_MARK_PATHS[2]} strokeWidth={FC_MARK_STROKE.check} />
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
 * 几何与 FcMark 一致，按 512 画布缩放（scale ≈ 0.138，translate 抵消 viewBox 偏移）。
 */
export function faviconDataUrl(): string {
  const scale = 0.138;
  const offsetX = -80 * scale + 5;
  const offsetY = -100 * scale + 4;
  const strokeF = FC_MARK_STROKE.f * scale;
  const strokeRing = FC_MARK_STROKE.ring * scale;
  const strokeCheck = FC_MARK_STROKE.check * scale;
  const paths = [
    `<path d="${FC_MARK_PATHS[0]}" stroke="#d6a85c" stroke-width="${strokeF}" stroke-linecap="round" stroke-linejoin="round"/>`,
    `<path d="${FC_MARK_PATHS[1]}" stroke="#d6a85c" stroke-width="${strokeF}" stroke-linecap="round" stroke-linejoin="round"/>`,
    `<circle cx="${FC_MARK_RING.cx}" cy="${FC_MARK_RING.cy}" r="${FC_MARK_RING.r}" stroke="#d6a85c" stroke-width="${strokeRing}" stroke-linecap="round"/>`,
    `<path d="${FC_MARK_PATHS[2]}" stroke="#d6a85c" stroke-width="${strokeCheck}" stroke-linecap="round" stroke-linejoin="round"/>`,
  ].join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect width="64" height="64" rx="12" fill="#111113"/>` +
    `<g transform="translate(${offsetX.toFixed(2)} ${offsetY.toFixed(2)}) scale(${scale})" fill="none">${paths}</g>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
