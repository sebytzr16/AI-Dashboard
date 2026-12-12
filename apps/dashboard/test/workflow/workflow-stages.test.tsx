import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentInstance, Task } from '@aidash/contracts';
import {
  PIPELINE_STAGES, countStages, displayTaskTitle, stageOf, stageOfTask, tasksInStage,
} from '../../src/screens/workflow/helpers';
import { WorkflowProgress, WorkflowTaskList } from '../../src/screens/workflow/parts';

function agent(id: string, status: AgentInstance['status'], overrides: Partial<AgentInstance> = {}): AgentInstance {
  return {
    id,
    workSessionId: 'ws1',
    connectionId: 'connection:1',
    name: `Agent ${id}`,
    runtimeSessionIds: [],
    parentAgentId: null,
    status,
    statusProvenance: { quality: 'exact', method: 'reported' },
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

const EMPTY_STAGE_COUNTS = {
  queued: 0,
  working: 0,
  reviewing: 0,
  blocked: 0,
  completed: 0,
  failed: 0,
  unknown: 0,
  unassigned: 0,
};

describe('workflow stage classification', () => {
  it('lists failed, unknown and unassigned as explicit stages', () => {
    expect(PIPELINE_STAGES.map((stage) => stage.key)).toEqual([
      'queued', 'working', 'reviewing', 'blocked', 'completed',
      'failed', 'unknown', 'unassigned',
    ]);
  });

  it('maps failed, unknown and unassigned separately from done and pending', () => {
    expect(stageOf('failed', { ownership: 'assigned' })).toBe('failed');
    expect(stageOf('active', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('failed');
    expect(stageOf('unknown', { ownership: 'assigned' })).toBe('unknown');
    expect(stageOf('queued', { ownership: 'unassigned' })).toBe('unassigned');
    expect(stageOf('queued', {})).toBe('unknown');
    expect(stageOf('queued', { ownership: 'assigned' })).toBe('queued');
    expect(stageOf('queued')).toBe('queued');
  });

  it('keeps a reported stage when ownership evidence is missing', () => {
    expect(stageOf('queued', { ownership: 'unknown' })).toBe('queued');
    expect(stageOf('active', { ownership: 'unknown' })).toBe('working');
    expect(stageOf('reviewing', { ownership: 'unknown' })).toBe('reviewing');
    expect(stageOf('blocked', { ownership: 'unknown' })).toBe('blocked');
    expect(stageOf('completed', { ownership: 'unknown' })).toBe('completed');
  });

  it('does not let a late agent failure erase a completed task', () => {
    expect(stageOf('completed', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('completed');
    expect(stageOf('failed', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('failed');
    expect(stageOf('reviewing', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('failed');
    expect(stageOf('blocked', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('failed');
  });

  it('surfaces a failed owner as failed for blocked and unknown tasks', () => {
    expect(stageOf('blocked', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('failed');
    expect(stageOf('unknown', { ownership: 'assigned', ownerStatus: 'failed' })).toBe('failed');

    const agents = [agent('a1', 'failed')];
    const tasks = [
      task('b1', 'blocked', { ownerAgentId: 'a1' }),
      task('u1', 'unknown', { ownerAgentId: 'a1' }),
      task('c1', 'completed', { ownerAgentId: 'a1' }),
    ];

    expect(countStages(tasks, agents)).toEqual({ ...EMPTY_STAGE_COUNTS, failed: 2, completed: 1 });
    expect(tasksInStage(tasks, 'failed', agents).map((entry) => entry.id)).toEqual(['b1', 'u1']);
  });

  it('classifies an unrecognized reported status as unknown instead of dropping it', () => {
    expect(stageOf('cancelled' as Task['status'])).toBe('unknown');

    const odd: Task = { ...task('x1', 'queued'), status: 'cancelled' as Task['status'] };
    expect(countStages([odd])).toEqual({ ...EMPTY_STAGE_COUNTS, unknown: 1 });
    expect(tasksInStage([odd], 'unknown')).toEqual([odd]);
  });

  it('counts each stage without folding failures or unattributed tasks', () => {
    const agents = [agent('a1', 'active'), agent('a2', 'failed')];
    const tasks = [
      task('q1', 'queued', { ownerAgentId: 'a1' }),
      task('w1', 'active', { ownerAgentId: 'a2' }),
      task('f1', 'failed', { ownerAgentId: 'a1' }),
      task('u1', 'unknown', { ownerAgentId: 'a1' }),
      task('n1', 'queued'),
      task('c1', 'completed', { ownerAgentId: 'a1' }),
    ];

    expect(countStages(tasks, agents)).toEqual({
      queued: 1,
      working: 0,
      reviewing: 0,
      blocked: 0,
      completed: 1,
      failed: 2,
      unknown: 1,
      unassigned: 1,
    });
    expect(tasksInStage(tasks, 'failed', agents).map((entry) => entry.id)).toEqual(['w1', 'f1']);
    expect(tasksInStage(tasks, 'unknown', agents).map((entry) => entry.id)).toEqual(['u1']);
    expect(tasksInStage(tasks, 'unassigned', agents).map((entry) => entry.id)).toEqual(['n1']);
  });

  it('counts tasks by their reported status when no owner is reported', () => {
    const agents = [agent('a1', 'active')];
    const tasks = [
      task('u1', 'queued'),
      task('x1', 'queued', { assignedAt: '2026-11-28T09:00:00.000Z' }),
      task('x2', 'active', { startedAt: '2026-11-28T09:01:00.000Z' }),
      task('x3', 'completed', { completedAt: '2026-11-28T09:02:00.000Z' }),
      task('x4', 'reviewing'),
      task('x5', 'blocked'),
    ];

    expect(countStages(tasks, agents)).toEqual({
      ...EMPTY_STAGE_COUNTS,
      queued: 1,
      working: 1,
      reviewing: 1,
      blocked: 1,
      completed: 1,
      unassigned: 1,
    });
    expect(tasksInStage(tasks, 'unassigned', agents).map((entry) => entry.id)).toEqual(['u1']);
    expect(stageOfTask(tasks[3] as Task, agents)).toBe('completed');
  });

  it('keeps the reported stage when an owner is missing from the agent list', () => {
    const agents = [agent('a1', 'active')];
    const tasks = [
      task('ghost-active', 'active', { ownerAgentId: 'ghost' }),
      task('ghost-queued', 'queued', { ownerAgentId: 'ghost' }),
      task('ghost-done', 'completed', { ownerAgentId: 'ghost' }),
      task('ghost-failed', 'failed', { ownerAgentId: 'ghost' }),
    ];

    expect(countStages(tasks, agents)).toEqual({
      ...EMPTY_STAGE_COUNTS,
      queued: 1,
      working: 1,
      completed: 1,
      failed: 1,
    });
  });

  it('classifies by status alone when the caller supplies no agent data', () => {
    const tasks = [task('q1', 'queued'), task('w1', 'active'), task('c1', 'completed')];

    expect(countStages(tasks)).toEqual({
      ...EMPTY_STAGE_COUNTS,
      queued: 1,
      working: 1,
      completed: 1,
    });
    expect(tasksInStage(tasks, 'working')).toEqual([tasks[1]]);

    // An explicitly empty agent list cannot resolve owners; reported statuses still hold.
    expect(countStages(tasks, [])).toEqual({
      ...EMPTY_STAGE_COUNTS,
      working: 1,
      completed: 1,
      unassigned: 1,
    });
  });

  it('renders the new stages as separate chips', () => {
    const html = renderToStaticMarkup(
      <WorkflowProgress
        counts={{
          queued: 0,
          working: 0,
          reviewing: 0,
          blocked: 0,
          completed: 0,
          failed: 2,
          unknown: 1,
          unassigned: 3,
        }}
        selected={null}
        onSelect={() => {}}
        pill={{ status: 'connected', label: 'Live' }}
      />,
    );
    expect(html).toContain('aria-label="Failed: 2 tasks"');
    expect(html).toContain('aria-label="Unknown: 1 task"');
    expect(html).toContain('aria-label="Unassigned: 3 tasks"');
    expect(html).toContain('data-stage="failed"');
    expect(html).toContain('data-stage="unknown"');
    expect(html).toContain('data-stage="unassigned"');
  });

  it('keeps untitled tasks visible with a fallback label', () => {
    const html = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[
          task('u1', 'queued', { title: '' }),
          task('u2', 'active', { title: '   ' }),
        ]}
        agents={[]}
        worktrees={[]}
        privacyMode={false}
        maskIndex={new Map()}
        selectedAgentId={null}
        stage={null}
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect((html.match(/>Untitled plan</g) ?? []).length).toBe(2);
    expect(displayTaskTitle('', false, 'Agent a1')).toBe('Agent a1');
    expect(displayTaskTitle('   ', false, null)).toBe('Untitled plan');
  });

  it('prefers the owning session label over Untitled plan for an untitled task', () => {
    const html = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[task('u1', 'active', { title: '', ownerAgentId: 'a1' })]}
        agents={[agent('a1', 'active', { name: 'Planner session' })]}
        worktrees={[]}
        privacyMode={false}
        maskIndex={new Map([['a1', 0]])}
        selectedAgentId={null}
        stage={null}
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect(html).toContain('class="wf-task-title truncate" title="Planner session"');
    expect(html).not.toContain('title="Untitled plan"');
  });

  it('filters the task list to unassigned tasks only', () => {
    const html = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[
          task('u1', 'queued'),
          task('x1', 'active'),
          task('o1', 'queued', { ownerAgentId: 'a1' }),
        ]}
        agents={[agent('a1', 'active')]}
        worktrees={[]}
        privacyMode={false}
        maskIndex={new Map([['a1', 0]])}
        selectedAgentId={null}
        stage="unassigned"
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect(html).toContain('Task u1');
    expect(html).not.toContain('Task x1');
    expect(html).not.toContain('Task o1');
  });

  it('filters the task list to a failed stage and renders the failed marker', () => {
    const html = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[
          task('w1', 'active', { ownerAgentId: 'a1' }),
          task('f1', 'failed', { ownerAgentId: 'a1' }),
        ]}
        agents={[agent('a1', 'active')]}
        worktrees={[]}
        privacyMode={false}
        maskIndex={new Map([['a1', 0]])}
        selectedAgentId={null}
        stage="failed"
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect(html).toContain('Task f1');
    expect(html).not.toContain('Task w1');
    expect(html).toContain('data-tone="coral">Failed</span>');
  });

  it('marks a task as failed when its agent failed even though the task status is active', () => {
    const html = renderToStaticMarkup(
      <WorkflowTaskList
        tasks={[task('w1', 'active', { ownerAgentId: 'a1' })]}
        agents={[agent('a1', 'failed')]}
        worktrees={[]}
        privacyMode={false}
        maskIndex={new Map([['a1', 0]])}
        selectedAgentId={null}
        stage="failed"
        onSelectAgent={() => {}}
        onClearStage={() => {}}
      />,
    );
    expect(html).toContain('Task w1');
    expect(html).toContain('data-tone="coral">Failed</span>');
    expect(html).not.toContain('>Working</span>');
  });
});
