import { createHash } from 'node:crypto';
import {
  MAX_PLAN_CONTENT_BYTES, MAX_PLAN_NODES, PLAN_NODE_STATUSES,
} from '@aidash/contracts';
import type {
  Id, PlanCounts, PlanImportFormat, PlanImportRequest, PlanImportWarning, PlanNode, PlanNodeStatus,
} from '@aidash/contracts';

const MAX_TITLE_LENGTH = 500;
const MAX_SECTION_LENGTH = 512;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const CHECKBOX = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.+)$/;
const FENCE = /^\s*(```|~~~)/;

export interface PlanDraft {
  id: Id;
  /** True when no explicit id was supplied and the id came from the title. */
  derivedId: boolean;
  title: string;
  contentHash: string;
  format: PlanImportFormat;
  sourceName: string | null;
  nodes: readonly PlanNode[];
  warnings: readonly PlanImportWarning[];
  counts: PlanCounts;
  taskCount: number;
  sectionCount: number;
}

export type PlanParseResult =
  | { ok: true; draft: PlanDraft }
  | { ok: false; code: 'plan_too_large' | 'invalid_json'; message: string; warnings: readonly PlanImportWarning[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeTitle(value: string): { title: string; truncated: boolean } {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_TITLE_LENGTH) return { title: collapsed, truncated: false };
  return { title: collapsed.slice(0, MAX_TITLE_LENGTH).trimEnd(), truncated: true };
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug.length > 0 ? slug : 'untitled';
}

/** Non-Latin titles have no ASCII slug; a title hash keeps unrelated plans distinct. */
function planIdSlug(title: string): string {
  const slug = slugify(title);
  if (slug !== 'untitled') return slug;
  return `untitled-${createHash('sha256').update(title).digest('hex').slice(0, 8)}`;
}

/** Base name only: the imported document is a reference, never a live path. */
function baseName(value: string): string | null {
  const name = value.split(/[\\/]/).pop()?.trim() ?? '';
  if (name.length === 0 || name.length > 128 || /[\u0000-\u001f]/.test(name)) return null;
  return name;
}

function titleFromFileName(sourceName: string | null): string | null {
  if (sourceName === null) return null;
  const withoutExtension = sourceName.replace(/\.[^.]+$/, '').trim();
  return withoutExtension.length > 0 ? withoutExtension : sourceName;
}

function uniqueId(base: string, used: Set<string>): { id: string; collision: boolean } {
  if (!used.has(base)) {
    used.add(base);
    return { id: base, collision: false };
  }
  for (let suffix = 2; suffix <= MAX_PLAN_NODES + 1; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return { id: candidate, collision: true };
    }
  }
  // The node cap is far below this point, so a deterministic fallback is enough.
  const fallback = `${base}-${used.size + 1}`;
  used.add(fallback);
  return { id: fallback, collision: true };
}

function countNodes(nodes: readonly PlanNode[]): { counts: PlanCounts; taskCount: number; sectionCount: number } {
  const counts: Record<PlanNodeStatus, number> = {
    queued: 0, active: 0, reviewing: 0, blocked: 0, completed: 0, failed: 0, unknown: 0,
  };
  let taskCount = 0;
  let sectionCount = 0;
  for (const node of nodes) {
    if (node.kind === 'section') {
      sectionCount += 1;
      continue;
    }
    taskCount += 1;
    counts[node.status] += 1;
  }
  return { counts, taskCount, sectionCount };
}

interface ParsedBody {
  title: string | null;
  explicitId: string | null;
  nodes: PlanNode[];
  warnings: PlanImportWarning[];
}

function parseMarkdown(content: string): ParsedBody {
  const warnings: PlanImportWarning[] = [];
  const nodes: PlanNode[] = [];
  const used = new Set<string>();
  const headingStack: { level: number; id: string; title: string }[] = [];
  const lines = content.split(/\r?\n/);
  let title: string | null = null;
  let fence: string | null = null;
  let limitHit = false;
  let duplicateTitle = false;
  let declaredCompletion = false;

  const pushNode = (node: PlanNode): boolean => {
    if (nodes.length >= MAX_PLAN_NODES) return false;
    nodes.push(node);
    return true;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '```';
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;

    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const text = sanitizeTitle(heading[2] ?? '');
      if (text.title.length === 0) continue;
      if (text.truncated) {
        warnings.push({ code: 'title_truncated', message: 'A heading was shortened to 500 characters.', line: index + 1 });
      }
      if (level === 1 && title === null) {
        title = text.title;
        continue;
      }
      while (headingStack.length > 0 && (headingStack[headingStack.length - 1]?.level ?? 0) >= level) {
        headingStack.pop();
      }
      const parent = headingStack[headingStack.length - 1] ?? null;
      const generated = uniqueId(`section:${slugify(text.title)}`, used);
      if (generated.collision) duplicateTitle = true;
      const section = [...headingStack.map((entry) => entry.title), text.title]
        .join(' / ')
        .slice(0, MAX_SECTION_LENGTH);
      const node: PlanNode = {
        id: generated.id,
        kind: 'section',
        parentId: parent?.id ?? null,
        title: text.title,
        status: 'unknown',
        dependsOn: [],
        optional: false,
        sourceLine: index + 1,
        section,
      };
      if (!pushNode(node)) {
        limitHit = true;
        break;
      }
      headingStack.push({ level, id: generated.id, title: text.title });
      continue;
    }

    const checkbox = CHECKBOX.exec(line);
    const numbered = checkbox ? null : NUMBERED.exec(line);
    if (!checkbox && !numbered) continue;
    const checked = checkbox !== null && checkbox[1]?.toLowerCase() === 'x';
    const text = sanitizeTitle((checkbox ? checkbox[2] : numbered?.[1]) ?? '');
    if (text.title.length === 0) continue;
    if (text.truncated) {
      warnings.push({ code: 'title_truncated', message: 'A task title was shortened to 500 characters.', line: index + 1 });
    }
    const parent = headingStack[headingStack.length - 1] ?? null;
    const generated = uniqueId(`task:${slugify(text.title)}`, used);
    if (generated.collision) duplicateTitle = true;
    const status: PlanNodeStatus = checkbox === null ? 'unknown' : checked ? 'completed' : 'queued';
    if (checked) declaredCompletion = true;
    const node: PlanNode = {
      id: generated.id,
      kind: 'task',
      parentId: parent?.id ?? null,
      title: text.title,
      status,
      dependsOn: [],
      optional: false,
      sourceLine: index + 1,
      section: parent === null
        ? null
        : headingStack.map((entry) => entry.title).join(' / ').slice(0, MAX_SECTION_LENGTH),
    };
    if (!pushNode(node)) {
      limitHit = true;
      break;
    }
  }

  if (duplicateTitle) {
    warnings.push({ code: 'duplicate_title', message: 'Duplicate headings or task titles were given distinct stable ids.' });
  }
  if (limitHit) {
    warnings.push({ code: 'node_limit', message: `Only the first ${MAX_PLAN_NODES} nodes were imported.` });
  }
  if (declaredCompletion) {
    warnings.push({
      code: 'declared_completion',
      message: 'Checked items are declared in the document, not verified observations.',
    });
  }
  return { title, explicitId: null, nodes, warnings };
}

