# Registers the AI Dashboard host to start at user logon.
# Runs as the current user without administrator rights, in a hidden window,
# and restarts up to three times if the host exits unexpectedly.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\install-startup.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\startup\install-startup.ps1 -WhatIf
#
# -WhatIf only prints the generated task XML and action; it never touches Task Scheduler.

param(
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

$TaskName = 'AI Dashboard Host'
$TaskDescription = 'Starts the local AI Dashboard host at user logon (read-only observer).'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path

function ConvertTo-XmlText([string]$Value) {
    return [System.Security.SecurityElement]::Escape($Value)
}

# Prefer the launcher installed by the app in %LOCALAPPDATA%\ai-dashboard.
$launcherDirectory = $null
$launcherPath = $null
$mode = 'npm'
$execute = 'powershell.exe'
$arguments = ''
$workingDirectory = $repoRoot

if ($env:LOCALAPPDATA) {
    $launcherDirectory = Join-Path $env:LOCALAPPDATA 'ai-dashboard'
    $vbsLauncher = Join-Path $launcherDirectory 'launch.vbs'
    $ps1Launcher = Join-Path $launcherDirectory 'launch.ps1'

    if (Test-Path -LiteralPath $vbsLauncher -PathType Leaf) {
        $mode = 'launcher-vbs'
        $launcherPath = $vbsLauncher
        $execute = 'wscript.exe'
        $arguments = '"' + $launcherPath + '"'
        $workingDirectory = $launcherDirectory
    } elseif (Test-Path -LiteralPath $ps1Launcher -PathType Leaf) {
        $mode = 'launcher-ps1'
        $launcherPath = $ps1Launcher
        $execute = 'powershell.exe'
        $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $launcherPath + '"'
        $workingDirectory = $launcherDirectory
    }
}

if ($mode -eq 'npm') {
    $escapedRepoRoot = $repoRoot.Replace("'", "''")
    $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Set-Location -LiteralPath ''' +
        $escapedRepoRoot + '''; npm start -w @aidash/host"'
}

$userId = $env:USERNAME
if ($env:USERDOMAIN) {
    $userId = $env:USERDOMAIN + '\' + $env:USERNAME
}

$xmlUserId = ConvertTo-XmlText $userId
$xmlExecute = ConvertTo-XmlText $execute
$xmlArguments = ConvertTo-XmlText $arguments
$xmlWorkingDirectory = ConvertTo-XmlText $workingDirectory
$xmlTaskDescription = ConvertTo-XmlText $TaskDescription

$taskXml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>$xmlTaskDescription</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$xmlUserId</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$xmlUserId</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$xmlExecute</Command>
      <Arguments>$xmlArguments</Arguments>
      <WorkingDirectory>$xmlWorkingDirectory</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@

if ($WhatIf) {
    $result = [ordered]@{
        taskName = $TaskName
        mode = $mode
        action = [ordered]@{
            execute = $execute
            arguments = $arguments
            workingDirectory = $workingDirectory
        }
        restart = [ordered]@{
            count = 3
            intervalMinutes = 1
        }
        taskXml = $taskXml
    }
    $result | ConvertTo-Json -Depth 6
    return
}

if (-not (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue)) {
    throw 'Register-ScheduledTask is not available. This script requires Windows PowerShell 5.1 or later.'
}

Write-Host "Registering scheduled task '$TaskName' for user $userId ..."
Register-ScheduledTask -TaskName $TaskName -Xml $taskXml -Force | Out-Null
Write-Host "Registered '$TaskName' at logon ($mode)."
Write-Host 'It starts in a hidden window and is limited to the current user with no administrator rights.'
Write-Host "Run scripts\startup\uninstall-startup.ps1 to remove it."
