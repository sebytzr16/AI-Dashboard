import { Search } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { AgentStatus } from '@aidash/contracts';
import { StatusChip } from '../../components/ui';
import {
  EMPTY_AGENT_FILTERS, hasAgentFilters, isEditableTarget, toggleFilterValue,
} from './agentFilters';
import type { AgentFilters } from './agentFilters';
import './agent-filters.css';

export interface AgentFilterBarProps {
  filters: AgentFilters;
  statusOptions: readonly AgentStatus[];
  providerOptions: readonly string[];
  resultCount: number;
  totalCount: number;
  onChange: (filters: AgentFilters) => void;
}

/**
 * Text + chip filters for the agent list. The search field carries an id/data
 * attribute so the "/" shortcut can focus it from anywhere on the drilldown.
 */
export function AgentFilterBar({
  filters, statusOptions, providerOptions, resultCount, totalCount, onChange,
}: AgentFilterBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const active = hasAgentFilters(filters);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent): void => {
      if (event.key !== '/' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

  return (
    <div className="af-bar" role="search" aria-label="Filter agents">
      <div className="dr-search">
        <label className="sr-only" htmlFor="dr-agent-search">Search agents</label>
        <Search size={14} aria-hidden="true" />
        <input
          ref={inputRef}
          id="dr-agent-search"
          data-agent-filter-input
          type="search"
          className="dr-search-input"
          placeholder="Search name, project or model"
          value={filters.query}
          onChange={(event) => onChange({ ...filters, query: event.target.value })}
        />
        <kbd className="af-kbd" aria-hidden="true">/</kbd>
      </div>

      <div className="af-chip-row" role="group" aria-label="Filter by status">
        <span className="af-chip-label">Status</span>
        <div className="af-chip-scroll">
          {statusOptions.map((status) => (
            <button
              key={status}
              type="button"
              className="af-chip"
              aria-pressed={filters.statuses.includes(status)}
              onClick={() => onChange({ ...filters, statuses: toggleFilterValue(filters.statuses, status) })}
            >
              <StatusChip status={status} compact />
            </button>
          ))}
        </div>
      </div>

      {providerOptions.length > 0 ? (
        <div className="af-chip-row" role="group" aria-label="Filter by provider">
          <span className="af-chip-label">Provider</span>
          <div className="af-chip-scroll">
            {providerOptions.map((provider) => (
              <button
                key={provider}
                type="button"
                className="af-chip"
                aria-pressed={filters.providers.includes(provider)}
                onClick={() => onChange({ ...filters, providers: toggleFilterValue(filters.providers, provider) })}
              >
                <span className="truncate">{provider}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="af-meta">
        <span className="af-count" role="status" aria-live="polite">{resultCount} of {totalCount} shown</span>
        {active ? (
          <button
            type="button"
            className="btn btn-quiet xs af-clear"
            data-agent-filter-clear
            onClick={() => onChange(EMPTY_AGENT_FILTERS)}
          >
            Clear filters
          </button>
        ) : null}
      </div>
    </div>
  );
}
