# Starting AI Dashboard at logon (Windows)

AI Dashboard ships two PowerShell scripts that register the local host as a per-user Task Scheduler task:

- `scripts/startup/install-startup.ps1`
- `scripts/startup/uninstall-startup.ps1`

The task runs as the current user, with no administrator rights, in a hidden window. If the host exits
unexpectedly, Task Scheduler restarts it up to three times, one minute apart. Starting the host is the only
thing these scripts do: the dashboard stays a read-only observer and the scripts never call an AI provider,
send commands to a monitored tool, or write to monitored tool files.

## Install

From the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\install-startup.ps1
```

No elevation is required. The script registers a task named `AI Dashboard Host` with:

- an at-logon trigger for the current user;
- `InteractiveToken` logon and `LeastPrivilege` run level (no admin);
- a hidden task and hidden action window;
- restart on failure, 3 attempts, 1 minute interval, no execution time limit;
- `IgnoreNew` multiple-instance policy, so a second logon does not start a second host.

## Which command the task starts

The install script picks the first launcher that exists:

1. `%LOCALAPPDATA%\ai-dashboard\launch.vbs` - started with `wscript.exe`, which shows no console window.
2. `%LOCALAPPDATA%\ai-dashboard\launch.ps1` - started with `powershell.exe -WindowStyle Hidden`.
3. Otherwise `npm start -w @aidash/host` from the repository root, run through a hidden PowerShell so no
   console flashes at logon.

The launcher paths match the app-managed launcher location. The npm fallback needs the host to be built first
(`npm run build`), because `@aidash/host`'s start script runs `node dist/main.js`; it does not run a dev watcher.

## Dry run

Both scripts support `-WhatIf`. It prints the resolved action and the generated Task Scheduler XML as JSON and
never contacts Task Scheduler:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\install-startup.ps1 -WhatIf
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\uninstall-startup.ps1 -WhatIf
```

`apps/host/test/startup/startup.test.ts` uses this to verify the npm fallback, both launcher modes, the at-logon
trigger, the hidden/no-admin settings and the restart count without modifying the machine.

## Verify after installing

```powershell
Get-ScheduledTask -TaskName 'AI Dashboard Host' | Format-List TaskName, State
Get-ScheduledTaskInfo -TaskName 'AI Dashboard Host'
```

Then open http://127.0.0.1:4317. The task starts at the next logon; to start it immediately without waiting,
either log on again or start it manually with `Start-ScheduledTask -TaskName 'AI Dashboard Host'`.
Running the host manually is equally valid; the task is optional.

## Uninstall

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\uninstall-startup.ps1
```

The uninstall script only unregisters the task. It does not stop a running host, delete settings
(`%APPDATA%\ai-dashboard`), or remove the repository. If the task is not registered, it reports that and exits.

## Rollback and troubleshooting

- Remove the task with the uninstall script, then start the host with `npm start`.
- If logon startup fails, run the install script's `-WhatIf` output to confirm the expected launcher path, and
  check that the repository or launcher still exists at that path.
- Task Scheduler's three restarts are for unexpected exits. If the host keeps failing, it stops retrying after
  three attempts in one minute; inspect the host output by starting it manually.
- The task binds the host to its configured address. Enabling LAN access remains an explicit setting in the
  dashboard and is not changed by these scripts.
