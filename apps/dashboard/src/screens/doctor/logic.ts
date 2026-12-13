import type {
  AdapterHealthPayload, CapabilitiesResponse, HealthResponse, Id, IntegrationsResponse, SettingsResponse, Timestamp,
} from '@aidash/contracts';
import { catalogIntegrationId } from '@aidash/contracts';
import { formatDuration, formatNumber, formatRelativeAge, isKnownNumber } from '../../components/ui/format';
import type { ConnectionState } from '../../store';

/** Fields the diagnostics endpoint may add over time; every one is optional. */
export interface DoctorIngestion {
  enqueued?: number;
  delivered?: number;
  duplicates?: number;
  semanticDuplicates?: number;
  lateDiscarded?: number;
  overloaded?: number;
  sensitive?: number;
  tooLarge?: number;
  truncated?: number;
  invalid?: number;
  coalesced?: number;
  retried?: number;
  gap?: number;
  accepted?: number;
  duplicate?: number;
  lastOverloadAt?: Timestamp | null;
}

export interface DoctorAdapterFiles {
  seen?: number;
  hot?: number;
  cold?: number;
  skipped?: number;
}

/** Per-adapter capacity facts, when the host publishes them in diagnostics. */
export interface DoctorAdapterStats {
  enabled?: boolean;
  filesSeen?: number;
  filesHot?: number;
  filesCold?: number;
  filesSkipped?: number;
  newestIgnoredAt?: Timestamp | null;
  newestIgnoredAgeMs?: number | null;
  files?: DoctorAdapterFiles;
}

export interface DoctorDiagnostics {
  ingestion?: DoctorIngestion | null;
  adapters?: Readonly<Record<Id, DoctorAdapterStats>> | null;
}

export interface DoctorLan {
  state: 'listening' | 'failed' | 'off' | 'unknown';
  address: string | null;
  port: number | null;
  interfaceName: string | null;
  error: string | null;
  configured: boolean | null;
}

export interface DoctorFiles {
  seen: number | null;
  hot: number | null;
  cold: number | null;
  skipped: number | null;
}

export interface DoctorHealth {
  status: AdapterHealthPayload['status'];
  lastEventAt: Timestamp | null;
  reason: string | null;
}

export interface DoctorIntegrationRow {
  id: Id;
  name: string;
  enabled: boolean | null;
  enabledLabel: string;
  health: DoctorHealth | null;
  files: DoctorFiles;
  newestIgnored: string | null;
}

export interface DoctorStat {
  label: string;
  value: number;
}

export interface DoctorReportInput {
  health: HealthResponse | null;
  capabilities: CapabilitiesResponse | null;
  diagnostics: DoctorDiagnostics | null;
  settings: SettingsResponse | null;
  integrations: IntegrationsResponse | null;
  connection: ConnectionState;
  reconnectCount: number;
  now: number;
}

export function hostStatusLabel(health: HealthResponse | null): string {
  if (!health) return 'Unknown';
  return health.status === 'ok' ? 'Up' : 'Up, degraded';
}

function optionalNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Prefers a reported uptime field; a start timestamp is only used when it is actually present. */
export function hostUptimeSeconds(health: HealthResponse | null, now: number): number | null {
  if (!health) return null;
  const record = health as unknown as Record<string, unknown>;
  const seconds = optionalNumber(record, 'uptimeSeconds');
  if (seconds !== null) return seconds;
  const milliseconds = optionalNumber(record, 'uptimeMs');
  if (milliseconds !== null) return milliseconds / 1000;
  const startedAt = record['startedAt'];
  if (typeof startedAt === 'string') {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed) && now >= parsed) return (now - parsed) / 1000;
  }
  return null;
}

export function hostUptimeLabel(health: HealthResponse | null, now: number): string {
  const seconds = hostUptimeSeconds(health, now);
  return seconds === null ? 'unknown' : formatDuration(seconds * 1000) ?? 'unknown';
}

