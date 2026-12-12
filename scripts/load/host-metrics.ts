import type { HostLoadMetrics } from './summary.js';

/**
 * Validates the host child's IPC metrics payload. Kept separate from runner.ts
 * so the parsing rules can be tested without starting a load run.
 */
export function parseHostMetrics(value: unknown): HostLoadMetrics {
  if (!isRecord(value) || !isRecord(value['eventLoopLagMs'])) throw new Error('host metrics are malformed');
  const lag = value['eventLoopLagMs'];
  return {
    cpuPercent: numberField(value, 'cpuPercent'),
    cpuCores: numberField(value, 'cpuCores'),
    rssBytes: numberField(value, 'rssBytes'),
    peakRssBytes: numberField(value, 'peakRssBytes'),
    eventLoopLagMs: {
      // An empty lag histogram is reported as null, which must pass through
      // unchanged: unknown stays unknown.
      p50: nullableNumberField(lag, 'p50'),
      p95: nullableNumberField(lag, 'p95'),
      p99: nullableNumberField(lag, 'p99'),
      max: nullableNumberField(lag, 'max'),
    },
  };
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`host metric ${key} is not a number`);
  return value;
}

function nullableNumberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`host metric ${key} is not a number`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
