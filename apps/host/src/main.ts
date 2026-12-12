import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { resolveMode } from './app/config.js';
import { readNetworkProfiles } from './network/networkProfile.js';
import { SettingsService } from './settings/SettingsService.js';

try {
  const mode = resolveMode();
  const settings = new SettingsService();
  const app = await buildApp({
    staticRoot: fileURLToPath(new URL('../../dashboard/dist/', import.meta.url)),
    mode,
    dev: process.env.AIDASH_DEV === '1',
    settings,
    networkProfiles: readNetworkProfiles,
  });
  try {
    const address = await app.listenHost();
    const close = () => void app.close().catch(() => { process.exitCode = 1; });
    console.info(`AI Dashboard (${mode}) listening at ${address}`);
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    await app.close();
    throw error;
  }
} catch (error) {
  console.error('AI Dashboard host failed to start:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
}
