# AI-Controller Dashboard — Architecture & Build Plan (V1)

Nov 24, 2026 · @Sebastiano Trombetta

## 1. Summary

**V1 is one small Node.js program on your computer that reads your coding tools' own session files, plus a web dashboard it serves to your tablet over Wi‑Fi.** Nothing runs in the cloud, nothing is installed on the tablet, and no AI tokens are spent to watch.

The app is named **AI-Controller Dashboard**. Its command is `aicd`, and its repository, package and data-folder name is `ai-controller-dashboard`.

The dashboard runs as a full-screen app on Android, iOS, Windows, macOS and Linux from one codebase (section 16.0), with the live, colorful look of the mockups (section 16.8).

How it works, in one paragraph. Each coding tool already records what it does in local files: Claude Code and Codex write JSONL transcripts, OpenCode writes a SQLite database. The host reads only the new bytes of those files, turns each record into a small normalized event that carries no prompt text, and folds the events into one in-memory picture of your work: sessions, agents, subagents, tokens, cost, tasks, worktrees and alerts. Twice a second it pushes what changed to the tablet over one authenticated WebSocket, and the tablet only draws. When you open an agent's chat, the host reads those messages from the tool's own file at that moment, sends them once and keeps no copy. When you tap **Done working for today**, the host drops everything it holds and starts a new boundary, so nothing from before can come back.

What keeps it simple:

- One process, one port (a second only for optional HTTPS), three code packages, no database of our own and no web framework on the server.
- The tools' own files are the source of truth. If the host restarts, it rebuilds the current session by re-reading them from the session's start.
- Every number carries a label: exact, derived, estimated, unavailable or stale. Unknown is shown as unknown, never as zero.
- A built-in demo source drives the whole UI without any coding tool installed, so design and performance work never waits for integrations.

How to use this document:

- **You:** sections 2 to 5 hold every decision; section 20 lists where this plan deliberately departs from the spec and why.
- **The coding agent:** give it this document and the spec. Build one milestone at a time from section 19. Each milestone ends with something running, its tests green and a short written report. Where this document and the spec differ, this document wins for V1.

## 2. The seven rules that keep it simple

Every design choice in this document follows from these seven rules. When a new question comes up during the build, answer it with them before writing code.

1. **Observe, never act.** The host only reads. It never writes to a tool's files, sends a command, approves an action or calls a model. The one exception is the optional hook install (section 15), which the user previews as a diff and can undo.
2. **The tools' files are the source of truth.** The host keeps a projection in memory, not a copy. After a restart it re-reads the sources from the current WorkSession boundary and arrives at the same picture.
3. **Metadata in memory, content on demand, nothing sensitive on disk.** Prompts, responses and tool output never enter events, logs or our own files. The Chat Inspector reads them from the tool's file for each request and keeps nothing.
4. **The server computes, the tablet draws.** Deduplication, totals, status, alerts and rates all run on the host. The tablet applies state patches and renders, so old tablets stay fast and the logic is tested in one place.
5. **Every number is labeled.** Each value carries `exact`, `derived`, `estimated`, `unavailable` or `stale`. `null` means unknown and is drawn as “not available”, never as 0. No invented progress percentages, costs or quotas.
6. **Everything is bounded.** Every buffer, file read, query, payload, list and timer has a cap. When a cap is hit, the UI says so instead of silently dropping data.
7. **One failure never spreads.** Each source runs isolated. An error turns into a “degraded” badge with a reason, hooks fail open, and the coding tools never wait on the dashboard.

Two conventions follow from the setting. All tools run on the same computer, so their timestamps share one clock and can be compared directly; only delivery delay varies. Every ID is namespaced by tool (`claude-code:<native id>`), so two tools can never collide.

## 3. System overview

**Data flows one way, from the tools' files to the tablet, through four parts: source readers, one pipeline, one gateway and the dashboard.** Requests flow back only for three things: opening a chat, changing settings, and ending the WorkSession.

&#91;embedded content: architecture · 3 tool sources, 1 host process, 1 tablet\]

Tool files feed the readers, the pipeline folds their events into state, and the gateway streams changes to the tablet; chat text is read from the tool's file only when asked and never kept.

The parts and what each one owns:

- **Source readers (adapters).** One per tool: Claude Code, Codex, OpenCode, a custom ingest endpoint, and the demo simulator. Each finds its tool's files, reads only what is new, and emits normalized events. A reader never holds prompt text after parsing a line.
- **Pipeline.** One synchronous function per event: drop it if it belongs to a closed WorkSession, drop duplicates, stamp a sequence number, fold it into the in-memory state, append a timeline row, and check alert rules. Node runs it on one thread, so there are no locks.
- **State.** Plain maps of projects, sessions, agents, tasks, worktrees, alerts and notes, plus usage ledgers and fixed-size time series. Every change marks the entity dirty.
- **Gateway.** Every 500 ms it sends each connected tablet the dirty entities and the new timeline rows over one WebSocket. It also serves the HTTP API and the dashboard's static files on the loopback address, and on the LAN address once the user enables it.
- **Side monitors.** A Git monitor polls the worktrees that agents are using, and an optional resource monitor samples CPU, RAM and GPU. Both feed the same pipeline.
- **Dashboard.** A React app served by the host. It keeps a copy of the state, applies patches and draws. It holds no business logic.

Three flows cover everything the user does:

1. **Glance.** Tool writes a line → reader parses it within about 1 s → pipeline updates state → the next 500 ms flush reaches the tablet. The goal is under 1.5 s from write to screen on a LAN.
2. **Open a chat.** Tablet asks for an agent's messages → the host looks up where those messages sit in the tool's file (it indexed byte offsets while tailing) → reads just those bytes, redacts, returns them once with `Cache-Control: no-store`.
3. **Done working for today.** Tablet sends the confirmed request → the host closes the WorkSession in one synchronous step, clears all state, moves every reader's start position to “now” and broadcasts `reset` → every tablet clears its copy and receives an empty snapshot.

## 4. Technology choices

**TypeScript end to end on Node.js 26 LTS, with 10 runtime libraries in total and no server framework.** One language means the event contract is written once and shared by host and dashboard. Versions below are the current npm releases as of Nov 24, 2026; pin exact versions in the lockfile at milestone M0.

| Area | Choice | Version | Why this and not something bigger |
| --- | --- | --- | --- |
| Host runtime | Node.js LTS | 26 (Active LTS since Oct 28, 2026); `npx` path supports 24+ | Built-in SQLite reader, built-in single-executable builds, same language as the UI |
| Language | TypeScript, `strict` | 7.0 (type-checking only) | esbuild and Vite strip types; `tsc --noEmit` checks them |
| HTTP and WebSocket | `node:http`, `node:https` + `ws` | ws 8.23 | Loopback, LAN and HTTPS listeners share one handler; a framework would fight this |
| Validation | `zod` | 4.6 | Only at trust boundaries: ingest, settings, request bodies |
| Reading OpenCode | `node:sqlite` `DatabaseSync` with `readOnly: true` | built in (release candidate in Node 26) | No native addon, so single-file builds stay simple |
| QR codes | `qrcode` | 1.5.4 | Renders the pairing QR as SVG on the host |
| TLS certificates | `@peculiar/x509` | 3.1 | Generates the local CA and server certificate for secure mode; nothing else uses it |
| UI framework | React + Vite (`@vitejs/plugin-react`) | React 19.3, Vite 8.3, plugin 6.3 | Familiar to coding agents, small output, fast dev server |
| UI state | `zustand` | 5.1 | Selector subscriptions: one changed agent re-renders one tile |
| Time-series charts | `uplot` | 1.6.32 | Canvas, about 50 KB, built for live data on slow devices |
| Small charts | hand-written SVG | — | Sparklines, meters, bars and the donut are each under 60 lines |
| Long lists | `@tanstack/react-virtual` | 3.14 | Timeline, chat and big agent lists render only visible rows |
| Icons | `lucide-react` | 1.79 | Tree-shaken: only imported icons ship |
| Styling | CSS Modules + custom properties + container queries | built into Vite | No CSS framework, no web fonts, works offline |
| Builds | esbuild (host), Vite (UI), `node --build-sea` (executable) | esbuild 0.28 | One bundled file per OS, dashboard embedded as assets |
| Dev runner | `tsx` | 4.23 | Watch mode for the host during development only |
| Tests | Vitest, Playwright | 5.1, 1.65 | Unit and integration in Vitest; tablet viewports in Playwright |
| Lint and format | Biome | 2.6 | One tool instead of ESLint plus Prettier |
| Workspaces | npm workspaces | ships with Node | No extra package manager to install |

