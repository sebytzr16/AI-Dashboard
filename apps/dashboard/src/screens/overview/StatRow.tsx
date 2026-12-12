import { useMemo } from 'react';
import { Activity, AlertTriangle, Bell, Coins, Gauge, Hash, Users } from 'lucide-react';
import type { AgentInstance, Measured, MetricRollup, MetricSample, Quality, Task } from '@aidash/contracts';
import { useDashboard } from '../../store';
import {
  contextFromRollup, isBusyStatus, selectWorkSessionCostSample, selectWorkSessionSeries, workSessionRollup,
} from '../../store/selectors';
import { METRIC_NAMES, workSessionRate } from '../../store/metrics';
import { selectAlertItems } from '../../app/alerts';
import {
  ContextMeter, MeasuredValue, QualityBadge, StatTile, formatCompact, formatCurrency, formatPercent,
} from '../../components/ui';
import { Sparkline } from '../../components/charts';

const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_ROLLUPS: readonly MetricRollup[] = [];
const EMPTY_TASKS: readonly Task[] = [];

export interface CostTileModel {
  amount: number | null;
  currency: string | undefined;
  quality: Quality;
  asOf: string | undefined;
  estimated: boolean;
}

/**
 * Cost tile data: the host's estimated sample wins over a source-reported rollup.
 * Unknown stays null so the tile renders "—", never 0.
 */
export function costTileModel(
  reported: Measured<{ amount: number; currency: string }> | null,
  sample: MetricSample | null,
): CostTileModel {
  const amount = sample?.measurement.value ?? reported?.value?.amount ?? null;
  const currency = sample?.currency ?? reported?.value?.currency;
  const quality = (sample ? sample.measurement.quality : undefined) ?? reported?.quality ?? 'unavailable';
  return {
    amount,
    currency,
    quality,
    asOf: sample?.periodEnd ?? reported?.asOf,
    estimated: quality === 'estimated',
  };
}

function contextAverage(rollups: readonly MetricRollup[], agents: readonly AgentInstance[]): {
  used: number; max: number; percent: number;
} | null {
  let used = 0;
  let max = 0;
  let count = 0;
  for (const agent of agents) {
    const rollup = rollups.find((candidate) => candidate.scope.kind === 'agent' && candidate.scope.id === agent.id);
    const context = contextFromRollup(rollup ?? null);
    if (!context) continue;
    used += context.used;
    max += context.max;
    count += 1;
  }
  if (!count || max <= 0) return null;
  return { used, max, percent: Math.min(100, (used / max) * 100) };
}

export interface StatRowProps {
  /** Compact one-line tiles for the fit-to-viewport Overview. */
  compact?: boolean;
}

