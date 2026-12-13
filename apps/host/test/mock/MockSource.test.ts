import { describe, expect, it } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import { ManualClock } from '../../src/mock/clock.js';
import {
  DEFAULT_SCENARIO, MockSource, SCENARIO_ENV_VAR, listScenarios, resolveScenario,
} from '../../src/mock/MockSource.js';
import { collectNumbers, isStarted, startScenario } from './helpers.js';

const ALLOWED_WHEN_UNSUPPORTED = new Set<string>([
  'agent.started', 'agent.status', 'tool.started', 'tool.completed',
]);

/**
 * Manual clock whose wall time can jump without firing the timers that would have run
 * in the gap, modelling a host stall or PC suspend between two mock ticks.
 */
class StallClock extends ManualClock {
  private offsetMs = 0;

  override now(): number {
    return super.now() + this.offsetMs;
  }

  stall(ms: number): void {
    this.offsetMs += ms;
  }
}

describe('scenario selection', () => {
  it('exposes the demo scenarios and resolves config, environment and aliases', () => {
    expect(listScenarios()).toEqual(['solo', 'founder', 'swarm20', 'incident', 'swarm50', 'unsupported']);
    expect(DEFAULT_SCENARIO).toBe('founder');
    expect(resolveScenario(undefined)).toBe('founder');
    expect(resolveScenario(' Founder ')).toBe('founder');
    expect(resolveScenario('swarm20')).toBe('swarm20');
    expect(resolveScenario('incident')).toBe('incident');
    expect(resolveScenario('SWARM50')).toBe('swarm50');
    expect(resolveScenario('unsupported-telemetry')).toBe('unsupported');
    expect(resolveScenario('unknown-value')).toBe('founder');
    expect(SCENARIO_ENV_VAR).toBe('AIDASH_SCENARIO');

    const clock = new ManualClock();
    expect(new MockSource(undefined, { env: { AIDASH_SCENARIO: 'solo' }, clock }).scenario).toBe('solo');
    expect(new MockSource(undefined, { env: { AIDASH_SCENARIO: 'incident' }, clock }).scenario).toBe('incident');
    expect(new MockSource(undefined, { env: {}, clock }).scenario).toBe('founder');
    expect(new MockSource('founder', { env: { AIDASH_SCENARIO: 'solo' }, clock }).scenario).toBe('founder');
  });
});

describe('determinism', () => {
  it('replays the same first 500 events for the same seed', async () => {
    const first = await startScenario('founder', { seed: 4242 });
    const second = await startScenario('founder', { seed: 4242 });
    first.clock.advance(30_000);
    second.clock.advance(30_000);
    expect(first.events.length).toBeGreaterThan(500);
    expect(second.events.length).toBe(first.events.length);
    expect(JSON.stringify(first.events.slice(0, 500))).toBe(JSON.stringify(second.events.slice(0, 500)));
    await first.stop();
    await second.stop();
  });

  it('produces a different stream for a different seed', async () => {
    const first = await startScenario('solo', { seed: 1 });
    const second = await startScenario('solo', { seed: 2 });
    first.clock.advance(10_000);
    second.clock.advance(10_000);
    expect(JSON.stringify(first.events.slice(0, 40))).not.toBe(JSON.stringify(second.events.slice(0, 40)));
    await first.stop();
    await second.stop();
  });
});

