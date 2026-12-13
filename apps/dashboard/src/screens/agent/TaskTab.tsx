import { CheckCircle2, Circle, CircleDot, ListChecks } from 'lucide-react';
import { useMemo } from 'react';
import type { AgentInstance, Task } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName, maskTaskText } from '../../store/privacy';
import { agentPseudonymIndex, buildPseudonymIndex } from '../../lib/pseudonyms';
import { EmptyState, Panel, QualityBadge, Tag } from '../../components/ui';
import { ageLabel, milestoneProgress } from './helpers';

const EMPTY_TASKS: readonly Task[] = [];

const TASK_TONE: Readonly<Record<Task['status'], 'iris' | 'cyan' | 'mint' | 'amber' | 'coral' | 'neutral'>> = {
  queued: 'neutral',
  active: 'iris',
  reviewing: 'cyan',
  blocked: 'amber',
  completed: 'mint',
  failed: 'coral',
  unknown: 'neutral',
};

function agentTask(agent: AgentInstance, tasks: readonly Task[]): Task | null {
  if (agent.taskId) {
    const direct = tasks.find((task) => task.id === agent.taskId);
    if (direct) return direct;
  }
  return tasks.find((task) => task.ownerAgentId === agent.id && task.status !== 'completed' && task.status !== 'failed') ?? null;
}

function ProgressRing({ percent, label }: { percent: number; label: string }) {
  const radius = 24;
  const circumference = 2 * Math.PI * radius;
  const filled = Math.min(100, Math.max(0, percent));
  return (
    <svg className="dr-ring" viewBox="0 0 64 64" width={64} height={64} role="img" aria-label={`${label}: ${Math.round(filled)} percent of milestones complete`}>
      <circle className="dr-ring-track" cx={32} cy={32} r={radius} strokeWidth={6} fill="none" />
      <circle
        className="dr-ring-fill"
        cx={32}
        cy={32}
        r={radius}
        strokeWidth={6}
        fill="none"
        strokeDasharray={`${(filled / 100) * circumference} ${circumference}`}
        strokeLinecap="round"
        transform="rotate(-90 32 32)"
      />
      <text x={32} y={32} textAnchor="middle" dominantBaseline="middle" className="dr-ring-value">
        {`${Math.round(filled)}%`}
      </text>
    </svg>
  );
}