export function StatRow({ compact = false }: StatRowProps = {}) {
  const agents = useDashboard((state) => state.snapshot?.agents ?? EMPTY_AGENTS);
  // Same selector as the header bell and the alerts drawer, so the tile and badge agree.
  const activeAlerts = useDashboard(selectAlertItems);
  const rollups = useDashboard((state) => state.snapshot?.rollups ?? EMPTY_ROLLUPS);
  const tasks = useDashboard((state) => state.snapshot?.tasks ?? EMPTY_TASKS);
  const rollup = useDashboard(workSessionRollup);
  const costSample = useDashboard(selectWorkSessionCostSample);
  const tokenSeries = useDashboard((state) => selectWorkSessionSeries(state, METRIC_NAMES.totalTokens));
  const rateSeries = useDashboard((state) => selectWorkSessionSeries(state, METRIC_NAMES.tokensPerSecond));

  const reportedCost = rollup?.cost ?? null;
  const cost = costTileModel(reportedCost, costSample);
  const { amount: costAmount, currency: costCurrency, quality: costQuality, asOf: costAsOf } = cost;

  const activeAgents = agents.filter((agent) => isBusyStatus(agent.effectiveStatus ?? agent.status)).length;
  const warningAlerts = activeAlerts.filter((alert) => alert.severity !== 'info').length;
  const reviewTasks = tasks.filter((task) => task.status === 'reviewing').length;
  const context = useMemo(() => contextAverage(rollups, agents), [rollups, agents]);

  const tokenValues = tokenSeries.map((point) => point.v);
  const rateValues = rateSeries.map((point) => point.v);
  // The tile shows the same last-minute mean as every other tokens/s tile, not the
  // whole-session rollup (which only fills in when the series is empty).
  const windowedRate = useMemo(
    () => workSessionRate(rateSeries, rollup?.tokensPerSecond.value ?? null),
    [rateSeries, rollup],
  );
  const currentRate = windowedRate.value;
  // The window mean is derived from the newest point; only the rollup fallback may
  // carry the source's own quality and timestamp.
  const rateQuality: Quality = windowedRate.windowed ? 'derived' : rollup?.tokensPerSecond.quality ?? 'unavailable';
  const lastRateAt = rateSeries[rateSeries.length - 1]?.t;
  const rateAsOf = windowedRate.windowed
    ? (lastRateAt === undefined ? undefined : new Date(lastRateAt).toISOString())
    : rollup?.tokensPerSecond.asOf;
  const activePercent = agents.length === 0 ? 0 : Math.min(100, (activeAgents / agents.length) * 100);

  return (
    <section className="stat-grid overview-stats" aria-label="Session summary">
      <StatTile
        compact={compact}
        label="Total tokens"
        icon={<Hash size={15} />}
        value={<MeasuredValue value={rollup?.totalTokens.value} format={formatCompact} unavailableReason="Token totals are not reported by this source" />}
        meta={(
          <>
            <QualityBadge
              quality={rollup?.totalTokens.quality ?? 'unavailable'}
              {...(rollup?.totalTokens.asOf === undefined ? {} : { asOf: rollup.totalTokens.asOf })}
            />
            <span>{tokenSeries.length > 1 ? 'session trend' : 'no samples yet'}</span>
          </>
        )}
        spark={tokenSeries.length > 1
          ? <Sparkline values={tokenValues} label="Total tokens trend" height={compact ? 38 : 26} />
          : null}
      />
      <StatTile
        compact={compact}
        label="Tokens/s"
        icon={<Gauge size={15} />}
        value={(
          <MeasuredValue
            value={currentRate}
            format={(value) => formatCompact(value) ?? '—'}
            unit="t/s"
            unavailableReason="Throughput needs measured generation intervals"
          />
        )}
        meta={(
          <>
            <QualityBadge
              quality={rateQuality}
              {...(rateAsOf === undefined ? {} : { asOf: rateAsOf })}
            />
            {windowedRate.windowed ? <span>last 1 min</span> : null}
          </>
        )}
        spark={rateSeries.length > 1
          ? <Sparkline values={rateValues} label="Throughput trend" tone="cyan" height={compact ? 38 : 26} />
          : null}
      />
      <StatTile
        compact={compact}
        label="Active agents"
        icon={<Users size={15} />}
        value={<span>{agents.length === 0 ? '—' : activeAgents}</span>}
        meta={(
          <>
            <span>{agents.length === 0 ? 'No agents detected' : `${activeAgents} / ${agents.length} configured`}</span>
            <span className="mini-segments" aria-hidden="true">
              {Array.from({ length: Math.min(Math.max(agents.length, 1), 12) }, (_, index) => (
                <span key={index} data-filled={index < Math.round((activePercent / 100) * Math.min(Math.max(agents.length, 1), 12)) ? 'true' : 'false'} />
              ))}
            </span>
          </>
        )}
      />
      <StatTile
        compact={compact}
        label="Estimated cost"
        icon={<Coins size={15} />}
        value={(
          <MeasuredValue
            value={costAmount}
            format={(value) => {
              if (value > 0 && value < 0.01) return `< ${formatCurrency(0.01, costCurrency) ?? '0.01'}`;
              return formatCurrency(value, costCurrency) ?? '—';
            }}
            unavailableReason="No pricing data for this source"
          />
        )}
        meta={(
          <>
            <QualityBadge
              quality={costQuality}
              {...(costQuality === 'estimated' ? { label: 'est.' } : {})}
              {...(costAsOf === undefined ? {} : { asOf: costAsOf })}
            />
            {costCurrency ? <span>{costCurrency}</span> : null}
            {cost.estimated ? <span>estimated from list prices</span> : null}
          </>
        )}
      />
      <StatTile
        compact={compact}
        label="Context avg"
        icon={<Activity size={15} />}
        value={context
          ? <span>{formatPercent(context.percent)}</span>
          : <MeasuredValue value={null} unavailableReason="Context capacity is not reported for these agents" />}
        meta={context
          ? (
              <>
                <span>{formatCompact(context.used)} / {formatCompact(context.max)}</span>
                <QualityBadge quality="derived" />
              </>
            )
          : null}
        spark={context
          ? (
              <ContextMeter
                used={context.used}
                max={context.max}
                label=""
                segments={compact ? 8 : 16}
                showValue={false}
              />
            )
          : null}
      />
      <StatTile
        compact={compact}
        label="Alerts"
        icon={<Bell size={15} />}
        tone={activeAlerts.length > 0 ? 'danger' : 'neutral'}
        value={activeAlerts.length === 0 ? <span>0</span> : <span>{activeAlerts.length}</span>}
        meta={(
          <>
            <AlertTriangle size={12} aria-hidden="true" />
            <span>{`${warningAlerts} warning${warningAlerts === 1 ? '' : 's'} · ${reviewTasks} review request${reviewTasks === 1 ? '' : 's'}`}</span>
          </>
        )}
      />
    </section>
  );
}
