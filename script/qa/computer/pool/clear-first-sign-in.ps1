# The Windows ARM64 image starts under the first sign-in privacy screen, above every topmost window
# (actions/runner-images#14677). Ends it, and the search and start hosts it leaves open.
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Omo -Name Hit -MemberDefinition @'
[DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);
public static int Owner(int x, int y) { uint id; GetWindowThreadProcessId(WindowFromPoint(((long)y << 32) | (uint)x), out id); return (int)id; }
'@
$first = 'WWAHost', 'UserOOBEBroker', 'SearchHost', 'StartMenuExperienceHost'
foreach ($try in 1..10) {
  $over = @((1, 300), (700, 300) | ForEach-Object { Get-Process -Id ([Omo.Hit]::Owner($_[0], $_[1])) })
  Write-Host "over the probe area: $($over.Name -join ', ')"
  $shell = @($over | Where-Object { $first -contains $_.Name } | Sort-Object Id -Unique)
  if ($shell.Count -eq 0) { exit 0 }
  foreach ($process in $shell) { $process.Kill(); [void]$process.WaitForExit(10000) }
}
throw 'the first sign-in screen would not go'
