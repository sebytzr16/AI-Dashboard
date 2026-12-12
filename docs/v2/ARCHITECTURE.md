# AI Dashboard — Architecture (V2)

Status: architecture reference for the V2 worktree. It describes the code that exists in this tree
(`packages/contracts`, `apps/host`, `apps/dashboard`) and calls out the masterplan requirements this
tree does not implement yet: TLS on LAN (section 6), T15 attention notifications and T16 deterministic
workflow (section 4). Names below are taken from the source, not from the mockups.

Product rule: the dashboard is a one-way observer. It does not call an AI provider, run local inference,
send commands or messages to monitored agents, approve or deny anything, or write monitored tool files.
Unknown values stay unknown (`null` with an `unavailable` quality); they are never rendered as `0`.

## 1. System shape

```mermaid
flowchart LR
  subgraph Sources["Read-only local sources"]
    CC["Claude Code JSONL"]
    CX["Codex rollout JSONL"]
    OC["OpenCode SQLite"]
    OT["Gemini / Qwen / Copilot / LM Studio / Cline / Roo / Kilo"]
    GIT["Git worktrees"]
    HW["Host resources"]
    MOCK["MockSource (demo)"]
  end

  subgraph Host["apps/host"]
    DISC["DiscoveryService + TOOL_CATALOG"]
    SUP["IntegrationSupervisor"]
    AD["AdapterRegistry + passive adapters"]
    BUS["EventBus: validate, dedupe, bound, prioritize"]
    ES["EventStore: 256-event ring"]
    PR["Projection: agents, tasks, groups, rollups"]
    MA["MetricAggregator: 1 Hz series"]
    AL["AlertEngine"]
    DG["DiagnosticsService"]
    HUB["RealtimeHub"]
    REST["REST routes"]
    CS["ContentStore: session RAM, loopback only, never appended"]
  end

  subgraph Client["apps/dashboard"]
    NET["apiFetch + stream client"]
    STORE["Zustand store"]
    SEL["selectors"]
    UI["screens, panels, charts"]
  end

  subgraph Data["Host data directory"]
    SET["settings.json"]
    DEV["devices.json"]
    INT["integrations.json"]
    AGG["aggregate-history.sqlite (opt-in)"]
  end

  CC --> AD
  CX --> AD
  OC --> AD
  OT --> AD
  MOCK --> AD
  DISC --> SUP
  SUP --> AD
  AD -->|AdapterEvent| BUS
  GIT --> BUS
  HW --> BUS
  BUS --> ES
  BUS --> PR
  BUS --> MA
  BUS --> AL
  BUS --> DG
  PR --> HUB
  ES --> HUB
  MA --> HUB
  AL --> HUB
  HUB -->|hello, snapshot, event.batch, metric.batch, gap| NET
  REST -->|snapshot, events, metrics, settings| NET
  NET --> STORE
  STORE --> SEL
  SEL --> UI
  PR --> REST
  ES --> REST
  CS -.->|loopback conversation routes: not yet wired| REST
  SET -.-> PR
  DEV -.-> HUB
  INT -.-> SUP
  PR -.->|explicit WorkSession totals| AGG
```

The host is the only state authority. The browser holds a bounded projection; it applies validated
entity patches but does not invent business state.

## 2. Packages and applications

| Path | Role |
| --- | --- |
| `packages/contracts/src/` | Single source of truth: `common.ts` (quality, provenance, `EventSource`, `AgentStatus`), `events.ts` (`AdapterEvent`, `NormalizedEvent`, `EVENT_TYPES`), `entities.ts`, `snapshot.ts` (`DashboardSnapshot`, `MetricSample`, `MetricRollup`), `adapter.ts` (`Adapter`, `AdapterCapabilities`, `getMessageHistory`), `protocol.ts` (`STREAM_PATH`, `ClientMessage`, `ServerMessage`, `StreamCursor`, `StreamGap`), `rest.ts` (`DashboardSettings`, pairing and REST DTOs). No runtime dependencies. |
| `apps/host/src/` | Fastify 5 host. Entry `main.ts`; composition `app.ts`; config/listeners `app/config.ts`, `app/listen.ts`, `network/LanListener.ts`; routes under `app/routes/`; observation under `adapters/`, `discovery/`, `observers/`, `git/`, `hardware/`; state under `events/`, `state/`, `metrics/`, `alerts/`; delivery under `realtime/`; privacy under `privacy/`; persistence under `settings/`, `db/`; auth under `auth/`; diagnostics under `diagnostics/`; demo source under `mock/`. |
| `apps/dashboard/src/` | Vite + React 18 client. Entry `main.tsx`; shell/routing `app/AppShell.tsx`, `app/router.ts`; transport `net/api.ts`, `net/stream.ts`; state `store/index.ts`, `store/projection.ts`, `store/metrics.ts`, `store/selectors.ts`, `store/privacy.ts`; screens `screens/{overview,performance,workflow,timeline,agent,settings,pair}`; charts `components/charts/`; UI primitives `components/ui/`. |
| `scripts/dev.mjs` | Cross-platform dev launcher. `node scripts/dev.mjs demo` sets `AIDASH_MODE=demo`; otherwise live. `AIDASH_SCENARIO` selects `solo`, `founder`, `swarm20` or `unsupported`. |
| `apps/host/test/` | Vitest suites for adapters, core ingestion/state/realtime, auth/settings, observers and the observer-only boundary (`boundary/{routes,ws,outbound}.test.ts`). |
| `apps/dashboard/test/` | Vitest/Testing Library suites for store, screens, charts, pairing, kiosk and layout. |

