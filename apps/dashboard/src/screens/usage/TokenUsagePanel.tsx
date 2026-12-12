import { useMemo } from 'react';
import type { AgentInstance, Measured, MetricRollup, WorkSession } from '@aidash/contracts';
import {
  MeasuredValue, Panel, QualityBadge, collapseRows, formatCompact, usePanelCollapsed,
} from '../../components/ui';
import type { TokenUsage } from './helpers';
import {
  UNKNOWN_PROJECT_ID, agentUsageRows, projectUsageRows, sessionStartedToday, sessionUsage, unknownUsage,
} from './helpers';
import './usage.css';

export interface TokenUsagePanelProps {
  agents: readonly AgentInstance[];
  rollups: readonly MetricRollup[];
  workSession: Pick<WorkSession, 'id' | 'startedAt'> | null;
  /** Agent display name, already masked for privacy when needed. */
  nameOf: (agent: AgentInstance, index: number) => string;
  /** Project display name, already masked for privacy when needed. */
  projectNameOf: (projectId: string) => string;
  /** Evaluation time for the "today" check; defaults to the wall clock. */
  now?: number;
}

interface UsageRow {
  key: string;
  label: string;
  usage: TokenUsage;
  meta?: string;
}

const USAGE_FIELDS: readonly { label: string; pick: (usage: TokenUsage) => Measured<number> }[] = [
  { label: 'Input', pick: (usage) => usage.input },
  { label: 'Output', pick: (usage) => usage.output },
  { label: 'Cache read', pick: (usage) => usage.cacheRead },
  { label: 'Cache write', pick: (usage) => usage.cacheWrite },
];

function UsageSummaryCard({ label, usage, note }: { label: string; usage: TokenUsage; note?: string }) {
  return (
    <div className="usage-summary-card">
      <div className="usage-summary-head">
        <span className="usage-summary-label">{label}</span>
        {usage.total.value !== null ? (
          <QualityBadge
            quality={usage.total.quality}
            {...(usage.total.asOf === undefined ? {} : { asOf: usage.total.asOf })}
          />
        ) : null}
      </div>
      <div className="usage-summary-total">
        <MeasuredValue
          value={usage.total.value}
          format={formatCompact}
          unavailableReason="Token totals are not reported by this source"
        />
        <span className="xs muted">tokens</span>
      </div>
      <dl className="usage-summary-breakdown">
        {USAGE_FIELDS.map((field) => (
          <div key={field.label}>
            <dt>{field.label}</dt>
            <dd>
              <MeasuredValue
                value={field.pick(usage).value}
                format={formatCompact}
                unavailableReason={`${field.label} tokens are not reported`}
              />
            </dd>
          </div>
        ))}
      </dl>
      {note ? <p className="usage-summary-note xs muted">{note}</p> : null}
    </div>
  );
}

function UsageTable({ title, label, rows }: { title: string; label: string; rows: readonly UsageRow[] }) {
  const collapsed = usePanelCollapsed();
  const visible = collapseRows([...rows], collapsed, 3).visible;
  return (
    <div className="usage-section">
      <h3 className="usage-subhead">{title}</h3>
      {rows.length === 0 ? (
        <p className="usage-empty xs muted">No {label.toLowerCase()} token counts reported.</p>
      ) : (
        <div className="usage-table-wrap">
          <table className="usage-table" aria-label={`Token usage by ${label.toLowerCase()}`}>
            <thead>
              <tr>
                <th scope="col" className="usage-name-col">{label}</th>
                <th scope="col">Input</th>
                <th scope="col">Output</th>
                <th scope="col">Cache read</th>
                <th scope="col">Cache write</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => (
                <tr key={row.key}>
                  <th scope="row" className="usage-name" title={row.label}>
                    <span className="truncate">{row.label}</span>
                    {row.meta ? <span className="usage-row-meta xs muted">{row.meta}</span> : null}
                  </th>
                  {USAGE_FIELDS.map((field) => (
                    <td key={field.label} className="usage-num">
                      <MeasuredValue
                        value={field.pick(row.usage).value}
                        format={formatCompact}
                        unavailableReason={`${field.label} tokens are not reported`}
                      />
                    </td>
                  ))}
                  <td className="usage-num usage-total">
                    <MeasuredValue
                      value={row.usage.total.value}
                      format={formatCompact}
                      unavailableReason="Total tokens are not reported"
                    />
                    {row.usage.total.value !== null ? (
                      <QualityBadge
                        quality={row.usage.total.quality}
                        {...(row.usage.total.asOf === undefined ? {} : { asOf: row.usage.total.asOf })}
                      />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Per-agent and per-project token usage from the host rollups. Counts are shown
 * exactly as reported: a missing field is an em dash, never a zero, and no cost is
 * derived because this panel only reflects token counts the source actually sent.
 */
export function TokenUsagePanel({
  agents, rollups, workSession, nameOf, projectNameOf, now,
}: TokenUsagePanelProps) {
  const nowMs = now ?? Date.now();
  const agentRows = useMemo(() => agentUsageRows(agents, rollups), [agents, rollups]);
  const projectRows = useMemo(() => projectUsageRows(rollups, agents), [rollups, agents]);
  const session = useMemo(() => sessionUsage(rollups, workSession), [rollups, workSession]);
  const startedToday = useMemo(() => sessionStartedToday(workSession, nowMs), [workSession, nowMs]);

  const usageRows: UsageRow[] = agentRows.map((row) => ({
    key: row.agent.id,
    label: nameOf(row.agent, row.index),
    usage: row.usage,
  }));
  const usageProjects: UsageRow[] = projectRows.map((row) => ({
    key: row.projectId,
    label: row.projectId === UNKNOWN_PROJECT_ID ? 'Unknown project' : projectNameOf(row.projectId),
    usage: row.usage,
    meta: `${row.agentCount} agent${row.agentCount === 1 ? '' : 's'}`,
  }));
  const totalRows = Math.max(usageRows.length, usageProjects.length);
  const todayNote = startedToday
    ? (session.total.value !== null
      ? 'A separate daily total is not reported; this is the WorkSession that began today.'
      : null)
    : "A separate daily total is not reported; today's usage is unknown.";

  return (
    <Panel
      className="perf-wide usage-panel"
      title="Token usage"
      subtitle="All agents in this WorkSession; source-reported input, output and cache"
      collapsible={{ storageKey: 'performance.token-usage', total: totalRows }}
    >
      <div className="usage-summary">
        <UsageSummaryCard label="Session" usage={session} />
        <UsageSummaryCard
          label={startedToday ? 'Session started today' : 'Today'}
          usage={startedToday ? session : unknownUsage()}
          {...(todayNote === null ? {} : { note: todayNote })}
        />
      </div>
      <UsageTable title="By agent" label="Agent" rows={usageRows} />
      <UsageTable title="By project" label="Project" rows={usageProjects} />
      <p className="usage-note xs muted">
        Unknown counts stay as “—” and no cost is calculated from guessed prices.
      </p>
    </Panel>
  );
}
