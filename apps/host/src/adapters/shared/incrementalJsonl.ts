import type { Stats } from 'node:fs';
import type { PathGuard } from './pathGuard.js';

/**
 * Incremental JSONL reader for passive adapters.
 *
 * Reads by byte offset with a read-only handle, emits only complete lines,
 * keeps a bounded partial-line buffer, and detects truncation/rotation so the
 * caller can reseed. Never writes to the observed file.
 */

export const DEFAULT_READ_CHUNK_BYTES = 256 * 1024;
/** Budget for an unterminated line while waiting for its newline. */
export const MAX_PARTIAL_LINE_BYTES = 1024 * 1024;
/** Hard cap for a complete record; a complete line larger than this is skipped. */
export const MAX_LINE_BYTES = 1024 * 1024;

export interface JsonlRecord {
  value: unknown;
  /** 1-based physical line number within the current file generation. */
  lineNumber: number;
}

export interface JsonlPollResult {
  records: readonly JsonlRecord[];
  bytesRead: number;
  /** Cumulative count of lines that were not valid JSON. */
  malformedLines: number;
  /** Cumulative count of lines skipped for exceeding the complete-line cap. */
  oversizeLines: number;
  /** Cumulative count of blank lines (not treated as malformed). */
  blankLines: number;
  /** The same file shrank below the previous offset; the reader restarted at 0. */
  truncated: boolean;
  /** The file identity (device/inode/birthtime) changed; the reader restarted at 0. */
  rotated: boolean;
  atEnd: boolean;
}

interface FileIdentity {
  dev: number;
  ino: number;
  birthtimeMs: number;
}

function identityOf(info: Stats): FileIdentity {
  return { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs };
}

function isSameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  if (left.birthtimeMs !== 0 && right.birthtimeMs !== 0 && left.birthtimeMs !== right.birthtimeMs) return false;
  if (left.ino !== 0 && right.ino !== 0 && left.ino !== right.ino) return false;
  return left.dev === right.dev;
}

export class IncrementalJsonlTailer {
  private offset = 0;
  private partial = Buffer.alloc(0);
  private identity: FileIdentity | null = null;
  private lineNumber = 0;
  private malformed = 0;
  private oversize = 0;
  private blank = 0;
  private seeded = false;

  constructor(
    readonly path: string,
    private readonly guard: PathGuard,
    private readonly chunkBytes = DEFAULT_READ_CHUNK_BYTES,
    private readonly maxPartialBytes = MAX_PARTIAL_LINE_BYTES,
    private readonly maxLineBytes = MAX_LINE_BYTES,
  ) {
    if (chunkBytes <= 0) throw new Error('chunkBytes must be positive');
  }

  get position(): number {
    return this.offset;
  }

  get counters(): {
    malformedLines: number; oversizeLines: number; blankLines: number; lineNumber: number; partialBytes: number;
  } {
    return {
      malformedLines: this.malformed, oversizeLines: this.oversize, blankLines: this.blank,
      lineNumber: this.lineNumber, partialBytes: this.partial.length,
    };
  }

  /** Establishes a fresh checkpoint. `startAtEnd` seeds to the current EOF (T13). */
  async seed(startAtEnd = true): Promise<void> {
    const info = await this.guard.statFile(this.path);
    this.identity = identityOf(info);
    this.offset = startAtEnd ? info.size : 0;
    this.partial = Buffer.alloc(0);
    this.lineNumber = 0;
    this.malformed = 0;
    this.oversize = 0;
    this.blank = 0;
    this.seeded = true;
  }

  /** Drops the checkpoint without touching the source file. */
  reset(): void {
    this.identity = null;
    this.offset = 0;
    this.partial = Buffer.alloc(0);
    this.lineNumber = 0;
    this.malformed = 0;
    this.oversize = 0;
    this.blank = 0;
    this.seeded = false;
  }

  /**
   * Reads at most one bounded chunk and returns the complete JSON lines in it.
   * Throws only filesystem errors (missing file, denied path); callers isolate.
   */
  async poll(): Promise<JsonlPollResult> {
    if (!this.seeded) await this.seed(false);

    const info = await this.guard.statFile(this.path);
    const nextIdentity = identityOf(info);
    let rotated = false;
    let truncated = false;

    if (this.identity && !isSameIdentity(this.identity, nextIdentity)) {
      rotated = true;
      this.restart();
      this.identity = nextIdentity;
    } else if (info.size < this.offset) {
      truncated = true;
      this.restart();
      this.identity = nextIdentity;
    } else {
      this.identity = nextIdentity;
    }

    const available = Math.max(0, info.size - this.offset);
    const toRead = Math.min(available, this.chunkBytes);
    const records: JsonlRecord[] = [];
    let bytesRead = 0;

    if (toRead > 0) {
      const handle = await this.guard.openReadOnly(this.path);
      try {
        const buffer = Buffer.allocUnsafe(toRead);
        const result = await handle.read(buffer, 0, toRead, this.offset);
        bytesRead = result.bytesRead;
        if (bytesRead > 0) {
          this.consume(buffer.subarray(0, bytesRead), records);
          this.offset += bytesRead;
        }
      } finally {
        await handle.close();
      }
    }

    return {
      records,
      bytesRead,
      malformedLines: this.malformed,
      oversizeLines: this.oversize,
      blankLines: this.blank,
      truncated,
      rotated,
      atEnd: this.offset >= info.size,
    };
  }

  private restart(): void {
    this.offset = 0;
    this.partial = Buffer.alloc(0);
    this.lineNumber = 0;
  }

  private consume(chunk: Buffer, records: JsonlRecord[]): void {
    const data = this.partial.length > 0 ? Buffer.concat([this.partial, chunk]) : chunk;
    let start = 0;
    for (let index = 0; index < data.length; index++) {
      if (data[index] !== 0x0a) continue;
      this.acceptLine(data.subarray(start, index), records);
      start = index + 1;
    }
    const remainder = data.subarray(start);
    if (remainder.length === 0) {
      this.partial = Buffer.alloc(0);
      return;
    }
    if (remainder.length > this.maxPartialBytes) {
      // Bound memory: an unterminated line larger than the buffer budget is dropped.
      this.oversize++;
      this.partial = Buffer.alloc(0);
      return;
    }
    this.partial = Buffer.from(remainder);
  }

  private acceptLine(raw: Buffer, records: JsonlRecord[]): void {
    this.lineNumber++;
    if (raw.length > this.maxLineBytes) {
      // A complete record larger than the line cap is skipped so it can never
      // bypass the bounded line budget. The partial-buffer budget is separate.
      this.oversize++;
      return;
    }
    const text = raw.toString('utf8').replace(/\r$/, '').trim();
    if (text.length === 0) {
      this.blank++;
      return;
    }
    try {
      records.push({ value: JSON.parse(text) as unknown, lineNumber: this.lineNumber });
    } catch {
      this.malformed++;
    }
  }
}
