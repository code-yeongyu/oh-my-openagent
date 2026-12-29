# Runs the live Windows tests that a hosted runner built, in the signed-in session of a machine made for it.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File windows-qa-run.ps1 [-Only <leg>]
# They move the pointer, click and type in their own windows. One log for each leg, and one line for each here.
param([string]$Only = '')
$ErrorActionPreference = 'Stop'
$root = 'C:\cuqa'
$out = Join-Path $root 'results'
[void](New-Item -ItemType Directory -Force $out)
$env:RUNNER_TEMP = Join-Path $root 'temp'
[void](New-Item -ItemType Directory -Force $env:RUNNER_TEMP)
$env:OMO_WGC_TOOL = Join-Path $root 'bin\wgc\omo-hwl-wgc.exe'
$guard = 'guard::os::live_tests::'
$legs = @(
  @('placement', 'placement_reader_live', 'owned_fixture_current_and_unavailable_are_classified_without_foreground_changes'),
  @('capture', 'capture_live', 'capture_marker_pixels'),
  @('presence', 'presence_live', 'the_lease_border_is_left_out_of_monitor_frames_and_lets_clicks_through'),
  @('lease-press', 'lease_live', 'a_leased_press_lands_and_the_desktop_comes_back'),
  @('lease-cells', 'lease_live', 'cells::leased_cells_leave_the_desktop_as_it_was'),
  @('guard-key', 'lib', ($guard + 'a_second_process_key_is_dropped_and_ends_the_lease')),
  @('guard-pointer', 'lib', ($guard + 'a_second_process_pointer_move_yields_only_with_the_mouse_hook')),
  @('guard-mouse', 'lib', ($guard + 'a_second_process_click_passes_with_the_engines_tag_and_is_withheld_without_it')),
  @('guard-escape', 'lib', ($guard + 'an_escape_gives_the_desktop_back_while_the_session_is_busy')),
  @('guard-thread', 'lib', ($guard + 'a_dead_or_suspended_hook_thread_gives_the_input_back_and_ends_the_lease')),
  @('guard-process', 'lib', ($guard + 'a_killed_or_suspended_guard_process_gives_the_input_back')),
  # Last, because it changes desktops.
  @('lease-desktop', 'lease_live', 'a_lease_visits_another_desktop_and_comes_back')
)
$sha = (Get-Content (Join-Path $root 'SHA')).Trim()
$os = Get-CimInstance Win32_OperatingSystem
"RUN sha=$sha os=$($os.Caption) $($os.Version) session=$((Get-Process -Id $PID).SessionId) user=$env:USERNAME"
$env:OMO_COMPUTER_QA_SESSION = '1'
foreach ($leg in $legs) {
  $name, $program, $test = $leg
  if ($Only -and $Only -ne $name) { continue }
  $log = Join-Path $out "$name.log"
  $child = Start-Process (Join-Path $root "bin\$program.exe") -ArgumentList '--ignored', '--exact', $test, '--nocapture', '--test-threads=2' `
    -RedirectStandardOutput $log -RedirectStandardError "$log.err" -PassThru -NoNewWindow
  # Without a read of the handle the exit code is lost.
  [void]$child.Handle
  if (-not $child.WaitForExit(180000)) { $child.Kill(); $child.WaitForExit(); "LEG $name TIMEOUT"; continue }
  $ran = @(Select-String -Path $log -SimpleMatch "test $test ... ok").Count
  $verdict = if ($child.ExitCode -eq 0 -and $ran -eq 1) { 'PASS' } else { 'FAIL' }
  "LEG $name $verdict exit=$($child.ExitCode)"
}
# The engine refuses variables it does not know.
Remove-Item Env:OMO_COMPUTER_QA_SESSION
if (-not $Only -or $Only -eq 'selftest') {
  & (Join-Path $root 'bin\omo-computer-engine.exe') --selftest *> (Join-Path $out 'selftest.log')
  "LEG selftest exit=$LASTEXITCODE"
}
