import { MAX_PLAN_CONTENT_BYTES } from '@aidash/contracts';
import type {
  Id, PlanHistoryResponse, PlanImportFormat, PlanImportRequest, PlanImportResult, PlanListResponse,
} from '@aidash/contracts';
import type { FastifyInstance, onRequestHookHandler } from 'fastify';
import { PlanIdConflictError } from '../../db/PlanStore.js';
import type { PlanStore } from '../../db/PlanStore.js';
import { parsePlanDocument } from '../../workflow/PlanImporter.js';
import type { PlanDraft } from '../../workflow/PlanImporter.js';

/** Content is capped at 256 KB; the larger JSON envelope limit keeps that check on content bytes. */
const REQUEST_BODY_LIMIT = 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

interface ImportBody {
  content?: unknown;
  format?: unknown;
  fileName?: unknown;
  planId?: unknown;
  preview?: unknown;
}

export interface PlanRouteDeps {
  store: PlanStore;
  /** Plan import writes host data, so it follows the other local-only write routes. */
  localOnly: onRequestHookHandler;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function baseName(value: string): string | null {
  const name = value.split(/[\\/]/).pop()?.trim() ?? '';
  if (name.length === 0 || name.length > 128 || /[\u0000-\u001f]/.test(name)) return null;
  return name;
}

function formatForFileName(fileName: string | undefined): PlanImportFormat | undefined {
  if (fileName === undefined) return undefined;
  return /\.json$/i.test(fileName) ? 'json' : undefined;
}

function parseImportBody(body: unknown): PlanImportRequest | null {
  if (!isRecord(body) || typeof body.content !== 'string') return null;

  let format: PlanImportFormat | undefined;
  if (body.format !== undefined) {
    if (body.format !== 'markdown' && body.format !== 'json') return null;
    format = body.format;
  }
  let fileName: string | undefined;
  if (body.fileName !== undefined) {
    if (typeof body.fileName !== 'string') return null;
    const name = baseName(body.fileName);
    if (name === null) return null;
    fileName = name;
  }
  let planId: Id | undefined;
  if (body.planId !== undefined) {
    if (typeof body.planId !== 'string' || !ID_PATTERN.test(body.planId)) return null;
    planId = body.planId;
  }
  if (body.preview !== undefined && typeof body.preview !== 'boolean') return null;

  return {
    content: body.content,
    format: format ?? formatForFileName(fileName) ?? 'markdown',
    ...(fileName === undefined ? {} : { fileName }),
    ...(planId === undefined ? {} : { planId }),
    ...(body.preview === undefined ? {} : { preview: body.preview }),
  };
}

function result(
  draft: PlanDraft,
  plan: PlanImportResult['plan'],
  stored: boolean,
  previousRevisions: number,
): PlanImportResult {
  return {
    plan,
    stored,
    created: stored,
    taskCount: draft.taskCount,
    sectionCount: draft.sectionCount,
    counts: draft.counts,
    warnings: draft.warnings,
    previousRevisions,
  };
}

function conflictMessage(planId: string): string {
  return `Plan id ${planId} already exists with different content. Set an explicit Plan ID to import it as a separate plan or a new revision.`;
}

/** A derived id is safe to reuse only for the same document. */
async function hasDerivedIdConflict(store: PlanStore, draft: PlanDraft): Promise<boolean> {
  if (!draft.derivedId) return false;
  const latestHash = await store.latestHash(draft.id);
  return latestHash !== null && latestHash !== draft.contentHash;
}

export function registerPlanRoutes(app: FastifyInstance, deps: PlanRouteDeps): void {
  app.get('/api/v1/plans', async (request, reply) => {
    try {
      return { plans: await deps.store.list() } satisfies PlanListResponse;
    } catch (error) {
      request.log.error({ err: error }, 'stored plans could not be read');
      return reply.code(500).send({ code: 'plan_store_failed', message: 'Plans could not be read' });
    }
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/plans/:id', async (request, reply) => {
      const planId = request.params.id;
      if (!ID_PATTERN.test(planId)) {
        return reply.code(400).send({ code: 'invalid_request', message: 'Plan id is invalid' });
      }
      try {
        const history = await deps.store.history(planId);
        if (history.length === 0) {
          return reply.code(404).send({ code: 'plan_not_found', message: 'Plan was not found' });
        }
        return { planId, history } satisfies PlanHistoryResponse;
      } catch (error) {
        request.log.error({ err: error }, 'plan history could not be read');
        return reply.code(500).send({ code: 'plan_store_failed', message: 'Plan history could not be read' });
      }
    },
  );

  app.post<{ Body: ImportBody }>(
    '/api/v1/plans/import', { bodyLimit: REQUEST_BODY_LIMIT, onRequest: deps.localOnly }, async (request, reply) => {
    const parsed = parseImportBody(request.body);
    if (parsed === null) {
      return reply.code(400).send({ code: 'invalid_request', message: 'Plan import request is invalid' });
    }
    if (Buffer.byteLength(parsed.content, 'utf8') > MAX_PLAN_CONTENT_BYTES) {
      return reply.code(413).send({ code: 'plan_too_large', message: 'Plan content must be 256 KB or smaller' });
    }

    const outcome = parsePlanDocument(parsed);
    if (!outcome.ok) {
      return reply.code(400).send({ code: outcome.code, message: outcome.message });
    }

    if (parsed.preview === true) {
      let existing: { revision: number; previousRevisions: number };
      let conflict: boolean;
      try {
        existing = await deps.store.inspect(outcome.draft.id);
        conflict = await hasDerivedIdConflict(deps.store, outcome.draft);
      } catch (error) {
        request.log.error({ err: error }, 'plan preview could not read plan history');
        return reply.code(500).send({ code: 'plan_store_failed', message: 'Plan history could not be read' });
      }
      const draft: PlanDraft = conflict
        ? {
          ...outcome.draft,
          warnings: [
            ...outcome.draft.warnings,
            { code: 'plan_id_conflict', message: conflictMessage(outcome.draft.id) },
          ],
        }
        : outcome.draft;
      const preview = {
        id: draft.id,
        revision: existing.revision,
        title: draft.title,
        contentHash: draft.contentHash,
        format: draft.format,
        sourceName: draft.sourceName,
        createdAt: new Date().toISOString(),
        nodes: draft.nodes,
      };
      return result(draft, preview, false, existing.previousRevisions);
    }

    if (outcome.draft.taskCount === 0) {
      return reply.code(422).send({ code: 'empty_plan', message: 'Plan has no tasks to import' });
    }

    try {
      const saved = await deps.store.save(outcome.draft);
      return result(outcome.draft, saved.plan, true, saved.previousRevisions);
    } catch (error) {
      if (error instanceof PlanIdConflictError) {
        return reply.code(409).send({ code: 'plan_id_conflict', message: conflictMessage(error.planId) });
      }
      request.log.error({ err: error }, 'plan import could not be saved');
      return reply.code(500).send({ code: 'plan_store_failed', message: 'Plan could not be saved' });
    }
  });
}
