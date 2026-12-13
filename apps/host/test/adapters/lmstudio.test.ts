import { mkdir, open, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import { createLmStudioAdapter, LmStudioAdapter } from '../../src/adapters/lmstudio/index.js';
import { lmStudioRoots } from '../../src/adapters/lmstudio/paths.js';
import { baselineStatsMasks, parseConversation } from '../../src/adapters/lmstudio/parse.js';
import { PathDeniedError, PathGuard } from '../../src/adapters/shared/pathGuard.js';
import { cleanupTempDirs, copyFixture, eventsOfType, FIXTURES, makeConnection, makeHome } from './support.js';

afterAll(cleanupTempDirs);

const BOUNDARY = '2026-11-09T00:00:00.000Z';
const CREATED_AT = '2026-11-09T04:53:20.000Z';
const LAST_ACTIVITY_AT = '2026-11-09T04:58:20.000Z';
const ALPHA_FIXTURE = 'lmstudio/chat-alpha.conversation.json';
const UPDATED_FIXTURE = 'lmstudio/chat-alpha-updated.conversation.json';

function conversationsDir(home: string): string {
  return join(home, '.lmstudio', 'conversations');
}

async function copyConversation(home: string, relativePath: string, fixture: string): Promise<string> {
  return copyFixture(home, join('.lmstudio', 'conversations', relativePath), fixture);
}

function nonHealth(events: readonly AdapterEvent[]): readonly AdapterEvent[] {
  return events.filter((event) => event.type !== 'adapter.health');
}

function versionedConversation(
  selected: number, versionCount: number, lastActivityMs: number,
): Record<string, unknown> {
  const versions = Array.from({ length: versionCount }, (_unused, index) => ({
    type: 'multiStep',
    role: 'assistant',
    steps: [{
      type: 'contentBlock',
      content: `Synthetic version ${index}`,
      genInfo: { stats: { promptTokensCount: 10 + index, predictedTokensCount: 5 + index } },
    }],
  }));
  return {
    name: 'Synthetic versioned chat',
    createdAt: 1577836800000,
    userLastMessagedAt: 1577836900000,
    assistantLastMessagedAt: lastActivityMs,
    messages: [{ currentlySelected: selected, versions }],
  };
}

function generationConversation(
  steps: ReadonlyArray<Record<string, unknown>>, lastActivityMs: number,
): Record<string, unknown> {
  return {
    name: 'Synthetic late genInfo chat',
    createdAt: 1577836800000,
    userLastMessagedAt: 1577836900000,
    assistantLastMessagedAt: lastActivityMs,
    messages: [{
      currentlySelected: 0,
      versions: [{ type: 'multiStep', role: 'assistant', steps }],
    }],
  };
}

/** Synthetic conversation created after BOUNDARY; `resumed` appends one more turn. */
function boundaryCreatedConversation(resumed: boolean): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [
    {
      currentlySelected: 0,
      versions: [{ type: 'singleStep', role: 'user', content: 'Synthetic boundary prompt' }],
    },
    {
      currentlySelected: 0,
      versions: [{
        type: 'multiStep',
        role: 'assistant',
        steps: [{
          type: 'contentBlock',
          content: 'Synthetic boundary answer',
          genInfo: { stats: { promptTokensCount: 13, predictedTokensCount: 6 } },
        }],
      }],
    },
  ];
  if (resumed) {
    messages.push(
      {
        currentlySelected: 0,
        versions: [{ type: 'singleStep', role: 'user', content: 'Synthetic boundary resumed prompt' }],
      },
      {
        currentlySelected: 0,
        versions: [{
          type: 'multiStep',
          role: 'assistant',
          steps: [{
            type: 'contentBlock',
            content: 'Synthetic boundary resumed answer',
            genInfo: { stats: { promptTokensCount: 4, predictedTokensCount: 2 } },
          }],
        }],
      },
    );
  }
  return {
    name: 'Synthetic boundary chat',
    createdAt: 1794184200000,
    userLastMessagedAt: resumed ? 1794189600000 : 1794184800000,
    assistantLastMessagedAt: resumed ? 1794190200000 : 1794185400000,
    messages,
  };
}

describe('lmStudioRoots', () => {
  it('offers the current and legacy conversation roots on every platform', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(lmStudioRoots({ home: 'C:\\Users\\synthetic', platform })).toEqual([
        join('C:\\Users\\synthetic', '.lmstudio', 'conversations'),
        join('C:\\Users\\synthetic', '.cache', 'lm-studio', 'conversations'),
      ]);
    }
    expect(lmStudioRoots({ home: '/home/synthetic', env: {} })[0]).toBe(join('/home/synthetic', '.lmstudio', 'conversations'));
  });
});

