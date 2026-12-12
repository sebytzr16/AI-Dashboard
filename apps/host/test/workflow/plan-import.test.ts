import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanImportRequest } from '@aidash/contracts';
import { MAX_PLAN_REVISIONS, PlanStore } from '../../src/db/PlanStore.js';
import { parsePlanDocument } from '../../src/workflow/PlanImporter.js';
import type { PlanDraft } from '../../src/workflow/PlanImporter.js';

function parse(request: PlanImportRequest): PlanDraft {
  const result = parsePlanDocument(request);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.draft;
}

function countCodes(draft: PlanDraft): string[] {
  return draft.warnings.map((warning) => warning.code);
}

describe('Markdown plan import', () => {
  it('turns headings into sections and checkboxes/numbered items into declared tasks', () => {
    const draft = parse({
      format: 'markdown',
      content: [
        '# Release plan',
        '',
        '## Phase 1',
        '- [ ] Set up schema',
        '- [x] Write the docs',
        '1. Wire the API',
        '',
        '## Phase 2',
        '* [ ] Ship it',
      ].join('\n'),
    });

    expect(draft.title).toBe('Release plan');
    expect(draft.id).toBe('plan:release-plan');
    expect(draft.nodes.map((node) => node.kind)).toEqual([
      'section', 'task', 'task', 'task', 'section', 'task',
    ]);
    expect(draft.nodes.filter((node) => node.kind === 'task').map((node) => node.status))
      .toEqual(['queued', 'completed', 'unknown', 'queued']);
    expect(draft.counts).toEqual({
      queued: 2, active: 0, reviewing: 0, blocked: 0, completed: 1, failed: 0, unknown: 1,
    });
    expect(draft.taskCount).toBe(4);
    expect(draft.sectionCount).toBe(2);
    expect(draft.nodes[1]?.parentId).toBe(draft.nodes[0]?.id);
    expect(draft.nodes[5]?.parentId).toBe(draft.nodes[4]?.id);
    expect(countCodes(draft)).toContain('declared_completion');
  });

  it('derives stable ids from titles so reordering keeps nodes addressable', () => {
    const first = parse({ format: 'markdown', content: '# Plan\n- [ ] Alpha\n- [ ] Beta' });
    const second = parse({ format: 'markdown', content: '# Plan\n- [ ] Beta\n- [ ] Alpha' });

    expect(first.nodes.map((node) => node.id).sort()).toEqual(second.nodes.map((node) => node.id).sort());
    expect(second.nodes.map((node) => node.title)).toEqual(['Beta', 'Alpha']);
  });

  it('ignores task-shaped lines inside fenced code blocks', () => {
    const draft = parse({
      format: 'markdown',
      content: [
        '# Plan',
        '```md',
        '- [ ] Not a task',
        '# Not a heading',
        '```',
        '- [ ] Real task',
      ].join('\n'),
    });

    expect(draft.taskCount).toBe(1);
    expect(draft.nodes.filter((node) => node.kind === 'task').map((node) => node.title)).toEqual(['Real task']);
  });

  it('supports documents without a title and warns instead of inventing one', () => {
    const draft = parse({
      format: 'markdown',
      content: '- [ ] Untitled work',
      fileName: 'work-plan.md',
    });
    expect(draft.title).toBe('work-plan');
    expect(countCodes(draft)).toContain('no_title');
    expect(draft.sourceName).toBe('work-plan.md');
  });

  it('gives duplicate titles distinct ids and warns about the collision', () => {
    const draft = parse({ format: 'markdown', content: '# Plan\n- [ ] Same\n- [ ] Same' });
    const ids = draft.nodes.map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(countCodes(draft)).toContain('duplicate_title');
  });

  it('keeps titles without an ASCII slug distinct instead of merging them as untitled', () => {
    const first = parse({ format: 'markdown', content: '# 設計\n- [ ] タスク' });
    const second = parse({ format: 'markdown', content: '# 概要\n- [ ] 作業' });
    expect(first.id).toMatch(/^plan:untitled-[0-9a-f]{8}$/);
    expect(second.id).toMatch(/^plan:untitled-[0-9a-f]{8}$/);
    expect(first.id).not.toBe(second.id);

    const reimport = parse({ format: 'markdown', content: '# 設計\n- [x] タスク' });
    expect(reimport.id).toBe(first.id);
  });

  it('caps the node count instead of accepting an unbounded document', () => {
    const content = ['# Huge plan', ...Array.from({ length: 600 }, (_, index) => `- [ ] Task ${index}`)].join('\n');
    const draft = parse({ format: 'markdown', content });
    expect(draft.nodes).toHaveLength(512);
    expect(draft.taskCount).toBe(512);
    expect(countCodes(draft)).toContain('node_limit');
  });
});

