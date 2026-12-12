# AI Dashboard — User Guide

This guide matches the code in this repository. AI Dashboard is a local, read-only observer for AI coding
agents. The host runs on your computer, reads the session files and databases your tools already write, and
serves a dashboard to a browser on the same machine or on your local network.

It is a one-way instrument panel:

- No provider API calls, no model inference, no analytics and no update checks.
- No commands, messages, approvals, cancels or retries are sent to a monitored tool.
- Monitored files, databases and tool configuration are never written to.
- Unknown values stay unknown. They render as `—` or "Not available", never as `0`.

You still interact with Claude Code, Codex, OpenCode and every other tool in its own window. AI Dashboard only
shows what those tools already report.

---

## 1. Install

### Requirements

- Node.js 24 or newer (`package.json` requires `>=24.0.0`).
- npm.
- Git if you are cloning the repository.
- A modern browser for the dashboard.
- Optional: an Android tablet, a USB cable and Android platform-tools (`adb`) for the one-time USB check.

### From a clone

```sh
git clone https://github.com/sebytzr16/ai-dashboard.git
cd ai-dashboard
npm install
npm start
```

`npm start` builds the shared contracts, the dashboard and the host, then starts the host service. Open:

```
http://127.0.0.1:4317
```

The host serves the built dashboard on that address by default, and the default listener is loopback only:
`127.0.0.1:4317`. It starts a monitoring **WorkSession** automatically when it launches, so there is no "start
monitoring" button to press on first run.

### Demo without any installed tool

```sh
npm run demo
```

The demo starts the host and the Vite dashboard with the synthetic mock source. Open `http://127.0.0.1:5173`
(the Vite dashboard); the host still runs on `4317`. The dashboard shows a **Demo mode** banner, and the
connection pill reads **Demo** instead of **Live**.

Choose a scenario with `AIDASH_SCENARIO`. Available values are `solo`, `founder` (the default), `swarm20` and
`unsupported`:

```sh
# macOS / Linux
AIDASH_SCENARIO=swarm20 npm run demo

# Windows PowerShell
$env:AIDASH_SCENARIO='swarm20'; npm run demo
```

Demo data is synthetic. It is not a claim about a real provider or a real installed tool.

### Development with hot reload

```sh
npm run dev
```

This starts the host and the Vite dashboard with hot reload at `http://127.0.0.1:5173`. It is for development,
not the daily setup; use `npm start` for normal use.

### Where AI Dashboard keeps its own data

Settings, integration enablement and paired-device identities are stored per user:

- Windows: `%APPDATA%\ai-dashboard\`
- macOS / Linux: `$XDG_CONFIG_HOME/ai-dashboard/` or `~/.config/ai-dashboard/`

The files are `settings.json`, `integrations.json` and `devices.json`. `devices.json` stores SHA-256 digests of
device tokens, not the tokens themselves. Captured conversation content is not written to these files.

Anonymous aggregate retention is off in the standard `npm start` path. Only when it is enabled in the host
configuration does the host create a SQLite database at `~/.ai-dashboard/aggregate-history.sqlite` on macOS/Linux
(`%USERPROFILE%\.ai-dashboard\aggregate-history.sqlite` on Windows), or at the configured database path
(`dbPath`). This file lives in its own `.ai-dashboard` directory — note the leading dot, unlike the
`ai-dashboard` configuration directory above. It holds anonymized WorkSession token and latency totals with no
agent, project or conversation identities.

### Optional checks

```sh
npm run typecheck
npm test
```

---

## 2. First run on the laptop (live data)

Live integrations are **opt-in**. In live mode no adapter reads a tool's session data until you enable it;
discovery may still check whether the tool is installed.

1. Start the host with `npm start` and open `http://127.0.0.1:4317`.
2. If no tool is enabled yet, the Overview says **No agents detected yet**. Select **Open settings**.
3. On the Settings screen, the first-run setup wizard opens automatically when no integration is enabled and
   no agent has been observed (once per browser; the choice is remembered locally). You can also open it at any
   time with **Run setup**. The wizard has four steps:
   **Detect tools → Choose what to monitor → Pair tablet → Done**.
4. **Detect tools** lists what discovery found on this computer. Discovery only looks at the paths known for
   each catalogued tool; it never edits their configuration. Use **Rescan** after opening a coding tool.
