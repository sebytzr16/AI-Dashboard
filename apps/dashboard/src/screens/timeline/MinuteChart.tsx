import { CHART_COLORS } from '../../components/charts/palette';

export interface MinuteChartProps {
  /** One count per observed minute, oldest first. */
  values: readonly number[];
  label: string;
  height?: number;
  tone?: keyof typeof CHART_COLORS;
  /** Minutes in the selected range; bars are sized for all of them. */
  slots?: number;
}

/**
 * Plots the per-minute count series directly (one bar per observed minute).
 * Generic histograms bin a value distribution, which would bin minute counts a
 * second time and paint a full-height bar for an all-zero series.
 */
export function MinuteChart({ values, label, height = 92, tone = 'cyan', slots }: MinuteChartProps) {
  const peak = values.reduce((highest, value) => (
    Number.isFinite(value) ? Math.max(highest, value) : highest
  ), 0);
  if (values.length === 0 || peak <= 0) {
    return <div className="chart-empty" role="img" aria-label={`${label}: no data`}>No data</div>;
  }

  const width = 240;
  const padding = 2;
  const gap = 2;
  // Size bars for the whole range so a short span stays narrow bars at the right
  // (newest) edge instead of one block stretched across the card.
  const slotCount = Math.max(values.length, slots ?? 0);
  const offset = slotCount - values.length;
  // Scale geometry by slotCount (no 1px floor): a fixed floor pushes bars
  // thousands of units past the 240-unit viewBox on 4h/24h ranges.
  const slotWidth = (width - padding * 2) / slotCount;
  const barGap = Math.min(gap, slotWidth * 0.25);
  const barWidth = Math.max(0, slotWidth - barGap);
  const chartHeight = height - padding * 2 - 12;

  return (
    <svg
      className="histogram"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      style={{ height: `var(--minute-chart-height, ${height}px)` }}
      role="img"
      aria-label={`${label}: peak ${peak} per minute over ${values.length} observed minute${values.length === 1 ? '' : 's'}`}
    >
      <title>{label}</title>
      <line className="histogram-axis" x1={padding} x2={width - padding} y1={height - padding} y2={height - padding} />
      {values.map((value, index) => {
        const count = Number.isFinite(value) ? value : 0;
        const barHeight = (count / peak) * chartHeight;
        const x = padding + (offset + index) * slotWidth;
        const y = height - padding - barHeight;
        return (
          <rect
            key={index}
            className="histogram-bar"
            x={x}
            y={y}
            width={barWidth}
            height={Math.max(count > 0 ? 2 : 0, barHeight)}
            rx={1}
            fill={CHART_COLORS[tone]}
          >
            <title>{`${count} event${count === 1 ? '' : 's'} in this minute`}</title>
          </rect>
        );
      })}
    </svg>
  );
}
