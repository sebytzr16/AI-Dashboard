import { LineChart } from '../../components/charts/LineChart';
import type { MetricPoint } from '../../store/metrics';

export interface AgentTrendProps {
  points: readonly MetricPoint[];
  label: string;
}

/** uPlot trend for the selected agent's tokens/s over the last minute. */
export function AgentTrend({ points, label }: AgentTrendProps) {
  return (
    <LineChart
      points={points}
      label={label}
      height={140}
      tone="iris"
      unit="t/s"
      summary="window-rate"
    />
  );
}