5. **Choose what to monitor** shows a switch only for tools with live telemetry. Tools without a live adapter
   are listed honestly as **Detected, no live telemetry** or **Detection only**; enabling them would start
   nothing, so they have no switch. DeepSeek Harness is detection-only — DeepSeek sessions appear through the
   OpenCode adapter when that tool exposes them.
6. Turn on the tools you use. The choice is saved in `integrations.json` and survives restarts. Enabling a tool
   starts its passive adapter for the current WorkSession immediately.
7. **Pair tablet** is optional; skip it if you only use this computer. **Done** returns to the dashboard.

If the wizard does not open, use **Settings → Integrations**. Start a coding session, then press **Rescan** if a
tool is not listed yet.

### Tools with live adapters

Claude Code, Codex, OpenCode, Gemini CLI, Qwen Code, GitHub Copilot CLI, LM Studio, Cline, Roo Code and Kilo
Code have adapters in this build. Other catalogued tools are detection-only examples: DeepSeek Harness, Cursor,
Windsurf, Continue, Aider, Ollama, Claude Desktop and others. A detected tool with no live adapter is shown as
**Detected, no live telemetry** / **Detection only**, never as live.

### Roles

In **Settings → Connected Coding Tools**, each live tool has a **Role** selector:
**Orchestrator**, **Worker**, **Reviewer** or **None**. A child agent of another agent is always shown as
**Subagent**. The Overview gives its automatic panels to a live orchestrator first, then to live teams and
agents. An explicitly pinned panel is labelled **Pinned** and is not displaced by automatic ranking.

### What happens on the next launch

The host opens a fresh WorkSession when it starts. The dashboard reconnects automatically. Settings, paired
devices and panel pins are kept; session data is ephemeral.

---

## 3. Tablet setup: USB once, then Wi-Fi

The tablet is a thin browser client. It shows the same host, over USB once for a quick check, then over your
local Wi-Fi for daily use.

## Pair the tablet over USB once

This verifies the dashboard and the tablet browser before you touch LAN or Windows firewall settings.

1. Enable **Developer options** and **USB debugging** on the tablet, then connect it to the PC. This provides
   `adb` through Android platform-tools; accept the debugging prompt.
2. On the PC, run:

   ```sh
   adb reverse tcp:4317 tcp:4317
   ```

3. Keep content capture off while the reverse rule exists. If **Content Capture** is on, turn it off in
   **Settings → Privacy** before you continue. The USB tunnel makes remote requests appear as `127.0.0.1`, so it
   bypasses the loopback-only content rule that normally protects captured chat. Turn capture back on only after
   you remove the rule.
4. On the tablet, open `http://127.0.0.1:4317` in Chrome.
5. Open a coding tool session on the computer. Check that the agent appears.

The USB path reaches the host through loopback, so no pairing is needed. Loopback addresses are trusted by
default, so the USB check needs no pairing code and no token. That also means **any app on the tablet can open
the full dashboard, including captured chat, while the reverse rule exists**: the host sees every request
through the USB tunnel as `127.0.0.1`. You can point an app at that address, so the device is effectively
unauthenticated for as long as the rule lives.

Keep the tablet on this path only to test screens, layout and touch targets. It is not the daily wireless setup.

Remove the rule as soon as the check is done:

```sh
adb reverse --remove tcp:4317
```

The USB page stores no credential because loopback is trusted without one. Only the Wi-Fi LAN address needs
pairing, and it is a different browser origin, so pair again over Wi-Fi.

## Pair over Wi-Fi

1. **On the PC**, open **Settings → Local Wi-Fi Connection**.
2. Turn on **Local network (LAN)**.
3. Choose **Network interface**:
   - **Automatic** follows the primary private IPv4 interface.
   - A named interface is followed if its DHCP address changes.
   - Virtual interfaces are marked **virtual — manual only**.
4. The card warns **Restart the host to apply**. Stop the host and run `npm start` again.
5. Confirm the **Listener status** row reads **Listening** and shows the address, for example
   `http://192.168.1.20:4317`. Open that address on the tablet. The host also shows **The tablet may not reach
   this computer** with a checklist when the listener or Windows network profile looks wrong:
   - set the Wi-Fi network to **Private** in Windows;
   - allow Node.js on **Private** networks in Windows Defender Firewall;
   - use the same Wi-Fi network, not a guest or isolated network;
   - disconnect or allow local traffic through a VPN.