describe('founder workflow', () => {
  it('builds the orchestration hierarchy with eight workers in distinct worktrees', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(2_000);
    const started = harness.events.filter(isStarted);
    expect(started).toHaveLength(11);

    const orchestrator = started.find((event) => event.payload.model === 'claude-opus-5-5');
    const reviewer = started.find((event) => event.payload.model === 'gpt-6.2-sol');
    const workers = started.filter((event) => event.payload.model === 'deepseek-v4.1-flash');
    expect(orchestrator?.source.integrationId).toBe('demo-claude-code');
    expect(orchestrator?.source.sourceSessionId).toBe('orchestrator');
    expect(reviewer?.source.integrationId).toBe('demo-codex');
    expect(workers).toHaveLength(8);

    const groupId = workers[0]?.parentAgentId;
    expect(groupId).toBeTruthy();
    const group = started.find((event) => event.agentId === groupId);
    expect(group?.source.integrationId).toBe('demo-opencode');
    expect(group?.parentAgentId).toBe(orchestrator?.agentId);
    expect(group?.agentId).not.toBe(orchestrator?.agentId);

    for (const worker of workers) {
      expect(worker.source.integrationId).toBe('demo-opencode');
      expect(worker.payload.provider).toBe('deepseek');
      expect(worker.parentAgentId).toBe(groupId);
      expect(worker.projectId).toBe('demo:founder:project:on-device-llm');
      expect(worker.worktreeId ?? '').toMatch(/^demo:founder:worktree:/);
      expect(worker.payload.role).toBe('Worker');
    }
    expect(new Set(workers.map((worker) => worker.worktreeId)).size).toBe(8);

    const branches = new Set<string | null>();
    for (const event of harness.events) {
      if (event.type === 'git.changed') branches.add(event.payload.branch);
    }
    expect(branches.size).toBe(8);
    for (const branch of branches) expect(branch ?? '').toMatch(/^demo\//);
    await harness.stop();
  });

  it('rejects a review, investigates it and reassigns the task', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(90_000);
    const rejectionIndex = harness.events.findIndex((event) => event.type === 'review.rejected');
    expect(rejectionIndex).toBeGreaterThanOrEqual(0);
    const rejection = harness.events[rejectionIndex];
    if (!rejection || rejection.type !== 'review.rejected') throw new Error('missing rejection');
    expect(rejection.payload.summary).toBeTruthy();
    expect(rejection.payload.escalationAgentId ?? '').toMatch(/^demo:/);
    const taskId = rejection.taskId;
    expect(taskId).toBeTruthy();

    const blockedIndex = harness.events.findIndex((event, index) =>
      index > rejectionIndex && event.type === 'task.blocked' && event.taskId === taskId);
    const investigatingIndex = harness.events.findIndex((event, index) =>
      index > rejectionIndex && event.type === 'task.updated' && event.taskId === taskId &&
      event.payload.stage === 'investigating');
    const reassignedIndex = harness.events.findIndex((event, index) =>
      index > investigatingIndex && event.type === 'task.assigned' && event.taskId === taskId);
    expect(blockedIndex).toBeGreaterThan(rejectionIndex);
    expect(investigatingIndex).toBeGreaterThan(blockedIndex);
    expect(reassignedIndex).toBeGreaterThan(investigatingIndex);

    const types = new Set(harness.events.map((event) => event.type));
    expect(types.has('task.assigned')).toBe(true);
    expect(types.has('task.started')).toBe(true);
    expect(types.has('review.requested')).toBe(true);
    expect(types.has('task.completed')).toBe(true);
    await harness.stop();
  });

  it('reports streaming timing, cumulative usage and context on the founder demo', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(45_000);

    const completed = harness.events.filter((event): event is AdapterEvent<'response.completed'> =>
      event.type === 'response.completed');
    expect(completed.length).toBeGreaterThan(0);
    for (const event of completed) {
      expect(event.payload.durationMs).toBeGreaterThan(0);
      expect(event.payload.chunkCount).toBeGreaterThan(0);
      expect(event.payload.messageId).toMatch(/^demo:/);
    }

    const contexts = harness.events.filter((event): event is AdapterEvent<'metric.context'> =>
      event.type === 'metric.context');
    const knownContext = contexts.find((event) => event.agentId?.endsWith(':orchestrator'));
    const unknownContext = contexts.find((event) => event.agentId?.includes(':worker-'));
    expect(knownContext?.payload.maxTokens).toBe(200000);
    expect(knownContext?.payload.usedTokens).toBeGreaterThan(0);
    expect(unknownContext?.payload.maxTokens).toBeNull();
    expect(unknownContext?.payload.usedTokens).toBeGreaterThan(0);

    const toolNames = new Set<string>();
    for (const event of harness.events) {
      if (event.type === 'tool.started' || event.type === 'tool.completed') {
        expect(['edit', 'bash', 'read', 'grep']).toContain(event.payload.tool);
        toolNames.add(event.payload.tool);
      }
    }
    expect(toolNames.size).toBeGreaterThan(1);
    expect(harness.events.some((event) => event.type === 'tool.failed')).toBe(true);

    const health = harness.events.filter((event): event is AdapterEvent<'adapter.health'> =>
      event.type === 'adapter.health');
    expect(health.filter((event) => event.payload.status === 'degraded')).toHaveLength(1);
    const degradedIndex = health.findIndex((event) => event.payload.status === 'degraded');
    expect(health.findIndex((event) => event.payload.status === 'healthy')).toBeGreaterThan(degradedIndex);
    expect(harness.source.getHealth().lastEventAt).not.toBeNull();
    await harness.stop();
  });
});

