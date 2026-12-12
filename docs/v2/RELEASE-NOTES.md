# AI Dashboard V2 — Release notes

V2 keeps the same local-first, read-only design. It fixes the problems that made
the dashboard unreliable during a real multi-agent session: stale panels, missed
or unordered state, fragile tablet pairing, and silent event loss. It adds no
provider calls, no local inference and no control path to a monitored tool.

## What changed

### Live work wins the screen

- Overview panels rank agents and groups by **effective liveness**, not by raw
  status or historical size. A live worker is not hidden by a failed group.
- Historical failed agents no longer reserve an automatic panel slot. They stay
  reachable in the full agent list and history.
- Explicit panel pins are kept and labelled. Automatic slots still follow live
  work.
- A small hysteresis window stops panels from switching on every small rate
  change.
- Live agents that do not fit the four panels appear in an overflow line.

### One authoritative state

- The host owns a monotonic state revision. State deltas carry agents, groups,
  tasks, rollups and `asOf`, so the browser no longer re-derives business rules.
- A 1 Hz freshness tick updates liveness and ages even when no new event arrives.
- Active agents are retained ahead of inactive details. Inactive entities are
  compacted under a bounded capacity instead of silently blocking new ones.
- The browser applies host state as one update. A revision mismatch triggers a
  fresh snapshot rather than merging stale state.

### Ingestion that reports loss honestly

- Events are admitted by priority: critical lifecycle, normal work, and
  coalescible chart samples.
- Temporary overload is retried within a bound. Repeated samples may be
  coalesced.
- When data really cannot be delivered, the host emits an explicit `ingestion.gap`
  event instead of pretending the stream was complete.
- Diagnostics record overload time and dropped counts.

### Tablet pairing and LAN

- Pairing QR codes are now dark `#111111` modules on a white card with a
  four-module quiet zone and integer module scaling. Error correction is M.
- `/pair` no longer dead-ends when the fragment is missing. It offers a paste-link
  form with device name and the 6-digit confirmation code.
- Connection handling re-reads the stored credential on reconnect, stops
  retrying a revoked token, and sends the tablet back to pairing.
- The LAN listener binds an **interface name**, not a fixed IP. It follows a DHCP
  address change every 10 seconds and rebinds automatically.
- Legacy saved addresses migrate to interface names.
- Listener status now reports the real socket: state, address, port, interface,
  error and last address change. It does not infer success from saved settings.
- Settings shows tablet troubleshooting for a Public Windows profile, firewall,
  guest/isolated Wi-Fi and VPNs.

### Doctor and diagnostics

- New read-only **Doctor** screen (`/doctor`, stethoscope icon in the top bar).
- It shows host status, version, schema, uptime and mode; stream state and
  reconnect count; real LAN listener state; event-bus counters including
  dropped work; and per-integration enabled state, health, last event and file
  counters (seen, hot, cold, skipped, newest ignored) when the host reports them.
- "Copy report" copies a redacted text report. Unknown values stay unknown.
- The host exposes `GET /api/v1/diagnostics` for bounded, redacted ingestion
  counts.

### Safety tests

- T13/T14 boundary regression tests cover outbound network attempts, child
  processes, the full route inventory, WebSocket message types and source-file
  integrity.
- The route inventory rejects any new route that looks like an agent-control or
  prompt path.
- Observed Claude Code and Codex fixture trees are hashed before and after
  observation to prove the adapters do not write, delete or modify source files.

### Incident fixtures

- Deterministic fixtures recreate the reported pattern: fifteen live Luna
  workers, one live DeepSeek worker, one live Claude orchestrator and a
  historical group of two failed OpenCode agents. These are test fixtures only.
  They are not a claim about any real provider.

## Upgrade and migration

- Settings migrate on start. A saved LAN address becomes the interface that owns
  it.
- Restart the host after enabling or disabling LAN, or after changing the
  interface.
- Re-pair a tablet when the host address (origin) changed or its token was
  revoked.
- A browser credential is stored per origin. The USB loopback page is trusted
  without one, so the USB check stores none. Only the Wi-Fi LAN origin requires
  pairing, and it is a different origin from the USB page. Keep content capture
  off during the check, because the reverse tunnel makes remote requests look
  like loopback and the loopback-only content rule does not apply. Remove the
  USB reverse rule after the check.

## Known limits

- LAN traffic is still plain HTTP in this build and is not encrypted. Captured
  conversation content is not sent to paired devices: content requests are
  loopback-only and the stream carries no message text. Metadata and short
  labels are sent, and with content capture on a label can repeat part of a
  prompt. Use a trusted local network.
- Some tools are detect-only. If a source does not expose a value, the dashboard
  shows unknown or unavailable, never a guessed zero.
- Latency depends on the source. Local JSONL and database observation can be
  near-real-time. Buffered or remote tools cannot show events the dashboard has
  not received.
- Content capture is off by default and remains bounded, in-memory and
  session-scoped.

## Commits in this release

From `git log --oneline main..HEAD`:

- `87bcc15` Integration: selectors rank and count by effective liveness
- `b83c84f` Integration: allowlist the read-only diagnostics route
- `c3d9f58` Merge v2/wp5b
- `c5aaa85` Merge branch 'v2/wp5a' into v2/int
- `39b6903` Merge v2/wp3
- `525b958` Merge branch 'v2/wp4' into v2/int
- `cf656ea` Merge branch 'v2/wp2' into v2/int
- `54bc3b3` Merge branch 'v2/wp7' into v2/int
- `ea81388` WP5b: interface-based LAN listener with migration, rebind and truthful status
- `97262ef` WP5a: crisp QR, paste-link onboarding, re-pair on revoked token, bounded reconnect
- `f333d90` WP3: host revision, authoritative groups/rollups/asOf patches, effective liveness, 1 s freshness tick, active-first retention
- `9f57afb` WP2: live-first Overview panel selection, pins, hysteresis, overflow line
- `bf65556` WP4: priority admission, retries, coalescing, explicit gap events
- `4a848d7` WP7: one-way boundary regression tests (T13/T14)
- `b51d200` WP0: incident fixtures, codex incident tests, copilot test timeout