6. **On the PC**, in the same card, select **Pair a tablet**. This button is only available on the host's own
   loopback browser session; a tablet cannot start pairing. A single-use invitation appears with:
   - a white QR card with dark modules and a four-module quiet zone;
   - the full invitation link;
   - a separate six-digit confirmation code.

   The invitation expires after about two minutes. Use **New invitation** to replace it. The invitation secret
   travels in the URL fragment (`/pair#…`), not in the query string.

7. **On the tablet**, either scan the QR code with the camera, or open `http://<PC-LAN-IP>:4317/pair` and paste
   the full invitation link (including the part after `#`). Enter a device name and the six-digit confirmation
   code, then **Pair**.

   If the link is expired, already used, or the confirmation code is wrong, the screen asks you to check the
   code or create a fresh invitation on the PC. Three wrong confirmation codes invalidate the invitation.

8. After **Paired**, select **Open dashboard**. The tablet stores its device token in browser `localStorage`
   under `aidash.token` and sends it as a bearer token on every request. It stays paired until you revoke it.
   Over plain LAN HTTP, anyone who captures that token can replay it against the host until the device is
   revoked. After using the tablet on a network you do not trust, revoke the device on the PC
   (**Settings → Local Wi-Fi Connection → Paired devices → Revoke**, see 3.4).

9. To keep it one tap away, use Chrome's **Add to Home screen / Install**. The Settings copy says installation
   works on `localhost` or HTTPS. On plain LAN HTTP, Chrome may not offer installation.

### 3.3 Kiosk behaviour on the tablet

- **Keep screen on** is a Settings toggle, on by default. It holds a screen wake lock while the page is
  visible. On plain LAN HTTP the Wake Lock API is unavailable; the screen explains this and suggests Android's
  **Developer options → Stay awake**, or opening the dashboard over USB (`localhost`).
- The top bar has a fullscreen button when the browser supports it.
- The dashboard has a **Motion** setting: follow the system preference, reduce motion, or allow motion.
- Charts repaint at most once per second. There is no WebGL.

### 3.4 Pairing, addresses and revocation

- The device token belongs to the page origin. If the PC's LAN address or port changes, open the new address
  and pair again; a token from the old origin is not reused.
- Revoke a device on the PC at **Settings → Local Wi-Fi Connection → Paired devices → Revoke**. Revocation takes
  effect immediately and the device must pair again.
- To drop a stale token on the tablet, clear the site's storage in Chrome, then pair again. There is no
  dashboard "forget host" button.

### 3.5 LAN transport in this build

LAN traffic is **plain HTTP**. Pairing tokens and dashboard metadata are visible to a network observer. Use LAN
access only on a network you trust. TLS is not implemented in this build. Captured conversation content is
loopback-only (see the privacy section), so do not expect the Chat tab to work on the tablet over LAN.

---

## 4. Screens

### Top bar

- **AI Dashboard** brand and project switcher. The project switcher scopes Performance and Workflow; **All
  projects** shows everything.
- Tabs: **Overview**, **Performance**, **Workflow**, **Timeline**.
- **Connection pill**: `Live`, `Demo`, `Connecting`, `Reconnecting` or `Offline`.
- Fullscreen button when the browser supports it.
- **Privacy mode** eye toggle.
- **Alerts** bell with an active-alert count; it opens the Timeline.
- **Doctor** stethoscope button, opening the read-only Doctor screen.
- **Settings** gear.
- **Done Working for Today** on the top bar; the tablet bottom navigation repeats it.

### Overview

The default screen. It is designed to fit without scrolling.

- Summary tiles: **Total tokens**, **Tokens/s** (mean over the last minute when sample data exists), **Active
  agents**, **Estimated cost**, **Context avg**, **Alerts**.
- Four configurable panels. Automatic slots prefer a live orchestrator, then live teams and agents; finished
  or historical agents only fill what live work leaves uncovered. A panel can be pinned to an agent or group
  with the pin control; pinned panels are labelled **Pinned** and can be unpinned to fill automatically. An
  empty slot shows **Add a panel**.
- A group panel shows its subagents with status, worktree, tokens/s and context, plus group totals.
- Live agents not represented by any panel appear in an overflow line: `N more active agents`.
- **Unified Timeline** strip at the bottom, with an event-category filter.
- Empty states offer **Open settings** or **Retry now**; they never show fabricated progress.

### Performance

Usage and throughput for the current WorkSession.