describe('swarm scenario', () => {
  it('runs twenty independent agents across four projects without a hierarchy', async () => {
    const harness = await startScenario('swarm20', { seed: 5 });
    harness.clock.advance(20_000);
    const started = harness.events.filter(isStarted);
    expect(started).toHaveLength(20);
    expect(new Set(started.map((event) => event.projectId)).size).toBe(4);
    for (const event of started) {
      expect(event.parentAgentId).toBeUndefined();
      expect(event.worktreeId).toBeUndefined();
      expect(event.source.integrationId).toMatch(/^demo-(opencode|codex|claude-code)$/);
    }
    const types = new Set(harness.events.map((event) => event.type));
    expect(types.has('tool.started')).toBe(true);
    expect(types.has('metric.usage')).toBe(true);
    expect(types.has('task.assigned')).toBe(false);
    expect(types.has('review.requested')).toBe(false);

    const times = harness.events
      .map((event) => Date.parse(event.sourceTimestamp ?? ''))
      .filter((value) => Number.isFinite(value));
    const gaps = times.slice(1).map((value, index) => value - (times[index] ?? value));
    expect(Math.min(...gaps)).toBeLessThanOrEqual(60);
    expect(Math.max(...gaps)).toBeGreaterThanOrEqual(100);
    await harness.stop();
  });
});

