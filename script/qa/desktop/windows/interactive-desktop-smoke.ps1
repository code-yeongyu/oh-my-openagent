# Proves the Windows runner has an interactive desktop before the desktop QA driver runs: a child
# process shows a topmost WinForms form, this process brings it to the front, clicks its button
# through SendInput, and reads its label through UI Automation before and after.
# Prints `interactive-desktop: ok` on success; any failure throws (exit 1).
# Windows PowerShell 5.1 (.NET Framework ships UIAutomationClient in the GAC).
param([switch]$FormHost)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($FormHost) {
	# Child: host the form and report its handle, the button center, and clicks on stdout.
	Add-Type -AssemblyName System.Windows.Forms, System.Drawing
	$form = New-Object System.Windows.Forms.Form -Property @{
		Text = 'omo-interactive-desktop-smoke'; TopMost = $true; StartPosition = 'CenterScreen'; Width = 360; Height = 220
	}
	$button = New-Object System.Windows.Forms.Button -Property @{ Name = 'smokeButton'; Text = 'Click me'; Left = 20; Top = 20; Width = 140; Height = 50 }
	$label = New-Object System.Windows.Forms.Label -Property @{ Name = 'smokeLabel'; Text = 'waiting'; Left = 20; Top = 100; Width = 200 }
	$form.Controls.AddRange(@($button, $label))
	$button.Add_Click({
		$label.Text = 'clicked'
		[Console]::Out.WriteLine('clicked')
		[Console]::Out.Flush()
	})
	$form.Add_Shown({
		$form.Activate()
		$center = $button.PointToScreen((New-Object System.Drawing.Point -ArgumentList ([int]($button.Width / 2)), ([int]($button.Height / 2))))
		[Console]::Out.WriteLine("ready $($form.Handle.ToInt64()) $($center.X) $($center.Y) $($label.Handle.ToInt64()) $($button.Handle.ToInt64())")
		[Console]::Out.Flush()
	})
	[System.Windows.Forms.Application]::Run($form)
	exit 0
}

