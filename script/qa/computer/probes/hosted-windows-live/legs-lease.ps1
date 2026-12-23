# Lease legs: foreground-acquire, ll-hooks, capture-exclusion and virtual-desktop, the four questions the Windows
# foreground lease depends on. Dot-sourced by hosted-windows-live.ps1 after legs-integrity.ps1, whose run directory,
# child, fixture and text helpers these legs reuse. Facts only; script/qa/computer/pool/windows-lease-verdicts.ts judges.

# The engine's dwExtraInfo tag ('OMO1') for the positive control.
$LeaseTag = 0x4F4D4F31
$VK = @{ Alt = 0x12; Ctrl = 0x11; Win = 0x5B; Left = 0x25; Right = 0x27; F4 = 0x73; D = 0x44; P = 0x50; Q = 0x51 }

function Lease-Base([string]$leg) {
	$cpu = @(Get-CimInstance Win32_Processor)[0].Architecture
	$arch = switch ($cpu) { 9 { 'AMD64' } 12 { 'ARM64' } default { "cpu-$cpu" } }
	return @{ leg = $leg; run = $Run; runner = $Runner; image = "$env:ImageOS-$env:ImageVersion"; arch = $arch; processArch = $env:PROCESSOR_ARCHITECTURE; inputDesktop = [OmoHwl.Session]::InputDesktop() }
}

function Wait-Until([scriptblock]$check, [int]$timeoutMs) {
	$sw = [Diagnostics.Stopwatch]::StartNew()
	while ($sw.ElapsedMilliseconds -le $timeoutMs) {
		if (& $check) { return $sw.ElapsedMilliseconds }
		Start-Sleep -Milliseconds 25
	}
	return -1
}

# The windows of the leg's own fixtures.
$LeaseForms = New-Object 'Collections.Generic.List[IntPtr]'

# The three ways a lease may take the foreground, tried in order until one lands; every attempt is recorded. All of them
# failing is a refusal only while a fixture of the leg has the front; behind any other window it measures nothing.
function Invoke-Foreground([IntPtr]$h) {
	& $ClearFront -Window $h.ToInt64() | Out-Host
	$tries = @(
		@{ name = 'plain'; act = { [void][OmoHwl.Lease.Win]::SetForegroundWindow($h) } },
		@{ name = 'alt-tap'; act = { [void][OmoHwl.Lease.Send]::Keys([uint16[]]@($VK.Alt), $LeaseTag); [void][OmoHwl.Lease.Win]::SetForegroundWindow($h) } },
		@{ name = 'attach'; act = { [void][OmoHwl.Lease.Win]::ForegroundAttached($h) } }
	)
	$out = @()
	foreach ($t in $tries) {
		& $t.act
		$ms = Wait-Until { [OmoHwl.Lease.Win]::GetForegroundWindow() -eq $h } 1000
		$out += @{ name = $t.name; landed = $ms -ge 0; ms = $ms }
		if ($ms -ge 0) { break }
	}
	if (-not $out[-1].landed -and -not $LeaseForms.Contains([OmoHwl.Lease.Win]::GetForegroundWindow())) {
		throw "no fixture has the front: $((& $ClearFront -Window $h.ToInt64()) -join '; ')"
	}
	return , $out
}

function Start-LeaseFixture([string]$dir, [string]$name) {
	$id = [OmoHwl.Token]::Start((Child-Command 'fixture' "$dir\$name.txt"), $KeepLabel)
	$parts = (Wait-File "$dir\$name.txt" 30000 "$dir\$name.txt").Split(' ')
	$LeaseForms.Add([IntPtr][long]$parts[0])
	return @{ pid = $id; form = [IntPtr][long]$parts[0]; edit = [IntPtr][long]$parts[1] }
}

