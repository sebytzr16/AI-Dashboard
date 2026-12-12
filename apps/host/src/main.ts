import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { formatStartupLine, loadEnvConfig } from './app/config.js';
import { readNetworkProfiles } from './network/networkProfile.js';
import { SettingsService } from './settings/SettingsService.js';

try {
  const env = loadEnvConfig();
  const settings = new SettingsService();
  const warnings = [...env.warnings, ...settings.configWarnings()];
  // Emit before listening: a host that cannot bind still reports why its
  // configuration was replaced with safe defaults.
  if (warnings.length > 0) console.warn(formatStartupLine(env.mode, null, warnings));
  const app = await buildApp({
    staticRoot: fileURLToPath(new URL('../../dashboard/dist/', import.meta.url)),
    mode: env.mode,
    dev: env.dev,
    demoScenario: env.demoScenario,
    configWarnings: env.warnings,
    settings,
    networkProfiles: readNetworkProfiles,
  });
  try {
    const address = await app.listenHost();
    const close = () => void app.close().catch(() => { process.exitCode = 1; });
    console.info(formatStartupLine(env.mode, address, []));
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
