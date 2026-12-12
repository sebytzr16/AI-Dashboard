/** Static description of the four synthetic scenarios. No timers or randomness here. */

export type DemoToolId = 'claude-code' | 'codex' | 'opencode' | 'custom';

export interface DemoProjectSpec {
  key: string;
  name: string;
}

export interface DemoAgentSpec {
  key: string;
  name: string;
  tool: DemoToolId;
  role: string;
  model: string | null;
  provider: string | null;
  parentKey: string | null;
  projectKey: string;
  worktreeSlug: string | null;
}

export interface DemoTaskSpec {
  key: string;
  title: string;
  branch: string;
  workerKey: string;
}

export const FOUNDER_PROJECT: DemoProjectSpec = { key: 'on-device-llm', name: 'On-Device LLM' };

export const FOUNDER_TASKS: readonly DemoTaskSpec[] = [
  { key: 'auth', title: 'Add loopback auth guard', branch: 'demo/auth', workerKey: 'worker-1' },
  { key: 'ui', title: 'Polish overview panels', branch: 'demo/ui', workerKey: 'worker-2' },
  { key: 'tests', title: 'Expand projection tests', branch: 'demo/tests', workerKey: 'worker-3' },
  { key: 'database', title: 'Add usage rollup table', branch: 'demo/database', workerKey: 'worker-4' },
  { key: 'cache', title: 'Bound replay cache', branch: 'demo/cache', workerKey: 'worker-5' },
  { key: 'api', title: 'Expose snapshot route', branch: 'demo/api', workerKey: 'worker-6' },
  { key: 'docs', title: 'Document adapter contract', branch: 'demo/docs', workerKey: 'worker-7' },
  { key: 'perf', title: 'Profile 1 Hz repaint', branch: 'demo/perf', workerKey: 'worker-8' },
];

const SWARM_PROJECTS: readonly DemoProjectSpec[] = [
  { key: 'atlas', name: 'Demo Atlas' },
  { key: 'beacon', name: 'Demo Beacon' },
  { key: 'cinder', name: 'Demo Cinder' },
  { key: 'delta', name: 'Demo Delta' },
];

const SWARM50_PROJECTS: readonly DemoProjectSpec[] = [
  ...SWARM_PROJECTS,
  { key: 'ember', name: 'Demo Ember' },
  { key: 'fjord', name: 'Demo Fjord' },
  { key: 'garnet', name: 'Demo Garnet' },
  { key: 'harbor', name: 'Demo Harbor' },
];

export const INCIDENT_PROJECT: DemoProjectSpec = { key: 'luna-incident', name: 'Luna incident' };

/** One orchestrating lead plus fifteen Luna children mirroring the recorded incident. */
export const INCIDENT_LEAD_KEY = 'luna-lead';
export const INCIDENT_CHILD_COUNT = 15;
export const INCIDENT_FAILING_KEY = 'luna-12';
export const INCIDENT_AWAITING_TOOL_KEY = 'luna-13';
export const INCIDENT_COMPLETED_KEYS: readonly string[] = ['luna-14', 'luna-15'];

const SWARM_TOOLS: readonly DemoToolId[] = ['opencode', 'codex', 'claude-code'];

const TOOL_PROFILES: Readonly<Record<DemoToolId, { model: string | null; provider: string | null }>> = {
  opencode: { model: 'deepseek-v4.1-flash', provider: 'deepseek' },
  codex: { model: 'gpt-6.2-sol', provider: 'openai' },
  'claude-code': { model: 'claude-opus-5-5', provider: 'anthropic' },
  custom: { model: null, provider: null },
};

export function projectsFor(scenario: string): readonly DemoProjectSpec[] {
  switch (scenario) {
    case 'founder': return [FOUNDER_PROJECT];
    case 'solo': return [{ key: 'solo', name: 'Solo demo project' }];
    case 'swarm20': return SWARM_PROJECTS;
    case 'incident': return [INCIDENT_PROJECT];
    case 'swarm50': return SWARM50_PROJECTS;
    case 'unsupported': return [{ key: 'metadata-only', name: 'Metadata-only project' }];
    default: return [];
  }
}

export function tasksFor(scenario: string): readonly DemoTaskSpec[] {
  return scenario === 'founder' ? FOUNDER_TASKS : [];
}

