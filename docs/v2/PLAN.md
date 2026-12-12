# AI Dashboard V2 — Working plan (draft for discussion)

Source: AI_Dashboard_V2_Engineering_Masterplan_v1.1 (section 0.1 is binding). Baseline HEAD d46fc2c, 2026-12-12.

## 1. What M0 found (real evidence, not the masterplan's guesses)

| Check | Result |
|---|---|
| Baseline | Node 24.16, typecheck OK, build OK. Tests 782/783 pass; 1 fails: `host test/adapters/copilot.test.ts` "caps each poll at the shared byte budget" (fix or explain in WP0). |
| Audit A01–A13 | All CONFIRMED at HEAD (A03 partly). File:line table in `docs/v2/m0-audit.md` (to be written from the worker run). |
| One-way boundary (A14) | Holds today: no outbound network calls, no provider SDKs, no agent control paths, no writes to tool data. WS input is only `hello`/`ack`. 3 child_process calls, all fixed read-only binaries (git etc.). Two minor notes: `/work-sessions/end` not loopback-only (guarded by confirm + id); `/health` and `/pair/complete` skip token auth (Host/Origin checked, rate-limited). |
| **Missing Luna agents: root cause** | Luna workers are **separate `codex exec` root sessions** (model `gpt-6-luna`, `originator: codex_exec`), not Codex subagents. On 10 Dec one day folder held **507** rollouts. Codex discovery reads a day folder in name order (= oldest first), keeps max 500 files and **max 200 tailers, never evicts**. So the newest (live) sessions are never tailed. Claude Code discovery has the same caps. |
| Failed OpenCode taking panels | `selectors.ts` makes any group with ≥2 workers eligible regardless of status, ranks by size, and puts groups before live agents (A02). |
| DeepSeek worker invisible | cc-flash = `command-code -p --output-format json`. Its live event stream (run_start, model_request_start with model, turns, tool calls, usage) goes to a `mktemp` file that delegate.sh deletes on success. `~/.commandcode/projects/*` holds prompt checkpoints only (sensitive, not to be read). DSH has no adapter (A08). |
| Installed versions | Claude Code 2.1.156, codex-cli 0.170.0, opencode 2.3.2, command-code 1.94.0. |

## 2. Where I propose a better (simpler) way than the masterplan

1. **Missing agents:** fix discovery ranking first (mtime-ranked inventory, hot/cold tiers, evict cold tailers, keep metadata checkpoints). This likely solves the incident without hooks or app-server work. Codex subagent parsing (`spawn_agent`) is still added, but it is not the cause.
2. **State consistency (A01):** no new v2 protocol. The host already owns the state. Add a host `revision` and send host-derived `groups`, `rollups`, `asOf` with every batch (a `state.patch` inside the current v1 stream, backward compatible). The client stops computing them. Same result, about a third of the work.
3. **DeepSeek/DSH (owner approved the delegate.sh change):** the owner's own harness, not the dashboard, keeps a **metadata-only live event file** per run (`~/.dsh/runs/<job>.jsonl`: event type, model, timestamps, token usage, tool name, exit; no prompt text, no tool output). The dashboard gets a small read-only DSH adapter that tails it, plus `~/.dsh/jobs/*.start/.exit/.progress` (never `.cmd`, which holds the prompt). This uses telemetry the tool already emits, adds zero tokens, and changes no prompts. (Needs your OK: it edits delegate.sh.)
4. **Tablet connection (owner decision 2026-12-12: option A, seamless Wi-Fi, USB only once).** Facts: the PC has no fixed IP (no DHCP reservation possible); the router knows `MSI`/`SM-T720` but hands out Rogers DNS, so names do not resolve on the tablet; tablet = SM-T720, Android 15, Chrome 158; tablet→PC ping works.
   - One-time `npm run tablet:setup` over USB: creates a local CA on the PC (private key never leaves the PC), pushes the CA cert and opens Android's installer (owner taps Install once), issues an HTTPS server cert for the PC's current Wi-Fi IP, and opens `https://<ip>:4317/pair#invite` on the tablet over ADB, so the tablet pairs with no QR and no typing.
   - Registered device: Settings → Devices lists "Galaxy Tab S5e (SM-T720)" with last seen, address, revoke.
   - Auto re-find: the tablet keeps a tiny offline start page (service worker, non-sensitive assets only, never live data). If the PC's IP changes, it tries the last known address, then probes the /24 subnet once for the host's health endpoint, proves it is the registered device (device credential) and is logged in at the new origin automatically. The host re-issues its server cert for the new IP from the same CA.
   - Fallbacks: QR (dark on white, quiet zone 4), paste full link, 401 → re-pair screen.
5. **Hooks: none (owner decision).** Passive transcripts/logs only, tailed with `fs.watch` plus a 250–500 ms hot poll (target under 1 s). Attention alerts come only from evidence in the logs (e.g. a recorded question/approval turn, repeated failures, stalled source); anything not proven is shown as an inferred warning, never as "approval needed".
6. **Plan importer (M3):** deterministic Markdown parser (headings, numbered tasks, checkboxes) with preview. No AI. Later than M1/M2.

## 3. Phases and work packages

Routing (per CLAUDE.md): cc-flash = worker (off-peak only; ~$50 left this week); Codex Sol = architectural/critical; Codex Luna = volume; free models = research/index; Gemini = docs. Codex now 41 % (5 h) / 48 % (week).
Every package: own git worktree, regression test written first, cross-check (cc-flash review for non-critical; Codex review + Claude line review for auth/pairing), Claude runs typecheck + full tests. Nothing committed until reviewed and green.

