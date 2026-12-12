import { expect, it, vi } from 'vitest';
import { PollScheduler } from '../../src/adapters/shared/pollScheduler.js';

it('latches a wake received during a poll', async () => {
  const scheduler = new PollScheduler({ idleDelayMs: 10_000 });
  const controller = new AbortController();
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  let calls = 0;
  const stop = scheduler.start(async () => {
    calls++;
    if (calls === 1) await blocked;
    return 'unchanged' as const;
  }, controller.signal);
  try {
    expect(calls).toBe(1);
    scheduler.wake();
    finish();
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 300 });
  } finally {
    stop();
  }
});
