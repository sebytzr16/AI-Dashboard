#!/usr/bin/env node
/**
 * Release packager. Builds contracts, dashboard and host, then writes
 * dist/ai-dashboard-<version>.tar.gz with the compiled host, the dashboard
 * static build, start scripts and README. Only Node built-ins are used:
 * the archive is a ustar file compressed with node:zlib.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = dirname(dirname(SCRIPT_PATH));

const PACKAGE_DIRECTORIES = ['packages/contracts/dist', 'apps/host/dist', 'apps/dashboard/dist'];
const PACKAGE_FILES = ['README.md', 'packages/contracts/package.json'];

const EXCLUDED_DIRECTORIES = new Set(['node_modules', '.git', '.aidash', '.npm-cache']);
const SENSITIVE_JSON_DIRECTORIES = new Set(['config', 'data', 'state']);
const EXCLUDED_FILES = [
  /^\.env(\..+)?$/i,
  /^\.(npmrc|netrc|git-credentials)$/i,
  /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /^.*\.(pem|key|pfx|p12|pkcs12|keystore|jks|secret)$/i,
  /^(settings|devices|paired-devices|secrets|credentials|auth|tokens?)\.json$/i,
  /^.*\.(db|sqlite|sqlite3)(-(wal|shm|journal))?$/i,
  /^.*\.log$/i,
];
const VARIANT_SUFFIX = /(\.(bak|old|orig|backup|save|copy|tmp|swp|local)~?|~)$/i;

function stripVariantSuffixes(name) {
  let current = name;
  let next = current.replace(VARIANT_SUFFIX, '');
  while (next !== current) {
    current = next;
    next = current.replace(VARIANT_SUFFIX, '');
  }
  return current;
}

export function isExcluded(relativePath) {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment.toLowerCase()))) return true;
  const name = segments.at(-1) ?? '';
  const stem = stripVariantSuffixes(name);
  const parentDirectories = segments.slice(0, -1).map((segment) => segment.toLowerCase());
  if (/\.json$/i.test(stem) && parentDirectories.some((dir) => SENSITIVE_JSON_DIRECTORIES.has(dir))) {
    return true;
  }
  if (!/[./]/.test(stem) && parentDirectories.includes('data')) return true;
  return EXCLUDED_FILES.some((pattern) => pattern.test(stem) || pattern.test(name));
}

function isMissing(error) {
  return typeof error === 'object' && error !== null && error.code === 'ENOENT';
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function walk(rootDir, relativeDir, files) {
  const entries = await readdir(join(rootDir, relativeDir), { withFileTypes: true });
  for (const entry of entries) {
    const relativePath = `${relativeDir}/${entry.name}`;
    if (entry.isSymbolicLink() || isExcluded(relativePath)) continue;
    if (entry.isDirectory()) {
      await walk(rootDir, relativePath, files);
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
}

/** Source files that make up the distribution, as POSIX relative paths. */
export async function listPackageFiles(rootDir = DEFAULT_ROOT) {
  const files = [];
  for (const relativePath of PACKAGE_FILES) {
    if (!isExcluded(relativePath) && (await isFile(join(rootDir, relativePath)))) files.push(relativePath);
  }
  for (const relativeDir of PACKAGE_DIRECTORIES) {
    if (await isDirectory(join(rootDir, relativeDir))) await walk(rootDir, relativeDir, files);
  }
  return files.sort();
}

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0');
  buffer.write(text.slice(-(length - 1)), offset, 'ascii');
  buffer[offset + length - 1] = 0;
}

function splitTarName(fullName) {
  if (Buffer.byteLength(fullName) <= 100) return { name: fullName, prefix: '' };
  let index = fullName.lastIndexOf('/');
  while (index > 0) {
    const prefix = fullName.slice(0, index);
    const name = fullName.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
    index = fullName.lastIndexOf('/', index - 1);
  }
  throw new Error(`Archive path is too long: ${fullName}`);
}