- Time period buttons: **Session**, **Today**, **History**. Detailed per-agent metrics are available for the
  current session. In the standard launcher, anonymous history retention is off; Today and History show an
  **aggregate-only** notice rather than inventing detailed history.
- Filters: provider, model, agent, project.
- KPI row: Total tokens, Input, Output, Cache read, Cache write, Avg tokens/s, Est. cost, Errors.
- Panels: **Live speed** (tokens/s over the last minute), **Token breakdown** (by model, provider, agent
  share), **Context occupancy**, **Timing** (first-token and request duration where reported), **Quotas**
  (only values the source reports), **Local resources** (opt-in CPU/RAM/GPU sampling per process).
- An agent idle for the last minute legitimately shows no live sample.

### Workflow

The task pipeline for the current WorkSession.

- KPI row: active agents, total tokens, tokens/s, active alerts, review requests.
- **Workflow Progress** stages: **Queued**, **Working**, **Reviewing**, **Blocked**, **Completed**. Select a
  stage to filter the task list.
- **Tasks** list with status **Queued**, **Working**, **Reviewing**, **Blocked**, **Completed**, **Failed** or
  **Unknown**. The five progress stages count only the five matching statuses; failed and unknown tasks can
  still appear in the task list but are not one of those stages.
- Selected-agent card: current task, worktree branch, tokens/s over the last minute, total tokens, context and
  a one-minute trend. **Open chat** opens the agent's Chat tab.
- **Git / Worktree** panel: branch, dirty flag, changed files, insertions and deletions when the source
  reports them. Attribution is display-only; the dashboard does not infer ownership from an overlapping path.
- **Agent relationships** from reported parent/child links. Flat agents stay flat; the dashboard does not
  invent a hierarchy.
- **Agent Events** for the selected agent.
- A bottleneck banner appears only from real counts, for example tasks waiting for review or tasks blocked for
  more than ten minutes.

### Timeline

**Activity Timeline** is the unified, chronological feed.

- Ranges: **Live**, **15m**, **1h**, **4h**, **24h**.
- **Pause / Resume** freezes the visible list and counts new events until you resume.
- Filters: agent, event category (Task, Progress, Review, Code, Alert, Tool, Git, Health), tool, project,
  severity, and a title search.
- **Load older** pages through the retained event ring.
- **Events per minute** histogram covers only the observed span. Minutes with no recorded event inside that
  span are gaps, not a claim of "no activity" outside it.
- **Activity by Type** donut covers the last 15 minutes.
- Event detail is metadata only: prompts, responses and tool output stay out of the timeline.
- Sidebar: **Work session** status and elapsed time, **Agents** with status and context, and session tokens,
  estimated cost and tasks done.

### Agent detail

Open an agent from a panel, a task, a relationship row, or `/agents/<id>`. Tabs:

**Overview**, **Task**, **Git**, **Logs**, **Resources**, **Events**, **Chat**.

- **Chat** is the read-only **Chat Inspector** for the current WorkSession. It requires conversation capture to
  be on. It loads the last 10, 25 or 50 captured messages, marks truncated/redacted entries, and supports expand
  and copy. Content is available only on the host PC over loopback; on a tablet over LAN the tab explains that
  captured content is loopback-only.
- **Logs** is a tool-event log for the agent, not the host process log.
- Every agent page ends with a read-only reminder: the dashboard never sends prompts or commands to tools.

### Settings

Six cards, plus **Run setup**:

1. **Connected Coding Tools** — read-only discovery, version, health, last seen, capability summary, per-tool
   enable switch and role. **Rescan** re-runs discovery. Detection-only tools are grouped separately.
2. **Local Wi-Fi Connection** — LAN toggle, network interface, live listener status, Windows troubleshooting,
   **Pair a tablet**, the invitation QR/link/confirmation code, and paired devices with revocation. These are
   host-PC controls; a tablet sees **Change this on the host PC** where appropriate.
3. **Privacy & Data** — **Privacy Mode**, **Hide project names**, **Mask code snippets**, **Conversation
   capture**. Changing capture is confirmed first because it clears the current session's dashboard history and
   starts a new WorkSession.
4. **Notifications** — five preference checkboxes (agent errors, stalled agents, task completions, context
   warnings, budget/token alerts) and the context-warning threshold (default 85%). Only the threshold changes
   behaviour: the context alert rule uses it. This host saves the five checkboxes in `settings.json` but does
   not use them to filter alerts in this build, and there is no OS or browser push channel. No numeric token
   budget is stored, so the budget switch has nothing to compare against. See Known limitations.
