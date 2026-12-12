// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AttentionRequest, DashboardSnapshot, ProjectedStatePatch } from '@aidash/contracts';
import { useAttentionNotifications } from '../src/app/useAttentionNotifications';
import { AttentionBadge } from '../src/components/AttentionBadge';
import { attentionNotificationBody, unseenAttention } from '../src/lib/attention';
import { useDashboard } from '../src/store';
import { applyProjectedState } from '../src/store/projection';

const request: AttentionRequest = {
  id: 'attention:repeated_failures:agent-1',
  agentId: 'agent-1',
  kind: 'error',
  since: '2026-12-12T10:00:00.000Z',
  evidence: '3 tool failures in 5 minutes.',
};

const resolvedRequest: AttentionRequest = {
  id: 'attention:possibly_stalled:agent-2',
  agentId: 'agent-2',
  kind: 'stalled',
  since: '2026-12-12T09:55:00.000Z',
  evidence: 'No observed activity for 5 minutes.',
};

function snapshot(attention: readonly AttentionRequest[]): DashboardSnapshot {
  return {
    schemaVersion: 1,
    mode: 'demo',
    asOf: '2026-12-12T10:05:00.000Z',
    throughHostSequence: 10,
    workSession: {
      id: 'ws1',
      startedAt: '2026-12-12T09:00:00.000Z',
      status: 'active',
      captureContent: false,
      retainAnonymousAggregates: false,
    },
    integrations: [],
    connections: [],
    projects: [],
    runtimeSessions: [],
    agents: [],
    groups: [],
    panels: [],
    tasks: [],
    worktrees: [],
    alerts: [],
    notes: [],
    rollups: [],
    samples: [],
    recentEvents: [],
    attention,
  };
}

describe('AttentionBadge', () => {
  it('shows the open count with an accessible label', () => {
    const html = renderToStaticMarkup(<AttentionBadge requests={[request, resolvedRequest]} />);
    expect(html).toContain('2 agents need attention');
    expect(html).toContain('>2<');
  });

  it('counts distinct agents instead of evidence rows', () => {
    const secondKind: AttentionRequest = { ...resolvedRequest, agentId: request.agentId, id: 'attention:other:agent-1' };
    const html = renderToStaticMarkup(<AttentionBadge requests={[request, secondKind]} />);
    expect(html).toContain('1 agent needs attention');
    expect(html).toContain('>1<');
  });

  it('renders nothing when no request is open', () => {
    expect(renderToStaticMarkup(<AttentionBadge requests={[]} />)).toBe('');
  });
});

describe('attention notifications', () => {
  it('filters requests the dashboard already notified about', () => {
    expect(unseenAttention(new Set(), [request])).toEqual([request]);
    expect(unseenAttention(new Set([request.id]), [request])).toEqual([]);
  });

  it('builds the notification body from metadata only', () => {
    expect(attentionNotificationBody(request)).toBe('Tool errors: 3 tool failures in 5 minutes.');
  });
});

class NotificationStub {
  static permission: NotificationPermission = 'granted';
  static instances: { title: string; options: NotificationOptions | undefined }[] = [];
  static requestPermission = vi.fn(async (): Promise<NotificationPermission> => NotificationStub.permission);

  constructor(title: string, options?: NotificationOptions) {
    NotificationStub.instances.push({ title, options });
  }

  static reset(permission: NotificationPermission = 'granted'): void {
    NotificationStub.permission = permission;
    NotificationStub.instances = [];
    NotificationStub.requestPermission.mockClear();
  }
}

function AttentionProbe(): null {
  useAttentionNotifications();
  return null;
}

const thirdRequest: AttentionRequest = {
  id: 'attention:context_near_limit:agent-3',
  agentId: 'agent-3',
  kind: 'approval',
  since: '2026-12-12T09:50:00.000Z',
  evidence: 'Permission prompt observed in the source log.',
};