describe('incident scenario', () => {
  it('starts one lead and fifteen Luna subagents with real parent links', async () => {
    const harness = await startScenario('incident', { seed: 21 });
    harness.clock.advance(10_000);
    const started = harness.events.filter(isStarted);
    expect(started).toHaveLength(16);

    const lead = started.find((event) => event.source.sourceSessionId === 'luna-lead');
    expect(lead).toBeTruthy();
    expect(lead?.parentAgentId).toBeUndefined();
    const children = started.filter((event) =>
      event.source.sourceSessionId !== 'luna-lead' && event.source.sourceSessionId?.startsWith('luna-'));
    expect(children).toHaveLength(15);
    expect(new Set(children.map((event) => event.source.sourceSessionId)).size).toBe(15);
    for (const child of children) {
      expect(child.parentAgentId).toBe(lead?.agentId);
      expect(child.payload.role).toBe('Luna subagent');
      expect(child.source.integrationId).toBe('demo-codex');
      expect(child.projectId).toBe('demo:incident:project:luna-incident');
    }
    await harness.stop();
  });

  it('settles finishing, failing and awaiting-tool children within seconds and keeps quiet gaps', async () => {
    const harness = await startScenario('incident', { seed: 21 });
    // Every unsettled child advances on each tick, so the terminal states must land
    // within a handful of ticks; a 25s horizon is well inside a few worst-case ticks.
    harness.clock.advance(25_000);

    const lastStatus = new Map<string, string>();
    for (const event of harness.events) {
      if ((event.type === 'agent.started' || event.type === 'agent.status') && event.agentId) {
        lastStatus.set(event.agentId, event.payload.status);
      }
    }
    const statusOf = (key: string) => lastStatus.get(`demo:incident:agent:${key}`);
    const countStatus = (status: string) => [...lastStatus.values()].filter((value) => value === status).length;
    expect(lastStatus.size).toBe(16);
    expect(statusOf('luna-12')).toBe('failed');
    expect(statusOf('luna-13')).toBe('awaiting_tool');
    expect(statusOf('luna-14')).toBe('completed');
    expect(statusOf('luna-15')).toBe('completed');
    expect(countStatus('completed')).toBe(2);
    expect(countStatus('failed')).toBe(1);
    expect(countStatus('awaiting_tool')).toBe(1);
    // The lead plus the eleven workers that never settle.
    expect(countStatus('active')).toBe(12);
    expect(harness.events.some((event) => event.type === 'task.completed')).toBe(true);
    expect(harness.events.some((event) => event.type === 'task.failed')).toBe(true);

    // Activity alternates short busy ticks (0.7-1.3s) with long quiet gaps (5-9s);
    // every tick emits events, so each observed gap must be one of those two delays.
    const times = [...new Set(harness.events
      .map((event) => Date.parse(event.sourceTimestamp ?? ''))
      .filter((value) => Number.isFinite(value)))].sort((left, right) => left - right);
    const gaps = times.slice(1).map((value, index) => value - (times[index] ?? value));
    const quiet = gaps.filter((gap) => gap >= 5_000);
    const busy = gaps.filter((gap) => gap < 2_000);
    for (const gap of gaps) {
      expect((gap >= 700 && gap <= 1_300) || (gap >= 5_000 && gap <= 9_000)).toBe(true);
    }
    expect(quiet.length).toBeGreaterThanOrEqual(2);
    expect(busy.length).toBeGreaterThanOrEqual(2);
    let transitions = 0;
    for (let index = 1; index < gaps.length; index += 1) {
      const previous = (gaps[index - 1] ?? 0) >= 5_000;
      const current = (gaps[index] ?? 0) >= 5_000;
      if (previous !== current) transitions += 1;
    }
    expect(transitions).toBeGreaterThanOrEqual(2);
    await harness.stop();
  });

  it('leaves the unreported Luna subagent model unknown', async () => {
    const harness = await startScenario('incident', { seed: 21 });
    harness.clock.advance(2_000);
    const started = harness.events.filter(isStarted);

    const lead = started.find((event) => event.source.sourceSessionId === 'luna-lead');
    expect(lead?.payload.model).toBe('gpt-6.2-sol');
    expect(lead?.payload.provider).toBe('openai');

    const children = started.filter((event) =>
      event.source.sourceSessionId !== 'luna-lead' && event.source.sourceSessionId?.startsWith('luna-'));
    expect(children).toHaveLength(15);
    for (const child of children) {
      expect(child.payload.model).toBeUndefined();
      expect(child.payload.provider).toBeUndefined();
      expect(child.payload.role).toBe('Luna subagent');
    }
    await harness.stop();
  });

  it('keeps the work stage on a failed task and carries the failure in the reason', async () => {
    const harness = await startScenario('incident', { seed: 21 });
    harness.clock.advance(120_000);
    const failed = harness.events.filter((event): event is AdapterEvent<'task.failed'> =>
      event.type === 'task.failed');
    expect(failed.length).toBeGreaterThan(0);
    for (const event of failed) {
      expect(event.payload.stage).toBe('implementation');
      expect(event.payload.reason).toBeTruthy();
    }
    await harness.stop();
  });

  it('is deterministic for a given seed', async () => {
    const first = await startScenario('incident', { seed: 31 });
    const second = await startScenario('incident', { seed: 31 });
    first.clock.advance(20_000);
    second.clock.advance(20_000);
    expect(JSON.stringify(first.events)).toBe(JSON.stringify(second.events));
    await first.stop();
    await second.stop();
  });
});