5. **Temporary Conversations** — **Auto-delete after** and **Maximum storage** selections. Both are saved to
   `settings.json` but this host does not apply them in this build: they change neither retention nor the
   buffer size. Storage used this session is not reported by the host and shows as not available. Captured
   content is held only in bounded host memory per WorkSession: at most **1 MiB in total**, at most
   **256 messages**, and each message is truncated to at most **16 KiB**. All three caps apply at the same
   time; the oldest messages are evicted first. Contents are cleared when capture changes or the session ends.
6. **Session Management** — current session status, start time, elapsed time, capture state, **Done Working for
   Today**, Motion, hardware-sampling opt-in, **Keep screen on**, and fullscreen/install guidance.

### Doctor

Open Doctor from the stethoscope icon in the top bar, or go to `/doctor`.

Doctor is read-only. It calls only local GET endpoints. It never changes a setting, never sends a command to a
tool, and never contacts a provider.

It shows:

- **Host**: status, version, schema version, uptime and mode.
- **Stream**: connection state and reconnect count for this tab.
- **LAN listener**: configured state, real socket state, address, port, interface and error. This is socket
  truth, not the saved setting.
- **Event bus**: ingestion counters, including work dropped from overload.
- **Integrations**: enabled state, adapter health, last event age, and file counters (seen, hot, cold, skipped,
  newest ignored) when the host reports them, plus any reported reason.

**Copy report** copies a redacted text report. It contains no prompts, no conversation content, no tokens and no
local paths. Values the host does not report are shown as **unknown**, never as zero.

### Pair screen

`/pair` is standalone and has no dashboard chrome.

- With a valid QR fragment, it asks for a device name and the six-digit confirmation code.
- Without a fragment, it offers onboarding: paste the complete invitation link, then enter the device name and
  code.
- On success it shows **Paired** and an **Open dashboard** button.
- A revoked tablet is sent back here with **This tablet is no longer authorized. Pair again.**

---

## 5. What the statuses and labels mean

### Agent statuses

The status chip always carries text and a dot, never colour alone. The host keeps the **last reported status**
and a computed **effective status**; the dashboard shows the effective status.

| Label | Meaning |
| --- | --- |
| **Connecting** | The adapter or agent is starting; no work has been reported yet. |
| **Active** | The source reports the agent working. |
| **Awaiting tool** | The agent is waiting for a tool result. |
| **Awaiting agent** | The agent is waiting for another agent. |
| **Idle** | No current work is reported. A finished turn can display as idle because a completed turn is not a terminated agent. |
| **Blocked** | The source reports a blocked state (for example, waiting on input, a permission or a dependency). The dashboard does not infer this from silence. |
| **Completed** | A terminal completed state reported for the agent. |
| **Failed** | A terminal failure reported by the source. A single tool failure does not automatically make the agent failed. |
| **Cancelled** | A terminal cancellation reported by the source. |
| **Disconnected** | The source connection is gone; the last observation may be old. |
| **Unknown** | The source did not provide a usable state. |
| **Stale** | A passive log source has been quiet for at least the stall threshold (default 5 minutes). This is derived, reversible evidence — not proof of failure or completion. |

### Integration states

| Label | Meaning |
| --- | --- |
| **Connected** | The adapter is healthy and reporting. |
| **Connecting** | The adapter is starting. |
| **Degraded** | The adapter reports degraded or failed health, or an enabled connection is disconnected; a reason may be shown. |
| **Detected, not enabled** | Discovery found the tool, but you have not opted in. |
| **Not found** | Discovery did not find this tool. |
| **Detection unavailable** | Discovery itself failed; the tool's presence is unknown. |
| **Detected, no live telemetry** / **Detection only** | The tool is installed but has no live adapter in this build. |

### Listener and session states

- Listener: **Listening**, **Off**, or **Failed (error code)**.
- WorkSession: **Active**, **Closing**, **Closed**.
- Task: **Queued**, **Working**, **Reviewing**, **Blocked**, **Completed**, **Failed**, **Unknown**.

### Quality markers

Every metric carries a quality marker. Exact values render no extra badge; other qualities always show text.

| Marker | Meaning |
| --- | --- |
| *(no badge)* | **exact** — the source reported the value directly. |
| **derived** | Calculated from reported values, such as a window mean. |
| **est.** | An estimate, such as a cost from a pricing table. |
| **stale <age>** | The last observation is delayed by the shown age. |
| **?** / **—** / **Not available** | The source does not provide the value. The dashboard never substitutes zero. |

