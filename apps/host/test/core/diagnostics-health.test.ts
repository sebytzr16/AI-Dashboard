import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticsService } from '../../src/diagnostics/DiagnosticsService.js';

describe('diagnostics health uptime', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the captured host start time and running seconds', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
    const diagnostics = new DiagnosticsService('9.9.9');
    vi.setSystemTime(new Date('2026-12-12T09:01:05.000Z'));

    expect(diagnostics.health()).toMatchObject({
      status: 'ok',
      version: '9.9.9',
      startedAt: '2026-12-12T09:00:00.000Z',
      uptimeSeconds: 65,
    });
  });

  it('keeps the start time fixed while status and uptime advance', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'));
    const diagnostics = new DiagnosticsService();
    diagnostics.reportAdapter('claude', { status: 'failed', lastEventAt: null });
    vi.setSystemTime(new Date('2026-12-12T09:02:30.000Z'));

    const health = diagnostics.health();
    expect(health.status).toBe('degraded');
    expect(health.startedAt).toBe('2026-12-12T09:00:00.000Z');
    expect(health.uptimeSeconds).toBe(150);
  });
});
