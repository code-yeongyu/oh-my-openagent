# Runs one ignored test of a built test program in Session 0, as a scheduled task of the SYSTEM account, and prints
# what it printed.
param([Parameter(Mandatory = $true)][string]$Program, [Parameter(Mandatory = $true)][string]$Test)
$ErrorActionPreference = 'Stop'
$log = Join-Path $env:RUNNER_TEMP 'session0.log'
$script = Join-Path $env:RUNNER_TEMP 'session0.cmd'
Set-Content -Encoding ascii $script @(
	'@echo off'
	"`"$Program`" --ignored --exact $Test --nocapture --test-threads=2 > `"$log`" 2>&1"
	"echo done > `"$env:RUNNER_TEMP\session0.done`""
)
$watcher = New-Object IO.FileSystemWatcher $env:RUNNER_TEMP, 'session0.done'
Register-ObjectEvent $watcher Created -SourceIdentifier session0
$watcher.EnableRaisingEvents = $true
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$script`""
Register-ScheduledTask -TaskName omo-session0 -Action $action -User 'NT AUTHORITY\SYSTEM' | Out-Null
try {
	Start-ScheduledTask -TaskName omo-session0
	if ($null -eq (Wait-Event -SourceIdentifier session0 -Timeout 300)) { throw 'the Session 0 task did not finish' }
} finally {
	Unregister-ScheduledTask -TaskName omo-session0 -Confirm:$false
}
Get-Content $log | ForEach-Object { [Console]::Out.WriteLine($_) }