Hover or focus the marker or the value for the reason. For example, "Token totals are not reported by this
source", "Context capacity is not reported for these agents" or "No pricing data for this source".

### Connection pill and banners

| State | Meaning |
| --- | --- |
| **Live** | A WebSocket snapshot has arrived from a live host. |
| **Demo** | The host is serving the synthetic demo source. |
| **Connecting** | The first connection attempt is in progress. |
| **Reconnecting** | The transport dropped; the client is retrying with capped backoff. Live values may be out of date. |
| **Offline** | No host connection. |

Banners also report **Some events are unavailable** after a gap, **Host capacity reached** when observations
were dropped, and **Demo mode** when synthetic data is shown.

### Alerts

Alerts are evidence-based; silence alone never proves failure or completion.

| Rule | Raises when |
| --- | --- |
| **Context near limit** | Reported context usage is at or above the configured threshold (default 85%). Warning. |
| **Repeated tool failures** | Three real tool failures for one agent within five minutes. Denied, interrupted and cancelled tool calls are excluded. Critical. |
| **Adapter degraded / failed** | An adapter reports degraded (warning) or failed (critical) health. Resolves when the adapter reports healthy or disconnected. |
| **Agent possibly stalled** | A known-running agent has no observable activity for the stall threshold (default 5 minutes). Warning; resolves when its status changes or activity resumes. |

Alerts appear as the **Alerts** tile on the Overview, the bell badge, the Workflow KPI row and **ALERT** events in
the Timeline. This build has no separate alert inbox, acknowledgment button or OS notification channel. The bell
opens the Timeline.

---

## 6. Privacy and data model

### Observer-only, local-first

- The host binds `127.0.0.1:4317` by default. A second LAN listener exists only after you enable LAN for a
  chosen private interface.
- Sources are read-only. Adapters read approved files and databases, path-guarded and bounded; they do not
  write, delete, move or rewrite them.
- No provider API, inference, embeddings, summarisation or model call is made. No external service, analytics
  or update check is contacted.
- There is no control path: no send, reply, approve, deny, retry, cancel, pause, resume, spawn, edit-plan,
  apply-patch, commit or merge action against a monitored agent.
- The dashboard does not inject prompts, instructions, skills, MCP tools or extra context into a coding tool.

### Opt-in reads

- Live telemetry is disabled until you enable each tool. Disabling a tool stops its adapter and drops pending
  events from it.
- Discovery only checks known catalogued paths and reports metadata. It never edits tool configuration.
- Role changes, panel pins, privacy settings and notification preferences are dashboard-local and never
  propagate back to a coding tool.

### Conversation content

- **Conversation capture is off by default.** Turning it on or off is confirmed first because it clears the
  current WorkSession's dashboard history and starts a new WorkSession.
- Captured prompts, responses and tool output live only in bounded host memory, scoped to the active
  WorkSession. They are not written to `settings.json`, the optional aggregate-history SQLite database, logs,
  URLs or service-worker caches.
- The **Chat Inspector** reads only the current WorkSession. Content reads are loopback-only: on the LAN tablet
  the tab shows that captured content is available only on the host PC over loopback.
- **Privacy mode** is a display transform. It hides agent names, project names, file paths, task titles and
  captured content on every screen; it does not change the underlying snapshot. Turning it off restores the
  labels. **Hide project names** and **Mask code snippets** are separate toggles.
- **Done Working for Today** is a two-step destructive confirmation. It ends the WorkSession, deletes its
  collected prompts, responses, timeline details and session data, and resets connected browsers. It does not
  touch original coding-tool histories, source code or Git worktrees. Paired devices and settings are kept.
- The host opens a WorkSession at startup. After you end one, restart the host to begin a new monitoring
  session; this screen only ends the current one.
- **Paired devices receive labels, not transcripts.** Conversation content stays on the host; a paired device
  does not receive captured chat. The live stream carries metadata plus short labels such as agent names, task
  titles and milestone text, and never carries message text. With content capture on, a title or agent name taken
  from the tool can repeat part of a prompt. With capture off, those labels stay generic.

### Paired-device credentials

- Paired device tokens are stored as digests in your user profile:
  - Windows: `%APPDATA%\ai-dashboard\devices.json`
  - macOS and Linux: written with mode `0600`
