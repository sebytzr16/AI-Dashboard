# Compatibility matrix

The host reports the installed version of each observed tool as `observedVersion` on every entry in
`GET /api/v1/integrations` → `detected[]`. The value is read from files the passive adapters already
read; no tool is executed and no provider or network service is contacted. When a source does not
carry a version, `observedVersion` is `null` (shown as unknown, never as `0` or a guessed build).

Evidence is fixture-based: the versions below are the values the repository's test fixtures contain.
A real installation is only "tested" once its own logs have been observed.

| Tool | Log / source format (adapter-read) | Version field | Tested version (fixture) | Known gaps |
| --- | --- | --- | --- | --- |
| Claude Code | JSONL transcript under `~/.claude/projects/<project>/*.jsonl` (`parseClaudeLine`) | top-level `version` | `2.1.330` | Version comes from the newest transcript; a project with no transcripts reports unknown. |
| Codex CLI | JSONL rollout under `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`parseCodexLine`) | `session_meta.payload.cli_version` | `0.170.0` | Only plain `.jsonl` rollouts; compressed `.zst` rollouts stay unknown. |
| OpenCode | SQLite database (read-only) `session_v2.version` / legacy `session.version` | `MAX(version)` column | `2.3.2` | Version is the newest session's schema/report value, not an app build outside the database. |
| Command Code | JSONL event stream of `command-code -p --output-format json` runs started by `~/.dsh/delegate.sh` (lane cc-flash): `<dsh>/cc-runs/*.jsonl` and failed runs `<dsh>/partials/ccrun-*.jsonl` (`parseCommandCodeLine`). Metadata only: model, turns, tool names, usage. Thinking, text, tool input/output and `finalText` are never read into events. `~/.commandcode/**` (prompt checkpoints, auth, file history) is never read. | none (stream has no version) | 1.94.0 (live check 2026-12-12, synthetic fixtures) | cc-flash runs use `--no-session`, so Command Code itself keeps no transcript. Live runs appear only once delegate.sh writes its stream to `<dsh>/cc-runs/` (pending owner OK); until then only failed runs (kept in `partials/`) are visible. Interactive Command Code sessions are not observed. Lines carry no timestamps; event time = file mtime. |
| Cline | `task_metadata.json` in each task directory (`parseClineTaskMetadata`) | optional `extensionVersion` / `extension_version` / `version` | none in the current fixture (unknown); a synthetic `3.4.5` exercises the field | The fixture and observed Cline metadata carry only model ids, so a real install reports unknown until the field appears. Roo and Kilo share the same format and the same gap. |
| Copilot CLI | JSONL under `~/.copilot/session-state/<uuid>/events.jsonl` (`parseCopilotLine`) | `session.start.data.copilotVersion` | `0.0.353` | Only the newest `events.jsonl` is sampled; a session tree without a `session.start` row reports unknown. |

## Bounds and safety

- Directory/file listings stat at most 256 entries per listing, keep at most 64 directories and 64 files,
  and only the first 64 KiB of a log is read, because session metadata is written near the start of the
  file. The inspected entries are sorted newest-first by modification time **before** the candidate cap,
  so the newest session among the inspected entries is sampled.
- Reads use non-blocking `node:fs/promises` and check the request abort signal between steps, so a scan
  cannot block the host event loop or continue after the request is cancelled. Versions are cached per
  tool for the same 5-second TTL as discovery.
- Symbolic links are ignored. No path outside the adapter roots from `discovery/catalog.ts` is read.
- OpenCode is opened read-only; a missing, corrupt or unrecognised database returns unknown.
- A version read failure never hides a detected tool: the entry stays `found: true` with
  `observedVersion: null`.
- Discovery results are cached for 5 seconds by the integrations route, matching the existing
  detection TTL.
