# The settle watcher's live fixture: a WPF window whose provider raises one UIA change per
# command read from stdin (automation, property, structure, focus). Prints "HWND <n>" once
# shown and "DONE <command>" after each change; exits on "quit" or end of input.
$ErrorActionPreference = 'Stop'
[Console]::Error.WriteLine('fixture: loading assemblies')
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, UIAutomationTypes, UIAutomationProvider

[Console]::Error.WriteLine('fixture: building window')
$window = New-Object System.Windows.Window
$window.Title = 'omo-uia-settle-fixture'
$window.Width = 420
$window.Height = 320
$window.Topmost = $true
$panel = New-Object System.Windows.Controls.StackPanel
$button = New-Object System.Windows.Controls.Button
$button.Content = 'Press'
$field = New-Object System.Windows.Controls.TextBox
[void]$panel.Children.Add($button)
[void]$panel.Children.Add($field)
$window.Content = $panel

$peers = [System.Windows.Automation.Peers.UIElementAutomationPeer]
$events = [System.Windows.Automation.Peers.AutomationEvents]
$script:added = 0
# [Console]::In is a synchronized reader whose ReadLineAsync blocks; read the raw stream instead.
$script:input = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$script:line = $null

function Invoke-Command([string]$command) {
    switch ($command) {
        'automation' {
            $peers::CreatePeerForElement($button).RaiseAutomationEvent($events::InvokePatternOnInvoked)
        }
        'property' {
            $peer = $peers::CreatePeerForElement($button)
            $button.Content = "Pressed $script:added"
            $peer.RaisePropertyChangedEvent([System.Windows.Automation.AutomationElementIdentifiers]::NameProperty, 'Press', [string]$button.Content)
        }
        'structure' {
            $script:added += 1
            $extra = New-Object System.Windows.Controls.Button
            $extra.Content = "Added $script:added"
            [void]$panel.Children.Add($extra)
            $window.UpdateLayout()
            $peers::CreatePeerForElement($window).ResetChildrenCache()
        }
        'focus' {
            [void]$window.Activate()
            [void]$field.Focus()
            $peers::CreatePeerForElement($field).RaiseAutomationEvent($events::AutomationFocusChanged)
        }
    }
}

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(20)
$timer.Add_Tick({
    if ($null -eq $script:line -or -not $script:line.IsCompleted) { return }
    $command = $script:line.Result
    if ($null -eq $command -or $command -eq 'quit') { $window.Close(); return }
    Invoke-Command $command.Trim()
    [Console]::Out.WriteLine("DONE $($command.Trim())")
    [Console]::Out.Flush()
    $script:line = $script:input.ReadLineAsync()
})
$window.Add_Loaded({
    [Console]::Error.WriteLine('fixture: loaded')
    $handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).EnsureHandle()
    [Console]::Out.WriteLine("HWND $handle")
    [Console]::Out.Flush()
    $script:line = $script:input.ReadLineAsync()
    $timer.Start()
})
[Console]::Error.WriteLine('fixture: showing')
try { [void]$window.ShowDialog() } catch { [Console]::Error.WriteLine("fixture: show failed: $_"); exit 2 }