export function connectionLabel(connection: ConnectionState, mode: string | null | undefined): string {
  if (connection === 'connected' && mode === 'demo') return 'Demo, stream connected';
  switch (connection) {
    case 'connected': return 'Connected';
    case 'connecting': return 'Connecting';
    case 'reconnecting': return 'Reconnecting';
    default: return 'Disconnected';
  }
}

export function lanSummary(
  settings: SettingsResponse | null,
  capabilities: CapabilitiesResponse | null,
): DoctorLan {
  const configured = capabilities ? capabilities.lan : settings ? settings.lanEnabled : null;
  const listener = settings?.listeners?.find((entry) => entry.kind === 'lan') ?? null;
  if (listener) {
    return {
      state: listener.state,
      address: listener.appliedAddress ?? listener.address,
      port: listener.port,
      interfaceName: listener.appliedInterface ?? listener.savedInterface,
      error: listener.error,
      configured,
    };
  }
  // With a live listener list, a missing LAN entry is evidence that no LAN socket exists,
  // even when the saved settings still have LAN enabled.
  const state = settings?.listeners
    ? 'off'
    : (settings && !settings.lanEnabled ? 'off' : 'unknown');
  return { state, address: null, port: null, interfaceName: null, error: null, configured };
}

export function lanStateLabel(state: DoctorLan['state']): string {
  switch (state) {
    case 'listening': return 'Listening';
    case 'failed': return 'Failed';
    case 'off': return 'Off';
    default: return 'Unknown';
  }
}

export function eventBusStats(diagnostics: DoctorDiagnostics | null): DoctorStat[] {
  const ingestion = diagnostics?.ingestion;
  if (!ingestion) return [];
  type NumericIngestionKey = Exclude<keyof DoctorIngestion, 'lastOverloadAt'>;
  const defs: readonly [string, NumericIngestionKey][] = [
    ['Delivered', 'delivered'],
    ['Dropped (overload)', 'overloaded'],
    ['Coalesced', 'coalesced'],
    ['Retried', 'retried'],
    ['Enqueued', 'enqueued'],
    ['Duplicates', 'duplicates'],
    ['Semantic duplicates', 'semanticDuplicates'],
    ['Invalid', 'invalid'],
    ['Sensitive rejected', 'sensitive'],
    ['Too large', 'tooLarge'],
    ['Truncated', 'truncated'],
    ['Late discarded', 'lateDiscarded'],
    ['Gaps', 'gap'],
  ];
  const stats: DoctorStat[] = [];
  for (const [label, key] of defs) {
    const value = ingestion[key];
    if (isKnownNumber(value)) stats.push({ label, value });
  }
  return stats;
}

function firstNumber(...values: (number | null | undefined)[]): number | null {
  for (const value of values) if (isKnownNumber(value)) return value;
  return null;
}

function fileCounts(stats: DoctorAdapterStats | null): DoctorFiles {
  const nested = stats?.files;
  return {
    seen: firstNumber(stats?.filesSeen, nested?.seen),
    hot: firstNumber(stats?.filesHot, nested?.hot),
    cold: firstNumber(stats?.filesCold, nested?.cold),
    skipped: firstNumber(stats?.filesSkipped, nested?.skipped),
  };
}

function newestIgnored(stats: DoctorAdapterStats | null, now: number): string | null {
  if (!stats) return null;
  if (isKnownNumber(stats.newestIgnoredAgeMs)) {
    return stats.newestIgnoredAgeMs <= 0 ? 'just now' : formatDuration(stats.newestIgnoredAgeMs) ?? null;
  }
  if (typeof stats.newestIgnoredAt === 'string') {
    const age = formatRelativeAge(stats.newestIgnoredAt, now);
    return age ? `${age} ago` : null;
  }
  return null;
}

function adapterStatsFor(diagnostics: DoctorDiagnostics | null, integrationId: Id): DoctorAdapterStats | null {
  const adapters = diagnostics?.adapters;
  if (!adapters) return null;
  const direct = adapters[integrationId];
  if (direct) return direct;
  for (const [adapterId, stats] of Object.entries(adapters)) {
    if (catalogIntegrationId(adapterId) === integrationId) return stats;
  }
  return null;
}

