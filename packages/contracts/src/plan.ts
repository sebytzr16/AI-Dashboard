import type { Id, Timestamp } from './common.js';

/** Imported plan content above this byte size is rejected before parsing. */
export const MAX_PLAN_CONTENT_BYTES = 256 * 1024;
/** Hard cap on structural and task nodes from one document. */
export const MAX_PLAN_NODES = 512;

export const PLAN_IMPORT_FORMATS = ['markdown', 'json'] as const;
export type PlanImportFormat = (typeof PLAN_IMPORT_FORMATS)[number];

export const PLAN_NODE_KINDS = ['section', 'task'] as const;
export type PlanNodeKind = (typeof PLAN_NODE_KINDS)[number];

/** Declared lifecycle values, aligned with Task.status so the plan maps cleanly. */
export const PLAN_NODE_STATUSES = [
  'queued', 'active', 'reviewing', 'blocked', 'completed', 'failed', 'unknown',
] as const;
export type PlanNodeStatus = (typeof PLAN_NODE_STATUSES)[number];

export interface PlanNode {
  id: Id;
  kind: PlanNodeKind;
  parentId: Id | null;
  title: string;
  /** State declared by the document. Never observed completion evidence. */
  status: PlanNodeStatus;
  dependsOn: readonly Id[];
  optional: boolean;
  /** 1-based source line when the import format exposes one. */
  sourceLine: number | null;
  /** Heading path the node was declared under, or null at the root. */
  section: string | null;
}

export interface Plan {
  id: Id;
  /** Monotonic revision per logical plan id; history is never overwritten. */
  revision: number;
  title: string;
  contentHash: string;
  format: PlanImportFormat;
  /** Base name only. Absolute paths are never stored. */
  sourceName: string | null;
  createdAt: Timestamp;
  nodes: readonly PlanNode[];
}

export const PLAN_WARNING_CODES = [
  'no_title',
  'no_tasks',
  'declared_completion',
  'duplicate_title',
  'duplicate_id',
  'dangling_parent',
  'dangling_dependency',
  'dependency_cycle',
  'invalid_status',
  'title_truncated',
  'node_limit',
  'plan_id_conflict',
] as const;
export type PlanWarningCode = (typeof PLAN_WARNING_CODES)[number];

export interface PlanImportWarning {
  code: PlanWarningCode;
  message: string;
  line?: number;
}

export type PlanCounts = Readonly<Record<PlanNodeStatus, number>>;

/**
 * Import request. Markdown accepts headings, checkbox lists and numbered items;
 * JSON accepts `{ id?, title?, nodes: PlanNode-shaped[] }`. `preview` parses and
 * validates without writing a revision.
 */
export interface PlanImportRequest {
  content: string;
  format?: PlanImportFormat;
  /** Base name shown in the preview; never an absolute path. */
  fileName?: string;
  /** Stable logical plan id. Re-importing the same id creates a new revision. */
  planId?: Id;
  preview?: boolean;
}

export interface PlanImportResult {
  plan: Plan;
  stored: boolean;
  created: boolean;
  taskCount: number;
  sectionCount: number;
  counts: PlanCounts;
  warnings: readonly PlanImportWarning[];
  /** Revisions that already existed for this plan id before this result. */
  previousRevisions: number;
}

/** Latest stored revision per plan id, newest first. */
export interface PlanListResponse {
  plans: readonly Plan[];
}

/** All retained revisions for one plan id, oldest first. */
export interface PlanHistoryResponse {
  planId: Id;
  history: readonly Plan[];
}
