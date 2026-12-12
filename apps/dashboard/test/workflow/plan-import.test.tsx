// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAX_PLAN_CONTENT_BYTES } from '@aidash/contracts';
import type { PlanImportResult } from '@aidash/contracts';
import { ImportedPlansPanel } from '../../src/screens/workflow/ImportedPlans';
import { PlanImportDialog } from '../../src/screens/workflow/PlanImportDialog';
import {
  planFileError, planFormatForFileName, requestPlanImport, requestPlans,
} from '../../src/screens/workflow/planImport';
import { postJson } from '../../src/net/api';

vi.mock('../../src/net/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/net/api')>();
  return { ...actual, postJson: vi.fn() };
});

describe('plan import client helpers', () => {
  it('infers the parser from the selected file and rejects unsupported or oversized files', () => {
    expect(planFormatForFileName('plan.md')).toBe('markdown');
    expect(planFormatForFileName('PLAN.MARKDOWN')).toBe('markdown');
    expect(planFormatForFileName('plan.json')).toBe('json');

    expect(planFileError({ name: 'plan.md', size: 1024 })).toBeNull();
    expect(planFileError({ name: 'plan.json', size: 1024 })).toBeNull();
    expect(planFileError({ name: 'plan.exe', size: 1024 })).toContain('Markdown');
    expect(planFileError({ name: 'plan.md', size: MAX_PLAN_CONTENT_BYTES + 1 })).toContain('256 KB');
  });

  it('posts to the import endpoint and preserves the preview flag', async () => {
    const fetcher = vi.fn(async () => ({ plan: {}, stored: false })) as unknown as typeof import('../../src/net/api').postJson;
    await requestPlanImport(
      { content: '# Plan\n- [ ] A', format: 'markdown', preview: true },
      fetcher,
    );
    expect(fetcher).toHaveBeenCalledWith('/api/v1/plans/import', {
      content: '# Plan\n- [ ] A', format: 'markdown', preview: true,
    });
  });

  it('reads stored plans from the read endpoint', async () => {
    const fetcher = vi.fn(async () => ({ plans: [] })) as unknown as typeof import('../../src/net/api').getJson;
    await expect(requestPlans(fetcher)).resolves.toEqual({ plans: [] });
    expect(fetcher).toHaveBeenCalledWith('/api/v1/plans');
  });
});

function previewResult(): PlanImportResult {
  return {
    plan: {
      id: 'plan:release-plan',
      revision: 1,
      title: 'Release plan',
      contentHash: 'a'.repeat(64),
      format: 'markdown',
      sourceName: null,
      createdAt: '2026-12-12T00:00:00.000Z',
      nodes: [
        {
          id: 'section:phase-1',
          kind: 'section',
          parentId: null,
          title: 'Phase 1',
          status: 'unknown',
          dependsOn: [],
          optional: false,
          sourceLine: 3,
          section: null,
        },
        {
          id: 'task:build-it',
          kind: 'task',
          parentId: 'section:phase-1',
          title: 'Build it',
          status: 'queued',
          dependsOn: [],
          optional: false,
          sourceLine: 4,
          section: 'Phase 1',
        },
      ],
    },
    stored: false,
    created: false,
    taskCount: 1,
    sectionCount: 1,
    counts: { queued: 1, active: 0, reviewing: 0, blocked: 0, completed: 0, failed: 0, unknown: 0 },
    warnings: [{ code: 'no_title', message: 'No title heading was found.' }],
    previousRevisions: 0,
  };
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')]
    .find((candidate) => candidate.textContent?.includes(label));
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  // React 18 only enables act() when the test environment opts in.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.mocked(postJson).mockReset();
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
});

async function renderDialog(onSaved?: () => void): Promise<void> {
  await act(async () => {
    root.render(<PlanImportDialog open onClose={() => {}} {...(onSaved ? { onSaved } : {})} />);
  });
}

async function preparePreview(onSaved?: () => void): Promise<void> {
  await renderDialog(onSaved);
  const textarea = container.querySelector('textarea');
  if (!textarea) throw new Error('Plan content textarea is missing');
  await act(async () => {
    setTextarea(textarea, '# Release plan\n- [ ] Build it');
  });
  const preview = findButton(container, 'Preview');
  if (!preview) throw new Error('Preview button is missing');
  await act(async () => { preview.click(); });
}

describe('imported plans panel', () => {
  it('lists stored revisions and shows an empty state instead of a zero count', () => {
    const plan = previewResult().plan;
    const html = renderToStaticMarkup(
      <ImportedPlansPanel plans={[plan]} error={null} onImport={() => {}} />,
    );
    expect(html).toContain('Imported plans');
    expect(html).toContain('Release plan');
    expect(html).toContain('Revision 1');
    expect(html).toContain('1 task');

    expect(renderToStaticMarkup(
      <ImportedPlansPanel plans={[]} error={null} onImport={() => {}} />,
    )).toContain('No plans imported yet');
  });
});

describe('plan import dialog', () => {
  it('shows counts and warnings before Save, and hides Save until a preview and after an edit', async () => {
    vi.mocked(postJson).mockResolvedValue(previewResult());
    await preparePreview();

    expect(container.textContent).toContain('Import plan');
    expect(container.textContent).toContain('never sent to agents');
    expect(postJson).toHaveBeenCalledWith('/api/v1/plans/import', {
      content: '# Release plan\n- [ ] Build it', format: 'markdown', preview: true,
    });
    expect(container.querySelector('[aria-label="Declared task counts"]')?.textContent).toContain('Queued');
    expect(container.querySelector('.plan-import-warnings')?.textContent).toContain('No title heading was found.');
    expect(container.textContent).toContain('plan:release-plan');
    expect(findButton(container, 'Save revision 1')).toBeDefined();

    const textarea = container.querySelector('textarea');
    if (!textarea) throw new Error('Plan content textarea is missing');
    await act(async () => {
      setTextarea(textarea, '# Release plan\n- [ ] Build it\n- [ ] More work');
    });
    expect(findButton(container, 'Save revision')).toBeUndefined();
  });

  it('saves with preview:false and the derived plan id, then reports the new revision', async () => {
    const requests: Array<Record<string, unknown>> = [];
    vi.mocked(postJson).mockImplementation(async (_path, body) => {
      const request = body as Record<string, unknown>;
      requests.push(request);
      if (request.preview === true) return previewResult();
      const preview = previewResult();
      return {
        ...preview,
        stored: true,
        created: true,
        previousRevisions: 1,
        plan: { ...preview.plan, revision: 2 },
      };
    });
    const onSaved = vi.fn();
    await preparePreview(onSaved);

    const save = findButton(container, 'Save revision 1');
    if (!save) throw new Error('Save button is missing');
    await act(async () => { save.click(); });

    expect(requests).toEqual([
      { content: '# Release plan\n- [ ] Build it', format: 'markdown', preview: true },
      {
        content: '# Release plan\n- [ ] Build it',
        format: 'markdown',
        planId: 'plan:release-plan',
        preview: false,
      },
    ]);
    expect(container.textContent).toContain('Saved revision 2 on this host.');
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
