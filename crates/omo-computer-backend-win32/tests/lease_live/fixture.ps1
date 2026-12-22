# One ordinary window of another process. Prints its handle once shown, then every press it gets
# with the modifiers held, and every character typed into it.
param([Parameter(Mandatory = $true)][int]$Left)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Omo -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);'
[void][Omo.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))

function Write-Line([string]$text) {
	[Console]::Out.WriteLine($text)
	[Console]::Out.Flush()
}

$form = New-Object System.Windows.Forms.Form -Property @{
	FormBorderStyle = 'None'; StartPosition = 'Manual'; KeyPreview = $true; Text = "omo-lease-fixture-$Left"
	Location = (New-Object Drawing.Point $Left, 150); Size = (New-Object Drawing.Size 300, 300)
}
$form.Add_MouseDown({
	param($sender, $press)
	$at = $sender.PointToScreen($press.Location)
	Write-Line "DOWN $($press.Button) $($at.X) $($at.Y) $([System.Windows.Forms.Control]::ModifierKeys)"
})
$form.Add_KeyPress({ param($sender, $key) Write-Line "CHAR $([int]$key.KeyChar)" })
$form.Add_Shown({ Write-Line "HWND $($form.Handle.ToInt64())" })
[System.Windows.Forms.Application]::Run($form)