function Leg-ForegroundAcquire {
	$dir = New-RunDir
	$kids = @()
	try {
		$target = Start-LeaseFixture $dir 'target'; $kids += $target.pid
		$origin = Start-LeaseFixture $dir 'origin'; $kids += $origin.pid
		$facts = Lease-Base 'foreground-acquire'
		$facts.originSet = (Wait-Until { [OmoHwl.Lease.Win]::GetForegroundWindow() -eq $origin.form } 3000) -ge 0
		$p0 = New-Object OmoHwl.Lease.Point; if (-not [OmoHwl.Lease.Win]::GetCursorPos([ref]$p0)) { throw 'GetCursorPos failed' }
		$facts.methods = Invoke-Foreground $target.form
		$r = New-Object OmoHwl.Lease.Rect; if (-not [OmoHwl.Lease.Win]::GetWindowRect($target.form, [ref]$r)) { throw 'GetWindowRect failed' }
		if (-not [OmoHwl.Lease.Win]::SetCursorPos([int](($r.Left + $r.Right) / 2), [int](($r.Top + $r.Bottom) / 2))) { throw 'SetCursorPos failed' }
		try { $back = Invoke-Foreground $origin.form } finally {
			if (-not [OmoHwl.Lease.Win]::SetCursorPos($p0.X, $p0.Y)) { throw 'SetCursorPos failed' }
		}
		$p1 = New-Object OmoHwl.Lease.Point; if (-not [OmoHwl.Lease.Win]::GetCursorPos([ref]$p1)) { throw 'GetCursorPos failed' }
		$facts.restore = @{ methods = $back; foregroundIsOrigin = [OmoHwl.Lease.Win]::GetForegroundWindow() -eq $origin.form; pointerDeltaPx = [Math]::Max([Math]::Abs($p1.X - $p0.X), [Math]::Abs($p1.Y - $p0.Y)) }
		Emit $facts
	} finally {
		foreach ($k in $kids) { Stop-Child $k }
		[IO.Directory]::Delete($dir, $true); [Console]::Out.WriteLine("dir REMOVED $dir")
	}
}

# The person: a second process whose key and pointer move carry no engine tag.
function Child-WorkerPerson {
	$fg = [OmoHwl.Lease.Win]::GetForegroundWindow().ToInt64()
	$r = @{ foreground = $fg; keys = [OmoHwl.Lease.Send]::Keys([uint16[]]@($VK.Q), 0); moves = [OmoHwl.Lease.Send]::Move(60, 60, 0) }
	[IO.File]::WriteAllText($WorkerOut, ($r | ConvertTo-Json -Compress))
}

function Leg-LlHooks {
	$dir = New-RunDir
	$fixture = $null; $guard = $null
	try {
		$fixture = Start-LeaseFixture $dir 'fixture'
		$facts = Lease-Base 'll-hooks'
		[void](Invoke-Foreground $fixture.form)
		$facts.fixtureForeground = [OmoHwl.Lease.Win]::GetForegroundWindow() -eq $fixture.form
		$guard = New-Object OmoHwl.Lease.Guard ([long]$LeaseTag)
		$guard.Start()
		$guard.Armed = $true
		$facts.hooks = @{ keyboard = $guard.Keyboard; mouse = $guard.Mouse; keyboardError = $guard.KeyboardError; mouseError = $guard.MouseError }
		[void][OmoHwl.Lease.Send]::Keys([uint16[]]@($VK.P), $LeaseTag)
		$tagged = (Watch-Text $fixture.edit 'p' 3000)['p']
		$personBefore = [OmoHwl.Input]::Text($fixture.edit)
		if ($tagged -lt 0 -or -not $personBefore.Contains('p')) { throw 'fixture readback lost tagged control' }
		$c0 = New-Object OmoHwl.Lease.Point; if (-not [OmoHwl.Lease.Win]::GetCursorPos([ref]$c0)) { throw 'GetCursorPos failed' }
		$person = [OmoHwl.Token]::Start((Child-Command 'worker-person' "$dir\person.json"), $KeepLabel)
		[void](Wait-Exit $person 30000)
		$report = (Wait-File "$dir\person.json" 5000 "$dir\person.json") | ConvertFrom-Json
		$q = (Watch-Text $fixture.edit 'q' 2000)['q']
		$text = [OmoHwl.Input]::Text($fixture.edit)
		$c1 = New-Object OmoHwl.Lease.Point; if (-not [OmoHwl.Lease.Win]::GetCursorPos([ref]$c1)) { throw 'GetCursorPos failed' }
		$guard.Armed = $false
		$guard.Stop()
		$events = @($guard.Events())
		$tagKey = @($events | Where-Object { $_.kind -eq 'key' -and $_.vk -eq $VK.P -and $_.extra -eq $LeaseTag })
		$personKey = @($events | Where-Object { $_.kind -eq 'key' -and $_.vk -eq $VK.Q -and $_.extra -eq 0 -and $_.injected })
		$personMove = @($events | Where-Object { $_.kind -eq 'mouse' -and $_.extra -eq 0 -and $_.injected })
		$facts.tagged = @{ hookSeen = $tagKey.Count -gt 0; dropped = @($tagKey | Where-Object { $_.dropped }).Count -gt 0; fixtureGot = $tagged -ge 0; ms = $tagged }
		$facts.person = @{ sent = $report.keys; hookSeen = $personKey.Count -gt 0; extraInfo = if ($personKey.Count) { $personKey[0].extra } else { $null }; injectedFlag = if ($personKey.Count) { $personKey[0].injected } else { $null }; swallowed = $personKey.Count -eq $report.keys -and @($personKey | Where-Object { -not $_.dropped }).Count -eq 0; fixtureGot = $q -ge 0 -or $text -cne $personBefore; fixtureForeground = $report.foreground -eq $fixture.form.ToInt64() }
		$facts.mouse = @{ sent = $report.moves; hookSeen = $personMove.Count -gt 0; swallowed = $personMove.Count -eq $report.moves -and @($personMove | Where-Object { -not $_.dropped }).Count -eq 0; pointerMoved = ($c1.X -ne $c0.X) -or ($c1.Y -ne $c0.Y) }
		$facts.events = $events.Count
		Emit $facts
	} finally {
		if ($guard -and $guard.Armed) { $guard.Armed = $false; $guard.Stop() }
		if ($fixture) { Stop-Child $fixture.pid }
		[IO.Directory]::Delete($dir, $true); [Console]::Out.WriteLine("dir REMOVED $dir")
	}
}

