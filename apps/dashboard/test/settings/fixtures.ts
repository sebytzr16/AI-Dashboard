import type {
  AdapterCapabilities, IntegrationsResponse, SettingsResponse, ToolIntegration,
} from '@aidash/contracts';

export function capabilities(overrides: Partial<AdapterCapabilities> = {}): AdapterCapabilities {
  const base: Record<keyof AdapterCapabilities, boolean> = {
    sessions: true,
    messageContents: false,
    messageMetadata: true,
    tokenTotals: true,
    streamDeltas: false,
    contextCapacity: false,
    quota: false,
    costs: false,
    toolCalls: true,
    subagents: false,
    taskRelationships: false,
    fileChanges: false,
    worktrees: false,
    reviewEvents: false,
    status: true,
    processMetrics: false,
  };
  for (const key of Object.keys(overrides) as (keyof AdapterCapabilities)[]) {
    const value = overrides[key];
    if (typeof value === 'boolean') base[key] = value;
  }
  return base;
}

export const claudeTool: ToolIntegration = {
  id: 'claude',
  name: 'Claude Code',
  supportedVersions: ['1.x'],
  detectedVersion: '1.4.2',
  capabilities: capabilities(),
};

export const settingsFixture: SettingsResponse = {
  lanInterfaces: [],
  lanEnabled: false,
  lanInterface: null,
  lanLastAddress: null,
  port: 4317,
  allowLoopbackWithoutToken: true,
  privacyMode: false,
  hideProjectNames: false,
  maskCode: true,
  captureContent: false,
  retainAnonymousAggregates: false,
  aggregateRetentionDays: 14,
  autoDeleteHours: null,
  maxContentMB: 64,
  theme: 'dark',
  reducedMotion: 'system',
  notifications: {
    agentErrors: true,
    stalled: true,
    taskCompleted: true,
    contextWarnings: true,
    budgetAlerts: true,
    sound: false,
  },
  thresholds: { stallMinutes: 5, contextWarnPct: 85 },
  panels: [],
  overviewPanelCount: 4,
  resourceSampling: false,
  alertSound: false,
  suppressedAlertRules: [],
  agentRoles: { claude: 'orchestrator', codex: 'worker', opencode: 'worker' },
};

export const detectedFixture: IntegrationsResponse = {
  integrations: [claudeTool],
  connections: [],
  detected: [
    { integrationId: 'claude', found: true, lastSeen: '2026-11-28T09:00:00.000Z' },
  ],
  health: {},
  discovery: 'ok',
};

export const enabledFixture: IntegrationsResponse = {
  ...detectedFixture,
  connections: [
    {
      id: 'integration:claude',
      integrationId: 'claude',
      label: 'Claude Code',
      health: { status: 'healthy', lastEventAt: '2026-11-28T09:05:00.000Z' },
    },
  ],
};

export const degradedFixture: IntegrationsResponse = {
  ...detectedFixture,
  connections: [
    {
      id: 'integration:claude',
      integrationId: 'claude',
      label: 'Claude Code',
      health: { status: 'degraded', lastEventAt: null, reason: 'Permission denied reading hook output' },
    },
  ],
};