The runtime dependencies are `ws`, `zod`, `qrcode`, `@peculiar/x509` on the host and `react`, `react-dom`, `zustand`, `uplot`, `@tanstack/react-virtual`, `lucide-react` in the dashboard. Every other package is a dev dependency. Sources: [Node.js release schedule](https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule), [Node 26 LTS date](https://www.devx.com/coding/nodejs-26-lts-new-features-release-date/), [node:sqlite docs](https://nodejs.org/dist/latest/docs/api/sqlite.html), [single executable applications](https://nodejs.org/download/release/v26.13.0/docs/api/single-executable-applications.html).

Deliberately not used, and why:

- **Fastify or Express.** Two or three listeners plus WebSocket upgrades are simpler with one plain handler; the API has about 20 routes.
- **A database of our own.** State lives in memory and is rebuilt from the sources. SQLite is used only to read OpenCode's database.
- **Electron or Tauri.** The dashboard is the UI. The host runs in the background and opens the setup page in the computer's normal browser.
- **chokidar or other watchers.** `fs.watch` is used only as a hint; a periodic sweep is the truth (section 8).
- **react-router, Tailwind, UI kits, chart frameworks, WebGL, web fonts.** Each adds size or moving parts the six screens do not need.
- **Any AI SDK, analytics SDK or update checker.** The host makes no outbound network requests at all.

## 5. Repository layout

**Three workspaces: `packages/contracts` for shared types, `apps/host` for everything on the computer, `apps/dashboard` for everything on the tablet.** Adapters live inside the host; there is no separate adapter SDK package until an outside author needs one.

```text
ai-controller-dashboard/
├── package.json                  # npm workspaces + root scripts: dev, build, test, lint, typecheck, e2e, load
├── tsconfig.base.json            # strict settings shared by every workspace
├── biome.json                    # lint + format
├── LICENSE                       # MIT
├── README.md
├── THIRD_PARTY_NOTICES.md        # generated from dependency licenses at release
├── .github/workflows/ci.yml      # lint, typecheck, unit, e2e, build on Windows, macOS, Linux
├── docs/
│   ├── capabilities.md           # per tool: exact / derived / estimated / unavailable
│   ├── privacy-and-deletion.md   # what is stored where, what Done deletes, known limits
│   ├── security.md               # threat model, pairing, TLS
│   ├── benchmarks.md             # measured CPU, RAM, latency, tablet frame rate
│   └── install.md
├── packages/
│   └── contracts/                # imported as TypeScript source, no build step
│       └── src/
│           ├── index.ts
│           ├── quality.ts        # Quality, Measured
│           ├── entities.ts       # SourceInfo, Project, Session, Agent, TaskItem, Worktree, Alert, Note
│           ├── events.ts         # ObservedEvent, EventData
│           ├── protocol.ts       # Snapshot, Patch, TimelineRow, Series, ServerMessage
│           ├── api.ts            # HTTP bodies, Settings, PanelConfig
│           └── schemas.ts        # zod schemas for trust boundaries only
├── apps/
│   ├── host/
│   │   ├── src/
│   │   │   ├── main.ts                   # CLI: start | hook <tool> | uninstall; opens the setup page
│   │   │   ├── host.ts                   # composition root: builds and wires every module
│   │   │   ├── config/paths.ts           # per-OS data directory
│   │   │   ├── config/settings.ts        # load, validate, atomic save of settings.json
│   │   │   ├── work-session.ts           # boundary, epoch, current-session.json, end()
│   │   │   ├── pipeline/ingest.ts        # gate → dedupe → seq → reduce → row → alerts
│   │   │   ├── pipeline/dedupe.ts        # bounded LRU set of event IDs
│   │   │   ├── pipeline/ring.ts          # bounded ring buffer of timeline rows
│   │   │   ├── state/store.ts            # entity maps + dirty sets
│   │   │   ├── state/reduce.ts           # one small function per event kind
│   │   │   ├── state/usage-ledger.ts     # snapshot-per-key token accounting
│   │   │   ├── state/status.ts           # agent status rules + staleness tick
│   │   │   ├── state/series.ts           # fixed-step time series
│   │   │   ├── state/totals.ts           # rollups by tool, model, project
│   │   │   ├── state/rows.ts             # event → compact timeline row
│   │   │   ├── metrics/pricing.ts        # + pricing.json (dated), user overrides
│   │   │   ├── metrics/models.json       # context-window catalog, marked estimated
│   │   │   ├── alerts/rules.ts
│   │   │   ├── git/git-monitor.ts
│   │   │   ├── resources/resource-monitor.ts
│   │   │   ├── sources/types.ts          # Adapter interface, Capabilities
│   │   │   ├── sources/registry.ts       # starts adapters, isolates failures, backoff
│   │   │   ├── sources/shared/           # fs-guard.ts, file-scheduler.ts, jsonl-tailer.ts, sqlite-reader.ts
│   │   │   ├── sources/claude-code/      # discover.ts, parse.ts, adapter.ts, messages.ts
│   │   │   ├── sources/codex/            # discover.ts, parse.ts, adapter.ts, messages.ts
│   │   │   ├── sources/opencode/         # discover.ts, queries.ts, map.ts, adapter.ts, messages.ts
│   │   │   ├── sources/ingest/           # ingest-source.ts: custom events + hook events
│   │   │   ├── sources/demo/             # demo-source.ts, scenarios.ts
│   │   │   ├── server/listeners.ts       # loopback, LAN and HTTPS servers sharing one handler
│   │   │   ├── server/router.ts          # small method + path router
│   │   │   ├── server/auth.ts            # Host/Origin checks, owner vs device access
│   │   │   ├── server/pairing.ts         # one-time codes, device tokens
│   │   │   ├── server/tls.ts             # local CA + server certificate
│   │   │   ├── server/static.ts          # dashboard files, cache headers, CSP
│   │   │   ├── server/routes/            # one file per area: session, chat, settings, pairing, sources, hooks, ingest
│   │   │   ├── realtime/gateway.ts       # WS clients, 500 ms flush, backpressure
│   │   │   ├── privacy/redact.ts         # secret patterns, path shortening
│   │   │   ├── hooks/claude-installer.ts # preview diff, backup, install, uninstall
│   │   │   ├── hooks/hook-command.ts     # `aicd hook claude`: stdin → filtered POST → exit 0
│   │   │   ├── history/totals-log.ts     # opt-in history.jsonl of anonymous totals
│   │   │   └── util/                     # log.ts (redacting), ids.ts, time.ts, atomic-write.ts
│   │   └── test/
│   │       ├── fixtures/                 # synthetic Claude/Codex JSONL, OpenCode DB builder
│   │       └── *.test.ts
│   └── dashboard/
│       ├── index.html
│       ├── vite.config.ts                # dev proxy /api → host, ws: true
│       └── src/
│           ├── main.tsx, App.tsx         # shell: status bar, view switch, bottom nav
│           ├── net/stream.ts             # WebSocket, reconnect, resume, visibility
│           ├── net/api.ts                # fetch wrappers
│           ├── store/                    # store.ts, apply.ts (snapshot, patch, reset), selectors.ts
│           ├── views/                    # overview, agent, performance, workflow, timeline, settings, pair, setup
│           ├── components/               # Panel, StatTile, StatusChip, QualityBadge, Drawer, ConfirmDialog…
│           ├── charts/                   # Sparkline, TimeSeries (uPlot), Bars, Meter, Donut, Histogram
│           ├── styles/                   # tokens.css, base.css
│           └── lib/                      # format.ts, privacy.ts, quality.ts, reltime.ts
├── tests/
│   ├── e2e/                              # Playwright: tablet landscape/portrait, phone, desktop
│   └── load/                             # 20-agent load runner + report
└── scripts/
    ├── build-sea.mjs                     # single-executable build per OS
    ├── replay.mjs                        # appends fixture lines at a set rate (adapter load tests)
    └── make-opencode-fixture.mjs         # builds a fixture DB with the real schema subset
```

Rules for the tree:

- **Contracts are TypeScript source.** `packages/contracts/package.json` exports `./src/index.ts`. Vite, esbuild and `tsx` compile it, so there is no build step and no stale `dist`.
- **One file, one responsibility, about 400 lines at most.** When a file grows past that, split it by responsibility, not by layer.
- **Erasable TypeScript only:** no `enum`, no `namespace`, no parameter properties. Use string-literal unions. This keeps every tool in the chain able to strip types.
- **Dev loop:** `npm run dev` starts the host with `--demo` on port 4777 and Vite on 5173; Vite proxies `/api` (including the WebSocket) to the host, so the dashboard hot-reloads against live demo data. Started with --dev, the host also accepts the Vite address in its Origin check.

The tree shows responsibilities, not a required file count. Small modules that always change together share one file (for example the state store, reducers and timeline rows), and no wrapper file exists only to forward calls.

## 6. Domain model and shared contracts

**The contract has three layers: entities (what the tablet draws), events (what readers emit) and protocol messages (what crosses the WebSocket).** All of it lives in `packages/contracts`, so host and dashboard can never disagree about a field.

How the spec's entities map to this design:

| Spec entity | Here | Note |
| --- | --- | --- |
| ToolIntegration, Connection | `SourceInfo` | One per tool; carries state, version and capabilities |
| Project | `Project` | Main repo root; all worktrees of one repo are one project |
| RuntimeSession | `Session` | One coding-tool session; owns one root agent |
| AgentInstance | `Agent` | A session's main agent or a subagent; `parentId` links them |
| AgentGroup | `PanelConfig.target` | A group is a filter (tool, project, session, agent + children), not a stored entity |
| DashboardPanel | `PanelConfig` | Four entries in settings |
| Task | `TaskItem` | Only from the agent's own task list, subagent spawns or explicit annotations |
| Worktree | `Worktree` | From Git; linked to agents by their working directory |
| Event | `ObservedEvent` → `TimelineRow` | Events are folded into state; only a compact row is kept |
| MetricSample | `Measured`, `Series` | Every value carries its quality |
| WorkSession | `WorkSessionInfo` | ID + start time; the deletion boundary |
| Alert, Bookmark/Note | `Alert`, `Note` | Both deleted by Done |

### quality.ts

```ts
export type Quality = 'exact' | 'derived' | 'estimated' | 'unavailable' | 'stale';

/** A number plus how far to trust it. value === null means unknown, never zero. */
export interface Measured {
  value: number | null;
  quality: Quality;
  asOf: number | null;   // unix ms of the observation it came from
  basis?: string;        // short "how": "last request input + cache", "price table 2026-11-01"
}
```

### entities.ts

```ts
export type ToolId = 'claude-code' | 'codex' | 'opencode' | 'custom' | 'demo';
export type Severity = 'info' | 'warning' | 'critical';
export type Support = 'yes' | 'partial' | 'with-hooks' | 'no';

export interface WorkSessionInfo { id: string; startedAt: number }

export interface Capabilities {
  sessions: Support; subagents: Support; status: Support; needsAttention: Support;
  toolCalls: Support; tokens: Support; contextWindow: Support; cost: Support;
  rateLimits: Support; tasks: Support; fileChanges: Support; messages: Support;
}

export interface SourceInfo {
  tool: ToolId;
  state: 'disabled' | 'not-found' | 'starting' | 'ok' | 'degraded' | 'error';
  detail: string | null;        // human reason; never a secret, path to a secret, or prompt
  version: string | null;       // tool version seen in its own files
  lastEventAt: number | null;
  capabilities: Capabilities;
}

export interface Project { id: string; name: string; root: string; git: boolean }

export interface Session {
  id: string; tool: ToolId; projectId: string; cwd: string; title: string | null;
  startedAt: number; lastEventAt: number; rootAgentId: string; ended: boolean;
}

export type AgentStatus =
  | 'working' | 'running_tool' | 'waiting_on_agent' | 'needs_attention'
  | 'idle' | 'done' | 'failed' | 'stale' | 'unknown';

/** Non-overlapping counts. Adapters convert each tool's own semantics into these. */
export interface TokenTotals {
  input: number | null;       // uncached input
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;      // includes reasoning
  reasoning: number | null;   // part of output, shown separately when known
  quality: Quality;
}

export interface RateWindow { usedPercent: number; windowMinutes: number | null; resetsAt: number | null }
export interface RateLimit { primary: RateWindow; secondary: RateWindow | null; quality: Quality; asOf: number }

export interface Agent {
  id: string; sessionId: string; parentId: string | null; childIds: string[];
  tool: ToolId; projectId: string; worktreeId: string | null;
  name: string; role: string | null; model: string | null; provider: string | null;
  status: AgentStatus; statusSource: 'reported' | 'derived'; statusSince: number;
  statusReason: string | null;      // "no activity for 12 min", "waiting for permission"
  activity: string | null;          // "Edit src/auth/cache.ts", "Running npm test" (short, redacted)
  lastEventAt: number;
  tokens: TokenTotals;
  outputRate: Measured;             // output tokens/s over the last 60 s
  responseSpeed: Measured;          // output tokens/s of the last finished response
  context: { used: Measured; window: Measured; percent: Measured };
  costUsd: Measured;
  rateLimit: RateLimit | null;
  counts: { turns: number; toolCalls: number; errors: number; filesTouched: number };
}

export type TaskStatus = 'pending' | 'in_progress' | 'review' | 'blocked' | 'completed';
export interface TaskItem {
  id: string; agentId: string; title: string; status: TaskStatus;
  origin: 'agent-list' | 'subagent' | 'annotation';   // where the status came from
  updatedAt: number;
}

export interface Worktree {
  id: string; projectId: string; path: string; branch: string | null; dirty: boolean;
  changedFiles: number; untracked: number; insertions: number; deletions: number;
  checkedAt: number; agentIds: string[];
}

export interface Alert {
  id: string; rule: string; severity: Severity; message: string;
  agentId: string | null; tool: ToolId | null;
  raisedAt: number; clearedAt: number | null; acknowledged: boolean;
  provenance: 'reported' | 'derived';
}

export interface Note { id: string; ts: number; text: string; agentId: string | null }
```

### events.ts

```ts
export type EventKind = keyof EventData;

export interface ObservedEvent<K extends EventKind = EventKind> {
  id: string;          // stable across re-reads: `${tool}:${native id or fingerprint}`
  kind: K;
  tool: ToolId;
  via: 'log' | 'sqlite' | 'hook' | 'ingest' | 'demo' | 'host';
  ts: number;          // when it happened: source time, or host time if the source has none
  sessionId: string | null;
  agentId: string | null;
  quality: Quality;
  data: EventData[K];
}

export interface EventData {
  'session.started': { cwd: string; title?: string; model?: string; toolVersion?: string };
  'session.ended':   { reason?: string };
  'agent.started':   { parentAgentId: string | null; name: string; role?: string;
                       model?: string; provider?: string; spawnedByCallId?: string };
  'agent.meta':      { model?: string; provider?: string; title?: string };
  'agent.status':    { status: AgentStatus; reason?: string };
  'agent.finished':  { outcome: 'completed' | 'failed' | 'cancelled' | 'unknown' };
  'turn.started':    Record<string, never>;   // a prompt was submitted; its text is never carried
  'turn.completed':  { durationMs?: number; outputTokens?: number };
  'tool.started':    { callId: string; name: string; target?: string };
  'tool.finished':   { callId: string; name: string; ok: boolean; durationMs?: number };
  /** Always a snapshot: the newest value for a key replaces the older one. Totals = sum over keys. */
  'usage':           { key: string; model?: string; input?: number; cacheRead?: number;
                       cacheWrite?: number; output?: number; reasoning?: number;
                       costUsd?: number; startedAt?: number; finishedAt?: number };
  'context':         { usedTokens: number | null; windowTokens: number | null; windowQuality: Quality };
  'rate_limit':      RateLimit;
  'tasks.updated':   { listId: string; items: Array<{ id: string; title: string; status: TaskStatus }> };
  'files.changed':   { paths: string[] };
  'compaction':      { phase: 'started' | 'finished' };
  'error':           { kind: 'api' | 'tool' | 'source'; message: string };   // short and redacted
  'review':          { outcome: 'requested' | 'approved' | 'rejected'; taskId?: string;
                       subjectAgentId?: string; reason?: string };
  'note':            { noteId: string };
  'git.status':      { worktreeId: string };
  'alert':           { alertId: string; state: 'raised' | 'cleared' };
  'source.health':   { state: SourceInfo['state']; detail?: string };
}
```

### protocol.ts and api.ts

```ts
export interface TimelineRow {
  seq: number; ts: number; kind: EventKind; tool: ToolId;
  agentId: string | null; sessionId: string | null;
  category: 'session' | 'agent' | 'turn' | 'tool' | 'task' | 'review' | 'alert' | 'note' | 'error' | 'source';
  title: string;                              // "Edit src/auth/cache.ts"
  facts?: Record<string, string | number>;    // shown when the row is expanded
  severity: Severity; quality: Quality;
}

export interface Series { start: number; stepMs: number; values: Array<number | null> }

export interface Totals {
  tokens: TokenTotals; costUsd: Measured; outputRate: Measured;
  agentsByStatus: Partial<Record<AgentStatus, number>>;
  byTool: Array<{ tool: ToolId; tokens: TokenTotals; costUsd: Measured }>;
  byModel: Array<{ model: string; tokens: TokenTotals; costUsd: Measured }>;
}

export interface Snapshot {
  workSession: WorkSessionInfo; seq: number; serverTime: number; demo: boolean;
  sources: SourceInfo[]; projects: Project[]; sessions: Session[]; agents: Agent[];
  tasks: TaskItem[]; worktrees: Worktree[]; alerts: Alert[]; notes: Note[];
  totals: Totals;
  series: Record<string, Series>;   // 'rate.10m', 'rate.session', 'agent:<id>', 'cpu', 'ram', 'gpu'
  rows: TimelineRow[];              // newest 300
  gap: boolean;                     // unused in V1: the client detects missing rows itself by seq
}

export interface Patch {
  seq: number;
  upsert: Partial<{ sources: SourceInfo[]; projects: Project[]; sessions: Session[]; agents: Agent[];
                    tasks: TaskItem[]; worktrees: Worktree[]; alerts: Alert[]; notes: Note[] }>;
  remove?: Partial<{ tasks: string[]; alerts: string[]; notes: string[] }>;
  totals?: Totals;
  series?: Array<{ key: string; t: number; v: number | null }>;   // bucket start + value
  rows?: TimelineRow[];
}

export type ServerMessage =
  | { t: 'hello'; protocol: 1; bootId: string; workSession: WorkSessionInfo; serverTime: number;
      access: 'owner' | 'device'; secure: boolean }
  | { t: 'snapshot'; data: Snapshot }
  | { t: 'patch'; data: Patch }
  | { t: 'reset'; workSession: WorkSessionInfo }
  | { t: 'hb'; serverTime: number };

/** api.ts — a panel shows the aggregate of every agent matching its target. */
export interface PanelConfig {
  id: string; title: string;
  target: { tool?: ToolId; projectId?: string; sessionId?: string; agentId?: string; includeChildren: boolean };
}
```

Rules the types enforce:

- **No content fields.** No event, entity or row has a field for prompt, response or tool-output text. Task titles, subagent descriptions and the `activity` line are short work labels, capped at 120 characters and passed through redaction.
- **Time is unix milliseconds everywhere.** The UI formats it in local time. This replaces the spec's RFC 3339 strings: smaller payloads, no parsing, same meaning.
- **Unknown is `null`.** A sum of values skips the nulls and takes the weakest quality of its parts; if every part is null, the sum is null.
- **The tablet never sends events.** The WebSocket is one-way. Every user action is an HTTP request.

## 7. Host service internals

**The host's core is one synchronous function, `ingest(event, readEpoch)`; everything else either feeds it or reads the state it builds.** Because Node runs it on one thread, an event is applied completely before the next one starts, and “Done” can close a WorkSession atomically without locks.

### 7.1 Startup, step by step

1. **Parse the command.** `aicd start` (default) runs the host; flags `--port`, `--demo`, `--no-open`, `--data-dir`. `aicd hook claude` is the hook command (section 15). `aicd uninstall` removes hooks, autostart entries and, after a prompt, the data folder.
2. **Supervise.** `start` launches the real host as a child process (`aicd serve`) and restarts it if it exits with an error: after 1 s, 2 s, then 5 s, at most 5 times in 10 minutes. Any uncaught exception in the child logs a redacted stack and exits. This is safe because of rule 2: the restarted host rebuilds the same state from the sources.
3. **Resolve the data folder** and create it with owner-only permissions: `%APPDATA%\ai-controller-dashboard` on Windows, `~/Library/Application Support/ai-controller-dashboard` on macOS, `$XDG_CONFIG_HOME/ai-controller-dashboard` (default `~/.config/...`) on Linux.
4. **Take the single-instance lock.** Create `host.lock` with the exclusive flag, holding PID and port. If it exists and that host answers `/api/v1/health`, open its page and exit; if the PID is dead, replace the lock.
5. **Load `settings.json`** and validate it with zod. If it is invalid, keep a copy as `settings.invalid-<time>.json` and start from defaults. Never crash on bad settings.
6. **Load or create `current-session.json`**, which holds the WorkSession ID, its start time (the boundary) and the user's notes. Create a random `bootId` for this process and set `epoch = 0`.
7. **Build the modules** in `host.ts`: store, usage ledger, series, ring, dedupe set, alert rules, pipeline, gateway, Git monitor, and the resource monitor if enabled.
8. **Start listeners.** Loopback `127.0.0.1:4777` always (if busy, try the next 10 ports and save the one used). The LAN listener and the HTTPS listener start only if enabled (section 12).
9. **Start sources** through the registry: the demo source if demo mode is on, otherwise every enabled adapter. Each start runs in its own `try/catch`; a failure becomes a `source.health` event, never a crash.
10. **Start the timers** listed in 7.6, then open `http://127.0.0.1:<port>/#/setup` in the default browser on first run.
11. **On SIGINT or SIGTERM:** stop sources, close listeners and WebSockets, remove the lock.

### 7.2 The pipeline

```ts
export function createIngest(d: Deps) {
  let seq = 0;
  return function ingest(e: ObservedEvent, readEpoch: number): void {
    if (readEpoch !== d.work.epoch) return;      // read started before the last Done
    if (e.ts < d.work.boundary) return;          // happened before this WorkSession
    if (d.dedupe.has(e.id)) return;              // already applied (re-read, overlap window)
    d.dedupe.add(e.id);
    seq += 1;
    reduce(d.store, d.ledger, e);                // updates entities, marks them dirty
    const row = toRow(e, seq, d.store);          // null for usage, context, git, rate limits
    if (row) d.ring.push(row);
    d.alerts.onEvent(e, d.store);
  };
}
```

Four properties make this correct without extra machinery:

- **The epoch check** discards results of file reads that were already in flight when the user pressed Done.
- **The boundary check** guarantees that nothing from before the WorkSession is ever imported, even when a reader re-reads a file from the start after a restart.
- **Reducers are idempotent upserts keyed by entity ID.** The same fact arriving twice, for example a subagent start seen by both a hook and its transcript file, changes nothing the second time. This is the whole “reconciliation” mechanism.
- **Usage is a snapshot per key** (7.4), so repeated or growing usage values never double count.

### 7.3 State and reducers

- `store.ts` holds `Map`s of projects, sessions, agents, tasks, worktrees, alerts and notes, plus one `dirty` set per entity type. Every reducer that changes an entity adds its ID to the dirty set; the gateway drains the sets on flush.
- `reduce.ts` is a `switch` on `event.kind` with one small function per kind. Project and worktree IDs are resolved from the session's `cwd` the first time a session is seen (section 10). An event for a session or agent not seen before creates it from what the event carries, so a session that began before the boundary appears the moment it writes again.
- `status.ts` decides each agent's status from events, in this order of precedence:

| Trigger | New status | Source |
| --- | --- | --- |
| Hook says a permission prompt or question is waiting | `needs_attention` until the agent's next event | reported |
| `turn.started` | `working` | derived or reported |
| `tool.started` | `running_tool`, activity = tool label | derived |
| `tool.finished` with no other tool running | `working` | derived |
| Agent has a running spawn call and an active child | `waiting_on_agent` | derived |
| `turn.completed`, Stop hook, Codex `task_complete` | `idle` | reported or derived |
| `agent.finished` | `done` or `failed` | reported |
| 1 s tick: active status and no event for longer than the threshold | `stale`, reason “no activity for N min”, plus a warning alert | derived |

The stall thresholds default to 5 minutes for `working` and 15 minutes for `running_tool`, because long test runs and builds legitimately produce no output. Both are settings. Any new event for the agent clears `stale`.

### 7.4 Usage accounting

`usage-ledger.ts` keeps one entry per `(agentId, usage key)` and the running totals per agent, per model and per tool:

```ts
apply(agentId: string, u: EventData['usage']) {
  const k = `${agentId}|${u.key}`;
  const prev = this.byKey.get(k);
  const next = normalize(u);                // fills cost from the price table when absent
  if (prev) this.subtract(agentId, prev);    // replace, never add on top
  this.byKey.set(k, next);
  this.add(agentId, next);
  this.rate.addOutput(agentId, Math.max(0, (next.output ?? 0) - (prev?.output ?? 0)));
}
```

- Each adapter chooses the key so that one real API request has exactly one key: Claude uses `message.id`, OpenCode the message ID, Codex the fixed key `session-total` because its counter is cumulative.
- Adapters report usage at the finest level they have. A parent never reports a total that includes its children, so parent and child rows can always be summed.
- The output delta feeds the rate series: output tokens landing per 5 s bucket, shown as a 30 s trailing average and labeled derived.

**Running totals need a baseline.** A source that reports a running total for a whole tool session (Codex today) would bring back tokens spent before the WorkSession began. Such usage is stored as total − baseline, where the baseline is the session's total at the boundary. Every Done takes new baselines. A test covers a Codex session that keeps running across Done.

### 7.5 Series, totals and timeline rows

- `series.ts` keeps fixed-size arrays: `rate.10m` (120 buckets of 5 s), `rate.session` (60 s buckets, capped at 1,440 = 24 h), one `agent:<id>` sparkline per agent (60 buckets of 10 s), and `cpu`, `ram`, `gpu` when the resource monitor is on.
- `totals.ts` recomputes the rollups from per-agent totals on each flush that has a dirty agent. With tens of agents this is cheaper than keeping incremental rollups correct.
- `rows.ts` turns an event into at most one `TimelineRow`. Usage, context, rate-limit and Git events make no row; they only move numbers. A tool call makes one row when it finishes (“Edit src/auth/cache.ts · 0.4 s”); while it runs, it is shown as the agent's `activity`.
- `ring.ts` holds the newest 20,000 rows. `since(seq)` (used only to page older rows on request) returns every row after `seq`, or `gap: true` if `seq` is older than the oldest row held.

### 7.6 Timers and caps

| Timer | Period | What it does |
| --- | --- | --- |
| Flush | 500 ms | Sends dirty entities, new rows and new series buckets to each tablet; skipped when nothing changed |
| Tick | 1 s | Staleness, rate averages, series bucket roll-over, time-based alert rules |
| Hot files | 1 s | `stat` files that changed in the last 2 minutes |
| Warm files | 5 s | `stat` files that changed since the boundary |
| Sweep | 30 s | Re-list source folders, find new files, catch missed changes |
| OpenCode query | 1 s active, 5 s idle, 15 s after 10 min idle | Incremental SQL with overlap |
| Git | at most every 5 s per active worktree | Read-only status (section 10) |
| Resources | 2 s for CPU and RAM, 5 s or slower for the rest (section 10.4) | CPU, RAM; GPU every 5 s if `nvidia-smi` exists |
| Heartbeat | 15 s | `hb` message so tablets notice a dead link |

| Buffer | Cap | When full |
| --- | --- | --- |
| Dedupe set | 50,000 IDs, least recently used dropped | A very old re-read could repeat; the boundary and cursors already prevent it |
| Timeline ring | 20,000 rows | Oldest dropped; reconnecting tablets see `gap` |
| Message index | 5,000 entries per agent | Oldest dropped; the Chat Inspector says “older messages not indexed” |
| One file read | 4 MB per tick | The rest is read on the next tick |
| One JSONL line | parsed up to 1 MB | Bigger lines are scanned only for the few fields needed |
| One SQL query | 500 rows | Continues on the next poll |
| Tablet send buffer | 1 MB | Client is marked behind and gets a fresh snapshot when it drains |

### 7.7 Heavy reads and restarts

**Decision: no worker thread and no checkpoint file in the first build; both are added only if measurements require them.** Normal work is small: a few kilobytes of new lines and SQL queries capped at 500 rows. The only heavy moment is the catch-up after a restart.

- Catch-up reads in 4 MB slices and yields to the event loop between slices, so tablets keep updating and show “Catching up”.
- M4 and M5 measure the longest event-loop block with `perf_hooks.monitorEventLoopDelay`. If it passes 50 ms on a realistic machine, exactly two things move into one worker thread: OpenCode SQLite queries and restart catch-up parsing. The worker returns normalized events tagged with their epoch; the pipeline stays on the main thread.
- A checkpoint file stays out: re-reading from the boundary is always correct, and a checkpoint is one more thing Done must delete. If measured restarts take longer than about 10 s, add a minimal one holding only file positions and Codex baselines, deleted at Done.

## 8. Source adapters

**Every tool is read passively from files it already writes: Claude Code and Codex from JSONL transcripts, OpenCode from its SQLite database.** Three shared building blocks do the hard parts once (safe file access, change detection, tailing), so each adapter is mostly a mapping from that tool's records to the events in section 6. Formats below were checked against public documentation and parsers as of Nov 24, 2026; milestone M0 re-checks them against the versions installed on your machine.

### 8.1 The adapter interface

```ts
export interface AdapterContext {
  boundary(): number;                                  // WorkSession start, unix ms
  epoch(): number;                                     // increases at every Done
  emit(e: ObservedEvent, readEpoch: number): void;     // into the pipeline
  health(state: SourceInfo['state'], detail?: string): void;
  guard: FsGuard;                                      // every file open goes through it
  log: Logger;                                         // redacting logger
}

export interface Adapter {
  tool: ToolId;
  capabilities: Capabilities;                          // the most this adapter can provide
  detect(): Promise<{ found: boolean; paths: string[]; version: string | null; note?: string }>;
  start(ctx: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  resetToNow(): void;                                  // synchronous; called inside Done (section 13)
  readMessages?(agentId: string, page: { before?: string; limit: number }): Promise<MessagePage>;
}

export interface MessagePage {
  messages: Array<{ id: string; role: 'user' | 'assistant' | 'tool'; ts: number;
                    text: string; truncated: boolean; model?: string }>;
  nextBefore: string | null;     // cursor for older messages
  reachedBoundary: boolean;      // older messages exist but belong to before this WorkSession
}
```

`registry.ts` runs each adapter: `detect`, then `start`, all inside `try/catch`. A failed adapter is restarted with backoff (1 s, 2 s, 4 s… up to 5 min) and shows as `degraded` or `error` with a plain reason on the Sources screen. Every timer and promise chain inside an adapter is wrapped the same way.

### 8.2 Shared building blocks

**`fs-guard.ts` — the only way to open a file.** It resolves the real path (so symlinks cannot escape), then requires all three: the path is under one of the adapter's roots, it matches the adapter's allowed patterns, and its name is not on the deny list. The deny list always includes `auth.json`, `.credentials.json`, `~/.claude.json`, `settings.json`, `config.toml`, `.env*`, `*.pem`, `*.key` and anything named like a credential or keychain. A refused open is counted on the diagnostics page and never retried.

**`file-scheduler.ts` — noticing changes cheaply.**

- `fs.watch(root, { recursive: true })` runs where the platform supports it, but only as a hint that marks a path dirty. If it throws or misses events, nothing breaks.
- Files that changed in the last 2 minutes are `stat`-ed every second; files that changed since the boundary every 5 s.
- Every 30 s a sweep re-lists the source folders (only folders whose modification time changed are re-read), finds new files, and `stat`s the known ones. The sweep is the truth; the watcher only makes it faster.
- On startup, a file last modified before the boundary starts at its end (nothing old is read). A file modified after the boundary is read from the start, and lines older than the boundary are skipped.

**`jsonl-tailer.ts` — reading only what is new.**

```text
per file: { offset, identity (inode + birth time), carry (bytes of an unfinished last line) }

on change:
  st = stat(file)
  if identity changed or st.size < offset:      # rotated or truncated
      offset = 0; carry = empty                  # re-read; dedupe drops repeats
  read bytes [offset, min(st.size, offset + 4 MB))
  split carry + chunk on "\n"; the piece after the last "\n" becomes the new carry
  for each complete line (strip "\r", skip empty):
      if the line's "timestamp" (cheap regex) is before the boundary: skip, no JSON parse
      if the line is over 1 MB: regex-extract only the needed fields
      else JSON.parse inside try/catch; on failure count a parse error (never log the line)
      hand { record, byteOffset, byteLength } to the adapter
  offset += chunk length
```

The tailer never opens a file for writing and never holds a file handle between ticks, so tools can rotate or delete their files freely. A carry larger than 1 MB is dropped and counted. When a file is picked up part-way through, the reader also reads its first line once, only to learn the session's identity (ID, cwd, version).

**`sqlite-reader.ts` — reading a live database safely.**

- Open with `new DatabaseSync(path, { readOnly: true })` and `PRAGMA busy_timeout = 200`. Never use `immutable=1`: the file is being written.
- On open, read `PRAGMA table_info` for each table used and build a column map. If a required column is missing, report `degraded: unsupported OpenCode schema (missing <column>)` and stop.
- Only fixed, prepared SQL from `queries.ts`, every query with `LIMIT`. `SQLITE_BUSY` means “try next tick”. If the database file's identity changes, close and reopen.
- Queries are synchronous but bounded to a few hundred rows, so each takes milliseconds.

### 8.3 Claude Code

**Where.** `$CLAUDE_CONFIG_DIR` or `~/.claude`, then `projects/<encoded-cwd>/<session-id>.jsonl` for each main session. Current versions store each subagent as `projects/<encoded-cwd>/<session-id>/subagents/agent-<agentId>.jsonl` with an `agent-<agentId>.meta.json` beside it holding `agentType`, `description` and `toolUseId`; older versions put sidechain lines inline (`isSidechain: true`) ([layout](https://cdn.jsdelivr.net/npm/oh-my-opencode@4.18.2/dist/skills/coding-agent-sessions/references/claude.md), [subagent traces](https://frederick-douglas-pearce.github.io/blog/2026/inside-the-subagent-trace-file/)).

**IDs.** Session and root agent: `claude-code:<sessionId>`. Subagent: `claude-code:<sessionId>/<agentId>`. Each line's `cwd` gives the project; its `version` gives the tool version.

| Record | Events emitted |
| --- | --- |
| First line of a session file | `session.started` (cwd, version) + root `agent.started` |
| `user` line with typed text (not a tool result, not `isMeta`) | `turn.started`; message-index entry (offset, length, role) |
| `assistant` line, each `tool_use` block | `tool.started` with `callId` = block ID and a short target: file path relative to the project, or the command's program name |
| `assistant` line, task-list tool call | `tasks.updated` with item titles and statuses |
| `assistant` line `message.usage` | `usage` with key = `message.id`: input, cache read, cache write, output; `context` with used = input + cache read + cache write |
| `assistant` line with text and no `tool_use`, then 5 s of quiet | `turn.completed` (derived) |
| `user` line with `tool_result` blocks | `tool.finished` (`ok` = not `is_error`); `files.changed` for successful edit and write tools |
| API error line or compaction marker | `error` (kind `api`, short redacted message) or `compaction` |
| New `subagents/agent-*.meta.json` | `agent.started` with parent = root agent, name = `agentType`, role = `description`, `spawnedByCallId` = `toolUseId` |
| Parent's `tool_result` for that `toolUseId` | `agent.finished` |

Two format facts drive the design. One API response is written as several lines, one per content block, each carrying a copy of the same usage; keying usage by `message.id` with the newest value winning counts it once ([details](https://dev.to/tznthou/parsing-claude-codes-jsonl-patterns-for-a-schema-that-keeps-moving-2dcj)). Transcript lines keep `stop_reason: null`, so the end of a turn cannot be read from the file ([issue](https://github.com/anthropics/claude-code/issues/27361)); without hooks it is derived from 5 s of quiet after a final text block, and with the Stop hook (section 15) it is exact.

### 8.4 Codex

**Where.** `$CODEX_HOME` or `~/.codex`, then `sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl`. IDs are codex:\<id from session\_meta>. Discovery lists only today's and yesterday's date folders plus any folder modified since the boundary, which keeps it cheap. `archived_sessions/` is ignored because nothing there is live ([format](https://lin-guanguo.github.io/llm-memory-research/agent-cli/codex-session-file-schema/)).

**Line shape.** `{ timestamp, type, payload }` with `type` one of `session_meta` (id, cwd, `cli_version`, `model_provider`, Git info), `turn_context` (model, cwd, effort), `event_msg` and `response_item`.

| Record | Events emitted |
| --- | --- |
| `session_meta` | `session.started` + root `agent.started` (provider = `model_provider`) |
| `turn_context` | `agent.meta` (model) |
| `event_msg` `task_started` | `turn.started` |
| `event_msg` `user_message`, `agent_message` | message-index entries only |
| `response_item` `function_call` | `tool.started` (`callId` = `call_id`, target from the arguments) |
| `response_item` `function_call_output` | `tool.finished`, matched by `call_id` |
| Plan-update tool call | `tasks.updated` with steps and statuses |
| Patch tool call | `files.changed` with paths read from the patch's file headers only |
| `event_msg` `token_count` | `usage` key `session-total` from `total_token_usage` (cumulative); `context` with used = `last_token_usage.input_tokens` and window = `model_context_window` (exact); `rate_limit` from `rate_limits` primary and secondary (exact) |
| `event_msg` `task_complete`, `turn_aborted` | `turn.completed`; status `idle` (reported) |

Codex counts cached tokens inside `input_tokens` and reasoning inside `output_tokens`, so the adapter stores `input = input_tokens − cached_input_tokens`, `cacheRead = cached_input_tokens`, and `reasoning` as the part of output it is. A `token_count` whose `info` is `null` carries only rate limits. Codex now has subagent hooks; how subagent rollouts are linked on disk is checked in the M5 spike, and until then each rollout shows as its own root session.

**WorkSession baseline.** `total_token_usage` counts the whole Codex session. For each session the adapter keeps a baseline: the last total written before the boundary (when it skips old lines it still reads `token_count` lines for this one number), or, if none was read, the first total seen minus that turn's `last_token_usage`. Reported usage is total − baseline, so yesterday's Codex tokens never reappear after Done or a restart.

### 8.5 OpenCode

**Where.** `$OPENCODE_DB` if set, else `opencode*.db` in `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`; on Windows `%LOCALAPPDATA%\opencode`. `opencode.db` is the stable channel; other channels write `opencode-<channel>.db`. The database runs in WAL mode and should always be opened read-only ([location](https://www.skills.sh/dzianisv/opencode-plugins/opencode-session-db), [Windows path](https://docs.rs/crate/gate4agent/0.2.23/source/src/history/opencode.rs)). A path override lives in settings.

**Tables used.** `session` (id, parent\_id, directory, title, version, time\_created, time\_updated), `message` (id, session\_id, time\_created, time\_updated, `data` JSON), `part` (id, message\_id, session\_id, `data` JSON) and `todo`. Child sessions created by the task tool are ordinary `session` rows with `parent_id` set, so the subagent tree comes straight from the data ([schema notes](https://cdn.jsdelivr.net/npm/oh-my-opencode@4.18.2/dist/skills/coding-agent-sessions/references/opencode.md)).

**Incremental reading with overlap.** Keep a watermark = the highest `time_updated` seen. Each poll asks for rows with `time_updated >= watermark − 120 s` and `time_created >= boundary`, ordered, `LIMIT 500`. Rows can commit after their timestamp, so the 2-minute overlap catches them, and event IDs `opencode:<table>:<id>:<time_updated>` make the repeats free. This is the pattern the spec cites from OpenUsage.

Two refinements. Session rows are read whenever they changed since the boundary, even if the session began earlier, because their identity (folder, parent, title) is needed. If the `part` table has no `time_updated` column, the reader re-reads the parts of every message that changed in this poll or is still in progress.

| Row | Events emitted |
| --- | --- |
| `session` with no `parent_id` | `session.started` + root `agent.started` |
| `session` with `parent_id` | `agent.started` with parent `opencode:<parent_id>`; the agent joins the root session's tree |
| `message`, role user | `turn.started`; message-index entry (message ID) |
| `message`, role assistant | `usage` keyed by message ID (tokens input, output, reasoning, cache read/write; `cost` as reported; created and completed times); `context` (derived); `turn.completed` when `time.completed` is set; `error` if the message holds one |
| `part` of type tool, state running | `tool.started` |
| `part` of type tool, state completed or error | `tool.finished` with duration from the part's own times |
| `part` of type patch or edit-tool input | `files.changed` (paths only) |
| `todo` rows of a changed session | `tasks.updated` |

Whether OpenCode's `output` already includes `reasoning`, and whether `input` already excludes cache, must be confirmed per provider against fixtures in M5 before the totals are called exact. OpenCode's own `cost` is its estimate, so it is shown as “reported by OpenCode, estimated”. The live server API is not used in V1: it needs a running `opencode serve` on a port we cannot discover, and the database already holds everything.

### 8.6 Custom ingest for any other tool

Any tool or script can post events to `POST /api/v1/ingest/events` on the loopback address with `Authorization: Bearer <ingest token>` (shown on the computer's setup page and kept in ingest.token in the data folder). The body is `{ "events": [...] }`, at most 500 events and 256 KB, validated with zod. Allowed kinds: session, agent, turn, tool, usage, tasks, review and error events; event IDs get the prefix `custom:`. An event's agentId may name any existing agent, such as one read from Codex, or a new custom agent. This is also how an orchestration script reports what no log contains, such as “Codex rejected task 12, reason: missing token refresh”. No plugin code ever runs inside the host.

```bash
curl -s http://127.0.0.1:4777/api/v1/ingest/events \
  -H "Authorization: Bearer $AICD_INGEST_TOKEN" -H "Content-Type: application/json" \
  -d '{"events":[{"id":"rev-12","kind":"review","tool":"custom","ts":1764021004200,
       "sessionId":null,"agentId":"codex:019add38","data":{"outcome":"rejected","taskId":"12",
       "reason":"missing token refresh"}}]}'
```

### 8.7 Demo source

The demo source emits normalized events from scripted scenarios with a seeded random generator, so screenshots are repeatable. Scenarios: `solo` (one Codex session), `founder` (Claude orchestrating, Codex reviewing, eight OpenCode workers in eight worktrees, one review rejection and a reassignment), and `swarm` (20 mixed agents with bursts up to 100 events per second). Turning demo mode on pauses every real adapter, and every screen shows a “Demo data” badge. Done works exactly as with real data.

### 8.8 What each tool exposes

| Capability | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- |
| Sessions and projects | yes | yes | yes |
| Subagents | yes, from `subagents/` files | checked in M5 | yes, from `parent_id` |
| Working or idle | derived; reported with hooks | reported (`task_started`, `task_complete`) | derived from message and tool state |
| Needs attention | with hooks only | no in V1 | yes, with the plugin (on by default) |
| Tool calls | yes | yes | yes |
| Tokens | exact per response | exact, cumulative per session | exact per message |
| Context used | derived | derived | derived |
| Context window | estimated (model catalog) | exact | estimated (model catalog) |
| Cost | estimated (price table) | estimated (price table) | estimated (reported by OpenCode) |
| Rate limits | unavailable | exact (used %, reset time) | unavailable |
| Task list | yes | yes | yes |
| File changes | yes | yes | yes |
| Chat on demand | yes | yes | yes |
| Response speed | derived | derived | derived |

This table is generated into `docs/capabilities.md` from each adapter's `capabilities` object, so the docs and the Sources screen cannot drift apart.

### 8.9 When a tool changes its format

- Parsers read fields by presence; unknown record types are counted, not errors.
- If more than 5% of the last 200 records fail to parse, or a field a metric depends on disappears, the source turns `degraded: format changed (version X)` and stops deriving the affected metrics. The UI then shows “not available” for them instead of wrong numbers.
- Fixtures are kept per tested tool version under `test/fixtures/<tool>/<version>/`. Supporting a new version means adding its fixture and making the golden tests pass.
- DeepSeek Harness and other tools come later as new adapters or through the ingest endpoint, after their formats are verified on a real install.

## 9. Metrics and honesty rules

**Each metric has one formula, one quality label and a rule for when it is not shown.** The tablet never computes a metric; it only formats what the host sends.

| Metric | Formula | Quality | Not shown, or shown as “not available”, when |
| --- | --- | --- | --- |
| Tokens by type | Sum over usage keys of the newest snapshot: input, cache read, cache write, output (reasoning shown as part of output) | Weakest quality of its parts, usually exact | The tool reports no usage |
| Tokens processed (headline) | input + cache read + cache write + output; tap shows the split | Same as above | Same as above |
| Output rate | Output-token increases landing per 5 s bucket, as a 30 s trailing average | Derived | The source has no usage capability; a real zero is shown as 0 |
| Response speed | Output tokens ÷ (finished − started) of the last finished response | Derived, labeled “includes wait time” | Either time is missing |
| Context used | Prompt-side tokens of the last request: input + cache read + cache write | Derived | No usage yet in this WorkSession |
| Context window | Reported by the tool (Codex), else the model catalog | Exact or estimated | Model not in the catalog |
| Context percent | used ÷ window × 100 | Weakest of the two | Either part is null. Never computed from cumulative session tokens |
| Cost | Tokens of each type × that type's price in `pricing.json`, or the tool's own reported cost | Always estimated, labeled “API-equivalent” with the price table's date | Model has no price entry |
| Rate limit | Tool-reported used percent and reset time (Codex) | Exact; stale after 15 min without update | Tool does not report it |
| Turn and tool duration | End time − start time of the same turn or call ID | Derived | One end is missing |
| Agents by status | Count of agents per status | Exact count of statuses whose own provenance is shown | Never hidden |
| Task progress | “3 of 5 done” from the agent's own task list | Reported | The agent has no task list. No percentage bar, no ETA |
| Lines added and removed | Git numstat of the worktree | Exact for the worktree | Not a Git repo. Never split per agent when agents share a worktree |

Rules that apply everywhere:

- **Cost is an estimate, always.** Subscription users do not pay per token, so the label reads “API-equivalent estimate, prices as of \<date>”. A setting hides cost entirely. `pricing.json` holds per-model prices per million tokens for each token type and an `asOf` date; models are matched by ID with the date suffix removed; the user can override any entry. The table ships empty of guesses: a model without an entry shows “price unknown”.
- **Zero is a measurement.** A source that reports usage and saw no tokens in the window shows 0. A source that cannot report usage shows “not available”.
- **The rate chart is honest about its shape.** Logs record usage once per response, so tokens land in steps rather than as a smooth stream. The chart says “30 s average from logged usage”, never “live streaming speed”.
- **Quality is visible on every number.** Exact numbers carry no mark. Derived numbers get a dotted underline; estimated numbers a `~` prefix and an “est.” chip; stale numbers are dimmed with their age; unavailable shows “—”. Tapping any number opens a small card with its value, quality, basis, time and source tool.

## 10. Agent health, alerts, Git and worktrees

**Alerts are few, explained and raised only from evidence the dashboard can show.** Quiet is never called stuck, and a stopped process is never called finished.

### 10.1 Alert rules

| Rule | Severity | Raised when | Cleared when | Provenance |
| --- | --- | --- | --- | --- |
| `possibly_stalled` | warning | Active status and no event for longer than the threshold (5 min working, 15 min running a tool) | Any new event for that agent | derived |
| `needs_attention` | warning | Hook reports a permission prompt, a permission request or a question for the user | The agent's next event | reported |
| `turn_failed` | warning | Hook reports a turn that ended on an API error | The next turn starts | reported |
| `context_high` | warning | Context percent at or above 85% and both parts known | Below 80%, or a compaction | derived or estimated |
| `rate_limit_high` | warning | A reported rate-limit window at or above 90% used | Below 85%, or its reset time passes | exact |
| `review_rejected` | warning | A `review` event with outcome `rejected` | Acknowledged | reported (ingest) |
| `repeated_errors` | critical | 3 or more errors for one agent within 5 min | 10 min without errors | reported |
| `source_down` | critical | A source in `error` for more than 60 s | Source back to `ok` | derived |

- One alert per rule and scope at a time; raising it again only updates its time.
- Info-level facts (task completed, subagent started, review passed, reconnect) are timeline rows, not alerts. The bell counts only active, unacknowledged warnings and criticals.
- Every threshold and every rule's on or off state is a setting. Sound is off by default.
- Alert messages state the evidence: “No activity for 12 min while running `npm test`”, not “Agent stuck”.

### 10.2 Projects and worktrees

The first time a session's `cwd` is seen, the Git monitor runs one command and caches the answer per folder:

```bash
git -C <cwd> rev-parse --show-toplevel --git-common-dir
```

- The first line is the worktree root. The common directory identifies the repository, so every linked worktree of one repo maps to the same project, named after the main repo folder (renameable in settings).
- If the folder is not in a Git repo, the project is the folder itself and Git features are hidden for it.
- `git worktree list --porcelain` runs when a project is first seen and then every 60 s while it has active agents.

### 10.3 Worktree status, read-only and throttled

For each worktree that has an active agent, the monitor runs:

```bash
git -C <worktree> status --porcelain=v2 --branch --untracked-files=normal
git -C <worktree> diff --numstat HEAD
```

From these it fills branch, dirty, changed files, untracked files, insertions and deletions. Binary files count as changed with 0 lines.

- **Never writes.** Every call uses `execFile` without a shell and sets `GIT_OPTIONAL_LOCKS=0`, so `git status` does not refresh the index file, plus `GIT_TERMINAL_PROMPT=0` and `LC_ALL=C`. No commit, checkout, fetch, stash or gc ever runs.
- **Throttled.** At most one refresh per worktree every 5 s, triggered by a `files.changed` or tool event inside it, plus one every 30 s while an agent there is active. At most 2 Git processes at once, each with a 3 s timeout. A worktree whose status takes more than 1 s backs off to every 30 s.
- **Honest attribution.** `Worktree.agentIds` lists the agents whose `cwd` is inside it. When several agents share one worktree, the card says “changed in this worktree” and does not split lines between them.
- **Tested.** An integration test runs 100 status cycles on a fixture repo and asserts that nothing under `.git` changed, including the index file's modification time.

### 10.4 Hardware monitor, on by default

**Everything the operating system shows to a normal user is shown; anything it hides is marked unavailable, never guessed.** No new libraries: Node's own `os` and `fs` APIs, `/proc` and `/sys` files, and at most one long-lived helper process per tool (never one process per sample).

| Metric | Windows | macOS | Linux |
| --- | --- | --- | --- |
| CPU % total and per core, RAM | `os` module | `os` module | `os` module |
| Disk used and free on project drives | `fs.statfs` | `fs.statfs` | `fs.statfs` |
| Network up and down | long-lived `typeperf` | `netstat -ib` every 5 s | `/proc/net/dev` |
| NVIDIA GPU %, VRAM, temperature, power | one `nvidia-smi` query loop (`-l 5`) | — | one `nvidia-smi` query loop |
| Apple GPU % | — | `ioreg` accelerator statistics | — |
| AMD and Intel GPU % and temperature | unavailable | — | `/sys/class/drm` and `hwmon` |
| CPU temperature | WMI thermal zone every 30 s, if the firmware exposes it to a normal user | unavailable (macOS requires admin rights) | `hwmon` and `thermal_zone` |
| Battery | WMI every 60 s | `pmset` every 60 s | `/sys/class/power_supply` |
| CPU and RAM per coding tool | process list every 10 s, summed per tool | `ps` every 10 s | `/proc` every 10 s |

- Each reader is probed once at startup; what fails is shown as unavailable with the reason, and never retried in a loop.
- Samples run every 2 s for CPU and RAM, every 5 s for the rest, slower where the table says so.
- If a reader's average time passes 200 ms, its interval doubles. M9 measures the monitor's own cost on all three systems.
- Per-agent figures are per tool: one machine's CPU and GPU cannot be truthfully split between agents of the same tool.

## 11. Realtime stream and HTTP API

**One one-way WebSocket carries state to the tablet; every user action is a small JSON HTTP request.** Both go through the same authentication (section 12).

### 11.1 The stream

1. The client opens `/api/v1/stream`.
2. The host authenticates, sends `hello`, then one `snapshot`: the full current state plus the newest 300 timeline rows. Nothing is replayed. Every connect and reconnect simply gets a fresh snapshot.
3. Changes then go out by priority (table below).
4. Every 15 s the host sends `hb`.
5. On Done the host sends `reset`, then a new `snapshot`.
6. When a device is revoked, the host closes its sockets with code `4401`; the client shows the pairing screen.

| Change | Sent |
| --- | --- |
| Critical alerts, agent status changes, reset | Immediately, coalesced within 50 ms |
| Timeline rows and other entity changes | Batched every 500 ms |
| Token totals and rates | Every 1 s |
| Chart series buckets | Every 2 s |
| Hardware samples | Every 2 to 5 s |
| Unchanged data | Never resent |

These are starting values, tuned with real measurements in M9.

Client rules, all in `net/stream.ts`:

- Apply messages in order. Ignore a patch whose `seq` is not newer than the last one applied.
- If `hello` shows a different `workSession.id` or `bootId`, clear everything and apply the snapshot.
- Merge the snapshot's rows with the rows already held, by `seq`. If the newest held row is older than the oldest row in the snapshot, show “Some events from this period are unavailable” at that point. The client works this out itself; the protocol has no replay.
- If no message arrives for 35 s, close and reconnect. Reconnect after 0.5, 1, 2, 4, 8, then every 15 s, with random jitter, and at once when the page becomes visible again. Show “Reconnecting…” after 3 s without a connection.

Backpressure is handled on the host: before each send it checks the socket's `bufferedAmount`. Above 1 MB the client is marked behind and skipped; once the buffer falls below 64 KB it gets a fresh snapshot. A slow tablet therefore sees a jump, never an unbounded queue. WebSocket compression stays off: LAN bandwidth is plentiful and CPU is not.

### 11.2 HTTP routes

| Method | Path | Allowed for | Purpose |
| --- | --- | --- | --- |
| GET | `/api/v1/health` | anyone | `{ ok, version }` only |
| GET | `/api/v1/snapshot` | owner, device | Same as the stream snapshot, for debugging |
| GET | `/api/v1/timeline?before=&limit=` | owner, device | Older rows from the ring |
| GET | `/api/v1/agents/:id/messages?before=&limit=` | owner; device only over HTTPS; only if content viewing is on | Chat Inspector (section 14) |
| GET | `/api/v1/sources` | owner, device | Detection, capabilities, diagnostics counters |
| POST | `/api/v1/sources/:tool/rescan` | owner, device | Force a sweep |
| GET, PATCH | `/api/v1/settings` | owner (all keys); device (display keys only) | Layout, thresholds, alert switches |
| POST | `/api/v1/work-session/end` | owner, device | Done (section 13) |
| POST, DELETE | `/api/v1/notes`, `/api/v1/notes/:id` | owner, device | Notes and bookmarks |
| POST | `/api/v1/alerts/:id/ack` | owner, device | Acknowledge an alert |
| POST | `/api/v1/pairing/start` | owner | New QR and 6-digit code |
| POST | `/api/v1/pairing/complete` | anyone on the LAN, rate-limited | Redeem a code, receive the device cookie |
| GET, DELETE | `/api/v1/devices`, `/api/v1/devices/:id` | owner; a device may delete itself | List and revoke devices |
| POST | `/api/v1/network` | owner | LAN on or off, interface, secure mode |
| GET | `/ca.crt` | anyone on the LAN while secure setup is open | The local CA certificate (public data) |
| GET, POST | `/api/v1/hooks/claude-code/preview`, `/install`, `/uninstall` | owner | Section 15 |
| POST | `/api/v1/ingest/events`, `/api/v1/ingest/hook` | loopback with ingest token | Custom events and hook events |
| POST | `/api/v1/demo` | owner | Start or stop a demo scenario |
| POST | `/api/v1/host/quit` | owner | Stop the host |

- **Router.** `router.ts` is a list of `{ method, path, access, handler }` with `:param` segments. `access` is one of `public`, `owner`, `device`, `ingest`; the router checks it before calling the handler. About 60 lines.
- **Bodies.** JSON only, at most 64 KB (ingest 256 KB), validated with zod. Errors are `{ "error": { "code", "message" } }` with a matching HTTP status.
- **Caching.** Every `/api` response sends `Cache-Control: no-store`. Hashed dashboard assets are `immutable` for a year; `index.html` is `no-cache`.
- **Statics.** `static.ts` serves the built dashboard from disk, or from the executable's embedded assets in the single-file build, with correct content types and security headers (section 12).

## 12. Security and pairing

**The host trusts the computer's own user and nothing else.** Loopback requests act as the owner; LAN requests must carry a paired device's token; anything that increases exposure can only be done on the computer.

### 12.1 Listeners

- **Loopback** `127.0.0.1:4777`, always on. This is where the computer's browser opens the setup page.
- **LAN HTTP** `<chosen LAN IP>:4777`, off until the user clicks Connect a device; the host then picks the private IPv4 address of the active network itself, changeable in Settings. Never `0.0.0.0`. A non-private address gets a warning.
- **LAN HTTPS** `<chosen LAN IP>:4778`, only in secure mode (12.4).
- Every 30 s the host checks that the chosen address still exists. If DHCP moved it, the LAN listeners stop and the setup page asks the user to pick again.
- On Windows the first LAN listen triggers the system firewall prompt; the setup page tells the user to allow private networks only.

### 12.2 Who is calling

| Access | Condition | May do |
| --- | --- | --- |
| owner | TCP peer is `127.0.0.1` or `::1` and the `Host` header is the loopback address and port | Everything, including what raises exposure: LAN on, pairing, content viewing, secure mode, hooks, demo, quit |
| device | Arrived on a LAN listener with a valid device cookie and the `Host` header of that listener | Viewing, layout, thresholds, notes, acknowledgements, Done, revoking itself |
| ingest | Loopback with `Authorization: Bearer <ingest token>` | Only the two ingest routes; cookies are ignored |
| public | Anyone who reaches a listener | The app shell, `health`, the pairing page and `pairing/complete`, `ca.crt` during secure setup |

Checks on every request, in `auth.ts`:

- **Host allowlist.** The `Host` header must be one of the addresses the host listens on, with its port. This blocks DNS-rebinding attacks from websites open in the computer's browser.
- **Origin check.** Every POST, PATCH, DELETE and WebSocket upgrade must carry an `Origin` equal to the scheme, address and port it arrived on.
- **JSON only.** State-changing requests must be `Content-Type: application/json`. That forces a CORS preflight for cross-site attempts, and the host never answers preflights or sends CORS headers.
- **Tokens in constant time.** Device and ingest tokens are 32 random bytes. Device tokens are stored only as SHA-256 hashes; the ingest token sits in ingest.token with owner-only permissions because the hook command must read it, and it is accepted only on loopback. Comparisons use `crypto.timingSafeEqual`.

### 12.3 Pairing a tablet

1. On the computer: Setup → Connect a tablet. The host makes two one-time codes valid for 120 s: a long one (32 random bytes) for the QR and a 6-digit one for typing. Only their hashes are kept, in memory.
2. The page shows a QR for `http://<lan-ip>:4777/#/pair?c=<long code>`. The code sits after `#`, so the browser never sends it to the server or into any log. The short address and the 6 digits are shown beside it.
3. The tablet opens the link. The pair view reads the code (or the user types the 6 digits), prefills a device name, and posts `/api/v1/pairing/complete`.
4. The host checks hash, expiry and single use. Limits: 5 attempts per minute per address and 20 overall; after 5 failures all open codes are cancelled.
5. On success it creates a device token, stores `{ id, name, tokenHash, createdAt, lastSeenAt }` in `settings.json`, and sets `aicd_device=<token>; HttpOnly; SameSite=Strict; Path=/; Max-Age=34560000` (plus `Secure` over HTTPS). The token never appears in a response body.
6. The computer's setup page shows “Galaxy Tab paired” with a Revoke button. Revoking deletes the entry, and the gateway closes that device's sockets at once.

### 12.4 Secure mode: HTTPS on the LAN

Pairing proves who the tablet is but does not encrypt anything. On plain HTTP, others on the same Wi-Fi could read the traffic, so the HTTP baseline carries metadata only and shows “Wi-Fi traffic is not encrypted; conversation content is off”. Secure mode removes that limit:

1. On the computer, the host creates once a local certificate authority: ECDSA P-256, `CA:true`, path length 0, named “AI-Controller Dashboard local CA (\<computer name>)”, valid 10 years, key stored in `tls/` with owner-only permissions. If testing on the tablet shows Chrome honors it, the CA also carries a name constraint limited to private addresses.
2. It issues a server certificate from that CA for the chosen LAN IP, `127.0.0.1`, `localhost` and `<computer name>.local`, server-auth only, valid 397 days. It is re-issued automatically 30 days before expiry or when the IP changes; the tablet keeps trusting it because the CA stays the same.
3. On the tablet, the user opens the secure-setup page over HTTP, downloads `ca.crt`, and installs it under Settings → Security → Encryption & credentials → Install a certificate → CA certificate. Chrome on Android trusts user-installed CA certificates ([example](https://forum.mattermost.com/t/mattermost-android-app-cannot-access-self-hosted-self-signed-server/19119)).
4. The tablet pairs again at `https://<lan-ip>:4778/#/pair`, receiving a `Secure` cookie. From then on the HTTP LAN listener serves only the secure-setup page, `ca.crt` and redirects.
5. Turning secure mode off deletes the CA and its key, and the page reminds the user to remove the certificate from the tablet.

An HTTPS origin with a trusted certificate is also a secure context, which is what installing the dashboard as an app requires ([MDN](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)); it ships in V1 as the installed full-screen app (section 16.0).

**Decision, confirmed:** secure mode, with its one-time certificate install on the tablet, ships in V1 as the way to read chats over Wi-Fi. A simpler setup can replace it in a later version.

### 12.5 Browser hardening

Every response carries:

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

- `connect-src 'self'` also stops the dashboard from ever calling anything but its own host.
- `style-src 'unsafe-inline'` is needed for the inline styles React and uPlot set; scripts stay strict.
- Conversation and tool text is rendered as plain text with line breaks: no Markdown-to-HTML and no `dangerouslySetInnerHTML` anywhere (a lint rule enforces it). The host strips terminal escape codes before sending text.

### 12.6 Threat model

| Threat | What stops it |
| --- | --- |
| Another device on the Wi-Fi opens the dashboard | No cookie means 401; pairing needs a code shown only on the computer's screen |
| Someone listens to Wi-Fi traffic | Metadata only over HTTP, with a warning; content only over HTTPS |
| A website in the computer's browser attacks the loopback API | Host allowlist, Origin check, JSON-only requests, no CORS |
| A lost or stolen tablet | Revoke it on the computer; its token is useless off the LAN |
| Guessing pairing codes | 120 s lifetime, single use, rate limits, cancellation after 5 failures |
| Hostile text inside a transcript | Plain-text rendering, strict CSP, escape codes stripped |
| A malicious program already on the computer | Out of scope: it can read the same files directly. Stated in `docs/security.md` |

## 13. WorkSession lifecycle and “Done working for today”

**Done is one synchronous function on the host: close, clear, move the boundary, broadcast, verify.** Nothing from the old WorkSession can come back, because every reader now starts at the new boundary and the pipeline rejects anything older.

### 13.1 What a WorkSession is

- A WorkSession starts automatically on first run and right after every Done. Its ID and start time (the boundary) live in `current-session.json` together with the user's notes.
- It is independent of the coding tools' own sessions: agents may start, finish or keep running across it.
- It keeps running while tablets are disconnected, and it survives host restarts: same ID, same boundary, state rebuilt from the sources.

**First run fills the screen at once.** The first WorkSession starts at local midnight of the install day, so today's sessions, tokens and conversations appear immediately. Sessions active in the last 2 hours are listed straight away from their first line, even before they write again. Every later WorkSession starts at the moment of Done.

### 13.2 The confirmation

The **Done working for today** button sits at the right of the bottom bar. Tapping it opens a dialog with the spec's wording:

> End this monitoring session and delete its collected prompts, responses, timeline details, temporary notes and session data? Original coding-tool histories, source code, and Git worktrees will not be touched.

Below it, one line lists what survives: settings, paired devices, layout, and anonymous daily totals only if “Keep daily totals” is on. Buttons: **Cancel** and **Delete and reset**. The request is `POST /api/v1/work-session/end` with `{ "workSessionId": "<current id>", "confirm": "delete" }`. If the ID is no longer current, the host answers 409 and the tablet simply refreshes: another device already pressed Done.

### 13.3 The sequence on the host

Steps 1 to 7 run in one function call with no `await`, so no event can be ingested in between.

1. **Check** that the ID is the current one and `confirm` is `"delete"`.
2. **Keep totals, if enabled.** Compute anonymous totals from the ledger (date, duration, tokens by tool and model, estimated cost, number of agents; no names, paths or text) and append one line to `history.jsonl`.
3. **Bump the epoch.** Every file read or query already in flight will be discarded when it returns.
4. **Move every reader to now.** Each adapter's `resetToNow()` sets JSONL offsets to the last known file sizes, sets the OpenCode watermark to now, records new token baselines for running totals, and clears message indexes, open tool calls and quiet timers. Bytes written just before Done may still be read once; their timestamps are older than the new boundary, so the pipeline drops them.
5. **Clear all state:** entities, dirty sets, usage ledger, series, ring, dedupe set, alerts, notes, cached Git results.
6. **Start the new WorkSession:** new random ID, `startedAt = now`. Write `current-session.json` atomically (temporary file, flush, rename), which also removes the old notes.
7. **Broadcast** `reset` to every connected tablet, followed by the new empty snapshot.
8. **Verify and answer.** Check that every store, ledger, ring and index is empty and that `current-session.json` holds the new ID and no notes. Answer `{ ok: true, workSession, checks }`, or `{ ok: false, failed }`. The tablet shows “Session deleted” only after `ok: true`, never optimistically.

### 13.4 On the tablet

On `reset`, the dashboard clears its store: entities, rows, series, the open agent drawer and any chat text, which only ever lived in component state. It forgets `bootId` and `seq`, shows “Ready for a new session”, and applies the new snapshot. The dashboard keeps no data in `localStorage`, IndexedDB or the service worker's cache, which holds only the app's own static files; only UI preferences such as privacy mode and the last view are stored.

A tablet that was offline during Done sees a different `workSession.id` in `hello` when it returns and clears everything before drawing. Until then, what it already displayed stays in that browser's memory; the dialog says so. Paired devices survive Done on purpose (spec 14.5), but nothing a device held is valid afterwards: chat cursors and timeline paging cursors carry the WorkSession ID, and old ones get `410 Gone`.

### 13.5 Why nothing can come back

| Situation | What happens |
| --- | --- |
| A line written before Done is read after it | Its timestamp is older than the boundary: dropped |
| A file read was in flight during Done | Its epoch is old: dropped |
| A hook call from before Done arrives late | It carries the hook's own time: dropped |
| The host restarts right after Done | `current-session.json` has the new boundary; readers skip everything older |
| A tablet resumes with an old cursor | Different WorkSession: full clear, fresh snapshot |
| A chat request uses an old cursor | `410 Gone` |
| The tools' own files still hold yesterday's prompts | Never re-imported: they are older than the boundary |

### 13.6 What Done cannot delete

The tools' own transcripts and databases, source code and worktrees, copies of RAM in the operating system's swap or on SSD blocks, a disconnected tablet's open page, and screenshots. `docs/privacy-and-deletion.md` and the dialog both say this plainly. The design minimizes the problem instead: the host never writes prompt or response text anywhere, so there is no content file of ours to erase.

## 14. Privacy and data on disk

**The host writes a handful of small files, and none of them can hold a prompt, a response, tool output, file contents or a secret.** Conversation text is only ever read on demand, sent once and forgotten.

### 14.1 Every file the host writes

| File in the data folder | Spec data class | Contents | Lifetime |
| --- | --- | --- | --- |
| `settings.json` | A, settings | Layout, thresholds, source path overrides, LAN and secure-mode flags, paired devices (name and token hash), hook install records | Until uninstall |
| `current-session.json` | C, session | WorkSession ID, start time, notes | Replaced at every Done |
| `history.jsonl` | D, aggregates | On by default, can be switched off. One line per closed WorkSession: date, duration, tokens by tool and model, estimated cost, agent count | Until “Delete history” |
| `logs/host.log` | E, diagnostics | Redacted errors, source state changes, tool versions; home paths shortened to `~` | Rotated at 1 MB, 3 files kept |
| `ingest.token` | — | The loopback ingest token, owner-only permissions | Until rotated or uninstall |
| `host.lock` | — | Process ID and port | While the host runs |
| `tls/` | — | Local CA and server certificate with keys, secure mode only | Until secure mode is turned off |
| `hooks/backups/` | — | Copies of a tool's config file taken before a hook install | Until uninstall |

Never written anywhere: prompts, responses, tool output, file contents, diffs, full command lines (only the program name), environment variables, provider credentials. Category B in the spec (“active sensitive content”) therefore has no file at all.

### 14.2 Chat Inspector: content on demand

1. “Show conversation content” is on by default (a pre-checked box on the first screen); any device can turn it off, and only the computer can turn it back on.
2. The tablet asks `GET /api/v1/agents/:id/messages?before=<cursor>&limit=20`. Over the LAN this works only through secure mode (section 12.4).
3. The host looks up the agent's message index: byte offsets in a JSONL file, or message IDs in OpenCode's database, all newer than the boundary.
4. It reads only those bytes or rows and builds cards: typed user text, assistant text, and each tool call as one line (“Used Edit on src/auth/cache.ts”). Tool output appears only as its size until the user taps Expand, which fetches that one item, capped at 16 KB.
5. It redacts the text (14.3), folds each message at 4,000 characters (Expand fetches up to 64 KB), and answers with `Cache-Control: no-store`. Nothing is cached on the host.
6. The tablet keeps the messages only in the Chat Inspector's component state. Closing the panel, a reset or turning on privacy mode drops them.

The inspector always says why something is missing: “earlier messages belong to before this WorkSession”, “content viewing is off on the computer”, “needs secure mode on this network”, or “this tool's files hold no message text”.

### 14.3 Redaction

`redact.ts` runs on everything that leaves the host as text: chat cards, activity labels, task titles, row titles and facts, error messages and log lines.

- **Patterns:** private-key blocks; AWS, GitHub, Slack and Google key formats; `sk-` style API keys; JWTs; `Bearer` headers; credentials inside URLs; and `password`, `secret`, `token` or `api_key` assignments in code or `.env` style. Each match becomes `[redacted:<kind>]`.
- **Clean-up:** terminal escape codes are removed; absolute paths become project-relative or start with `~`.
- **User patterns:** extra regular expressions can be added in settings.
- **Tested** against a corpus of fake secrets that must all be caught and a corpus of ordinary code that must pass mostly unchanged.
- **Defense in depth only.** The first defense is that content is never captured.

### 14.4 Zero outbound network

- The host contains no code that opens a connection, except its own listeners and the hook command's loopback call.
- An integration test runs the host through demo mode, fixture sources, pairing and Done while `net.connect`, `tls.connect`, `http.request`, `https.request`, `dns.lookup` and `fetch` are wrapped to fail on any non-loopback target. Any attempt fails the build.
- In the browser, the CSP's `connect-src 'self'` blocks everything else, and a Playwright test records every request and asserts each one is same-origin.
- There are no update checks. New releases are announced on GitHub and installed by the user.

### 14.5 Privacy mode

The eye button in the top bar masks the screen instantly: agent names become “Agent 1…n”, projects “Project A…”, paths and branches “•••”, task titles and notes are hidden, and the Chat Inspector closes. Numbers and statuses stay. The setting lives only in that browser, so the computer's view is unaffected.

## 15. Optional push hooks

**In V1, hooks exist for Claude Code, plus a small OpenCode plugin, and only to turn two derived signals into exact ones: “needs your attention” and “turn finished”.** They are offered as a pre-checked box on the first screen, with a link to the exact change; unchecking it leaves the dashboard fully working from the transcripts alone. The installer backs up and can undo everything.

### 15.1 What they add

| Claude Code hook event | Becomes | Why it matters |
| --- | --- | --- |
| `Notification` with `permission_prompt`, `elicitation_dialog` or `agent_needs_input` | `agent.status` = `needs_attention` | The transcript cannot tell a permission prompt from a long tool call |
| `PermissionRequest` | `needs_attention`, reason “waiting for permission: \<tool>” | Same |
| `Notification` with `idle_prompt` | `idle` (reported) | Confirms the agent is waiting for the next prompt |
| `Stop` | `turn.completed` (reported) | The transcript never records the end of a turn |
| `StopFailure` | `error` + `turn.completed`, alert `turn_failed` | Turn ended on an API error |
| `SubagentStart`, `SubagentStop` | `agent.started`, `agent.finished` | Exact subagent timing |
| `SessionStart`, `SessionEnd` | `session.started`, `session.ended` | Exact session lifecycle |
| `PreCompact`, `PostCompact` | `compaction` started and finished | Context compaction markers |

`PreToolUse` and `PostToolUse` are deliberately not used: they fire on every tool call, and the transcript already records tool calls. Event names and fields come from the current [Claude Code hooks reference](https://code.claude.com/docs/en/hooks).

### 15.2 The hook entry

Each subscribed event gets one entry in `~/.claude/settings.json`, in exec form so no shell is involved:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [ { "type": "command",
                     "command": "<absolute path to the aicd executable>",
                     "args": ["hook", "claude"],
                     "async": true,
                     "timeout": 5 } ] }
    ]
  }
}
```

For an `npm` install, `command` is the Node binary and `args` starts with the path to the installed CLI script. Two choices here are deliberate:

- **A command, not the built-in `http` hook type.** An HTTP hook that cannot reach a stopped dashboard counts as a hook failure, and failed hooks can surface as error notices in the developer's session. Our command always exits 0, so a stopped dashboard is invisible to the developer.
- **`async: true`.** The hook runs in the background and never holds up Claude Code.

### 15.3 The hook command: `aicd hook claude`

1. Read stdin, at most 1 MB. Parse it inside `try/catch`.
2. Keep only these fields: `hook_event_name`, `session_id`, `cwd`, `agent_id`, `agent_type`, `notification_type`, `source`, `model`, `tool_name`, plus `ts = Date.now()`. Everything else is dropped, including `prompt`, `tool_input`, `message` and `last_assistant_message`.
3. Read the port from `host.lock` and the token from `ingest.token`. If either is missing, the host is not running: exit 0.
4. POST the filtered JSON to `http://127.0.0.1:<port>/api/v1/ingest/hook` with a 1 s timeout.
5. Print nothing to stdout, ever, because Claude Code reads stdout as hook output. Exit 0 in every case.

The host maps each hook to events with the same IDs the transcript reader uses (`claude-code:<session_id>`, `claude-code:<session_id>/<agent_id>`), so hook and log facts merge through the idempotent reducers.

### 15.4 Install, verify, uninstall

1. **Preview.** The setup page on the computer reads `~/.claude/settings.json` (or treats it as empty if absent; the installer is the only code that opens this file, and only when the user asks) and shows a diff that only adds our entries. If the file does not parse as JSON, the installer stops and explains why; it never rewrites a file it cannot read.
2. **Install** after the user clicks Enable: copy the file to `hooks/backups/claude-settings-<time>.json`, append our entry to each event's list without touching any other entry, keep the file's indentation, write atomically, and record exactly what was added in `settings.json`.
3. **Verify.** Re-read the file to confirm the entries, then run the hook command once with a synthetic payload and check that it reached the host. If real hook events never arrive afterwards, organization policy may block user hooks; the setup page then says “Hooks blocked by policy; using transcripts only.”
4. **Uninstall** (setup page or `aicd uninstall`): back up the file again, remove only the entries recorded at install, drop an event key only if install created it, write atomically. Entries the user added later are untouched.

A hook command that no longer exists makes Claude Code show error notices, so uninstalling the app always runs step 4 first.

### 15.5 Later: Codex and OpenCode

Codex now has its own hooks engine, configured in `~/.codex/hooks.json` or `config.toml`, and new hooks must be trusted by the user through `/hooks` inside Codex ([Codex hooks](https://developers.openai.com/codex/hooks)). V1.1 can reuse the same command and filter, writing to `hooks.json` so `config.toml` is never edited. An OpenCode plugin that forwards permission requests and idle events ships in V1, installed the same way into OpenCode's global plugin folder under the same first-screen box. Codex hooks stay in V1.1: Codex makes the user trust new hooks inside Codex, an extra step, and its logs already report when a turn starts and ends. Both follow the same preview, backup and uninstall rules.

## 16. The tablet dashboard

**The dashboard has two jobs: be understood in two seconds from 60 cm away, and stay smooth on a Galaxy Tab S5e-class tablet.** It holds a copy of the host's state, applies patches and draws; the six mockups set the visual language, and their sample numbers and control buttons are not requirements.

### 16.0 Platforms and full screen

**One React dashboard runs as an installed, full-screen app on Android, iOS, Windows, macOS and Linux: an installable web app (PWA), from the same code, with no app stores.** The host still runs only on the Windows, macOS or Linux computer where the agents run; every other device is a viewer.

| Platform | How the user installs it | Screen | Note |
| --- | --- | --- | --- |
| Android tablet or phone | Chrome at `https://<lan-ip>:4778` → Install app | Full screen, any orientation | Needs the secure-mode certificate (12.4) |
| iPad or iPhone | Safari → Share → Add to Home Screen | Standalone: no browser bars, iOS shows its status bar | Install the certificate profile, then turn on full trust in Settings → General → About → Certificate Trust Settings |
| Windows, the same computer | Chrome or Edge at `http://127.0.0.1:4777` → Install | Own window; full-screen button | Loopback counts as secure, no certificate needed |
| macOS, the same computer | Chrome or Edge → Install, or Safari → Add to Dock | Own window; full-screen button | Same as Windows |
| Another Windows, Mac or Linux computer | Over HTTPS like the tablet | Same | Needs the certificate |

What this adds to the dashboard, all hand-written, no new libraries:

- `manifest.webmanifest`: name “AI-Controller Dashboard”, `display: fullscreen` with `display_override: ["fullscreen", "standalone"]`, background `#080E18`, icons at 192 and 512 px plus a maskable icon.
- A service worker of about 40 lines that caches only the hashed app files, so the app opens instantly. It never caches `/api` responses or any data.
- A full-screen button in the top bar using the Fullscreen API, for browsers that open in a window.
- A “Keep screen on” switch using the Screen Wake Lock API, re-requested when the app becomes visible again; where unsupported, it explains the device setting instead.
- Layout respects the screen's safe areas (`env(safe-area-inset-*)`) for notches and rounded corners, and the orientation is never locked.

Why this route: one codebase, nothing to publish in app stores, and secure mode (already confirmed for V1) is exactly what installation requires. No native wrappers and no separate mobile or desktop apps: if a platform's installed web app ever falls short, the dashboard still runs in that platform's browser.

### 16.1 Shell and navigation

- **Top bar:** app name, project switcher (“All projects” by default), connection dot with its state, counts of working, idle and attention-needing agents, alert bell, privacy eye, settings gear.
- **Bottom bar:** Overview · Performance · Workflow · Timeline, and on the right the outlined **Done working for today** button, as in the mockups.
- **Routes** are hash-based without a router library: `#/overview`, `#/performance`, `#/workflow`, `#/timeline`, `#/agent/<id>`, `#/settings`, `#/pair`, `#/setup` (computer only), `#/secure-setup`.
- **Agent detail** opens as a right-side drawer over the current view on wide screens and full-screen on narrow ones.

**Decision, confirmed: the four tabs of the mockups stay.** Agent detail, chat, task lists, worktree details and event details always open as panels over the current tab, never as a separate page, so the user never loses the overview.

### 16.2 Data layer

- `store.ts` (Zustand) holds `conn`, `workSession`, entity maps keyed by ID, `totals`, `series`, `rows` (capped at 3,000) and `ui` (view, selected agent, project filter, privacy).
- `apply.ts` turns each message into exactly one `set()`. A snapshot replaces everything; a patch replaces only the changed entity objects, so unchanged ones keep their references and their components do not re-render; rows merge by `seq`; series buckets are written in place and a version counter bumps.
- Components subscribe through narrow selectors such as `useAgent(id)`. One agent changing re-renders one row or tile, never the screen.
- When a project filter is active, the view sums the already-deduplicated per-agent totals with the same `rollup()` function the host uses, imported from `contracts`.
- Relative times (“12 s ago”) are updated by one shared 1 s interval writing text nodes through refs, so the clock never triggers React renders.

### 16.3 Layout

- CSS Grid with container queries on the main area, never device detection. Main area 1,100 px or wider: panels 2 × 2 and stat tiles in one row of six. 700 to 1,099 px: two columns, tiles 3 × 2. Below 700 px: one column, tiles 2 × 3.
- The Tab S5e's CSS viewport is expected to be about 1,280 × 800 in landscape and 800 × 1,280 in portrait; M2 confirms this on the device.
- Touch targets are at least 44 px. Every tooltip opens on tap. No horizontal scroll at 400, 600 or 800 px widths.

### 16.4 Screens

**Overview.** Six stat tiles: agents (working, idle, attention), tokens this session, output rate with a sparkline, estimated cost, highest known context percent among active agents, and alerts. Then the four panels, then a strip with the five newest timeline rows and a “Live” dot. An empty slot shows “+ Add panel”.

- A panel shows the agents matching its target. One agent: status chip, current activity, 10-minute rate sparkline, tokens, context meter, cost. Several agents: counts by status in the header, a compact member table (name, worktree chip, status, rate, context, sparkline; virtualized beyond 8 rows) and group totals, like the OpenCode panel in the first mockup.
- The panel menu changes target, renames, moves left or right, or removes the panel. After first detection, the default layout is one panel per detected tool plus “Add panel”.

**Agent detail.** Header with name, tool, model and a status chip whose tap shows its provenance (“derived: no activity for 12 min”). Then a metrics row, the rate chart, current activity with elapsed time, the agent's own task list, its worktree card, its subagents, its recent timeline rows, and an **Open chat** button. There are no pause, stop or restart buttons in V1, whatever the mockups show.

**Chat Inspector.** A read-only panel inside agent detail: compact cards for prompt, response and tool line, each with time and model; “Load older” at the top; long messages folded at 12 lines with Expand; a search box over the loaded messages; and the missing-content messages from section 14.2.

**Performance.** For the current WorkSession: output rate over time, tokens by model and by tool, estimated cost by model, context meters for active agents, rate-limit meters with reset countdowns where a tool reports them, and CPU, RAM and GPU lines when the resource monitor is on. Filter chips for project, tool and model.

**Workflow.** A board with Queued, Working, Reviewing, Blocked and Completed, filled only from explicit statuses (task lists and review events). The agent tree from the actual parent links. A worktree table with branch, agents, files and lines. A dependencies list appears only when review or hand-off events exist; there is no drawn dependency map in V1.

**Timeline.** An events-per-minute histogram for the last hour above a virtualized list (time, tool, agent, category chip, title, quality mark). Filter chips for project, agent, tool, category and severity. Live and Pause: pause freezes the list while new rows keep arriving in the store. Tapping a row expands its facts inline.

**Settings and Setup.** On the tablet: display, layout, alerts, this device, read-only source diagnostics, about. Controls that raise exposure appear disabled with “Change this on your computer”. On the computer, Setup is the first-run wizard: detected tools with paths and versions → panel template (solo, multiple tools, parallel swarm) → connect a tablet → optional secure mode, Claude hooks and conversation content.

Every screen has designed loading, disconnected, empty (“Ready for a new session”), not-found, degraded and demo states.

### 16.5 Design tokens

```css
:root {
  --bg: #080E18; --bg-2: #101722; --panel: #141F30; --panel-2: #1A2538;
  --iris: #9E6AFF; --cyan: #30C9EF; --mint: #41D9A3; --amber: #F5B85C; --coral: #FB6B7C;
  --text: #E8EDF7; --text-2: #9AA6BD; --text-3: #6B7790;
  --outline: rgb(158 106 255 / 0.22);
  --radius: 14px; --radius-sm: 10px; --gap: 16px;
  --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --t-fast: 160ms; --t-med: 220ms;
}
```

- Background, panel and accent colors are the spec's; the three text greys are starting values to tune on the device.
- **Status colors** appear only in status chips, always with an icon and a word: working cyan, running a tool iris, needs attention amber, done mint, failed coral, idle and unknown grey, stale amber at half strength.
- **Tool accents** appear only on panel outlines and chart series: Claude Code warm orange, Codex cyan, OpenCode iris, custom tools slate.
- Numbers use `font-variant-numeric: tabular-nums`. Type scale 11, 12, 14, 16, 20 and 28 px. Panels get a 1 px outline and a soft, static glow in their tool's color, as in the mockups. Charts use gradient area fills, bright colored lines and colored donuts. Only what is expensive on old GPUs is avoided: animated glows, backdrop blur and animated shadows.

### 16.6 Charts

- **Sparkline:** inline SVG polyline of 60 points, about 120 × 28 px, a dot on the last point, gaps where values are null. Re-drawn only when its series version changes.
- **TimeSeries:** a uPlot instance created once per mount. `setData` runs at most once a second, and not at all while the page is hidden or the chart is off-screen (`IntersectionObserver`). Tapping shows the value; dragging scrolls the page and never pans the chart.
- **Bars, Meter, Donut, Histogram:** small SVG components. The context meter marks the 85% threshold.
- Every chart shows its quality mark and has a real “not available” state; none ever shows sample data outside demo mode.

### 16.7 Rules for old tablets

1. At most two data-driven React commits per second (one per patch) and at most one chart update per second.
2. Memoize panel and row components; no inline object props in lists; stable keys.
3. Virtualize any list longer than 30 rows.
4. Animate only `transform` and `opacity`, for 150 to 220 ms; `prefers-reduced-motion` turns animation off.
5. No `backdrop-filter`, animated shadows or animated gradients; static glows and gradient chart fills are fine.
6. Pause charts and the relative-time ticker while `document.hidden`.
7. Budgets checked in CI: initial JavaScript at most 250 KB gzipped; no task over 50 ms in steady state with 20 demo agents on a 4× CPU-throttled profile.

### 16.8 Live, interactive and colorful

**The mockups are the target look: everything moves when data moves, and everything can be tapped.**

- **Live:** numbers count up to their new value in 200 ms when they change; the “Live” dot pulses (an opacity animation, cheap); new timeline rows slide in at the top; sparklines and charts update in place; status chips change color the moment an agent's state changes.
- **Interactive:** every tile, panel row, chart point, donut slice and timeline row is tappable. A tile opens its detail; a donut slice or status count filters the agents list; a timeline row opens the event-details drawer, like the Timeline mockup; agents in a group panel open agent detail.
- **Controls:** time-range chips (Live, 15 min, 1 h, 4 h, whole session), filter dropdowns for agent, event type and tool, search over loaded rows, pause and resume of the live list, and the panel menu.
- **Colorful:** each tool keeps its accent everywhere (panel glow, chart line, icon, timeline chip), and each event category its own chip color, as in the mockups.

Where a mockup shows something the tools cannot provide, V1 shows the honest version instead:

| Mockup element | In V1 |
| --- | --- |
| Task progress ring with a percentage and ETA | A ring filled from the agent's own task list (“3 of 5 done”); no ETA |
| Pause, stop and restart buttons on an agent | Not in V1 (read-only); planned for a later, separately permissioned version |
| Per-agent CPU, RAM and GPU | System-wide resources only; one machine's GPU cannot be split between agents |
| Live Logs with raw terminal lines | The agent's tool activity rows; raw output only through the Chat Inspector over HTTPS |
| Smooth tokens-per-second waves | A 30 s average of logged usage, drawn as a gradient area chart and labeled derived |
| Context percent for every agent | Shown where both used and window are known; “—” otherwise |

## 17. Testing strategy

**Every rule in this document has a test that fails if the rule is broken, and the deletion, privacy and no-network tests run on every commit.** Fixtures are synthetic copies of each tool's real format; no real transcript or source code is ever committed.

### 17.1 Layers

| Layer | Tool | What it covers | When |
| --- | --- | --- | --- |
| Unit | Vitest | Tailer, fs-guard, SQLite reader, parsers, usage ledger, status rules, rows, rollup, redaction, router, auth checks, pairing codes | Every commit |
| Adapter golden tests | Vitest | Fixture file in, normalized events out, compared with a checked-in `.expected.json`; one fixture set per tested tool version | Every commit |
| Integration | Vitest | Host started in-process on a random port with fixture folders: WebSocket, HTTP, pairing, Done, restart, no-network guard, canary | Every commit |
| End to end | Playwright | Built app in demo mode at 1280 × 800, 800 × 1280, 412 × 915, 1440 × 900, and an iPad viewport (820 × 1180) in WebKit for Safari: screenshots of the six screens, overflow, Done, reconnect, privacy mode, same-origin requests | Every commit on Linux, nightly on all three OSes |
| Load | `tests/load` | 20 agents at 100 events/s through the real parsers via `scripts/replay.mjs`: host CPU and memory, write-to-screen latency p50 and p95, queue sizes, behind clients | 15 min nightly, 2 h before a release |
| Device | Checklist | Galaxy Tab S5e or similar: both orientations, QR pairing, chat, privacy, Wi-Fi drop, sleep, Done | Before each release |

### 17.2 The canary test

The fixtures contain unique marker strings inside prompts, responses and tool outputs (for example `CANARY-PROMPT-7f3a`). After a full run (reading, streaming, alerts, Done, restart), the test asserts that no marker appears in any snapshot, patch, row, log, `settings.json`, `current-session.json` or `history.jsonl`. Markers may appear only in an explicit Chat Inspector response. This single test guards rule 3.

### 17.3 The spec's edge cases

| Spec case | Covered by |
| --- | --- |
| T1 incomplete last line, T2 rotation or truncation | `jsonl-tailer.test.ts` |
| T3 credential file beside session files | `fs-guard.test.ts` with a spy on every file open |
| T4 live WAL database, missing or corrupt database | `sqlite-reader.test.ts` |
| T5 row committed after the watermark | `opencode.adapter.test.ts` (overlap window) |
| T6 usage in both chunk and message records | `usage-ledger.test.ts` (snapshot per key); the DeepSeek Harness adapter itself comes later |
| T7 child usage also in parent summaries | `usage-ledger.test.ts` and the adapter golden tests |
| T8 long tool call | `status.test.ts` (15 min threshold for running tools) |
| T9 eight worktrees changing fast | `git-monitor.test.ts` (throttle, concurrency) and the load test |
| T10 existing hooks from other apps | `claude-installer.test.ts` (merge; uninstall keeps siblings and formatting) |
| T11 tablet asleep for 10 min | Integration resume and gap tests; Playwright reconnect test |
| T12 Done while 20 agents emit | Integration test under replayed load |
| T13 old prompts still in source files | Integration test: Done, restart, assert nothing older than the boundary |
| T14 tablet offline during Done | Integration (old cursor gets 410) and Playwright (new WorkSession ID clears the page) |
| T15 100 events/s | Load test |
| T16 network or host failure | Playwright disconnected state; supervisor restart test |
| T17 format change | Per-version golden fixtures; degraded-source test |
| T18 fresh install | No-network test and canary test |
| T19 viewports, contrast, reduced motion | Playwright screenshots and an automated accessibility scan |
| T20 independent agents, no hierarchy | `swarm` demo scenario in Playwright |

### 17.4 What “measured” means

The spec's performance numbers are targets to test, not promises: the core should add little CPU when idle and stay under 150 MB of extra memory with 20 agents. `docs/benchmarks.md` records each run with the machine, OS, versions, duration and raw numbers, comparing monitoring off and on. The README quotes only measured numbers.

## 18. Packaging and distribution

**One build produces two ways to install: `npx ai-controller-dashboard` for developers who already have Node, and a single executable per OS for everyone else, Windows first.** Both contain the same bundled host and the same dashboard files.

### 18.0 From download to a working dashboard

**Five steps, and every feature is on from the first minute.** The user never enters an API key, signs into a provider, edits a file or picks a folder, and the app spends no AI tokens.

1. **Download and open** AI-Controller Dashboard on the computer. The first screen lists the tools it found (Claude Code, Codex, OpenCode) and three pre-checked boxes: *Start with my computer*, *Show conversations on my devices*, and *Instant status for Claude Code and OpenCode*, with a link to the exact settings change. Click **Start**.
2. **Click “Connect a device”.** The host turns on the LAN listener on the active private network, prepares secure mode and shows a QR code.
3. **Scan the QR code** with the tablet.
4. **Approve the certificate.** Android and iOS require the user to do this once, and no app can skip it; on iOS it includes the full-trust switch. The page walks through it.
5. **Tap Install app.** The app opens full screen, already paired, with everything live.

What is on screen from the first minute: every session since midnight with its agents, subagents, tokens, rates, context, cost, rate limits, tasks, worktrees and alerts; conversations, opened with a tap and loaded in well under a second; and the full hardware monitor (section 10.4). From then on the host starts with the computer, the tablet is remembered, and opening the app is the only step.

### 18.1 The build

`npm run build` does four things:

1. Vite builds the dashboard into `apps/dashboard/dist`.
2. esbuild bundles the host and contracts into one ESM file, `dist/aicd.mjs`, targeting Node 26 with only built-in modules left external.
3. The dashboard files are copied into `dist/public` for the npm package.
4. A small script writes `THIRD_PARTY_NOTICES.md` from the licenses of the shipped dependencies.

### 18.2 npm package

Package name `ai-controller-dashboard`, binary `aicd`, `engines.node` at least 24, published files limited to `dist/`. A user runs `npx ai-controller-dashboard`, or installs it globally and runs `aicd`. This is the fastest path for the target user, who almost always has Node installed already.

### 18.3 Single executable

`scripts/build-sea.mjs` runs in CI on Windows, macOS and Linux runners, each building for its own OS:

```json
{
  "main": "dist/aicd.mjs",
  "mainFormat": "module",
  "output": "dist/aicd.exe",
  "disableExperimentalSEAWarning": true,
  "assets": { "public/index.html": "dist/public/index.html", "public/assets/app-<hash>.js": "dist/public/assets/app-<hash>.js" }
}
```

- The script lists every dashboard file into `assets`, then runs `node --build-sea sea-config.json` (available since Node 25.5).
- `static.ts` serves files through `node:sea`'s `getAsset()` when running as an executable, and from disk otherwise.
- **Windows:** a zip with `aicd.exe` and a short README. Unsigned executables trigger SmartScreen; the README explains it, and code signing is a later option.
- **macOS:** ad-hoc signed with `codesign --sign -`. Downloaded unsigned apps are quarantined by Gatekeeper; the README explains how to allow it, and Developer ID signing is a later option.
- **Linux:** a `tar.gz` with the binary.
- Releases are built only by CI from a Git tag and published with SHA-256 checksums.

The single executable has no native addons to ship, because SQLite comes from `node:sqlite` and nothing else is native. That is the main reason `better-sqlite3` is not used.

### 18.4 Autostart, on by default and shown on first run

A toggle in Setup creates or removes one entry, launching `aicd start --no-open`:

- **Windows:** a value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, written with `reg.exe`.
- **macOS:** `~/Library/LaunchAgents/com.ai-controller-dashboard.plist` with `RunAtLoad`.
- **Linux:** `~/.config/autostart/ai-controller-dashboard.desktop`.

### 18.5 Uninstall and updates

`aicd uninstall` removes installed hooks first (section 15.4), then the autostart entry, then, after listing the files and asking, the data folder. It prints where the executable lives, because a running program cannot delete itself on Windows. There is no auto-update and no update check; the About screen shows the version and where releases are published.

## 19. Step-by-step build plan

**Ten milestones, in order; each ends with something running on the real tablet, its tests green and a short report.** The order puts the look and feel on the device by M2 and real data by M4, as the spec asks, and leaves extras until the core is proven.

&#91;embedded content: build plan · 10 milestones, M2 and M4 are the key gates\]

Each milestone closes only when its check passes on the real tablet or the real tool files; hooks and other extras wait until M8.

Every milestone report has the same four parts: what works now, the proof (tests, screenshots, benchmark numbers), what is still unsupported or estimated, and the next step. Nothing unfinished is presented as done.

### M0 — Foundations and spikes (spec Phase 0, Gate 0)

1. Create the repository as in section 5: npm workspaces, strict `tsconfig.base.json`, Biome, Vitest, Playwright, MIT license, and CI running lint, typecheck and tests on Windows, macOS and Linux.
2. Write `packages/contracts` exactly as in section 6, plus the shared `rollup()` function and its tests.
3. **Source spike.** On your machine, record each installed tool's version and the real shape of its files: Claude Code lines and subagent folders, Codex rollout records, OpenCode `PRAGMA table_info` for `session`, `message`, `part` and `todo`. Turn them into synthetic fixtures with canary strings in place of any text. Correct section 8 wherever reality differs.
4. **Tablet spike.** Serve a test page from Node on the LAN; on the Tab S5e record the CSS viewport in both orientations, the browser version, WebSocket behavior across 10 minutes of screen off and on, and the frame rate of a uPlot chart updating once a second.
5. **TLS spike.** Generate a CA and server certificate with `@peculiar/x509`, install the CA on the tablet, and confirm the browser trusts `https://<ip>:4778`, including whether it honors a name constraint.
6. Copy this document to `docs/architecture.md` and start `docs/capabilities.md` from the spike results.

Done when CI is green on three OSes, fixtures for all three tools are committed, and the spike notes are in `docs/`.

### M1 — Host core with the demo source (Phase 1)

1. `work-session.ts`, the pipeline (`ingest`, dedupe set, ring), store, reducers, status rules, usage ledger, series, totals and rows.
2. The demo source with its three scenarios.
3. The loopback listener, router, static files, gateway (`hello`, `snapshot`, `patch`, `reset`, `hb`) and the routes for health, snapshot, timeline, settings, work-session end, notes, alert acknowledgement and demo.
4. The supervisor, the lock file and the `aicd start --demo` command.
5. Tests: pipeline, ledger, status, the Done sequence including in-flight reads, stream resume and gap, and a first canary test.

Done when a WebSocket client receives the `founder` scenario live, Done empties the state and delivers a new empty snapshot, and a restart rebuilds cleanly.

### M2 — Dashboard shell, Overview and design system (Phase 1, Gate 1)

1. The Vite app, `tokens.css`, shell (top bar, bottom bar, hash routes), store, `apply.ts` and `stream.ts` with reconnect.
2. Components: stat tile, panel (single agent and group), status chip, quality badge, sparkline, meter, confirm dialog, skeletons and empty, disconnected and demo states.
3. The Overview screen, the panel menu and the Done flow.
4. **On the real tablet**, using a development-only LAN mode that serves demo data (it skips pairing, so it refuses to start unless demo mode is on): check both orientations on the Android tablet and on an iPad, look for layout jumps, measure long tasks with the `swarm` scenario.
5. Playwright screenshots at the four viewports, the overflow check and the Done and reconnect tests.

Done when the Overview reads well in both orientations on the tablet, stays smooth with 20 demo agents, and the bundle is within budget.

### M3 — LAN pairing and the security baseline (Phase 3, started early)

1. The LAN listener with interface choice and the address-change check.
2. `auth.ts`: Host allowlist, Origin check, JSON-only rule and the four access levels.
3. Pairing: QR and 6-digit codes, rate limits, the device cookie, the device list and revoke (which closes sockets at once).
4. Security headers and CSP, the “not encrypted” banner, and the Setup wizard steps for LAN and pairing.
5. Tests: unauthenticated HTTP and WebSocket refused, wrong Host or Origin refused, code expiry, single use and rate limits, revoke, owner-only routes refused from the LAN, no-network test.

Done when the tablet pairs by QR in under a minute and an unpaired device on the same Wi-Fi gets nothing.

### M4 — Shared readers and the Claude Code adapter (Phase 2, Gate 3)

1. `fs-guard.ts`, `file-scheduler.ts`, `jsonl-tailer.ts`, and the registry with backoff and `source.health`.
2. The Claude Code adapter: discovery, line mapping, subagents from `meta.json`, usage keyed by `message.id`, quiet-period turn ends, message index.
3. `models.json` and `pricing.json`, filled from the providers' official pages with an `asOf` date, and the Sources diagnostics screen.
4. Tests for T1, T2 and T3, golden fixtures, usage dedupe and the canary.

Done when a real Claude Code session with a subagent shows on the tablet with token totals that match an independent count of the transcript, correct statuses, and nothing from before the boundary.

### M5 — Codex and OpenCode adapters (Phase 2, Gate 3)

1. The Codex adapter: rollouts, `token_count`, rate limits, plan and patch tools, and the check of how subagent rollouts are linked.
2. `sqlite-reader.ts` and the OpenCode adapter: schema probe, watermark with overlap, the session tree, messages, parts and todos, and the per-provider token semantics confirmed against fixtures.
3. `docs/capabilities.md` generated from the adapters.
4. A run with eight OpenCode workers in eight worktrees.
5. Tests for T4, T5 and T7, per-version golden fixtures and double-count tests.

Done when your three-tool workflow shows on the tablet with correct per-agent and total tokens, and the capability table matches what the tools really expose.

### M6 — Git, alerts and the remaining screens (Phase 2, Gate 4)

1. The Git monitor: projects, worktrees, read-only status, throttling.
2. The alert rules from section 10.1.
3. Agent detail, Performance, Workflow and Timeline (filters, histogram, virtualized list, expandable rows), and notes.
4. The custom ingest endpoint, including `review` events.
5. Tests: the Git read-only test, T8, T9, alert rules, screenshots of all six screens.

Done when all six screens work with real data and a review rejection posted by a script appears on the Workflow board and timeline.

### M7 — Chat Inspector, secure mode and privacy (Phase 3)

1. Message indexes and `readMessages` for all three adapters, and the messages route with its access rules.
2. `redact.ts` with its two test corpora.
3. The Chat Inspector panel.
4. Secure mode: CA, server certificate, HTTPS listener, secure-setup page, `Secure` cookie, and the HTTP listener reduced to setup only. Then the installable full-screen app (section 16.0), installed and checked on Android, iPad, Windows and macOS.
5. Privacy mode, and the computer-only “Show conversation content” switch.
6. Tests: canary (content only in explicit chat responses), `no-store` headers, HTTPS-only chat for devices, redaction corpora, privacy mode.

Done when, over HTTPS on the tablet, opening an agent shows its messages since the boundary, and over plain HTTP the panel explains why it cannot.

### M8 — Optional extras (Gate 5)

1. Claude Code hooks: preview, install, verify, uninstall, and the `aicd hook claude` command.
2. The resource monitor (CPU and RAM; GPU through `nvidia-smi` when present).
3. Opt-in daily totals with “Delete history”, and the autostart toggle.
4. Tests: T10, the hook command never printing and always exiting 0, and fail-open behavior with the host stopped.

M8 also ships the OpenCode plugin (section 15.5) and the full hardware monitor of section 10.4; both are on by default, like the hooks and conversation viewing.

Done when a permission prompt in Claude Code shows “needs attention” on the tablet within 2 s, and uninstalling leaves `~/.claude/settings.json` as it was apart from our removed entries.

### M9 — Hardening and release (Phase 4, Gates 6 and 7)

1. Load tests (15 minutes in CI, 2 hours by hand) and `docs/benchmarks.md` with real numbers.
2. The device checklist on the tablet in both orientations.
3. Security review: walk the threat model, `npm audit`, license check, and confirm no outbound requests on a fresh machine.
4. Docs: README with real screenshots, install, privacy and deletion, security, capabilities, FAQ, troubleshooting.
5. Builds: npm package and single executables (Windows first, then macOS and Linux) with checksums; tag v1.0.

Done when every item of the spec's section 21 checklist is ticked with evidence.

### Kickoff message for the coding agent

```text
You are building AI-Controller Dashboard. Read docs/architecture.md (this plan) fully, then the
spec. The plan wins where they differ. Work on milestone M0 only. Follow the seven rules in
section 2. Do not add dependencies beyond section 4 without asking. Do not invent telemetry
fields: if a tool's real files differ from section 8, update the plan and tell me. When M0 is
done, stop and report: what works, proof (tests, screenshots), what is unsupported, next step.
```

## 20. Departures from the spec, risks and non-goals

**Eleven deliberate departures make V1 smaller without dropping any accepted feature, and every remaining risk has a named fallback.**

### 20.1 Where this plan departs from the spec

| Spec | This plan | Why |
| --- | --- | --- |
| Prompts and responses captured into a bounded in-memory cache | Read on demand from the tool's own files, never cached | Less data held; Done has no content of ours to erase |
| SQLite for event catch-up and optional aggregate history | No database of our own: state in RAM, rebuilt from sources; opt-in totals as one JSONL line per WorkSession | Fewer moving parts; restarts are lossless by construction |
| RFC 3339 timestamp strings | Unix milliseconds | Smaller payloads, no parsing, same meaning |
| Packages for an adapter SDK and shared UI; adapters at the top level | Three workspaces; adapters inside the host; other tools use the ingest endpoint | No SDK before an outside author needs one; no third-party code runs in the host |
| Fastify or a similar framework | `node:http` and `ws` with a small router | Loopback, LAN and HTTPS listeners share one handler |
| Port upstream code with attribution (Gate 0) | Write small modules ourselves; the seven upstream projects are reading material only | No cross-language porting, no attribution bookkeeping, no inherited flaws such as the token hashing the spec flags in Orbit |
| A separate confirmation credential for the destructive end | Current WorkSession ID, `confirm: "delete"` and the Origin check | Same protection without an extra round trip |
| Today and History periods in Performance | Current WorkSession only; history charts in V1.1 over the opt-in totals file | Scope |
| Optional live APIs (Codex app-server, OpenCode server) | Not used in V1 | Both need a server we would have to launch or find (rule 1); the files carry the same data |
| Dependency map and bottleneck hints | A list of explicit edges, shown only when review or hand-off events exist | No drawn relationships that cannot be observed |
| Installers in V1 | `npx` and single executables; installers later | A single executable is already download-and-run |

### 20.2 Risks

| Risk | Effect | Fallback |
| --- | --- | --- |
| A tool changes its file format | Wrong or missing numbers | Per-version fixtures, `degraded` state, affected metrics turn “not available” |
| Turn ends and attention cannot be read from Claude transcripts | Idle and attention are derived and a few seconds late | Optional hooks (section 15) |
| Codex subagent storage is unverified | Codex subagents appear as separate sessions | M5 spike, then link them |
| OpenCode token meaning varies by provider | Reasoning or cache could be counted twice | Confirm per provider in M5; label estimated until then |
| Installing a CA on Android is awkward | Users skip secure mode and get no chat on the tablet | The metadata dashboard works over HTTP; chat still works on the computer; step-by-step guide |
| The old tablet is too slow for the visuals | Jank | Device check in M2, CI budgets, reduced motion |
| Very large transcripts after a crash | Slow catch-up | Timestamp prefilter, 4 MB per tick, a visible “catching up” state |
| Windows specifics: paths, firewall prompt, `fs.watch`, unsigned executable | Setup friction | Windows CI from M0, guided firewall step, README notes |
| `node:sqlite` is still a release candidate | An API change in a later Node | Isolated in `sqlite-reader.ts`; the executable pins its Node version |

### 20.3 Not in V1

- Controlling agents in any way: no approvals, prompts, stops, model switches or commits.
- Accounts, teams, sharing, cloud hosting, or reaching the dashboard from the internet.
- Any AI inference, summary or classification.
- Screen recording, session replay or stored transcripts.
- Hard-coding the three-layer workflow, a review pipeline or a four-agent limit.

Next in V1.1: Codex hooks and an OpenCode plugin, history charts, a DeepSeek Harness adapter, worktree overlap hints, and a light theme.

## 21. Appendix

### 21.1 Glossary

| Term | Meaning |
| --- | --- |
| WorkSession | The monitoring period the user controls; it ends with Done |
| Boundary | The WorkSession's start time; nothing older is ever read |
| Epoch | A counter bumped at Done; reads that started before it are discarded |
| Source, adapter | The reader for one tool |
| Session | One coding-tool session |
| Agent | A session's main agent, or one of its subagents |
| Quality | `exact`, `derived`, `estimated`, `unavailable` or `stale` |
| Snapshot, patch | The full state, or the changes since the last flush |
| Row | One compact timeline entry |
| Owner, device | A request from the computer itself, or from a paired tablet |
| Secure mode | HTTPS on the LAN through a local certificate authority |

### 21.2 `settings.json` defaults

```json
{
  "version": 1,
  "server": { "port": 4777, "lan": { "enabled": false, "address": null }, "secureMode": false },
  "devices": [],
  "sources": {
    "claude-code": { "enabled": true, "root": null },
    "codex": { "enabled": true, "root": null },
    "opencode": { "enabled": true, "database": null }
  },
  "content": { "showConversation": true, "extraRedactPatterns": [] },
  "layout": { "panels": [
    { "id": "p1", "title": "Claude Code", "target": { "tool": "claude-code", "includeChildren": true } },
    { "id": "p2", "title": "Codex", "target": { "tool": "codex", "includeChildren": true } },
    { "id": "p3", "title": "OpenCode workers", "target": { "tool": "opencode", "includeChildren": true } }
  ] },
  "alerts": { "stalledWorkingMin": 5, "stalledToolMin": 15, "contextWarnPercent": 85,
              "rateLimitWarnPercent": 90, "sound": false, "disabledRules": [] },
  "display": { "showCost": true },
  "retention": { "keepDailyTotals": true },
  "pricing": { "overrides": {} },
  "hooks": { "claudeCode": { "installed": false, "entries": [] } },
  "autostart": true
}
```

### 21.3 `pricing.json` format

Prices are filled from each provider's official price page when a release is built. A model is left out rather than guessed.

```json
{
  "asOf": "YYYY-MM-DD",
  "currency": "USD",
  "unit": "per 1M tokens",
  "models": {
    "<model id without date suffix>": { "input": null, "output": null, "cacheRead": null, "cacheWrite": null }
  }
}
```

### 21.4 Stream messages (synthetic examples)

Agent objects are always sent whole; the one below is shortened.

```json
{ "t": "hello", "protocol": 1, "bootId": "b7c1", "access": "device", "secure": false,
  "workSession": { "id": "ws-2c9e", "startedAt": 1764021000000 }, "serverTime": 1764021004230 }

{ "t": "patch", "data": {
  "seq": 42,
  "upsert": { "agents": [ { "id": "opencode:ses_04", "parentId": "opencode:ses_01",
                            "status": "running_tool", "statusSource": "derived",
                            "activity": "Edit src/llm/cache.rs" } ] },
  "rows": [ { "seq": 42, "ts": 1764021004200, "kind": "tool.finished", "tool": "opencode",
              "agentId": "opencode:ses_04", "sessionId": "opencode:ses_01", "category": "tool",
              "title": "Edit src/llm/cache.rs", "facts": { "duration": "0.56 s", "result": "ok" },
              "severity": "info", "quality": "exact" } ],
  "series": [ { "key": "rate.10m", "t": 1764021000000, "v": 412.5 } ] } }
```

### 21.5 Sources

Checked on Nov 24, 2026. Library versions come from the npm registry (`npm view`) on the same day.

- [Node.js: Evolving the release schedule](https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule) and [Node.js 26 LTS date](https://www.devx.com/coding/nodejs-26-lts-new-features-release-date/)
- [Node.js `node:sqlite` documentation](https://nodejs.org/dist/latest/docs/api/sqlite.html)
- [Node.js single executable applications (v26.13)](https://nodejs.org/download/release/v26.13.0/docs/api/single-executable-applications.html)
- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude session store layout](https://cdn.jsdelivr.net/npm/oh-my-opencode@4.18.2/dist/skills/coding-agent-sessions/references/claude.md) and [Inside the subagent trace file](https://frederick-douglas-pearce.github.io/blog/2026/inside-the-subagent-trace-file/)
- [Parsing Claude Code's JSONL](https://dev.to/tznthou/parsing-claude-codes-jsonl-patterns-for-a-schema-that-keeps-moving-2dcj) and [Claude Code issue 27361](https://github.com/anthropics/claude-code/issues/27361)
- [Codex session file schema](https://lin-guanguo.github.io/llm-memory-research/agent-cli/codex-session-file-schema/) and [Codex hooks](https://developers.openai.com/codex/hooks)
- [OpenCode session database](https://www.skills.sh/dzianisv/opencode-plugins/opencode-session-db), [OpenCode session stores](https://cdn.jsdelivr.net/npm/oh-my-opencode@4.18.2/dist/skills/coding-agent-sessions/references/opencode.md) and [OpenCode on Windows](https://docs.rs/crate/gate4agent/0.2.23/source/src/history/opencode.rs)
- [Chrome on Android trusting user CA certificates](https://forum.mattermost.com/t/mattermost-android-app-cannot-access-self-hosted-self-signed-server/19119)
- [MDN: making PWAs installable](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)
- Optional reading from the spec's audit: [Orbit](https://github.com/xinnaider/orbit), [TokenTelemetry](https://github.com/VasiHemanth/tokentelemetry), [OpenUsage](https://github.com/janekbaraniewski/openusage), [Agent Deck](https://github.com/NVitlam/agent-deck), [CliDeck](https://github.com/rustykuntz/clideck), [AgentTelemetry](https://github.com/uttamdeb/agent-telemetry), [AgentHUD](https://github.com/neochoon/agenthud)
