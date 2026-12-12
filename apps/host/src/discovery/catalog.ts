import { join } from 'node:path';
import type { Id } from '@aidash/contracts';
import { clineRoots, kiloRoots, rooRoots } from '../adapters/cline/paths.js';
import { commandCodeRoots } from '../adapters/command-code/paths.js';
import { copilotRoots } from '../adapters/copilot/paths.js';
import { dshRoots } from '../adapters/dsh/paths.js';
import { geminiRoots, qwenRoots } from '../adapters/gemini/paths.js';
import { lmStudioRoots } from '../adapters/lmstudio/paths.js';
import { openCodeDatabaseCandidates } from '../adapters/opencode/paths.js';

export type ToolCatalogKind = 'cli' | 'ide' | 'extension' | 'desktop' | 'local-llm';
export type ToolTelemetry = 'adapter' | 'detect-only';
export type CatalogPathKind = 'directory' | 'database';
export type CatalogPlatform = 'win32' | 'darwin' | 'linux';

export interface CatalogPath {
  path: string;
  kind: CatalogPathKind;
}

/** Injected host facts. No path may be derived from anything outside this context. */
export interface CatalogContext {
  home: string;
  appData: string | null;
  localAppData: string | null;
  env: NodeJS.ProcessEnv;
  platform: CatalogPlatform;
}

export interface ToolCatalogEntry {
  integrationId: Id;
  name: string;
  kind: ToolCatalogKind;
  telemetry: ToolTelemetry;
  locations: (ctx: CatalogContext) => readonly CatalogPath[];
}

/** Editors whose per-extension globalStorage directory is probed. */
const EDITORS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium', 'Trae', 'Kiro'] as const;

/** <userconfig> per platform; null when the platform cannot supply one. */
function userConfigDirectory(ctx: CatalogContext): string | null {
  if (ctx.platform === 'win32') return ctx.appData;
  if (ctx.platform === 'darwin') return join(ctx.home, 'Library', 'Application Support');
  const configured = ctx.env.XDG_CONFIG_HOME;
  return configured && configured.length > 0 ? configured : join(ctx.home, '.config');
}

function directory(path: string): CatalogPath {
  return { path, kind: 'directory' };
}

function userConfigLocation(ctx: CatalogContext, ...segments: string[]): CatalogPath | null {
  const base = userConfigDirectory(ctx);
  return base ? directory(join(base, ...segments)) : null;
}

function editorExtensionLocations(ctx: CatalogContext, extensionId: string): CatalogPath[] {
  const base = userConfigDirectory(ctx);
  if (!base) return [];
  return EDITORS.map((editor) => directory(join(base, editor, 'User', 'globalStorage', extensionId)));
}

function definedPaths(...paths: readonly (CatalogPath | null)[]): CatalogPath[] {
  return paths.filter((path): path is CatalogPath => path !== null);
}

/**
 * The options every adapter roots helper accepts. Discovery and the passive
 * adapters must resolve the same candidates, so both use the same helper with
 * facts from the injected host context only.
 */
function adapterPathOptions(ctx: CatalogContext): {
  home: string; appData: string | null; env: NodeJS.ProcessEnv; platform: NodeJS.Platform;
} {
  return { home: ctx.home, appData: ctx.appData, env: ctx.env, platform: ctx.platform };
}

