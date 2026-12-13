import { execFile } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { SCHEMA_VERSION } from '@aidash/contracts';
import type { AdapterEvent } from '@aidash/contracts';

export interface GpuReading {
  gpuPercent: number | null;
  vramBytes: number | null;
}

export interface ResourceSamplerOptions {
  intervalMs?: number;
  gpuIntervalMs?: number;
  gpuTimeoutMs?: number;
  /** Test seam; production uses nvidia-smi when present. */
  gpuProbe?: () => Promise<GpuReading | null>;
}

export interface ResourceCapabilities {
  cpu: boolean;
  ram: boolean;
  gpu: boolean;
  vram: boolean;
}

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_GPU_INTERVAL_MS = 5_000;
const DEFAULT_GPU_TIMEOUT_MS = 2_000;

interface CpuTotals { idle: number; total: number }

function readCpuTotals(): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function parseGpuOutput(output: string): GpuReading | null {
  const line = output.split('\n').map((value) => value.trim()).find((value) => value.length > 0);
  if (!line) return null;
  const [rawPercent, rawMemory] = line.split(',').map((value) => value.trim());
  const percent = Number.parseFloat(rawPercent ?? '');
  const memoryMb = Number.parseFloat(rawMemory ?? '');
  const gpuPercent = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
  const vramBytes = Number.isFinite(memoryMb) ? Math.max(0, Math.round(memoryMb * 1_048_576)) : null;
  if (gpuPercent === null && vramBytes === null) return null;
  return { gpuPercent, vramBytes };
}

function nvidiaSmiProbe(timeoutMs: number): Promise<GpuReading | null> {
  return new Promise((resolve, reject) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=utilization.gpu,memory.used', '--format=csv,noheader,nounits'],
      { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8_192, windowsHide: true, shell: false },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(parseGpuOutput(stdout));
      },
    );
  });
}

/** Opt-in bounded sampling. Unattributed GPU data stays at host scope. */
export class ResourceSampler {
  private readonly intervalMs: number;
  private readonly gpuIntervalMs: number;
  private readonly gpuTimeoutMs: number;
  private readonly gpuProbe: () => Promise<GpuReading | null>;

  private gpuCapable = false;
  private gpuUnavailable = false;
  private gpuNullReadings = 0;
  private lastGpuAt = 0;
  private lastGpu: GpuReading | null = null;

  constructor(options: ResourceSamplerOptions = {}) {
    this.intervalMs = Math.max(20, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.gpuIntervalMs = Math.max(this.intervalMs, options.gpuIntervalMs ?? DEFAULT_GPU_INTERVAL_MS);
    this.gpuTimeoutMs = Math.max(50, options.gpuTimeoutMs ?? DEFAULT_GPU_TIMEOUT_MS);
    this.gpuProbe = options.gpuProbe ?? (() => nvidiaSmiProbe(this.gpuTimeoutMs));
  }

  /** Capability reflects a successful GPU probe, never presence assumptions. */
  getCapabilities(): ResourceCapabilities {
    return { cpu: true, ram: true, gpu: this.gpuCapable, vram: this.gpuCapable };
  }

  async start(
    workSessionId: string,
    emit: (event: AdapterEvent<'process.resource'>) => void,
    signal: AbortSignal,
  ): Promise<() => void> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });

    let previous: CpuTotals | null = null;
    let sequence = 0;
    const loop = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        const current = readCpuTotals();
        let cpuPercent: number | null = null;
        if (previous && current.total > previous.total) {
          const deltaIdle = current.idle - previous.idle;
          const deltaTotal = current.total - previous.total;
          cpuPercent = Math.max(0, Math.min(100, Math.round((1 - deltaIdle / deltaTotal) * 10_000) / 100));
        }
        previous = current;

        const gpu = await this.sampleGpu();
        const ramBytes = Math.max(0, totalmem() - freemem());
        sequence += 1;
        const event = {
          eventId: `hardware:${workSessionId}:${sequence}:${Date.now()}`,
          schemaVersion: SCHEMA_VERSION,
          source: {
            integrationId: 'host-hardware',
            sourceVersion: null,
            connectionId: 'host:sampler',
            sourceSessionId: null,
            method: 'sampler',
          },
          workSessionId,
          type: 'process.resource',
          payload: {
            cpuPercent,
            ramBytes,
            gpuPercent: gpu?.gpuPercent ?? null,
            vramBytes: gpu?.vramBytes ?? null,
          },
          sourceTimestamp: new Date().toISOString(),
          severity: 'info',
          quality: 'exact',
          containsSensitiveContent: false,
        } as AdapterEvent<'process.resource'>;

        try {
          emit(event);
        } catch {
          // A failing host queue must not leave an unsampled, unclosed loop behind.
          break;
        }
        try {
          await delay(this.intervalMs, undefined, { signal: controller.signal });
        } catch {
          break;
        }
      }
    };

    const running = loop();
    // Unexpected sampling failures stop the loop quietly; there is no adapter health channel here.
    void running.catch(() => undefined);

    return () => {
      controller.abort();
      signal.removeEventListener('abort', onAbort);
    };
  }

  private async sampleGpu(): Promise<GpuReading | null> {
    if (this.gpuUnavailable) return null;
    if (Date.now() - this.lastGpuAt < this.gpuIntervalMs) return this.lastGpu;
    this.lastGpuAt = Date.now();
    try {
      const reading = await this.gpuProbe();
      this.lastGpu = reading;
      if (reading) {
        this.gpuCapable = true;
        this.gpuNullReadings = 0;
      } else {
        // Repeated null/unparsable readings (e.g. nvidia-smi present, no GPU):
        // stop respawning the probe every interval.
        this.gpuNullReadings++;
        if (this.gpuNullReadings >= 3) this.gpuUnavailable = true;
      }
      return reading;
    } catch {
      // Any probe failure (missing binary, non-zero exit with no GPU, timeout)
      // marks GPU unavailable instead of forking again every interval.
      this.gpuUnavailable = true;
      this.lastGpu = null;
      return null;
    }
  }
}