type JsonParse =
  | { ok: true; title: string | null; explicitId: string | null; nodes: PlanNode[]; warnings: PlanImportWarning[] }
  | { ok: false; message: string };

function nodeValue(value: unknown, index: number): PlanNode | string {
  if (!isRecord(value)) return `Node ${index + 1} must be an object`;
  if (typeof value.title !== 'string') return `Node ${index + 1} needs a title`;
  const text = sanitizeTitle(value.title);
  if (text.title.length === 0) return `Node ${index + 1} has an empty title`;

  let id: string | null = null;
  if (value.id !== undefined) {
    if (typeof value.id !== 'string' || !ID_PATTERN.test(value.id)) {
      return `Node ${index + 1} has an invalid id`;
    }
    id = value.id;
  }
  let kind: PlanNode['kind'] = 'task';
  if (value.kind !== undefined) {
    if (value.kind !== 'section' && value.kind !== 'task') return `Node ${index + 1} has an invalid kind`;
    kind = value.kind;
  }
  let parentId: string | null = null;
  if (value.parentId !== undefined && value.parentId !== null) {
    if (typeof value.parentId !== 'string' || !ID_PATTERN.test(value.parentId)) {
      return `Node ${index + 1} has an invalid parentId`;
    }
    parentId = value.parentId;
  }
  let status: PlanNodeStatus = 'unknown';
  let invalidStatus = false;
  if (value.status !== undefined) {
    if (typeof value.status !== 'string' || !(PLAN_NODE_STATUSES as readonly string[]).includes(value.status)) {
      invalidStatus = true;
    } else {
      status = value.status as PlanNodeStatus;
    }
  }
  const dependsOn: Id[] = [];
  if (value.dependsOn !== undefined) {
    if (!Array.isArray(value.dependsOn)) return `Node ${index + 1} has an invalid dependsOn list`;
    for (const dependency of value.dependsOn) {
      if (typeof dependency !== 'string' || !ID_PATTERN.test(dependency)) {
        return `Node ${index + 1} has an invalid dependency id`;
      }
      dependsOn.push(dependency);
    }
  }
  let optional = false;
  if (value.optional !== undefined) {
    if (typeof value.optional !== 'boolean') return `Node ${index + 1} has an invalid optional flag`;
    optional = value.optional;
  }
  let sourceLine: number | null = null;
  if (value.sourceLine !== undefined) {
    if (typeof value.sourceLine !== 'number' || !Number.isInteger(value.sourceLine) || value.sourceLine < 1) {
      return `Node ${index + 1} has an invalid sourceLine`;
    }
    sourceLine = value.sourceLine;
  }
  let section: string | null = null;
  if (value.section !== undefined && value.section !== null) {
    if (typeof value.section !== 'string') return `Node ${index + 1} has an invalid section`;
    section = value.section.slice(0, MAX_SECTION_LENGTH);
  }

  return {
    id: id ?? '',
    kind,
    parentId,
    title: text.title,
    status: invalidStatus ? 'unknown' : status,
    dependsOn,
    optional,
    sourceLine,
    section,
  };
}