$hangGuardMs = 30000
$clearFront = Join-Path $PSScriptRoot '..\..\computer\pool\clear-first-sign-in.ps1'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public sealed class SmokeInput {
	[StructLayout(LayoutKind.Sequential)]
	public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Sequential)]
	public struct INPUT { public uint type; public MOUSEINPUT mi; }
	[DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
	[DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
	[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
	[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
	[StructLayout(LayoutKind.Sequential)]
	struct Point { public int X, Y; }
	[DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
	[DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
	[DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
	[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
	const uint GA_ROOT = 2;
	readonly IntPtr form, button;
	readonly uint childId;
	readonly Point aim;

	public SmokeInput(IntPtr form, IntPtr button, uint childId, int x, int y) {
		if (form == IntPtr.Zero || button == IntPtr.Zero || childId == 0) throw new ArgumentException("invalid fixture");
		this.form = form;
		this.button = button;
		this.childId = childId;
		aim = new Point { X = x, Y = y };
	}

	bool Ready(out string detail) {
		uint owner;
		bool owned = GetWindowThreadProcessId(form, out owner) != 0 && owner == childId;
		IntPtr hit = WindowFromPoint(aim);
		IntPtr foreground = GetForegroundWindow();
		if (owned && GetAncestor(button, GA_ROOT) == form && hit == button && foreground == form) {
			detail = null;
			return true;
		}
		detail = String.Format("fixture={0} owner={1}/{2} foreground={3} hit={4} button={5} point={6},{7}",
			form, owner, childId, foreground, hit, button, aim.X, aim.Y);
		return false;
	}

	void RequireReady(string phase) {
		string detail;
		if (!Ready(out detail)) throw new InvalidOperationException(phase + ": " + detail);
	}

	// Windows lets only the process of the last input change the front. A move by nothing is that input.
	public static uint TakeInputTurn() {
		INPUT[] still = { new INPUT { mi = new MOUSEINPUT { dwFlags = 0x0001 } } };
		return SendInput(1, still, Marshal.SizeOf(typeof(INPUT)));
	}

	public uint ClickButton() {
		// The activation request can settle asynchronously. Never retry input or force focus.
		var timer = System.Diagnostics.Stopwatch.StartNew();
		string detail;
		while (!Ready(out detail)) {
			if (timer.ElapsedMilliseconds >= 3000) throw new TimeoutException("fixture not ready: " + detail);
			System.Threading.Thread.Sleep(25);
		}
		if (!SetCursorPos(aim.X, aim.Y)) throw new InvalidOperationException("SetCursorPos failed");
		INPUT[] pair = { new INPUT { mi = new MOUSEINPUT { dwFlags = 0x0002 } },
		                 new INPUT { mi = new MOUSEINPUT { dwFlags = 0x0004 } } };
		int size = Marshal.SizeOf(typeof(INPUT));
		Point cursor;
		if (!GetCursorPos(out cursor) || cursor.X != aim.X || cursor.Y != aim.Y) throw new InvalidOperationException("cursor missed fixture");
		RequireReady("before click");
		return SendInput(2, pair, size);
	}
}
'@

# Waits for the child's next stdout line, bounded by the hang guard.
function Read-ChildLine([System.Diagnostics.Process]$child, [string]$waitingFor) {
	$line = $child.StandardOutput.ReadLineAsync()
	if (-not $line.Wait($hangGuardMs)) { throw "interactive-desktop: timed out waiting for '$waitingFor'" }
	if ($null -eq $line.Result) { throw "interactive-desktop: form host exited before '$waitingFor' (exit $($child.ExitCode))" }
	return $line.Result
}

function Read-LabelText([IntPtr]$labelHwnd) {
	return [System.Windows.Automation.AutomationElement]::FromHandle($labelHwnd).Current.Name
}

$startInfo = New-Object System.Diagnostics.ProcessStartInfo -Property @{
	FileName = 'powershell.exe'
	Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -FormHost"
	UseShellExecute = $false
	RedirectStandardOutput = $true
}
$child = [System.Diagnostics.Process]::Start($startInfo)
try {
	$ready = (Read-ChildLine $child 'ready') -split ' '
	if ($ready.Count -ne 6 -or $ready[0] -ne 'ready') { throw "interactive-desktop: unexpected form host line '$($ready -join ' ')'" }
	$hwnd = [IntPtr][long]$ready[1]
	$x = [int]$ready[2]
	$y = [int]$ready[3]
	$labelHwnd = [IntPtr][long]$ready[4]

	$before = Read-LabelText $labelHwnd
	if ($before -ne 'waiting') { throw "interactive-desktop: label before click is '$before', expected 'waiting'" }

	& $clearFront -Window $hwnd.ToInt64() | Out-Host
	if ([SmokeInput]::TakeInputTurn() -ne 1) { throw 'interactive-desktop: no input may be posted' }
	$raised = [SmokeInput]::SetForegroundWindow($hwnd)
	$foreground = [SmokeInput]::GetForegroundWindow() -eq $hwnd
	Write-Host "interactive-desktop: setForegroundWindow=$raised foreground=$foreground"
	$fixture = [SmokeInput]::new($hwnd, [IntPtr][long]$ready[5], $child.Id, $x, $y)
	try {
		$sent = $fixture.ClickButton()
	} catch {
		throw "interactive-desktop: $($_.Exception.Message); $((& $clearFront -Window $hwnd.ToInt64()) -join '; ')"
	}
	if ($sent -ne 2) { throw "interactive-desktop: SendInput injected $sent of 2 events" }

	$clicked = Read-ChildLine $child 'clicked'
	if ($clicked -ne 'clicked') { throw "interactive-desktop: unexpected form host line '$clicked'" }
	$after = Read-LabelText $labelHwnd
	if ($after -ne 'clicked') { throw "interactive-desktop: label after click is '$after', expected 'clicked'" }
	Write-Host "interactive-desktop: uia label '$before' -> '$after'"
	Write-Host 'interactive-desktop: ok'
} finally {
	if (-not $child.HasExited) { $child.Kill() }
}