Workspace names are `@aidash/contracts`, `@aidash/host`, `@aidash/dashboard`. The monorepo requires
Node `>=24.0.0` and is ESM throughout (`"type": "module"`). The host binds `127.0.0.1:4317` by default;
the Vite dev server is fixed to `127.0.0.1:5173` and proxies `/api` (including WebSocket upgrades) to
`http://127.0.0.1:4317` (`apps/dashboard/vite.config.ts`).

## 3. Data flow: source to screen

### 3.1 Source observation

Adapters implement the `Adapter` contract in `packages/contracts/src/adapter.ts`. Built-in passive
adapters are registered by `registerBuiltInAdapters` in `apps/host/src/adapters/registry.ts`:

- `claude-code` — JSONL under `~/.claude/projects` (`adapters/claude-code/`).
- `codex` — rollout JSONL under `~/.codex/sessions` (`adapters/codex/`).
- `opencode` — read-only SQLite through `OpenCodeReader` (`adapters/opencode/`).
- `gemini`, `qwen`, `copilot`, `lmstudio`, `cline`, `roo`, `kilo` — transcript/task-source adapters.

Shared passive machinery lives in `apps/host/src/adapters/shared/`: `pathGuard.ts` (allowlisted,
symlink-aware reads), `incrementalJsonl.ts` (tail, rotation, truncation, partial lines),
`passiveOptions.ts` (`PassiveAdapterOptions` and `createRootGuard`), `pollScheduler.ts`, and
`eventSupport.ts` (event factory, bounded per-session content buffer, usage math).

`DiscoveryService` (`apps/host/src/discovery/DiscoveryService.ts`) probes only locations declared by
`TOOL_CATALOG` (`discovery/catalog.ts`), uses `lstat`, rejects symbolic links for detection, and returns
metadata only. Detect-only entries include `dsh`, `cursor`, `windsurf`, `continue`, `aider`, `amp`,
`zed`, `kiro`, `trae`, `goose`, `crush`, `junie`, `augment`, `openhands`, `factory`, `ollama`, `jan`,
`claude-desktop`, `copilot-chat`. No adapter exists for those, so the UI must show unsupported rather
than fabricate telemetry.

`IntegrationSupervisor` (`apps/host/src/observers/IntegrationSupervisor.ts`) starts one supervised
adapter instance per enabled integration for the active WorkSession, aborts it on disable/session end,
and requests passive reconciliation after an `ingestion.gap`. Enablement is persisted by
`IntegrationEnablement` (`observers/IntegrationEnablement.ts`); disabled integrations are never read.

Additional host-owned observations:

- `GitWatcher` runs read-only `git -C <dir> status --porcelain=v2 --branch`, `git diff --numstat`,
  `git diff --numstat --cached` and `git worktree list --porcelain`, with timeouts, no shell, bounded
  output, `GIT_OPTIONAL_LOCKS=0`, a 5 s minimum interval and at most two concurrent worktrees.
- `ResourceSampler` samples CPU/RAM (and GPU through `nvidia-smi` when present) at a 5 s default
  interval, only when `resourceSampling` is enabled in settings.
- `MockSource` feeds deterministic synthetic `solo`, `founder`, `swarm20` and `unsupported` scenarios
  through the same adapter/event boundary in demo mode.

### 3.2 Normalized envelope

Every observation is an `AdapterEvent` (`packages/contracts/src/events.ts`) carrying:

`eventId`, `schemaVersion`, `workSessionId`, `source` (`integrationId`, `connectionId`,
`sourceSessionId`, `method`), optional `sourceTimestamp`, optional `sourceCursor`, entity ids
(`agentId`, `runtimeSessionId`, `taskId`, `projectId`, `worktreeId`, `parentAgentId`), `type`, `payload`,
`severity`, `quality`, `containsSensitiveContent`, optional `provenance` and `correlationId`.

The host alone assigns `observedTimestamp` and `hostSequence` when the event is admitted. Adapter parser
output never becomes a `NormalizedEvent` directly. Event types are enumerated by `EVENT_TYPES`; the feed
class is defined by `EVENT_FEED_CLASS` (`render` or `ignore`).

