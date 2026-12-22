# Prints one JSON line per second with the cores, the threads waiting for one and how busy the cores are, until the
# file $Stop exists.
param([Parameter(Mandatory = $true)][string]$Stop)
$ErrorActionPreference = 'Stop'
$counters = '\System\Processor Queue Length', '\Processor(_Total)\% Processor Time'
do {
	$samples = (Get-Counter -Counter $counters -SampleInterval 1).CounterSamples
	$queue = $samples | Where-Object { $_.Path -like '*queue length' }
	$busy = $samples | Where-Object { $_.Path -like '*processor time' }
	$line = @{ cores = [Environment]::ProcessorCount; queue = $queue.CookedValue; busy = $busy.CookedValue } | ConvertTo-Json -Compress
	[Console]::Out.WriteLine($line)
	[Console]::Out.Flush()
} until ([IO.File]::Exists($Stop))
