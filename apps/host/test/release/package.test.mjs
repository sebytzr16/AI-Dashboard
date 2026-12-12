import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILD_WORKSPACES, createPackage, isExcluded, listPackageFiles } from '../../../../scripts/package.mjs';

const statOverride = vi.hoisted(() => ({ marker: '', code: '' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    stat: async (...args) => {
      if (statOverride.marker !== '' && String(args[0]).includes(statOverride.marker)) {
        const error = new Error(`${statOverride.code}: simulated stat failure for ${args[0]}`);
        error.code = statOverride.code;
        throw error;
      }
      return actual.stat(...args);
    },
  };
});

const roots = [];

function fixtureRoot({ readme = true, contractsDist = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aidash-package-'));
  roots.push(root);
  const write = (path, content = 'fixture\n') => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write('package.json', JSON.stringify({ name: 'ai-dashboard', version: '1.0.0', engines: { node: '>=24.0.0' } }));
  if (readme) write('README.md', '# AI Dashboard\n');
  write(
    'apps/host/package.json',
    JSON.stringify({
      dependencies: { '@aidash/contracts': '1.0.0', fastify: '^5.0.0' },
      optionalDependencies: { 'optional-thing': '^1.0.0' },
      peerDependencies: { '@aidash/contracts': '1.0.0', 'peer-thing': '^2.0.0' },
    }),
  );
  write('packages/contracts/package.json', JSON.stringify({ name: '@aidash/contracts', type: 'module' }));
  if (contractsDist) write('packages/contracts/dist/index.js');
  write('apps/host/dist/main.js');
  write('apps/dashboard/dist/index.html');
  write('apps/host/dist/.env', 'SECRET=do-not-ship\n');
  write('apps/host/dist/settings.json');
  write('apps/host/dist/devices.json');
  write('apps/host/dist/settings.json.bak');
  write('apps/host/dist/devices.json.local');
  write('apps/host/dist/config/tokens.local.json');
  write('apps/host/dist/data/aidash');
  write('apps/host/dist/aidash.db');
  write('apps/host/dist/node_modules/fastify/index.js');
  write('apps/host/dist/server.pem', '-----BEGIN PRIVATE KEY-----\n');
  return root;
}

const EXCLUDED = [
  'apps/host/dist/.env',
  'apps/host/dist/settings.json',
  'apps/host/dist/devices.json',
  'apps/host/dist/settings.json.bak',
  'apps/host/dist/devices.json.local',
  'apps/host/dist/config/tokens.local.json',
  'apps/host/dist/data/aidash',
  'apps/host/dist/aidash.db',
  'apps/host/dist/node_modules/fastify/index.js',
  'apps/host/dist/server.pem',
];

function headerChecksum(header) {
  let sum = 0;
  for (let index = 0; index < 512; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  return sum;
}

function readArchive(buffer) {
  const tar = gunzipSync(buffer);
  const entries = [];
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim(), 8);
    const mode = Number.parseInt(header.subarray(100, 108).toString('utf8').replace(/\0.*$/s, '').trim(), 8);
    const storedChecksum = Number.parseInt(
      header.subarray(148, 156).toString('ascii').replace(/\0.*$/s, '').trim(),
      8,
    );
    entries.push({
      name: prefix === '' ? name : `${prefix}/${name}`,
      mode,
      data: tar.subarray(offset + 512, offset + 512 + size),
      checksumOk: storedChecksum === headerChecksum(header),
      typeflag: String.fromCharCode(header[156]),
    });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('release packaging', () => {
  it('treats secrets, settings, databases and node_modules as excluded', () => {
    expect(isExcluded('apps/host/dist/node_modules/fastify/index.js')).toBe(true);
    expect(isExcluded('apps/host/dist/.env')).toBe(true);
    expect(isExcluded('apps/host/dist/.env.local')).toBe(true);
    expect(isExcluded('apps/host/dist/settings.json')).toBe(true);
    expect(isExcluded('apps/host/dist/devices.json')).toBe(true);
    expect(isExcluded('apps/host/dist/settings.json.bak')).toBe(true);
    expect(isExcluded('apps/host/dist/devices.json.local')).toBe(true);
    expect(isExcluded('apps/host/dist/secrets.json.old')).toBe(true);
    expect(isExcluded('apps/host/dist/tokens.json~')).toBe(true);
    expect(isExcluded('apps/host/dist/config/tokens.local.json')).toBe(true);
    expect(isExcluded('apps/host/dist/data/aidash')).toBe(true);
    expect(isExcluded('apps/host/dist/aidash.db')).toBe(true);
    expect(isExcluded('apps/host/dist/aidash.sqlite-wal')).toBe(true);
    expect(isExcluded('apps/host/dist/server.pem')).toBe(true);
    expect(isExcluded('apps/host/dist/main.js')).toBe(false);
    expect(isExcluded('apps/dashboard/dist/index.html')).toBe(false);
  });

  it('surfaces unexpected stat failures instead of silently dropping artifacts', async () => {
    const root = fixtureRoot();
    statOverride.marker = join('apps', 'host', 'dist');
    statOverride.code = 'ENOTDIR';
    try {
      await expect(listPackageFiles(root)).rejects.toMatchObject({ code: 'ENOTDIR' });
    } finally {
      statOverride.marker = '';
      statOverride.code = '';
    }
  });

  it('keeps the canonical build order: contracts, dashboard, host', () => {
    expect(BUILD_WORKSPACES).toEqual(['@aidash/contracts', '@aidash/dashboard', '@aidash/host']);
  });

  it('writes a tar.gz archive that keeps the runnable layout and leaks nothing', async () => {
    const root = fixtureRoot();
    const outDir = join(root, 'out');
    const archive = await createPackage({ rootDir: root, outDir, version: '9.9.9', build: false });
    expect(archive).toBe(join(outDir, 'ai-dashboard-9.9.9.tar.gz'));

    const files = await listPackageFiles(root);
    for (const path of EXCLUDED) {
      expect(files).not.toContain(path);
    }
    expect(files).toContain('apps/host/dist/main.js');
    expect(files).toContain('apps/dashboard/dist/index.html');
    expect(files).toContain('packages/contracts/dist/index.js');

    const entries = readArchive(readFileSync(archive));
    const names = entries.map((entry) => entry.name);
    const base = 'ai-dashboard-9.9.9';
    expect(names).toContain(`${base}/apps/host/dist/main.js`);
    expect(names).toContain(`${base}/apps/dashboard/dist/index.html`);
    expect(names).toContain(`${base}/packages/contracts/dist/index.js`);
    expect(names).toContain(`${base}/packages/contracts/package.json`);
    expect(names).toContain(`${base}/package.json`);
    expect(names).toContain(`${base}/README.md`);
    expect(names).toContain(`${base}/start.sh`);
    expect(names).toContain(`${base}/start.cmd`);

    for (const path of EXCLUDED) {
      expect(names).not.toContain(`${base}/${path}`);
    }

    for (const entry of entries) {
      expect(entry.typeflag).toBe('0');
      expect(entry.checksumOk).toBe(true);
    }
    const start = entries.find((entry) => entry.name === `${base}/start.sh`);
    expect(start?.mode).toBe(0o755);
  });

  it('produces an archive that a real tar implementation lists and extracts', async () => {
    const root = fixtureRoot();
    const outDir = join(root, 'out');
    const archive = await createPackage({ rootDir: root, outDir, version: '9.9.9', build: false });
    const base = 'ai-dashboard-9.9.9';
    const archiveName = `${base}.tar.gz`;

    const listing = spawnSync('tar', ['-tzf', archiveName], { cwd: outDir, encoding: 'utf8' });
    expect(listing.error).toBeUndefined();
    expect(listing.status, listing.stderr).toBe(0);
    const listed = listing.stdout.split(/\r?\n/).filter(Boolean);
    expect(listed).toContain(`${base}/apps/host/dist/main.js`);
    expect(listed).toContain(`${base}/start.sh`);

    const extractDir = join(root, 'extract');
    mkdirSync(extractDir, { recursive: true });
    const extraction = spawnSync('tar', ['-xzf', `out/${archiveName}`, '-C', 'extract'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(extraction.error).toBeUndefined();
    expect(extraction.status, extraction.stderr).toBe(0);
    expect(readFileSync(join(extractDir, base, 'start.sh'), 'utf8')).toContain('apps/host/dist/main.js');
  });

  it('carries host optional and peer dependencies into the release manifest', async () => {
    const root = fixtureRoot();
    const archive = await createPackage({ rootDir: root, outDir: join(root, 'out'), version: '9.9.9', build: false });
    const manifestEntry = readArchive(readFileSync(archive)).find(
      (entry) => entry.name === 'ai-dashboard-9.9.9/package.json',
    );
    const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    expect(manifest.dependencies['@aidash/contracts']).toBe('file:./packages/contracts');
    expect(manifest.optionalDependencies).toEqual({ 'optional-thing': '^1.0.0' });
    expect(manifest.peerDependencies['peer-thing']).toBe('^2.0.0');
    expect(manifest.peerDependencies['@aidash/contracts']).toBe('file:./packages/contracts');
  });

  it('refuses to package without the contracts build', async () => {
    const root = fixtureRoot({ contractsDist: false });
    await expect(
      createPackage({ rootDir: root, outDir: join(root, 'out'), version: '9.9.9', build: false }),
    ).rejects.toThrow(/packages\/contracts\/dist\/index\.js is missing/);
  });

  it('refuses to package without README.md', async () => {
    const root = fixtureRoot({ readme: false });
    await expect(
      createPackage({ rootDir: root, outDir: join(root, 'out'), version: '9.9.9', build: false }),
    ).rejects.toThrow(/README\.md is missing/);
  });
});
