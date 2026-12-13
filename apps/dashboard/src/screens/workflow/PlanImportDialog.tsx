import { FileText, Upload } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent } from 'react';
import type { PlanImportFormat, PlanImportResult } from '@aidash/contracts';
import { Tag } from '../../components/ui';
import {
  PLAN_STATUS_LABEL, planCountRows, planFileError, planFormatForFileName, requestPlanImport,
} from './planImport';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const PREVIEW_NODE_LIMIT = 8;

export interface PlanImportDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called after a revision is stored so the screen can refresh its plan list. */
  onSaved?: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'The plan could not be imported.';
}

const IMPORT_TIMEOUT_MS = 30_000;

/** Rejects a hung request so the dialog can never be trapped by a stalled host. */
function withImportTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The host did not answer in time. Please try again.')), IMPORT_TIMEOUT_MS);
  });
  return Promise.race([request, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Local plan import: paste or pick a Markdown/JSON plan, preview the parsed
 * counts and warnings, then save a revision on the host. The document text is
 * never executed and never sent to a coding agent or model service.
 */
export function PlanImportDialog({ open, onClose, onSaved }: PlanImportDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const contentId = useId();
  const [format, setFormat] = useState<PlanImportFormat>('markdown');
  const [content, setContent] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [planId, setPlanId] = useState('');
  const [preview, setPreview] = useState<PlanImportResult | null>(null);
  const [saved, setSaved] = useState<PlanImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'preview' | 'save' | null>(null);
  // Bumped on close/start so a late (or hung) response can never touch a closed dialog.
  const requestGeneration = useRef(0);

  function closeDialog(): void {
    requestGeneration.current += 1;
    setBusy(null);
    onClose();
  }

  useEffect(() => {
    if (!open) return;
    requestGeneration.current += 1;
    setFormat('markdown');
    setContent('');
    setFileName(null);
    setPlanId('');
    setPreview(null);
    setSaved(null);
    setError(null);
    setBusy(null);
  }, [open]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      if (typeof element.showModal === 'function') element.showModal();
      else element.setAttribute('open', '');
      element.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!open && element.open) {
      element.close();
    }
  }, [open]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const handleCancel = (event: Event) => {
      event.preventDefault();
      closeDialog();
    };
    element.addEventListener('cancel', handleCancel);
    return () => element.removeEventListener('cancel', handleCancel);
    // closeDialog only uses refs and the latest onClose prop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose]);

  function trapFocus(event: KeyboardEvent<HTMLDialogElement>): void {
    if (event.key !== 'Tab' || !dialog.current) return;
    const focusable = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    }
  }

  function invalidate(): void {
    setPreview(null);
    setSaved(null);
    setError(null);
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const validation = planFileError(file);
    if (validation !== null) {
      setError(validation);
      return;
    }
    try {
      const text = await file.text();
      setContent(text);
      setFileName(file.name);
      setFormat(planFormatForFileName(file.name));
      invalidate();
    } catch {
      setError('The selected plan file could not be read.');
    }
  }

  async function handlePreview(): Promise<void> {
    const generation = ++requestGeneration.current;
    setBusy('preview');
    setError(null);
    setSaved(null);
    try {
      const result = await withImportTimeout(requestPlanImport({
        content,
        format,
        ...(fileName === null ? {} : { fileName }),
        ...(planId.trim() === '' ? {} : { planId: planId.trim() }),
        preview: true,
      }));
      if (generation !== requestGeneration.current) return;
      setPreview(result);
    } catch (caught) {
      if (generation !== requestGeneration.current) return;
      setPreview(null);
      setError(errorMessage(caught));
    } finally {
      if (generation === requestGeneration.current) setBusy(null);
    }
  }

  async function handleSave(): Promise<void> {
    if (preview === null) return;
    const generation = ++requestGeneration.current;
    setBusy('save');
    setError(null);
    try {
      const result = await withImportTimeout(requestPlanImport({
        content,
        format,
        ...(fileName === null ? {} : { fileName }),
        planId: planId.trim() === '' ? preview.plan.id : planId.trim(),
        preview: false,
      }));
      if (generation !== requestGeneration.current) return;
      setPreview(result);
      setSaved(result);
      onSaved?.();
    } catch (caught) {
      if (generation !== requestGeneration.current) return;
      setError(errorMessage(caught));
    } finally {
      if (generation === requestGeneration.current) setBusy(null);
    }
  }

  const counts = preview === null ? [] : planCountRows(preview.counts);
  const previewTasks = preview === null
    ? []
    : preview.plan.nodes.filter((node) => node.kind === 'task').slice(0, PREVIEW_NODE_LIMIT);
  const remaining = preview === null ? 0 : Math.max(preview.taskCount - previewTasks.length, 0);

  return (
    <dialog
      ref={dialog}
      className="dialog plan-import-dialog"
      aria-labelledby={titleId}
      onKeyDown={trapFocus}
    >
      <div className="dialog-body">
        <h2 id={titleId} className="dialog-title">
          <Upload size={18} aria-hidden="true" /> Import plan
        </h2>
        <p className="dialog-text">
          Paste a Markdown checklist or JSON plan, or pick a .md/.json file. Imported plans stay
          on this host and are never sent to agents.
        </p>

        <div className="plan-import-source">
          <label className="plan-import-field">
            <span className="metric-label">Format</span>
            <select
              className="shell-control"
              value={format}
              onChange={(event) => {
                setFormat(event.target.value === 'json' ? 'json' : 'markdown');
                invalidate();
              }}
              disabled={busy !== null}
            >
              <option value="markdown">Markdown</option>
              <option value="json">JSON</option>
            </select>
          </label>
          <label className="btn plan-import-file">
            <FileText size={14} aria-hidden="true" />
            Choose file
            <input
              type="file"
              accept=".md,.markdown,.json"
              onChange={(event) => { void handleFile(event); }}
              disabled={busy !== null}
            />
          </label>
          <span className="xs muted truncate" title={fileName ?? undefined}>
            {fileName ?? 'No file selected'}
          </span>
        </div>

        <label className="plan-import-field" htmlFor={`${contentId}-id`}>
          <span className="metric-label">Plan ID (optional)</span>
          <input
            id={`${contentId}-id`}
            className="shell-control"
            type="text"
            value={planId}
            placeholder="Derived from the title"
            maxLength={128}
            spellCheck={false}
            onChange={(event) => {
              setPlanId(event.target.value);
              invalidate();
            }}
            disabled={busy !== null}
          />
          <span className="xs muted">
            Re-importing an existing id adds a revision; a different id keeps the plans separate.
          </span>
        </label>

        <label className="plan-import-field" htmlFor={contentId}>
          <span className="metric-label">Plan content</span>
          <textarea
            id={contentId}
            className="plan-import-textarea"
            value={content}
            placeholder="Paste a Markdown checklist or JSON plan"
            rows={8}
            spellCheck={false}
            onChange={(event) => {
              setContent(event.target.value);
              invalidate();
            }}
            disabled={busy !== null}
          />
        </label>

        {error !== null ? <p className="dialog-status" data-tone="danger" role="alert">{error}</p> : null}

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={closeDialog} data-autofocus>
            Close
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => { void handlePreview(); }}
            disabled={busy !== null || content.trim().length === 0}
          >
            {busy === 'preview' ? 'Checking…' : 'Preview'}
          </button>
        </div>

        {preview !== null ? (
          <section className="plan-import-preview" aria-label="Plan preview">
            <div className="row plan-import-preview-head">
              <strong className="truncate" title={preview.plan.title}>{preview.plan.title}</strong>
              <Tag tone="iris">Revision {preview.plan.revision}</Tag>
              <Tag>{preview.taskCount} task{preview.taskCount === 1 ? '' : 's'}</Tag>
              {preview.sectionCount > 0 ? <span className="xs muted">{preview.sectionCount} sections</span> : null}
            </div>
            <p className="xs muted truncate" title={preview.plan.id}>
              Plan ID: <span className="tabular">{preview.plan.id}</span>
            </p>

            {counts.length > 0 ? (
              <ul className="plan-import-counts" aria-label="Declared task counts">
                {counts.map(({ status, count }) => (
                  <li key={status} className="plan-import-count">
                    <span className="tabular">{count}</span>
                    <span className="xs muted">{PLAN_STATUS_LABEL[status]}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {previewTasks.length > 0 ? (
              <ul className="plan-import-nodes">
                {previewTasks.map((node) => (
                  <li key={node.id}>
                    <span className="truncate" title={node.title}>{node.title}</span>
                    <span className="xs muted">{PLAN_STATUS_LABEL[node.status]}</span>
                  </li>
                ))}
                {remaining > 0 ? <li className="xs muted">and {remaining} more</li> : null}
              </ul>
            ) : null}

            {preview.warnings.length > 0 ? (
              <ul className="plan-import-warnings" role="status">
                {preview.warnings.map((warning, index) => (
                  <li key={`${warning.code}:${warning.line ?? index}`}>
                    {warning.message}
                    {warning.line === undefined ? null : ` (line ${warning.line})`}
                  </li>
                ))}
              </ul>
            ) : null}

            <div className="row plan-import-save">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => { void handleSave(); }}
                disabled={busy !== null || saved !== null || preview.taskCount === 0}
              >
                {busy === 'save' ? 'Saving…' : `Save revision ${preview.plan.revision}`}
              </button>
              {preview.taskCount === 0 ? (
                <span className="xs muted">Add at least one checklist task before saving.</span>
              ) : null}
              {saved !== null ? (
                <span className="xs" role="status">Saved revision {saved.plan.revision} on this host.</span>
              ) : null}
            </div>
            <p className="xs muted">
              Checked boxes are declared state from the document, not verified completion.
            </p>
          </section>
        ) : null}
      </div>
    </dialog>
  );
}
