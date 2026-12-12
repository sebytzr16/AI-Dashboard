import { ClipboardCheck, ClipboardCopy } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import type {
  AdapterHealthPayload, AgentStatus, CapabilitiesResponse, HealthResponse, IntegrationsResponse, SettingsResponse,
} from '@aidash/contracts';
import { EmptyState, Panel, StatTile, StatusChip, Tag } from '../../components/ui';
import { formatNumber, formatRelativeAge } from '../../components/ui/format';
import type { ConnectionState } from '../../store';
import {
  buildDoctorReport, connectionLabel, eventBusStats, formatCount, hostStatusLabel, hostUptimeLabel,
  integrationRows, lanStateLabel, lanSummary,
} from './logic';
import type { DoctorDiagnostics, DoctorIntegrationRow } from './logic';
import './doctor.css';

const HEALTH_CHIP: Readonly<Record<AdapterHealthPayload['status'], { status: AgentStatus; label: string }>> = {
  healthy: { status: 'active', label: 'Healthy' },
  connecting: { status: 'connecting', label: 'Connecting' },
  degraded: { status: 'blocked', label: 'Degraded' },
  failed: { status: 'failed', label: 'Failed' },
  disconnected: { status: 'disconnected', label: 'Disconnected' },
};

export interface DoctorViewProps {
  health: HealthResponse | null;
  capabilities: CapabilitiesResponse | null;
  diagnostics: DoctorDiagnostics | null;
  settings: SettingsResponse | null;
  integrations: IntegrationsResponse | null;
  connection: ConnectionState;
  reconnectCount: number;
  errors?: readonly string[];
  now?: number;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="doctor-row">
      <dt className="doctor-row-label">{label}</dt>
      <dd className="doctor-row-value">{children}</dd>
    </div>
  );
}

function Unknown() {
  return <span className="doctor-unknown">unknown</span>;
}

function Count({ value }: { value: number | null }) {
  const text = formatNumber(value);
  if (text === null) return <Unknown />;
  return <>{text}</>;
}

function RelativeAge({ at, now }: { at: string | null; now: number }) {
  if (!at) return <Unknown />;
  const age = formatRelativeAge(at, now);
  return age ? <>{age} ago</> : <Unknown />;
}

function IntegrationRow({ row, now }: { row: DoctorIntegrationRow; now: number }) {
  const chip = row.health ? HEALTH_CHIP[row.health.status] : null;
  return (
    <li className="doctor-integration">
      <div className="doctor-integration-head">
        <span className="doctor-integration-name">{row.name}</span>
        <span className="doctor-integration-tags">
          <Tag tone={row.enabled === true ? 'mint' : row.enabled === false ? 'neutral' : 'amber'}>
            {row.enabledLabel}
          </Tag>
          {chip ? <StatusChip status={chip.status} label={chip.label} compact /> : <Tag tone="neutral">Health unknown</Tag>}
        </span>
      </div>
      <p className="doctor-integration-meta xs muted">
        {row.id} · last event <RelativeAge at={row.health?.lastEventAt ?? null} now={now} />
      </p>
      <dl className="doctor-files">
        <div className="doctor-file"><dt>Seen</dt><dd><Count value={row.files.seen} /></dd></div>
        <div className="doctor-file"><dt>Hot</dt><dd><Count value={row.files.hot} /></dd></div>
        <div className="doctor-file"><dt>Cold</dt><dd><Count value={row.files.cold} /></dd></div>
        <div className="doctor-file"><dt>Skipped</dt><dd><Count value={row.files.skipped} /></dd></div>
      </dl>
      {row.newestIgnored !== null
        ? <p className="doctor-note xs muted">Newest ignored age: {row.newestIgnored}</p>
        : null}
      {row.health?.reason ? <p className="doctor-reason xs">{row.health.reason}</p> : null}
    </li>
  );
}

