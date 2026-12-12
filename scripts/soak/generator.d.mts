export interface CodexSeedOptions {
  sessionId: string;
  model: string;
  timestamp: string;
}

export interface CodexTickOptions extends CodexSeedOptions {
  seq: number;
}

export interface ClaudeSeedOptions {
  sessionId: string;
  model: string;
  timestamp: string;
}

export interface ClaudeTickOptions extends ClaudeSeedOptions {
  seq: number;
}

export function createCodexSeedLine(options: CodexSeedOptions): Record<string, unknown>;
export function createCodexTickLine(options: CodexTickOptions): Record<string, unknown>;
export function createClaudeSeedLine(options: ClaudeSeedOptions): Record<string, unknown>;
export function createClaudeTickLine(options: ClaudeTickOptions): Record<string, unknown>;

export interface SyntheticSessionsOptions {
  homeDir: string;
  codexSessionId: string;
  claudeSessionId: string;
  model: string;
}

export interface SyntheticSessionsStartOptions {
  ratePerSecond?: number;
  onError?: (error: unknown) => void;
}

export declare class SyntheticSessions {
  constructor(options: SyntheticSessionsOptions);
  readonly paths: { codexFile: string; claudeFile: string };
  readonly appended: number;
  init(timestamp?: string): Promise<void>;
  appendOne(timestamp?: string): Promise<void>;
  start(options?: SyntheticSessionsStartOptions): void;
  stop(): Promise<void>;
}
