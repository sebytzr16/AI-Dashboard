# AI Dashboard V2 — User guide

AI Dashboard is a local, read-only status screen for AI coding agents. A small
host service on your computer watches the session files your tools already write.
Your tablet or browser shows the result over your local network.

It is an observer. It does not call any AI provider, run a local model, send
prompts, answer approvals or control an agent. Everything stays on your machine
and your LAN.

## Before you start

- **Node.js 24 or newer** on the computer that will run the host.
- A modern browser for the dashboard.
- Optional: an Android tablet, a USB cable and Android platform-tools (`adb`) for
  the one-time USB check.

## Install

```sh
git clone https://github.com/sebytzr16/AI-Dashboard.git
cd AI-Dashboard
npm install
npm start
```

Open **http://127.0.0.1:4317**.

`npm start` builds the contracts, the dashboard and the host, then starts the
host. The default listener is loopback only: `127.0.0.1:4317`.

To try it without a coding tool installed:

```sh
npm run demo
```

The demo opens at **http://127.0.0.1:5173** with synthetic data. Pick a scenario
with `AIDASH_SCENARIO` (`solo`, `founder`, `swarm20`, `unsupported`). In
PowerShell:

```powershell
$env:AIDASH_SCENARIO='swarm20'; npm run demo
```

Demo data is clearly labelled. It is not evidence about any real tool.

## First run

1. Open **http://127.0.0.1:4317** on the host computer.
2. The first-run wizard opens when no tool is enabled and no agent is known.
   It has four steps: **Detect tools**, **Choose what to monitor**,
   **Pair tablet**, **Done**.
3. On **Detect tools**, check that your coding tools are listed. The host only
   looks at the known tool locations. It does not scan your disks.
4. On **Choose what to monitor**, enable only the tools you use. Every tool is
   off until you turn it on. A detect-only tool is listed honestly: enabling it
   would start nothing.
5. Pair a tablet if you want one. You can skip this and do it later.
6. Finish setup. You can reopen the wizard from Settings at any time.

If the wizard does not open, use **Settings → Integrations**. Start a coding
session, then press **Rescan** if a tool is not listed yet.

## Pair the tablet over USB once

Use this as a quick first connection. It confirms the dashboard works on the
tablet before Wi-Fi is involved.

1. On the tablet, enable **Developer options** and **USB debugging**.
2. Install Android platform-tools on the computer. This provides `adb`.
3. Connect the tablet by USB and accept the debugging prompt.
4. Run:

   ```sh
   adb reverse tcp:4317 tcp:4317
   ```

5. Keep content capture off while the reverse rule exists. If **Content Capture**
   is on, turn it off in **Settings → Privacy** before you continue. The USB
   tunnel makes remote requests appear as `127.0.0.1`, so it bypasses the
   loopback-only content rule that normally protects captured chat. Turn capture
   back on only after you remove the rule.
6. On the tablet, open **http://127.0.0.1:4317** in Chrome.
7. Open a coding tool session on the computer. Check that the agent appears.

Loopback addresses are trusted by default, so the USB check needs no pairing
code and no token. That also means **any app on the tablet can open the full
dashboard, including captured chat, while the reverse rule exists**: the host
sees every request through the USB tunnel as `127.0.0.1`. You can point an app
at that address, so the device is effectively unauthenticated for as long as the
rule lives.

Remove the rule as soon as the check is done:

```sh
adb reverse --remove tcp:4317
```

The USB page stores no credential because loopback is trusted without one. Only
the Wi-Fi LAN address needs pairing, and it is a different browser origin, so
pair again over Wi-Fi.

## Pair over Wi-Fi

1. On the host, open **Settings → Local Wi-Fi Connection**.
2. Turn on **Local network (LAN)**.
3. Choose the network interface. **Automatic** follows the first physical private
   IPv4 interface. Pick your Wi-Fi or Ethernet adapter explicitly if you prefer.
   Virtual adapters (VPN, Hyper-V, Docker) are marked manual only.
4. Restart the host. LAN changes apply after a restart.
5. Check **Listener status**. The Local network listener should say
   **Listening** and show `address:port`. If it says failed, read the error.
6. Press **Pair a tablet**. A white QR card appears, with the invitation link and
   a 6-digit confirmation code below it.