function enabledFor(
  integrations: IntegrationsResponse | null,
  integrationId: Id,
  stats: DoctorAdapterStats | null,
): boolean | null {
  // The host hides a disabled integration from `connections`, so the integration
  // catalog is the authoritative enablement source (same rule as the settings screen).
  if (integrations) {
    if (integrations.connections.some((entry) => entry.integrationId === integrationId)) return true;
    if (integrations.integrations.some((tool) => tool.id === integrationId) ||
        integrations.detected.some((entry) => entry.integrationId === integrationId)) return false;
  }
  // Diagnostics is the only remaining source; without it the value stays unknown.
  return typeof stats?.enabled === 'boolean' ? stats.enabled : null;
}

function enabledLabel(enabled: boolean | null, detected: boolean | null): string {
  if (enabled === true) return 'Yes';
  if (enabled === false) return detected === false ? 'No (not detected)' : 'No';
  return 'Unknown';
}

function healthFor(
  integrations: IntegrationsResponse | null,
  integrationId: Id,
  connectionHealth: AdapterHealthPayload | null,
): DoctorHealth | null {
  const payload = integrations?.health[integrationId] ?? connectionHealth;
  if (!payload) return null;
  return {
    status: payload.status,
    lastEventAt: payload.lastEventAt,
    reason: payload.reason ?? null,
  };
}

export function integrationRows(
  integrations: IntegrationsResponse | null,
  diagnostics: DoctorDiagnostics | null,
  now: number,
): DoctorIntegrationRow[] {
  const rows: DoctorIntegrationRow[] = [];
  const seen = new Set<string>();

  function addRow(id: Id, name: string): void {
    const stats = adapterStatsFor(diagnostics, id);
    const connection = integrations?.connections.find((entry) => entry.integrationId === id) ?? null;
    const detection = integrations?.detected.find((entry) => entry.integrationId === id) ?? null;
    const detected = detection ? detection.found : null;
    const enabled = enabledFor(integrations, id, stats);
    rows.push({
      id,
      name,
      enabled,
      enabledLabel: enabledLabel(enabled, detected),
      health: healthFor(integrations, id, connection?.health ?? null),
      files: fileCounts(stats),
      newestIgnored: newestIgnored(stats, now),
    });
  }

  for (const tool of integrations?.integrations ?? []) {
    if (seen.has(tool.id)) continue;
    seen.add(tool.id);
    addRow(tool.id, tool.name);
  }
  // Adapters the host reports in diagnostics but that discovery did not list still appear.
  for (const adapterId of Object.keys(diagnostics?.adapters ?? {})) {
    const catalogId = catalogIntegrationId(adapterId);
    if (seen.has(catalogId) || seen.has(adapterId)) continue;
    seen.add(adapterId);
    addRow(adapterId, adapterId);
  }

  return rows.sort((left, right) => left.name.localeCompare(right.name));
}

export function formatCount(value: number | null): string {
  if (!isKnownNumber(value)) return 'unknown';
  return formatNumber(value) ?? String(value);
}

export function yesNo(value: boolean | null): string {
  if (value === null) return 'unknown';
  return value ? 'Yes' : 'No';
}

