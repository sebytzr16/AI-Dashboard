import { appendFile, mkdir, utimes, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { DiscoveryIndex } from '../../src/adapters/shared/DiscoveryIndex.js';
import { DERIVED_PROVENANCE } from '../../src/adapters/shared/eventSupport.js';
import { createClaudeCodeAdapter } from '../../src/adapters/claude-code/index.js';
import { cleanupTempDirs, eventsOfType, jsonLine, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-12-10T00:00:00.000Z';

function uuid(prefix: number, index: number): string {
  return `${prefix.toString(16).padStart(8, '0')}-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function transcript(sessionId: string, active: boolean): string {
  const cwd = 'C:\\dev\\synthetic-project';
  const lines = [
    {
      type: 'user',
      sessionId,
      cwd,
      timestamp: '2026-12-10T12:00:00.000Z',
      uuid: `user-${sessionId}`,
      parentUuid: null,
      isSidechain: false,
      version: '2.1.330',
      message: { role: 'user', content: [{ type: 'text', text: 'Synthetic prompt.' }] },
    },
    {
      type: 'assistant',
      sessionId,
      cwd,
      timestamp: '2026-12-10T12:00:05.000Z',
      uuid: `assistant-${sessionId}`,
      parentUuid: `user-${sessionId}`,
      isSidechain: false,
      version: '2.1.330',
      message: {
        id: `msg-${sessionId}`,
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [{ type: 'text', text: 'Synthetic answer.' }],
        stop_reason: active ? null : 'end_turn',
      },
    },
  ];
  return lines.map(jsonLine).join('');
}

async function writeTranscript(
  projectsRoot: string,
  project: string,
  sessionId: string,
  active: boolean,
): Promise<string> {
  const directory = join(projectsRoot, project);
  await mkdir(directory, { recursive: true });
  const filePath = join(directory, `${sessionId}.jsonl`);
  await writeFile(filePath, transcript(sessionId, active), 'utf8');
  return filePath;
}

async function writeSubagentTranscript(
  projectsRoot: string,
  project: string,
  sessionId: string,
  agentKey: string,
  active: boolean,
): Promise<string> {
  const directory = join(projectsRoot, project, sessionId, 'subagents');
  await mkdir(directory, { recursive: true });
  const filePath = join(directory, `${agentKey}.jsonl`);
  await writeFile(filePath, transcript(sessionId, active), 'utf8');
  return filePath;
}

it('discovers live sessions across many projects and a new project file within 2 seconds', async () => {
  const home = await makeHome('claude-many-projects');
  const projectsRoot = join(home, '.claude', 'projects');
  const historicalMtime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const historicalIds: string[] = [];
  const writes: Array<Promise<void>> = [];

  for (let project = 0; project < 90; project++) {
    for (let file = 0; file < 6; file++) {
      const sessionId = uuid(0x51000000, project * 6 + file);
      historicalIds.push(sessionId);
      writes.push(writeTranscript(projectsRoot, `project-${project}`, sessionId, false).then(async (filePath) => {
        await utimes(filePath, historicalMtime, historicalMtime);
      }));
    }
  }
  await Promise.all(writes);

  const liveIds: string[] = [];
  for (let index = 0; index < 5; index++) {
    const sessionId = uuid(0x52000000, index);
    liveIds.push(sessionId);
    await writeTranscript(projectsRoot, `live-${index}`, sessionId, true);
  }

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });

  try {
    await adapter.connect(options);
    const started = new Set<string>();
    for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
      if (event.agentId) started.add(event.agentId);
    }
    for (const sessionId of liveIds) {
      expect(started.has(`claude-code:conn-test:${sessionId}`)).toBe(true);
    }

    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.filesSeen).toBeGreaterThanOrEqual(historicalIds.length + liveIds.length);
    expect(diagnostics.hot).toBe(liveIds.length);
    expect(diagnostics.cold).toBeGreaterThanOrEqual(historicalIds.length);
    expect(diagnostics.newestIgnoredAgeMs).toBeGreaterThanOrEqual(60_000);

    const newId = uuid(0x53000000, 1);
    await writeTranscript(projectsRoot, 'project-new', newId, true);
    const newRuntime = `claude-code:conn-test:${newId}`;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !started.has(newRuntime)) {
      for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
        if (event.agentId) started.add(event.agentId);
      }
      if (!started.has(newRuntime)) await delay(25);
    }
    expect(started.has(newRuntime)).toBe(true);
  } finally {
    await adapter.disconnect();
  }
}, 60_000);

it('hydrates quiet live sessions beyond the startup hydration slice', async () => {
  const home = await makeHome('claude-quiet-live');
  const projectsRoot = join(home, '.claude', 'projects');
  const historicalMtime = new Date(Date.now() - 2 * 60 * 60 * 1000);

  for (let index = 0; index < 70; index++) {
    const sessionId = uuid(0x55000000, index);
    const filePath = await writeTranscript(projectsRoot, `project-${index}`, sessionId, false);
    await utimes(filePath, historicalMtime, historicalMtime);
  }

  const quietId = uuid(0x56000000, 1);
  const quietPath = await writeTranscript(projectsRoot, 'quiet-live', quietId, true);
  const quietMtime = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(quietPath, quietMtime, quietMtime);

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 2 });

  try {
    await adapter.connect(options);
    const started = new Set<string>();
    let quietModel: string | undefined;
    let quietProject: string | undefined;
    for (let pass = 0; pass < 4 && !started.has(`claude-code:conn-test:${quietId}`); pass++) {
      for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
        if (event.agentId) started.add(event.agentId);
        if (event.agentId === `claude-code:conn-test:${quietId}`) {
          quietModel = event.payload.model;
          quietProject = event.projectId;
        }
      }
    }

    expect(started.has(`claude-code:conn-test:${quietId}`)).toBe(true);
    expect(adapter.hotPaths()).toContain(quietPath);
    expect(quietModel).toBe('claude-sonnet-4');
    expect(quietProject).toBeDefined();
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('hydrates quiet live sessions even while a watched transcript changes every pass', async () => {
  const home = await makeHome('claude-busy-hydration');
  const projectsRoot = join(home, '.claude', 'projects');
  const historicalMtime = new Date(Date.now() - 2 * 60 * 60 * 1000);

  for (let index = 0; index < 70; index++) {
    const sessionId = uuid(0x5c000000, index);
    const filePath = await writeTranscript(projectsRoot, `project-${index}`, sessionId, false);
    await utimes(filePath, historicalMtime, historicalMtime);
  }

  const quietId = uuid(0x5d000000, 1);
  const quietPath = await writeTranscript(projectsRoot, 'quiet-live', quietId, true);
  const quietMtime = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(quietPath, quietMtime, quietMtime);

  const hotId = uuid(0x5e000000, 1);
  const hotPath = await writeTranscript(projectsRoot, 'hot-live', hotId, true);

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 2 });
  const dirty = vi.spyOn(DiscoveryIndex.prototype, 'takeDirty').mockReturnValue([hotPath]);
  const quietRuntime = `claude-code:conn-test:${quietId}`;
  try {
    await adapter.connect(options);
    const started = new Set<string>();
    for (let pass = 0; pass < 8 && !started.has(quietRuntime); pass++) {
      for (const event of eventsOfType(await adapter.collect(), 'agent.started')) {
        if (event.agentId) started.add(event.agentId);
      }
    }
    expect(started.has(quietRuntime)).toBe(true);
    expect(adapter.hotPaths()).toContain(quietPath);
  } finally {
    dirty.mockRestore();
    await adapter.disconnect();
  }
}, 30_000);

it('scans subagent logs behind many directories without subagents', async () => {
  const home = await makeHome('claude-subagent-budget');
  const projectsRoot = join(home, '.claude', 'projects');
  const project = 'project-subagents';
  const projectDir = join(projectsRoot, project);
  await mkdir(projectDir, { recursive: true });

  const emptyDirs: Array<Promise<string | undefined>> = [];
  for (let index = 0; index < 210; index++) {
    emptyDirs.push(mkdir(join(projectDir, uuid(0x57000000, index)), { recursive: true }));
  }
  await Promise.all(emptyDirs);

  const parentId = uuid(0x58000000, 1);
  const subagentPath = await writeSubagentTranscript(projectsRoot, project, parentId, uuid(0x59000000, 1), true);

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });

  try {
    await adapter.connect(options);
    await adapter.collect();
    expect(adapter.hotPaths()).toContain(subagentPath);
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('does not treat a non-lifecycle record as an active session', async () => {
  const home = await makeHome('claude-status-preserve');
  const projectsRoot = join(home, '.claude', 'projects');

  const liveId = uuid(0x5a000000, 1);
  const livePath = await writeTranscript(projectsRoot, 'live', liveId, true);
  await utimes(livePath, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));

  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0, maxTailers: 1 });

  try {
    await adapter.connect(options);
    await adapter.collect();
    expect(adapter.hotPaths()).toEqual([livePath]);

    const idleId = uuid(0x5b000000, 1);
    const idlePath = await writeTranscript(projectsRoot, 'idle', idleId, false);
    await appendFile(
      idlePath,
      jsonLine({ type: 'system', sessionId: idleId, timestamp: '2026-12-10T12:00:06.000Z' }),
      'utf8',
    );

    // The new idle file is admitted first and its system record is processed.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !adapter.hotPaths().includes(idlePath)) {
      await adapter.collect();
      if (!adapter.hotPaths().includes(idlePath)) await delay(25);
    }
    expect(adapter.hotPaths()).toContain(idlePath);

    // Preserving the idle status means the active session is retained afterwards.
    await adapter.collect();
    expect(adapter.hotPaths()).toContain(livePath);
    expect(adapter.hotPaths()).not.toContain(idlePath);
  } finally {
    await adapter.disconnect();
  }
}, 30_000);

it('uses CLAUDE_CONFIG_DIR when no home directory override is supplied', async () => {
  const home = await makeHome('claude-env');
  const configDir = join(home, 'custom-claude');
  const sessionId = uuid(0x54000000, 1);
  await writeTranscript(join(configDir, 'projects'), 'project-env', sessionId, true);

  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const { options } = makeConnection({ startedAt: BOUNDARY });
  const adapter = createClaudeCodeAdapter({ discoveryIntervalMs: 0 });

  const explicit = createClaudeCodeAdapter({ homeDir: home });
  try {
    await adapter.connect(options);
    const events = await adapter.collect();
    const started = eventsOfType(events, 'agent.started');
    expect(started.some((event) => event.agentId === `claude-code:conn-test:${sessionId}`)).toBe(true);
    expect(adapter.getDiagnostics().filesSeen).toBeGreaterThanOrEqual(1);
    await explicit.connect(options);
    expect(explicit.getDiagnostics().filesSeen).toBe(0);
  } finally {
    await explicit.disconnect();
    await adapter.disconnect();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
}, 30_000);

it('hydrates in-file sidechains independently and keeps their lifecycle separate', async () => {
  const home = await makeHome('claude-sidechain-hydration');
  const sessionId = uuid(0x61000000, 1);
  const file = await writeTranscript(join(home, '.claude', 'projects'), 'project', sessionId, false);
  await appendFile(file, jsonLine({
    type: 'user', sessionId, isSidechain: true, agentId: 'worker',
    timestamp: '2026-12-10T12:00:06.000Z',
    message: { role: 'user', content: 'Synthetic sidechain.' },
  }));
  const adapter = createClaudeCodeAdapter({ homeDir: home });
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const events = eventsOfType(await adapter.collect(), 'agent.started');
    expect(events.map((event) => [event.agentId, event.parentAgentId]))
      .toEqual([['claude-code:conn-test:' + sessionId + ':side:worker', 'claude-code:conn-test:' + sessionId]]);
    expect(events[0]?.payload.statusProvenance).toEqual(DERIVED_PROVENANCE);
  } finally {
    await adapter.disconnect();
  }
});

it('rejects a watcher notification for a transcript outside the supported layout', async () => {
  const home = await makeHome('claude-watch-layout');
  const root = join(home, '.claude', 'projects');
  await mkdir(root, { recursive: true });
  const adapter = createClaudeCodeAdapter({ homeDir: home });
  const sessionId = uuid(0x62000000, 1);
  const dirty = vi.spyOn(DiscoveryIndex.prototype, 'takeDirty');
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    const backup = join(root, 'project', 'backup');
    await mkdir(backup, { recursive: true });
    const path = join(backup, sessionId + '.jsonl');
    await writeFile(path, transcript(sessionId, true));
    dirty.mockReturnValueOnce([path]);
    expect(eventsOfType(await adapter.collect(), 'agent.started')).toEqual([]);
    expect(adapter.hotPaths()).toEqual([]);
  } finally {
    await adapter.disconnect();
    dirty.mockRestore();
  }
});

it('finishes a cold startup record and preserves the terminal main status until it completes', async () => {
  const home = await makeHome('claude-cold-partial');
  const root = join(home, '.claude', 'projects');
  const sessionId = uuid(0x63000000, 1);
  const oldPath = await writeTranscript(root, 'old', sessionId, false);
  const record = jsonLine({
    type: 'assistant', sessionId, timestamp: '2026-12-10T12:01:00.000Z', uuid: 'after-startup',
    message: { id: 'after-startup', role: 'assistant', model: 'claude-sonnet-4', stop_reason: null,
      usage: { input_tokens: 43, output_tokens: 7 }, content: [{ type: 'text', text: 'Synthetic.' }] },
  });
  await appendFile(oldPath, record.slice(0, 80));
  const old = new Date(Date.now() - 7_200_000);
  await utimes(oldPath, old, old);
  const live = await writeTranscript(root, 'live', uuid(0x63000000, 2), true);
  const adapter = createClaudeCodeAdapter({ homeDir: home, maxTailers: 1, discoveryIntervalMs: 0 });
  try {
    await adapter.connect(makeConnection({ startedAt: BOUNDARY }).options);
    expect(adapter.hotPaths()).toEqual([live]);
    await appendFile(oldPath, record.slice(80));
    await delay(300);
    const events = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(events.map((event) => [event.runtimeSessionId, event.payload.inputTokens]))
      .toEqual([['claude-code:conn-test:' + sessionId, 43]]);
  } finally {
    await adapter.disconnect();
  }
}, 15_000);
