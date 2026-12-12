import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { formatStartupLine, loadEnvConfig } from '../../src/app/config.js';
import { SettingsService } from '../../src/settings/SettingsService.js';
import { defaultSettings } from '../../src/settings/schema.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'aidash-config-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('environment config validation', () => {
  it('accepts documented values without warnings', () => {
    expect(loadEnvConfig({ AIDASH_MODE: ' DEMO ', AIDASH_DEV: '1', AIDASH_SCENARIO: 'Swarm20' }))
      .toEqual({ mode: 'demo', dev: true, demoScenario: 'swarm20', warnings: [] });
  });

  it('treats missing or empty values as defaults without warnings', () => {
    expect(loadEnvConfig({})).toEqual({ mode: 'live', dev: false, demoScenario: 'founder', warnings: [] });
    expect(loadEnvConfig({ AIDASH_MODE: '', AIDASH_DEV: '', AIDASH_SCENARIO: '' }).warnings).toEqual([]);
  });

  it('falls back to safe defaults and names every invalid variable', () => {
    const result = loadEnvConfig({ AIDASH_MODE: 'production', AIDASH_DEV: 'yes', AIDASH_SCENARIO: 'mystery' });
    expect(result).toMatchObject({ mode: 'live', dev: false, demoScenario: 'founder' });
    expect(result.warnings).toHaveLength(3);
    const joined = result.warnings.join('\n');
    expect(joined).toContain('AIDASH_MODE');
    expect(joined).toContain('AIDASH_DEV');
    expect(joined).toContain('AIDASH_SCENARIO');
  });

  it('accepts the historic unsupported-telemetry scenario alias', () => {
    expect(loadEnvConfig({ AIDASH_SCENARIO: 'unsupported-telemetry' }))
      .toMatchObject({ demoScenario: 'unsupported', warnings: [] });
    expect(loadEnvConfig({ AIDASH_DEV: '0' })).toMatchObject({ dev: false, warnings: [] });
  });
});

describe('settings file validation', () => {
  it('moves an unparsable settings file aside and starts from defaults', () => {
    const file = join(dataDir, 'settings.json');
    writeFileSync(file, '{ not json', 'utf8');

    const service = new SettingsService({ dataDir });

    expect(service.read()).toEqual(defaultSettings());
    expect(existsSync(file)).toBe(false);
    const backups = readdirSync(dataDir).filter((name) => name.startsWith('settings.json.bad-'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dataDir, backups[0]!), 'utf8')).toBe('{ not json');
    const warnings = service.configWarnings().join('\n');
    expect(warnings).toContain('settings.json');
    expect(warnings).not.toContain(dataDir);
  });

  it('leaves a temporarily unreadable settings file in place', () => {
    const file = join(dataDir, 'settings.json');
    // A directory cannot be read as a file, but it is not a damaged document.
    mkdirSync(file);

    const service = new SettingsService({ dataDir });

    expect(service.read()).toEqual(defaultSettings());
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(dataDir).filter((name) => name.startsWith('settings.json.bad-'))).toEqual([]);
    const warnings = service.configWarnings().join('\n');
    expect(warnings).toContain('settings.json');
    expect(warnings).not.toContain('was moved');
  });

  it('moves a valid JSON document that is not an object aside', () => {
    const file = join(dataDir, 'settings.json');
    writeFileSync(file, '[1,2]', 'utf8');

    const service = new SettingsService({ dataDir });

    expect(service.read()).toEqual(defaultSettings());
    expect(existsSync(file)).toBe(false);
    const backups = readdirSync(dataDir).filter((name) => name.startsWith('settings.json.bad-'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dataDir, backups[0]!), 'utf8')).toBe('[1,2]');
    expect(service.configWarnings().join('\n')).toContain('JSON object');
  });

  it('reports each invalid field and keeps the valid fields', () => {
    const file = join(dataDir, 'settings.json');
    writeFileSync(file, JSON.stringify({
      port: 70_000,
      theme: 'light',
      privacyMode: true,
      notifications: { ...defaultSettings().notifications, sound: 'loud' },
      mystery: true,
    }), 'utf8');

    const service = new SettingsService({ dataDir });

    expect(service.read()).toMatchObject({
      port: 4317,
      theme: 'dark',
      privacyMode: true,
      notifications: { ...defaultSettings().notifications, sound: false },
      agentRoles: defaultSettings().agentRoles,
    });
    const warnings = service.configWarnings().join('\n');
    expect(warnings).toContain('port');
    expect(warnings).toContain('theme');
    expect(warnings).toContain('notifications.sound');
    expect(warnings).toContain('mystery');
    expect(existsSync(file)).toBe(true);
  });
});

describe('startup log line', () => {
  it('names every invalid env and settings value', () => {
    writeFileSync(join(dataDir, 'settings.json'), '{ not json', 'utf8');
    const env = loadEnvConfig({ AIDASH_MODE: 'production', AIDASH_DEV: 'yes' });
    const service = new SettingsService({ dataDir });
    const line = formatStartupLine(env.mode, null, [...env.warnings, ...service.configWarnings()]);
    expect(line).toContain('AIDASH_MODE');
    expect(line).toContain('AIDASH_DEV');
    expect(line).toContain('settings.json');
    expect(line).toContain('config warnings');
  });

  it('omits the warning suffix when the configuration is valid', () => {
    expect(formatStartupLine('demo', '127.0.0.1:4317', [])).toBe('AI Dashboard (demo) listening at 127.0.0.1:4317');
  });
});

describe('health config warnings', () => {
  it('reports env and settings problems from GET /api/v1/health', async () => {
    vi.stubEnv('AIDASH_MODE', 'production');
    vi.stubEnv('AIDASH_DEV', '');
    vi.stubEnv('AIDASH_SCENARIO', '');
    writeFileSync(join(dataDir, 'settings.json'), '{ not json', 'utf8');
    const app = await buildApp({ mode: 'demo', dataDir, configWarnings: loadEnvConfig().warnings });
    try {
      const response = await app.inject('/api/v1/health');
      expect(response.statusCode).toBe(200);
      const body = response.json() as { status: string; configWarnings?: readonly string[] };
      const joined = (body.configWarnings ?? []).join('\n');
      expect(joined).toContain('AIDASH_MODE');
      expect(joined).toContain('settings.json');
    } finally {
      await app.close();
    }
  });

  it('does not apply ambient environment values when config is omitted', async () => {
    vi.stubEnv('AIDASH_MODE', 'production');
    vi.stubEnv('AIDASH_DEV', '1');
    const app = await buildApp({ mode: 'demo', dataDir });
    try {
      const response = await app.inject('/api/v1/health');
      expect(response.statusCode).toBe(200);
      const body = response.json() as { status: string; configWarnings?: readonly string[] };
      expect(body.configWarnings ?? []).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('serves health when an injected settings object lacks configWarnings', async () => {
    // Older embedders and test doubles predate configWarnings(); health must not throw.
    const real = new SettingsService({ dataDir });
    const legacySettings = new Proxy(real, {
      get(target, property, receiver) {
        if (property === 'configWarnings') return undefined;
        return Reflect.get(target, property, receiver);
      },
    }) as SettingsService;
    const app = await buildApp({ mode: 'demo', dataDir, settings: legacySettings });
    try {
      const response = await app.inject('/api/v1/health');
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