describe('LmStudioAdapter', () => {
  it('detects present and absent conversation roots', async () => {
    const home = await makeHome('lmstudio-detect');
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    expect(adapter).toBeInstanceOf(LmStudioAdapter);
    const absent = await adapter.detect(new AbortController().signal);
    expect(absent).toMatchObject({ detected: false, permissionRequired: false });

    await mkdir(conversationsDir(home), { recursive: true });
    const present = await adapter.detect(new AbortController().signal);
    expect(present).toMatchObject({ detected: true, sourceVersion: null });
  });

  it('backfills usage, model, session start and activity from a conversation file', async () => {
    const home = await makeHome('lmstudio-usage');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);

    const events = await adapter.collect();

    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(3);
    expect(usage[0]?.payload).toMatchObject({
      usageMode: 'delta', inputTokens: 100, outputTokens: 40, model: 'synthetic/model-c',
      cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, attribution: 'self',
    });
    expect(usage.map((event) => event.payload.usageKey)).toEqual([
      expect.stringMatching(/^[0-9a-f]{16}:1:1:0$/),
      expect.stringMatching(/^[0-9a-f]{16}:1:1:2$/),
      expect.stringMatching(/^[0-9a-f]{16}:2:0:0$/),
    ]);

    const started = eventsOfType(events, 'agent.started');
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toMatchObject({ status: 'active', name: 'LM Studio', model: 'synthetic/model-c' });
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(2);

    const context = eventsOfType(events, 'metric.context');
    expect(context).toHaveLength(1);
    expect(context[0]?.payload).toMatchObject({ usedTokens: 4200, maxTokens: null });
    expect(context[0]?.quality).toBe('derived');

    for (const event of nonHealth(events)) {
      expect(event.containsSensitiveContent).toBe(false);
      expect(event.source.integrationId).toBe('lmstudio');
      expect(event.source.sourceSessionId).toMatch(/^[0-9a-f]{16}$/);
    }

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      sourceSessionId: expect.stringMatching(/^[0-9a-f]{16}$/),
      startedAt: CREATED_AT,
      lastObservedAt: LAST_ACTIVITY_AT,
    });
    expect(sessions[0]?.sourceSessionId).not.toContain('Synthetic');

    const totals = await adapter.getUsage(sessions[0]?.id ?? '');
    expect(totals).toMatchObject({
      usageMode: 'cumulative', inputTokens: 470, outputTokens: 130, cacheReadTokens: null, cacheWriteTokens: null,
      reasoningTokens: null, model: 'synthetic/model-c', attribution: 'self',
    });

    expect(adapter.getCapabilities()).toMatchObject({
      sessions: true, messageContents: true, messageMetadata: true, tokenTotals: true, status: true,
      toolCalls: false, subagents: false, costs: false, quota: false, contextCapacity: false,
    });
  });

  it('discovers conversations recursively inside folders', async () => {
    const home = await makeHome('lmstudio-nested');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyConversation(home, join('folder', 'chat-beta.conversation.json'), 'lmstudio/nested/chat-beta.conversation.json');
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);

    const events = await adapter.collect();
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(4);
    expect(await adapter.listSessions()).toHaveLength(2);
    expect(adapter.getDiagnostics()).toMatchObject({ files: 2, sessions: 2 });
  });

  it('drops conversations whose latest activity precedes the boundary', async () => {
    const home = await makeHome('lmstudio-boundary');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyConversation(home, 'old-chat.conversation.json', 'lmstudio/old-chat.conversation.json');

    const events = await adapter.collect();
    expect(nonHealth(events)).toHaveLength(0);
    expect(adapter.getDiagnostics().outOfBoundaryFiles).toBeGreaterThan(0);
    expect(await adapter.listSessions()).toHaveLength(0);
  });

  it('does not double count when the same conversation is rewritten', async () => {
    const home = await makeHome('lmstudio-idempotent');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const target = await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    const first = await adapter.collect();
    expect(eventsOfType(first, 'metric.usage')).toHaveLength(3);

    // Same data, different byte layout: the whole file is re-read, nothing is recounted.
    const parsed = JSON.parse(await readFile(target, 'utf8')) as Record<string, unknown>;
    await writeFile(target, `${JSON.stringify(parsed, null, 4)}\n`, 'utf8');
    const second = await adapter.collect();
    expect(nonHealth(second)).toHaveLength(0);

    const sessions = await adapter.listSessions();
    expect(await adapter.getUsage(sessions[0]?.id ?? '')).toMatchObject({ inputTokens: 470, outputTokens: 130 });
  });

  it('skips malformed files and only reports steps added by a rewrite', async () => {
    const home = await makeHome('lmstudio-rewrite');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const target = await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    await adapter.collect();

    await writeFile(target, await readFile(join(FIXTURES, 'lmstudio', 'garbage.conversation.json'), 'utf8'), 'utf8');
    const broken = await adapter.collect();
    expect(nonHealth(broken)).toHaveLength(0);
    expect(adapter.getDiagnostics().invalidFiles).toBeGreaterThan(0);

    await copyConversation(home, 'chat-alpha.conversation.json', UPDATED_FIXTURE);
    const grown = await adapter.collect();
    const grownUsage = eventsOfType(grown, 'metric.usage');
    expect(grownUsage).toHaveLength(1);
    expect(grownUsage[0]?.payload).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(grownUsage[0]?.payload.usageKey).toMatch(/:3:0:0$/);
    expect(eventsOfType(grown, 'metric.context').map((event) => event.payload.usedTokens)).toEqual([5000]);

    // Truncating back to the earlier document must not recount anything.
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    const truncated = await adapter.collect();
    expect(nonHealth(truncated)).toHaveLength(0);
  });

  it('seeds conversations created before the boundary so a resumed chat only reports new turns', async () => {
    const home = await makeHome('lmstudio-seed');
    await mkdir(conversationsDir(home), { recursive: true });
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    const { options } = makeConnection({ startedAt: LAST_ACTIVITY_AT });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    expect(nonHealth(await adapter.collect())).toHaveLength(0);
    expect(adapter.getDiagnostics().seededFiles).toBe(1);

    await copyConversation(home, 'chat-alpha.conversation.json', UPDATED_FIXTURE);
    const resumed = await adapter.collect();
    const usage = eventsOfType(resumed, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toMatch(/:3:0:0$/);
    expect(eventsOfType(resumed, 'prompt.created')).toHaveLength(0);
    expect(eventsOfType(resumed, 'agent.started')).toHaveLength(1);
  });

  it('keeps chat text out of events and only in the opt-in content buffer', async () => {
    const home = await makeHome('lmstudio-content');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    const events = await adapter.collect();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('Synthetic');
    expect(JSON.stringify(await adapter.listSessions())).not.toContain('Synthetic');
    expect(JSON.stringify(adapter.getDiagnostics())).not.toContain('Synthetic');
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);

    const [session] = await adapter.listSessions();
    const page = await adapter.getMessageHistory(session?.id ?? '', null, 50);
    expect(page.availability).toBe('available');
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response', 'response']);
    expect(page.messages[0]?.text).toBe('Synthetic LM Studio prompt');
    expect(page.messages[1]?.text).toContain('Synthetic LM Studio answer');
    expect(page.messages[1]?.text).toContain('Synthetic follow-up');

    await adapter.disconnect();

    const disabledHome = await makeHome('lmstudio-no-content');
    await mkdir(conversationsDir(disabledHome), { recursive: true });
    const disabled = makeConnection({ startedAt: BOUNDARY });
    const capturedOff = createLmStudioAdapter({ homeDir: disabledHome, discoveryIntervalMs: 0 });
    await capturedOff.connect(disabled.options);
    await copyConversation(disabledHome, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    const noContentEvents: readonly AdapterEvent[] = await capturedOff.collect();
    expect(JSON.stringify(noContentEvents)).not.toContain('Synthetic');
    expect(noContentEvents.length).toBeGreaterThan(0);

    const offSessions = await capturedOff.listSessions();
    expect(JSON.stringify(offSessions)).not.toContain('Synthetic');
    expect(JSON.stringify(capturedOff.getDiagnostics())).not.toContain('Synthetic');
    const denied = await capturedOff.getMessageHistory(offSessions[0]?.id ?? '', null, 50);
    expect(denied).toMatchObject({ messages: [], availability: 'capture_disabled' });
  });

  it('skips documents larger than the configured limit and notes it in diagnostics', async () => {
    const home = await makeHome('lmstudio-oversize');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0, maxFileBytes: 256 });
    await adapter.connect(options);
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);

    const events = await adapter.collect();
    expect(nonHealth(events)).toHaveLength(0);
    expect(adapter.getDiagnostics()).toMatchObject({ oversizeFiles: 1, sessions: 0 });
  });

  it('baselines a pre-existing conversation at connect and only reports turns added later', async () => {
    const home = await makeHome('lmstudio-seeded-old');
    await mkdir(conversationsDir(home), { recursive: true });
    await copyConversation(home, 'old-chat.conversation.json', 'lmstudio/old-chat.conversation.json');
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getDiagnostics().seededFiles).toBe(1);
    expect(nonHealth(await adapter.collect())).toHaveLength(0);

    await copyConversation(home, 'old-chat.conversation.json', 'lmstudio/old-chat-resumed.conversation.json');
    const events = await adapter.collect();
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(1);
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);

    const [session] = await adapter.listSessions();
    const page = await adapter.getMessageHistory(session?.id ?? '', null, 50);
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response']);
    expect(page.messages[0]?.text).toBe('Synthetic resumed prompt');
  });

  it('only emits turns added after connect when the seed budget skipped an old conversation', async () => {
    const home = await makeHome('lmstudio-unseeded');
    await mkdir(conversationsDir(home), { recursive: true });
    const target = await copyConversation(home, 'old-chat.conversation.json', 'lmstudio/old-chat.conversation.json');
    // Oldest document: the newest-first seed budget (50 files) reaches only the fillers,
    // so the target is read and baselined by the first poll instead.
    const old = new Date('2020-01-01T00:00:00.000Z');
    await utimes(target, old, old);
    for (let index = 0; index < 50; index++) {
      await copyConversation(
        home, `filler-${String(index).padStart(2, '0')}.conversation.json`, 'lmstudio/old-chat.conversation.json',
      );
    }
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getDiagnostics().seededFiles).toBe(50);

    expect(nonHealth(await adapter.collect())).toHaveLength(0);

    await copyConversation(home, 'old-chat.conversation.json', 'lmstudio/old-chat-resumed.conversation.json');
    const resumed = await adapter.collect();

    const prompts = eventsOfType(resumed, 'prompt.created');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.payload.messageId).toMatch(/:2$/);
    expect(eventsOfType(resumed, 'response.completed')).toHaveLength(1);
    const usage = eventsOfType(resumed, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 5, outputTokens: 3 });
    expect(usage[0]?.payload.usageKey).toMatch(/:3:0:0$/);

    // Historical text stayed baselined: only the resumed turn is in the buffer.
    const [session] = await adapter.listSessions();
    const page = await adapter.getMessageHistory(session?.id ?? '', null, 50);
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response']);
    expect(page.messages[0]?.text).toBe('Synthetic resumed prompt');
    expect(page.messages[1]?.text).toBe('Synthetic resumed answer');
  }, 30_000);

  it('baselines an old conversation first seen after connect instead of publishing its history', async () => {
    const home = await makeHome('lmstudio-late-old');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    // Created long before the boundary, but its latest message is recent.
    await copyConversation(home, 'old-chat.conversation.json', 'lmstudio/old-chat-resumed.conversation.json');
    const events = await adapter.collect();
    expect(nonHealth(events)).toHaveLength(0);
    expect(await adapter.listSessions()).toHaveLength(0);
  });

  it.each([false, true])('publishes in-session turns already present at connect (deferred seed: %s)', async (deferred) => {
    const home = await makeHome('lmstudio-late-seed');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const target = join(root, 'recent.conversation.json');
    const initial = { ...boundaryCreatedConversation(false), createdAt: Date.parse(BOUNDARY) };
    await writeFile(target, JSON.stringify(initial), 'utf8');
    const old = new Date('2020-01-01T00:00:00.000Z');
    await utimes(target, old, old);
    const fillerCount = deferred ? 50 : 0;
    for (let index = 0; index < fillerCount; index++) {
      await copyConversation(
        home, `filler-${String(index).padStart(2, '0')}.conversation.json`, 'lmstudio/old-chat.conversation.json',
      );
    }
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getDiagnostics().seededFiles).toBe(deferred ? 50 : 1);

    const first = await adapter.collect();
    expect(eventsOfType(first, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(first, 'response.completed')).toHaveLength(1);
    const firstUsage = eventsOfType(first, 'metric.usage');
    expect(firstUsage).toHaveLength(1);
    expect(firstUsage[0]?.payload).toMatchObject({ inputTokens: 13, outputTokens: 6 });
    await writeFile(target, JSON.stringify(initial, null, 2), 'utf8');
    expect(nonHealth(await adapter.collect())).toHaveLength(0);

    const resumed = { ...boundaryCreatedConversation(true), createdAt: initial.createdAt };
    await writeFile(target, JSON.stringify(resumed), 'utf8');
    await utimes(target, new Date('2026-11-09T05:00:00.000Z'), new Date('2026-11-09T05:00:00.000Z'));
    const events = await adapter.collect();

    const prompts = eventsOfType(events, 'prompt.created');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.payload.messageId).toMatch(/:2$/);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(1);
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 4, outputTokens: 2 });
    expect(usage[0]?.payload.usageKey).toMatch(/:3:0:0$/);

    const [session] = await adapter.listSessions();
    const page = await adapter.getMessageHistory(session?.id ?? '', null, 50);
    expect(page.messages.map((message) => message.kind)).toEqual(['prompt', 'response', 'prompt', 'response']);
    expect(page.messages[0]?.text).toBe('Synthetic boundary prompt');
    expect(page.messages[2]?.text).toBe('Synthetic boundary resumed prompt');
  }, 30_000);

  it('keeps counted steps and published turns after the event ID cache turns over', async () => {
    const home = await makeHome('lmstudio-step-high-water');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const step = {
      type: 'contentBlock',
      genInfo: { stats: { promptTokensCount: 1, predictedTokensCount: 2 } },
    };
    const firstSteps = [step];
    const messages = Array.from({ length: 80 }, (_, index) => ({
      currentlySelected: 0,
      versions: [{ type: 'multiStep', role: 'assistant', steps: index === 0 ? firstSteps : Array(256).fill(step) }],
    }));
    const conversation = { createdAt: Date.parse(BOUNDARY), messages };
    const target = join(root, 'long.conversation.json');
    await writeFile(target, JSON.stringify(conversation), 'utf8');
    const first = await adapter.collect();
    const stepCount = 1 + 79 * 256;
    expect(eventsOfType(first, 'metric.usage')).toHaveLength(stepCount);
    const [session] = await adapter.listSessions();
    expect(session).toBeDefined();

    await writeFile(target, JSON.stringify(conversation, null, 1), 'utf8');
    expect(nonHealth(await adapter.collect())).toHaveLength(0);
    expect(await adapter.getUsage(session?.id ?? '')).toMatchObject({
      inputTokens: stepCount, outputTokens: stepCount * 2,
    });

    firstSteps.push(step);
    await writeFile(target, JSON.stringify(conversation), 'utf8');
    const usage = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload.usageKey).toMatch(/:0:0:1$/);
    expect(await adapter.getUsage(session?.id ?? '')).toMatchObject({
      inputTokens: stepCount + 1, outputTokens: (stepCount + 1) * 2,
    });
  });

  it('counts a lower step whose counters arrive after a higher step was counted', async () => {
    const home = await makeHome('lmstudio-late-lower-step');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const conversation = (steps: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> => ({
      name: 'Synthetic late lower step chat',
      createdAt: Date.parse(BOUNDARY),
      userLastMessagedAt: Date.parse(BOUNDARY),
      assistantLastMessagedAt: Date.parse('2026-11-09T05:00:00.000Z'),
      messages: [{ currentlySelected: 0, versions: [{ type: 'multiStep', role: 'assistant', steps }] }],
    });
    const target = join(root, 'late-lower.conversation.json');
    await writeFile(target, JSON.stringify(conversation([
      { type: 'contentBlock', content: 'Synthetic first step' },
      {
        type: 'contentBlock',
        content: 'Synthetic second step',
        genInfo: { stats: { promptTokensCount: 20, predictedTokensCount: 9 } },
      },
    ])), 'utf8');

    const first = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(first).toHaveLength(1);
    expect(first[0]?.payload.usageKey).toMatch(/:0:0:1$/);

    // Step 0 now reports its counters: a per-version high-water mark would skip it.
    await writeFile(target, JSON.stringify(conversation([
      {
        type: 'contentBlock',
        content: 'Synthetic first step',
        genInfo: { stats: { promptTokensCount: 11, predictedTokensCount: 7 } },
      },
      {
        type: 'contentBlock',
        content: 'Synthetic second step',
        genInfo: { stats: { promptTokensCount: 20, predictedTokensCount: 9 } },
      },
    ])), 'utf8');

    const second = eventsOfType(await adapter.collect(), 'metric.usage');
    expect(second).toHaveLength(1);
    expect(second[0]?.payload).toMatchObject({ inputTokens: 11, outputTokens: 7 });
    expect(second[0]?.payload.usageKey).toMatch(/:0:0:0$/);
  });

  it('widens a listing past 1,024 raw entries when a denied child reduced the returned count', async () => {
    const home = await makeHome('lmstudio-wide-directory');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    for (let index = 0; index < 1_100; index++) {
      await writeFile(join(root, `a-note-${String(index).padStart(4, '0')}.txt`), '', 'utf8');
    }
    await writeFile(join(root, 'zz-chat.conversation.json'), JSON.stringify(boundaryCreatedConversation(false)), 'utf8');
    const denied = join(root, 'chat-token.conversation.json');
    await writeFile(denied, '{}');

    const original = PathGuard.prototype.listDirectoryPage;
    let fullListing: string[] | undefined;
    const list = vi.spyOn(PathGuard.prototype, 'listDirectoryPage').mockImplementation(async function (
      this: PathGuard, directory: string, cap = 1024,
    ) {
      if (directory !== root) return original.call(this, directory, cap);
      // Serve the real root entries in a stable order with the conversation last, so
      // a 1,024-slot listing cannot reach it and only a wider listing finds it.
      if (fullListing === undefined) {
        const { children } = await original.call(this, root, 16_384);
        expect(children).not.toContain(denied);
        fullListing = [denied, ...children.slice().sort((left, right) =>
          Number(left.endsWith('.conversation.json')) - Number(right.endsWith('.conversation.json')))];
      }
      return {
        children: fullListing.slice(0, cap).filter((child) => child !== denied),
        truncated: fullListing.length >= cap,
      };
    });
    try {
      const { options } = makeConnection({ startedAt: BOUNDARY });
      const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
      await adapter.connect(options);
      const events = await adapter.collect();
      expect(eventsOfType(events, 'metric.usage')).toHaveLength(1);
      expect(adapter.getDiagnostics().files).toBe(1);
    } finally {
      list.mockRestore();
    }
  }, 120_000);

  it('reports the raw directory ceiling even when most entries are filtered', async () => {
    const root = await makeHome('lmstudio-filtered-ceiling');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ roots: [root], discoveryIntervalMs: 0 });
    const list = vi.spyOn(PathGuard.prototype, 'listDirectoryPage').mockResolvedValue({
      children: [], truncated: true,
    });
    try {
      await adapter.connect(options);
      const events = await adapter.collect();
      expect(list).toHaveBeenCalledWith(root, 16_384);
      expect(eventsOfType(events, 'adapter.health').some((event) => event.payload.reason === 'listing_truncated')).toBe(true);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'listing_truncated' });
    } finally {
      list.mockRestore();
      await adapter.disconnect();
    }
  });

  it('caps the resumable discovery stack and surfaces the drop as listing_truncated', async () => {
    const home = await makeHome('lmstudio-stack-cap');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const children = Array.from({ length: 4_200 }, (_, index) => join(root, `folder-${String(index).padStart(4, '0')}`));
    const list = vi.spyOn(PathGuard.prototype, 'listDirectoryPage').mockImplementation(async (directory: string, cap = 1024) => {
      if (directory !== root) return { children: [], truncated: false };
      return { children: children.slice(0, cap), truncated: children.length >= cap };
    });
    const stat = vi.spyOn(PathGuard.prototype, 'statPath').mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
    } as unknown as Stats);
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    try {
      await adapter.connect(options);
      const internals = adapter as unknown as { discoveryStack: unknown[] };
      expect(internals.discoveryStack.length).toBeLessThanOrEqual(4_096);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'listing_truncated' });

      const events = await adapter.collect();
      expect(eventsOfType(events, 'adapter.health').some((event) => event.payload.reason === 'listing_truncated'))
        .toBe(true);
    } finally {
      stat.mockRestore();
      list.mockRestore();
      await adapter.disconnect();
    }
  }, 60_000);

  it('clears listing_truncated once a later pass lists the whole tree', async () => {
    const home = await makeHome('lmstudio-truncated-recovery');
    const root = conversationsDir(home);
    const conversation = join(root, 'chat.conversation.json');
    await mkdir(root, { recursive: true });
    await writeFile(conversation, JSON.stringify(boundaryCreatedConversation(false)), 'utf8');
    let truncated = true;
    const list = vi.spyOn(PathGuard.prototype, 'listDirectoryPage').mockImplementation(async () => (
      truncated ? { children: [], truncated: true } : { children: [conversation], truncated: false }
    ));
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    try {
      await adapter.connect(options);
      const capped = await adapter.collect();
      expect(eventsOfType(capped, 'adapter.health').some((event) => event.payload.reason === 'listing_truncated'))
        .toBe(true);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'listing_truncated' });

      truncated = false;
      const recovered = await adapter.collect();
      expect(eventsOfType(recovered, 'adapter.health').some((event) => event.payload.reason === 'listing_truncated'))
        .toBe(false);
      expect(adapter.getHealth()).toMatchObject({ status: 'healthy' });
    } finally {
      list.mockRestore();
      await adapter.disconnect();
    }
  });

  it('prunes retired file identities after a full pass and lifts tracking_capped', async () => {
    const home = await makeHome('lmstudio-identity-prune');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'chat.conversation.json'), JSON.stringify(boundaryCreatedConversation(false)), 'utf8');
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const internals = adapter as unknown as {
      trackedFileIds: Set<string>;
      trackingCapped: boolean;
      trackingCappedPending: boolean;
      noteTrackingCapped(): void;
    };
    for (let index = 0; index < 16_384; index++) internals.trackedFileIds.add(`retired-${index}`);
    internals.noteTrackingCapped();

    const events = await adapter.collect();
    // Only the live conversation file keeps an identity, so the cap no longer applies.
    expect(internals.trackedFileIds.size).toBe(1);
    expect(internals.trackingCapped).toBe(false);
    expect(eventsOfType(events, 'adapter.health').some((event) => event.payload.reason === 'tracking_capped'))
      .toBe(false);
  });

  it('emits root_denied on each transition into a denied root', async () => {
    const home = await makeHome('lmstudio-root-recovery');
    const root = join(home, 'denied-root');
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const readableRoot = conversationsDir(home);
    await mkdir(readableRoot, { recursive: true });
    const adapter = createLmStudioAdapter({ roots: [root, readableRoot], discoveryIntervalMs: 0 });
    const original = PathGuard.prototype.listDirectoryPage;
    let denied = true;
    const list = vi.spyOn(PathGuard.prototype, 'listDirectoryPage').mockImplementation(async function (
      this: PathGuard, directory: string, cap = 1024,
    ) {
      if (directory === root && denied) throw new PathDeniedError(directory, 'denied in test');
      return original.call(this, directory, cap);
    });
    const rootDenials = async () => eventsOfType(await adapter.collect(), 'adapter.health')
      .filter((event) => event.payload.reason === 'root_denied');
    try {
      await adapter.connect(options);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });
      const first = await rootDenials();
      expect(first).toHaveLength(1);
      await writeFile(join(readableRoot, 'chat.conversation.json'), JSON.stringify(boundaryCreatedConversation(false)));
      const mixed = await adapter.collect();
      expect(eventsOfType(mixed, 'metric.usage')).toHaveLength(1);
      expect(eventsOfType(mixed, 'adapter.health').filter((event) => event.payload.reason === 'root_denied')).toHaveLength(0);
      expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });
      expect(adapter.getDiagnostics().readFailures).toBe(1);

      denied = false;
      expect(await rootDenials()).toHaveLength(0);
      expect(adapter.getHealth().reason).not.toBe('root_denied');

      denied = true;
      const second = await rootDenials();
      expect(second).toHaveLength(1);
      expect(second[0]?.eventId).not.toBe(first[0]?.eventId);
      expect(adapter.getDiagnostics().readFailures).toBe(2);
    } finally {
      list.mockRestore();
      await adapter.disconnect();
    }
  });

  it('caps the aggregate directory-child cache and evicts the oldest directory', async () => {
    const home = await makeHome('lmstudio-child-cache');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const internals = adapter as unknown as {
      cacheDirectory(directory: string, children: Map<string, 'directory' | 'file'>, expiresAt: number): void;
      directoryChildren: Map<string, { children: Map<string, 'directory' | 'file'> }>;
      cachedChildEntries: number;
    };
    const children = (prefix: string): Map<string, 'directory' | 'file'> =>
      new Map(Array.from(
        { length: 9_000 },
        (_, index): [string, 'directory' | 'file'] => [`${prefix}/${index}`, 'file'],
      ));

    internals.cacheDirectory('dir-a', children('a'), Date.now() + 60_000);
    expect(internals.cachedChildEntries).toBe(9_000);

    // A second large directory pushes the aggregate past 16,384: the oldest goes.
    internals.cacheDirectory('dir-b', children('b'), Date.now() + 60_000);
    expect(internals.directoryChildren.has('dir-a')).toBe(false);
    expect(internals.directoryChildren.has('dir-b')).toBe(true);
    expect(internals.cachedChildEntries).toBe(9_000);
  });

  it('emits tracking_capped once when the published-turn cap is reached', async () => {
    const home = await makeHome('lmstudio-tracking-cap');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const internals = adapter as unknown as {
      publishedTurns: Set<string>;
      rememberTurn(eventId: string): boolean;
    };
    for (let index = 0; index < 65_536; index++) internals.publishedTurns.add(`turn-${index}`);
    expect(internals.rememberTurn('overflow-turn')).toBe(false);

    const events = await adapter.collect();
    const capped = eventsOfType(events, 'adapter.health').filter((event) => event.payload.reason === 'tracking_capped');
    expect(capped).toHaveLength(1);
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'tracking_capped' });

    // Reported once per connection, not on every later overflow.
    expect(internals.rememberTurn('overflow-turn-2')).toBe(false);
    await writeFile(join(conversationsDir(home), 'chat.conversation.json'), JSON.stringify(boundaryCreatedConversation(false)));
    const later = await adapter.collect();
    expect(eventsOfType(later, 'metric.usage')).toHaveLength(1);
    expect(eventsOfType(later, 'adapter.health').some((event) => event.payload.reason === 'tracking_capped')).toBe(false);
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'tracking_capped' });
  });

  it('resumes directory discovery within the raw entry budget and reuses child classifications', async () => {
    const home = await makeHome('lmstudio-discovery-rotation');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    for (let index = 0; index < 18; index++) {
      const directory = join(root, `folder-${index}`);
      await mkdir(directory);
      await writeFile(join(directory, 'note.txt'), '');
      await writeFile(join(directory, 'chat.conversation.json'), JSON.stringify(boundaryCreatedConversation(false)));
    }
    const list = vi.spyOn(PathGuard.prototype, 'listDirectoryPage');
    const stat = vi.spyOn(PathGuard.prototype, 'statPath');
    try {
      let usageCount = 0;
      for (let pass = 0; pass < 2; pass++) {
        list.mockClear();
        usageCount += eventsOfType(await adapter.collect(), 'metric.usage').length;
        const rawEntryAllowance = list.mock.calls.reduce((sum, [, cap]) => sum + (cap ?? 0), 0);
        expect(rawEntryAllowance).toBeLessThanOrEqual(16_384);
        if (pass === 0) expect(usageCount).toBeLessThan(18);
      }
      expect(usageCount).toBe(18);
      stat.mockClear();
      expect(nonHealth(await adapter.collect())).toHaveLength(0);
      expect(stat).not.toHaveBeenCalled();
      expect(adapter.getDiagnostics().files).toBe(18);
    } finally {
      stat.mockRestore();
      list.mockRestore();
    }
  });

  it('reaches conversations in sibling subdirectories of directories with thousands of entries', async () => {
    const home = await makeHome('lmstudio-wide-folders');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    // Six folders of 1,000 entries each: one shared entry allowance would be exhausted
    // by the first folders and the remaining conversations would never be reached.
    const WIDE_FOLDERS = 6;
    const PLAIN_FILES_PER_FOLDER = 999;
    try {
      for (let folder = 0; folder < WIDE_FOLDERS; folder++) {
        const directory = join(root, `folder-${folder}`);
        await mkdir(directory, { recursive: true });
        await writeFile(
          join(directory, `chat-${folder}.conversation.json`),
          JSON.stringify(boundaryCreatedConversation(false)),
          'utf8',
        );
        for (let index = 0; index < PLAIN_FILES_PER_FOLDER; index++) {
          await writeFile(join(directory, `note-${String(index).padStart(4, '0')}.txt`), '', 'utf8');
        }
      }

      const events = await adapter.collect();
      expect(adapter.getDiagnostics().files).toBe(WIDE_FOLDERS);
      expect(eventsOfType(events, 'metric.usage')).toHaveLength(WIDE_FOLDERS);
      expect(await adapter.listSessions()).toHaveLength(WIDE_FOLDERS);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 300_000);

  it('never enumerates or opens dot-prefixed paths, including under overridden roots', async () => {
    const root = await makeHome('lmstudio-hidden-root');
    const opened: string[] = [];
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({
      roots: [root],
      discoveryIntervalMs: 0,
      openFn: async (filePath, flags) => {
        opened.push(filePath);
        return open(filePath, flags);
      },
    });
    await adapter.connect(options);
    const visible = await copyFixture(root, 'chat.conversation.json', ALPHA_FIXTURE);
    await copyFixture(root, join('.internal', 'chat-internal.conversation.json'), ALPHA_FIXTURE);
    await copyFixture(root, join('folder', '.cache', 'chat-nested.conversation.json'), ALPHA_FIXTURE);
    const events = await adapter.collect();

    expect(eventsOfType(events, 'metric.usage')).toHaveLength(3);
    expect(await adapter.listSessions()).toHaveLength(1);
    expect(opened.map((filePath) => filePath.toLowerCase())).toEqual([visible.toLowerCase()]);
  });

  it('clamps maxFileBytes to the hard 8 MiB ceiling and never reads the file', async () => {
    const home = await makeHome('lmstudio-clamp');
    await mkdir(conversationsDir(home), { recursive: true });
    await writeFile(join(conversationsDir(home), 'oversize.conversation.json'), 'x'.repeat(8 * 1024 * 1024 + 4096), 'utf8');
    const opened: string[] = [];
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({
      homeDir: home,
      discoveryIntervalMs: 0,
      maxFileBytes: 32 * 1024 * 1024,
      openFn: async (filePath, flags) => {
        opened.push(filePath);
        return open(filePath, flags);
      },
    });
    await adapter.connect(options);
    await adapter.collect();

    expect(adapter.getDiagnostics()).toMatchObject({ oversizeFiles: 1, invalidFiles: 0, sessions: 0 });
    expect(opened).toHaveLength(0);
  });

  it('shares one 16 MiB read budget per poll and continues on later polls', async () => {
    const home = await makeHome('lmstudio-budget');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);

    const base = JSON.parse(
      await readFile(join(FIXTURES, 'lmstudio', 'chat-alpha.conversation.json'), 'utf8'),
    ) as Record<string, unknown>;
    const padded = JSON.stringify({ ...base, name: 'x'.repeat(6 * 1024 * 1024) });
    for (const name of ['pad-1.conversation.json', 'pad-2.conversation.json', 'pad-3.conversation.json']) {
      await writeFile(join(conversationsDir(home), name), padded, 'utf8');
    }

    const first = await adapter.collect();
    // Two ~6 MiB documents fit in 16 MiB; the third is deferred to the next poll.
    expect(eventsOfType(first, 'metric.usage')).toHaveLength(6);
    const second = await adapter.collect();
    expect(eventsOfType(second, 'metric.usage')).toHaveLength(3);
    expect(await adapter.listSessions()).toHaveLength(3);

    const serialized = JSON.stringify(first) + JSON.stringify(second)
      + JSON.stringify(await adapter.listSessions()) + JSON.stringify(adapter.getDiagnostics());
    expect(serialized).not.toContain('x'.repeat(1024));
    expect(serialized.length).toBeLessThan(1024 * 1024);
  });

  it('reports counters the source never reported as unavailable, not zero', async () => {
    const home = await makeHome('lmstudio-partial-usage');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await writeFile(join(conversationsDir(home), 'partial.conversation.json'), JSON.stringify({
      name: 'Synthetic partial usage',
      createdAt: 1794200000000,
      userLastMessagedAt: 1794200100000,
      assistantLastMessagedAt: 1794200200000,
      messages: [
        {
          currentlySelected: 0,
          versions: [{
            type: 'multiStep',
            role: 'assistant',
            steps: [{
              type: 'contentBlock',
              content: 'Synthetic partial answer',
              genInfo: { identifier: 'synthetic/model-p', stats: { predictedTokensCount: 7 } },
            }],
          }],
        },
      ],
    }), 'utf8');

    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
    const [session] = await adapter.listSessions();
    const usage = await adapter.getUsage(session?.id ?? '');
    expect(usage).toMatchObject({
      inputTokens: null, outputTokens: 7, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
    });
  });

  it('derives every id from opaque digests, never from source names', async () => {
    const home = await makeHome('lmstudio-ids');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyConversation(home, 'chat-alpha.conversation.json', ALPHA_FIXTURE);
    const events = await adapter.collect();

    const status = eventsOfType(events, 'agent.status')[0];
    expect(status?.eventId).toMatch(/^agent:lmstudio:conn-test:[0-9a-f]{16}:model:[0-9a-f]{16}$/);
    for (const event of nonHealth(events)) {
      expect(event.eventId).not.toContain('chat-alpha');
      expect(event.eventId).not.toContain('synthetic/model');
      expect(event.source.sourceSessionId).toMatch(/^[0-9a-f]{16}$/);
      expect(JSON.stringify({ runtimeSessionId: event.runtimeSessionId, agentId: event.agentId })).not.toContain('alpha');
    }
    const [session] = await adapter.listSessions();
    expect(session?.id).toMatch(/^lmstudio:conn-test:[0-9a-f]{16}$/);
  });

  it('skips unrecognized message shapes without inventing usage', async () => {
    const home = await makeHome('lmstudio-shapes');
    await mkdir(conversationsDir(home), { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    await copyConversation(home, 'unknown-shapes.conversation.json', 'lmstudio/unknown-shapes.conversation.json');

    const events = await adapter.collect();
    expect(eventsOfType(events, 'metric.usage')).toHaveLength(0);
    expect(eventsOfType(events, 'metric.context')).toHaveLength(0);
    expect(eventsOfType(events, 'prompt.created')).toHaveLength(1);
    expect(eventsOfType(events, 'response.completed')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('Synthetic');
  });

  it('treats a version as new only beyond the boundary version count', async () => {
    const home = await makeHome('lmstudio-version-baseline');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const target = join(root, 'versions.conversation.json');
    await writeFile(target, JSON.stringify(versionedConversation(0, 1, 1577837000000)), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getDiagnostics().seededFiles).toBe(1);

    // Append version 1 but keep version 0 selected: nothing may be emitted.
    await writeFile(target, JSON.stringify(versionedConversation(0, 2, 1794200600000)), 'utf8');
    await utimes(target, new Date('2026-11-09T05:00:00.000Z'), new Date('2026-11-09T05:00:00.000Z'));
    expect(nonHealth(await adapter.collect())).toHaveLength(0);

    // Selecting version 1 emits only version 1, never the baselined version 0.
    await writeFile(target, JSON.stringify(versionedConversation(1, 2, 1794200600000)), 'utf8');
    await utimes(target, new Date('2026-11-09T05:01:00.000Z'), new Date('2026-11-09T05:01:00.000Z'));
    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 11, outputTokens: 6 });
    expect(usage[0]?.payload.usageKey).toMatch(/:0:1:0$/);
  });

  it.each([true, false])('emits late counters once when the step existed at connect: %s', async (existedAtConnect) => {
    const home = await makeHome('lmstudio-late-geninfo');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const target = join(root, 'late-geninfo.conversation.json');
    const firstStep: Record<string, unknown> = {
      type: 'contentBlock',
      content: 'Synthetic first',
      genInfo: { stats: { promptTokensCount: 11, predictedTokensCount: 7 } },
    };
    const pendingStep = { type: 'contentBlock', content: 'Synthetic second' };
    await writeFile(target, JSON.stringify(generationConversation(
      existedAtConnect ? [firstStep, pendingStep] : [firstStep], 1577837000000,
    )), 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getDiagnostics().seededFiles).toBe(1);

    // A new step appears without genInfo: no counters, so nothing is consumed.
    await writeFile(target, JSON.stringify(generationConversation([
      firstStep,
      pendingStep,
    ], 1794200600000)), 'utf8');
    expect(nonHealth(await adapter.collect())).toHaveLength(0);

    // The same step later receives genInfo: its usage is emitted exactly once.
    const filledStep: Record<string, unknown> = {
      type: 'contentBlock',
      content: 'Synthetic second',
      genInfo: { stats: { promptTokensCount: 20, predictedTokensCount: 9 } },
    };
    await writeFile(target, JSON.stringify(generationConversation([firstStep, filledStep], 1794200600000)), 'utf8');
    const events = await adapter.collect();
    const usage = eventsOfType(events, 'metric.usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]?.payload).toMatchObject({ inputTokens: 20, outputTokens: 9 });
    expect(usage[0]?.payload.usageKey).toMatch(/:0:0:1$/);

    await writeFile(target, JSON.stringify(generationConversation([firstStep, filledStep], 1794200600000), null, 2), 'utf8');
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
  });

  it('keeps a growing or revised response at the same history cursor', async () => {
    const home = await makeHome('lmstudio-streamed-content');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY, captureContent: true });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const target = join(root, 'stream.conversation.json');
    const writeResponse = async (content: string, timestamp: number) => {
      await writeFile(target, JSON.stringify({
        ...generationConversation([{
          type: 'contentBlock', content, genInfo: { stats: { predictedTokensCount: 6 } },
        }], timestamp),
        createdAt: 1794200000000,
      }));
      await utimes(target, new Date(timestamp), new Date(timestamp));
    };

    await writeResponse('Synthetic', 1794200600000);
    expect(eventsOfType(await adapter.collect(), 'response.completed')).toHaveLength(1);
    const [session] = await adapter.listSessions();
    const sessionId = session?.id ?? '';
    const first = await adapter.getMessageHistory(sessionId, null, 1);
    expect(first.messages).toHaveLength(1);
    expect(first.nextCursor).toBe(first.messages[0]?.id);

    await writeResponse('Synthetic stream', 1794200700000);
    expect(eventsOfType(await adapter.collect(), 'response.completed')).toHaveLength(0);
    await writeResponse('Synthetic answer', 1794200800000);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
    const history = await adapter.getMessageHistory(sessionId, null, 10);
    expect(history.messages).toEqual([{ ...first.messages[0], text: 'Synthetic answer' }]);
    await expect(adapter.getMessageHistory(sessionId, first.nextCursor, 1)).resolves.toMatchObject({
      messages: [], nextCursor: null,
    });
  });

  it('caps baseline versions and bounds the counted version ledger', async () => {
    const manyVersions = versionedConversation(0, 2048, 1577837000000);
    expect(parseConversation(manyVersions)?.messages[0]?.versionCount).toBe(2048);
    const masks = baselineStatsMasks(manyVersions, 0);
    expect(masks).toHaveLength(64);
    expect(masks.every((mask) => mask === 1n)).toBe(true);
    expect(parseConversation(versionedConversation(2047, 2048, 1577837000000))?.messages).toEqual([]);

    const adapter = createLmStudioAdapter() as unknown as {
      rememberCountedStep(fileId: string, versionKey: string, bit: bigint): boolean;
    };
    for (let index = 0; index < 1024; index++) {
      expect(adapter.rememberCountedStep('chat', String(index), 1n)).toBe(true);
    }
    expect(adapter.rememberCountedStep('chat', '1024', 1n)).toBe(false);
    expect(adapter.rememberCountedStep('chat', '0', 1n)).toBe(false);
    expect(adapter.rememberCountedStep('chat', '0', 2n)).toBe(true);
  });

  it('re-baselines a retired conversation after an active file limit worth of retirements', async () => {
    const home = await makeHome('lmstudio-retired-ledger');
    const root = conversationsDir(home);
    await mkdir(root, { recursive: true });
    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    await adapter.connect(options);
    const first = join(root, 'first.conversation.json');
    const original = JSON.stringify(boundaryCreatedConversation(false));
    await writeFile(first, original);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
    const [session] = await adapter.listSessions();
    const sessionId = session?.id ?? '';
    await unlink(first);
    await adapter.collect();

    const paths = Array.from({ length: 500 }, (_, index) => join(root, `churn-${index}.conversation.json`));
    await Promise.all(paths.map((path) => writeFile(path, '{}')));
    await adapter.collect();
    expect(adapter.getDiagnostics().files).toBe(500);
    await Promise.all(paths.map((path) => unlink(path)));
    await adapter.collect();

    await writeFile(first, original);
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(0);
    await expect(adapter.getUsage(sessionId)).resolves.toMatchObject({ inputTokens: 13, outputTokens: 6 });
    await writeFile(first, JSON.stringify(boundaryCreatedConversation(true)));
    expect(eventsOfType(await adapter.collect(), 'metric.usage')).toHaveLength(1);
    await expect(adapter.getUsage(sessionId)).resolves.toMatchObject({ inputTokens: 17, outputTokens: 8 });
  }, 120_000);

  it('skips a root the guard rejects and reports only a fixed health reason', async () => {
    const home = await makeHome('lmstudio-denied-root');
    const deniedRoot = join(home, 'secrets');
    await mkdir(deniedRoot, { recursive: true });
    await writeFile(join(deniedRoot, 'denied.conversation.json'), '{}', 'utf8');

    const { options } = makeConnection({ startedAt: BOUNDARY });
    const adapter = createLmStudioAdapter({ roots: [deniedRoot], discoveryIntervalMs: 0 });
    await adapter.connect(options);
    expect(adapter.getHealth()).toMatchObject({ status: 'degraded', reason: 'root_denied' });

    const events = await adapter.collect();
    expect(eventsOfType(events, 'adapter.health').some((event) => event.payload.reason === 'root_denied')).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({ files: 0, sessions: 0 });
    expect(JSON.stringify(events)).not.toContain('secrets');

    const serializedMeta = JSON.stringify(adapter.getHealth()) + JSON.stringify(adapter.getDiagnostics());
    expect(serializedMeta).not.toContain('secrets');
    expect(serializedMeta).not.toContain(JSON.stringify(deniedRoot).slice(1, -1));
    expect(serializedMeta).not.toContain(JSON.stringify(home).slice(1, -1));
  });
});