7. On the tablet, scan the QR with the camera, or copy the invitation link and
   open it on the tablet. If you open `/pair` without a link, paste the full link
   into the invitation field.
8. Enter a device name and the 6-digit confirmation code. Press **Pair**.
9. After pairing, use **Install app** or **Add to Home Screen** to keep it one tap
   away.

The invitation is single-use and expires. Press **New invitation** if it runs
out. The paired-devices list on the host shows each device, when it was paired,
when it was last seen, and a **Revoke** button. Revoking removes access
immediately; the device must pair again.

If the host address changes, the host follows the saved interface and rebinds
automatically. Open the new address shown in Settings. Because the address is a
new origin, pair the tablet again.

## The screens

- **Overview** — KPI row, four agent or group panels, and a compact timeline.
  Panels follow live work. Pins are kept and labelled. Live agents that do not
  fit appear in an overflow line.
- **Performance** — tokens, cache, speed, context, latency and optional host
  resources.
- **Workflow** — tasks and stages across agents.
- **Timeline** — one stream of messages, tools, tasks, reviews, Git and health
  events, with filters.
- **Agent detail** — click an agent for its task, Git, logs, resources, events
  and chat.
- **Settings** — integrations, privacy, conversations, session, notifications and
  the Wi-Fi card.
- **Doctor** — read-only diagnostics. See below.

The top-bar connection pill shows **Live**, **Demo**, **Reconnecting** or
**Offline**. **Done Working for Today** ends the work session after a two-step
confirmation.

## Doctor

Open Doctor from the stethoscope icon in the top bar, or go to `/doctor`.

Doctor is read-only. It calls only local GET endpoints. It never changes a
setting, never sends a command to a tool, and never contacts a provider.

It shows:

- **Host**: status, version, schema version, uptime and mode.
- **Stream**: connection state and reconnect count.
- **LAN listener**: configured state, real socket state, address, port,
  interface and error. This is socket truth, not the saved setting.
- **Event bus**: ingestion counters, including dropped work from overload.
- **Integrations**: enabled state, adapter health, last event age, and file
  counters (seen, hot, cold, skipped, newest ignored) when the host reports them,
  plus any reported reason.

**Copy report** copies a redacted text report. It contains no prompts, no
conversation content, no tokens and no local paths. Values the host does not
report are shown as **unknown**, never as zero.

## Privacy and the one-way boundary

- **Observer only.** The host reads approved session files and databases
  read-only. It never writes, moves or deletes a monitored tool's files.
- **No provider traffic.** The dashboard makes no calls to any AI provider, does
  not read API keys or login tokens, and does not poll billing or quota APIs.
- **No local inference.** There is no local model, embedding or AI summary. All
  parsing is deterministic.
- **No control path.** There is no send, reply, approve, deny, cancel, resume,
  spawn or prompt-injection feature. You respond to an agent in the original
  tool.
- **No cloud, no analytics, no telemetry.** Nothing is sent to the internet.
- **Content is off by default.** Conversation capture is opt-in, bounded in RAM
  and scoped to the active work session. Changing the capture setting starts a
  new session and clears the current data.
- **Done Working for Today** closes the session and purges captured content.
- **Privacy mode** hides names, projects and paths on screen. Masking options are
  in Settings.
- **Paired device tokens** are stored as digests in your user profile:
  - Windows: `%APPDATA%\ai-dashboard\devices.json`
  - macOS and Linux: written with mode `0600`
- **LAN traffic is plain HTTP in this build.** It is not encrypted: any device
  that can sniff your Wi-Fi can read it. Use a trusted network. Do not use guest
  or public Wi-Fi.
- **Conversation content stays on the host.** The Chat Inspector reads captured
  prompts and responses only on this computer. The host refuses content requests
  that do not arrive over loopback, and the live stream never carries message
  text. A tablet paired over Wi-Fi does not receive captured chat.
- **Paired devices receive labels, not transcripts.** The stream carries
  metadata plus short labels such as agent names, task titles and milestone
  text. With content capture on, a title or agent name taken from the tool can
  repeat part of a prompt. With capture off, those labels stay generic.

## Troubleshooting

See [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).
