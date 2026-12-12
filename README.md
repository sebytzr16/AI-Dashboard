<div align="center">

# AI Dashboard

**Mission control for your AI coding agents.**
See Claude Code, Codex, OpenCode and more working live: tokens, speed, tasks, tools and alerts, on any screen you own.

![Overview: Claude Code, Codex and two OpenCode runs working at the same time](docs/screenshots/overview.png)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/agent.png" alt="Agent detail with the current task and its steps"><br><sub><b>Agent detail</b>: the current task, its steps and live progress</sub></td>
    <td width="50%"><img src="docs/screenshots/workflow.png" alt="Workflow pipeline"><br><sub><b>Workflow</b>: every task across all agents, from queued to completed</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/performance.png" alt="Performance"><br><sub><b>Performance</b>: tokens, cache and live speed per agent</sub></td>
    <td width="50%"><img src="docs/screenshots/timeline.png" alt="Timeline"><br><sub><b>Timeline</b>: one live stream of everything your agents do</sub></td>
  </tr>
</table>

![Node.js 24](https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![Platforms](https://img.shields.io/badge/runs%20on-Windows%20%7C%20macOS%20%7C%20Linux-8B5CF6)
![Screens](https://img.shields.io/badge/view%20on-phone%20%7C%20tablet%20%7C%20laptop%20%7C%20desktop-22D3EE)
![Local first](https://img.shields.io/badge/100%25-local%20%26%20read--only-10B981)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

</div>

---

## Why

When you run several AI coding agents at once (an orchestrator handing work to workers, reviewers checking it), you lose track fast. Which one is working? Which one is stuck? How many tokens has it burned? What step is it on?

AI Dashboard answers that at a glance. It reads the session files your tools already write, **read-only and on your own machine**, and turns them into a live control room.

## Built for an old tablet next to your desk, and for every other screen

The idea started with a simple wish: give that **old tablet in a drawer** a new job as an always-on status screen beside your workstation, in portrait or landscape.

But it is not tied to a tablet. **AI Dashboard works on anything with a web browser:**

| Where you look at it | Where it runs |
|---|---|
| 📱 Android and iPhone phones | 🪟 Windows |
| 📟 Android tablets and iPads, old or new | 🍎 macOS (Intel and Apple silicon, MacBook or iMac) |
| 💻 Laptops: Windows, MacBook, Linux, Chromebook | 🐧 Linux |
| 🖥️ Desktop monitors, a second screen, a TV browser | Anywhere Node.js 24 runs |

The layout adapts from a narrow phone to a wide monitor, and the Overview fits one screen without scrolling. You can **install it as an app** (Chrome, Edge and Safari's "Install" / "Add to Home Screen"), so it opens full screen like a native app.

## Features

- **Live agent panels**: status, model, tokens per second over the last minute, total tokens and a live chart for every agent.
- **Roles**: mark tools as **Orchestrator**, **Worker** or **Reviewer**. The Overview gives its panels to the orchestrator and to the agents that are actually running.
- **Current task and steps**: see what each agent is working on and which step it is on, with a progress ring.
- **Workflow pipeline**: queued, working, reviewing, blocked and completed tasks across all agents.
- **Performance**: input, output, cache read and cache write tokens, and live speed per agent.
- **Unified timeline**: messages, tool calls, tasks and health events from every tool in one stream, with filters.
- **Alerts**: stalled agents and repeated real tool failures (denied or cancelled tools do not count).
- **Exact numbers when the tool reports them**: every value is labeled exact, derived or estimated, so you know what to trust.
- **Privacy first**:
  - Every tool is off until you turn it on.
  - Reads are read-only and path-guarded.
  - Conversation content is opt-in.
  - Privacy mode hides names and paths on screen.
- **Phone and tablet pairing** over your local Wi-Fi with a one-time 6-digit code.
- **Demo mode** with realistic synthetic data, so you can try it without any AI tool installed.

### Supported tools

| Tool | Support |
|---|---|
| Claude Code (CLI and desktop app) | Live: tokens, model, tasks and steps, tools, context |
| OpenAI Codex | Live: tokens, model, tools |
| OpenCode | Live: exact session totals, tasks, tools |
| Cline, Roo Code, Kilo Code, Gemini CLI, Qwen Code, GitHub Copilot, LM Studio | Adapters included, less tested |

## Quick start

You need [Node.js 24](https://nodejs.org/) or newer. The commands are the same on Windows, macOS and Linux.

```sh
git clone https://github.com/sebytzr16/ai-dashboard.git
cd ai-dashboard
npm install
npm start
```

Open **http://127.0.0.1:4317**, then go to Settings → Integrations and turn on the tools you use.

Want to see it first, without any AI tool? Run the demo:

```sh
npm run demo   # synthetic data at http://127.0.0.1:5173
```

Demo scenarios can be picked with `AIDASH_SCENARIO` (`solo`, `founder`, `swarm20`, `unsupported`).

### Open it on a phone or tablet

- **Over Wi-Fi (any phone or tablet):**
  1. In Settings, turn on **Local network (LAN)**, pick your network interface and restart the host.
  2. Tap **Pair a tablet** and open the pairing link on the device.
  3. Enter the 6-digit code shown on your computer.
- **Over USB (Android):** run `adb reverse tcp:4317 tcp:4317`, then open http://127.0.0.1:4317 in Chrome on the device.

Then use your browser's **Install app** or **Add to Home Screen** to keep it one tap away.

## How it works

```
 Claude Code · Codex · OpenCode · ...      (session files on your disk)
                 │  read-only, path-guarded
                 ▼
        Host (Node.js, Fastify)            127.0.0.1:4317
        adapters → projection → alerts
                 │  REST + WebSocket
                 ▼
        Dashboard (React)                  any browser: phone, tablet, laptop, monitor
```

- `apps/host`: the local server. It holds the adapters for each tool, the live state, alerts and pairing.
- `apps/dashboard`: the web app. It uses React 18, zustand and uPlot.
- `packages/contracts`: the shared TypeScript types for events, the REST API and settings.

More detail: [architecture](docs/architecture.md), [telemetry capabilities](docs/telemetry-capabilities.md), [worker boundaries](docs/worker-boundaries.md).

## Privacy and security

- Everything stays on your machine. There are no accounts, no cloud and no analytics.
- The host listens on `127.0.0.1` only, unless you turn on LAN access.
- **LAN traffic is plain HTTP in v1.** Anyone who can watch your local network can read the pairing tokens and the dashboard metadata. Use LAN access only on a network you trust. TLS is planned.
- Paired devices are stored as digests in your user profile:
  - Windows: `%APPDATA%\ai-dashboard\devices.json`
  - macOS and Linux: the file is written with mode `0600`.
- Conversation content is off by default. Changing the capture setting starts a new work session and clears the current data.

## Development

```sh
npm run dev         # live mode with hot reload at http://127.0.0.1:5173
npm run typecheck   # all workspaces
npm test            # host and dashboard test suites
```

## Status

Version 1.0. The day-to-day setup it was tested on:
- Claude Code, Codex and OpenCode running at the same time;
- the host on a Windows 11 laptop;
- the dashboard on that laptop and on a Galaxy Tab S5e (Android, portrait and landscape).

The macOS and Linux paths are built in. Feedback from those platforms is welcome.

## License

[MIT](LICENSE)

---

**Keywords:** AI coding agent dashboard, Claude Code monitor, Codex monitor, OpenCode, GitHub Copilot, Cline, Gemini CLI, LM Studio, multi-agent monitoring, token usage tracker, tokens per second, LLM observability, local-first, self-hosted, privacy-first, second screen, tablet dashboard, PWA, Node.js, React, TypeScript.
