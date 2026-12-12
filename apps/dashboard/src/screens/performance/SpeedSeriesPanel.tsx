import { LineChart } from '../../components/charts/LineChart';
import { collapseRows, usePanelCollapsed } from '../../components/ui';
import type { SpeedSeries } from './helpers';
import { RateLegend } from './parts';

/** Charts a collapsed Live speed card keeps; matches the grid's 4/2 columns. */
export const SPEED_COLLAPSED_CHARTS = 4;

export interface SpeedSeriesPanelProps {
  series: readonly SpeedSeries[];
  foldedCount: number;
}

/** One compact uPlot per agent; extra agents are folded into the "Others" series. */
export function SpeedSeriesPanel({ series, foldedCount }: SpeedSeriesPanelProps) {
  // A collapsed card keeps the first four charts (one full row at 4 columns, two at 2); the folded-agents note stays visible.
  const collapsed = usePanelCollapsed();
  if (series.length === 0) {
    return (
      <div className="chart-empty" role="status">
        No throughput samples yet.
      </div>
    );
  }
  const visible = collapseRows([...series], collapsed, SPEED_COLLAPSED_CHARTS).visible;
  return (
    <>
      <div className="perf-series-grid">
        {visible.map((entry) => (
          <div className="perf-series" key={entry.id}>
            <RateLegend label={entry.label} latest={entry.latest} />
            <LineChart
              points={entry.points}
              label={`${entry.label} tokens per second, last minute`}
              height={110}
              tone={entry.tone}
              unit="t/s"
              summary="window-rate"
            />
          </div>
        ))}
      </div>
      {foldedCount > 0 ? (
        <p className="xs muted">
          {`${foldedCount} more agent${foldedCount === 1 ? '' : 's'} folded into Others.`}
        </p>
      ) : null}
    </>
  );
}
