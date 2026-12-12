import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Tablet accessibility contract, checked as text like the wide-screen suite:
 * jsdom has no layout engine, so the touch-target and orientation rules are
 * pinned from source instead of measured.
 */
function readSource(relativePath: string): string {
  return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
}

/** Body of the first rule whose selector starts with `selector`, or '' if absent. */
function rule(source: string, selector: string): string {
  const index = source.indexOf(selector);
  if (index === -1) return '';
  const open = source.indexOf('{', index);
  const close = source.indexOf('}', open);
  return open === -1 || close === -1 ? '' : source.slice(open + 1, close);
}

/** Whole `@media` block, braces included, or '' when the marker is absent. */
function mediaBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start === -1) return '';
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return source.slice(start);
}

/** Resolves a px-valued custom property from a stylesheet, or null when absent. */
function token(source: string, name: string): number | null {
  const match = new RegExp(`--${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(source);
  return match ? Number(match[1]) : null;
}

/** Resolves a px size, using the shared touch-target token read from tokens.css. */
function size(block: string, property: string): number | null {
  const match = new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`).exec(block);
  if (!match) return null;
  const value = (match[1] ?? '').trim();
  if (/var\(--touch-target\)/.test(value)) return touchTarget;
  const px = /^(\d+(?:\.\d+)?)px$/.exec(value);
  return px ? Number(px[1]) : null;
}

const baseCss = readSource('styles/base.css');
const componentsCss = readSource('styles/components.css');
const overviewCss = readSource('styles/overview.css');
const timelineCss = readSource('screens/timeline/timeline.css');
const workflowCss = readSource('screens/workflow/workflow.css');
const tokensCss = readSource('styles/tokens.css');

/** The shared hit-area token every touch assertion resolves `.var(--touch-target)` against. */
const touchTarget = token(tokensCss, 'touch-target');

const MIN_TARGET = 40;

describe('tablet touch targets', () => {
  it('defines the shared touch-target token at >=40px', () => {
    expect(touchTarget).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('gives every icon button variant a >=40px hit area', () => {
    const base = rule(baseCss, '.icon-btn {');
    expect(size(base, 'width')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(base, 'height')).toBeGreaterThanOrEqual(MIN_TARGET);

    const small = rule(baseCss, '.icon-btn[data-size="sm"]');
    expect(size(small, 'width')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(small, 'height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('keeps the shared buttons, links and controls at the touch target', () => {
    expect(size(rule(baseCss, '\n.btn {'), 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);

    const shell = rule(baseCss, '.shell-link, .shell-nav-link, .shell-control {');
    expect(size(shell, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(shell, 'min-width')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('keeps the timeline range and event rows tappable', () => {
    const range = rule(timelineCss, '.tl-range {');
    expect(size(range, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(range, 'min-width')).toBeGreaterThanOrEqual(MIN_TARGET);

    expect(size(rule(timelineCss, '.tl-row {'), 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('keeps the workflow task and event rows tappable', () => {
    expect(size(rule(workflowCss, '.wf-task {'), 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(rule(workflowCss, '.wf-event-summary {'), 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('gives the collapsible panel chevron a >=40px hit area', () => {
    const block = rule(componentsCss, '.panel-collapse {');
    expect(size(block, 'min-width')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(block, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('keeps the project switcher select at the touch target height', () => {
    const block = rule(baseCss, '\n.shell-project-select {');
    expect(size(block, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('keeps the overview timeline filter at the touch target height', () => {
    const block = rule(overviewCss, '.timeline-filter {');
    expect(size(block, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('keeps the timeline filter controls at the touch target height', () => {
    const block = rule(timelineCss, '.tl-select,');
    expect(size(block, 'height')).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(size(block, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it('gives the workflow relationship rows a >=40px hit area', () => {
    const block = rule(workflowCss, '.wf-tree-row {');
    expect(size(block, 'min-height')).toBeGreaterThanOrEqual(MIN_TARGET);
  });
});

describe('visible focus and reduced motion', () => {
  it('keeps the focus ring on a selected workflow stage', () => {
    const pressed = workflowCss.indexOf('.wf-stage[aria-pressed="true"]');
    const focus = workflowCss.indexOf('.wf-stage:focus-visible');
    expect(pressed).toBeGreaterThan(-1);
    expect(focus).toBeGreaterThan(pressed);
    expect(rule(workflowCss, '.wf-stage:focus-visible')).toContain('var(--cyan)');
  });

  it('disables transitions when the user asks for reduced motion', () => {
    const reduce = mediaBlock(tokensCss, '@media (prefers-reduced-motion: reduce)');
    expect(reduce).toContain('transition-duration');
  });
});

describe('portrait shell layout', () => {
  it('switches to the one-row desktop top bar from 1200px in landscape', () => {
    const oneRow = mediaBlock(baseCss, '@media (min-width: 1200px) {');
    expect(oneRow).not.toBe('');
    expect(oneRow).toContain('flex-wrap: nowrap');
    // The previous 1200-1279px landscape band must not fall back to wrapping.
    expect(baseCss).not.toMatch(/@media \(min-width: 1280px\) and \(orientation: landscape\)/);
  });

  it('keeps the one-row top bar wrapping with the bottom nav in portrait', () => {
    expect(rule(baseCss, '.shell-top {')).toContain('flex-wrap: wrap');

    const portrait = mediaBlock(baseCss, '@media (min-width: 1200px) and (orientation: portrait)');
    expect(portrait).not.toBe('');
    expect(portrait).toContain('flex-wrap: wrap');
    expect(portrait).toMatch(/\.shell-tabs \{ display: none/);
    expect(portrait).toMatch(/\.shell-nav \{ display: flex/);
    expect(rule(baseCss, '\n.shell-project-select {')).toMatch(/max-width: min\(15rem, 46vw\)/);
  });
});

/** Every fixed `width`/`min-width` in px that could overflow the 1200px portrait viewport. */
function fixedWidths(source: string): string[] {
  return [...source.matchAll(/(?:^|[;{\s])(?:min-width|width):\s*(\d+(?:\.\d+)?)px/g)].map((match) => match[1] ?? '');
}

describe('portrait no horizontal scroll (1200px budget)', () => {
  const PORTRAIT_WIDTH = 1200;

  it('never hard-codes a width wider than the portrait viewport in the touched rows', () => {
    for (const [name, source] of Object.entries({ baseCss, overviewCss, timelineCss, workflowCss })) {
      for (const width of fixedWidths(source)) {
        expect(Number(width), `${name}: ${width}px`).toBeLessThanOrEqual(PORTRAIT_WIDTH);
      }
    }
  });

  it('lets the toolbars wrap instead of pinning a single row', () => {
    expect(rule(timelineCss, '.tl-header-controls {')).toContain('flex-wrap: wrap');
    expect(rule(timelineCss, '.tl-filters {')).toContain('flex-wrap: wrap');
    expect(rule(overviewCss, '.timeline-strip-head {')).toContain('flex-wrap: wrap');
    expect(rule(workflowCss, '.page-header.wf-header {')).toContain('min-width: 0');
  });
});
