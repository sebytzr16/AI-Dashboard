import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterEvent } from '@aidash/contracts';
import {
  SyntheticSessions, createClaudeSeedLine, createClaudeTickLine, createCodexSeedLine, createCodexTickLine,
} from '../../../../scripts/soak/generator.mjs';
import { parseClaudeLine } from '../../src/adapters/claude-code/parse.js';
import { createClaudeCodeAdapter } from '../../src/adapters/claude-code/index.js';
import { parseCodexLine } from '../../src/adapters/codex/parse.js';
import { createCodexAdapter } from '../../src/adapters/codex/index.js';

const CODEX_SESSION = '11111111-1111-4111-8111-111111111111';
const CLAUDE_SESSION = '22222222-2222-4222-8222-222222222222';
const MODEL = 'gpt-5-codex';
const timestamp = new Date().toISOString();

const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempHome(): string {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-soak-generator-'));
  tempDirs.push(directory);
  return join(directory, 'home');
}

describe('soak synthetic sessions', () => {
  it('emits Codex records the passive parser recognizes', () => {
    const seed = parseCodexLine(createCodexSeedLine({ sessionId: CODEX_SESSION, model: MODEL, timestamp }));
    expect(seed).not.toBeNull();
    expect(seed?.sessionId).toBe(CODEX_SESSION);
    expect(seed?.model).toBe(MODEL);
    expect(seed?.cliVersion).toBe('0.170');

    const ticks = Array.from({ length: 6 }, (_, seq) =>
      parseCodexLine(createCodexTickLine({ sessionId: CODEX_SESSION, model: MODEL, timestamp, seq })));
    expect(ticks.every((line) => line !== null)).toBe(true);
    expect(ticks.some((line) => line?.lastUsage !== null && line?.lastUsage !== undefined)).toBe(true);
    expect(ticks.some((line) => line?.turn !== null && line?.turn !== undefined)).toBe(true);
    expect(ticks.some((line) => line?.tool !== null && line?.tool !== undefined)).toBe(true);
    expect(ticks.some((line) => line?.toolOutput !== null && line?.toolOutput !== undefined)).toBe(true);
  });

  it('emits Claude records the passive parser recognizes', () => {
    const seed = parseClaudeLine(createClaudeSeedLine({ sessionId: CLAUDE_SESSION, model: MODEL, timestamp }));
    expect(seed).not.toBeNull();
    expect(seed?.sessionId).toBe(CLAUDE_SESSION);

    const ticks = Array.from({ length: 4 }, (_, seq) =>
      parseClaudeLine(createClaudeTickLine({ sessionId: CLAUDE_SESSION, model: MODEL, timestamp, seq })));
    expect(ticks.every((line) => line !== null)).toBe(true);
    expect(ticks.some((line) => line?.usage !== null && line?.usage !== undefined)).toBe(true);
    expect(ticks.some((line) => line?.role === 'user')).toBe(true);
    expect(ticks.some((line) => line?.blocks.some((block) => block.type === 'tool_result'))).toBe(true);
  });

  it('counts only the appends that succeed when one session write fails', async () => {
    const home = tempHome();
    const sessions = new SyntheticSessions({
      homeDir: home, codexSessionId: CODEX_SESSION, claudeSessionId: CLAUDE_SESSION, model: MODEL,
    });
    await sessions.init(timestamp);
    // Remove the Claude project directory so its append fails after Codex's succeeds.
    rmSync(dirname(sessions.paths.claudeFile), { recursive: true, force: true });

    await expect(sessions.appendOne(timestamp)).rejects.toThrow();
    expect(sessions.appended).toBe(1);
  });

  it('writes sessions the real Codex adapter ingests without a source write', async () => {
    const home = tempHome();
    const sessions = new SyntheticSessions({
      homeDir: home, codexSessionId: CODEX_SESSION, claudeSessionId: CLAUDE_SESSION, model: MODEL,
    });
    await sessions.init(timestamp);
    const adapter = createCodexAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const startedAt = new Date().toISOString();
    await adapter.connect({
      connectionId: 'soak:codex',
      workSessionId: 'soak-session',
      boundary: { startedAt, sourceCursor: null },
      captureContent: false,
      signal: new AbortController().signal,
    });
    try {
      const beforeContent = readFileSync(sessions.paths.codexFile, 'utf8');
      await sessions.appendOne(new Date().toISOString());
      const beforeStat = statSync(sessions.paths.codexFile);
      const events = await adapter.collect();
      expect(events.some((event: AdapterEvent) => event.type === 'metric.usage')).toBe(true);
      expect(readFileSync(sessions.paths.codexFile, 'utf8') + '\n').toContain(beforeContent);
      const afterStat = statSync(sessions.paths.codexFile);
      expect(afterStat.size).toBeGreaterThanOrEqual(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    } finally {
      await adapter.disconnect();
    }
  });

  it('writes sessions the real Claude adapter ingests without a source write', async () => {
    const home = tempHome();
    const sessions = new SyntheticSessions({
      homeDir: home, codexSessionId: CODEX_SESSION, claudeSessionId: CLAUDE_SESSION, model: MODEL,
    });
    await sessions.init(timestamp);
    const adapter = createClaudeCodeAdapter({ homeDir: home, discoveryIntervalMs: 0 });
    const startedAt = new Date().toISOString();
    await adapter.connect({
      connectionId: 'soak:claude',
      workSessionId: 'soak-session',
      boundary: { startedAt, sourceCursor: null },
      captureContent: false,
      signal: new AbortController().signal,
    });
    try {
      const beforeContent = readFileSync(sessions.paths.claudeFile, 'utf8');
      await sessions.appendOne(new Date().toISOString());
      const beforeStat = statSync(sessions.paths.claudeFile);
      const events = await adapter.collect();
      expect(events.some((event: AdapterEvent) => event.type === 'metric.usage')).toBe(true);
      expect(readFileSync(sessions.paths.claudeFile, 'utf8') + '\n').toContain(beforeContent);
      const afterStat = statSync(sessions.paths.claudeFile);
      expect(afterStat.size).toBeGreaterThanOrEqual(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    } finally {
      await adapter.disconnect();
    }
  });
});