- **LAN traffic is plain HTTP in this build.** It is not encrypted: any device that can sniff your Wi-Fi can
  read it. Use a trusted network. Do not use guest or public Wi-Fi.

### Anonymous history

Anonymous aggregate retention exists in the host code, but the standard `npm start` path does not enable it and
there is no Settings switch. Performance shows an aggregate-only notice for **Today** and **History** rather than
inventing detailed history.

### LAN encryption

LAN transport is plain HTTP in this build. Pairing and metadata are visible to a network observer; TLS is not
implemented. Do not send captured content over LAN HTTP. The Settings card states: local network only, no
internet required, traffic is not encrypted on plain HTTP (metadata only).

---

## 7. Troubleshooting

See also [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).

### Diagnostics (Doctor and host endpoints)

The **Dashboard Doctor** screen (see section 4) is the in-app read-only diagnostic view. It shows host, stream,
LAN listener, event-bus and per-integration file counters, and its **Copy report** action produces a redacted
report. When the app itself will not load, use the host-side checks below:

- **Settings → Connected Coding Tools** (on the host PC): version, health chip, last seen, capability summary,
  reason and **Rescan** for each tool.
- **Settings → Local Wi-Fi Connection** (on the host PC): real listener state, bound address, network profile and
  Windows checklist; paired devices are listed separately.
- **Host health endpoints**, opened on the host PC:
  - `http://127.0.0.1:4317/api/v1/health` — overall status, version and schema version. This endpoint is public:
    it answers without a token on both the loopback and the LAN listener.
  - `http://127.0.0.1:4317/api/v1/diagnostics` — bounded ingestion statistics (accepted, duplicates, retries,
    overloads, gaps, late discards, last overload time). It is allowed without a token from the host PC
    (loopback) only; on the LAN listener it needs a paired device token and otherwise answers 401/403. There is
    no dashboard link to it.
- **From the tablet**: `127.0.0.1` on the tablet is the tablet itself, not the PC. Use the address shown under
  **Listener status** on the PC, for example `http://192.168.1.20:4317/api/v1/health`; a health response proves
  the LAN listener, host firewall and Wi-Fi path work. If it fails, use the checklist below and the pairing
  errors.
- **Screen retry controls**: **Retry now** when no snapshot is available, **Rescan** in Settings, and the
  reconnect banner while the stream recovers.
- **The host terminal** for startup errors. Host logs are not shown in the dashboard UI.

