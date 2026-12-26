# The Windows ARM64 image starts under the first sign-in privacy screen, above every topmost window
# (actions/runner-images#14677), and Start can open once that is gone. Every live row that needs a window in front or
# uncovered calls this right before, for that window. It closes the first sign-in, search and start hosts found in front
# of $Window or over its middle and corners, and names each. Anything else there is named and left alone: the row that
# still cannot get through is UNMEASURED. Without $Window it looks at the whole primary screen.
param([long]$Window = 0)
$ErrorActionPreference = 'Stop'
if (-not ('Omo.Front' -as [type])) {
  Add-Type -Namespace Omo -Name Front -MemberDefinition @'
[DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] static extern IntPtr GetDesktopWindow();
[DllImport("user32.dll")] static extern IntPtr WindowFromPoint(long point);
[DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
[DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, [Out] int[] area);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int size);
static IntPtr At(int x, int y) { return WindowFromPoint(((long)y << 32) | (uint)x); }
public static int Owner(IntPtr window) { uint id; GetWindowThreadProcessId(window, out id); return (int)id; }
public static string ClassOf(IntPtr window) { var name = new System.Text.StringBuilder(128); GetClassName(window, name, 128); return name.ToString(); }
public static IntPtr[] InTheWay(IntPtr wanted) {
  int[] a = new int[4];
  if (!GetWindowRect(wanted == IntPtr.Zero ? GetDesktopWindow() : wanted, a)) throw new InvalidOperationException("the window is gone");
  var found = new System.Collections.Generic.List<IntPtr>();
  foreach (IntPtr window in new[] { GetForegroundWindow(), At((a[0] + a[2]) / 2, (a[1] + a[3]) / 2),
      At(a[0] + 1, a[1] + 1), At(a[2] - 2, a[1] + 1), At(a[0] + 1, a[3] - 2), At(a[2] - 2, a[3] - 2) })
    if (window != IntPtr.Zero && GetAncestor(window, 2) != wanted && !found.Contains(window)) found.Add(window);
  return found.ToArray();
}
'@
}
$first = 'WWAHost', 'UserOOBEBroker', 'SearchHost', 'StartMenuExperienceHost'
foreach ($try in 1..10) {
  $closed = 0
  foreach ($handle in [Omo.Front]::InTheWay([IntPtr]$Window)) {
    # A window whose process ended since is no longer in the way.
    try { $owner = [Diagnostics.Process]::GetProcessById([Omo.Front]::Owner($handle)) } catch [ArgumentException] { continue }
    $name = "$([Omo.Front]::ClassOf($handle)) of $($owner.ProcessName)"
    if ($first -notcontains $owner.ProcessName) { "LEG front in the way $name"; continue }
    "LEG front put away $name"
    $owner.Kill(); [void]$owner.WaitForExit(10000)
    $closed++
  }
  if ($closed -eq 0) { break }
}
