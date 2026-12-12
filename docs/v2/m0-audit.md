# M0 audit (cc-flash research run, spot-checked by Claude, HEAD d46fc2c)

## A01–A13
| ID | Status | Location | Note |
|---|---|---|---|
| A01 | CONFIRMED | `apps/dashboard/src/store/projection.ts:215-224`; `apps/dashboard/src/store/index.ts:89-105,111-126` | Return spreads `snapshot` and only replaces agents/tasks/alerts/worktrees/connections/recentEvents/throughHostSequence (line 32-33 tracks seq); `groups`, `rollups`, `asOf`, `apps` stay stale. Store's `applyEventBatch` feeds that projection; `applyMetrics` only appends samples/series. |
| A02 | CONFIRMED | `apps/dashboard/src/store/selectors.ts:492-512,524-541,546-565,592-604` | `groupCandidates` filters `workers >= 2` on leaf-child count only (no status check), sorts by `agentIds.length` then workers; `autoTargets` places all group targets before the individually ranked agents; `resolvePanels` pins any configured target whose agent/group still exists (602). |
| A03 | PARTLY | `apps/host/src/adapters/codex/parse.ts:168-238`; `apps/host/src/adapters/codex/index.ts:461-498,532-549,125` | Parser maps only session_meta/turn_context/token_count/event_msg(turn)/token_usage_record/response_item — no subagent or plan mapping. One agent per runtime session (`agentId: runtimeSessionId`, 477); `task_complete` → status `completed` (535). `CODEX_HOME` is never read — root is `options.homeDir ?? homedir()` + `.codex/sessions` (125). |
| A04 | CONFIRMED | `claude-code/index.ts:25,120,122,145,296-309`; `codex/index.ts:26,126,128,151,313-328` | `MAX_FILES=500`, `maxTailers=200`, `discoveryIntervalMs=5000`, start `discover(true)` → `tailer.seed(true)` (EOF). Discovery stops at cap (`if (this.tailers.size >= this.maxTailers) break`); tailers are only deleted on missing file (claude-code:269) or cleared on stop (155) — no recency-based eviction. |
| A05 | CONFIRMED | `apps/host/src/events/EventBus.ts:77,95`; `apps/host/src/app.ts:132` | Default `maxPending = 128`; line 95 returns `'overloaded'` (counted in stats). `app.ts:132` calls `bus.enqueue(event)` with no result check (same for 196/217/236). |
| A06 | CONFIRMED | `apps/host/src/state/Projection.ts:898-920,577,643` | `materializeAgents` flips only `statusProvenance.quality`/note to `stale`; `status` untouched. `touchAgent`: `if (!previous && this.agents.size >= MAX_AGENTS) return` (256); task path: `>= MAX_TASKS` (512, line 643). |
| A07 | CONFIRMED | `apps/host/src/adapters/claude-code/parse.ts:77-93`; `index.ts:572-573,370-378` | `parsePlan` accepts only `TodoWrite` (input.todos) and `mcp__ccd_turn__update_plan` (input.items). `reportTask` begins `if (!state.taskTitle) return;`; custom-title handling looks up `this.sessions` and bails when no state exists or generation/timestamp is out of boundary. |
| A08 | CONFIRMED | `apps/host/src/discovery/catalog.ts:106-113` | `dsh` entry is `telemetry: 'detect-only'` with comment "No adapter"; it is the only `dsh` occurrence in `apps/host/src` (no adapter registers it). |
| A09 | CONFIRMED | `apps/dashboard/src/screens/settings/logic.ts:302-311`; `apps/host/src/auth/AuthService.ts:196`; `apps/dashboard/src/screens/pair/index.tsx:146-156,178-184`; `pair/logic.ts:38-43` | QR: `color {dark:'#FFFFFF', light:'#080E18'}`, `margin: 1`. Pairing URL built as `http://host:port/pair#secret`. Without a fragment `takePairingSecret` returns null and the screen settles on the `missing` EmptyState — no manual code/link entry path. |
| A10 | CONFIRMED | `apps/host/src/adapters/opencode/reader.ts:1,179,213-306`; `adapters/opencode/index.ts:275,314,465` | `DatabaseSync` (node:sqlite) prepared statements run synchronously inside `listSessions`/`listMessages`/`scanOnce` on the host event loop; no `worker_threads`/`new Worker(` anywhere in `apps/host/src`. |
| A11 | CONFIRMED | `apps/host/src/events/EventStore.ts:13`; `apps/dashboard/src/store/index.ts:45`; `projection.ts:8`; `apps/host/src/realtime/RealtimeHub.ts:35,277-286` | Host ring capacity 256; dashboard event ring also 256 (both store and client projection). `batchMs = 300` default. Metrics: per-peer `metricWatermark` on `sample.periodEnd` filters and advances (277-286). |
| A12 | CONFIRMED | `apps/dashboard/src/screens/workflow/helpers.ts:130-140,142-151` | `stageOf` returns null for `failed`/`unknown` (only queued/active/reviewing/blocked/completed), and `countStages` drops them. No plan-document importer/markdown reader exists in `apps/dashboard/src`. |
| A13 | CONFIRMED | `apps/dashboard/src/main.tsx:5,17`; `src/net/stream.ts:52,119-121,172-179`; `public/manifest.webmanifest:4` | Boot is `readPath()` + `shouldOpenStreamForCurrentPage` (no router lib). `const token = readDeviceToken()` captured once per `startStream`; any close (including `{type:'error'}` → `close(1000)`) schedules `scheduleReconnect()` with backoff forever; no 401/status handling. `start_url` is `/overview`. |