export function agentSpecsFor(scenario: string): readonly DemoAgentSpec[] {
  switch (scenario) {
    case 'founder': return founderAgents();
    case 'solo': return soloAgents();
    case 'swarm20': return swarmAgents();
    case 'incident': return incidentAgents();
    case 'swarm50': return swarm50Agents();
    case 'unsupported': return unsupportedAgents();
    default: return [];
  }
}

function founderAgents(): DemoAgentSpec[] {
  const agents: DemoAgentSpec[] = [
    {
      key: 'orchestrator', name: 'Claude Code orchestrator', tool: 'claude-code', role: 'Orchestrator',
      model: 'claude-opus-5-5', provider: 'anthropic', parentKey: null,
      projectKey: FOUNDER_PROJECT.key, worktreeSlug: null
    },
    {
      key: 'reviewer', name: 'Codex reviewer', tool: 'codex', role: 'Reviewer',
      model: 'gpt-6.2-sol', provider: 'openai', parentKey: null,
      projectKey: FOUNDER_PROJECT.key, worktreeSlug: null
    },
    {
      key: 'opencode-group', name: 'OpenCode worker group', tool: 'opencode', role: 'Group',
      model: null, provider: 'deepseek', parentKey: 'orchestrator',
      projectKey: FOUNDER_PROJECT.key, worktreeSlug: null
    },
  ];
  for (const [index, task] of FOUNDER_TASKS.entries()) {
    agents.push({
      key: task.workerKey, name: `OpenCode worker ${index + 1}`, tool: 'opencode', role: 'Worker',
      model: 'deepseek-v4.1-flash', provider: 'deepseek', parentKey: 'opencode-group',
      projectKey: FOUNDER_PROJECT.key, worktreeSlug: task.key
    });
  }
  return agents;
}

function soloAgents(): DemoAgentSpec[] {
  return [{
    key: 'solo', name: 'Codex demo agent', tool: 'codex', role: 'Solo agent',
    model: 'gpt-6.2-sol', provider: 'openai', parentKey: null,
    projectKey: 'solo', worktreeSlug: null
  }];
}

function swarmAgents(): DemoAgentSpec[] {
  return Array.from({ length: 20 }, (_, index) => {
    const tool = SWARM_TOOLS[index % SWARM_TOOLS.length]!;
    const project = SWARM_PROJECTS[index % SWARM_PROJECTS.length]!;
    const profile = TOOL_PROFILES[tool];
    return {
      key: `swarm-${index + 1}`, name: `Demo agent ${index + 1}`, tool, role: 'Independent agent',
      model: profile.model, provider: profile.provider, parentKey: null,
      projectKey: project.key, worktreeSlug: null
    };
  });
}

function swarm50Agents(): DemoAgentSpec[] {
  return Array.from({ length: 50 }, (_, index) => {
    const tool = SWARM_TOOLS[index % SWARM_TOOLS.length]!;
    const project = SWARM50_PROJECTS[index % SWARM50_PROJECTS.length]!;
    const profile = TOOL_PROFILES[tool];
    return {
      key: `swarm50-${index + 1}`, name: `Demo agent ${index + 1}`, tool, role: 'Independent agent',
      model: profile.model, provider: profile.provider, parentKey: null,
      projectKey: project.key, worktreeSlug: null
    };
  });
}

/**
 * One lead supervising fifteen Luna children: eleven keep working, two finish,
 * one fails and one is left waiting on a tool. "Luna" is the observed agent
 * profile, so it is reported in the role rather than guessed as a model.
 */
function incidentAgents(): DemoAgentSpec[] {
  const agents: DemoAgentSpec[] = [{
    key: INCIDENT_LEAD_KEY, name: 'Luna lead', tool: 'codex', role: 'Lead',
    model: 'gpt-6.2-sol', provider: 'openai', parentKey: null,
    projectKey: INCIDENT_PROJECT.key, worktreeSlug: null
  }];
  for (let index = 1; index <= INCIDENT_CHILD_COUNT; index += 1) {
    agents.push({
      key: `luna-${index}`, name: `Luna worker ${index}`, tool: 'codex', role: 'Luna subagent',
      model: null, provider: null, parentKey: INCIDENT_LEAD_KEY,
      projectKey: INCIDENT_PROJECT.key, worktreeSlug: null
    });
  }
  return agents;
}

function unsupportedAgents(): DemoAgentSpec[] {
  return [{
    key: 'metadata-only', name: 'Metadata-only demo agent', tool: 'custom', role: 'Agent',
    model: null, provider: null, parentKey: null,
    projectKey: 'metadata-only', worktreeSlug: null
  }];
}