### 3.3 Bounded ingestion

`EventBus` (`apps/host/src/events/EventBus.ts`) is the admission boundary:

1. Validate schema version, event type, source, quality, severity and payload shape.
2. Accept only the active WorkSession and an enabled integration.
3. Reject events with `containsSensitiveContent: true`.
4. Deduplicate by `eventId` and by semantic usage key (`usageKey` + `counterEpoch` + entity/source), so
   overlapping hook/log observations are counted once.
5. Fit each event to a 4,096-byte envelope budget. An oversized ordinary event has its payload and
   provenance strings truncated progressively (512 → 128 → 32 → 8 characters) and is kept with a
   truncation note; if it still exceeds 4,096 bytes it is rejected as `too_large` and counted in
   diagnostics. `task.started`, `task.updated` and `task.completed` get one exception: a complete
   `payload.milestones` replacement of at most 36 KiB (≤ 50 entries, each label ≤ 200 characters)
   may ride on top of the 4,096-byte envelope. Milestones are never partially truncated; if the
   array or the remaining envelope exceeds its budget, the whole event is rejected as `too_large`.
6. Classify priority: `critical` (agent lifecycle, task transitions, reviews, health, gaps),
   `normal` (tools, usage, git), `coalescible` (`response.delta`, `metric.context`,
   `process.resource`).
7. Bound the pending queue at 128 events. Critical events may use the whole queue; other classes cannot
   consume the last quarter. When a source is overloaded, up to 256 events per source are retained for
   bounded retry across at most 32 sources; coalescible retries keep only the newest value per key. If
   retry capacity is exhausted, the bus emits an `ingestion.gap` event with reason `retry_capacity`
   instead of pretending delivery succeeded.

Flush runs on a microtask, synchronously delivering each event to `EventStore.append`, `Projection.apply`,
`MetricAggregator.apply`, adapter-health diagnostics, `AlertEngine.evaluate`, and
`IntegrationSupervisor.onCommitted`. This gives acceptance, projection and in-memory retention one
ordering boundary. Overload and rejection counters are exposed at `/api/v1/diagnostics`.

### 3.4 Authoritative state

`EventStore` (`apps/host/src/events/EventStore.ts`) is a fixed 256-event ring for the current
WorkSession. It assigns no sequence itself; it retains the host high-water mark and supports exclusive
cursor paging (`since`). Missing windows return a `gap` with reason `retention`, `session_changed` or
`cursor_ahead`.

`Projection` (`apps/host/src/state/Projection.ts`) maps normalized events into:

- `AgentInstance` values, including parent/child edges, runtime sessions, status, provenance, liveness
  evidence and `effectiveStatus`.
- `Task` values with stage, milestones, owner, dependencies, waiting relationships and review chain.
- `Worktree` values with branch, dirty flag, changed files and diff counts.
- `Project`, `Connection`, `ToolIntegration`, `Alert` and `Note` values.
- `AgentGroup` values built from reported `parentAgentId` edges; a group is named from its parent.
- `MetricRollup` values for agent, group, project, connection and WorkSession scopes.

Caps are deliberate: 256 agents, 512 tasks, 256 worktrees, 128 alerts, 256 notes, 512 samples. A new
agent or task that cannot fit evicts the oldest terminal entity; the count is reported in
`snapshot.capacity.agentsDropped` / `tasksDropped`. Active parents are protected from eviction.

Liveness is separate from last reported status. Log-evidence agents become `stale` after the configured
stall threshold; terminal agents stay terminal. `Projection.tick()` runs at 1 Hz from `RealtimeHub` and
commits a state revision when `effectiveStatus` or rollup freshness changes, so the snapshot can
advance between events without inventing one.

Unknown values never become zero. `measuredNumber` emits `{ value: null, quality: 'unavailable' }` when
the source did not report a value, and labels aged observations `stale`. Rollups explicitly mark
`firstTokenLatencyMs`, `quotaUsedPercent`, `cost` and `retries` unavailable when the source does not
provide them.

### 3.5 Metrics

`MetricAggregator` (`apps/host/src/metrics/MetricAggregator.ts`) consumes `metric.usage` and builds
per-agent 1 Hz buckets (`totalTokens` cumulative, `tokensPerSecond` delta), keeping 1,800 seconds
(30 minutes) of buckets and at most 256 agents. Reads are capped at 120 buckets per agent and 460
samples per read, leaving headroom under the projection's 512-sample cap. WorkSession series are folded
from agent buckets, and provider/model aggregates come from the projection. A cost sample is emitted
only for synthetic demo sources via `metrics/demoPrices.ts` and is labelled `estimated`; no real price
is invented.

`metric.context` becomes an agent context used/max measurement and, when both sides are known, a
derived percentage sample. Context is not summed across a group; `groupAggregate` only reports a group
context when every declared member reports both used and capacity.

### 3.6 Transport and WebSocket protocol