/** Exact directories, stat-checked as directories by discovery. */
function rootDirectories(roots: readonly string[]): CatalogPath[] {
  return roots.map((root) => directory(root));
}

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  // Adapters with live telemetry (some are being built in parallel).
  {
    integrationId: 'claude',
    name: 'Claude Code',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => [directory(join(ctx.home, '.claude', 'projects'))],
  },
  {
    integrationId: 'codex',
    name: 'Codex',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => [directory(join(ctx.home, '.codex', 'sessions'))],
  },
  {
    integrationId: 'opencode',
    name: 'OpenCode',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => openCodeDatabaseCandidates({ home: ctx.home, appData: ctx.appData, env: ctx.env })
      .map((path): CatalogPath => ({ path, kind: 'database' })),
  },
  {
    integrationId: 'dsh',
    name: 'DeepSeek Harness',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(dshRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'command-code',
    name: 'Command Code',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(commandCodeRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'gemini',
    name: 'Gemini CLI',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(geminiRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'qwen',
    name: 'Qwen Code',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(qwenRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'copilot',
    name: 'GitHub Copilot CLI',
    kind: 'cli',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(copilotRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'lmstudio',
    name: 'LM Studio',
    kind: 'local-llm',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(lmStudioRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'cline',
    name: 'Cline',
    kind: 'extension',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(clineRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'roo',
    name: 'Roo Code',
    kind: 'extension',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(rooRoots(adapterPathOptions(ctx))),
  },
  {
    integrationId: 'kilo',
    name: 'Kilo Code',
    kind: 'extension',
    telemetry: 'adapter',
    locations: (ctx) => rootDirectories(kiloRoots(adapterPathOptions(ctx))),
  },

  // Detected only: the path proves the tool is installed, but no telemetry adapter exists yet.
  {
    integrationId: 'copilot-chat',
    name: 'GitHub Copilot Chat',
    kind: 'extension',
    telemetry: 'detect-only',
    locations: (ctx) => editorExtensionLocations(ctx, 'github.copilot-chat'),
  },
  {
    integrationId: 'cursor',
    name: 'Cursor',
    kind: 'ide',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      directory(join(ctx.home, '.cursor')),
      userConfigLocation(ctx, 'Cursor'),
    ),
  },
  {
    integrationId: 'windsurf',
    name: 'Windsurf',
    kind: 'ide',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      directory(join(ctx.home, '.codeium', 'windsurf')),
      userConfigLocation(ctx, 'Windsurf'),
    ),
  },
  {
    integrationId: 'continue',
    name: 'Continue',
    kind: 'extension',
    telemetry: 'detect-only',
    locations: (ctx) => [directory(join(ctx.home, '.continue'))],
  },
  {
    integrationId: 'aider',
    name: 'Aider',
    kind: 'cli',
    telemetry: 'detect-only',
    locations: (ctx) => [directory(join(ctx.home, '.aider'))],
  },
  {
    integrationId: 'amp',
    name: 'Amp',
    kind: 'cli',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      directory(join(ctx.home, '.local', 'share', 'amp')),
      directory(join(ctx.home, '.config', 'amp')),
      ctx.appData ? directory(join(ctx.appData, 'amp')) : null,
    ),
  },
  {
    integrationId: 'zed',
    name: 'Zed',
    kind: 'ide',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      userConfigLocation(ctx, 'Zed'),
      directory(join(ctx.home, '.local', 'share', 'zed')),
    ),
  },
  {
    integrationId: 'kiro',
    name: 'Kiro',
    kind: 'ide',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      directory(join(ctx.home, '.kiro')),
      userConfigLocation(ctx, 'Kiro'),
    ),
  },
  {
    integrationId: 'trae',
    name: 'Trae',
    kind: 'ide',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      directory(join(ctx.home, '.trae')),
      userConfigLocation(ctx, 'Trae'),
    ),
  },
  {
    integrationId: 'goose',
    name: 'Goose',
    kind: 'cli',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      directory(join(ctx.home, '.local', 'share', 'goose')),
      ctx.appData ? directory(join(ctx.appData, 'Block', 'goose')) : null,
    ),
  },
  {
    integrationId: 'crush',
    name: 'Crush',
    kind: 'cli',
    telemetry: 'detect-only',
    locations: (ctx) => [
      directory(join(ctx.home, '.local', 'share', 'crush')),
      directory(join(ctx.home, '.crush')),
    ],
  },
  {
    integrationId: 'junie',
    name: 'JetBrains Junie',
    kind: 'extension',
    telemetry: 'detect-only',
    locations: (ctx) => [directory(join(ctx.home, '.junie'))],
  },
  {
    integrationId: 'augment',
    name: 'Augment Code',
    kind: 'extension',
    telemetry: 'detect-only',
    locations: (ctx) => editorExtensionLocations(ctx, 'augment.vscode-augment'),
  },
  {
    integrationId: 'openhands',
    name: 'OpenHands',
    kind: 'cli',
    telemetry: 'detect-only',
    locations: (ctx) => [directory(join(ctx.home, '.openhands'))],
  },
  {
    integrationId: 'factory',
    name: 'Factory Droid',
    kind: 'cli',
    telemetry: 'detect-only',
    locations: (ctx) => [directory(join(ctx.home, '.factory'))],
  },
  {
    integrationId: 'ollama',
    name: 'Ollama',
    kind: 'local-llm',
    telemetry: 'detect-only',
    locations: (ctx) => [directory(join(ctx.home, '.ollama'))],
  },
  {
    integrationId: 'jan',
    name: 'Jan',
    kind: 'desktop',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(
      ctx.appData ? directory(join(ctx.appData, 'jan.ai.app')) : null,
      userConfigLocation(ctx, 'Jan'),
      directory(join(ctx.home, 'jan')),
    ),
  },
  {
    integrationId: 'claude-desktop',
    name: 'Claude Desktop',
    kind: 'desktop',
    telemetry: 'detect-only',
    locations: (ctx) => definedPaths(userConfigLocation(ctx, 'Claude')),
  },
];

/** True when the tool is declared in the catalog as detected-only (no live adapter yet). */
export function isDetectOnly(integrationId: Id): boolean {
  return TOOL_CATALOG.some((entry) => entry.integrationId === integrationId && entry.telemetry === 'detect-only');
}
