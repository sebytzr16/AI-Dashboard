// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CapabilitiesResponse, HealthResponse, IntegrationsResponse, SettingsResponse } from '@aidash/contracts';
import { buildDoctorReport, DoctorView, redactReportText } from '../../src/screens/doctor';
import type { DoctorDiagnostics } from '../../src/screens/doctor';
import { hostUptimeLabel, integrationRows, lanSummary } from '../../src/screens/doctor/logic';
import { claudeTool, settingsFixture } from '../settings/fixtures';

const health: HealthResponse = { status: 'ok', version: '2.4.1', schemaVersion: 1 };

const capabilities: CapabilitiesResponse = {
  mode: 'live',
  lan: true,
  secureChat: false,
  resourceSampling: true,
  aggregateHistory: false,
};

const settings: SettingsResponse = {
  ...settingsFixture,
  lanEnabled: true,
  listeners: [
    {
      kind: 'lan',
      address: '192.168.1.20',
      port: 4317,
      protocol: 'http',
      state: 'listening',
      error: null,
      savedInterface: 'Wi-Fi',
      appliedInterface: 'Wi-Fi',
      appliedAddress: '192.168.1.20',
      lastAddressChange: null,
    },
  ],
};

const diagnostics: DoctorDiagnostics = {
  ingestion: {
    enqueued: 120,
    delivered: 118,
    duplicates: 3,
    overloaded: 2,
    coalesced: 5,
    retried: 1,
    invalid: 0,
    lastOverloadAt: '2026-12-12T11:20:00.000Z',
  },
  adapters: {
    'claude-code': {
      enabled: true,
      filesSeen: 12,
      filesHot: 3,
      filesCold: 9,
      filesSkipped: 2,
      newestIgnoredAt: '2026-12-12T11:00:00.000Z',
    },
  },
};

const integrations: IntegrationsResponse = {
  integrations: [claudeTool],
  connections: [
    {
      id: 'integration:claude',
      integrationId: 'claude',
      label: 'Claude Code',
      health: { status: 'healthy', lastEventAt: '2026-12-12T11:30:00.000Z' },
    },
  ],
  detected: [{ integrationId: 'claude', found: true, lastSeen: '2026-12-12T11:30:00.000Z' }],
  health: {
    claude: { status: 'healthy', lastEventAt: '2026-12-12T11:30:00.000Z' },
  },
  discovery: 'ok',
};

const NOW = Date.parse('2026-12-12T12:00:00.000Z');

