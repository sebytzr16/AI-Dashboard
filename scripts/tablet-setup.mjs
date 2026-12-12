import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const HOST = 'http://127.0.0.1:4317';
const DEVTOOLS = 'http://127.0.0.1:9222';
const DEVICE_CERTIFICATE = '/sdcard/Download/aidash-ca.crt';
const CHROME_SOCKET = 'localabstract:chrome_devtools_remote';
const FORWARD_PORT = 'tcp:9222';
const REPO = fileURLToPath(new URL('../', import.meta.url));

export function connectedDevice(output, usbSerial) {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const header = lines.indexOf('List of devices attached');
  const devices = header < 0 ? [] : lines.slice(header + 1);
  if (devices.length !== 1) throw new Error('Connect exactly one Android device by USB and enable USB debugging.');
  const result = /^([A-Za-z0-9._:-]+)\s+device$/.exec(devices[0]);
  if (!result) throw new Error('Unlock the tablet and accept its USB debugging prompt.');
  if (result[1] !== usbSerial?.trim()) throw new Error('Connect the sole ready device by USB.');
  return result[1];
}

export function adbArgs(serial, ...command) {
  return ['-s', serial, ...command];
}

function localHttps(value) {
  const url = new URL(value);
  const [first, second] = url.hostname.split('.').map(Number);
  const privateAddress = first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
  if (url.protocol !== 'https:' || url.port !== '4317' || !isIPv4(url.hostname) ||
      !privateAddress || url.username || url.password) throw new Error('The host did not return a private HTTPS address on port 4317.');
  return url;
}

export function chromeNewTabUrl(page) {
  const url = localHttps(page);
  if (url.pathname !== '/pair' || url.search || url.hash) {
    throw new Error('The host returned an invalid pairing page.');
  }
  return `${DEVTOOLS}/json/new?${encodeURIComponent(url.href)}`;
}

export function chromeInvitationCommand(origin, secret) {
  return {
    id: 1,
    method: 'Runtime.evaluate',
    params: {
      awaitPromise: true, returnByValue: true,
      expression: `location.origin === ${JSON.stringify(origin)} && location.pathname === '/pair' &&
        new Promise(resolve => {
          const channel = new MessageChannel();
          const timer = setTimeout(() => { channel.port1.close(); resolve(false); }, 350);
          channel.port1.onmessage = () => { clearTimeout(timer); channel.port1.close(); resolve(true); };
          window.postMessage({ type: 'aidash.usbInvitation', secret: ${JSON.stringify(secret)} },
            ${JSON.stringify(origin)}, [channel.port2]);
        })`,
    },
  };
}

function deadline(signal) {
  return AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
}