describe('swarm50 scenario', () => {
  it('runs fifty independent agents across eight projects without a hierarchy', async () => {
    const harness = await startScenario('swarm50', { seed: 9 });
    harness.clock.advance(20_000);
    const started = harness.events.filter(isStarted);
    expect(started).toHaveLength(50);
    expect(new Set(started.map((event) => event.projectId)).size).toBe(8);
    for (const event of started) {
      expect(event.parentAgentId).toBeUndefined();
      expect(event.worktreeId).toBeUndefined();
    }
    const types = new Set(harness.events.map((event) => event.type));
    expect(types.has('tool.started')).toBe(true);
    expect(types.has('metric.usage')).toBe(true);
    expect(types.has('task.assigned')).toBe(false);
    await harness.stop();
  });
});

describe('unsupported telemetry', () => {
  it('emits only status and tool activity without usage, context or timing', async () => {
    const harness = await startScenario('unsupported');
    harness.clock.advance(30_000);
    expect(harness.events.length).toBeGreaterThan(40);

    for (const event of harness.events) {
      expect(ALLOWED_WHEN_UNSUPPORTED.has(event.type)).toBe(true);
      if (event.type === 'tool.started' || event.type === 'tool.completed') {
        expect(event.payload.durationMs).toBeUndefined();
      }
    }
    const types = new Set(harness.events.map((event) => event.type));
    expect(types.has('agent.status')).toBe(true);
    expect(types.has('tool.started')).toBe(true);
    expect(types.has('tool.completed')).toBe(true);

    const capabilities = harness.source.getCapabilities();
    expect(capabilities.status).toBe(true);
    expect(capabilities.toolCalls).toBe(true);
    expect(capabilities.tokenTotals).toBe(false);
    expect(capabilities.contextCapacity).toBe(false);
    expect(capabilities.streamDeltas).toBe(false);
    expect(capabilities.messageMetadata).toBe(false);

    const sessionId = harness.events.find(isStarted)?.runtimeSessionId;
    expect(sessionId).toBeTruthy();
    const page = await harness.source.getMessageHistory(sessionId!, null, 10);
    expect(page.availability).toBe('unsupported');
    expect(page.messages).toHaveLength(0);
    expect(await harness.source.getUsage(sessionId!)).toBeNull();
    await harness.stop();
  });
});

describe('metric hygiene', () => {
  it('never emits NaN, infinite or negative numbers in any scenario', async () => {
    for (const scenario of listScenarios()) {
      const harness = await startScenario(scenario, { seed: 11 });
      harness.clock.advance(30_000);
      expect(harness.events.length).toBeGreaterThan(0);
      for (const event of harness.events) {
        for (const value of collectNumbers(event)) {
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
        }
      }
      await harness.stop();
    }
  });

  it('keeps cumulative usage monotonic per agent', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(60_000);
    const previous = new Map<string, { input: number; output: number; cacheRead: number }>();
    let usageEvents = 0;
    for (const event of harness.events) {
      if (event.type !== 'metric.usage') continue;
      usageEvents += 1;
      expect(event.payload.usageMode).toBe('cumulative');
      const agentId = event.agentId ?? 'unknown';
      const input = event.payload.inputTokens ?? 0;
      const output = event.payload.outputTokens ?? 0;
      const cacheRead = event.payload.cacheReadTokens ?? 0;
      const last = previous.get(agentId);
      if (last) {
        expect(input).toBeGreaterThanOrEqual(last.input);
        expect(output).toBeGreaterThanOrEqual(last.output);
        expect(cacheRead).toBeGreaterThanOrEqual(last.cacheRead);
      }
      previous.set(agentId, { input, output, cacheRead });
    }
    expect(usageEvents).toBeGreaterThan(8);
    expect(previous.size).toBeGreaterThanOrEqual(2);
    await harness.stop();
  });

  it('paces every scenario inside the documented event rate', async () => {
    for (const scenario of listScenarios()) {
      const harness = await startScenario(scenario, { seed: 3 });
      harness.clock.advance(30_000);
      const perSecond = harness.events.length / 30;
      const agents = harness.events.filter(isStarted).length;
      expect(perSecond).toBeGreaterThanOrEqual(4);
      // Each agent reports one usage sample per second, so larger swarms scale the ceiling.
      expect(perSecond).toBeLessThanOrEqual(Math.max(45, Math.ceil(agents * 2.5)));
      await harness.stop();
    }
  });

  it('namespaces every identifier as demo data', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(10_000);
    for (const event of harness.events) {
      expect(event.eventId.startsWith('demo:')).toBe(true);
      expect(event.source.integrationId.startsWith('demo-')).toBe(true);
      expect(event.source.method).toBe('synthetic');
      expect(event.workSessionId).toBe('test:session');
      for (const id of [event.agentId, event.parentAgentId, event.taskId, event.worktreeId, event.projectId]) {
        if (id !== undefined) expect(id.startsWith('demo:')).toBe(true);
      }
    }
    await harness.stop();
  });

  it('reports usage without context for the solo scenario', async () => {
    const harness = await startScenario('solo');
    harness.clock.advance(20_000);
    expect(harness.events.some((event) => event.type === 'metric.context')).toBe(false);
    expect(harness.events.some((event) => event.type === 'metric.usage')).toBe(true);
    expect(harness.source.getCapabilities().contextCapacity).toBe(false);
    expect(harness.source.getCapabilities().tokenTotals).toBe(true);
    await harness.stop();
  });
});

