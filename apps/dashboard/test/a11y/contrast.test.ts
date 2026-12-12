import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * WCAG AA text contrast, computed from the real tokens instead of eyeballed.
 * Every text token sits on one of the shared surfaces; jsdom cannot paint, so
 * this pins the ratios the tablet actually renders.
 */
const tokensCss = readFileSync(new URL('../../src/styles/tokens.css', import.meta.url), 'utf8');
const overviewCss = readFileSync(new URL('../../src/styles/overview.css', import.meta.url), 'utf8');

/** Resolves a solid hex token from :root, failing loudly if it is missing. */
function token(name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`).exec(tokensCss);
  if (!match?.[1]) throw new Error(`token --${name} is not a solid colour`);
  return match[1];
}

function channel(value: number): number {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const digits = hex.replace('#', '');
  return 0.2126 * channel(parseInt(digits.slice(0, 2), 16))
    + 0.7152 * channel(parseInt(digits.slice(2, 4), 16))
    + 0.0722 * channel(parseInt(digits.slice(4, 6), 16));
}

function contrast(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

const AA_NORMAL_TEXT = 4.5;
const textTokens = ['text', 'text-muted', 'text-faint'];
const surfaces = ['canvas', 'canvas-raised', 'panel', 'panel-muted', 'panel-raised'];

describe('AA text contrast on the shared surfaces', () => {
  for (const text of textTokens) {
    for (const surface of surfaces) {
      it(`${text} on ${surface}`, () => {
        expect(contrast(token(text), token(surface))).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
      });
    }
  }

  it('keeps the overview timeline timestamp above AA', () => {
    expect(overviewCss).toMatch(/\.timeline-time \{[^}]*color: var\(--text-faint\)/);
    expect(contrast(token('text-faint'), token('panel'))).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  });
});
