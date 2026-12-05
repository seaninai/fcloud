import { AbsoluteFill, interpolate, spring, useCurrentFrame } from 'remotion';

const productName = '岚光 L1';
const highlights = [
  { title: '握在手里的光', detail: '轻巧的灯身，出门随手拿。' },
  { title: '三档柔和亮度', detail: '从床头翻书到夜里走动，按一下就换档。' },
  { title: '给夜晚留一盏灯', detail: '床头、阳台和每一次夜行。' },
];

export function Promo() {
  const frame = useCurrentFrame();
  const beat = Math.min(highlights.length - 1, Math.floor(frame / 100));
  const reveal = spring({ frame: frame % 100, fps: 30, config: { damping: 20 } });
  const travel = interpolate(frame, [0, 100, 200, 300], [-56, 42, -30, 48]);
  const glow = interpolate(frame, [0, 100, 200, 300], [0.35, 0.9, 0.5, 0.85]);
  const textOpacity = interpolate(reveal, [0, 1], [0.55, 1], { extrapolateRight: 'clamp' });

  return (
    <AbsoluteFill style={{ backgroundColor: '#f5f2e7', color: '#182b24', fontFamily: 'Noto Sans CJK SC, sans-serif', padding: '72px 58px', boxSizing: 'border-box' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 24, fontWeight: 700 }}>
        <span>{productName}</span>
        <span style={{ border: '2px solid #87978a', padding: '8px 18px', borderRadius: 28, fontSize: 18 }}>便携柔光灯</span>
      </header>
      <h1 style={{ margin: '34px 0 10px', fontSize: 76, letterSpacing: '-4px', lineHeight: 1.15 }}>把日常照亮。</h1>
      <p style={{ margin: 0, color: '#496657', fontSize: 31 }}>刚刚好的光，走到哪都在。</p>

      <div style={{ position: 'relative', height: 565, flexShrink: 0, marginTop: 35, overflow: 'hidden', borderRadius: 32, background: '#13382d' }}>
        <svg viewBox="0 0 604 565" width="100%" height="100%" aria-hidden="true">
          <defs>
            <radialGradient id="beam">
              <stop stopColor="#f3ffb3" stopOpacity="0.95" />
              <stop offset="1" stopColor="#77aa57" stopOpacity="0" />
            </radialGradient>
            <linearGradient id="body" x1="0" x2="1" y1="0" y2="1" gradientUnits="objectBoundingBox">
              <stop stopColor="#f2f4d0" />
              <stop offset="1" stopColor="#87ae79" />
            </linearGradient>
          </defs>
          <ellipse cx={302 + travel} cy="305" rx="380" ry="306" fill="url(#beam)" opacity={glow} />
          {[125, 176, 227].map((radius) => <ellipse key={radius} cx="302" cy="335" rx={radius} ry={radius * 0.87} fill="none" stroke="#d5edaf" strokeOpacity="0.35" strokeWidth="1.6" />)}
          <ellipse cx="302" cy="476" rx="160" ry="25" fill="#071812" opacity="0.55" />
          <g transform={`translate(${travel * 0.33} ${-18 + Math.abs(travel) * 0.16})`}>
            <path d="M251 163V131a51 51 0 0 1 102 0v32" fill="none" stroke="#dce7bc" strokeWidth="14" />
            <rect x="220" y="160" width="164" height="301" rx="53" fill="url(#body)" />
            <rect x="244" y="193" width="116" height="173" rx="44" fill="#fff6c1" />
            <rect x="265" y="206" width="18" height="147" rx="9" fill="#fffde9" opacity="0.8" />
            <circle cx="302" cy="405" r="18" fill="#294639" />
            <path d="M302 397v8m-5-5a7 7 0 1 0 10 0" fill="none" stroke="#e9f4d0" strokeLinecap="round" strokeWidth="2.5" />
          </g>
        </svg>
      </div>

      <div style={{ marginTop: 36, opacity: textOpacity, translate: `0 ${interpolate(reveal, [0, 1], [20, 0])}px` }}>
        <h2 style={{ margin: 0, fontSize: 46, lineHeight: 1.25 }}>{highlights[beat].title}</h2>
        <p style={{ margin: '12px 0 0', fontSize: 28, color: '#496657', lineHeight: 1.5 }}>{highlights[beat].detail}</p>
      </div>
      <div style={{ position: 'absolute', inset: 'auto 58px 75px', display: 'flex', gap: 8 }}>
        {highlights.map(({ title }, index) => (
          <div key={title} style={{ flex: 1, height: 5, borderRadius: 4, backgroundColor: index <= beat ? '#406a43' : '#ced7c8' }} />
        ))}
      </div>
    </AbsoluteFill>
  );
}
