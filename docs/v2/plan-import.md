# Plan import

The Workflow screen offers **Import plan** to turn a local Markdown checklist or JSON plan into a
plan revision on the host. Import is an explicit local action: document content is parsed by
deterministic code, is never executed, and is never sent to a coding agent or model service.
Imported plans stay in the host's private SQLite store.

## Endpoint

`POST /api/v1/plans/import`

```json
{
  "content": "string, required, at most 256 KB of UTF-8",
  "format": "markdown | json",
  "fileName": "optional base name, shown in the preview only",
  "planId": "optional stable logical id for revisions",
  "preview": true
}
```

`preview: true` parses and validates without writing. Omitting `preview` or sending `false` saves
the plan. Responses include the candidate `plan`, `stored`, `created`, `taskCount`,
`sectionCount`, declared status `counts`, `warnings` and `previousRevisions`.

Read-only imports can be read back by the Workflow screen:

- `GET /api/v1/plans` returns `{ plans }`, the latest revision of every stored plan.
- `GET /api/v1/plans/:id` returns `{ planId, history }`, every retained revision oldest first
  (404 when the id has no revisions).

## Markdown

- The first `#` heading is the title; later headings become section nodes.
- `- [ ]` / `- [x]` items become tasks. Unchecked means `queued`, checked means `completed`
  (declared state, not evidence that code works).
- Numbered items (`1.`, `2)`) become tasks with `unknown` status.
- Fenced code blocks are ignored, so example checklists in code are not imported.
- Node ids are derived from titles plus a collision suffix, not list position, so reordering a
  plan keeps existing nodes addressable.

## JSON

```json
{
  "id": "plan:release",
  "title": "Release plan",
  "nodes": [
    { "id": "design", "title": "Design the schema", "status": "completed" },
    {
      "title": "Build the API",
      "status": "queued",
      "dependsOn": ["design"],
      "optional": false,
      "sourceLine": 12,
      "section": "Phase 1"
    }
  ]
}
```

Node fields: `id?`, `kind?` (`section` or `task`, default `task`), `parentId?`, `title`
(required), `status?`, `dependsOn?`, `optional?`, `sourceLine?`, `section?`. Missing parents,
missing dependencies and dependency cycles are removed with warnings rather than invented.

## Limits and revisions

- Content is capped at 256 KB and 512 nodes.
- Re-importing the same `planId` appends the next revision; prior revisions are kept.
- A title-derived id is reused only when the stored content hash matches. If it differs, the
  preview adds a `plan_id_conflict` warning and the save is rejected with 409 until an explicit
  `planId` is sent, so two different documents never merge silently.
- Checked boxes and explicit statuses are declared document state. Observed activity stays
  separate, and unknown values stay unknown.