### Common problems

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| **Not connected to the host** or **Waiting for the host** | The host is not running, or the browser is on the wrong address. | Start the host with `npm start`. On the host PC open `http://127.0.0.1:4317`; on the tablet open the PC's LAN address from **Listener status**. If the terminal shows the port is in use, stop the process using `4317`. |
| Connection pill flips to **Reconnecting** | The host restarted, the network dropped, or the tablet slept. | Wait for the bounded reconnect; on a screen with no snapshot use **Retry now**. Check the host terminal. |
| **Offline** with no snapshot | No connection and no cached snapshot. | Start the host. If the host is running, check the address and firewall. |
| **No coding tools detected** | The tool has not run on this computer, is installed in a non-catalogued location, or discovery failed. | Run the tool once, then **Rescan**. Check that its standard config directory exists. Detection-only tools are listed without enable switches. |
| **Detected, no live telemetry** | The tool is installed but this build has no adapter for it. | Use a tool with a live adapter, or rely on the detection-only listing. Do not expect telemetry. |
| **No agents detected yet** | No live integration is enabled, or the tool has not written a session in this WorkSession. | Enable the tool in Settings. Keep the host and the WorkSession open while you work. Try `npm run demo` to verify the UI with synthetic data. |
| **Change this on the host PC** | You tried a host-only control from the tablet. | Open Settings in the host PC's own browser on `127.0.0.1:4317`. |
| **Restart the host to apply** | LAN enablement, interface or port changed but the listener still runs the old configuration. | Stop the host and run `npm start` again. |
| **LAN interface unavailable** | No private IPv4 address resolved for the saved interface. | Pick an available interface (or Automatic), save, and restart the host. |
| **The tablet may not reach this computer** | Listener not listening, or Windows profile is Public. | Set the network to Private, allow Node.js on Private networks, use the same non-guest Wi-Fi, and disconnect VPNs that hide the LAN. |
| **Pairing could not be started** / LAN unavailable | LAN access is off, or no private LAN address resolved, so there is no address to advertise. | Enable **Local network (LAN)**, choose a real private interface, restart the host, then create the invitation. |
| Pairing screen says the invitation is invalid/expired | The invitation is single-use, expired after about two minutes, or had three wrong confirmation codes. | Create a fresh invitation on the PC and pair again. |
| **Too many attempts, wait a minute** | Pairing rate limit. | Wait one minute and retry. |
| **Cannot reach the host; check you are on the same Wi-Fi** | The tablet cannot reach the host address. | Verify the PC address shown under Listener status; check Wi-Fi, firewall and VPN. Test `http://<PC-IP>:4317/pair` in the tablet browser. |
| Tablet shows **Not connected to the host** after opening `127.0.0.1:4317` | On the tablet, `127.0.0.1` is the tablet itself, not the PC. | Open the PC's LAN address from **Listener status**, for example `http://192.168.1.20:4317`. |
| **This link is for another address: open it directly** | A pasted invitation link was not for the current page origin. | Open the invitation link itself on the tablet; do not paste it into a page served from a different address. |
| **This tablet is no longer authorized. Pair again.** | The device was revoked, or its token is no longer accepted. | Pair again from the PC. Revoked tokens are not reused. |
| **Paired, but this browser could not save the device token** | Browser storage is blocked (private browsing, site storage disabled). | Allow site storage, then pair again. Revoke any unused device entry on the PC. |
| Chat tab says conversation capture is off | Capture is off for this WorkSession. | Enable **Conversation capture** in Settings and confirm the session reset. |
| Chat tab says content is available only on the host PC over loopback | You are viewing from the tablet/LAN. | Use the Chat tab on the host PC. LAN content is deliberately not served. |
| **Some events are unavailable** | A stream gap or reconnect exceeded the retained window. | Dismiss the banner; the dashboard has already requested a fresh snapshot. If it repeats, check host health and load. |
| **Host capacity reached** | The host dropped observations at its bounded capacity. | Reduce concurrent noisy sources or restart the host; the banner reports how many agent and task observations were dropped. |
| Values show `—` or **Not available** | The source did not report the value, or there is no pricing/context/capacity data. | This is intentional: unknown is not zero. Check the tool's capability summary in Settings. |
| Performance shows "No samples yet" | The agent was idle during the one-minute window. | Work in the tool, then look again. This is a live-window view, not a whole-session total. |
| Today/History shows an aggregate-only notice | Detailed history is not retained in the standard launcher. | Switch to **This session**. |
| Alert switches do not stop alerts or produce desktop notifications | This build applies the context threshold only; the five checkboxes are saved but not used to filter alerts, and there is no OS/browser push channel. | Watch the Overview Alerts tile, the bell badge and ALERT timeline events. |
| Tablet screen sleeps | Plain LAN HTTP cannot use the Wake Lock API. | Enable Android **Developer options → Stay awake**, or use the USB/localhost path. |

### Resetting configuration

If you need to reset host configuration, stop the host first. The per-user files are
`settings.json`, `integrations.json` and `devices.json` under `%APPDATA%\ai-dashboard\` (Windows) or
`$XDG_CONFIG_HOME/ai-dashboard/` / `~/.config/ai-dashboard/` (macOS/Linux). Deleting `devices.json` removes
paired-device digests; every paired tablet must pair again. Deleting `integrations.json` turns all live tools
back off. If anonymous aggregate retention was enabled, `~/.ai-dashboard/aggregate-history.sqlite` (or the
configured database path) holds the retained anonymous totals; deleting that database, including any `-wal` and
`-shm` files beside it, removes only those totals. It contains no conversation content, device token or pairing
data. Do not delete monitored tools' own files or configuration.

### Known limitations in this build

- No TLS; LAN HTTP is metadata-only. A captured device token can be replayed until the device is revoked.
- No alert inbox or acknowledgment UI, and no OS notifications. The five Notifications checkboxes are saved but
  this host does not use them to filter alerts.
- The Temporary Conversations **Auto-delete after** and **Maximum storage** selections are saved but not applied
  by this host in this build; captured content is bounded in memory per WorkSession instead.
- No start-session button; a new WorkSession begins when the host starts.
- No in-app camera scanner on the tablet; scan with the Android camera or paste the invitation link.
- Conversation content is loopback-only and requires capture to be on.
- DeepSeek Harness is detection-only; DeepSeek sessions are visible only through another adapter that reports
  them, such as OpenCode.