describe('Doctor screen', () => {
  it('renders host, stream, LAN listener, integrations and event bus facts', () => {
    const html = renderToStaticMarkup(
      <DoctorView
        health={health}
        capabilities={capabilities}
        diagnostics={diagnostics}
        settings={settings}
        integrations={integrations}
        connection="reconnecting"
        reconnectCount={3}
        now={NOW}
      />,
    );

    expect(html).toContain('Doctor');
    expect(html).toContain('2.4.1');
    expect(html).toContain('192.168.1.20');
    expect(html).toContain('Listening');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Healthy');
    expect(html).toContain('3');
    expect(html).toContain('12');
    expect(html).toContain('Dropped');
    expect(html).toContain('Coalesced');
    expect(html).toContain('Retried');
  });

  it('keeps every unknown field unknown instead of inventing values', () => {
    const html = renderToStaticMarkup(
      <DoctorView
        health={null}
        capabilities={null}
        diagnostics={{ ingestion: { coalesced: 2 } }}
        settings={null}
        integrations={integrations}
        connection="disconnected"
        reconnectCount={0}
        now={NOW}
      />,
    );

    expect(html).toContain('Doctor');
    expect(html).toContain('unknown');
    expect(html).toContain('Coalesced');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('null');
  });

  it('copies a redacted report with no device token or file paths', () => {
    const token = 'device_token_abcdefghijklmnopqrstuvwxyz0123456789';
    window.localStorage.setItem('aidash.token', token);

    const text = buildDoctorReport({
      health,
      capabilities,
      diagnostics,
      settings,
      integrations: {
        ...integrations,
        health: {
          claude: {
            status: 'degraded',
            lastEventAt: null,
            reason: 'EACCES C:\\Users\\alice\\secret-project\\session.jsonl',
          },
        },
      },
      connection: 'connected',
      reconnectCount: 3,
      now: NOW,
    });

    expect(text).toContain('Version: 2.4.1');
    expect(text).toContain('Reconnects (this tab): 3');
    expect(text).toContain('Claude Code');
    expect(text).not.toContain(token);
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('alice');
    expect(text).not.toContain('session.jsonl');
    window.localStorage.removeItem('aidash.token');
  });

  it('derives enabled from the integrations catalog and falls back to diagnostics', () => {
    const connected = integrationRows(integrations, null, NOW);
    expect(connected[0]?.enabled).toBe(true);
    expect(connected[0]?.enabledLabel).toBe('Yes');

    // The host hides a disabled integration from connections, so detection alone means disabled.
    const detectedOnly = integrationRows({ ...integrations, connections: [] }, null, NOW);
    expect(detectedOnly[0]?.enabled).toBe(false);
    expect(detectedOnly[0]?.enabledLabel).toBe('No');

    // Without an integrations response, diagnostics is the only enablement source.
    const diagnosticsOnly = integrationRows(null, diagnostics, NOW);
    expect(diagnosticsOnly.find((row) => row.id === 'claude-code')?.enabled).toBe(true);
  });

  it('redacts credentials, bearer tokens, assignments and local paths', () => {
    const text = redactReportText([
      'token=plain-secret-value',
      'Authorization: Bearer sk-live-ABCDEFGH12345678',
      'C:\\Users\\alice\\secret-project\\session.jsonl',
      '/home/alice/secret-project/session.jsonl',
      'abcdefghijklmnopqrstuvwxyz0123456789ABCDEF',
    ].join('\n'));

    expect(text).not.toContain('plain-secret-value');
    expect(text).not.toContain('sk-live');
    expect(text).not.toContain('alice');
    expect(text).not.toContain('session.jsonl');
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789ABCDEF');
    expect(text).toContain('[redacted');
  });

  it('redacts common roots even when a component has Unicode or punctuation', () => {
    const text = redactReportText([
      '/home/alice/proj-café/session.jsonl',
      '/tmp/build(1)/out.log',
      '/Users/alice/Résumé.txt',
      '/var/log/app[1].log',
    ].join('\n'));

    for (const fragment of ['café', 'ésumé', 'out.log', 'session.jsonl', 'app[1]']) {
      expect(text).not.toContain(fragment);
    }
    expect(text).toContain('[redacted path]');
  });

  it('redacts a quoted Windows path whose filename contains an apostrophe', () => {
    const text = redactReportText('Error opening "C:\\Users\\alice\\O\'Brien\\secret-project\\session.jsonl"');
    expect(text).not.toContain("O'Brien");
    expect(text).not.toContain('session.jsonl');
    expect(text).toContain('[redacted path]');
  });

  it('redacts secrets that reach an allowed report field instead of only omitting reasons', () => {
    const report = buildDoctorReport({
      health: { status: 'ok', version: 'sk-live-ABCDEFGH12345678', schemaVersion: 1 },
      capabilities: {
        ...capabilities,
        mode: 'Bearer abcdefghijklmnop token=plain-secret-value',
      } as unknown as CapabilitiesResponse,
      diagnostics: null,
      settings: {
        ...settings,
        listeners: [{
          kind: 'lan',
          address: 'C:\\Users\\alice\\secret-project\\session.jsonl',
          port: 4317,
          protocol: 'http',
          state: 'listening',
          error: null,
          savedInterface: 'token=plain-secret-value',
          appliedInterface: 'token=plain-secret-value',
          appliedAddress: 'C:\\Users\\alice\\secret-project\\session.jsonl',
          lastAddressChange: null,
        }],
      },
      integrations: null,
      connection: 'connected',
      reconnectCount: 0,
      now: NOW,
    });

    // The secrets really do reach the report fields; only redaction removes them.
    expect(report).toContain('Version: [redacted]');
    expect(report).toContain('Address: [redacted path]');
    expect(report).not.toContain('sk-live');
    expect(report).not.toContain('Bearer abc');
    expect(report).not.toContain('plain-secret-value');
    expect(report).not.toContain('alice');
    expect(report).not.toContain('session.jsonl');
  });

  it('treats a live listener list without a LAN entry as not listening', () => {
    const lan = lanSummary({ ...settings, lanEnabled: true, listeners: [] }, capabilities);
    expect(lan.state).toBe('off');
    expect(lan.configured).toBe(true);
  });

  it('labels uptime from reported seconds or a start timestamp, never inventing a value', () => {
    expect(hostUptimeLabel(null, NOW)).toBe('unknown');
    expect(hostUptimeLabel({ status: 'ok', version: '1', schemaVersion: 1 }, NOW)).toBe('unknown');
    expect(hostUptimeLabel({
      status: 'ok', version: '1', schemaVersion: 1, uptimeSeconds: 3725,
    }, NOW)).toBe('1h 2m');
    expect(hostUptimeLabel({
      status: 'ok', version: '1', schemaVersion: 1, startedAt: '2026-12-12T11:57:55.000Z',
    }, NOW)).toBe('2m 5s');
  });

  it('shows a present zero newest-ignored age as an age instead of omitting it', () => {
    const html = renderToStaticMarkup(
      <DoctorView
        health={health}
        capabilities={capabilities}
        diagnostics={{ adapters: { 'claude-code': { enabled: true, newestIgnoredAgeMs: 0 } } }}
        settings={settings}
        integrations={integrations}
        connection="connected"
        reconnectCount={0}
        now={NOW}
      />,
    );

    expect(html).toContain('Newest ignored age');
    expect(html).toContain('just now');
  });

  it('omits free-form reasons and raw timestamps and flattens newline injection', () => {
    const secret = 'P@ssw0rd-not-a-token';
    const text = buildDoctorReport({
      health: { status: 'ok', version: '2.4.1\n  Injected: true', schemaVersion: 1 },
      capabilities,
      diagnostics,
      settings,
      integrations: {
        ...integrations,
        health: {
          claude: { status: 'degraded', lastEventAt: '2026-12-12T11:30:00.000Z', reason: `auth failed ${secret}` },
        },
      },
      connection: 'connected',
      reconnectCount: 0,
      now: NOW,
    });

    expect(text).not.toContain(secret);
    expect(text).not.toContain('Reason:');
    expect(text).not.toContain('Last event:');
    expect(text.includes('\n  Injected')).toBe(false);
    expect(text).toContain('Version: 2.4.1 Injected: true');
  });
});
