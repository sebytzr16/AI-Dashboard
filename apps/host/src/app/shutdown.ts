export const SHUTDOWN_DEADLINE_MS = 3_000;

/**
 * Install one-shot handlers for an interactive stop. On Windows a console close
 * arrives as SIGHUP and Ctrl+Break as SIGBREAK; SIGINT/SIGTERM cover the rest.
 * Shutdown is best effort, but the process is forced out if it exceeds 3 s.
 * Returns a disposer that removes the handlers (used by tests).
 */
export function installShutdownHandlers(close: () => Promise<void>): () => void {
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    // Not ref'd: a clean shutdown exits on its own, a stuck one is forced out.
    const deadline = setTimeout(() => process.exit(process.exitCode ?? 0), SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    void close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGHUP', shutdown);
  if (process.platform === 'win32') process.once('SIGBREAK', shutdown);
  return () => {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGHUP', shutdown);
    process.removeListener('SIGBREAK', shutdown);
  };
}
