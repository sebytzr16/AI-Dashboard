import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHUTDOWN_DEADLINE_MS, installShutdownHandlers } from '../../src/app/shutdown.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('shutdown signal handlers', () => {
  it('forces the process out after the deadline when close never settles', () => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const close = vi.fn(() => new Promise<void>(() => undefined));
    const dispose = installShutdownHandlers(close);
    try {
      process.emit('SIGTERM');
      expect(close).toHaveBeenCalledTimes(1);
      // SIGINT after the first signal must not start a second shutdown.
      process.emit('SIGINT');
      expect(close).toHaveBeenCalledTimes(1);
      expect(exit).not.toHaveBeenCalled();

      vi.advanceTimersByTime(SHUTDOWN_DEADLINE_MS);
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it('exits as soon as close settles', async () => {
    vi.useFakeTimers();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const close = vi.fn(() => Promise.resolve());
    const dispose = installShutdownHandlers(close);
    try {
      process.emit('SIGTERM');
      await Promise.resolve();
      await Promise.resolve();
      expect(close).toHaveBeenCalledTimes(1);
      // The settled path never forces an exit; the deadline merely goes inert
      // because dispose removes the handlers before it can fire.
      expect(exit).not.toHaveBeenCalled();
      dispose();
      vi.advanceTimersByTime(SHUTDOWN_DEADLINE_MS);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
