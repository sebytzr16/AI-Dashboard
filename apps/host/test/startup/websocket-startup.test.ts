import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@fastify/websocket', () => ({
  default: async (): Promise<void> => {
    throw new Error('websocket plugin failed');
  },
}));

import { buildApp } from '../../src/app.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it('reports the startup error when the WebSocket server was never installed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aidash-ws-startup-'));
  directories.push(directory);
  // The shutdown hook must not dereference an uninitialized WebSocket server and
  // mask the plugin failure that aborted startup.
  await expect(buildApp({ mode: 'demo', dataDir: directory, port: 0, bindAddress: null }))
    .rejects.toThrow('websocket plugin failed');
});