## One-way boundary (A14)
## 1) HTTP routes (all `apps/host`; global gate `app.ts:498` → `authorizeRequest` `app.ts:368`)

| Method | Path | file:line | Auth | Mutates |
|---|---|---|---|---|
| GET | /api/v1/health | health.ts:24 | n (Host/Origin check only, app.ts:49) | – |
| GET | /api/v1/capabilities | health.ts:26 | y | – |
| GET | /api/v1/snapshot | snapshot.ts:5 | y | – |
| GET | /api/v1/projects | snapshot.ts:6 | y | – |
| GET | /api/v1/events | telemetry.ts:20 | y | – |
| GET | /api/v1/metrics | telemetry.ts:37 | y | – |
| GET | /api/v1/work-sessions/current | work-sessions.ts:37 | y | – |
| POST | /api/v1/work-sessions/start | work-sessions.ts:39 | y + loopback | starts session; resets in-memory store/projection/metrics/alerts; starts adapters+git+sampler |
| POST | /api/v1/work-sessions/end | work-sessions.ts:67 | y (any admitted role) | purges in-memory state; purges/retains aggregate SQLite |
| GET | /api/v1/integrations | integrations.ts:173 | y | – (discovery stat reads) |
| POST | /api/v1/integrations/connect | integrations.ts:204 | y + loopback | writes `integrations.json`; starts/stops read-only adapter |
| GET | /api/v1/settings | settings.ts:58 | y | – |
| PATCH | /api/v1/settings | settings.ts:63 | y; loopback unless only theme/reducedMotion/panels/agentRoles | writes `settings.json`; may rotate WorkSession |
| POST | /api/v1/pair/begin | pairing.ts:49 | y + loopback | in-memory pairing code/salt |
| POST | /api/v1/pair/complete | pairing.ts:63 | n (Host/Origin + rate limit) | appends device to `devices.json` |
| POST | /api/v1/pair/revoke, /rotate | pairing.ts:100 | y + loopback | writes `devices.json` |
| GET | /api/v1/pair/devices | pairing.ts:113 | y + loopback | – |
| GET | /api/v1/conversations/:id | conversations.ts:14 | y (+loopback for content) | – |
| GET | /api/v1/agents/:id/conversation | conversation.ts:138 | y (+loopback for content) | – |
| GET/WS | /api/v1/stream | stream.ts:7 | y (upgrade token/subprotocol or loopback, app.ts:379) | – |
| GET | static SPA + fallback | app.ts:533, app.ts:535 | n (origin check) | – |

Auth = bearer device token, or tokenless loopback when setting allows (`AuthService.ts:519`, allowLoopbackWithoutToken `app.ts:75`).

## 2) WebSocket messages the host ACCEPTS (client → host)

| Type | file:line | Effect |
|---|---|---|
| `hello` {workSessionId,lastHostSequence} | RealtimeHub.ts:86 → :208 | sends hello, replays `store.since` or `gap`, then snapshot; sets peer cursor |
| `ack` {workSessionId,hostSequence} | RealtimeHub.ts:79-84 | sets `peer.lastAck` only (must match session, must not exceed cursor) |

