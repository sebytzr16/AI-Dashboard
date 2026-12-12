import type { Alert, AttentionKind, AttentionRequest } from '@aidash/contracts';

const MAX_ATTENTION = 32;
const MAX_EVIDENCE = 200;

/**
 * Only rules whose evidence the host already confirmed become attention. A generic
 * tool start or an `awaiting_tool` status is never called an approval or question
 * request: no parsed source currently proves a permission prompt is visible.
 */
const RULE_KINDS: Readonly<Record<string, AttentionKind>> = {
  repeated_failures: 'error',
  possibly_stalled: 'stalled',
};

function evidenceText(alert: Alert): string {
  const text = alert.summary ?? alert.title;
  return text.length > MAX_EVIDENCE ? `${text.slice(0, MAX_EVIDENCE - 1)}…` : text;
}

/**
 * Attention requests derived from active evidence. The result is bounded, ordered
 * newest first and carries metadata only; the dashboard never sends anything back.
 */
export function attentionFromAlerts(alerts: readonly Alert[]): AttentionRequest[] {
  const requests: AttentionRequest[] = [];
  const ids = new Set<string>();
  for (const alert of alerts) {
    if (alert.state !== 'active' || alert.suppressed || !alert.agentId) continue;
    const kind = RULE_KINDS[alert.ruleId];
    if (!kind) continue;
    const id = `attention:${alert.ruleId}:${alert.agentId}`;
    // Two evidence paths for one rule and agent must not produce duplicate patch ids.
    if (ids.has(id)) continue;
    ids.add(id);
    requests.push({
      id,
      agentId: alert.agentId,
      kind,
      since: alert.raisedAt,
      evidence: evidenceText(alert),
    });
  }
  return requests
    .sort((left, right) => right.since.localeCompare(left.since) || left.id.localeCompare(right.id))
    .slice(0, MAX_ATTENTION);
}