### Phase 1 — P0 reliability (M1). Target: this weekend.
| WP | Scope | Files (main) | Worker | Review | Depends |
|---|---|---|---|---|---|
| WP0 | Copilot test failure; fixtures for incident T01 (15 Luna exec + DeepSeek + Claude + 2 failed OpenCode, 500+ old rollouts) | host test/fixtures, test/adapters | cc-flash | Claude | – |
| WP1 | Discovery: mtime-ranked inventory, hot/cold, evict cold tailers, 1 s hot reconcile, `CODEX_HOME`/`CLAUDE_CONFIG_DIR`, capacity diagnostics | adapters/codex/index.ts, claude-code/index.ts, new adapters/shared/DiscoveryIndex.ts | cc-flash | Codex | WP0 |
| WP2 | Panel selection: rank groups by live members, live before history, failed groups never auto-win, label pins, hysteresis | dashboard store/selectors.ts (+ tests) | cc-flash | cc-flash review | – |
| WP3 | Host-authoritative state: revision, groups/rollups/asOf in patches, effective liveness vs reported status, 1 s freshness tick, active-first retention instead of 256/512 hard stop | host state/Projection.ts, realtime/RealtimeHub.ts, contracts, dashboard store/projection.ts | Codex Sol | cc-flash review + Claude | – |
| WP4 | EventBus: priority classes, critical reserve, adapters retry on overloaded, read cursor vs committed cursor | events/EventBus.ts, app.ts | Codex Sol | cc-flash review | – |
| WP5a | Pairing/boot UI: QR #111 on white, quiet zone 4, ~300 px; paste full link + code; useful unpaired onboarding; stream re-reads token, 401 → re-pair, bounded retry | settings/logic.ts, screens/pair/*, net/stream.ts, main.tsx | cc-flash | **Codex + Claude line review** (auth) | – |
| WP5b | LAN listener truth: show the real bound address/state, refuse VPN/virtual adapters by default, warn on Public network profile, detect IP change, troubleshooting text (firewall, NordVPN "invisible on LAN", AP isolation) | host app.ts/server bind, settings screen | cc-flash | Codex | – |
| WP5c | HTTPS/WSS + one-time USB setup script (local CA, server cert, adb push + open installer, auto-pair over ADB), Host/Origin allowlist, cert re-issue on IP change, device registry, offline start page + subnet re-find + device-credential handoff to the new origin | new host tls/*, scripts/tablet-setup.mjs, auth/* | **Codex Sol** (keys/crypto) | **cc-flash review + Claude line review** | WP5a |
| WP6 | Plans without title (Claude TodoWrite + modern task events; Codex plan updates); workflow failed/unknown/unassigned stages | claude-code/parse.ts, index.ts (reportTask), codex/parse.ts, workflow/helpers.ts | cc-flash | cc-flash review | WP1 (same files) |
| WP7 | T13/T14 guard tests: route + WS inventory snapshot, outbound-call tripwire, source-file hash before/after | host test/boundary/* | cc-flash | Claude | – |

Parallel wave 1: WP0, WP2, WP3, WP4, WP5a, WP5b, WP7. Wave 2: WP1, WP5c, then WP6. Then integrate, full tests, demo `swarm20` + incident fixture, live check with real sessions on laptop + Tab S5e.

### Phase 2 — Live telemetry (M2)
WP8 DSH adapter (+ delegate.sh metadata-only run log, if approved) · WP9 Codex native subagents (`spawn_agent`/`wait`/`close`), per-model-segment usage, turn ≠ agent completion · WP10 Claude agent teams/subagents parent links · WP11 OpenCode SQLite reads in a worker thread (only if event-loop lag measured over budget) · WP12 latency measurement (source → host → paint, p50/p95/p99) · WP13 AttentionRequest from log evidence only (notification only, no hooks) · Dashboard Doctor screen.

### Phase 3 — Workflow (M3): Markdown/JSON plan import with preview, revisions, attempts/reviews chain, evidence-only progress.
### Phase 4 — Performance + tablet UX (M4): 20/50/100-agent load, soak, all-agents drawer/swarm grid, kiosk wake lock.
### Phase 5 — Daily use (M5): HTTPS option, revoke/rotate, startup script, compatibility matrix, docs, release notes.

## 4. Tablet "page did not load": what the PC shows now
- `lanEnabled: false` in `%APPDATA%\ai-dashboard\settings.json`: the host is not listening on Wi-Fi at the moment.
- Wi-Fi network profile is **Public** (Windows blocks more inbound traffic there; the node.exe rules are program-scoped Allow).
- NordVPN adapters (NordLynx, OpenVPN) are present: NordVPN's "Invisibility on LAN" or kill switch blocks incoming LAN connections, and the interface picker can choose the VPN adapter.
These are candidates, not a proven cause. WP5b makes the dashboard show exactly which one it is.

## 5. What needs you (cannot be done by agents)
- Exact tablet pairing error (screenshot/text) and whether you used the installed PWA.
- Real-device acceptance on the Tab S5e (I can drive it over ADB, but camera QR needs you).
- A normal Luna swarm session while the new build runs (the dashboard never starts sessions itself).
- 12–24 h soak: your PC is off overnight, so a multi-hour daytime run instead.

## 6. Honest limits
- 1–2 s is reachable for Claude Code, Codex and DSH-with-run-log (local files written live). OpenCode depends on SQLite commit timing. Hidden or buffered sources are labelled, never faked.
- The full masterplan (M0–M5) is several sessions of work. Phase 1 is the realistic target for this weekend.