`RealtimeHub` (`apps/host/src/realtime/RealtimeHub.ts`) serves `STREAM_PATH = /api/v1/stream` (WebSocket)
and owns per-peer state. Protocol (from `packages/contracts/src/protocol.ts`):

- Client: `hello { workSessionId, lastHostSequence }`, then `ack { workSessionId, hostSequence }`.
- Server: `hello { schemaVersion, heartbeatMs, workSessionId, throughHostSequence }`,
  `snapshot { snapshot }`, `event.batch { events, state?, workSessionId, throughHostSequence }`,
  `metric.batch { samples, ... }`, `alert`, `adapter.health`, `heartbeat`, `gap`, `reset`,
  `session.closed`, `error`.
- A `hello` is required within 5 s, or the socket is closed.
- A resumable hello replays retained events after the cursor. A gap is sent explicitly, then a fresh
  snapshot at a consistent horizon. A fresh connection always receives a snapshot.
- `event.batch.state` is a `ProjectedStatePatch` with `baseRevision`, `revision`, `asOf`, `capacity`,
  groups/rollups and entity upserts/removals for agents, tasks, alerts, worktrees, connections,
  integrations, projects and notes. A client applies a patch only when its snapshot revision equals
  `baseRevision`; otherwise it requests a fresh snapshot.
- Metric batches use a separate timestamp watermark (`periodEnd > peer.metricWatermark`), so metrics do
  not depend on the event cursor.
- Flush cadence is 300 ms; heartbeat is 25 s; projection freshness ticks at 1 Hz.
- Backpressure is bounded: 16 clients, 15 device clients, 2 clients per device, 128 queued messages per
  peer and 1 MiB buffered on the socket. A slow peer is dropped rather than growing memory. Resetting a
  WorkSession invalidates cursors and sends `reset` or `session.closed`.

REST complements the stream: `GET /api/v1/snapshot`, `/projects`, `/events` (cursor pagination),
`/metrics` (scope/time filtering), `/integrations`, `/settings`, `/pair/devices`,
`/work-sessions/current`, `/conversations/:id`, `/agents/:id/conversation`, `/health`, `/capabilities`,
`/diagnostics`; mutations `POST /api/v1/integrations/connect`, `POST /api/v1/work-sessions/start`,
`POST /api/v1/work-sessions/end` (requires `confirm: 'DELETE'`), `PATCH /api/v1/settings`, and the
pairing routes. All `/api/*` responses are `Cache-Control: no-store`.

### 3.7 Client store and rendering

`apps/dashboard/src/main.tsx` opens the stream only when the current path is not `/pair`, and only when
the host can admit the client: a usable stored token or a loopback hostname. An unpaired LAN tablet is
routed to `/pair` before a socket is attempted (`net/stream.ts`).

`net/stream.ts` maintains one socket per tab. It reads the device token per connection attempt, offers
`aidash.v1` and `token.<token>` as WebSocket subprotocols, sends `hello` with the in-memory cursor,
acknowledges the applied sequence, and reconnects with 500 ms → 30 s jittered backoff. It pauses while
the document is hidden, resumes on `online`/`pageshow`, closes a silent socket after a 60 s watchdog,
and probes `/api/v1/projects` after a suspicious close (1006, 1008, 4401) to distinguish a revoked token
from a network outage. A rejected credential is terminal: it routes to `/pair?reason=unauthorized`
rather than looping forever.

`store/index.ts` applies `snapshot`, `event.batch` including optional `ProjectedStatePatch`,
`metric.batch` and alert messages. The store is bounded to 256 timeline events, 600 samples and 240
series points; `store/projection.ts` applies incremental entity updates only when the patch revision is
contiguous. `store/selectors.ts` derives connection pill, project filtering, panel resolution with
pinned targets and four-second hysteresis, group aggregates and overflow agents. Screens render
`Measured` values through `MeasuredValue.tsx` and its `format.ts` helpers, so unavailable stays a dash
and never becomes zero.

## 4. Observer-only boundary

The boundary is enforced at the runtime edges, not only in the UI:

- No provider SDK, inference client, local model or generic outbound HTTP client exists in the host
  runtime. The host opens listening sockets for loopback and optional LAN; adapters open local source
  files/databases read-only. Host-owned child processes are limited to read-only `git`, platform route
  queries for network categories (`route print -4` / `route -n get default`), and `nvidia-smi` queries.
- File-based adapters use `PathGuard` over their adapter-declared roots (`paths.ts` helpers where
  present); discovery may only probe the matching `TOOL_CATALOG` locations. OpenCode is read through
  read-only SQLite SELECTs. Git is read through the fixed read-only commands above. Monitored tool
  files, configs, prompts and repositories are never written.
- `EventBus` rejects `containsSensitiveContent`. Captured content stays only in bounded in-memory
  adapter-owned `getMessageHistory` buffers; it is never written to SQLite, logs, URLs or
  service-worker caches. The host `ContentStore` is constructed but not fed in this tree (section 7).