describe('JSON plan import', () => {
  it('accepts the documented node shape and keeps declared state', () => {
    const draft = parse({
      format: 'json',
      content: JSON.stringify({
        id: 'plan:release',
        title: 'Release',
        nodes: [
          { id: 'design', title: 'Design the schema', status: 'completed' },
          { title: 'Build the API', dependsOn: ['design'] },
          { title: 'Broken link', dependsOn: ['missing'] },
        ],
      }),
    });

    expect(draft.id).toBe('plan:release');
    expect(draft.title).toBe('Release');
    expect(draft.nodes.map((node) => node.id)).toEqual(['design', 'task:build-the-api', 'task:broken-link']);
    expect(draft.nodes[1]?.dependsOn).toEqual(['design']);
    expect(draft.nodes[2]?.dependsOn).toEqual([]);
    expect(countCodes(draft)).toContain('dangling_dependency');
  });

  it('rejects cycles, malformed JSON and unknown roots', () => {
    const cycle = parse({
      format: 'json',
      content: JSON.stringify({
        title: 'Cycle',
        nodes: [
          { id: 'a', title: 'A', dependsOn: ['b'] },
          { id: 'b', title: 'B', dependsOn: ['a'] },
        ],
      }),
    });
    expect(countCodes(cycle)).toContain('dependency_cycle');
    expect(cycle.nodes.flatMap((node) => node.dependsOn).length).toBe(1);

    expect(parsePlanDocument({ format: 'json', content: '{' })).toMatchObject({ ok: false, code: 'invalid_json' });
    expect(parsePlanDocument({ format: 'json', content: '[]' })).toMatchObject({ ok: false, code: 'invalid_json' });
  });

  it('breaks self-parent and cyclic parent links so parent chains terminate', () => {
    const draft = parse({
      format: 'json',
      content: JSON.stringify({
        title: 'Parent loops',
        nodes: [
          { id: 'a', title: 'A', parentId: 'a' },
          { id: 'b', title: 'B', parentId: 'c' },
          { id: 'c', title: 'C', parentId: 'b' },
          { id: 'd', title: 'D', parentId: 'b' },
        ],
      }),
    });

    const byId = new Map(draft.nodes.map((node) => [node.id, node]));
    expect(byId.get('a')?.parentId).toBeNull();
    expect(countCodes(draft)).toContain('dangling_parent');
    for (const node of draft.nodes) {
      const seen = new Set([node.id]);
      let current = node.parentId;
      while (current !== null) {
        expect(seen.has(current)).toBe(false);
        seen.add(current);
        current = byId.get(current)?.parentId ?? null;
      }
    }
  });

  it('rejects content above the 256 KB cap', () => {
    const result = parsePlanDocument({
      format: 'markdown',
      content: `# Plan\n${'x'.repeat(256 * 1024)}`,
    });
    expect(result).toMatchObject({ ok: false, code: 'plan_too_large' });
  });
});

describe('PlanStore revisions', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('stores each re-import as a new revision and keeps history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-plans-'));
    dirs.push(dir);
    const store = new PlanStore({ path: join(dir, 'plans.sqlite') });
    const draft = parse({ format: 'markdown', content: '# Plan\n- [ ] Alpha' });

    const first = await store.save(draft);
    expect(first.plan.revision).toBe(1);
    expect(first.previousRevisions).toBe(0);

    const second = await store.save(draft);
    expect(second.plan.revision).toBe(2);
    expect(second.previousRevisions).toBe(1);

    const history = await store.history(draft.id);
    expect(history.map((plan) => plan.revision)).toEqual([1, 2]);
    expect(history[1]?.nodes[0]?.title).toBe('Alpha');

    const inspected = await store.inspect(draft.id);
    expect(inspected).toEqual({ revision: 3, previousRevisions: 2 });

    await store.close();
  });

  it('rejects a different document reusing a title-derived plan id and keeps an explicit id as a revision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-plans-'));
    dirs.push(dir);
    const store = new PlanStore({ path: join(dir, 'plans.sqlite') });
    const first = parse({ format: 'markdown', content: '# Same title\n- [ ] Alpha' });
    const different = parse({ format: 'markdown', content: '# Same title\n- [ ] Beta' });

    await store.save(first);
    await expect(store.save(different)).rejects.toMatchObject({ name: 'PlanIdConflictError' });
    expect((await store.history(first.id)).map((plan) => plan.revision)).toEqual([1]);

    const explicit = parse({ format: 'markdown', content: '# Same title\n- [ ] Beta', planId: first.id });
    const saved = await store.save(explicit);
    expect(saved.plan.revision).toBe(2);

    await store.close();
  });

  it('does not create the database for an inspection-only preview', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-plans-'));
    dirs.push(dir);
    const path = join(dir, 'plans.sqlite');
    const store = new PlanStore({ path });

    await expect(store.inspect('plan:preview')).resolves.toEqual({ revision: 1, previousRevisions: 0 });
    expect(existsSync(path)).toBe(false);

    await store.close();
  });

  it('caps retained revisions per plan id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidash-plans-'));
    dirs.push(dir);
    const store = new PlanStore({ path: join(dir, 'plans.sqlite') });
    const draft = parse({ format: 'markdown', content: '# Capped\n- [ ] Alpha' });

    for (let index = 0; index < MAX_PLAN_REVISIONS + 2; index += 1) await store.save(draft);

    const history = await store.history(draft.id);
    expect(history).toHaveLength(MAX_PLAN_REVISIONS);
    expect(history[0]?.revision).toBe(3);
    expect(history[history.length - 1]?.revision).toBe(MAX_PLAN_REVISIONS + 2);

    await store.close();
  });
});