describe('synthetic usage realism', () => {
  it('reports cache writes for anthropic agents with exact quality', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(20_000);
    const usage = harness.events.filter((event): event is AdapterEvent<'metric.usage'> =>
      event.type === 'metric.usage');
    const anthropic = usage.filter((event) => event.payload.provider === 'anthropic');
    expect(anthropic.length).toBeGreaterThan(2);

    let previous = 0;
    for (const event of anthropic) {
      expect(event.quality).toBe('exact');
      const cacheWrite = event.payload.cacheWriteTokens ?? 0;
      expect(cacheWrite).toBeGreaterThan(0);
      expect(cacheWrite).toBeGreaterThanOrEqual(previous);
      previous = cacheWrite;
    }
  });

  it('grows each agent total at the same rate as its one-second usage samples', async () => {
    const harness = await startScenario('founder');
    harness.clock.advance(20_000);
    const byAgent = new Map<string, AdapterEvent<'metric.usage'>[]>();
    for (const event of harness.events) {
      if (event.type !== 'metric.usage' || !event.agentId) continue;
      const list = byAgent.get(event.agentId) ?? [];
      list.push(event);
      byAgent.set(event.agentId, list);
    }
    expect(byAgent.size).toBeGreaterThanOrEqual(2);

    const total = (event: AdapterEvent<'metric.usage'>) =>
      (event.payload.inputTokens ?? 0) + (event.payload.outputTokens ?? 0);

    for (const events of byAgent.values()) {
      expect(events.length).toBeGreaterThanOrEqual(3);
      const rates: number[] = [];
      for (let index = 1; index < events.length; index += 1) {
        const previous = events[index - 1]!;
        const current = events[index]!;
        const seconds = (Date.parse(current.sourceTimestamp ?? "") - Date.parse(previous.sourceTimestamp ?? "")) / 1000;
        if (seconds <= 0) continue;
        rates.push((total(current) - total(previous)) / seconds);
      }
      expect(rates.length).toBeGreaterThan(0);
      for (const rate of rates) {
        // No more 500-900 t/s bursts from a response-sized lump.
        expect(rate).toBeGreaterThan(20);
        expect(rate).toBeLessThan(500);
      }

      const first = events[0]!;
      const last = events[events.length - 1]!;
      const span = (Date.parse(last.sourceTimestamp ?? "") - Date.parse(first.sourceTimestamp ?? "")) / 1000;
      expect(span).toBeGreaterThan(1);
      const average = (total(last) - total(first)) / span;
      for (const rate of rates) {
        expect(Math.abs(rate - average) / average).toBeLessThan(0.5);
      }
    }
  });

  it('clamps accrual to one report interval after a host stall', async () => {
    const clock = new StallClock();
    const harness = await startScenario('founder', { clock });
    harness.clock.advance(10_000);

    const total = (event: AdapterEvent<'metric.usage'>) =>
      (event.payload.inputTokens ?? 0) + (event.payload.outputTokens ?? 0) +
      (event.payload.cacheReadTokens ?? 0) + (event.payload.cacheWriteTokens ?? 0);
    const previous = new Map<string, number>();
    for (const event of harness.events) {
      if (event.type !== 'metric.usage' || !event.agentId) continue;
      previous.set(event.agentId, total(event));
    }
    expect(previous.size).toBeGreaterThanOrEqual(2);
    const startIndex = harness.events.length;

    // One hour of wall time passes while no mock tick runs.
    clock.stall(60 * 60 * 1000);
    harness.clock.advance(1_000);

    const flushed = harness.events.slice(startIndex)
      .filter((event): event is AdapterEvent<'metric.usage'> => event.type === 'metric.usage');
    expect(flushed.length).toBeGreaterThan(0);
    for (const event of flushed) {
      const before = previous.get(event.agentId ?? '');
      if (before === undefined) continue;
      const delta = total(event) - before;
      // One report interval at the fastest demo rate is ~460 tokens; the whole hour
      // would be ~1.6M, so a two-second budget still catches the unclamped burst.
      expect(delta).toBeGreaterThan(0);
      expect(delta).toBeLessThan(2_000);
    }
  });
});

