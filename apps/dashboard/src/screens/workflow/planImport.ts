import { MAX_PLAN_CONTENT_BYTES, PLAN_NODE_STATUSES } from '@aidash/contracts';
import type {
  PlanCounts, PlanImportFormat, PlanImportRequest, PlanImportResult, PlanListResponse, PlanNodeStatus,
} from '@aidash/contracts';
import { getJson, postJson } from '../../net/api';

export const PLAN_STATUS_LABEL: Readonly<Record<PlanNodeStatus, string>> = {
  queued: 'Queued',
  active: 'Working',
  reviewing: 'Reviewing',
  blocked: 'Blocked',
  completed: 'Completed',
  failed: 'Failed',
  unknown: 'Unknown',
};

/** Extension is a hint only; the user can switch the parser before previewing. */
export function planFormatForFileName(name: string): PlanImportFormat {
  return /\.json$/i.test(name) ? 'json' : 'markdown';
}

export function planFileError(file: { name: string; size: number }): string | null {
  if (!/\.(md|markdown|json)$/i.test(file.name)) {
    return 'Choose a Markdown (.md) or JSON (.json) plan file.';
  }
  if (file.size > MAX_PLAN_CONTENT_BYTES) {
    return 'Choose a plan file of 256 KB or smaller.';
  }
  return null;
}

export function requestPlanImport(
  request: PlanImportRequest,
  fetcher: typeof postJson = postJson,
): Promise<PlanImportResult> {
  return fetcher<PlanImportResult>('/api/v1/plans/import', request);
}

/** Latest stored revision per plan id; read-only local data. */
export function requestPlans(
  fetcher: typeof getJson = getJson,
): Promise<PlanListResponse> {
  return fetcher<PlanListResponse>('/api/v1/plans');
}

/** Only non-zero declared statuses are shown; a zero is information, not a missing value. */
export function planCountRows(counts: PlanCounts): readonly { status: PlanNodeStatus; count: number }[] {
  return PLAN_NODE_STATUSES
    .filter((status) => counts[status] > 0)
    .map((status) => ({ status, count: counts[status] }));
}