const UNC_PATH = /\\\\[^\s'"]+/g;
const WINDOWS_PATH = /[A-Za-z]:[\\/][^\s'"]*/g;
// Common home and temporary roots are matched broadly, so a Unicode or punctuation
// path component cannot slip through; the general matcher below covers other roots.
const UNIX_PATH = /\/(?:home|Users|var|tmp)\/[^\s'"]+/g;
const UNIX_PATH_ANY = /(^|[\s'"=:(\[])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g;
const BEARER = /\bBearer\s+\S+/gi;
const API_KEY = /\bsk-[A-Za-z0-9_-]{8,}/g;
const TOKEN_ASSIGNMENT = /\b(token|secret|password|authorization)\b\s*[=:]\s*\S+/gi;
const LONG_TOKEN = /\b[A-Za-z0-9_-]{40,}\b/g;

/** Strips credentials and local paths before a report leaves the screen. */
export function redactReportText(text: string): string {
  return text
    .replace(BEARER, 'Bearer [redacted]')
    .replace(API_KEY, '[redacted]')
    .replace(UNC_PATH, '[redacted path]')
    .replace(WINDOWS_PATH, '[redacted path]')
    .replace(UNIX_PATH, '[redacted path]')
    .replace(UNIX_PATH_ANY, '$1[redacted path]')
    .replace(TOKEN_ASSIGNMENT, (_match, name: string) => `${name}: [redacted]`)
    .replace(LONG_TOKEN, '[redacted]');
}

/** Flattens externally sourced text so embedded newlines cannot forge report lines. */
function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Safe allowlisted text: single line, never empty, unknown when absent. */
function safeText(value: string | null | undefined): string {
  if (value === null || value === undefined) return 'unknown';
  const text = singleLine(value);
  return text.length > 0 ? text : 'unknown';
}

export function buildDoctorReport(input: DoctorReportInput): string {
  const mode = input.capabilities?.mode ?? null;
  const lan = lanSummary(input.settings, input.capabilities);
  const rows = integrationRows(input.integrations, input.diagnostics, input.now);
  const bus = eventBusStats(input.diagnostics);
  const lines: string[] = [];

  lines.push('AI Dashboard - Doctor report');
  lines.push(`Generated: ${new Date(input.now).toISOString()}`);
  lines.push('');
  lines.push('Host');
  lines.push(`  Status: ${hostStatusLabel(input.health)}`);
  lines.push(`  Version: ${input.health ? safeText(input.health.version) : 'unknown'}`);
  lines.push(`  Schema: ${input.health ? String(input.health.schemaVersion) : 'unknown'}`);
  lines.push(`  Uptime: ${hostUptimeLabel(input.health, input.now)}`);
  lines.push(`  Mode: ${mode === null ? 'unknown' : safeText(mode)}`);
  lines.push('');
  lines.push('Stream');
  lines.push(`  Connection: ${connectionLabel(input.connection, mode)}`);
  lines.push(`  Reconnects (this tab): ${input.reconnectCount}`);
  lines.push('');
  lines.push('LAN listener');
  lines.push(`  Configured: ${yesNo(lan.configured)}`);
  lines.push(`  State: ${lanStateLabel(lan.state)}`);
  lines.push(`  Address: ${safeText(lan.address)}`);
  lines.push(`  Port: ${lan.port === null ? 'unknown' : String(lan.port)}`);
  lines.push(`  Interface: ${safeText(lan.interfaceName)}`);
  if (lan.error) lines.push(`  Error: ${safeText(lan.error)}`);
  lines.push('');
  lines.push('Integrations');
  if (rows.length === 0) {
    lines.push('  None reported');
  } else {
    for (const row of rows) {
      lines.push(`  - ${safeText(row.name)} (${safeText(row.id)})`);
      lines.push(`      Enabled: ${row.enabledLabel}`);
      lines.push(`      Health: ${row.health?.status ?? 'unknown'}`);
      // Free-form reasons and raw timestamps are intentionally omitted: they can carry
      // credentials or local paths in formats the redaction rules do not recognise.
      lines.push(`      Files seen: ${formatCount(row.files.seen)}`);
      lines.push(`      Files hot: ${formatCount(row.files.hot)}`);
      lines.push(`      Files cold: ${formatCount(row.files.cold)}`);
      lines.push(`      Files skipped: ${formatCount(row.files.skipped)}`);
      if (row.newestIgnored !== null) {
        lines.push(`      Newest ignored age: ${safeText(row.newestIgnored)}`);
      }
    }
  }
  lines.push('');
  lines.push('Event bus');
  if (bus.length === 0) {
    lines.push('  Not reported');
  } else {
    for (const stat of bus) lines.push(`  ${stat.label}: ${stat.value}`);
  }

  return redactReportText(lines.join('\n'));
}