function reaches(edges: ReadonlyMap<string, ReadonlySet<string>>, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of edges.get(current) ?? []) stack.push(next);
  }
  return false;
}

function parseJson(content: string): JsonParse {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { ok: false, message: 'Plan JSON could not be parsed' };
  }
  if (!isRecord(value)) return { ok: false, message: 'Plan JSON must be an object with a nodes array' };
  if (!Array.isArray(value.nodes)) return { ok: false, message: 'Plan JSON must include a nodes array' };

  let title: string | null = null;
  if (value.title !== undefined) {
    if (typeof value.title !== 'string') return { ok: false, message: 'Plan title must be a string' };
    title = sanitizeTitle(value.title).title || null;
  }
  let explicitId: string | null = null;
  if (value.id !== undefined) {
    if (typeof value.id !== 'string' || !ID_PATTERN.test(value.id)) {
      return { ok: false, message: 'Plan id is invalid' };
    }
    explicitId = value.id;
  }

  const warnings: PlanImportWarning[] = [];
  const used = new Set<string>();
  const nodes: PlanNode[] = [];
  let duplicateId = false;
  let invalidStatus = false;
  let limitHit = false;

  for (let index = 0; index < value.nodes.length; index += 1) {
    if (nodes.length >= MAX_PLAN_NODES) {
      limitHit = true;
      break;
    }
    const parsed = nodeValue(value.nodes[index], index);
    if (typeof parsed === 'string') return { ok: false, message: parsed };
    const base = parsed.id.length > 0 ? parsed.id : `task:${slugify(parsed.title)}`;
    const generated = uniqueId(base, used);
    if (generated.collision && parsed.id.length > 0) duplicateId = true;
    if (parsed.status === 'unknown' && value.nodes[index] !== undefined) {
      const raw = value.nodes[index] as Record<string, unknown>;
      if (raw.status !== undefined && raw.status !== 'unknown') invalidStatus = true;
    }
    nodes.push({ ...parsed, id: generated.id });
  }

  const ids = new Set(nodes.map((node) => node.id));
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  let danglingParent = false;
  let danglingDependency = false;
  const withParents = nodes.map((node) => {
    if (node.parentId === null) return node;
    if (!ids.has(node.parentId)) {
      danglingParent = true;
      return { ...node, parentId: null };
    }
    // A self-parent or a parent loop would make any parent walk non-terminating.
    const seen = new Set<string>([node.id]);
    let current: string | null = node.parentId;
    while (current !== null) {
      if (seen.has(current)) {
        danglingParent = true;
        node.parentId = null;
        return node;
      }
      seen.add(current);
      current = byId.get(current)?.parentId ?? null;
    }
    return node;
  });

  const edges = new Map<string, Set<string>>();
  for (const id of ids) edges.set(id, new Set());
  let cycle = false;
  const normalized = withParents.map((node) => {
    const deps: Id[] = [];
    for (const dependency of node.dependsOn) {
      if (!ids.has(dependency) || dependency === node.id) {
        danglingDependency = true;
        continue;
      }
      if (reaches(edges, dependency, node.id)) {
        cycle = true;
        continue;
      }
      edges.get(node.id)?.add(dependency);
      deps.push(dependency);
    }
    return { ...node, dependsOn: deps };
  });

  if (duplicateId) warnings.push({ code: 'duplicate_id', message: 'Duplicate node ids were given distinct suffixes.' });
  if (invalidStatus) warnings.push({ code: 'invalid_status', message: 'Unknown status values were imported as unknown.' });
  if (danglingParent) {
    warnings.push({ code: 'dangling_parent', message: 'Nodes with a missing or cyclic parent were moved to the root.' });
  }
  if (danglingDependency) {
    warnings.push({ code: 'dangling_dependency', message: 'Dependencies on missing nodes were removed.' });
  }
  if (cycle) warnings.push({ code: 'dependency_cycle', message: 'Dependency cycles were removed so the plan stays acyclic.' });
  if (limitHit) warnings.push({ code: 'node_limit', message: `Only the first ${MAX_PLAN_NODES} nodes were imported.` });
  if (normalized.some((node) => node.kind === 'task' && node.status === 'completed')) {
    warnings.push({
      code: 'declared_completion',
      message: 'Completed nodes are declared in the document, not verified observations.',
    });
  }
  return { ok: true, title, explicitId, nodes: normalized, warnings };
}

