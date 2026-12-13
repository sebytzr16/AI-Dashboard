import { memo } from 'react';
import { CHART_COLORS } from './palette';

export interface DonutSegment {
  label: string;
  value: number;
  color?: string;
}

export interface DonutProps {
  segments: readonly DonutSegment[];
  label: string;
  size?: number;
  thickness?: number;
  centerLabel?: string;
  centerValue?: string;
  showLegend?: boolean;
}

function arcPath(cx: number, cy: number, radius: number, from: number, to: number): string {
  const start = from - Math.PI / 2;
  const end = to - Math.PI / 2;
  const x1 = cx + radius * Math.cos(start);
  const y1 = cy + radius * Math.sin(start);
  const x2 = cx + radius * Math.cos(end);
  const y2 = cy + radius * Math.sin(end);
  const large = to - from > Math.PI ? 1 : 0;
  return `M${cx},${cy} L${x1.toFixed(2)},${y1.toFixed(2)} A${radius},${radius} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)} Z`;
}

/** Simple SVG donut for categorical breakdowns; text labels carry the same information. */
export const Donut = memo(function Donut({
  segments, label, size = 132, thickness = 14, centerLabel, centerValue, showLegend = true,
}: DonutProps) {
  const known = segments.filter((segment) => Number.isFinite(segment.value) && segment.value > 0);
  const total = known.reduce((sum, segment) => sum + segment.value, 0);
  const radius = size / 2 - thickness / 2 - 1;
  let angle = 0;

  if (total <= 0) {
    return (
      <div className="donut-wrap" role="img" aria-label={`${label}: no data`}>
        <span className="chart-empty">No data</span>
      </div>
    );
  }

  return (
    <div className="donut-wrap row" style={{ gap: 'var(--space-4)', alignItems: 'center', flexWrap: 'wrap' }}>
      <svg
        className="donut"
        viewBox={`0 0 ${size} ${size}`}
        width={size}
        height={size}
        role="img"
        aria-label={label}
      >
        <title>{label}</title>
        <circle className="donut-track" cx={size / 2} cy={size / 2} r={radius} strokeWidth={thickness} />
        {known.map((segment, index) => {
          const fraction = segment.value / total;
          const start = angle;
          angle += fraction * Math.PI * 2;
          const color = segment.color ?? CHART_COLORS[(['iris', 'cyan', 'mint', 'amber', 'coral'] as const)[index % 5] ?? 'iris'];
          return (
            <path
              key={segment.label}
              className="donut-segment"
              d={arcPath(size / 2, size / 2, radius, start, angle)}
              fill={color}
              opacity={0.9}
            >
              <title>{`${segment.label}: ${segment.value}`}</title>
            </path>
          );
        })}
        <circle cx={size / 2} cy={size / 2} r={radius - thickness / 2} fill="var(--panel)" />
        {centerValue ? (
          <text className="donut-center-value" x={size / 2} y={size / 2} textAnchor="middle" dominantBaseline="middle">
            {centerValue}
          </text>
        ) : null}
        {centerLabel ? (
          <text className="donut-center-label" x={size / 2} y={size / 2 + 15} textAnchor="middle" dominantBaseline="middle">
            {centerLabel}
          </text>
        ) : null}
      </svg>
      {showLegend ? (
        <ul className="donut-legend" style={{ flex: '1 1 8rem' }}>
          {known.map((segment, index) => (
            <li key={segment.label} className="donut-legend-row">
              <span
                className="donut-legend-swatch"
                aria-hidden="true"
                style={{ background: segment.color ?? CHART_COLORS[(['iris', 'cyan', 'mint', 'amber', 'coral'] as const)[index % 5] ?? 'iris'] }}
              />
              <span className="donut-legend-label">{segment.label}</span>
              <span className="donut-legend-value">{segment.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
});