- `DiagnosticsService` redacts local paths and credentials from adapter reasons before exposing them.
- The route surface is allowlisted and regression-tested. `apps/host/test/boundary/routes.test.ts`
  asserts exactly the allowed method/path pairs and rejects command/prompt-shaped paths;
  `apps/host/test/boundary/ws.test.ts` covers stream auth and pairing over real sockets;
  `apps/host/test/boundary/outbound.test.ts` runs the `swarm20` demo — `buildApp({ mode: 'demo',
  demoScenario: 'swarm20' })` — with network, child-process and UDP tripwires and asserts zero
  inference-server requests, zero non-loopback network attempts and zero unapproved child processes.

Those tripwires do not cover the live adapters on real sources. `outbound.test.ts` runs the demo
composition, where only `MockSource` feeds events. `ws.test.ts` does start `buildApp({ mode: 'live' })`,
but with no integration enabled: `registerBuiltInAdapters` registers adapters without starting any
reader, there are no project roots for `GitWatcher`, and `ResourceSampler` is off by default
(`resourceSampling: false`), so no source file/SQLite read and none of the `git`/`nvidia-smi` child
processes occur. A live-mode run over temporary adapter fixture roots with integrations enabled and the
same network/child-process/UDP mocks is required before extending the zero-egress claim to live
observation; no such test exists in this tree.

These tests cover the zero-egress, read-only-route and no-control-surface parts of the masterplan's
T13/T14 intent for the demo composition and the inert live case (no integration enabled); they do not
cover the live adapters, T15 attention notifications or T16 deterministic workflow. They are not a
substitute for re-running the full boundary suite on every release.

## 5. Authentication and pairing

- Default listener: `127.0.0.1:4317` (`DEFAULT_BIND_ADDRESS`, `DEFAULT_PORT` in `app/config.ts`).
  A second LAN listener is opt-in through `lanEnabled`, `lanInterface` and `port` settings. Network
  changes take effect after a host restart; the Settings screen reports `restartRequired` and the live
  `ListenerStatus` for both sockets.
- `LanListener` (`network/LanListener.ts`) dispatches plain HTTP requests and WebSocket upgrades to the
  same Fastify handlers, follows the selected interface's IPv4 every 10 s, follows DHCP address
  changes, and records only verified private addresses. It rejects wildcard binds and non-private
  addresses.
- `AuthService` (`auth/AuthService.ts`) owns invitations, device identities and admission.
  `POST /api/v1/pair/begin` is loopback-only and returns, to that same loopback caller, a six-digit
  `code` plus `http://<LAN address>:<port>/pair#<secret>`. The secret is a 16-byte base64url value; the
  URL fragment is never sent to the server. Invitations are single-use, expire after 120 s, are capped
  at 32 outstanding, and three wrong confirmation codes invalidate one.
- `POST /api/v1/pair/complete` is public but validates Host/Origin, applies per-address (5/min) and
  global (30/min) pairing budgets, and returns a 32-byte device token once. Only its SHA-256 digest is
  stored in `devices.json`; devices are capped at 32.
- The six-digit code is a second factor, not a host-side approval gate. `begin` hands both the secret
  and the code to the same caller and `complete` needs no credential, so while
  `allowLoopbackWithoutToken` is true (the default in `defaultSettings()`) any local process running as
  the same OS user can call `begin` and then `complete` and self-enrol a device, obtaining authenticated
  LAN access. The trust boundary is the OS user account plus loopback; other local users, untrusted
  local processes and a compromised local session are outside this model. An explicit host-approval
  step (code shown only in the host UI, approval bound to an admitted loopback session) is a masterplan
  requirement this tree does not implement yet.
- Admission checks the direct socket address, `Host`, and any supplied `Origin`. HTTP uses
  `Authorization: Bearer <token>`; WebSocket uses the `aidash.v1` subprotocol plus `token.<token>`.
  There is no cookie. Failed authentication is rate-limited to 10 per minute per address.
- Loopback clients are admitted without a token when `allowLoopbackWithoutToken` is true (default).
  LAN clients require a paired device token; a device-role token is admitted to every route behind the
  global gate, including the mutations listed in section 6.
- `POST /api/v1/pair/revoke` and `/pair/rotate` are loopback-only; revocation/rotation closes affected
  device streams through `RealtimeHub.closeDevice`. `GET /api/v1/pair/devices` is loopback-only and
  returns summaries without digests.
- Public API paths are only `/api/v1/health` and `/api/v1/pair/complete`. Unknown `/api/` URLs still
  pass through authentication. Non-API responses get `X-Frame-Options: DENY` and a
  `frame-ancestors 'none'` CSP; the browser stores the token under `aidash.token` in `localStorage`.

## 6. TLS on LAN

