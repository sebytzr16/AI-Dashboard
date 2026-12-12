import type { AttentionKind, AttentionRequest, Id } from '@aidash/contracts';

/** At most three OS notifications per update; the badge always shows the full count. */
export const MAX_ATTENTION_NOTIFICATIONS = 3;

export const ATTENTION_KIND_LABEL: Readonly<Record<AttentionKind, string>> = {
  approval: 'Approval needed',
  question: 'Question waiting',
  error: 'Tool errors',
  stalled: 'No progress',
};

/** Requests the dashboard has not notified about yet, bounded per update. */
export function unseenAttention(
  seen: ReadonlySet<Id>,
  requests: readonly AttentionRequest[],
): AttentionRequest[] {
  return requests.filter((request) => !seen.has(request.id)).slice(0, MAX_ATTENTION_NOTIFICATIONS);
}

/** Notification text carries host evidence metadata only, never message content. */
export function attentionNotificationBody(request: AttentionRequest): string {
  return `${ATTENTION_KIND_LABEL[request.kind]}: ${request.evidence}`;
}

export type AttentionPermission = NotificationPermission | 'unsupported';

/** This browser's notification permission, without prompting. */
export function attentionPermissionState(): AttentionPermission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function attentionPermissionLabel(permission: AttentionPermission): string {
  switch (permission) {
    case 'granted': return 'Allowed in this browser.';
    case 'denied': return 'Blocked in this browser. Allow notifications in the browser site settings.';
    case 'default': return 'Not allowed yet. The attention badge always works without notifications.';
    case 'unsupported': return 'This browser does not support notifications. The attention badge always works.';
  }
}

/**
 * Ask for OS notification permission from a user gesture. The dashboard never
 * prompts on its own and falls back to the in-app badge when permission is denied.
 * Resolves with the browser's state; a thrown or absent implementation never
 * propagates, so the caller can always save its setting.
 */
export async function requestAttentionPermission(): Promise<AttentionPermission> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  try {
    const result = await Notification.requestPermission();
    return result ?? attentionPermissionState();
  } catch {
    return attentionPermissionState();
  }
}

export function deliverAttentionNotifications(requests: readonly AttentionRequest[]): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  for (const request of requests) {
    try {
      new Notification('AI Dashboard: attention needed', {
        body: attentionNotificationBody(request),
        tag: request.id,
      });
    } catch {
      // Some browsers refuse page notifications; the always-visible badge remains.
      return;
    }
  }
}