/**
 * Deterministic local parser for imported plans. It never executes document
 * content, never follows links and never contacts an agent or model service.
 * Markdown recognizes headings, checkbox lists and numbered items; JSON uses
 * `{ id?, title?, nodes: [{ id?, kind?, parentId?, title, status?, dependsOn?,
 * optional?, sourceLine?, section? }] }`.
 */
export function parsePlanDocument(request: PlanImportRequest): PlanParseResult {
  if (Buffer.byteLength(request.content, 'utf8') > MAX_PLAN_CONTENT_BYTES) {
    return {
      ok: false,
      code: 'plan_too_large',
      message: 'Plan content must be 256 KB or smaller',
      warnings: [],
    };
  }

  const format: PlanImportFormat = request.format ?? 'markdown';
  const sourceName = request.fileName === undefined ? null : baseName(request.fileName);
  const body = format === 'json' ? parseJson(request.content) : { ok: true as const, ...parseMarkdown(request.content) };
  if (!body.ok) {
    return { ok: false, code: 'invalid_json', message: body.message, warnings: [] };
  }

  const warnings = [...body.warnings];
  const fallbackTitle = titleFromFileName(sourceName) ?? 'Imported plan';
  if (body.title === null) {
    warnings.push({
      code: 'no_title',
      message: 'No title heading was found; the file name or a generic title is used.',
    });
  }
  const title = body.title ?? fallbackTitle;
  if (!body.nodes.some((node) => node.kind === 'task')) {
    warnings.push({ code: 'no_tasks', message: 'No checklist or numbered tasks were found.' });
  }
  const candidateId = request.planId ?? body.explicitId;
  const explicitId = candidateId !== null && ID_PATTERN.test(candidateId) ? candidateId : null;
  const derivedId = explicitId === null;
  const id = explicitId ?? `plan:${planIdSlug(title)}`;
  const { counts, taskCount, sectionCount } = countNodes(body.nodes);

  return {
    ok: true,
    draft: {
      id,
      derivedId,
      title,
      contentHash: createHash('sha256').update(request.content).digest('hex'),
      format,
      sourceName,
      nodes: body.nodes,
      warnings,
      counts,
      taskCount,
      sectionCount,
    },
  };
}