async function hostPost(path, body, signal) {
  let response;
  try {
    response = await fetch(`${HOST}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'error', signal: deadline(signal),
    });
  } catch {
    signal.throwIfAborted();
    throw new Error('Start the AI Dashboard host on loopback port 4317 and run tablet setup again.');
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.message || `The local host returned HTTP ${response.status}.`);
  }
  return response.json();
}

function checkHttpsDashboard(origin, ca, signal) {
  return new Promise((resolveCheck, reject) => {
    const error = new Error('The LAN HTTPS dashboard did not respond with the issued certificate and app shell. Start the host with the built dashboard.');
    const connection = request(new URL('/pair', origin), {
      ca, signal: deadline(signal),
    }, (response) => {
      response.resume();
      if (response.statusCode === 200 && response.headers['content-type']?.startsWith('text/html')) resolveCheck();
      else reject(error);
    });
    connection.on('error', () => reject(error));
    connection.end();
  });
}

function findUiNode(xml, label) {
  for (const node of xml.matchAll(/<node\b[^>]*>/g)) {
    const name = /\btext="([^"]*)"/.exec(node[0])?.[1];
    const description = /\bcontent-desc="([^"]*)"/.exec(node[0])?.[1];
    if (!label.test(name ?? '') && !label.test(description ?? '')) continue;
    const bounds = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node[0]);
    if (!bounds) continue;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    return [String(Math.floor((x1 + x2) / 2)), String(Math.floor((y1 + y2) / 2))];
  }
  return null;
}

async function openCertificateSettings(adb) {
  // Use the visible Settings UI. Leave Android's CA selection and consent to the owner.
  await adb('shell', 'monkey', '-p', 'com.android.settings', '-c', 'android.intent.category.LAUNCHER', '1');
  const tap = async (label) => {
    const xml = await adb('exec-out', 'uiautomator', 'dump', '/dev/stdout');
    const point = findUiNode(xml, label);
    if (!point) return false;
    await adb('shell', 'input', 'tap', ...point);
    return true;
  };
  if (!await tap(/^Search(?: settings)?$/i)) return false;
  await adb('shell', 'input', 'text', 'install%sa%scertificate');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await tap(/^Install (?:a )?certificates?$/i)) return true;
    await delay(350);
  }
  return false;
}

async function pushCa(adb, certificate) {
  await adb('shell', 'mkdir', '-p', '/sdcard/Download');
  const dir = await mkdtemp(join(REPO, '.tablet-setup-'));
  const path = join(dir, 'aidash-ca.crt');
  try {
    await writeFile(path, certificate.raw, { flag: 'wx' });
    await adb('push', path, DEVICE_CERTIFICATE);
  } finally {
    await unlink(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
}

export async function withChromeForward(adb, serial, signal, action) {
  signal.throwIfAborted();
  // Let ADB finish this operation even if interrupted, so we know whether we own it.
  await adb('forward', '--no-rebind', FORWARD_PORT, CHROME_SOCKET);
  try {
    signal.throwIfAborted();
    return await action();
  } finally {
    try {
      await adb('forward', '--remove', FORWARD_PORT).catch(() => undefined);
      const forwards = await adb('forward', '--list');
      if (forwards.split(/\r?\n/).some((line) => {
        const [device, port] = line.trim().split(/\s+/);
        return device === serial && port === FORWARD_PORT;
      })) throw new Error();
    } catch {
      throw new Error('ADB could not verify removal of the Chrome port forward.');
    }
  }
}

function sendInvitation(tabId, command, signal) {
  if (typeof tabId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tabId)) {
    throw new Error('Chrome did not return a valid pairing tab.');
  }
  return new Promise((resolveCommand, reject) => {
    const stop = deadline(signal);
    stop.throwIfAborted();
    const socket = new WebSocket(`ws://127.0.0.1:9222/devtools/page/${tabId}`);
    const cleanup = () => {
      stop.removeEventListener('abort', abort);
      socket.close();
    };
    const finish = (delivered) => {
      cleanup();
      resolveCommand(delivered);
    };
    const abort = () => {
      cleanup();
      reject(stop.reason);
    };
    stop.addEventListener('abort', abort, { once: true });
    socket.addEventListener('open', () => socket.send(JSON.stringify(command)), { once: true });
    socket.addEventListener('error', () => finish(false), { once: true });
    socket.addEventListener('close', () => finish(false), { once: true });
    socket.addEventListener('message', (event) => {
      // Never print a DevTools response. It can include evaluated page data.
      try {
        const response = JSON.parse(event.data);
        if (response.id === command.id) finish(response.result?.result?.value === true);
      } catch {
        finish(false);
      }
    });
  });
}

