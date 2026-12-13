import { appendFile, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import { ClaudeCodeAdapter, createClaudeCodeAdapter } from '../../src/adapters/claude-code/index.js';
import { EventBus } from '../../src/events/EventBus.js';
import { Projection } from '../../src/state/Projection.js';
import { cleanupTempDirs, ensureFile, eventsOfType, FIXTURES, jsonLine, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const SESSION_ID = '11111111-1111-1111-1111-111111111111';
const RUNTIME_ID = `claude-code:conn-test:${SESSION_ID}`;
const BOUNDARY = '2026-11-28T09:00:00.000Z';
const fixturePath = 'claude-code/project-alpha/session.jsonl';

async function fixtureText(): Promise<string> {
  return readFile(join(FIXTURES, fixturePath), 'utf8');
}

async function emptyTranscript(home: string): Promise<string> {
  const file = join(home, '.claude', 'projects', 'project-alpha', 'session.jsonl');
  await mkdir(join(home, '.claude', 'projects', 'project-alpha'), { recursive: true });
  await ensureFile(file);
  return file;
}

function assistantLine(id: string, inputTokens: number, outputTokens: number, timestamp: string): Record<string, unknown> {
  return {
    type: 'assistant',
    sessionId: SESSION_ID,
    cwd: 'C:\\dev\\demo-project',
    timestamp,
    uuid: `uuid-${id}`,
    isSidechain: false,
    version: '2.1.330',
    message: {
      id,
      role: 'assistant',
      model: 'claude-sonnet-4',
      content: [{ type: 'text', text: `Synthetic ${id}` }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      stop_reason: 'end_turn',
    },
  };
}

describe('ClaudeCodeAdapter', () => {
  it('projects the latest custom title and CLI and desktop plan text with capture on', async () => {
    const home = await makeHome('claude-tasks');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const projection = new Projection();
    projection.reset(options.workSessionId);
    const bus = new EventBus(() => true, (event) => projection.apply(event));
    const timestamp = '2026-11-28T09:05:00.000Z';
    const poll = async (records: unknown[]) => {
      await appendFile(file, records.map(jsonLine).join(''), 'utf8');
      const events = await adapter.collect();
      for (const event of events) expect(bus.enqueue(event)).toBe('queued');
      bus.flush();
      expect(JSON.stringify(events)).not.toContain('private transcript text');
      return events;
    };
    const tool = (id: string, name: string, input: unknown) => ({
      type: 'assistant', sessionId: SESSION_ID, timestamp,
      message: { id: `msg-${id}`, content: [
        { type: 'text', text: 'private transcript text' },
        { type: 'tool_use', id, name, input },
      ] },
    });
    const customTitle = (title: string) => ({ type: 'custom-title', sessionId: SESSION_ID, customTitle: title });
    const task = () => projection.snapshot(null, []).tasks[0];

    await adapter.connect(options);
    await poll([
      { type: 'user', sessionId: SESSION_ID, timestamp, message: { content: 'private transcript text' } },
      tool('cli', 'TodoWrite', { todos: [
        { content: 'Inspect fixtures', status: 'completed', activeForm: 'private transcript text' },
        { content: 'Write regression test', status: 'in_progress' },
      ] }),
    ]);
    expect(task()).toMatchObject({
      title: 'Claude Code', status: 'active', stage: 'Write regression test',
      milestones: [{ label: 'Inspect fixtures', completedAt: timestamp }, { label: 'Write regression test' }],
    });

    const title = 'Build dashboard features '.repeat(10).trim();
    const titleEvents = await poll([customTitle('Old title'), customTitle(title), customTitle(title)]);
    expect(eventsOfType(titleEvents, 'task.assigned')).toHaveLength(0);
    expect(eventsOfType(titleEvents, 'task.started')).toHaveLength(0);
    expect(eventsOfType(titleEvents, 'task.updated')).toHaveLength(2);
    expect(eventsOfType(titleEvents, 'agent.status')).toMatchObject([
      { sourceTimestamp: timestamp, payload: { statusProvenance: { quality: 'derived' } } },
      { sourceTimestamp: timestamp, payload: { statusProvenance: { quality: 'derived' } } },
    ]);
    expect(task()).toMatchObject({
      id: `task:${RUNTIME_ID}`, ownerAgentId: RUNTIME_ID, title: title.slice(0, 200).trimEnd(),
      status: 'active', stage: 'Write regression test',
      milestones: [{ label: 'Inspect fixtures', completedAt: timestamp }, { label: 'Write regression test' }],
    });
    expect(projection.agentList()).toMatchObject([{
      name: `Claude Code · ${title.slice(0, 59)}…`, taskId: `task:${RUNTIME_ID}`, status: 'active',
    }]);

    const desktop = 'mcp__ccd_turn__update_plan';
    const label = '項'.repeat(205);
    await poll([tool('desktop', desktop, { items: [
      { content: 'One', status: 'in_progress' }, { content: 'Two', status: 'pending' },
      { content: 'Three', status: 'pending' }, { content: 'Four', status: 'pending' },
      { content: label, status: 'pending' },
    ] })]);
    const advance = tool('advance', desktop, { advance: true });
    await poll([advance, advance]);
    expect(task()).toMatchObject({
      stage: 'Two',
      milestones: [{ label: 'One', completedAt: timestamp }, { label: 'Two' }, { label: 'Three' },
        { label: 'Four' }, { label: label.slice(0, 200) }],
    });

    await poll([tool('move', desktop, { done: [2, 3], start: 4 })]);
    expect(task()).toMatchObject({ stage: 'Four' });
    const done = await poll([tool('done', desktop, { items: [
      ...Array.from({ length: 5 }, (_, index) => ({
        content: `${index}${'項'.repeat(199)}`, status: 'completed',
      })),
      { content: { invalid: true }, status: 'pending' },
    ] })]);
    expect(eventsOfType(done, 'task.completed')).toHaveLength(1);
    expect(task()).toMatchObject({ status: 'completed' });
    expect(task()?.stage).toBeUndefined();
    expect(task()?.milestones?.every((item) => item.completedAt === timestamp)).toBe(true);
    expect(task()?.milestones).toHaveLength(5);
    expect(task()?.milestones?.every((item) => item.label.length === 200)).toBe(true);
    expect(bus.statsSnapshot().truncated).toBe(0);

    const renamed = await poll([customTitle('Follow-up work')]);
    const newTask = eventsOfType(renamed, 'task.started')[0];
    expect(eventsOfType(renamed, 'task.assigned')).toHaveLength(1);
    expect(newTask).toMatchObject({ payload: { title: 'Follow-up work', milestones: [] } });
    expect(newTask?.taskId).not.toBe(task()?.id);
    expect(projection.agentList()[0]?.taskId).toBe(newTask?.taskId);
    expect(projection.snapshot(null, []).tasks.find((item) => item.id === newTask?.taskId))
      .toMatchObject({ title: 'Follow-up work', status: 'active', milestones: [] });
    await adapter.disconnect();
  });

  it('rejects undated titles before an in-boundary observation and after a transcript reseed', async () => {
    const home = await makeHome('claude-title-boundary');
    const directory = join(home, '.claude', 'projects', 'project-alpha');
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'session.jsonl');
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const title = (customTitle: string) => jsonLine({ type: 'custom-title', sessionId: SESSION_ID, customTitle });
    const observation = (id: string, minute: string) => jsonLine(assistantLine(id, 1, 1, `2026-11-28T09:${minute}:00.000Z`));
    await writeFile(file, title('Before boundary') + observation('live', '01') + title('Current title'), 'utf8');
    const first = await adapter.collect();
    expect(eventsOfType(first, 'task.started')).toMatchObject([{ payload: { title: 'Current title' } }]);
    expect(JSON.stringify(first)).not.toContain('Before boundary');
    await writeFile(file, title('Replay'), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'task.updated')).toEqual([]);
    await appendFile(file, observation('live', '01') + title('Replayed same observation'), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'task.updated')).toEqual([]);
    await appendFile(file, observation('next', '02') + title('New title'), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'task.updated')).toMatchObject([{ payload: { title: 'New title' } }]);
    await adapter.disconnect();
  });

  it('reports the task lifecycle without title or plan text with capture off', async () => {
    const home = await makeHome('claude-private-task');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const tool = (id: string, name: string, input: unknown) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:00.000Z',
      message: {
        id: `msg-${id}`,
        model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id, name, input }],
      },
    });
    await appendFile(file, [
      tool('cli', 'TodoWrite', { todos: [{ content: 'Private CLI step', status: 'in_progress' }] }),
      { type: 'custom-title', sessionId: SESSION_ID, customTitle: 'Private task title' },
      tool('desktop', 'mcp__ccd_turn__update_plan', { items: [{ content: 'Private desktop step', status: 'in_progress' }] }),
      tool('advance', 'mcp__ccd_turn__update_plan', { advance: true }),
    ].map(jsonLine).join(''), 'utf8');
    const events = await adapter.collect();
    const agents = [...eventsOfType(events, 'agent.started'), ...eventsOfType(events, 'agent.status')];
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.map((event) => event.payload.name)).toEqual(agents.map(() => `Claude Code ${SESSION_ID.slice(-12)}`));
    const taskEvents = events.filter((event) => event.type.startsWith('task.'));
    expect(taskEvents.map((event) => event.type))
      .toEqual(['task.assigned', 'task.started', 'task.updated', 'task.updated', 'task.completed']);
    expect(taskEvents.map((event) => event.payload)).toEqual(taskEvents.map(() => ({ title: 'Task', ownerAgentId: RUNTIME_ID })));
    expect(JSON.stringify(events)).not.toMatch(/Private task title|Private CLI step|Private desktop step/);
    await adapter.disconnect();
  });

  it('counts streamed duplicate message usage once and maps tools', async () => {
    const home = await makeHome('claude');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });

    await adapter.connect(options);
    await writeFile(file, await fixtureText(), 'utf8');
    const events = await adapter.collect();

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(2);
    expect(usage.filter((event) => event.payload.usageKey === `claude-code:${SESSION_ID}:msg-synthetic-1`)).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta', inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 1,
    });

    expect(eventsOfType(events, 'metric.context')).toHaveLength(2);
    expect(eventsOfType(events, 'agent.started')).toHaveLength(1);
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(2);

    const started = eventsOfType(events, 'tool.started');
    const completed = eventsOfType(events, 'tool.completed');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ tool: 'Read', invocationId: 'toolu-synthetic-1' });
    expect(completed).toHaveLength(1);
    expect(completed[0]?.payload).toMatchObject({ invocationId: 'toolu-synthetic-1' });
    expect(completed[0]?.payload.durationMs).toBe(3000);

    for (const event of events) expect(event.containsSensitiveContent).toBe(false);

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.projectId).toBeDefined();
    expect(sessions[0]?.lastObservedAt).toBe('2026-11-28T10:00:12.000Z');

    const totals = await adapter.getUsage(RUNTIME_ID);
    expect(totals).toMatchObject({
      usageMode: 'cumulative', inputTokens: 22, outputTokens: 13, cacheReadTokens: 8, cacheWriteTokens: 2, reasoningTokens: 1,
    });
    expect(adapter.getCapabilities()).toMatchObject({
      sessions: true, tokenTotals: true, toolCalls: true, subagents: true, messageContents: true,
      contextCapacity: false, quota: false, costs: false,
    });
  });

  it('T13 never ingests pre-boundary lines and seeds existing files at EOF', async () => {
    const home = await makeHome('claude-boundary');
    const file = join(home, '.claude', 'projects', 'project-alpha', 'session.jsonl');
    await mkdir(join(home, '.claude', 'projects', 'project-alpha'), { recursive: true });
    await writeFile(file, await fixtureText(), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(assistantLine('msg-old', 1, 1, '2026-11-28T08:00:00.000Z')), 'utf8');
    expect(await adapter.collect()).toHaveLength(0);

    await appendFile(file, jsonLine(assistantLine('msg-new', 7, 4, '2026-11-28T10:30:00.000Z')), 'utf8');
    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toBe(`claude-code:${SESSION_ID}:msg-new`);
    expect(adapter.getDiagnostics().outOfBoundaryLines).toBeGreaterThan(0);
  });

  it('T2 reseeds after truncation without double-counting usage and survives malformed lines', async () => {
    const home = await makeHome('claude-truncate');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const first = assistantLine('msg-t1', 10, 5, '2026-11-28T10:00:00.000Z');
    const second = assistantLine('msg-t2', 20, 6, '2026-11-28T10:00:01.000Z');
    await appendFile(file, jsonLine(first) + jsonLine(second), 'utf8');
    const initial = await adapter.collect();
    expect(eventsOfType(initial, 'metric.usage')).toHaveLength(2);

    await writeFile(file, jsonLine(first), 'utf8');
    const afterTruncation = await adapter.collect();
    expect(eventsOfType(afterTruncation, 'metric.usage')).toHaveLength(0);

    await appendFile(file, '{ this is not json\n', 'utf8');
    await expect(adapter.collect()).resolves.toHaveLength(0);

    const third = assistantLine('msg-t3', 30, 7, '2026-11-28T10:00:02.000Z');
    await appendFile(file, jsonLine(third), 'utf8');
    const resumed = await adapter.collect();
    const usage = eventsOfType(resumed, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toBe(`claude-code:${SESSION_ID}:msg-t3`);

    const totals = await adapter.getUsage(RUNTIME_ID);
    expect(totals).toMatchObject({ inputTokens: 60, outputTokens: 18 });
  });

  it('links subagent transcripts to the parent agent and completes the child independently', async () => {
    const home = await makeHome('claude-subagent');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    const subagentDir = join(projectDir, SESSION_ID, 'subagents');
    await mkdir(subagentDir, { recursive: true });
    const mainFile = join(projectDir, 'session.jsonl');
    const agentKey = 'agent-a1d372be4cc5afd89';
    const childFile = join(subagentDir, `${agentKey}.jsonl`);
    const metaFile = join(subagentDir, `${agentKey}.meta.json`);
    await writeFile(mainFile, '', 'utf8');
    await writeFile(childFile, '', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const parentToolUseId = 'toolu_01QepsdccSmDMGNrhwbi9xXH';
    const parentTimestamp = '2026-11-28T09:05:00.000Z';
    const childTimestamp = '2026-11-28T09:06:00.000Z';
    const description = 'Sonnet: design pass';
    const childId = `claude-code:conn-test:${SESSION_ID}:sub:${agentKey}`;
    await writeFile(metaFile, JSON.stringify({
      agentType: 'general-purpose', description, toolUseId: parentToolUseId, spawnDepth: 1, finished: false,
    }), 'utf8');
    await appendFile(mainFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      cwd: 'C:\\dev\\demo-project',
      timestamp: parentTimestamp,
      message: {
        id: 'msg-parent',
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id: parentToolUseId, name: 'Task', input: { description, run_in_background: true } }],
      },
    }), 'utf8');
    await appendFile(childFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      agentId: 'a1d372be4cc5afd89',
      isSidechain: true,
      cwd: 'C:\\dev\\demo-project',
      timestamp: childTimestamp,
      message: { id: 'msg-child', role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'synthetic' }] },
    }), 'utf8');

    const events = await adapter.collect();
    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(2);
    const childStart = started.find((event) => event.agentId === childId);
    expect(childStart).toMatchObject({
      agentId: childId,
      parentAgentId: RUNTIME_ID,
      correlationId: `claude-code:${SESSION_ID}:${parentToolUseId}`,
      payload: { name: `Claude Code · ${description}`, status: 'active' },
    });
    const toolStart = eventsOfType(events, 'tool.started').find((event) => event.payload.invocationId === parentToolUseId);
    expect(toolStart?.correlationId).toBe(childStart?.correlationId);
    expect(eventsOfType(events, 'agent.stopped')).toHaveLength(0);

    await writeFile(metaFile, JSON.stringify({
      agentType: 'general-purpose', description, toolUseId: parentToolUseId, spawnDepth: 1, finished: true,
      finishedAt: '2026-11-28T09:07:00.000Z',
    }), 'utf8');
    const finished = await adapter.collect();
    const stopped = eventsOfType(finished, 'agent.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      agentId: childId,
      parentAgentId: RUNTIME_ID,
      correlationId: `claude-code:${SESSION_ID}:${parentToolUseId}`,
      payload: { name: `Claude Code · ${description}`, status: 'completed' },
    });
    expect(stopped.some((event) => event.agentId === RUNTIME_ID)).toBe(false);

    const sessions = await adapter.listSessions();
    expect(sessions.map((session) => session.sourceSessionId)).toEqual([SESSION_ID, SESSION_ID]);
    await adapter.disconnect();
  });

  it('keeps subagent labels opaque without capture and links embedded sidechain records', async () => {
    const home = await makeHome('claude-sidechain');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    const subagentDir = join(projectDir, SESSION_ID, 'subagents');
    await mkdir(subagentDir, { recursive: true });
    const mainFile = join(projectDir, 'session.jsonl');
    const agentKey = 'agent-a1d372be4cc5afd89';
    const childFile = join(subagentDir, `${agentKey}.jsonl`);
    await writeFile(mainFile, '', 'utf8');
    await writeFile(childFile, '', 'utf8');
    await writeFile(join(subagentDir, `${agentKey}.meta.json`), JSON.stringify({
      description: 'Private team member name', toolUseId: 'toolu-private', finished: false,
    }), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const timestamp = '2026-11-28T09:10:00.000Z';
    const sidechainAgentId = 'b1d372be4cc5afd89';
    await appendFile(mainFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      agentId: sidechainAgentId,
      isSidechain: true,
      timestamp,
      message: { id: 'msg-sidechain', role: 'assistant', content: [{ type: 'text', text: 'synthetic' }] },
    }), 'utf8');
    await appendFile(childFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      agentId: 'a1d372be4cc5afd89',
      isSidechain: true,
      timestamp,
      message: { id: 'msg-child', role: 'assistant', content: [{ type: 'text', text: 'synthetic' }] },
    }), 'utf8');

    const events = await adapter.collect();
    expect(JSON.stringify(events)).not.toContain('Private team member name');
    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(2);
    expect(started.find((event) => event.agentId === `claude-code:conn-test:${SESSION_ID}:sub:${agentKey}`)).toMatchObject({
      parentAgentId: RUNTIME_ID,
      payload: { name: `Claude Code subagent ${agentKey.slice(-12)}` },
    });
    expect(started.find((event) => event.agentId === `claude-code:conn-test:${SESSION_ID}:side:${sidechainAgentId}`)).toMatchObject({
      parentAgentId: RUNTIME_ID,
    });
    expect(eventsOfType(events, 'agent.stopped')).toHaveLength(0);
    await adapter.disconnect();
  });

  it('links embedded sidechain rows to the parent Task tool_use', async () => {
    const home = await makeHome('claude-sidechain-spawn');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    await mkdir(projectDir, { recursive: true });
    const mainFile = join(projectDir, 'session.jsonl');
    await writeFile(mainFile, '', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const parentToolUseId = 'toolu-sidechain-parent';
    const parentUuid = 'asst-spawn-parent';
    const sidechainAgentId = 'c1d372be4cc5afd89';
    const timestamp = '2026-11-28T09:20:00.000Z';
    await appendFile(mainFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      uuid: parentUuid,
      cwd: 'C:\\dev\\demo-project',
      timestamp,
      message: {
        id: 'msg-spawn-parent',
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id: parentToolUseId, name: 'Task', input: { description: 'Child work' } }],
      },
    }), 'utf8');
    await appendFile(mainFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      agentId: sidechainAgentId,
      isSidechain: true,
      parentUuid,
      timestamp: '2026-11-28T09:21:00.000Z',
      message: { id: 'msg-sidechain-child', role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'synthetic' }] },
    }), 'utf8');

    const events = await adapter.collect();
    const childId = `claude-code:conn-test:${SESSION_ID}:side:${sidechainAgentId}`;
    const childStart = eventsOfType(events, 'agent.started').find((event) => event.agentId === childId);
    expect(childStart).toMatchObject({
      parentAgentId: RUNTIME_ID,
      correlationId: `claude-code:${SESSION_ID}:${parentToolUseId}`,
    });
    const toolStart = eventsOfType(events, 'tool.started').find((event) => event.payload.invocationId === parentToolUseId);
    expect(toolStart?.correlationId).toBe(childStart?.correlationId);
    await adapter.disconnect();
  });

  it('leaves sidechain children unlinked when one assistant record has several Task calls', async () => {
    const home = await makeHome('claude-fanout');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    await mkdir(projectDir, { recursive: true });
    const mainFile = join(projectDir, 'session.jsonl');
    await writeFile(mainFile, '', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const parentUuid = 'asst-fanout-parent';
    await appendFile(mainFile, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      uuid: parentUuid,
      cwd: 'C:\\dev\\demo-project',
      timestamp: '2026-11-28T09:40:00.000Z',
      message: {
        id: 'msg-fanout',
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'tool_use', id: 'toolu-fanout-a', name: 'Task', input: { description: 'First worker' } },
          { type: 'tool_use', id: 'toolu-fanout-b', name: 'Task', input: { description: 'Second worker' } },
        ],
      },
    }), 'utf8');
    const child = (agentId: string, id: string) => jsonLine({
      type: 'assistant', sessionId: SESSION_ID, agentId, isSidechain: true, parentUuid,
      timestamp: '2026-11-28T09:41:00.000Z',
      message: { id, role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'synthetic' }] },
    });
    await appendFile(mainFile, child('e1d372be4cc5afd89', 'msg-fanout-a') + child('e2d372be4cc5afd89', 'msg-fanout-b'), 'utf8');

    const events = await adapter.collect();
    const children = eventsOfType(events, 'agent.started').filter((event) => event.parentAgentId === RUNTIME_ID);
    expect(children).toHaveLength(2);
    expect(children.every((event) => event.correlationId === undefined)).toBe(true);
    expect(eventsOfType(events, 'tool.started').map((event) => event.payload.invocationId))
      .toEqual(['toolu-fanout-a', 'toolu-fanout-b']);
    await adapter.disconnect();
  });

  it('completes an embedded sidechain child from the parent Task tool_result without metadata', async () => {
    const home = await makeHome('claude-toolresult-complete');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    await mkdir(projectDir, { recursive: true });
    const mainFile = join(projectDir, 'session.jsonl');
    await writeFile(mainFile, '', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const parentUuid = 'asst-result-parent';
    const toolUseId = 'toolu-result-parent';
    const childAgentId = 'f1d372be4cc5afd89';
    await appendFile(mainFile, [
      {
        type: 'assistant', sessionId: SESSION_ID, uuid: parentUuid, cwd: 'C:\\dev\\demo-project',
        timestamp: '2026-11-28T09:50:00.000Z',
        message: {
          id: 'msg-result-parent', role: 'assistant', model: 'claude-sonnet-4',
          content: [{ type: 'tool_use', id: toolUseId, name: 'Task', input: { description: 'Child work' } }],
        },
      },
      {
        type: 'assistant', sessionId: SESSION_ID, uuid: 'asst-result-child', agentId: childAgentId,
        isSidechain: true, parentUuid, timestamp: '2026-11-28T09:51:00.000Z',
        message: { id: 'msg-result-child', role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'synthetic' }] },
      },
      {
        type: 'user', sessionId: SESSION_ID, timestamp: '2026-11-28T09:52:00.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'synthetic' }] },
      },
    ].map(jsonLine).join(''), 'utf8');

    const events = await adapter.collect();
    const childId = `claude-code:conn-test:${SESSION_ID}:side:${childAgentId}`;
    const childStart = eventsOfType(events, 'agent.started').find((event) => event.agentId === childId);
    expect(childStart).toMatchObject({
      parentAgentId: RUNTIME_ID,
      correlationId: `claude-code:${SESSION_ID}:${toolUseId}`,
    });
    expect(eventsOfType(events, 'agent.stopped')).toMatchObject([{
      agentId: childId,
      parentAgentId: RUNTIME_ID,
      correlationId: `claude-code:${SESSION_ID}:${toolUseId}`,
      payload: { status: 'completed' },
    }]);
    expect(eventsOfType(events, 'tool.completed').some((event) => event.payload.invocationId === toolUseId)).toBe(true);
    await adapter.disconnect();
  });

  it('re-reads subagent metadata when a rewrite keeps the same size and mtime', async () => {
    const home = await makeHome('claude-meta-cache');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    const subagentDir = join(projectDir, SESSION_ID, 'subagents');
    await mkdir(subagentDir, { recursive: true });
    const agentKey = 'agent-cafe00000000001';
    const childFile = join(subagentDir, `${agentKey}.jsonl`);
    const metaFile = join(subagentDir, `${agentKey}.meta.json`);
    await writeFile(childFile, '', 'utf8');

    const first = JSON.stringify({ toolUseId: 'toolu-cache', description: 'same', finished: false, pad: '' });
    const second = JSON.stringify({ toolUseId: 'toolu-cache', description: 'same', finished: true, pad: 'x' });
    expect(Buffer.byteLength(second)).toBe(Buffer.byteLength(first));

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await writeFile(metaFile, first, 'utf8');
    const fixed = new Date('2026-11-28T08:00:00.000Z');
    await utimes(metaFile, fixed, fixed);
    await adapter.connect(options);
    await appendFile(childFile, jsonLine({
      type: 'assistant', sessionId: SESSION_ID, agentId: agentKey.slice('agent-'.length), isSidechain: true,
      timestamp: '2026-11-28T10:00:00.000Z',
      message: { id: 'msg-meta-cache', role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'synthetic' }] },
    }), 'utf8');

    const started = await adapter.collect();
    expect(eventsOfType(started, 'agent.stopped')).toHaveLength(0);

    await writeFile(metaFile, second, 'utf8');
    await utimes(metaFile, fixed, fixed);
    const finished = await adapter.collect();
    expect(eventsOfType(finished, 'agent.stopped')).toMatchObject([{
      agentId: `claude-code:conn-test:${SESSION_ID}:sub:${agentKey}`,
      parentAgentId: RUNTIME_ID,
      payload: { status: 'completed' },
    }]);
    await adapter.disconnect();
  });

  it('labels team members from transcript spawn names with capture on', async () => {
    const home = await makeHome('claude-team-labels');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    await mkdir(projectDir, { recursive: true });
    const mainFile = join(projectDir, 'session.jsonl');
    await writeFile(mainFile, '', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const spawn = (uuid: string, toolUseId: string, input: unknown, minute: string) => jsonLine({
      type: 'assistant', sessionId: SESSION_ID, uuid, cwd: 'C:\\dev\\demo-project',
      timestamp: `2026-11-28T09:${minute}:00.000Z`,
      message: {
        id: `msg-${uuid}`, role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id: toolUseId, name: 'Task', input }],
      },
    });
    const child = (agentId: string, parentUuid: string, minute: string) => jsonLine({
      type: 'assistant', sessionId: SESSION_ID, agentId, isSidechain: true, parentUuid,
      timestamp: `2026-11-28T09:${minute}:00.000Z`,
      message: { id: `msg-${agentId}`, role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'synthetic' }] },
    });
    await appendFile(mainFile,
      spawn('asst-team-reviewer', 'toolu-team-reviewer', { description: 'Team reviewer', subagent_type: 'reviewer' }, '55')
      + child('a1d372be4cc5afd89', 'asst-team-reviewer', '56')
      + spawn('asst-team-research', 'toolu-team-research', { subagent_type: 'researcher' }, '57')
      + child('a2d372be4cc5afd89', 'asst-team-research', '58'), 'utf8');

    const events = await adapter.collect();
    const names = eventsOfType(events, 'agent.started')
      .filter((event) => event.parentAgentId === RUNTIME_ID)
      .map((event) => event.payload.name);
    expect(names).toEqual(['Claude Code · Team reviewer', 'Claude Code · researcher']);
    await adapter.disconnect();
  });

  it('does not revive a completed subagent when a later model status arrives', async () => {
    const home = await makeHome('claude-subagent-revival');
    const projectDir = join(home, '.claude', 'projects', 'project-alpha');
    const subagentDir = join(projectDir, SESSION_ID, 'subagents');
    await mkdir(subagentDir, { recursive: true });
    const agentKey = 'agent-d1d372be4cc5afd89';
    const childFile = join(subagentDir, `${agentKey}.jsonl`);
    const metaFile = join(subagentDir, `${agentKey}.meta.json`);
    await writeFile(childFile, '', 'utf8');
    await writeFile(metaFile, JSON.stringify({ toolUseId: 'toolu-done', finished: true }), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: false });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const childId = `claude-code:conn-test:${SESSION_ID}:sub:${agentKey}`;
    const child = (model: string, id: string, timestamp: string) => jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      agentId: 'd1d372be4cc5afd89',
      isSidechain: true,
      timestamp,
      message: { id, role: 'assistant', model, content: [{ type: 'text', text: 'synthetic' }] },
    });
    await appendFile(childFile, child('claude-sonnet-4', 'msg-done', '2026-11-28T09:30:00.000Z'), 'utf8');
    const first = await adapter.collect();
    expect(eventsOfType(first, 'agent.stopped')).toMatchObject([{ agentId: childId }]);

    await appendFile(childFile, child('claude-opus-4', 'msg-after', '2026-11-28T09:31:00.000Z'), 'utf8');
    const after = await adapter.collect();
    expect(eventsOfType(after, 'agent.status').some((event) => event.agentId === childId)).toBe(false);
    expect(eventsOfType(after, 'agent.stopped')).toHaveLength(0);
    await adapter.disconnect();
  });

  it('keeps prompt/response text only in the opt-in bounded buffer', async () => {
    const home = await makeHome('claude-content');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await writeFile(file, await fixtureText(), 'utf8');
    await adapter.collect();

    const page = await adapter.getMessageHistory(RUNTIME_ID, null, 50);
    expect(page.availability).toBe('available');
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response', 'response']);
    expect(page.messages[0]?.text).toContain('Synthetic prompt');
    expect(page.messages[1]?.text).toContain('Synthetic answer part one');

    const disabledHome = await makeHome('claude-no-content');
    const disabledFile = await emptyTranscript(disabledHome);
    const disabled = makeConnection({ startedAt: BOUNDARY });
    const capturedOff: ClaudeCodeAdapter = createClaudeCodeAdapter({ homeDir: disabledHome, discoveryIntervalMs: 0 });
    await capturedOff.connect(disabled.options);
    await writeFile(disabledFile, await fixtureText(), 'utf8');
    const events: readonly AdapterEvent[] = await capturedOff.collect();
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    const denied = await capturedOff.getMessageHistory(RUNTIME_ID, null, 50);
    expect(denied).toMatchObject({ messages: [], availability: 'capture_disabled' });
  });

  it('reports a plan without a custom title using a prompt-free session label', async () => {
    const home = await makeHome('claude-plan-no-title');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const timestamp = '2026-11-28T09:05:00.000Z';
    await appendFile(file, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: {
        id: 'msg-plan-no-title',
        content: [{
          type: 'tool_use',
          id: 'plan-no-title',
          name: 'TodoWrite',
          input: { todos: [
            { content: 'Inspect the source', status: 'in_progress' },
            { content: 'Apply the fix', status: 'pending' },
          ] },
        }],
      },
    }), 'utf8');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'task.assigned')).toMatchObject([
      { taskId: `task:${RUNTIME_ID}`, payload: { title: 'Claude Code', ownerAgentId: RUNTIME_ID } },
    ]);
    expect(eventsOfType(events, 'task.started')).toMatchObject([
      {
        payload: {
          title: 'Claude Code',
          stage: 'Inspect the source',
          milestones: [{ label: 'Inspect the source' }, { label: 'Apply the fix' }],
        },
      },
    ]);
    await adapter.disconnect();
  });

  it('maps native TaskCreate and TaskUpdate records to the shared plan contract', async () => {
    const home = await makeHome('claude-native-task');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, name: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'tu-create', 'TaskCreate', { subject: 'Created step' }, '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    const created = await adapter.collect();
    expect(eventsOfType(created, 'task.started')).toMatchObject([
      { payload: { milestones: [{ label: 'Created step' }] } },
    ]);

    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:01.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-create', content: 'ok' }] },
      toolUseResult: { task: { id: 'task-777', subject: 'Created step' } },
    }), 'utf8');
    await adapter.collect();

    await appendFile(file, jsonLine(toolLine(
      'tu-update', 'TaskUpdate', { taskId: 'task-777', status: 'completed' }, '2026-11-28T09:05:02.000Z',
    )), 'utf8');
    const updated = await adapter.collect();
    expect(eventsOfType(updated, 'task.completed')).toMatchObject([
      { payload: { milestones: [{ label: 'Created step', completedAt: '2026-11-28T09:05:02.000Z' }] } },
    ]);
    await adapter.disconnect();
  });

  it('merges a TaskUpdate for an unknown id into a TodoWrite plan instead of replacing it', async () => {
    const home = await makeHome('claude-native-merge');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, name: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'todo-list', 'TodoWrite',
      { todos: [{ content: 'Step A', status: 'pending' }, { content: 'Step B', status: 'pending' }] },
      '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    await adapter.collect();

    await appendFile(file, jsonLine(toolLine(
      'native-update', 'TaskUpdate',
      { taskId: '1', subject: 'Step C', status: 'completed' },
      '2026-11-28T09:05:02.000Z',
    )), 'utf8');
    const events = await adapter.collect();

    expect(eventsOfType(events, 'task.completed')).toHaveLength(0);
    const taskEvents = events.filter((event) => event.type.startsWith('task.'));
    expect(taskEvents.at(-1)?.payload).toMatchObject({
      milestones: [
        { label: 'Step A' },
        { label: 'Step B' },
        { label: 'Step C', completedAt: '2026-11-28T09:05:02.000Z' },
      ],
    });
    await adapter.disconnect();
  });

  it('does not declare completion for a truncated TaskList snapshot', async () => {
    const home = await makeHome('claude-tasklist-truncated');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:00.000Z',
      message: { id: 'msg-task-list', content: [{ type: 'tool_use', id: 'tu-list', name: 'TaskList', input: {} }] },
    }), 'utf8');
    await adapter.collect();

    const tasks = Array.from({ length: 60 }, (_, index) => ({
      id: String(index + 1), subject: `Task ${index}`, status: 'completed',
    }));
    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:01.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-list', content: 'ok' }] },
      toolUseResult: tasks,
    }), 'utf8');
    const events = await adapter.collect();

    expect(eventsOfType(events, 'task.completed')).toHaveLength(0);
    await adapter.disconnect();
  });

  it('ignores a task-shaped result array from an unrelated tool', async () => {
    const home = await makeHome('claude-unrelated-array');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, name: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'todo-list', 'TodoWrite',
      { todos: [{ content: 'Real step', status: 'pending' }] },
      '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine(toolLine(
      'tickets-list', 'mcp__tickets__list', {}, '2026-11-28T09:05:01.000Z',
    )), 'utf8');
    await adapter.collect();

    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:02.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tickets-list', content: 'ok' }] },
      toolUseResult: [{ id: 't1', subject: 'Ticket one', status: 'completed' }],
    }), 'utf8');
    const events = await adapter.collect();

    expect(eventsOfType(events, 'task.completed')).toHaveLength(0);
    expect(eventsOfType(events, 'task.updated')).toHaveLength(0);
    await adapter.disconnect();
  });

  it('keeps a truncated TaskList snapshot truncated across later native task ops', async () => {
    const home = await makeHome('claude-tasklist-sticky');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    await appendFile(file, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:00.000Z',
      message: { id: 'msg-task-list', content: [{ type: 'tool_use', id: 'tu-list', name: 'TaskList', input: {} }] },
    }), 'utf8');
    await adapter.collect();

    const tasks = Array.from({ length: 60 }, (_, index) => ({
      id: String(index + 1), subject: `Task ${index}`, status: 'completed',
    }));
    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:01.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-list', content: 'ok' }] },
      toolUseResult: tasks,
    }), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'task.completed')).toHaveLength(0);

    // Task 51 is one of the truncated-away items; completing it must not turn
    // "50 known completed + unknown remainder" into a completed task.
    await appendFile(file, jsonLine({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:02.000Z',
      message: {
        id: 'msg-update-51',
        content: [{ type: 'tool_use', id: 'tu-update-51', name: 'TaskUpdate', input: { taskId: '51', subject: 'Task 50', status: 'completed' } }],
      },
    }), 'utf8');
    const updated = await adapter.collect();
    expect(eventsOfType(updated, 'task.completed')).toHaveLength(0);
    expect(eventsOfType(updated, 'task.updated')).toHaveLength(1);
    await adapter.disconnect();
  });

  it('applies an authoritative empty TaskList snapshot', async () => {
    const home = await makeHome('claude-tasklist-empty');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, name: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'todo-list', 'TodoWrite', { todos: [{ content: 'Stale step', status: 'in_progress' }] }, '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine(toolLine(
      'tu-list', 'TaskList', {}, '2026-11-28T09:05:01.000Z',
    )), 'utf8');
    await adapter.collect();

    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:02.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-list', content: 'ok' }] },
      toolUseResult: [],
    }), 'utf8');
    const events = await adapter.collect();

    expect(eventsOfType(events, 'task.completed')).toMatchObject([{ payload: { milestones: [] } }]);
    await adapter.disconnect();
  });

  it('reports completion when an untitled plan drops to empty', async () => {
    const home = await makeHome('claude-plan-empty-no-title');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name: 'TodoWrite', input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'plan-start', { todos: [{ content: 'Only step', status: 'in_progress' }] }, '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'task.started')).toHaveLength(1);

    await appendFile(file, jsonLine(toolLine('plan-clear', { todos: [] }, '2026-11-28T09:05:01.000Z')), 'utf8');
    const events = await adapter.collect();

    expect(eventsOfType(events, 'task.completed')).toMatchObject([{ payload: { milestones: [] } }]);
    await adapter.disconnect();
  });

  it('replaces a list-seeded plan with the authoritative TaskList snapshot', async () => {
    const home = await makeHome('claude-tasklist-replaces-seed');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, name: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'todo-list', 'TodoWrite',
      { todos: [{ content: 'Step A', status: 'pending' }, { content: 'Step B', status: 'pending' }] },
      '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine(toolLine(
      'tu-list', 'TaskList', {}, '2026-11-28T09:05:01.000Z',
    )), 'utf8');
    await adapter.collect();

    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:02.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-list', content: 'ok' }] },
      toolUseResult: [
        { id: '1', subject: 'Step A', status: 'completed' },
        { id: '2', subject: 'Step B', status: 'completed' },
      ],
    }), 'utf8');
    const events = await adapter.collect();

    const completed = eventsOfType(events, 'task.completed');
    expect(completed).toMatchObject([{
      payload: {
        milestones: [
          { label: 'Step A', completedAt: '2026-11-28T09:05:02.000Z' },
          { label: 'Step B', completedAt: '2026-11-28T09:05:02.000Z' },
        ],
      },
    }]);
    expect((completed[0]?.payload as { milestones?: unknown[] }).milestones).toHaveLength(2);
    await adapter.disconnect();
  });

  it('keeps native task nodes aligned when an advance plan update applies', async () => {
    const home = await makeHome('claude-native-advance-sync');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const toolLine = (id: string, name: string, input: unknown, timestamp: string) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp,
      message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
    });

    await appendFile(file, jsonLine(toolLine(
      'tu-create', 'TaskCreate', { subject: 'Step One' }, '2026-11-28T09:05:00.000Z',
    )), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine({
      type: 'user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-28T09:05:01.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-create', content: 'ok' }] },
      toolUseResult: { task: { id: '1', subject: 'Step One' } },
    }), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine(toolLine(
      'tu-start', 'TaskUpdate', { taskId: '1', status: 'in_progress' }, '2026-11-28T09:05:02.000Z',
    )), 'utf8');
    await adapter.collect();
    await appendFile(file, jsonLine(toolLine(
      'tu-advance', 'mcp__ccd_turn__update_plan', { advance: true }, '2026-11-28T09:05:03.000Z',
    )), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'task.completed')).toHaveLength(1);

    await appendFile(file, jsonLine(toolLine(
      'tu-create-two', 'TaskCreate', { subject: 'Step Two' }, '2026-11-28T09:05:04.000Z',
    )), 'utf8');
    const events = await adapter.collect();

    expect(eventsOfType(events, 'task.started')).toMatchObject([{
      payload: {
        milestones: [
          { label: 'Step One', completedAt: '2026-11-28T09:05:03.000Z' },
          { label: 'Step Two' },
        ],
      },
    }]);
    await adapter.disconnect();
  });

  it('caps native task nodes at the plan limit', async () => {
    const home = await makeHome('claude-native-cap');
    const file = await emptyTranscript(home);
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const records = Array.from({ length: 51 }, (_, index) => ({
      type: 'assistant',
      sessionId: SESSION_ID,
      timestamp: `2026-11-28T09:06:${String(index).padStart(2, '0')}.000Z`,
      message: { id: `msg-create-${index}`, content: [{ type: 'tool_use', id: `tu-create-${index}`, name: 'TaskCreate', input: { subject: `Task ${index}` } }] },
    }));
    await appendFile(file, records.map(jsonLine).join(''), 'utf8');
    const events = await adapter.collect();

    const taskEvents = events.filter((event) => event.type.startsWith('task.'));
    expect(taskEvents.at(-1)?.payload).toMatchObject({ milestones: expect.any(Array) });
    expect((taskEvents.at(-1)?.payload as { milestones?: unknown[] }).milestones).toHaveLength(50);
    const milestones = (taskEvents.at(-1)?.payload as { milestones?: Array<{ label: string }> }).milestones;
    expect(milestones?.[0]?.label).toBe('Task 0');
    expect(milestones?.at(-1)?.label).toBe('Task 49');
    expect(milestones?.map((milestone) => milestone.label))
      .toEqual(Array.from({ length: 50 }, (_, index) => `Task ${index}`));
    await adapter.disconnect();
  });
});
