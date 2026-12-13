import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const installScript = join(repoRoot, 'scripts', 'startup', 'install-startup.ps1');
const uninstallScript = join(repoRoot, 'scripts', 'startup', 'uninstall-startup.ps1');

const testUser = { name: 'aidash-test-user', domain: 'AIDASHTEST' };
const testUserId = `${testUser.domain}\\${testUser.name}`;
const dryRunTimeout = 60_000;

function findPowerShell(): string | undefined {
  if (process.platform === 'win32') return 'powershell.exe';
  const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return !probe.error && probe.status === 0 ? 'pwsh' : undefined;
}

const powerShell = findPowerShell();

interface DryRunAction {
  execute: string;
  arguments: string;
  workingDirectory: string;
}

interface DryRunOutput {
  taskName: string;
  mode: 'launcher-vbs' | 'launcher-ps1' | 'npm';
  action: DryRunAction;
  taskXml: string;
  restart: { count: number; intervalMinutes: number };
}

interface UninstallOutput {
  taskName: string;
  action: string;
  exists: boolean | null;
}

function runDryRun(script: string, localAppData: string): unknown {
  if (!powerShell) throw new Error('no PowerShell host is available for the dry run');
  const result = spawnSync(
    powerShell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-WhatIf'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        ...process.env,
        LOCALAPPDATA: localAppData,
        USERNAME: testUser.name,
        USERDOMAIN: testUser.domain,
      },
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`dry run failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const stdout = result.stdout.trim().replace(/^\uFEFF/, '');
  return JSON.parse(stdout);
}

function emptyLocalAppData(): string {
  return mkdtempSync(join(tmpdir(), 'aidash-startup-'));
}

function runDryRunWithScheduledTaskGuard(script: string): unknown {
  if (!powerShell) throw new Error('no PowerShell host is available for the dry run');
  const escapedScript = script.replace(/'/g, "''");
  const command = [
    'function global:Get-ScheduledTask { throw "Task Scheduler was contacted during a dry run" }; function global:Get-ScheduledTaskInfo { throw "Task Scheduler was contacted during a dry run" }; function global:schtasks { throw "Task Scheduler was contacted during a dry run" }',
    `& '${escapedScript}' -WhatIf`,
  ].join('; ');
  const result = spawnSync(
    powerShell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, LOCALAPPDATA: emptyLocalAppData() },
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`dry run failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout.trim().replace(/^\uFEFF/, ''));
}

function localAppDataWithLauncher(fileName: 'launch.vbs' | 'launch.ps1'): {
  root: string;
  launcher: string;
} {
  const root = emptyLocalAppData();
  const directory = join(root, 'ai-dashboard');
  mkdirSync(directory, { recursive: true });
  const launcher = join(directory, fileName);
  writeFileSync(launcher, '');
  return { root, launcher };
}

function taskXmlElement(xml: string, element: string): string | undefined {
  return new RegExp(`<${element}>([\\s\\S]*?)</${element}>`).exec(xml)?.[1];
}

function taskXmlUserIds(xml: string): { trigger: string | undefined; principal: string | undefined } {
  const trigger = taskXmlElement(xml, 'LogonTrigger');
  const principals = taskXmlElement(xml, 'Principals');
  return {
    trigger: trigger === undefined ? undefined : taskXmlElement(trigger, 'UserId'),
    principal: principals === undefined ? undefined : taskXmlElement(principals, 'UserId'),
  };
}

describe('startup scripts (cross-platform checks)', () => {
  it('install script registers a hidden current-user logon task with restart on failure', () => {
    const source = readFileSync(installScript, 'utf8');

    expect(source).toContain("$TaskName = 'AI Dashboard Host'");

    expect(source).toContain('<LogonTrigger>');
    expect(source).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(source).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(source).toContain('<Hidden>true</Hidden>');
    expect(source).toContain('<Count>3</Count>');
    expect(source).toContain('<Interval>PT1M</Interval>');

    expect(source).toContain('$userId = $env:USERNAME');
    expect(source).toContain("$env:USERDOMAIN + '\\' + $env:USERNAME");
    expect(source.split('<UserId>$xmlUserId</UserId>').length - 1).toBe(2);

    expect(source).toContain('Register-ScheduledTask -TaskName $TaskName -Xml $taskXml');
    expect(source).toContain('[switch]$WhatIf');

    expect(source.indexOf('if (Test-Path -LiteralPath $vbsLauncher')).toBeLessThan(
      source.indexOf('elseif (Test-Path -LiteralPath $ps1Launcher'),
    );
    expect(source.indexOf('if (Test-Path -LiteralPath $vbsLauncher')).toBeGreaterThan(-1);
    expect(source.indexOf('elseif (Test-Path -LiteralPath $ps1Launcher')).toBeGreaterThan(-1);
    expect(source).toContain('npm start -w @aidash/host');
  });

  it('uninstall script only unregisters the task', () => {
    const source = readFileSync(uninstallScript, 'utf8');

    expect(source).toContain("$TaskName = 'AI Dashboard Host'");
    expect(source).toContain('Unregister-ScheduledTask -TaskName $TaskName');
    expect(source).toContain('[switch]$WhatIf');
    expect(source).not.toContain('Register-ScheduledTask');
  });
});

