# Windows hook dispatcher: runs a plugin-relative Node target with the Node that Codex resolves.
# Usage: C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<plugin root>\components\bootstrap\scripts\node-dispatch.ps1" <plugin-relative target> [args...]
# Codex takes a hook's commandWindows as one shell line and puts the plugin root into it as text; it has no argv form.
# The root therefore appears once on the line, as this file's double-quoted path, and PowerShell receives it as one
# argument. Under Codex's default host, cmd /C, that quoted path is literal for every character a Windows path can hold
# (& ( ) @ ^ ! $ and backtick included) except a %NAME% pair that names a set variable. Under a PowerShell -Command host
# a double-quoted string is expandable: a $ or a backtick in the root is interpolated before powershell.exe starts, so a
# root holding either is unsupported under that host. From here on paths are values: the root comes from this file's
# location, the target is joined to it, and nothing is handed to a shell as command text again.
# Node is resolved from NODE_REPL_NODE_PATH (environment, then <CODEX_HOME>\config.toml), <CODEX_HOME>\runtime\node,
# %ProgramFiles%\nodejs, %LOCALAPPDATA%\Programs\nodejs, then rooted PATH entries; a candidate must be a file. The hook
# runs in the project's directory, so no lookup consults it: PATH entries that are not rooted are skipped.
param(
	[Parameter(Mandatory = $true, Position = 0)]
	[string]$Target,
	[Parameter(ValueFromRemainingArguments = $true, Position = 1)]
	[string[]]$RemainingArgs = @()
)

$ErrorActionPreference = "Continue"

function Test-NodeFile {
	param([string]$Candidate)
	if ([string]::IsNullOrWhiteSpace($Candidate) -or -not [System.IO.Path]::IsPathRooted($Candidate)) { return $false }
	return (Test-Path -LiteralPath $Candidate -PathType Leaf)
}

function Resolve-CodexHome {
	if (-not [string]::IsNullOrWhiteSpace($env:CODEX_HOME)) { return $env:CODEX_HOME.Trim() }
	if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) { return $null }
	return (Join-Path $env:USERPROFILE ".codex")
}

# NODE_REPL_NODE_PATH = "C:\\path\\node.exe" (TOML basic string: \\ and \" unescaped) or 'C:\path\node.exe' (literal
# string, taken as written); anything after the closing quote, such as a # comment, is ignored.
function Read-ConfigNodePath {
	param([string]$CodexHome)
	$configPath = Join-Path $CodexHome "config.toml"
	if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return $null }
	try { $lines = [System.IO.File]::ReadAllLines($configPath) } catch { return $null }
	foreach ($line in $lines) {
		if ($line -notmatch '^\s*NODE_REPL_NODE_PATH\s*=\s*(?:"(?<basic>(?:[^"\\]|\\.)*)"|''(?<literal>[^'']*)'')') { continue }
		if ($Matches.ContainsKey("basic")) { return ($Matches["basic"] -replace '\\(["\\])', '$1') }
		return $Matches["literal"]
	}
	return $null
}

function Resolve-NodeCommand {
	param([string]$CodexHome)
	if (-not [string]::IsNullOrWhiteSpace($env:NODE_REPL_NODE_PATH)) {
		$candidate = $env:NODE_REPL_NODE_PATH.Trim()
		if (Test-NodeFile $candidate) { return $candidate }
	}
	if ($null -ne $CodexHome) {
		$configured = Read-ConfigNodePath -CodexHome $CodexHome
		if (Test-NodeFile $configured) { return $configured }
		$runtimeRoot = Join-Path $CodexHome "runtime\node"
		if (Test-Path -LiteralPath $runtimeRoot -PathType Container) {
			$portable = Get-ChildItem -LiteralPath $runtimeRoot -Recurse -Filter "node.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
			if ($null -ne $portable) { return $portable.FullName }
		}
	}
	foreach ($install in @(@($env:ProgramFiles, "nodejs\node.exe"), @($env:LOCALAPPDATA, "Programs\nodejs\node.exe"))) {
		if ([string]::IsNullOrWhiteSpace($install[0])) { continue }
		$candidate = Join-Path $install[0] $install[1]
		if (Test-NodeFile $candidate) { return $candidate }
	}
	foreach ($directory in ([string]$env:PATH).Split([System.IO.Path]::PathSeparator)) {
		$directory = $directory.Trim().Trim('"')
		if ($directory.Length -eq 0 -or -not [System.IO.Path]::IsPathRooted($directory)) { continue }
		$candidate = Join-Path $directory "node.exe"
		if (Test-NodeFile $candidate) { return $candidate }
	}
	return $null
}

if ([System.IO.Path]::IsPathRooted($Target) -or ($Target -split '[\\/]' -contains "..")) {
	[Console]::Error.WriteLine("LazyCodex hook dispatcher needs a plugin-relative target.")
	exit 2
}
$pluginRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$targetPath = Join-Path $pluginRoot $Target

$nodeExe = Resolve-NodeCommand -CodexHome (Resolve-CodexHome)
if ($null -eq $nodeExe) {
	[Console]::Error.WriteLine("LazyCodex hook could not find Node. Rerun LazyCodex install from Codex Desktop or set NODE_REPL_NODE_PATH in Codex config.")
	exit 127
}

& $nodeExe $targetPath @RemainingArgs
exit $LASTEXITCODE