async function openChromeAndPair(adb, serial, origin, signal) {
  await withChromeForward(adb, serial, signal, async () => {
    const chrome = await fetch(`${DEVTOOLS}/json/version`, {
      redirect: 'error', signal: deadline(signal),
    }).then((response) => response.ok ? response.json() : null).catch(() => null);
    if (!/^Chrome\//.test(chrome?.Browser ?? '')) {
      throw new Error('Open Chrome on the unlocked tablet and rerun tablet setup.');
    }
    const invitation = await hostPost('/api/v1/tablet/invitation', {}, signal);
    const url = new URL(invitation.pairingUrl);
    if (url.origin !== origin || !/^\d{6}$/.test(invitation.code) || !/^[A-Za-z0-9_-]{22}$/.test(invitation.secret)) {
      throw new Error('The LAN address changed during setup. Run tablet setup again.');
    }
    const opened = await fetch(chromeNewTabUrl(url.href), {
      method: 'PUT', redirect: 'error', signal: deadline(signal),
    }).catch(() => null);
    if (!opened?.ok) throw new Error('Chrome could not open the pairing tab through USB debugging.');
    const { id } = await opened.json();
    const command = chromeInvitationCommand(origin, invitation.secret);
    const tabDeadline = Date.now() + 10_000;
    let delivered = false;
    while (!delivered && Date.now() < tabDeadline) {
      signal.throwIfAborted();
      delivered = await sendInvitation(id, command, signal);
      if (!delivered) await delay(250, undefined, { signal });
    }
    if (!delivered) throw new Error('Chrome did not load the pairing page. Check the installed CA and tablet Wi-Fi.');
    const invitationDigest = createHash('sha256').update(invitation.secret).digest('hex');
    console.log(`Enter this confirmation code in the tablet pairing tab: ${invitation.code}`);
    const expires = Date.parse(invitation.expiresAt) + 3_000;
    while (Date.now() < expires) {
      const { deviceId } = await hostPost('/api/v1/tablet/status', { invitationDigest }, signal);
      if (typeof deviceId === 'string') {
        console.log('Verified that this invitation paired a tablet. You can disconnect USB.');
        return;
      }
      await delay(1_000, undefined, { signal });
    }
    throw new Error('The invitation expired before the host verified pairing. Run tablet setup again.');
  });
}

async function main(signal) {
  const sdkAdb = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : 'adb';
  async function run(args) {
    const { stdout } = await exec(sdkAdb, args, { windowsHide: true, timeout: 15_000, maxBuffer: 1_048_576 });
    return stdout;
  }

  let devices;
  try {
    await run(['version']);
    devices = await run(['devices']);
  } catch {
    throw new Error('ADB is unavailable. Check Android SDK platform-tools and USB debugging.');
  }
  const usbSerial = await run(['-d', 'get-serialno']).catch(() => '');
  const serial = connectedDevice(devices, usbSerial);
  const scopedAdb = (...args) => run(adbArgs(serial, ...args));
  const adb = (...args) => {
    signal.throwIfAborted();
    return scopedAdb(...args);
  };
  const { caCertificate, origin } = await hostPost('/api/v1/tablet/tls', {}, signal);
  const lanOrigin = localHttps(origin).origin;
  const certificate = new X509Certificate(caCertificate);
  if (!certificate.ca) throw new Error('The host did not return a CA certificate.');
  await checkHttpsDashboard(lanOrigin, caCertificate, signal);
  await pushCa(adb, certificate);
  const opened = await openCertificateSettings(adb).catch(() => false);
  if (!opened) {
    console.log('On the tablet, open Settings > Security > Install a certificate, or search Settings for “Install a certificate”.');
  }
  console.log('Choose CA certificate and select Download/aidash-ca.crt. Confirm Android’s installation prompt.');
  console.log('Open Chrome on the tablet. Press Enter here once the certificate is installed and Chrome is open.');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await prompt.question('', { signal });
  } finally {
    prompt.close();
  }
  await openChromeAndPair(scopedAdb, serial, lanOrigin, signal);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController();
  const interrupt = () => {
    process.exitCode = 130;
    controller.abort(new Error('Tablet setup interrupted.'));
  };
  const terminate = () => {
    process.exitCode = 143;
    controller.abort(new Error('Tablet setup terminated.'));
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  main(controller.signal).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Tablet setup failed.');
    process.exitCode ||= 1;
  }).finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  });
}