Current state: the LAN listener is **plain HTTP**. `LanListener` uses `node:http.createServer`, and
`ListenerStatus.protocol` is the literal `'http'`. There is no TLS socket, certificate loading or
certificate onboarding in this tree. The pairing URL is `http://…`, and `CapabilitiesResponse.secureChat`
is `false`.

Consequences today:

- LAN HTTP carries the 32-byte bearer device token in cleartext, and a device token is credential-bearing
  read/write access, not metadata-only. The token is admitted by the global gate (`requireAuth(auth)`),
  so a captured token can read `/snapshot`, `/projects`, `/events`, `/metrics`, `/integrations`,
  `/settings`, `/diagnostics` and `/work-sessions/current`, open the stream, call
  `POST /api/v1/work-sessions/end` (the destructive purge; the required session id is readable from
  `/work-sessions/current`), and `PATCH /api/v1/settings` for the device-preference keys `theme`,
  `reducedMotion`, `panels` and `agentRoles`. Any other settings key,
  `POST /api/v1/integrations/connect`, `/pair/begin`, `/pair/revoke`, `/pair/rotate`, `/pair/devices` and
  `POST /api/v1/work-sessions/start` require loopback. What remains transport-scoped is conversation
  content: the two conversation routes answer `LOOPBACK_CONTENT_REASON` for any non-loopback transport.
- Pairing also crosses the LAN in cleartext: the invitation is `http://<LAN address>:<port>/pair#…` and
  `POST /api/v1/pair/complete` returns the device token over the same plain-HTTP connection. Until TLS
  lands, pairing and token delivery should stay off LAN (manual entry on the host, loopback-only
  pairing); the code does not enforce that today, so treat LAN pairing as a known gap, not a secure flow.
- Browser camera scanning and other secure-context features cannot be promised on LAN HTTP.
- `AuthService` can classify a request as `lan-tls` when `request.protocol === 'https'` (for example,
  behind a trusted local TLS terminator), but the bundled listener does not terminate TLS itself.

Masterplan requirement: trusted HTTPS/WSS on the LAN before any content leaves loopback, with a
user-managed certificate or a trusted local reverse proxy, correct SANs, no certificate bypass, no
insecure-origin flags, and explicit certificate install/removal guidance. Until that lands, the
architecture must treat LAN HTTP as cleartext, credential-bearing read/write access, keep conversation
content off it, keep pairing and token delivery off it, and must not claim encrypted delivery.

A local TLS terminator or reverse proxy is an explicit opt-in, not the supported default. `AuthService`
does not read a proxy marker: `evaluate()` derives loopback trust from
`isLoopbackAddress(request.socket.remoteAddress)`. Behind a same-host terminator every LAN client's
direct socket address is `127.0.0.1`, so with `allowLoopbackWithoutToken` (default `true` in
`defaultSettings()`) the loopback-only routes `/api/v1/pair/begin`, `/pair/revoke`,
`/conversations/:id`, `/agents/:id/conversation` and `POST /work-sessions/end` become reachable from the
LAN without a token. If a proxy is used at all it must be an explicit opt-in, authenticated by a trusted
marker header, and `allowLoopbackWithoutToken` must be `false` whenever LAN or a terminator is enabled;
the host must stop deriving loopback trust from the socket address on that path. Until that hardening
lands, this document guarantees only the `AuthService` admission rules, Host/Origin checks, no-store
headers and WebSocket subprotocol authentication through a terminator — not loopback-content or
loopback-only isolation.

## 7. Storage and retention

Host-owned files live in the private data directory resolved by
`apps/host/src/settings/storage.ts`:

- Windows: `%APPDATA%\ai-dashboard`.
- macOS/Linux: `$XDG_CONFIG_HOME/ai-dashboard` or `~/.config/ai-dashboard`.

JSON writes use `writeJsonAtomic`: a uniquely named temporary file in the same directory, mode `0600`,
fsync, then rename. Directories are created with mode `0700`.

| File | Contents | Retention |
| --- | --- | --- |
| `settings.json` | `DashboardSettings` from contracts: LAN, port, privacy, capture, thresholds, panels, roles. No secrets or prompts. | Until changed or deleted by the user. |
| `devices.json` | Paired device id, display name, SHA-256 token digest, timestamps. Plaintext tokens are never stored. | Until revoked/rotated or deleted. |
| `integrations.json` | Per-integration enablement in live mode (stored next to `settings.json`). | Until changed. |
| `aggregate-history.sqlite` | Opt-in anonymous WorkSession totals only (`anonymous_totals` table, WAL). | Explicit opt-in; purge deletes the session's rows. |

Live state is in memory and bounded:

