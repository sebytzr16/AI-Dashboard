# AI Dashboard V2 — Troubleshooting

Start with the Doctor screen on the host. It shows whether the host, stream,
LAN listener, event bus and integrations are actually working. Doctor is
read-only, and **Copy report** produces a redacted report you can share.

## The tablet cannot open the dashboard

Work through these checks in order. Most connection failures are one of them.

### 1. Are the tablet and the computer on the same network?

Use the same Wi-Fi or LAN. A guest Wi-Fi network is usually isolated from the
main network. A phone hotspot is fine, but both devices must be on it.

### 2. Is LAN access on and is the listener actually listening?

On the host open **Settings → Local Wi-Fi Connection**.

- **Local network (LAN)** must be on.
- The panel may say **Restart the host to apply**. Restart the host.
- Under **Listener status**, the **Local network** row must say **Listening** and
  show an `address:port`.

If it says **Failed**, the error next to it is the reason. A common cause is that
the chosen interface no longer owns an address.

### 3. Is the address correct?

Use the address the host shows. Do not use `127.0.0.1` on the tablet; that points
at the tablet itself.

On the tablet, type:

```text
http://<host-address>:<port>/pair
```

Without an invitation secret, this should show the paste-link form. If the page
does not load at all, the network path is blocked. Continue below.

### 4. Is the Windows network profile Public?

Windows Firewall blocks inbound connections on a Public profile. Set the Wi-Fi
network to Private:

**Settings → Network & internet → Wi-Fi → your network → Network profile type →
Private**

The Wi-Fi card in Settings shows the current profile and calls out Public
directly.

### 5. Does the firewall allow Node.js on Private networks?

Allow the Node.js runtime on Private networks:

**Settings → Privacy & security → Windows Security → Firewall & network
protection → Allow an app through firewall → Node.js JavaScript Runtime →
Private**

Do not open the firewall broadly. Do not expose the port to the internet.

### 6. Is a VPN hiding the computer on the LAN?

VPN clients can route or hide local traffic. The tablet may then see the host's
LAN address but never reach it.

- Disconnect the VPN and try again.
- Or enable the VPN client's option to allow local/private network traffic.
- Virtual adapters are marked **virtual — manual only** in the interface list.
  They are not chosen by Automatic and usually cannot serve the tablet.

### 7. Is Wi-Fi access point isolation on?

Many guest networks, hotel networks and some routers isolate clients. Each device
can reach the internet but not another device on the same Wi-Fi.

Turn off **client isolation**, **AP isolation** or **wireless isolation** in the
router. Or use a network where two LAN devices can talk to each other.

### 8. Did the computer's IP address change?

A DHCP lease change gives the computer a new address.

- The host follows the saved interface and rebinds within about 10 seconds.
- Settings and Doctor show the current address and any last address change.
- Open the new address on the tablet.
- Because the browser origin changed, pair the tablet again.

If you saved a fixed address in an older version, it is migrated to an interface
name automatically.

### 9. Is the host running, and is the port free?

- The host page must open on the computer at `http://127.0.0.1:4317`.
- If another program uses port 4317, the loopback listener fails to start and
  the host exits. The Settings screen is served by that listener, so you cannot
  open it to change the port. Stop the other program, or set the port before
  starting the host. Edit `settings.json` in the data directory:
  - Windows: `%APPDATA%\ai-dashboard\settings.json`
  - macOS and Linux: `~/.config/ai-dashboard/settings.json`

  Set `"port": 4318`, start the host again, and use the same port in the tablet
  address. A new port is a new origin, so pair the tablet again.
- The tablet needs the host running. It cannot show live data while the host is
  stopped.

### 10. Is the tablet using the old page or an old app install?

Close the installed app or the browser tab and open the current address again.
A cached old address keeps failing after an IP change.

## The QR code does not scan

- The QR is dark modules on a white card with a four-module quiet zone.
- Use the tablet camera or a separate QR app.
- Keep the card at normal size. Do not shrink or heavily compress a screenshot.
- If the camera still fails, use **Copy** next to the invitation link and paste
  the full link into `/pair` on the tablet.
- Invitations expire. Press **New invitation**.

## The confirmation code is rejected or expired

- The invitation is single-use. A used or expired invitation cannot be retried.
- The 6-digit code is separate from the invitation link. Enter the code shown on
  the host, not a code from an old invitation.
- Repeated wrong attempts are rate limited. Wait about a minute, then create a
  new invitation.
- If the device was revoked, it must pair again with a new invitation.

## Paired, but the dashboard says Offline or Reconnecting

- Check that the host is running and the LAN listener is still **Listening**.
- Open Doctor and check **Stream** and **Reconnects**.
- If the host address changed, open the new address and pair again.
- If the device was revoked, pair again.
- After tablet sleep, allow a few seconds for reconnection. Reconnects are
  bounded; the app does not retry a revoked credential forever.

## Values show as unknown or "—"

This is intentional. The dashboard never guesses and never turns missing data
into zero.

- Open Doctor and check the integration's health, last event and file counters.
- **Skipped** files mean a file was too large, unreadable or outside the path
  guard.
- A detect-only tool has no live telemetry. It is listed honestly and cannot be
  enabled.
- A buffered or remote tool cannot show events the host has not received yet.

## Updates feel slow

- Charts refresh at most once per second.
- JSONL and database observation is near-real-time. Some tools buffer or run
  remotely.
- Check Doctor's **Event bus** counters for dropped work or overload.
- The dashboard cannot add events that the source has not exposed.

## Content or chat is missing

- Conversation capture is off by default.
- Turning capture on starts a new work session and clears the current data.
- Content is held only in bounded memory for the active session.
- **Done Working for Today** purges it.

## The host will not start

- Check Node.js is version 24 or newer: `node --version`.
- Run `npm install` in the repository root.
- Run `npm start` and read the first error line.
- A port conflict on 4317 is a common cause. Free the port by stopping the other
  program, or set `port` in `settings.json` in the data directory
  (`%APPDATA%\ai-dashboard\settings.json` on Windows,
  `~/.config/ai-dashboard/settings.json` on macOS and Linux) before starting the
  host. The Settings screen cannot be opened while the listener fails.

## Still stuck

Open Doctor and press **Copy report**. The report contains host status, stream
state, listener truth, event-bus counters and integration health. It contains no
prompts, conversation content, tokens or local paths. Share that report with the
exact step where the tablet failed: QR not scanned, page not reachable, code
rejected, token not saved, or live stream lost.
