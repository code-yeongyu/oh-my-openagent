param([string]$Want, [switch]$Inner)
$ErrorActionPreference = 'Stop'
$p = "C:\Users\$([Environment]::UserName)"
if (-not $Inner) {
  # A person's PC has none of the job's variables; the installer writes to the file GITHUB_PATH names.
  Get-ChildItem Env: | Where-Object Name -match '^(GITHUB_|RUNNER_|ACTIONS_|AGENT_|CI$)' | ForEach-Object { Remove-Item "Env:$($_.Name)" }
  $env:USERPROFILE = $p; $env:HOMEDRIVE = 'C:'; $env:HOMEPATH = $p.Substring(2); $env:USERNAME = [Environment]::UserName
  $env:APPDATA = "$p\AppData\Roaming"; $env:LOCALAPPDATA = "$p\AppData\Local"; $env:TEMP = "$p\AppData\Local\Temp"; $env:TMP = $env:TEMP
  $env:DO_NOT_TRACK = '1'; New-Item -ItemType Directory -Force $env:TEMP | Out-Null
  pwsh -NoProfile -File $PSCommandPath -Want $Want -Inner; exit $LASTEXITCODE
}
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
Write-Output "USR account $([Environment]::UserName), Administrator: $($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)), home $HOME"
& ([scriptblock]::Create((Invoke-RestMethod https://get.omo.dev/install.ps1))) 5.1.184
node C:\qa\qa-user.mjs "$HOME\.local\bin\omo.exe" $HOME $Want
exit $LASTEXITCODE