describe('content capture', () => {
  it('keeps sensitive content out and history unavailable when capture is disabled', async () => {
    const harness = await startScenario('founder', { captureContent: false });
    harness.clock.advance(15_000);
    expect(harness.events.every((event) => event.containsSensitiveContent === false)).toBe(true);
    const prompts = harness.events.filter((event) => event.type === 'prompt.created');
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      if (prompt.type !== 'prompt.created') continue;
      expect(prompt.payload.redacted).toBe(true);
    }

    const contentTypes = new Set(['prompt.created', 'response.started', 'response.delta', 'response.completed']);
    for (const event of harness.events) {
      if (!contentTypes.has(event.type)) continue;
      const payload = event.payload as unknown as Record<string, unknown>;
      expect(Object.hasOwn(payload, 'text')).toBe(false);
      expect(Object.hasOwn(payload, 'delta')).toBe(false);
      expect(Object.hasOwn(payload, 'body')).toBe(false);
      if (event.type === 'response.completed') {
        expect(event.payload.redacted).toBe(true);
      }
    }

    const sessionId = harness.events.find(isStarted)?.runtimeSessionId;
    expect(sessionId).toBeTruthy();
    const page = await harness.source.getMessageHistory(sessionId!, null, 10);
    expect(page.availability).toBe('capture_disabled');
    expect(page.messages).toHaveLength(0);
    await harness.stop();
  });

  it('marks prompts as sensitive and serves bounded text only when capture is enabled', async () => {
    const harness = await startScenario('founder', { captureContent: true });
    harness.clock.advance(20_000);
    const sensitive = harness.events.filter((event) => event.containsSensitiveContent);
    expect(sensitive.length).toBeGreaterThan(0);
    for (const event of sensitive) {
      expect(['prompt.created', 'response.started', 'response.delta', 'response.completed']).toContain(event.type);
    }

    const worker = harness.events.find(isStarted);
    const sessionId = worker?.runtimeSessionId;
    expect(sessionId).toBeTruthy();
    const page = await harness.source.getMessageHistory(sessionId!, null, 10);
    expect(page.availability).toBe('available');
    expect(page.messages.length).toBeGreaterThan(0);
    expect(page.messages.length).toBeLessThanOrEqual(10);
    for (const message of page.messages) {
      expect(message.text).toBeTruthy();
      expect((message.text ?? '').length).toBeLessThan(300);
      expect(message.text ?? '').toContain('Demo');
    }

    const usage = await harness.source.getUsage(sessionId!);
    expect(usage?.usageMode).toBe('cumulative');
    await harness.stop();
  });
});