export function CurrentTaskCard({ agent }: { agent: AgentInstance }) {
  const tasks = useDashboard((state) => state.snapshot?.tasks ?? EMPTY_TASKS);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const task = agentTask(agent, tasks);

  if (!task) {
    return (
      <Panel title="Current Task" className="dr-card">
        <EmptyState
          title="No task reported"
          description="This tool does not expose task titles or progress for the agent, or none is active."
          icon={<ListChecks size={18} />}
        />
      </Panel>
    );
  }

  const progress = milestoneProgress(task);
  const milestones = task.milestones;
  // The step in progress is the first open milestone named like the reported stage.
  const currentIndex = milestones && task.stage
    ? milestones.findIndex((m) => m.completedAt === undefined && m.label === task.stage)
    : -1;

  return (
    <Panel
      title="Current Task"
      badge={<Tag tone={TASK_TONE[task.status]}>{task.status}</Tag>}
      className="dr-card"
    >
      <div className="dr-task">
        <div className="dr-task-main">
          <p className="dr-task-title">{maskTaskText(task.title, privacyMode)}</p>
          <div className="row xs muted">
            {task.stage ? <span>Stage: {maskTaskText(task.stage, privacyMode)}</span> : null}
            {task.assignedAt ? <span>Assigned {ageLabel(task.assignedAt)}</span> : null}
            {task.startedAt ? <span>Started {ageLabel(task.startedAt)}</span> : null}
            {task.blockingReason && task.status === 'blocked' ? <span className="dr-task-blocked">Blocked: {maskTaskText(task.blockingReason, privacyMode)}</span> : null}
          </div>
        </div>
        {progress ? (
          <div className="dr-task-ring">
            <ProgressRing percent={progress.percent} label="Milestones" />
            <span className="xs muted">{progress.completed} / {progress.total} milestones</span>
            <QualityBadge quality="derived" />
          </div>
        ) : (
          <p className="xs muted dr-task-status-only">
            Progress is not known for this task, so no percentage is shown.
          </p>
        )}
      </div>

      {milestones && milestones.length > 0 ? (
        <div className="dr-task-milestones">
          <span className="dr-fact-label">Subtasks</span>
          <ul className="dr-checklist">
            {milestones.map((milestone, index) => (
              <li key={`${milestone.label}-${index}`} data-done={milestone.completedAt !== undefined ? 'true' : 'false'} data-current={index === currentIndex ? 'true' : undefined}>
                {milestone.completedAt !== undefined
                  ? <CheckCircle2 size={14} aria-hidden="true" />
                  : index === currentIndex
                    ? <CircleDot size={14} aria-hidden="true" />
                    : <Circle size={14} aria-hidden="true" />}
                <span>{maskTaskText(milestone.label, privacyMode)}</span>
                {milestone.completedAt !== undefined
                  ? <span className="xs faint">{ageLabel(milestone.completedAt)}</span>
                  : index === currentIndex
                    ? <span className="xs dr-checklist-current">In progress</span>
                    : <span className="xs faint">Pending</span>}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Panel>
  );
}

export function TaskTab({ agent }: { agent: AgentInstance }) {
  const snapshot = useDashboard((state) => state.snapshot);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const task = agentTask(agent, snapshot?.tasks ?? EMPTY_TASKS);
  const pseudonyms = useMemo(() => buildPseudonymIndex(snapshot), [snapshot]);

  if (!task) {
    return (
      <Panel title="Task">
        <EmptyState
          title="Not available for this tool"
          description="No task, milestone list or review lifecycle was reported for this agent."
          icon={<ListChecks size={18} />}
        />
      </Panel>
    );
  }

  const progress = milestoneProgress(task);
  const reviews = task.reviews;
  const dependencyIds = task.dependsOnTaskIds;
  const dependencies: Task[] = dependencyIds === undefined ? [] : dependencyIds.flatMap((id) => {
    const dependency = snapshot?.tasks.find((candidate) => candidate.id === id);
    return dependency ? [dependency] : [];
  });
  const owner = task.ownerAgentId
    ? snapshot?.agents.find((candidate) => candidate.id === task.ownerAgentId) ?? null
    : null;
  const ownerLabel = task.ownerAgentId
    ? (owner ? maskAgentName(owner.name, agentPseudonymIndex(pseudonyms, owner.id), privacyMode) : task.ownerAgentId)
    : '—';

  return (
    <div className="dr-tab-grid">
      <CurrentTaskCard agent={agent} />
      <Panel title="Task details" className="dr-card">
        <dl className="dr-facts">
          <div>
            <dt>Task ID</dt>
            <dd className="mono xs truncate" title={task.id}>{task.id}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd><Tag tone={TASK_TONE[task.status]}>{task.status}</Tag></dd>
          </div>
          <div>
            <dt>Stage</dt>
            <dd>{task.stage ? maskTaskText(task.stage, privacyMode) : '—'}</dd>
          </div>
          <div>
            <dt>Owner</dt>
            <dd>{ownerLabel}</dd>
          </div>
          <div>
            <dt>Completed</dt>
            <dd>{task.completedAt ? ageLabel(task.completedAt) : '—'}</dd>
          </div>
          <div>
            <dt>Progress</dt>
            <dd>{progress ? `${progress.completed} / ${progress.total} milestones` : 'Not reported'}</dd>
          </div>
          {task.blockingReason && task.status === 'blocked' ? (
            <div>
              <dt>Blocking reason</dt>
              <dd>{maskTaskText(task.blockingReason, privacyMode)}</dd>
            </div>
          ) : null}
        </dl>
      </Panel>

      <Panel title="Reviews" subtitle={!reviews || reviews.length === 0 ? 'None reported' : `${reviews.length} review events`} className="dr-card">
        {!reviews || reviews.length === 0 ? (
          <p className="muted small">No review lifecycle was observed for this task.</p>
        ) : (
          <ul className="dr-review-list">
            {reviews.map((review, index) => (
              <li key={`${review.timestamp}-${index}`}>
                <Tag tone={review.status === 'passed' ? 'mint' : review.status === 'rejected' ? 'coral' : 'amber'}>
                  {review.status}
                </Tag>
                <span className="xs muted">{ageLabel(review.timestamp)}</span>
                <QualityBadge quality={review.provenance.quality} />
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {dependencies.length > 0 ? (
        <Panel title="Depends on" className="dr-card">
          <ul className="dr-dependency-list">
            {dependencies.map((dependency) => (
              <li key={dependency.id}>
                <Tag tone={TASK_TONE[dependency.status]}>{dependency.status}</Tag>
                <span className="truncate">{maskTaskText(dependency.title, privacyMode)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}
