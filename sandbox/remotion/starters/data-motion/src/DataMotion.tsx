import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';

const months = ['1月', '2月', '3月', '4月', '5月', '6月'];
const loans = [880, 1140, 1370, 1620, 1890, 2420];
const chartMax = 2500;
const chartHeight = 378;
const ticks = [2500, 2000, 1500, 1000, 500, 0];

function formatNumber(number: number) {
  return number.toLocaleString('zh-CN');
}

export function DataMotion() {
  const frame = useCurrentFrame();
  const active = Math.min(months.length - 1, Math.floor(frame / 26));
  const progress = interpolate(frame, [0, 175], [0, 1], { extrapolateRight: 'clamp' });
  const value = Math.round(loans.at(-1)! * progress);

  return (
    <AbsoluteFill style={{ background: '#f3eee1', color: '#272722', fontFamily: 'Noto Sans CJK SC, sans-serif', padding: '52px 68px', boxSizing: 'border-box' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: '#6b665a', fontSize: 23 }}>
        <span>松湾社区图书馆</span>
        <span>上半年借阅概览</span>
      </header>
      <div style={{ display: 'grid', gridTemplateColumns: '390px 1fr', gap: 26, alignItems: 'center', flex: 1 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 66, lineHeight: 1.16, letterSpacing: '-4px' }}>社区借阅<br />逐月增长</h1>
          <p style={{ fontSize: 26, margin: '23px 0 0', lineHeight: 1.65, color: '#6b665a' }}>1 至 6 月，每月借阅量<br />都超过前一个月。</p>
          <div style={{ borderTop: '1px solid #c8c0aa', marginTop: 29, paddingTop: 17 }}>
            <div style={{ color: '#a63d22', fontWeight: 800, fontVariantNumeric: 'tabular-nums', letterSpacing: '-4px', fontSize: 66, lineHeight: 1.16 }}>{formatNumber(value)}</div>
            <div style={{ fontSize: 23, color: '#6b665a', marginTop: 8 }}>6 月借阅 · 册次</div>
          </div>
        </div>
        <div style={{ background: '#fffcf4', borderRadius: 28, border: '1px solid #d6cebc', padding: '25px 22px 15px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 22, margin: '0 12px 10px 12px' }}>
            <strong>月借阅量</strong>
            <span style={{ color: '#777065' }}>单位：册次</span>
          </div>
          <svg viewBox="0 0 680 440" width="100%" style={{ display: 'block' }} aria-hidden="true">
            {ticks.map((tick) => {
              const y = 16 + chartHeight * (1 - tick / chartMax);
              return <g key={tick}><text x="57" y={y + 6} fontSize="18" fill="#746d60" textAnchor="end">{tick}</text><line x1="72" x2="665" y1={y} y2={y} stroke="#dfd8c8" /></g>;
            })}
            {loans.map((count, index) => {
              const height = chartHeight * count / chartMax * progress;
              const x = 89 + index * 98;
              const y = 16 + chartHeight - height;
              return (
                <g key={months[index]}>
                  <rect x={x} y={y} width="66" height={height} rx="10" fill={active === index ? '#b54e2c' : '#dfb795'} />
                  {index === active && height > 34 && <text x={x + 33} y={y + 26} textAnchor="middle" fill="#fffaf0" fontSize="18" fontWeight="700">{formatNumber(Math.round(count * progress))}</text>}
                  <text x={x + 33} y="428" fontSize="20" fill="#514b40" textAnchor="middle">{months[index]}</text>
                </g>
              );
            })}
          </svg>
        </div>
      </div>
    </AbsoluteFill>
  );
}
