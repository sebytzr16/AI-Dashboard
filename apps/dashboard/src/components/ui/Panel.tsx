import { createContext, useContext, useId, useMemo } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useCollapsed } from './useCollapsed';

export interface PanelCollapsible {
  /** Persists the per-card flag under `aidash.collapse.<storageKey>`. */
  storageKey: string;
  defaultCollapsed?: boolean;
  /** Total row count; when collapsed, shown next to the chevron as "3 of 12". */
  total?: number;
  /** Items a collapsed card keeps; defaults to COLLAPSE_ROW_LIMIT. */
  limit?: number;
}

export interface PanelProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  id?: string;
  /** Panel-level activation (tap/click). Provide a keyboard path elsewhere in the panel. */
  onActivate?: () => void;
  ariaLabel?: string;
  /** Adds the header chevron that collapses the card; children read the state via usePanelCollapsed. */
  collapsible?: PanelCollapsible;
}

export interface PanelCollapseContextValue {
  collapsed: boolean;
}

export const PanelCollapseContext = createContext<PanelCollapseContextValue>({ collapsed: false });

/** True when the surrounding Panel is collapsed; use with collapseRows to slice a long list. */
export function usePanelCollapsed(): boolean {
  return useContext(PanelCollapseContext).collapsed;
}

/** Rows a collapsed card keeps visible by default; hidden is the remainder. */
export const COLLAPSE_ROW_LIMIT = 3;

export function collapseRows<T>(items: T[], collapsed: boolean, limit = COLLAPSE_ROW_LIMIT): { visible: T[]; hidden: number } {
  if (!collapsed) return { visible: items, hidden: 0 };
  const count = Math.max(0, Math.trunc(limit));
  const visible = items.slice(0, count);
  return { visible, hidden: Math.max(0, items.length - visible.length) };
}

function ChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function Panel({
  title, subtitle, badge, actions, children, footer, className, id, onActivate, ariaLabel, collapsible,
}: PanelProps) {
  const autoId = useId();
  const bodyId = `${id ?? autoId}-body`;
  const [storedCollapsed, toggleCollapsed] = useCollapsed(collapsible?.storageKey ?? '', collapsible?.defaultCollapsed ?? true);
  const collapsed = collapsible ? storedCollapsed : false;
  const collapseLimit = collapsible?.limit ?? COLLAPSE_ROW_LIMIT;
  const collapseValue = useMemo<PanelCollapseContextValue>(() => ({ collapsed }), [collapsed]);

  const titleText = typeof title === 'string' && title.trim() ? title.trim() : null;
  const collapseLabel = collapsed
    ? (titleText ? `Expand ${titleText}` : 'Expand card')
    : (titleText ? `Collapse ${titleText}` : 'Collapse card');

  function onKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (!onActivate || event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onActivate();
    }
  }

  return (
    <section
      id={id}
      className={`panel${className ? ` ${className}` : ''}`}
      aria-label={ariaLabel}
      data-interactive={onActivate ? 'true' : undefined}
      data-collapsed={collapsible ? (collapsed ? 'true' : 'false') : undefined}
      role={onActivate ? 'button' : undefined}
      tabIndex={onActivate ? 0 : undefined}
      onClick={onActivate}
      onKeyDown={onActivate ? onKeyDown : undefined}
    >
          {title || actions || collapsible ? (
            <header className="panel-head">
              <div className="panel-heading">
                {title ? <h2 className="panel-title truncate">{title}</h2> : null}
                {subtitle ? <span className="panel-subtitle">{subtitle}</span> : null}
              </div>
              {badge || actions || collapsible ? (
                <div className="panel-actions">
                  {badge}
                  {actions}
                  {collapsible && (collapsible.total === undefined || collapsible.total > collapseLimit) ? (
                    <>
                      {collapsed && collapsible.total !== undefined ? (
                        <span className="panel-collapse-count">
                          {Math.min(collapseLimit, Math.max(0, collapsible.total))} of {Math.max(0, collapsible.total)}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="panel-collapse"
                        aria-expanded={!collapsed}
                        aria-controls={bodyId}
                        aria-label={collapseLabel}
                        title={collapseLabel}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleCollapsed();
                        }}
                      >
                        <ChevronIcon />
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </header>
          ) : null}
      <PanelCollapseContext.Provider value={collapseValue}>
        <div className="panel-body" id={bodyId}>{children}</div>
      </PanelCollapseContext.Provider>
      {footer ? <footer className="panel-footer">{footer}</footer> : null}
    </section>
  );
}