describe('attention notification hook', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    // React 18 only enables act() when the test environment opts in.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    NotificationStub.reset('granted');
    vi.stubGlobal('Notification', NotificationStub);
    useDashboard.setState({ snapshot: null, attentionNotifications: false });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    useDashboard.setState({ snapshot: null, attentionNotifications: false });
  });

  function setAttention(requests: readonly AttentionRequest[], enabled = true): void {
    useDashboard.setState({ snapshot: snapshot(requests), attentionNotifications: enabled });
  }

  async function renderProbe(): Promise<void> {
    await act(async () => {
      root.render(<AttentionProbe />);
    });
  }

  it('notifies once per new request, never for requests already open at mount', async () => {
    setAttention([request]);
    await renderProbe();
    expect(NotificationStub.instances).toHaveLength(0);

    await act(async () => {
      setAttention([request, resolvedRequest]);
    });
    expect(NotificationStub.instances).toHaveLength(1);
    expect(NotificationStub.instances[0]?.options?.tag).toBe(resolvedRequest.id);

    // A later snapshot with the same open requests must not repeat the notification.
    await act(async () => {
      setAttention([request, resolvedRequest]);
    });
    expect(NotificationStub.instances).toHaveLength(1);

    // A request that was resolved and is raised again notifies once more.
    await act(async () => {
      setAttention([request]);
    });
    await act(async () => {
      setAttention([request, resolvedRequest]);
    });
    expect(NotificationStub.instances).toHaveLength(2);
  });

  it('delivers the bounded burst and leaves the remainder for the next update', async () => {
    setAttention([]);
    await renderProbe();
    const burst = Array.from({ length: 5 }, (_, index): AttentionRequest => ({
      id: `attention:possibly_stalled:agent-${index}`,
      agentId: `agent-${index}`,
      kind: 'stalled',
      since: `2026-12-12T09:5${index}:00.000Z`,
      evidence: 'No observed activity for 5 minutes.',
    }));

    await act(async () => {
      setAttention(burst);
    });
    expect(NotificationStub.instances).toHaveLength(3);

    await act(async () => {
      setAttention([...burst]);
    });
    expect(NotificationStub.instances).toHaveLength(5);
  });

  it('delivers nothing while the setting is off and does not replay requests opened meanwhile', async () => {
    setAttention([]);
    await renderProbe();

    await act(async () => {
      setAttention([request, resolvedRequest], false);
    });
    expect(NotificationStub.instances).toHaveLength(0);

    await act(async () => {
      setAttention([request, resolvedRequest], true);
    });
    expect(NotificationStub.instances).toHaveLength(0);

    await act(async () => {
      setAttention([request, resolvedRequest, thirdRequest], true);
    });
    expect(NotificationStub.instances).toHaveLength(1);
    expect(NotificationStub.instances[0]?.options?.tag).toBe(thirdRequest.id);
  });

  it('delivers only when this browser granted notification permission', async () => {
    setAttention([]);
    await renderProbe();

    NotificationStub.permission = 'denied';
    await act(async () => {
      setAttention([request]);
    });
    expect(NotificationStub.instances).toHaveLength(0);

    NotificationStub.permission = 'default';
    await act(async () => {
      setAttention([request, resolvedRequest]);
    });
    expect(NotificationStub.instances).toHaveLength(0);

    NotificationStub.permission = 'granted';
    await act(async () => {
      setAttention([request, resolvedRequest, thirdRequest]);
    });
    expect(NotificationStub.instances).toHaveLength(1);
    expect(NotificationStub.instances[0]?.options?.tag).toBe(thirdRequest.id);
  });
});

describe('attention state patches', () => {
  it('applies upserts and removals to the snapshot', () => {
    const patch: ProjectedStatePatch = {
      baseRevision: 1,
      revision: 2,
      groups: [],
      rollups: [],
      asOf: '2026-12-12T10:06:00.000Z',
      attention: { upsert: [resolvedRequest], remove: [request.id] },
    };
    expect(applyProjectedState(snapshot([request]), patch, 11).attention).toEqual([resolvedRequest]);
  });
});