export function DoctorView({
  health, capabilities, diagnostics, settings, integrations, connection, reconnectCount, errors = [], now,
}: DoctorViewProps) {
  const clock = now ?? Date.now();
  const mode = capabilities?.mode ?? null;
  const lan = lanSummary(settings, capabilities);
  const rows = integrationRows(integrations, diagnostics, clock);
  const bus = eventBusStats(diagnostics);
  const drops = bus.find((stat) => stat.label === 'Dropped (overload)')?.value ?? null;
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');

  async function copyReport(): Promise<void> {
    try {
      const report = buildDoctorReport({
        health,
        capabilities,
        diagnostics,
        settings,
        integrations,
        connection,
        reconnectCount,
        now: clock,
      });
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard is unavailable');
      await navigator.clipboard.writeText(report);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  }

  return (
    <div className="page doctor-page">
      <header className="page-header doctor-head">
        <div>
          <h1 className="page-title">Doctor</h1>
          <p className="page-subtitle">
            Read-only host, stream, listener and adapter diagnostics. Unknown values stay unknown.
          </p>
        </div>
        <div className="row push">
          <span className="doctor-copy-status xs muted" role="status" aria-live="polite">
            {copyState === 'copied' ? 'Copied' : copyState === 'error' ? 'Copy failed' : ''}
          </span>
          <button type="button" className="btn" onClick={() => void copyReport()}>
            {copyState === 'copied'
              ? <ClipboardCheck size={16} aria-hidden="true" />
              : <ClipboardCopy size={16} aria-hidden="true" />}
            Copy report
          </button>
        </div>
      </header>

      {errors.length > 0 ? (
        <div className="doctor-errors" role="status">
          {errors.map((message) => <p className="doctor-error xs" key={message}>{message}</p>)}
        </div>
      ) : null}

      <div className="stat-grid">
        <StatTile
          label="Host"
          value={hostStatusLabel(health)}
          meta={health ? `Version ${health.version}` : 'Version unknown'}
        />
        <StatTile
          label="Stream"
          value={connectionLabel(connection, mode)}
          meta={`${reconnectCount} since this tab opened`}
        />
        <StatTile
          label="LAN listener"
          value={lanStateLabel(lan.state)}
          meta={lan.address ?? 'Address unknown'}
        />
        <StatTile
          label="Event bus"
          value={formatCount(drops)}
          meta="Dropped (overload)"
        />
      </div>

      <div className="doctor-grid">
        <Panel title="Host and stream" subtitle="Facts reported by the local host service">
          <dl className="doctor-rows">
            <Fact label="Host">{hostStatusLabel(health)}</Fact>
            <Fact label="Version">{health?.version ?? <Unknown />}</Fact>
            <Fact label="Schema">{health ? String(health.schemaVersion) : <Unknown />}</Fact>
            <Fact label="Uptime">{hostUptimeLabel(health, clock)}</Fact>
            <Fact label="Mode">{mode ?? <Unknown />}</Fact>
            <Fact label="Stream">{connectionLabel(connection, mode)}</Fact>
            <Fact label="Reconnects (this tab)">{reconnectCount}</Fact>
          </dl>
        </Panel>

        <Panel title="LAN listener" subtitle="Live socket truth; never inferred from saved settings">
          <dl className="doctor-rows">
            <Fact label="Configured">
              {lan.configured === null ? <Unknown /> : lan.configured ? 'Yes' : 'No'}
            </Fact>
            <Fact label="State">{lanStateLabel(lan.state)}</Fact>
            <Fact label="Address">{lan.address ?? <Unknown />}</Fact>
            <Fact label="Port">{lan.port === null ? <Unknown /> : lan.port}</Fact>
            <Fact label="Interface">{lan.interfaceName ?? <Unknown />}</Fact>
            {lan.error ? <Fact label="Error">{lan.error}</Fact> : null}
          </dl>
        </Panel>

        <Panel title="Event bus" subtitle="Ingestion counters, when the host reports them">
          {bus.length === 0 ? (
            <p className="doctor-note xs muted">No event bus counters reported by this host.</p>
          ) : (
            <dl className="doctor-rows">
              {bus.map((stat) => <Fact key={stat.label} label={stat.label}>{stat.value}</Fact>)}
            </dl>
          )}
        </Panel>

        <Panel
          className="doctor-span"
          title="Integrations"
          subtitle="Enabled state, adapter health and capacity counters"
          badge={<Tag tone="neutral">{rows.length}</Tag>}
        >
          {rows.length === 0 ? (
            <EmptyState
              title="No integrations reported"
              description={integrations
                ? 'No coding tools are detected on this host yet.'
                : 'Integration discovery is unavailable from this host.'}
            />
          ) : (
            <ul className="doctor-integrations">
              {rows.map((row) => <IntegrationRow key={row.id} row={row} now={clock} />)}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}
