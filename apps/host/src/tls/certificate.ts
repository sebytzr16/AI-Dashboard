import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { isIPv4 } from 'node:net';

export const DAY_MS = 86_400_000;
const ECDSA_SHA256 = Buffer.from('300a06082a8648ce3d040302', 'hex');

function der(tag: number, ...fields: Buffer[]): Buffer {
  const content = Buffer.concat(fields);
  if (content.length < 128) return Buffer.concat([Buffer.from([tag, content.length]), content]);
  const bytes: number[] = [];
  for (let length = content.length; length > 0; length >>>= 8) bytes.unshift(length & 255);
  return Buffer.concat([Buffer.from([tag, 128 + bytes.length, ...bytes]), content]);
}

function sequence(...fields: Buffer[]): Buffer {
  return der(0x30, ...fields);
}

/** All OIDs used below are fixed, pre-encoded DER values. */
function oid(hex: string): Buffer {
  return der(0x06, Buffer.from(hex, 'hex'));
}

function name(commonName: string): Buffer {
  return sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from(commonName)))));
}

function time(date: Date): Buffer {
  const utc = date.getUTCFullYear() >= 1950 && date.getUTCFullYear() < 2050;
  const digits = date.toISOString().slice(0, 19).replace(/\D/g, '');
  return der(utc ? 0x17 : 0x18, Buffer.from(`${utc ? digits.slice(2) : digits}Z`));
}

const TRUE = der(0x01, Buffer.from([255]));

function extension(id: string, value: Buffer, critical = false): Buffer {
  return sequence(oid(id), ...(critical ? [TRUE] : []), der(0x04, value));
}

function bits(value: Buffer, unused = 0): Buffer {
  return der(0x03, Buffer.from([unused]), value);
}

function identifier(publicKey: KeyObject): Buffer {
  return createHash('sha1').update(publicKey.export({ format: 'der', type: 'spki' })).digest();
}

export function createP256Keys() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

interface CertificateOptions {
  publicKey: KeyObject;
  issuerKey: KeyObject;
  issuerPublicKey: KeyObject;
  validFrom: Date;
  validTo: Date;
  address?: string;
}

export function issueCertificate(options: CertificateOptions): string {
  const { publicKey, issuerKey, issuerPublicKey, validFrom, validTo, address } = options;
  const ca = address === undefined;
  const issuer = name('AI Dashboard Tablet CA');
  const subject = ca ? issuer : name('AI Dashboard');
  const extensions = [
    extension('551d13', ca ? sequence(TRUE, der(0x02, Buffer.from([0]))) : sequence(), true),
    extension('551d0f', bits(Buffer.from([ca ? 0x06 : 0x80]), ca ? 1 : 7), true),
    extension('551d0e', der(0x04, identifier(publicKey))),
    extension('551d23', sequence(der(0x80, identifier(issuerPublicKey)))),
  ];
  if (address !== undefined) {
    if (!isIPv4(address)) throw new Error('Tablet TLS requires an IPv4 LAN address');
    extensions.push(
      extension('551d25', sequence(oid('2b06010505070301'))),
      extension('551d11', sequence(
        der(0x82, Buffer.from('localhost')),
        der(0x87, Buffer.from([127, 0, 0, 1])),
        der(0x87, Buffer.from(address.split('.').map(Number))),
      )),
    );
  }
  // The fixed leading byte makes this a positive, minimally encoded, 20-byte serial.
  const serial = der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(19)]));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), serial, ECDSA_SHA256,
    issuer, sequence(time(validFrom), time(validTo)), subject,
    publicKey.export({ format: 'der', type: 'spki' }), der(0xa3, sequence(...extensions)),
  );
  const certificate = sequence(tbs, ECDSA_SHA256, bits(sign('sha256', tbs, issuerKey)));
  const body = certificate.toString('base64').match(/.{1,64}/g)?.join('\n');
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}
