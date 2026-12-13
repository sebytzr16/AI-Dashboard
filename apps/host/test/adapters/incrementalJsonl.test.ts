import { appendFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { IncrementalJsonlTailer, MAX_LINE_BYTES } from '../../src/adapters/shared/incrementalJsonl.js';
import { PathGuard } from '../../src/adapters/shared/pathGuard.js';
import { cleanupTempDirs, makeHome } from './support.js';

afterAll(cleanupTempDirs);

describe('IncrementalJsonlTailer', () => {
  it('T1 emits only complete lines and buffers a partial tail', async () => {
    const root = await makeHome('jsonl-partial');
    const file = join(root, 'log.jsonl');
    await writeFile(file, '{"a":1}\n{"b":2', 'utf8');

    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }));
    await tailer.seed(false);

    const first = await tailer.poll();
    expect(first.records.map((record) => record.value)).toEqual([{ a: 1 }]);
    expect(tailer.counters.partialBytes).toBeGreaterThan(0);
    expect(first.malformedLines).toBe(0);

    await appendFile(file, '}\n', 'utf8');
    const second = await tailer.poll();
    expect(second.records.map((record) => record.value)).toEqual([{ b: 2 }]);
    expect(second.malformedLines).toBe(0);
  });

  it('T2 detects truncation and reseeds from the new start', async () => {
    const root = await makeHome('jsonl-truncate');
    const file = join(root, 'log.jsonl');
    await writeFile(file, '{"n":1}\n{"n":2}\n{"n":3}\n', 'utf8');

    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }));
    await tailer.seed(false);
    const first = await tailer.poll();
    expect(first.records).toHaveLength(3);

    await writeFile(file, '{"n":9}\n', 'utf8');
    const second = await tailer.poll();
    expect(second.truncated).toBe(true);
    expect(second.rotated).toBe(false);
    expect(second.records.map((record) => record.value)).toEqual([{ n: 9 }]);
  });

  it('bounds each read chunk and never loses records across polls', async () => {
    const root = await makeHome('jsonl-chunk');
    const file = join(root, 'log.jsonl');
    const values = Array.from({ length: 6 }, (_, index) => ({ index, value: 'x'.repeat(20) }));
    await writeFile(file, values.map((value) => `${JSON.stringify(value)}\n`).join(''), 'utf8');

    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }), 32);
    await tailer.seed(false);
    const seen: unknown[] = [];
    let polls = 0;
    while (polls < 20) {
      const result = await tailer.poll();
      expect(result.bytesRead).toBeLessThanOrEqual(32);
      seen.push(...result.records.map((record) => record.value));
      polls++;
      if (result.atEnd) break;
    }
    expect(seen).toHaveLength(values.length);
    expect(seen).toEqual(values);
  });

  it('resumes at the last complete line so a record split across an eviction is not lost', async () => {
    const root = await makeHome('jsonl-checkpoint-partial');
    const file = join(root, 'log.jsonl');
    await writeFile(file, '{"a":1}\n{"b":', 'utf8');
    const guard = new PathGuard({ roots: [root] });

    const first = new IncrementalJsonlTailer(file, guard);
    await first.seed(false);
    const initial = await first.poll();
    expect(initial.records.map((record) => record.value)).toEqual([{ a: 1 }]);
    expect(first.counters.partialBytes).toBeGreaterThan(0);
    const checkpoint = first.checkpointPosition;
    const identity = first.fileIdentity;
    expect(checkpoint).toBeLessThan(first.position);

    first.reset();
    await appendFile(file, '2}\n', 'utf8');

    const resumed = new IncrementalJsonlTailer(file, guard);
    await resumed.seedAt(checkpoint, identity);
    const next = await resumed.poll();
    expect(next.records.map((record) => record.value)).toEqual([{ b: 2 }]);
    expect(next.malformedLines).toBe(0);
  });

  it('restarts at zero when the file identity differs from the checkpoint', async () => {
    const root = await makeHome('jsonl-checkpoint-identity');
    const file = join(root, 'log.jsonl');
    await writeFile(file, '{"old":1}\n', 'utf8');
    const guard = new PathGuard({ roots: [root] });

    const first = new IncrementalJsonlTailer(file, guard);
    await first.seed(false);
    await first.poll();
    const checkpoint = first.checkpointPosition;
    const identity = first.fileIdentity;
    expect(checkpoint).toBeGreaterThan(0);

    const replacement = join(root, 'replacement.jsonl');
    await writeFile(replacement, '{"new":1}\n', 'utf8');
    await unlink(file);
    await rename(replacement, file);

    const resumed = new IncrementalJsonlTailer(file, guard);
    await resumed.seedAt(checkpoint, identity);
    expect(resumed.position).toBe(0);
    const next = await resumed.poll();
    expect(next.records.map((record) => record.value)).toEqual([{ new: 1 }]);
  });

  it('skips malformed and blank lines with counters', async () => {
    const root = await makeHome('jsonl-malformed');
    const file = join(root, 'log.jsonl');
    await writeFile(file, '{"ok":1}\nnot-json\n\n{"ok":2}\n', 'utf8');

    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }));
    await tailer.seed(false);
    const result = await tailer.poll();
    expect(result.records.map((record) => record.value)).toEqual([{ ok: 1 }, { ok: 2 }]);
    expect(result.malformedLines).toBe(1);
    expect(result.blankLines).toBe(1);
  });

  it('emits a complete line just under the line cap even when the partial budget is tiny', async () => {
    const root = await makeHome('jsonl-line-cap');
    const file = join(root, 'log.jsonl');
    const line = JSON.stringify({ blob: 'x'.repeat(MAX_LINE_BYTES - 4096) });
    expect(line.length).toBeLessThan(MAX_LINE_BYTES);
    await writeFile(file, `${line}\n`, 'utf8');

    // The partial budget is only for an unterminated tail; it must not cap a
    // complete valid record. A single large chunk delivers the whole line.
    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }), 2 * MAX_LINE_BYTES, 1024);
    await tailer.seed(false);
    const result = await tailer.poll();
    expect(result.records).toHaveLength(1);
    expect(result.malformedLines).toBe(0);
    expect(result.oversizeLines).toBe(0);
  });

  it('skips a complete line over the line cap and counts it as oversize', async () => {
    const root = await makeHome('jsonl-oversize-line');
    const file = join(root, 'log.jsonl');
    const line = JSON.stringify({ blob: 'x'.repeat(MAX_LINE_BYTES + 1) });
    await writeFile(file, `${line}\n`, 'utf8');

    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }), 2 * MAX_LINE_BYTES);
    await tailer.seed(false);
    const result = await tailer.poll();
    expect(result.records).toHaveLength(0);
    expect(result.oversizeLines).toBe(1);
    expect(result.malformedLines).toBe(0);
  });

  it('seeds at EOF with seed(true) so pre-existing lines are skipped', async () => {
    const root = await makeHome('jsonl-seed-end');
    const file = join(root, 'log.jsonl');
    await writeFile(file, '{"n":1}\n{"n":2}\n', 'utf8');

    const tailer = new IncrementalJsonlTailer(file, new PathGuard({ roots: [root] }));
    await tailer.seed(true);
    const first = await tailer.poll();
    expect(first.records).toHaveLength(0);

    await appendFile(file, '{"n":3}\n', 'utf8');
    const second = await tailer.poll();
    expect(second.records.map((record) => record.value)).toEqual([{ n: 3 }]);
  });
});
