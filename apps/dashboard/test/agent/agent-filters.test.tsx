// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { AgentStatus } from '@aidash/contracts';
import { AgentFilterBar } from '../../src/screens/agent/AgentFilterBar';
import {
  EMPTY_AGENT_FILTERS, effectiveAgentStatus, isEditableTarget, matchesAgentFilters, parseAgentFilters,
  providerOptions, serializeAgentFilters, toggleFilterValue,
} from '../../src/screens/agent/agentFilters';
import type { AgentFilters, FilterableAgent } from '../../src/screens/agent/agentFilters';

function agent(overrides: Partial<FilterableAgent> = {}): FilterableAgent {
  return {
    name: 'Claude Worker',
    project: 'Alpha Project',
    model: 'opus',
    status: 'active',
    providers: ['claude'],
    ...overrides,
  };
}

describe('agent filter URL hash', () => {
  it('falls back to defaults for an empty or unrelated hash', () => {
    expect(parseAgentFilters('')).toEqual(EMPTY_AGENT_FILTERS);
    expect(parseAgentFilters('#main-content')).toEqual(EMPTY_AGENT_FILTERS);
  });

  it('reads query, status and provider lists and drops unknown statuses', () => {
    const parsed = parseAgentFilters('#q=opus&status=active,failed,bogus&provider=claude,codex');
    expect(parsed.query).toBe('opus');
    expect(parsed.statuses).toEqual(['active', 'failed']);
    expect(parsed.providers).toEqual(['claude', 'codex']);
  });

  it('round-trips through the hash and keeps unrelated keys', () => {
    const filters: AgentFilters = { query: 'gpt', statuses: ['active'], providers: ['openai'] };
    expect(parseAgentFilters(serializeAgentFilters(filters))).toEqual(filters);

    const preserved = serializeAgentFilters(filters, '#keep=1');
    expect(preserved).toContain('keep=1');
    expect(parseAgentFilters(serializeAgentFilters(EMPTY_AGENT_FILTERS, preserved))).toEqual(EMPTY_AGENT_FILTERS);
  });

  it('omits an empty query or empty chip lists from the hash', () => {
    expect(serializeAgentFilters(EMPTY_AGENT_FILTERS)).toBe('');
    expect(serializeAgentFilters({ query: '   ', statuses: [], providers: [] })).toBe('');
  });
});

describe('agent filter matching', () => {
  it('matches text on name, project and model, case-insensitively', () => {
    const subject = agent();
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, query: 'WORKER' })).toBe(true);
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, query: 'alpha' })).toBe(true);
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, query: 'OPUS' })).toBe(true);
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, query: 'codex' })).toBe(false);
  });

  it('applies status and provider chips together', () => {
    const subject = agent({ status: 'failed', providers: ['claude', 'codex'] });
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, statuses: ['failed'] })).toBe(true);
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, statuses: ['active'] })).toBe(false);
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, providers: ['codex'] })).toBe(true);
    expect(matchesAgentFilters(subject, { ...EMPTY_AGENT_FILTERS, providers: ['openai'] })).toBe(false);
  });

  it('prefers the effective status for chips and filtering', () => {
    expect(effectiveAgentStatus({ status: 'active', effectiveStatus: 'stale' })).toBe('stale');
    expect(effectiveAgentStatus({ status: 'active' })).toBe('active');
  });

  it('toggles a chip value without mutating the source list', () => {
    const source = ['active'] as const;
    expect(toggleFilterValue(source, 'failed')).toEqual(['active', 'failed']);
    expect(toggleFilterValue(source, 'active')).toEqual([]);
    expect(source).toEqual(['active']);
  });

  it('lists providers once, sorted', () => {
    expect(providerOptions([
      agent({ providers: ['openai', 'claude'] }),
      agent({ providers: ['claude'] }),
      agent({ providers: [] }),
    ])).toEqual(['claude', 'openai']);
  });

  it('leaves editable elements to the browser when "/" is pressed', () => {
    const make = (tag: string, contentEditable = false) => ({ tagName: tag, isContentEditable: contentEditable });
    expect(isEditableTarget(make('INPUT') as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget(make('TEXTAREA') as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget(make('SELECT') as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget(make('DIV', true) as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget(make('DIV') as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

const STATUSES: readonly AgentStatus[] = ['active', 'failed'];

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
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function bar(filters: AgentFilters = EMPTY_AGENT_FILTERS, onChange: (next: AgentFilters) => void = () => undefined): ReactElement {
  return (
    <AgentFilterBar
      filters={filters}
      statusOptions={STATUSES}
      providerOptions={['claude', 'codex']}
      resultCount={2}
      totalCount={5}
      onChange={onChange}
    />
  );
}

function render(element: ReactElement): void {
  act(() => {
    root.render(element);
  });
}

describe('agent filter bar', () => {
  it('exposes the search input to the "/" shortcut and renders chip rows', () => {
    render(bar());
    const input = container.querySelector<HTMLInputElement>('input[data-agent-filter-input]');
    expect(input).not.toBeNull();
    expect(input?.id).toBe('dr-agent-search');

    const statusGroup = container.querySelector('[aria-label="Filter by status"]');
    expect(statusGroup?.querySelectorAll('button')).toHaveLength(STATUSES.length);
    const providerGroup = container.querySelector('[aria-label="Filter by provider"]');
    expect(providerGroup?.querySelectorAll('button')).toHaveLength(2);
    expect(container.textContent).toContain('2 of 5 shown');
  });

  it('focuses the search input when "/" is pressed outside a field', () => {
    render(bar());
    const input = container.querySelector<HTMLInputElement>('input[data-agent-filter-input]');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    });
    expect(document.activeElement).toBe(input);
  });

  it('does not steal "/" while another field is being edited', () => {
    render(bar());
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    act(() => {
      other.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    });
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('toggles status and provider chips through onChange', () => {
    const changes: AgentFilters[] = [];
    const onChange = (next: AgentFilters): void => { changes.push(next); };
    render(bar(EMPTY_AGENT_FILTERS, onChange));

    const activeChip = container.querySelector<HTMLButtonElement>('[aria-label="Filter by status"] button');
    expect(activeChip).not.toBeNull();
    act(() => {
      activeChip?.click();
    });
    expect(changes.at(-1)).toEqual({ ...EMPTY_AGENT_FILTERS, statuses: ['active'] });

    const providerChip = container.querySelector<HTMLButtonElement>('[aria-label="Filter by provider"] button');
    act(() => {
      providerChip?.click();
    });
    expect(changes.at(-1)).toEqual({ ...EMPTY_AGENT_FILTERS, providers: ['claude'] });
  });

  it('clears every active filter at once', () => {
    const changes: AgentFilters[] = [];
    render(bar({ query: 'opus', statuses: ['active'], providers: ['claude'] }, (next) => { changes.push(next); }));

    const clear = container.querySelector<HTMLButtonElement>('button[data-agent-filter-clear]');
    expect(clear).not.toBeNull();
    act(() => {
      clear?.click();
    });
    expect(changes.at(-1)).toEqual(EMPTY_AGENT_FILTERS);
  });
});