function tarHeader(fullName, size, mode, mtimeSeconds) {
  const { name, prefix } = splitTarName(fullName);
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSeconds);
  header.write('        ', 148, 'ascii');
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  header.write(prefix, 345, 'utf8');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0'), 148, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function tarEntries(entries) {
  const blocks = [];
  const mtimeSeconds = Math.floor(Date.now() / 1000);
  for (const entry of entries) {
    blocks.push(tarHeader(entry.name, entry.data.length, entry.mode, mtimeSeconds));
    blocks.push(entry.data);
    const remainder = entry.data.length % 512;
    if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function startScripts() {
  return [
    {
      path: 'start.sh',
      mode: 0o755,
      content: '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec node apps/host/dist/main.js\n',
    },
    {
      path: 'start.cmd',
      mode: 0o644,
      content: '@echo off\r\nsetlocal\r\ncd /d "%~dp0"\r\nnode "apps\\host\\dist\\main.js"\r\n',
    },
  ];
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function linkContracts(dependencies) {
  if (dependencies === undefined) return undefined;
  const linked = { ...dependencies };
  if (Object.prototype.hasOwnProperty.call(linked, '@aidash/contracts')) {
    linked['@aidash/contracts'] = 'file:./packages/contracts';
  }
  return linked;
}

async function releaseManifest(rootDir, version) {
  const hostPackage = await readJson(join(rootDir, 'apps/host/package.json'));
  const rootPackage = await readJson(join(rootDir, 'package.json'));
  const dependencies = { ...(hostPackage.dependencies ?? {}) };
  dependencies['@aidash/contracts'] = 'file:./packages/contracts';
  const manifest = {
    name: 'ai-dashboard',
    version,
    private: true,
    type: 'module',
    license: rootPackage.license ?? 'MIT',
    dependencies,
    scripts: { start: 'node apps/host/dist/main.js' },
  };
  if (hostPackage.optionalDependencies !== undefined) {
    manifest.optionalDependencies = linkContracts(hostPackage.optionalDependencies);
  }
  if (hostPackage.peerDependencies !== undefined) {
    manifest.peerDependencies = linkContracts(hostPackage.peerDependencies);
  }
  if (rootPackage.engines !== undefined) manifest.engines = rootPackage.engines;
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export const BUILD_WORKSPACES = ['@aidash/contracts', '@aidash/dashboard', '@aidash/host'];

export function buildWorkspaces(rootDir = DEFAULT_ROOT) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  for (const workspace of BUILD_WORKSPACES) {
    const result = spawnSync(npm, ['run', 'build', '-w', workspace], {
      cwd: rootDir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (result.status !== 0) {
      throw new Error(`Build failed for ${workspace}`);
    }
  }
}

/**
 * Builds (unless disabled) and archives the release.
 * @returns {Promise<string>} absolute path of the written .tar.gz
 */
export async function createPackage({ rootDir = DEFAULT_ROOT, outDir = join(rootDir, 'dist'), version, build = true } = {}) {
  if (build) buildWorkspaces(rootDir);

  const rootPackage = await readJson(join(rootDir, 'package.json'));
  const releaseVersion = version ?? rootPackage.version ?? '0.0.0';
  const baseName = `ai-dashboard-${releaseVersion}`;
  const files = await listPackageFiles(rootDir);

  const requiredFiles = [
    'README.md',
    'packages/contracts/package.json',
    'packages/contracts/dist/index.js',
    'apps/host/dist/main.js',
    'apps/dashboard/dist/index.html',
  ];
  for (const relativePath of requiredFiles) {
    if (!files.includes(relativePath)) {
      throw new Error(`${relativePath} is missing; run the build first`);
    }
  }

  const entries = [];
  for (const relativePath of files) {
    entries.push({
      name: `${baseName}/${relativePath}`,
      data: await readFile(join(rootDir, relativePath)),
      mode: 0o644,
    });
  }
  entries.push({
    name: `${baseName}/package.json`,
    data: Buffer.from(await releaseManifest(rootDir, releaseVersion), 'utf8'),
    mode: 0o644,
  });
  for (const script of startScripts()) {
    entries.push({ name: `${baseName}/${script.path}`, data: Buffer.from(script.content, 'utf8'), mode: script.mode });
  }

  await mkdir(outDir, { recursive: true });
  const archivePath = join(outDir, `${baseName}.tar.gz`);
  await writeFile(archivePath, gzipSync(tarEntries(entries), { level: 9 }));
  return archivePath;
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(SCRIPT_PATH);
if (invokedDirectly) {
  createPackage()
    .then((archivePath) => {
      console.info(`Release archive written to ${archivePath}`);
    })
    .catch((error) => {
      console.error('Release packaging failed:', error instanceof Error ? error.message : 'Unknown error');
      process.exitCode = 1;
    });
}
