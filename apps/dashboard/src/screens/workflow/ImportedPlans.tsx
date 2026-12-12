import { Upload } from 'lucide-react';
import type { Plan } from '@aidash/contracts';
import { Panel, Tag } from '../../components/ui';

export interface ImportedPlansPanelProps {
  plans: readonly Plan[];
  error: string | null;
  onImport: () => void;
}

function taskCount(plan: Plan): number {
  return plan.nodes.filter((node) => node.kind === 'task').length;
}

/** Read-only view of the plan revisions stored on the host. */
export function ImportedPlansPanel({ plans, error, onImport }: ImportedPlansPanelProps) {
  return (
    <Panel
      className="wf-plans"
      title="Imported plans"
      subtitle="Local revisions on this host; never sent to agents"
      actions={(
        <button type="button" className="btn btn-quiet xs" onClick={onImport}>
          <Upload size={14} aria-hidden="true" /> Import plan
        </button>
      )}
    >
      {error !== null ? <p className="dialog-status" data-tone="danger" role="alert">{error}</p> : null}
      {plans.length === 0 ? (
        <p className="xs muted">
          No plans imported yet. Import a Markdown checklist or JSON plan to keep a local revision history.
        </p>
      ) : (
        <ul className="wf-plan-list" aria-label="Imported plan revisions">
          {plans.map((plan) => {
            const tasks = taskCount(plan);
            return (
              <li key={plan.id} className="wf-plan-row">
                <span className="truncate" title={plan.title}>{plan.title}</span>
                <span className="xs muted truncate" title={plan.id}>{plan.id}</span>
                <Tag tone="iris">Revision {plan.revision}</Tag>
                <span className="xs muted">{tasks} task{tasks === 1 ? '' : 's'}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
