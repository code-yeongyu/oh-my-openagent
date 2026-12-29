# The settle watcher's live fixture: a WPF window whose provider raises one UIA change per
# command (automation, property, structure, focus). Commands arrive as numbered files
# <dir>\<n>.cmd (dir = first argument). Prints "HWND <n>" once shown and "DONE <command>"
# after each change. The parent owns the fixture process.
param([Parameter(Mandatory = $true)][string]$CommandDir)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:OMO_UIA_FIXTURE -ne '1') {
    throw 'UNMEASURED: requires the hosted UIA fixture job'
}
[Console]::Error.WriteLine('fixture: loading assemblies')
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, UIAutomationTypes, UIAutomationProvider

[Console]::Error.WriteLine('fixture: building window')
$window = New-Object System.Windows.Window
$window.Title = 'omo-uia-settle-fixture'
$window.Width = 420
$window.Height = 320
$window.ShowActivated = $false
$window.ShowInTaskbar = $false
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
$script:next = 1

function Publish-FixtureChange([string]$command) {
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
            # Exercise the notification, not an actual keyboard focus transfer.
            $peers::CreatePeerForElement($field).RaiseAutomationEvent($events::AutomationFocusChanged)
        }
        default { throw 'Unexpected fixture command' }
    }
}

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(20)
$timer.Add_Tick({
    $file = Join-Path $CommandDir "$script:next.cmd"
    if (-not (Test-Path $file)) { return }
    $command = (Get-Content -Raw $file).Trim()
    Remove-Item $file
    $script:next += 1
    Publish-FixtureChange $command
    if ($window.IsActive -or $window.IsKeyboardFocusWithin) { throw 'Fixture took focus' }
    [Console]::Out.WriteLine("DONE $command")
    [Console]::Out.Flush()
})
$window.Add_Loaded({
    [Console]::Error.WriteLine('fixture: loaded')
    $handle = (New-Object System.Windows.Interop.WindowInteropHelper $window).EnsureHandle()
    [Console]::Out.WriteLine("HWND $handle")
    [Console]::Out.Flush()
    $timer.Start()
})
[Console]::Error.WriteLine('fixture: showing')
$window.Show()
[System.Windows.Threading.Dispatcher]::Run()
