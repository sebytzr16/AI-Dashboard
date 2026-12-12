import { createHash, createPrivateKey, createPublicKey, sign, X509Certificate } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdir, mkdtemp, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DiscoveryPin } from '@aidash/contracts';
import { readJsonIfExists, resolveDataDir, writeJsonAtomic } from '../settings/storage.js';
import { createP256Keys, DAY_MS, issueCertificate } from './certificate.js';

const RENEW_BEFORE_MS = 7 * DAY_MS;
const BACKDATE_MS = 5 * 60_000;

export interface TabletTlsMaterial {
  key: string | Buffer;
  cert: string;
}

interface Authority {
  certificate: X509Certificate;
  key: KeyObject;
  discoveryKey: KeyObject;
  pin: DiscoveryPin;
}

/** The data directory contains the CA and discovery keys. The server key lives in memory. */
export class TabletTls {
  private readonly filePath: string;
  private authority: Authority | null = null;
  private initialization: Promise<string> | undefined;
  private leaf: { address: string; validFrom: number; expires: number; material: TabletTlsMaterial } | null = null;

  constructor(dataDir?: string, private readonly now: () => number = Date.now) {
    this.filePath = join(resolveDataDir(dataDir), 'tls', 'ca.json');
  }

  enable(): Promise<string> {
    this.initialization ??= this.initialize().finally(() => { this.initialization = undefined; });
    return this.initialization;
  }

  materialFor(address: string): TabletTlsMaterial | null {
    const authority = this.readAuthority();
    if (!authority) return null;
    const now = this.now();
    const caExpires = +authority.certificate.validToDate;
    // A cached leaf is only reusable while the current clock is inside its
    // validity window; after a backward clock change its start date is ahead.
    if (this.leaf?.address === address && this.leaf.validFrom <= now && this.leaf.expires > now &&
        (this.leaf.expires === caExpires || this.leaf.expires - now > RENEW_BEFORE_MS)) {
      return this.leaf.material;
    }
    const validFrom = new Date(now - BACKDATE_MS);
    const expires = Math.min(now + 90 * DAY_MS, caExpires);
    if (expires <= now || +authority.certificate.validFromDate > now) {
      throw new Error('The tablet CA is outside its validity period');
    }
    const keys = createP256Keys();
    const cert = issueCertificate({
      ...keys, address, validFrom, validTo: new Date(expires),
      issuerKey: authority.key, issuerPublicKey: authority.certificate.publicKey,
    });
    const material = { key: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), cert };
    this.leaf = { address, validFrom: +validFrom, expires, material };
    return material;
  }

  discoveryPin(): DiscoveryPin | null {
    return this.readAuthority()?.pin ?? null;
  }

  signDiscovery(nonce: string, origin: string): string | null {
    const authority = this.readAuthority();
    if (!authority) return null;
    return sign('sha256', Buffer.from(`aidash-discovery-v1\n${nonce}\n${origin}`), {
      key: authority.discoveryKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
  }

  private readAuthority(): Authority | null {
    if (this.authority) return this.authority;
    const raw = (readJsonIfExists(this.filePath) ??
      readJsonIfExists(join(dirname(this.filePath), 'authority', 'ca.json'))) as Partial<{
      certificate: string; caPrivateKey: string; discoveryPrivateKey: string;
    }> | undefined;
    if (raw === undefined) return null;
    if (typeof raw?.certificate !== 'string' || typeof raw.caPrivateKey !== 'string' ||
        typeof raw.discoveryPrivateKey !== 'string') throw new Error('Invalid tablet CA store');
    const certificate = new X509Certificate(raw.certificate);
    const key = createPrivateKey(raw.caPrivateKey);
    const discoveryKey = createPrivateKey(raw.discoveryPrivateKey);
    if (!certificate.ca || !certificate.checkPrivateKey(key) || !certificate.verify(certificate.publicKey) ||
        key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
        discoveryKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Invalid tablet CA store');
    const discoverySpki = createPublicKey(discoveryKey).export({ format: 'der', type: 'spki' });
    const pin = {
      installId: createHash('sha256').update(discoverySpki).digest('base64url'),
      discoveryKey: discoverySpki.toString('base64url'),
    };
    this.authority = { certificate, key, discoveryKey, pin };
    return this.authority;
  }

  private async initialize(): Promise<string> {
    const existing = this.readAuthority();
    if (existing) return existing.certificate.toString();
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // Renaming a populated directory publishes the store atomically. It cannot
    // replace a concurrent winner's populated directory on Windows or POSIX.
    const staging = await mkdtemp(join(directory, '.authority-'));
    const stagedFile = join(staging, 'ca.json');
    let published = false;
    try {
      const current = this.readAuthority();
      if (current) return current.certificate.toString();
      const keys = createP256Keys();
      const discovery = createP256Keys();
      const validFrom = new Date(this.now() - BACKDATE_MS);
      const validTo = new Date(validFrom);
      validTo.setUTCFullYear(validTo.getUTCFullYear() + 10);
      const certificate = issueCertificate({
        ...keys, validFrom, validTo, issuerKey: keys.privateKey, issuerPublicKey: keys.publicKey,
      });
      await writeJsonAtomic(stagedFile, {
        certificate,
        caPrivateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
        discoveryPrivateKey: discovery.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      });
      try {
        await rename(staging, join(directory, 'authority'));
        published = true;
        return certificate;
      } catch (error) {
        const winner = this.readAuthority();
        if (winner) return winner.certificate.toString();
        throw error;
      }
    } finally {
      if (!published) {
        await unlink(stagedFile).catch(() => undefined);
        await rmdir(staging).catch(() => undefined);
      }
    }
  }
}
