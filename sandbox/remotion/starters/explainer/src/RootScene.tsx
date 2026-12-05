import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';

const steps = [
  { label: '蒸发', color: '#ffc87b', body: '阳光加热水面，液态水变成水汽，进入空气。' },
  { label: '凝结', color: '#91d8ff', body: '水汽在高空遇冷，变成小水滴，聚在一起形成云。' },
  { label: '降雨', color: '#99edce', body: '水滴越聚越大，最后落回地面，补给河流与湖泊。' },
];
const routeFrames = [0, 15, 30, 45, 60, 120, 135, 150, 165, 179];
const routeX = [165, 196, 229, 267, 310, 514, 547, 570, 586, 598];
const routeY = [359, 255, 186, 147, 136, 136, 152, 196, 266, 358];

export function RootScene() {
  const frame = useCurrentFrame();
  const stage = Math.min(steps.length - 1, Math.floor(frame / 60));
  const active = steps[stage];
  const x = interpolate(frame, routeFrames, routeX);
  const y = interpolate(frame, routeFrames, routeY);
  const reveal = interpolate(frame % 60, [0, 12], [0.55, 1], { extrapolateRight: 'clamp' });
  const arrowPath = 'M165 359C204 195 248 136 310 136H514C567 136 582 221 598 358';

  return (
    <AbsoluteFill style={{ background: '#0e2032', color: '#f0f7fc', fontFamily: 'Noto Sans CJK SC, sans-serif', padding: '56px 66px', boxSizing: 'border-box' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: '#a7c7da', fontSize: 24 }}>
        <span>自然小课</span>
        <span>水的循环</span>
      </header>
      <div style={{ display: 'grid', gridTemplateColumns: '422px 1fr', gap: 30, flex: 1, alignItems: 'center' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 74, lineHeight: 1.15, letterSpacing: '-3px' }}>一滴雨<br />去哪儿？</h1>
          <div style={{ marginTop: 36, borderTop: '1px solid #41627a', paddingTop: 28, opacity: reveal }}>
            <h2 style={{ margin: 0, fontSize: 44, color: active.color }}>{active.label}</h2>
            <p style={{ margin: '13px 0 0', color: '#c4dbe8', fontSize: 30, lineHeight: 1.55, maxWidth: 350 }}>{active.body}</p>
          </div>
        </div>
        <div style={{ border: '1px solid #41627a', borderRadius: 28, background: '#142f46', overflow: 'hidden' }}>
          <svg width="100%" viewBox="0 0 700 456" style={{ display: 'block' }} aria-hidden="true">
            <defs>
              <linearGradient id="water" x1="0" x2="0" y1="0" y2="1" gradientUnits="objectBoundingBox">
                <stop stopColor="#55b6da" />
                <stop offset="1" stopColor="#10516a" />
              </linearGradient>
              <radialGradient id="marker">
                <stop stopColor={active.color} stopOpacity="0.6" />
                <stop offset="1" stopColor={active.color} stopOpacity="0" />
              </radialGradient>
            </defs>
            <circle cx="128" cy="143" r="59" fill="#ffc87b" />
            <path d="M0 355 128 267l86 89 103-110 137 138 123-135 123 82v125H0z" fill="#294d64" />
            <path d="M0 369c79-31 149-35 239-7 121 37 210 28 316-3 50-15 101-12 145 2v95H0z" fill="url(#water)" />
            <path d="M324 175c-39 0-48-55-11-68 5-44 66-59 94-23 23-11 60 3 65 29 38 3 39 62 1 62z" fill="#b9def0" />
            <path d={arrowPath} fill="none" stroke="#e1f3fc" strokeOpacity="0.68" strokeWidth="3" strokeDasharray="8 11" />
            <circle cx={x} cy={y} r="110" fill="url(#marker)" />
            <circle cx={x} cy={y} r="17" fill={active.color} stroke="#12354a" strokeWidth="5" />
            <path d="m618 341-19 18-21-19" fill="none" stroke="#e1f3fc" strokeOpacity="0.86" strokeWidth="3" strokeLinejoin="round" />
          </svg>
        </div>
      </div>
      <footer style={{ display: 'flex', gap: 12, paddingTop: 8 }}>
        {steps.map(({ label, color }, index) => (
          <span key={label} style={{ border: '1px solid #41627a', color: stage === index ? '#102235' : '#c4dbe8', background: stage === index ? color : '#142f46', padding: '9px 22px', borderRadius: 24, fontSize: 20 }}>{label}</span>
        ))}
      </footer>
    </AbsoluteFill>
  );
}