# Two windows with the overlay's styles, magenta flagged WDA_EXCLUDEFROMCAPTURE and cyan as the unflagged control.
# The flag only takes from the process that owns the window, so this child sets it and reports the readback.
function Read-Screen {
	Add-Type -AssemblyName System.Windows.Forms, System.Drawing
	$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
	$bmp = New-Object Drawing.Bitmap $b.Width, $b.Height, ([Drawing.Imaging.PixelFormat]::Format32bppArgb)
	try {
		$g = [Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $b.Size); $g.Dispose()
		$data = $bmp.LockBits((New-Object Drawing.Rectangle 0, 0, $b.Width, $b.Height), 'ReadOnly', $bmp.PixelFormat)
		$bytes = New-Object byte[] ($data.Stride * $b.Height)
		[Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
		$shot = @{ bytes = $bytes; width = $b.Width; height = $b.Height; stride = $data.Stride }
		$bmp.UnlockBits($data)
		return $shot
	} finally { $bmp.Dispose() }
}

function Measure-Frame([byte[]]$bgra, [int]$w, [int]$h, [int]$stride, $report) {
	$r = { param($a) $x = New-Object OmoHwl.Lease.Rect; $x.Left = $a[0]; $x.Top = $a[1]; $x.Right = $a[2]; $x.Bottom = $a[3]; $x }
	return @{ flagged = [OmoHwl.Lease.Pixels]::Fraction($bgra, $w, $h, $stride, (& $r $report.flagged), 0xFF00FF, 8); control = [OmoHwl.Lease.Pixels]::Fraction($bgra, $w, $h, $stride, (& $r $report.control), 0x00FFFF, 8) }
}

function Child-Overlay {
	Add-Type -AssemblyName System.Windows.Forms, System.Drawing
	[void][OmoHwl.Lease.Win]::SetProcessDpiAwarenessContext([IntPtr](-4))
	$make = { param($x, $color) New-Object System.Windows.Forms.Form -Property @{ FormBorderStyle = 'None'; StartPosition = 'Manual'; Location = (New-Object Drawing.Point $x, 120); Size = (New-Object Drawing.Size 300, 200); BackColor = $color; TopMost = $true; ShowInTaskbar = $false } }
	$flagged = & $make 120 ([Drawing.Color]::FromArgb(255, 0, 255))
	$control = & $make 520 ([Drawing.Color]::FromArgb(0, 255, 255))
	$flagged.Add_Shown({
		$control.Show()
		$cleared = @(foreach ($f in @($flagged, $control)) { & $ClearFront -Window $f.Handle.ToInt64() })
		foreach ($f in @($flagged, $control)) { [OmoHwl.Lease.Win]::MakeOverlay($f.Handle) }
		$rect = { param($h) $r = New-Object OmoHwl.Lease.Rect; if (-not [OmoHwl.Lease.Win]::GetWindowRect($h, [ref]$r)) { throw 'GetWindowRect failed' }; @($r.Left, $r.Top, $r.Right, $r.Bottom) }
		$rects = @{ flagged = (& $rect $flagged.Handle); control = (& $rect $control.Handle) }
		# Positive visibility control: both windows must paint before WDA_EXCLUDEFROMCAPTURE can hide only the flagged one.
		$pre = @{ flagged = -1; control = -1 }
		$sw = [Diagnostics.Stopwatch]::StartNew()
		while ($sw.ElapsedMilliseconds -lt 3000) {
			[System.Windows.Forms.Application]::DoEvents()
			Start-Sleep -Milliseconds 50
			try {
				$shot = Read-Screen
				$m = Measure-Frame $shot.bytes $shot.width $shot.height $shot.stride $rects
				$pre = @{ flagged = $m.flagged; control = $m.control }
				if ($pre.flagged -ge 0.8 -and $pre.control -ge 0.8) { break }
			} catch { break }
		}
		$ok = [OmoHwl.Lease.Win]::SetWindowDisplayAffinity($flagged.Handle, 0x11); $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
		$aff = [uint32]0; $read = [OmoHwl.Lease.Win]::GetWindowDisplayAffinity($flagged.Handle, [ref]$aff)
		$report = @{ setOk = $ok; error = $(if ($ok) { 0 } else { $err }); readback = if ($read) { $aff } else { $null }; flagged = $rects.flagged; control = $rects.control; preAffinity = $pre; cleared = $cleared }
		[IO.File]::WriteAllText($WorkerOut, ($report | ConvertTo-Json -Compress))
	})
	[System.Windows.Forms.Application]::Run($flagged)
}

function Capture-Gdi($report) {
	$shot = Read-Screen
	$m = Measure-Frame $shot.bytes $shot.width $shot.height $shot.stride $report
	return @{ route = 'gdi'; flagged = $m.flagged; control = $m.control; width = $shot.width; height = $shot.height }
}

# Built beside the run directory, whose files are labelled Low: a program started from one runs at Low integrity, and the
# tool built in there was denied the monitor.
function Capture-Wgc([string]$dir, $report) {
	$tool = "$dir-wgc"
	try { return Read-Wgc $tool $dir $report } finally {
		if ([IO.Directory]::Exists($tool)) { [IO.Directory]::Delete($tool, $true) }
	}
}

function Read-Wgc([string]$tool, [string]$dir, $report) {
	$ErrorActionPreference = 'Continue'
	$build = & dotnet build (Join-Path $Here 'wgc\omo-hwl-wgc.csproj') -c Release -o $tool --nologo -v q 2>&1 | Out-String
	$ErrorActionPreference = 'Stop'
	$exe = "$tool\omo-hwl-wgc.exe"
	if (-not [IO.File]::Exists($exe)) {
		$tail = $build.Trim() -replace '\s+', ' '
		if ($tail.Length -gt 400) { $tail = $tail.Substring($tail.Length - 400) }
		return @{ route = 'wgc'; error = "build failed: $tail" }
	}
	$out = (& $exe "$dir\wgc.raw" | Out-String).Trim() | ConvertFrom-Json
	if ($out.PSObject.Properties.Name -contains 'error') { return @{ route = 'wgc'; error = $out.error; toolArch = $out.arch } }
	$m = Measure-Frame ([IO.File]::ReadAllBytes("$dir\wgc.raw")) $out.width $out.height $out.stride $report
	return @{ route = 'wgc'; flagged = $m.flagged; control = $m.control; width = $out.width; height = $out.height; toolArch = $out.arch }
}

function Leg-CaptureExclusion {
	$dir = New-RunDir
	$overlay = $null
	try {
		[void][OmoHwl.Lease.Win]::SetProcessDpiAwarenessContext([IntPtr](-4))
		$overlay = [OmoHwl.Token]::Start((Child-Command 'overlay' "$dir\overlay.json"), $KeepLabel)
		$report = (Wait-File "$dir\overlay.json" 30000 "$dir\overlay.json") | ConvertFrom-Json
		$report.cleared | Out-Host
		Start-Sleep -Milliseconds 500
		$facts = Lease-Base 'capture-exclusion'
		$facts.affinity = @{ setOk = $report.setOk; error = $report.error; readback = $report.readback }
		$facts.rects = @{ flagged = $report.flagged; control = $report.control }
		$facts.preAffinity = @{ flagged = $report.preAffinity.flagged; control = $report.preAffinity.control }
		$routes = @()
		foreach ($capture in @({ Capture-Gdi $report }, { Capture-Wgc $dir $report })) {
			try { $routes += (& $capture) } catch { $routes += @{ route = 'unknown'; error = $_.Exception.Message } }
		}
		$facts.routes = $routes
		Emit $facts
	} finally {
		if ($overlay) { Stop-Child $overlay }
		[IO.Directory]::Delete($dir, $true); [Console]::Out.WriteLine("dir REMOVED $dir")
	}
}

function Send-Chord([int[]]$keys) { [void][OmoHwl.Lease.Send]::Keys([uint16[]]$keys, $LeaseTag); Start-Sleep -Milliseconds 1500 }

# A second desktop through the public shortcut (Win+Ctrl+D creates one and switches to it), a target opened there,
# then Win+Ctrl+Left back. Placement is read through IVirtualDesktopManager; the lease visit is a foreground activation.
function Leg-VirtualDesktop {
	$dir = New-RunDir
	$kids = @(); $created = $false; $onOriginDesktop = $true
	try {
		$facts = Lease-Base 'virtual-desktop'
		$vd = New-Object OmoHwl.Lease.Desktops
		$origin = Start-LeaseFixture $dir 'origin'; $kids += $origin.pid
		[void](Invoke-Foreground $origin.form)
		$facts.originDesktop = $vd.DesktopId($origin.form)
		Send-Chord @($VK.Win, $VK.Ctrl, $VK.D)
		$onOriginDesktop = $false
		# The create chord was sent: assume the extra desktop exists until the readback proves otherwise, so a failed
		# read still reaches cleanup in finally.
		$created = $true
		$facts.afterCreate = @{ originOnCurrent = $vd.OnCurrent($origin.form) }
		$created = $facts.afterCreate.originOnCurrent -eq 0
		if (-not $created) { throw 'no second desktop observed' }
		$target = Start-LeaseFixture $dir 'target'; $kids += $target.pid
		$facts.targetDesktop = $vd.DesktopId($target.form)
		Send-Chord @($VK.Win, $VK.Ctrl, $VK.Left)
		$onOriginDesktop = $true
		$facts.before = @{ originOnCurrent = $vd.OnCurrent($origin.form) -eq 1; targetOnCurrent = $vd.OnCurrent($target.form) -eq 1 }
		$enter = Invoke-Foreground $target.form
		$onTarget = Wait-Until { $vd.OnCurrent($target.form) -eq 1 } 3000
		$facts.enter = @{ methods = $enter; foregroundIsTarget = [OmoHwl.Lease.Win]::GetForegroundWindow() -eq $target.form; targetOnCurrent = $onTarget -ge 0; ms = $onTarget }
		$back = Invoke-Foreground $origin.form
		$onOrigin = Wait-Until { $vd.OnCurrent($origin.form) -eq 1 } 3000
		$facts.restore = @{ methods = $back; foregroundIsOrigin = [OmoHwl.Lease.Win]::GetForegroundWindow() -eq $origin.form; originOnCurrent = $onOrigin -ge 0; ms = $onOrigin }
		Emit $facts
	} finally {
		# Close the extra desktop: Win+Ctrl+F4 merges the current desktop into its neighbour. If a failure left us on the
		# origin desktop, move right to the created desktop first; if it left us on the created desktop, close it directly.
		if ($created) {
			try { if ($onOriginDesktop) { Send-Chord @($VK.Win, $VK.Ctrl, $VK.Right) } } catch { [Console]::Out.WriteLine("desktop cleanup right failed: $($_.Exception.Message)") }
			try { Send-Chord @($VK.Win, $VK.Ctrl, $VK.F4) } catch { [Console]::Out.WriteLine("desktop cleanup failed: $($_.Exception.Message)") }
		}
		foreach ($k in $kids) { try { Stop-Child $k } catch { [Console]::Out.WriteLine("child cleanup failed: $($_.Exception.Message)") } }
		[IO.Directory]::Delete($dir, $true); [Console]::Out.WriteLine("dir REMOVED $dir")
	}
}
