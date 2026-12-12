import type { Connection, Timestamp, ToolIntegration } from '@aidash/contracts';
import { catalogIntegrationId } from '@aidash/contracts';
import { formatRelativeAge } from '../ui/format';

/** Shown when the host reports no approved relative root for a tool. Never a guess. */
const UNKNOWN_SOURCE = 'source managed by the host';

/**
 * Read location for an adapter id. The host publishes machine-independent roots
 * (home collapsed to `~`); when it reports none, say so instead of inventing a path.
 */
export function sourceLocation(
  integrationId: string,
  sourceRoots?: Readonly<Record<string, string>> | null,
): string {
  return sourceRoots?.[catalogIntegrationId(integrationId)] ?? UNKNOWN_SOURCE;
}

export interface EnabledAdapter {
  id: string;
  name: string;
  location: string;
}

/**
 * One summary row per enabled integration. The authoritative `/integrations`
 * view and the snapshot can both describe the same tool, so rows are keyed on
 * the resolved catalog id and never duplicated.
 */
export function enabledAdapters(
  connections: readonly Connection[],
  integrations: readonly ToolIntegration[],
  sourceRoots?: Readonly<Record<string, string>> | null,
): EnabledAdapter[] {
  const names = new Map(integrations.map((tool) => [catalogIntegrationId(tool.id), tool.name]));
  const seen = new Map<string, EnabledAdapter>();
  for (const connection of connections) {
    const id = catalogIntegrationId(connection.integrationId);
    if (seen.has(id)) continue;
    const name = names.get(id) ?? connection.label?.trim() ?? id;
    seen.set(id, { id, name, location: sourceLocation(id, sourceRoots) });
  }
  return [...seen.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/** Age of the last host observation, or an explicit no-data message. Never a guessed time. */
export function lastSeenMessage(asOf: Timestamp | null | undefined, now: number): string {
  const age = formatRelativeAge(asOf, now);
  return age ? `Last seen ${age} ago` : 'No data received yet';
}

/** Honest note when the host has not reported a project yet. */
export function noProjectsNote(projectCount: number): string | null {
  return projectCount === 0
    ? 'No projects reported yet. Agents appear under a project once its session reports activity.'
    : null;
}