| Surface | Cap |
| --- | --- |
| `EventBus` pending queue | 128 events |
| `EventBus` dedupe / usage watermarks | 2,048 ids / 2,048 usage keys |
| `EventBus` retry | 256 events per source × 32 sources = 8,192 events (counted in events, not bytes) |
| Event per-message budget | Whole event ≤ 4,096 bytes. Exception: a `task.{started,updated,completed}` milestone replacement may add up to 36 KiB (≤ 50 entries, labels ≤ 200 chars) on top. Ordinary events are truncated to fit, then rejected as `too_large`; milestone events are rejected whole, never truncated. Applied at admission by `EventBus.fit` (section 3.3); there is no equivalent byte cap on the WebSocket send path. |
| `EventStore` ring | 256 events |
| `Projection` | 256 agents, 512 tasks, 256 worktrees, 128 alerts, 256 notes, 512 samples |
| `MetricAggregator` | 256 agents, 1,800 one-second buckets, 460 samples per read |
| `RealtimeHub` | 16 clients, 15 device clients, 2 per device, 128 queued messages, 1 MiB buffered |
| `ContentStore` | 1,048,576 bytes, 256 messages, 16,384 bytes per message |
| Dashboard store | 256 events, 600 samples, 240 series points |

These caps are counted in events, messages and entities, not bytes, so they must be reconciled with the
RSS budget in section 8:

- At the 4,096-byte default, full retry retention is 8,192 × 4 KiB ≈ 32 MiB.
- With the 36 KiB milestone exception, one event can reach ~40 KiB (36 KiB of milestones plus the
  4,096-byte envelope), so the same retention can hold 8,192 × 40 KiB ≈ 320 MiB. That worst case alone
  exceeds the 200 MB starting RSS budget.
- `RealtimeHub` queues are capped at 128 messages per peer (16 peers), where each message can be an
  `event.batch` of retained events or a `metric.batch` of samples; `MAX_BUFFERED_BYTES = 1 MiB` stops the
  drain on a slow socket but does not cap the queued bytes.

Retry retention and peer queues therefore have no byte ceiling in this tree. Before the RSS gate can be
claimed, they must be bounded in bytes (or milestone-sized events excluded from retry retention) and the
result measured under overload.

WorkSession lifecycle (`privacy/WorkSessionManager.ts`): `POST /api/v1/work-sessions/start` creates a
UUID boundary; `POST /api/v1/work-sessions/end` requires the exact `workSessionId` and
`confirm: 'DELETE'`. The host atomically marks the session `closing` before awaiting cleanup, runs
`pause`, `purge` and `reset` hooks, then verifies that content, event, projection, metric and alert
counts are zero. It clears session-scoped state, tells connected clients `session.closed`, and preserves
settings, paired device identities and layout. Upstream coding histories, source repositories and Git
worktrees are not touched. A failed purge leaves ingestion blocked and permits an idempotent retry.

Content rules: `ContentStore` is session-scoped RAM only. `append` redacts likely credentials, truncates
to the message/byte caps, and re-checks the active session and capture consent on write and read. The
loopback-only routes `/api/v1/conversations/:id` and `/api/v1/agents/:id/conversation` return
`LOOPBACK_CONTENT_REASON` for non-loopback clients and set `Cache-Control: no-store`. The built-in
adapters also expose their own bounded `getMessageHistory` buffers; those buffers are never persisted.
The current composition constructs `ContentStore` and passes it to the loopback routes, while adapter
history stays behind `Adapter.getMessageHistory`; no call site in this tree appends adapter history into
`ContentStore`, so treat the two surfaces as separate until that wiring lands. Only content explicitly
present in the host `ContentStore` is visible through the conversation routes.

## 8. Performance budgets and cadences

These are design budgets and masterplan gates, not measured results. The project must not advertise a
latency or overhead number without a recorded measurement on the target hardware.

The masterplan lists per-stage targets plus one total row. The stages do not arithmetically sum to that
total because push-delivered and polled passive sources take different paths, so both paths are spelled
out:

| Stage | Push path p95 | Polled passive path p95 |
| --- | ---: | ---: |
| Source availability → host intake | ≤ 200 ms (event pushed) | ≤ 800 ms (record written → polled and read) |
| Normalize, dedupe, reduce | ≤ 100 ms | ≤ 100 ms |
| Coalesced transport flush + LAN | ≤ 300 ms | ≤ 300 ms |
| Client update and paint | ≤ 200 ms | ≤ 200 ms |
| **Source-available → visible** | **≤ 800 ms (gate ≤ 1 s)** | **≤ 1.4 s (gate ≤ 2 s)** |

The ≤ 1 s gate therefore applies to push-delivered events. A polled passive source cannot meet it by
construction — its availability-to-intake stage alone is budgeted at 800 ms — and is held to the ≤ 2 s
fallback gate instead. Both columns remain design budgets, not measurements.

