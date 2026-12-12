import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInstance, Provenance, Task } from '@aidash/contracts';
import { observedTaskProgress, taskAgentIndex, taskAttemptChain } from '../../src/screens/workflow/helpers';
import { TaskAttemptChain, WorkflowProgress, WorkflowTaskList } from '../../src/screens/workflow/parts';

const REPORTED: Provenance = { quality: 'exact', method: 'reported' };

function agent(id: string, overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status: 'active',
    statusProvenance: REPORTED,
    lastObservedAt: '2026-11-28T09:59:00.000Z',
    ...overrides,
  };
}

function task(id: string, status: Task['status'], overrides: Partial<Task> = {}): Task {
  return {
    id,
    workSessionId: 'ws1',
    title: `Task ${id}`,
    status,
    ...overrides,
  };
}

const WORKER = agent('worker', { name: 'Worker Agent', taskId: 't1' });
const REVIEWER = agent('reviewer', { name: 'Reviewer Agent' });
const AGENTS = [WORKER, REVIEWER];
const MASK_INDEX = new Map([['worker', 0], ['reviewer', 1]]);

const REJECTED_TASK = task('t1', 'active', {
  ownerAgentId: 'worker',
  startedAt: '2026-11-28T09:00:00.000Z',
  reviews: [
    { status: 'requested', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:10:00.000Z', provenance: REPORTED },
    { status: 'rejected', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:20:00.000Z', provenance: REPORTED },
  ],
});

describe('task attempt chain', () => {
  it('derives attempt 1 failed -> reviews -> attempt 2 from observed task/agent links', () => {
    const steps = taskAttemptChain(REJECTED_TASK, AGENTS);

    expect(steps.map((step) => step.kind)).toEqual(['attempt', 'review', 'review', 'attempt']);
    expect(steps[0]).toMatchObject({ attempt: 1, outcome: 'failed', agentId: 'worker' });
    expect(steps[1]).toMatchObject({ review: 'requested', agentId: 'reviewer' });
    expect(steps[2]).toMatchObject({ review: 'rejected', agentId: 'reviewer' });
    // The owner's own taskId backlink is the same session, not evidence for attempt 2.
    expect(steps[3]).toMatchObject({ attempt: 2, outcome: 'active', agentId: null });
    expect(new Set(steps.map((step) => step.id)).size).toBe(steps.length);
  });

  it('attributes a distinct observed session to a revision attempt', () => {
    const helper = agent('helper', { name: 'Helper Agent', taskId: 't1' });
    const steps = taskAttemptChain(REJECTED_TASK, [...AGENTS, helper]);

    expect(steps[0]).toMatchObject({ attempt: 1, agentId: 'worker' });
    expect(steps.find((step) => step.kind === 'attempt' && step.attempt === 2)?.agentId).toBe('helper');
  });

  it('places linked sessions into attempts by observation window, not snapshot order', () => {
    const twoRejections = task('t1', 'active', {
      ownerAgentId: 'worker',
      startedAt: '2026-11-28T09:00:00.000Z',
      reviews: [
        { status: 'rejected', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:20:00.000Z', provenance: REPORTED },
        { status: 'rejected', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:40:00.000Z', provenance: REPORTED },
      ],
    });
    // Snapshot order is the reverse of the real attempt order.
    const late = agent('late', { name: 'Late Agent', taskId: 't1', lastObservedAt: '2026-11-28T09:50:00.000Z' });
    const early = agent('early', { name: 'Early Agent', taskId: 't1', lastObservedAt: '2026-11-28T09:30:00.000Z' });
    const steps = taskAttemptChain(twoRejections, [WORKER, REVIEWER, late, early]);

    expect(steps.find((step) => step.kind === 'attempt' && step.attempt === 2)?.agentId).toBe('early');
    expect(steps.find((step) => step.kind === 'attempt' && step.attempt === 3)?.agentId).toBe('late');
  });

  it('leaves an attempt unknown when no linked session falls in its window', () => {
    // Observed before the rejection, so it cannot be evidence for the revision.
    const stale = agent('stale', { name: 'Stale Agent', taskId: 't1', lastObservedAt: '2026-11-28T09:00:00.000Z' });
    const steps = taskAttemptChain(REJECTED_TASK, [WORKER, REVIEWER, stale]);

    expect(steps.find((step) => step.kind === 'attempt' && step.attempt === 2)?.agentId).toBeNull();
  });

  it('keeps each review attributed to its own observed reviewer', () => {
    const secondReviewer = agent('reviewer2', { name: 'Second Reviewer' });
    const chained = task('t1', 'active', {
      ownerAgentId: 'worker',
      reviews: [
        { status: 'requested', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:10:00.000Z', provenance: REPORTED },
        { status: 'rejected', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:20:00.000Z', provenance: REPORTED },
        { status: 'requested', reviewerAgentId: 'reviewer2', timestamp: '2026-11-28T09:30:00.000Z', provenance: REPORTED },
        { status: 'passed', reviewerAgentId: 'reviewer2', timestamp: '2026-11-28T09:40:00.000Z', provenance: REPORTED },
      ],
    });
    const steps = taskAttemptChain(chained, [...AGENTS, secondReviewer]);

    expect(steps.filter((step) => step.kind === 'review').map((step) => step.agentId))
      .toEqual(['reviewer', 'reviewer', 'reviewer2', 'reviewer2']);
    expect(steps.filter((step) => step.kind === 'attempt' && step.attempt === 2)[0]?.agentId).toBeNull();
  });

  it('lets a reported failed status win over a passed review while showing both', () => {
    const failed = task('t1', 'failed', {
      ownerAgentId: 'worker',
      reviews: [
        { status: 'passed', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:30:00.000Z', provenance: REPORTED },
      ],
    });
    const steps = taskAttemptChain(failed, AGENTS);

    expect(steps[0]).toMatchObject({ outcome: 'failed', agentId: 'worker' });
    expect(steps[1]).toMatchObject({ review: 'passed', agentId: 'reviewer' });
  });

  it('builds the same chain through a precomputed task/agent index', () => {
    const index = taskAgentIndex([...AGENTS, agent('helper', { taskId: 't1' })]);
    expect(taskAttemptChain(REJECTED_TASK, [], index)).toEqual(taskAttemptChain(REJECTED_TASK, [...AGENTS, agent('helper', { taskId: 't1' })]));
  });

  it('adds attempts only after explicit rejections and keeps a plain task at one attempt', () => {
    const plain = task('t2', 'active', { ownerAgentId: 'worker' });
    expect(taskAttemptChain(plain, AGENTS)).toHaveLength(1);

    const requestedOnly = task('t2', 'reviewing', {
      ownerAgentId: 'worker',
      reviews: [
        { status: 'requested', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:10:00.000Z', provenance: REPORTED },
      ],
    });
    expect(taskAttemptChain(requestedOnly, AGENTS).filter((step) => step.kind === 'attempt')).toHaveLength(1);
  });

  it('keeps unknown agent links unknown instead of inventing a session', () => {
    const unknown = task('t3', 'reviewing', {
      ownerAgentId: 'ghost-worker',
      reviews: [
        { status: 'requested', reviewerAgentId: 'ghost-reviewer', timestamp: '2026-11-28T09:10:00.000Z', provenance: REPORTED },
      ],
    });
    const steps = taskAttemptChain(unknown, AGENTS);
    expect(steps[0]?.agentId).toBeNull();
    expect(steps[1]?.agentId).toBeNull();
    expect(taskAttemptChain(unknown, []).every((step) => step.agentId === null)).toBe(true);
  });

  it('sorts reviews chronologically and lets the source status settle the latest attempt', () => {
    const completed = task('t4', 'completed', {
      ownerAgentId: 'worker',
      reviews: [
        { status: 'passed', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:30:00.000Z', provenance: REPORTED },
        { status: 'requested', reviewerAgentId: 'reviewer', timestamp: '2026-11-28T09:05:00.000Z', provenance: REPORTED },
      ],
    });
    const steps = taskAttemptChain(completed, AGENTS);
    expect(steps.map((step) => step.review ?? step.outcome)).toEqual([
      'completed', 'requested', 'passed',
    ]);
  });

  it('renders the chain with masked agent names in privacy mode', () => {
    const steps = taskAttemptChain(REJECTED_TASK, AGENTS);
    const html = renderToStaticMarkup(
      <TaskAttemptChain steps={steps} agents={AGENTS} maskIndex={MASK_INDEX} privacyMode={false} />,
    );
    expect(html).toContain('aria-label="Attempt and review chain"');
    expect(html).toContain('Attempt 1');
    expect(html).toContain('Failed review');
    expect(html).toContain('Review rejected');
    expect(html).toContain('Attempt 2');
    expect(html).toContain('Worker Agent');
    expect(html).toContain('Reviewer Agent');

    const hidden = renderToStaticMarkup(
      <TaskAttemptChain steps={steps} agents={AGENTS} maskIndex={MASK_INDEX} privacyMode />,
    );
    expect(hidden).not.toContain('Worker Agent');
    expect(hidden).not.toContain('Reviewer Agent');
    expect(hidden).toContain('Agent 1');
    expect(hidden).toContain('Agent 2');
  });

  it('is reachable from the task list', () => {
    const html = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[REJECTED_TASK]}
        agents={AGENTS}
        worktrees={[]}
        privacyMode={false}
        maskIndex={MASK_INDEX}
        selectedAgentId={null}
        stage={null}
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect(html).toContain('Attempt 1');
    expect(html).toContain('Attempt 2');
    expect(html).toContain('Review rejected');
  });
});

describe('observed workflow progress', () => {
  it('computes the percentage only from observed completed / total tasks', () => {
    const tasks = [
      task('c1', 'completed'),
      task('f1', 'failed'),
      task('u1', 'unknown'),
      task('a1', 'active'),
    ];
    expect(observedTaskProgress(tasks)).toEqual({ completed: 1, total: 4, percent: 25 });
  });

  it('reports no percentage only when nothing was observed', () => {
    expect(observedTaskProgress([])).toEqual({ completed: 0, total: 0, percent: null });
  });

  it('reports an evidence-backed 0% when tasks were observed but none completed', () => {
    expect(observedTaskProgress([task('a1', 'active'), task('f1', 'failed')]))
      .toEqual({ completed: 0, total: 2, percent: 0 });
  });

  it('renders a known 0% instead of "No evidence yet" when tasks exist', () => {
    const html = renderToStaticMarkup(
      <WorkflowProgress
        counts={{
          queued: 0, working: 5, reviewing: 0, blocked: 0, completed: 0,
          failed: 0, unknown: 0, unassigned: 0,
        }}
        selected={null}
        onSelect={() => {}}
        pill={{ status: 'connected', label: 'Live' }}
        evidence={{ completed: 0, total: 5, percent: 0 }}
      />,
    );
    expect(html).toContain('0%');
    expect(html).not.toContain('No evidence yet');
    expect(html).toContain('0 of 5 tasks completed');
  });

  it('renders no evidence yet instead of 0%', () => {
    const html = renderToStaticMarkup(
      <WorkflowProgress
        counts={{
          queued: 0, working: 0, reviewing: 0, blocked: 0, completed: 0,
          failed: 0, unknown: 0, unassigned: 0,
        }}
        selected={null}
        onSelect={() => {}}
        pill={{ status: 'connected', label: 'Live' }}
        evidence={{ completed: 0, total: 0, percent: null }}
      />,
    );
    expect(html).toContain('No evidence yet');
    expect(html).not.toContain('0%');
    expect(html).not.toContain('role="progressbar"');
  });

  it('renders the observed percentage and counts with a progress bar', () => {
    const html = renderToStaticMarkup(
      <WorkflowProgress
        counts={{
          queued: 0, working: 1, reviewing: 0, blocked: 0, completed: 2,
          failed: 0, unknown: 0, unassigned: 0,
        }}
        selected={null}
        onSelect={() => {}}
        pill={{ status: 'connected', label: 'Live' }}
        evidence={{ completed: 2, total: 3, percent: 66.7 }}
      />,
    );
    expect(html).toContain('66.7%');
    expect(html).toContain('2 of 3 tasks completed');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="66.7"');
  });
});
