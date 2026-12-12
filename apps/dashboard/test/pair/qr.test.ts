import { describe, expect, it } from 'vitest';
import QRCode from 'qrcode';
import { renderPairingQr } from '../../src/screens/settings/logic';

const PAIRING_URL = 'http://192.168.1.42:4317/pair#abcdefghijklmnopqrstuv';

describe('pairing QR options', () => {
  it('uses dark modules on a white background with a four-module quiet zone', async () => {
    const span = QRCode.create(PAIRING_URL, { errorCorrectionLevel: 'M' }).modules.size + 8;
    const svg = await renderPairingQr(PAIRING_URL);

    expect(svg).toContain(`viewBox="0 0 ${span} ${span}"`);
    expect(svg).toContain('stroke="#111111"');
    expect(svg).toContain('fill="#FFFFFF"');
    expect(svg).not.toContain('stroke="#FFFFFF"');
    expect(svg).not.toContain('#080E18');
  });

  it('renders at an integer module scale close to 300 CSS px', async () => {
    const span = QRCode.create(PAIRING_URL, { errorCorrectionLevel: 'M' }).modules.size + 8;
    const svg = await renderPairingQr(PAIRING_URL);
    const size = /<svg[^>]* width="(\d+)" height="(\d+)"/.exec(svg);

    expect(size).not.toBeNull();
    const width = Number(size?.[1]);
    const height = Number(size?.[2]);
    expect(width).toBe(height);
    expect(width % span).toBe(0);
    expect(width).toBeGreaterThanOrEqual(250);
    expect(width).toBeLessThanOrEqual(300);
  });
});
