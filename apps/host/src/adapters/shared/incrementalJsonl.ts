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

export interface FileIdentity {
  dev: number;
  ino: number;
  birthtimeMs: number;
}

export function identityOf(info: Stats): FileIdentity {
  return { dev: info.dev, ino: info.ino, birthtimeMs: info.birthtimeMs };
}

export function isSameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  if (left.birthtimeMs !== 0 && right.birthtimeMs !== 0 && left.birthtimeMs !== right.birthtimeMs) return false;
  if (left.ino !== 0 && right.ino !== 0 && left.ino !== right.ino) return false;
  return left.dev === right.dev;
}

export class IncrementalJsonlTailer {
  private offset = 0;
  private partial = Buffer.alloc(0);
  private completeOffset = 0;
  private discardingLine = false;
  private observedSizeValue = 0;
  private identityValue: FileIdentity | null = null;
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

  /**
   * Byte offset of the last complete line. A partial record is re-read when the
   * tailer resumes so a line split across an eviction is never lost.
   */
  get checkpointPosition(): number {
    return this.completeOffset;
  }

  get observedSize(): number {
    return this.observedSizeValue;
  }

  get fileIdentity(): FileIdentity | null {
    return this.identityValue;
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
    this.identityValue = identityOf(info);
    this.restart(startAtEnd ? info.size : 0);
    this.observedSizeValue = info.size;
    this.malformed = 0;
    this.oversize = 0;
    this.blank = 0;
    this.seeded = true;
  }

  /**
   * Resumes from a saved byte offset (a cold checkpoint) without re-reading
   * earlier content. A file that shrank below the offset, or whose identity no
   * longer matches the checkpoint, is treated as replaced and restarts at 0.
   */
  async seedAt(offset: number, expectedIdentity?: FileIdentity | null, minimumSize = offset): Promise<boolean> {
    const info = await this.guard.statFile(this.path);
    const identity = identityOf(info);
    const requested = Math.max(0, Math.floor(offset));
    const resumed = (!expectedIdentity || isSameIdentity(expectedIdentity, identity)) && Math.max(requested, minimumSize) <= info.size;
    this.identityValue = identity;
    this.restart(resumed ? requested : 0);
    this.observedSizeValue = info.size;
    this.malformed = 0;
    this.blank = 0;
    this.seeded = true;
    return resumed;
  }

  /** Drops the checkpoint without touching the source file. */
  reset(): void {
    this.identityValue = null;
    this.restart();
    this.observedSizeValue = 0;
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

    const observed = await this.guard.statFile(this.path);
    if (this.identityValue && isSameIdentity(this.identityValue, identityOf(observed))
      && observed.size === this.offset && observed.size >= this.observedSizeValue) {
      return {
        records: [], bytesRead: 0, malformedLines: this.malformed, oversizeLines: this.oversize,
        blankLines: this.blank, truncated: false, rotated: false, atEnd: true,
      };
    }
    const handle = await this.guard.openReadOnly(this.path);
    let info: Stats;
    let nextIdentity: FileIdentity;
    let rotated: boolean;
    let truncated: boolean;
    let bytesRead = 0;
    let buffer: Buffer | undefined;
    try {
      info = await handle.stat();
      nextIdentity = identityOf(info);
      rotated = this.identityValue !== null && !isSameIdentity(this.identityValue, nextIdentity);
      truncated = !rotated && info.size < this.observedSizeValue;
      const offset = rotated || truncated ? 0 : this.offset;
      const toRead = Math.min(Math.max(0, info.size - offset), this.chunkBytes);
      if (toRead > 0) {
        buffer = Buffer.allocUnsafe(toRead);
        ({ bytesRead } = await handle.read(buffer, 0, toRead, offset));
      }
    } finally {
      await handle.close();
    }

    if (rotated || truncated) this.restart();
    this.identityValue = nextIdentity;
    this.observedSizeValue = info.size;
    const records: JsonlRecord[] = [];
    if (buffer && bytesRead > 0) {
      this.consume(buffer.subarray(0, bytesRead), records);
      this.offset += bytesRead;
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

  private restart(offset = 0): void {
    this.offset = offset;
    this.completeOffset = offset;
    this.partial = Buffer.alloc(0);
    this.discardingLine = false;
    this.lineNumber = 0;
  }

  private consume(chunk: Buffer, records: JsonlRecord[]): void {
    const data = this.partial.length > 0 ? Buffer.concat([this.partial, chunk]) : chunk;
    const dataOffset = this.offset - this.partial.length;
    let start = 0;
    let newline = data.indexOf(0x0a);
    while (newline !== -1) {
      if (this.discardingLine) {
        this.lineNumber++;
      } else {
        this.acceptLine(data.subarray(start, newline), records);
      }
      this.discardingLine = false;
      start = newline + 1;
      this.completeOffset = dataOffset + start;
      newline = data.indexOf(0x0a, start);
    }
    const remainder = data.subarray(start);
    if (!this.discardingLine && remainder.length > this.maxPartialBytes) {
      // Bound memory: an unterminated line larger than the buffer budget is
      // counted as oversize and dropped; the rest of the line is skipped until
      // its newline arrives so its tail is never parsed as a fresh record.
      this.oversize++;
      this.discardingLine = true;
    }
    this.partial = this.discardingLine ? Buffer.alloc(0) : Buffer.from(remainder);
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