describe.skipIf(!powerShell)('startup scripts (dry run)', () => {
  it(
    'falls back to npm start from the repo when no launcher exists',
    () => {
      const output = runDryRun(installScript, emptyLocalAppData()) as DryRunOutput;

      expect(output.mode).toBe('npm');
      expect(output.action.execute).toMatch(/powershell(\.exe)?$/i);
      expect(output.action.arguments).toContain('-WindowStyle Hidden');
      expect(output.action.arguments).toContain('npm start -w @aidash/host');
      expect(resolve(output.action.workingDirectory)).toBe(repoRoot);

      expect(taskXmlElement(output.taskXml, 'LogonTrigger')).toBeDefined();
      expect(taskXmlElement(output.taskXml, 'RunLevel')).toBe('LeastPrivilege');
      expect(taskXmlElement(output.taskXml, 'LogonType')).toBe('InteractiveToken');
      expect(taskXmlElement(output.taskXml, 'Hidden')).toBe('true');
      expect(taskXmlElement(output.taskXml, 'RestartOnFailure')).toContain('<Count>3</Count>');
      expect(output.restart).toEqual({ count: 3, intervalMinutes: 1 });

      const userIds = taskXmlUserIds(output.taskXml);
      expect(userIds.trigger).toBe(testUserId);
      expect(userIds.principal).toBe(testUserId);

      const command = taskXmlElement(output.taskXml, 'Command');
      const args = taskXmlElement(output.taskXml, 'Arguments');
      expect(command).toBe(output.action.execute);
      expect(args).toContain('npm start -w @aidash/host');
    },
    dryRunTimeout,
  );

  it(
    'uses launch.vbs from %LOCALAPPDATA%\\ai-dashboard when present',
    () => {
      const { root, launcher } = localAppDataWithLauncher('launch.vbs');
      const output = runDryRun(installScript, root) as DryRunOutput;

      expect(output.mode).toBe('launcher-vbs');
      expect(output.action.execute).toMatch(/wscript(\.exe)?$/i);
      expect(output.action.arguments).toContain(launcher);
      expect(output.action.arguments).not.toContain('npm start');
      expect(taskXmlElement(output.taskXml, 'Command')).toMatch(/wscript(\.exe)?$/i);
      expect(taskXmlElement(output.taskXml, 'Arguments')).toContain('launch.vbs');
    },
    dryRunTimeout,
  );

  it(
    'falls back to launch.ps1 hidden when only the PowerShell launcher exists',
    () => {
      const { root } = localAppDataWithLauncher('launch.ps1');
      const output = runDryRun(installScript, root) as DryRunOutput;

      expect(output.mode).toBe('launcher-ps1');
      expect(output.action.execute).toMatch(/powershell(\.exe)?$/i);
      expect(output.action.arguments).toContain('-WindowStyle Hidden');
      expect(output.action.arguments).toContain('-File');
      expect(output.action.arguments).toContain('launch.ps1');
    },
    dryRunTimeout,
  );

  it(
    'dry-runs uninstall without touching Task Scheduler',
    () => {
      const output = runDryRun(uninstallScript, emptyLocalAppData()) as UninstallOutput;

      expect(output.action).toBe('unregister-scheduled-task');
      expect(output.taskName).toBe('AI Dashboard Host');
      expect(output.exists).toBeNull();
    },
    dryRunTimeout,
  );


  it(
    'install -WhatIf never probes Task Scheduler',
    () => {
      const output = runDryRunWithScheduledTaskGuard(installScript) as DryRunOutput;

      expect(output.mode).toBe('npm');
    },
    dryRunTimeout,
  );
  it(
    'uninstall -WhatIf never probes Task Scheduler',
    () => {
      const output = runDryRunWithScheduledTaskGuard(uninstallScript) as UninstallOutput;

      expect(output.action).toBe('unregister-scheduled-task');
      expect(output.exists).toBeNull();
    },
    dryRunTimeout,
  );
});