Long-run gates: idle host CPU ≤ 1 % averaged over 5 minutes, typical 20-agent host ≤ 3 %, RSS ≤ 200 MB as
a starting budget, and stable bounded memory through 50–100-agent stress. 1 Hz chart samples are
separate from priority lifecycle state. `EventBus` delivers a lifecycle event synchronously on a
microtask, so host-side acceptance and projection are immediate, but `RealtimeHub` sends to clients only
on its 300 ms flush interval and has no critical-event immediate-flush path. Start/stop/error transitions
therefore reach the client within one flush cadence (≤ 300 ms), not 100 ms.

Cadences and caps that implement the budget:

| Mechanism | Cadence / limit |
| --- | --- |
| Metric buckets | 1 Hz, 30-minute window |
| WebSocket event/metric flush | 300 ms |
| Projection freshness tick | 1 s |
| WebSocket heartbeat | 25 s (`heartbeatMs` advertised in `hello`) |
| `hello` deadline | 5 s |
| Alert sweep | 15 s |
| Git observation | 5 s minimum, ≤ 2 concurrent worktrees |
| LAN interface reconcile | 10 s |
| Host resource sampling | 5 s, opt-in |
| Client watchdog / reconnect | 60 s silence; 500 ms → 30 s jittered backoff |

Charts are driven by the 1 Hz series and bounded point counts (`MAX_SERIES_POINTS = 240`); the client
does not keep unbounded history. The performance section of the masterplan remains the authority for
measurement methodology, percentiles and soak duration.

## 9. Configuration and running

| Item | Value |
| --- | --- |
| Node | `>=24.0.0` |
| Host mode | `AIDASH_MODE=demo` or `live`; `resolveMode()` treats only the exact literal `demo` as demo |
| Demo scenario | `AIDASH_SCENARIO` = `solo`, `founder`, `swarm20` or `unsupported` |
| Default bind | `127.0.0.1:4317` |
| Dev dashboard | `127.0.0.1:5173`, proxies `/api` to `4317` |
| Build | `npm run build` (contracts → dashboard → host) |
| Typecheck | `npm run typecheck` |
| Tests | `npm test` (workspace Vitest) |
| Demo stack | `npm run demo` (`scripts/dev.mjs demo`) |
| Production start | `npm start` (build, then `node dist/main.js`) |

`buildApp()` accepts test/config overrides (`port`, `bindAddress`, `allowedOrigins`, `dataDir`,
`demoScenario`, `mode`, `staticRoot`, `aggregateHistory`, `dbPath`, `stalenessMs`, `stallMs`,
`networkProfiles`). `main.ts` supplies the built dashboard root and reads the mode from the environment.
The host serves the built dashboard from `apps/dashboard/dist/` and falls back to `index.html` for
non-API GETs; it does not serve a dev bundle in production.

## 10. Failure and health semantics

- Adapter failures are isolated by `AdapterRegistry.supervise` and surfaced through `DiagnosticsService`
  and `adapter_health` alerts; the contract also carries `adapter.health` events. Restart backoff is
  bounded (1 s → 30 s for supervised adapters).
- Ingestion overload increments diagnostics counters and, at retry capacity, produces an explicit
  `ingestion.gap`. Dropped work is reported as a gap instead of being treated as delivered.
- Stream gaps are explicit (`retention`, `session_changed`, `cursor_ahead`); the contract also reserves
  an `overload` reason. The client clears stale state and shows “Some events are unavailable” rather
  than stitching incompatible state.
- Projection capacity loss is explicit in `snapshot.capacity`, and the shell warns with dropped counts.
- Disabled integrations are removed from snapshots, queued events, metric samples and alerts; their
  connections are forgotten so a re-enabled tool starts from fresh health.
- Unknown or unreported metrics remain `unavailable` (`—` / “Not available” in the UI), not zero.
- Adapter health and diagnostics reasons are redacted for paths and credentials; raw exception messages
  and local source paths are not published.

## 11. Code references

- Contracts: `packages/contracts/src/{common,events,entities,snapshot,adapter,protocol,rest}.ts`.
- Host composition and listeners: `apps/host/src/{main,app}.ts`, `app/{config,listen}.ts`,
  `network/LanListener.ts`.
- Routes: `apps/host/src/app/routes/{health,snapshot,telemetry,integrations,conversations,conversation,work-sessions,settings,pairing,stream}.ts`.
- Observation: `apps/host/src/{adapters,discovery,observers,git,hardware,mock}/`.
- State and metrics: `apps/host/src/{events,state,metrics,alerts}/`.
- Delivery: `apps/host/src/realtime/{RealtimeHub,projectedState}.ts`.
- Privacy and persistence: `apps/host/src/privacy/{ContentStore,WorkSessionManager}.ts`,
  `apps/host/src/db/AggregateHistory.ts`, `apps/host/src/settings/`.
- Auth: `apps/host/src/auth/{AuthService,request,rateLimit,errors}.ts`.
- Client: `apps/dashboard/src/{main.tsx,net,store,app,screens,components}/`.
- Boundary tests: `apps/host/test/boundary/{routes,ws,outbound}.test.ts`.
