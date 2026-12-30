# Two topmost forms of another process, without any capture flag: a green target on the left screen
# edge, under the lease border, that prints every press it gets, and a control in the border's colour.
# Prints both handles once shown.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Omo -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);'
[void][Omo.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))

function New-Form([int]$x, [int]$y, [int]$width, [int]$height, [string]$colour) {
	New-Object System.Windows.Forms.Form -Property @{
		FormBorderStyle = 'None'; StartPosition = 'Manual'; ShowInTaskbar = $false; TopMost = $true
		Location = (New-Object Drawing.Point $x, $y); Size = (New-Object Drawing.Size $width, $height)
		BackColor = [Drawing.ColorTranslator]::FromHtml($colour)
	}
}

$target = New-Form 0 200 300 300 '#00c853'
$control = New-Form 600 200 200 200 '#155dfc'
$target.Add_MouseDown({
	param($sender, $press)
	$at = $sender.PointToScreen($press.Location)
	[Console]::Out.WriteLine("DOWN $($at.X) $($at.Y)")
	[Console]::Out.Flush()
})
$target.Add_Shown({
	$control.Show()
	$control.Refresh()
	$target.Refresh()
	[Console]::Out.WriteLine("READY $($target.Handle.ToInt64()) $($control.Handle.ToInt64())")
	[Console]::Out.Flush()
})
[System.Windows.Forms.Application]::Run($target)
