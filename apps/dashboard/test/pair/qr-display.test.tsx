import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import QRCode from 'qrcode';
import { PairingQr } from '../../src/screens/settings/cards/WifiCard';
import { renderPairingQr } from '../../src/screens/settings/logic';

const PAIRING_URL = 'http://192.168.1.42:4317/pair#abcdefghijklmnopqrstuv';

function displayWidth(html: string): number {
  const match = /style="width:(\d+)px"/.exec(html);
  expect(match).not.toBeNull();
  return Number(match?.[1]);
}

function moduleCount(): number {
  return QRCode.create(PAIRING_URL, { errorCorrectionLevel: 'M' }).modules.size + 8;
}

describe('pairing QR display size', () => {
  it('scales down to the largest whole-module multiple that fits', async () => {
    const modules = moduleCount();
    const svg = await renderPairingQr(PAIRING_URL);

    for (const availableWidth of [300, 240, 180]) {
      const width = displayWidth(renderToStaticMarkup(
        <PairingQr url={PAIRING_URL} svg={svg} availableWidth={availableWidth} />,
      ));
      expect(width % modules).toBe(0);
      expect(width).toBeLessThanOrEqual(availableWidth);
    }
  });

  it('never collapses to zero when available width is below one module per cell', async () => {
    const modules = moduleCount();
    const svg = await renderPairingQr(PAIRING_URL);

    for (const availableWidth of [20, 1]) {
      const width = displayWidth(renderToStaticMarkup(
        <PairingQr url={PAIRING_URL} svg={svg} availableWidth={availableWidth} />,
      ));
      // Scale floors at 1, so even a tiny width yields one full module grid.
      expect(width).toBe(modules);
      expect(width).toBeGreaterThan(0);
      expect(width % modules).toBe(0);
    }
  });

  it('never grows beyond the 300px pairing target', async () => {
    const modules = moduleCount();
    const svg = await renderPairingQr(PAIRING_URL);
    const width = displayWidth(renderToStaticMarkup(
      <PairingQr url={PAIRING_URL} svg={svg} availableWidth={900} />,
    ));
    expect(width).toBeLessThanOrEqual(300);
    expect(width % modules).toBe(0);
  });
});
