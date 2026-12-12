import type { ChildProcess } from 'node:child_process';

/**
 * Child-process shutdown helpers for the load runner. The temp roots must only
 * be removed after a host child is confirmed gone, otherwise the child may keep
 * reading files while cleanup deletes them and a failed run leaks a process.
 */

const DEFAULT_EXIT_TIMEOUT_MS = 10_000;

/** Resolves true once the child has exited, false if the timeout elapses first. */
export function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onExit = (): void => finish(true);
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

/**
 * Requests shutdown, waits for the child to exit, then force-kills it if it
 * misses the deadline. Resolves only once the child is gone (or both deadlines
 * elapsed).
 */
export async function shutdownChild(
  child: ChildProcess,
  signalFirst: boolean,
  timeoutMs: number = DEFAULT_EXIT_TIMEOUT_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (signalFirst) child.kill();
  if (await waitForExit(child, timeoutMs)) return;
  child.kill('SIGKILL');
  await waitForExit(child, timeoutMs);
}
