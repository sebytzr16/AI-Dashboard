import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * WIDE-SCREEN layout contract, checked as text: jsdom has no layout engine, so
 * these tests pin the media queries that only a workstation monitor matches.
 * Everything below 1600 px (the Galaxy Tab S5e at 800x1156 and 1280x676) must
 * stay on the tablet rules, which live earlier in the same files.
 */
function readSource(path: string): string {
  return readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');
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

const workflowCss = readSource('screens/workflow/workflow.css');
const performanceCss = readSource('screens/performance/performance.css');
const overviewCss = readSource('screens/overview/overview.css');
const timelineStripSource = readSource('screens/overview/TimelineStrip.tsx');
const workflowSource = readSource('screens/workflow/index.tsx');

const workflowWide = mediaBlock(workflowCss, '@media (min-width: 1600px)');
const workflowBelowWide = mediaBlock(workflowCss, '@media (max-width: 1599px)');
const performanceWide = mediaBlock(performanceCss, '@media (min-width: 1600px)');
const overviewPortrait = mediaBlock(
  overviewCss,
  '@media (orientation: portrait) and (min-height: 1700px) and (min-width: 700px) and (max-width: 1099px)',
);

describe('workflow wide-screen cards', () => {
  it('appends a >=1600px block that pairs Tasks with Agent relationships', () => {
    expect(workflowWide).not.toBe('');
    expect(workflowWide).toContain('@media (min-width: 1600px)');
    expect(workflowWide).toMatch(/\.page\.workflow-page \.wf-grid \{[^}]*display: grid/);
    expect(workflowWide).toMatch(/grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
    expect(workflowWide).toMatch(/"primary primary"[\s\S]*"tasks relationships"/);
    expect(workflowWide).toMatch(/\.wf-grid > \.wf-primary \{[^}]*grid-area: primary/);
    expect(workflowWide).toMatch(/\.wf-grid > \.wf-tasks \{[^}]*grid-area: tasks/);
    expect(workflowWide).toMatch(/\.wf-grid > \.wf-relationships \{[^}]*grid-area: relationships/);
    // Header, KPI row, pipeline strip and banner stay outside the pairing grid.
    expect(workflowWide).not.toMatch(/\.wf-header[^{]*\{[^}]*grid/);
  });

  it('keeps the tablet layout by turning the pairing wrapper into display: contents', () => {
    // A contents box has no layout of its own, so below 1600px the cards keep
    // their previous order and gap as direct flex children of the page.
    expect(workflowCss).toMatch(/(^|\n)\.wf-grid \{\s*display: contents;/);
    expect(workflowWide).not.toMatch(/max-width/);
  });

  it('puts the agent card first in the DOM to match the >=1600px visual order', () => {
    const gridStart = workflowSource.indexOf('<div className="wf-grid">');
    expect(gridStart).toBeGreaterThan(-1);
    const primary = workflowSource.indexOf('<div className="wf-primary">', gridStart);
    const tasks = workflowSource.indexOf('<WorkflowTaskList', gridStart);
    const relationships = workflowSource.indexOf('className="wf-relationships"', gridStart);
    expect(primary).toBeGreaterThan(gridStart);
    expect(tasks).toBeGreaterThan(primary);
    expect(relationships).toBeGreaterThan(tasks);
  });

  it('restores the sub-1600px visual order with explicit CSS order rules', () => {
    expect(workflowBelowWide).not.toBe('');
    expect(workflowBelowWide).toMatch(/\.wf-grid > \.wf-tasks \{\s*order: 1;/);
    expect(workflowBelowWide).toMatch(/\.wf-grid > \.wf-primary \{\s*order: 2;/);
    expect(workflowBelowWide).toMatch(/\.wf-grid > \.wf-relationships \{\s*order: 3;/);
    expect(workflowBelowWide).toMatch(/\.wf-events \{\s*order: 4;/);
    // The wide block itself must not re-order anything.
    expect(workflowWide).not.toMatch(/order:/);
  });

  it('is appended at the end of workflow.css', () => {
    expect(workflowCss.trimEnd().endsWith(workflowWide)).toBe(true);
  });
});

describe('performance wide-screen cards', () => {
  it('appends a >=1600px block with a full-width KPI row', () => {
    expect(performanceWide).not.toBe('');
    expect(performanceWide).toMatch(/\.stat-grid\.perf-kpis \{[^}]*grid-template-columns: repeat\(8, minmax\(0, 1fr\)\)/);
    // The two panel columns come from the page container query; the wide block
    // must not repeat them.
    expect(performanceWide).not.toMatch(/\.perf-panels/);
    expect(performanceWide).not.toMatch(/\.perf-wide/);
    expect(performanceWide).not.toMatch(/max-width/);
  });

  it('is appended at the end of performance.css', () => {
    expect(performanceCss.trimEnd().endsWith(performanceWide)).toBe(true);
  });
});

describe('browser zoom owns density', () => {
  it('never forces a root font size at wide widths (zooming out would enlarge text)', () => {
    const baseCss = readSource('styles/base.css');
    expect(baseCss).not.toMatch(/@media \(min-width: 2400px\)/);
  });
});

describe('tall portrait Overview timeline', () => {
  it('gives the timeline strip ~32% of the height on a 1080x1920 monitor', () => {
    expect(overviewPortrait).not.toBe('');
    expect(overviewPortrait).toContain('(orientation: portrait) and (min-height: 1700px) and (min-width: 700px)');
    expect(overviewPortrait).toMatch(/grid-template-rows: auto auto minmax\(0, 1fr\) auto minmax\(0, 32%\) auto/);
    // Only the stacked portrait layout takes the 32 % row, never the landscape
    // right-hand timeline column (e.g. a 1200x1800 portrait window).
    expect(overviewPortrait).toContain('(max-width: 1099px)');
    // Phones at zoom and narrow tall windows keep the normal portrait layout.
    expect(overviewPortrait).toContain('(min-width: 700px)');
  });

  it('lifts the four-row cap only for that tall portrait case', () => {
    expect(overviewPortrait).toMatch(/\.timeline-row:nth-child\(n \+ 5\) \{[^}]*display: grid/);
    // The tablet portrait rule still caps at four rows everywhere else.
    expect(overviewCss).toMatch(/@media \(max-width: 1099px\) \{[\s\S]*nth-child\(n \+ 5\) \{\s*display: none/);
    // 1700px is taller than the tablet's 1156px CSS viewport.
    expect(Number(overviewPortrait.match(/min-height: (\d+)px/)?.[1])).toBeGreaterThan(1156);
  });

  it('lets the measured row count follow the taller strip', () => {
    expect(timelineStripSource).toContain("'(orientation: portrait) and (min-height: 1700px) and (min-width: 700px)'");
    expect(timelineStripSource).toMatch(/landscape \|\| tallPortrait \? fit : Math\.min\(4, fit\)/);
  });

  it('measures the panel-body content box, not its padding box', () => {
    expect(timelineStripSource).toMatch(/getComputedStyle\(body\)/);
    expect(timelineStripSource).toMatch(/parseFloat\(bodyStyles\.paddingTop\)/);
    expect(timelineStripSource).toMatch(/parseFloat\(bodyStyles\.paddingBottom\)/);
    expect(timelineStripSource).toMatch(/getBoundingClientRect\(\)\.height - verticalPadding/);
  });

  it('is appended at the end of overview.css', () => {
    expect(overviewCss.trimEnd().endsWith(overviewPortrait)).toBe(true);
  });
});
