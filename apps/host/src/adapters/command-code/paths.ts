import { homedir } from 'node:os';
import { join } from 'node:path';
import { dshRoots, type DshPathOptions } from '../dsh/paths.js';

export type CommandCodePathOptions = DshPathOptions;

/** Directory names under the DSH root that the Command Code delegate writes. */
export const CC_RUNS_DIR = 'cc-runs';
export const CC_PARTIALS_DIR = 'partials';

/**
 * Command Code source root: the DSH root (`$DSH_HOME`, else `<home>/.dsh`).
 * `~/.dsh/delegate.sh` writes its run event streams beneath this root only.
 */
export function commandCodeRoot(options: CommandCodePathOptions = {}): string {
  return dshRoots(options)[0] ?? join(options.home ?? homedir(), '.dsh');
}

/** The two directories the adapter observes: live/finished runs and failed partials. */
export function commandCodeRoots(options: CommandCodePathOptions = {}): string[] {
  const root = commandCodeRoot(options);
  return [join(root, CC_RUNS_DIR), join(root, CC_PARTIALS_DIR)];
}
