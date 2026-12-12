# Removes the AI Dashboard host logon task created by install-startup.ps1.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\uninstall-startup.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\uninstall-startup.ps1 -WhatIf
#
# -WhatIf only prints what would be removed; it never touches Task Scheduler.

param(
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$TaskName = 'AI Dashboard Host'

if ($WhatIf) {
    $result = [ordered]@{
        taskName = $TaskName
        action = 'unregister-scheduled-task'
        exists = $null
    }
    $result | ConvertTo-Json -Depth 3
    return
}

$existing = $null
if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

if (-not $existing) {
    Write-Host "Scheduled task '$TaskName' is not registered. Nothing to remove."
    return
}

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false | Out-Null
Write-Host "Removed scheduled task '$TaskName'."