Contract: `packages/contracts/src/protocol.ts:12`. Anything else → `error` + close 1008 (RealtimeHub.ts:88-91); payload cap 4096 (app.ts:490).

## 3) Outbound network calls

| file:line | Kind | Destination |
|---|---|---|
| — | — | **NONE FOUND** in `apps/host/src` or `apps/dashboard/src` |
| app/listen.ts:10 | `createServer` (inbound listener only) | LAN bind address |
| dashboard net/api.ts:60 | `fetch(path)` | same-origin relative path only |
| dashboard net/stream.ts:134 | `new WebSocket(stream URL)` | same-origin `/api/v1/stream` |

(Test-only `fetch`/`WebSocket` in `apps/host/test/*` excluded.)

## 4) child_process

| file:line | Command | Args |
|---|---|---|
| hardware/ResourceSampler.ts:58 | `nvidia-smi` | `--query-gpu=utilization.gpu,memory.used --format=csv,noheader,nounits` (timeout, SIGKILL, shell:false) |
| git/GitWatcher.ts:55 | `git` | `-C <root> status --porcelain=v2 --branch`; `-C <root> diff --numstat`; `-C <root> diff --numstat --cached`; `-C <root> worktree list --porcelain` |
| settings/LanInterfaces.ts:90 | `route.exe print -4` (win32) / `/sbin/route -n get default` (darwin) | read-only route table |

No `spawn`/`exec`/`fork`/`execSync` anywhere in `src`.

## 5) FS writes + SQLite writes

| file:line | Call | Target | Owner |
|---|---|---|---|
| settings/storage.ts:45,49,52,57,60 | mkdir / open(tmp,'wx',0o600) / writeFile / rename / unlink | `<dataDir>/settings.json`, `devices.json`, `integrations.json` (+tmp) | dashboard-own |
| settings/SettingsService.ts:136,140 | writeJsonAtomic | `<dataDir>/settings.json` | dashboard-own |
| auth/AuthService.ts:472 | writeJsonAtomic | `<dataDir>/devices.json` | dashboard-own |
| observers/IntegrationEnablement.ts:133 | writeJsonAtomic | `<dataDir>/integrations.json` | dashboard-own |
| db/AggregateHistory.ts:100,101,61,56,72,82 | mkdir / DatabaseSync / BEGIN-INSERT-COMMIT / DELETE | `~/.ai-dashboard/aggregate-history.sqlite` (WAL) | dashboard-own |
| adapters/opencode/reader.ts:179 | `new DatabaseSync(path,{readOnly:true})` | OpenCode DB | **read-only**, monitored tool |

Adapters otherwise only `readdir/lstat/opendir/open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` (pathGuard.ts:74,218). EventStore/ContentStore/Projection/EventBus/WorkSessionManager import no fs/sqlite (verified). Dashboard writes only `localStorage` (pair token `pair/logic.ts:80`, prefs `useCollapsed.ts`).

## 6) Commands/instructions to monitored agents, or tool-config writes

**NONE FOUND.** No input/approve/deny/cancel/kill/resume/spawn calls, no writes to CLAUDE.md, AGENTS.md, hook configs or tool settings. Only write path touching tool-adjacent directories is read-only opens; no `writeFile`/`unlink` outside `<dataDir>`.

## 7) Provider SDK / AI lib dependencies

NONE. host: `@aidash/contracts`, `@fastify/static`, `@fastify/websocket`, `fastify`. dashboard: `@aidash/contracts`, `lucide-react`, `qrcode`, `react`, `react-dom`, `uplot`, `zustand`.

Summary: one-way boundary holds — no outbound network, no provider SDKs, no agent-directed control surface, no writes into monitored tool data. Routing surface is 20 endpoints + 1 WS; only mutating endpoints are work-session start/end, integrations connect (local-only), settings PATCH, and pairing (local-only except `/pair/complete`). WS input is limited to `hello`/`ack` cursor bookkeeping. Only 3 child_process sites, all fixed binaries with read-only args. FS/SQLite writes are confined to the host data dir plus the opt-in aggregate-history SQLite. No VIOLATION found. Minor notes, not violations: `/api/v1/work-sessions/end` is not loopback-restricted (guarded by `confirm:'DELETE'` + exact session id), and `/api/v1/health` + `/pair/complete` skip token auth (Host/Origin checked, and `pair/complete` rate-limited at `pairing.ts:85`).
