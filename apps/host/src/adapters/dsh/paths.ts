import { homedir } from 'node:os';
import { join } from 'node:path';

export interface DshPathOptions {
  /** Home directory override; defaults to the OS home directory. */
  home?: string;
  /** Accepted for the shared adapter-path helper signature; DSH has no AppData layout. */
  appData?: string | null;
  /** Environment source for DSH_HOME; pass {} to ignore the process environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Accepted for the shared adapter-path helper signature; the location is identical on every platform. */
  platform?: NodeJS.Platform;
}

/** Directory names under the DSH root that the adapter observes. */
export const DSH_RUNS_DIR = 'runs';
export const DSH_JOBS_DIR = 'jobs';

/**
 * Candidate DSH roots: `$DSH_HOME` when set, otherwise `<home>/.dsh`.
 *
 * The root is metadata only: `runs/<job>.jsonl` plus the `.start`/`.exit`/
 * `.progress` sidecars under `jobs/`. Job `.cmd` and `.log` files can contain
 * prompt text and are never opened by the adapter.
 */
export function dshRoots(options: DshPathOptions = {}): string[] {
  const env = options.env ?? process.env;
  const override = env.DSH_HOME;
  if (typeof override === 'string' && override.trim().length > 0) {
    return [override.trim()];
  }
  return [join(options.home ?? homedir(), '.dsh')];
}
