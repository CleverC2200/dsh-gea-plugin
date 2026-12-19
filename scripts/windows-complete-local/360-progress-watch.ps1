param([Parameter(Mandatory)][string]$Output, [Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][string]$Digest, [Parameter(Mandatory)][int]$SourcePid)
$ErrorActionPreference = 'Stop'
if ($Digest -notmatch '^[a-f0-9]{64}$' -or $Version -notmatch '^[0-9A-Za-z.\-]+$') { throw 'Invalid progress observation identity' }
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class GeaWindow { [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }'
$source=[Diagnostics.Process]::GetProcessById($SourcePid)
$sourceStarted=$source.StartTime.ToUniversalTime().ToString('o')
$source.Dispose()
[IO.File]::WriteAllText($Output + '.ready', 'ready')
$timer = [Diagnostics.Stopwatch]::StartNew()
$log = Join-Path $env:TEMP ('Synear-GEA-' + $Version + '-recovery.log')
try {
    while ($timer.Elapsed.TotalSeconds -lt 60) {
        if ([IO.File]::Exists($Output + '.stop')) { break }
        if ([IO.File]::Exists($log)) {
            $frames = @(Get-Content -LiteralPath $log -ErrorAction SilentlyContinue | Where-Object { $_ -match ' progress-frame ' })
            foreach ($line in $frames) {
                try {
                    $frame = ($line -split ' progress-frame ', 2)[1] | ConvertFrom-Json
                    if ($frame.version -ne $Version -or $frame.sourceDigest -ne $Digest) { continue }
                    $process = [Diagnostics.Process]::GetProcessById([int]$frame.pid)
                    try {
                        $started = $process.StartTime.ToUniversalTime().ToString('o')
                        if ($started -ne $frame.startedUtc -or $process.MainWindowHandle -eq [IntPtr]::Zero -or -not [GeaWindow]::IsWindowVisible($process.MainWindowHandle)) { continue }
                        $row = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $process.Id)
                        $wrapper = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $row.ParentProcessId)
                        if (!$wrapper -or $wrapper.ParentProcessId -ne $SourcePid -or !$wrapper.ExecutablePath -or
                            (Get-FileHash -LiteralPath $wrapper.ExecutablePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Digest) { continue }
                        $wrapperProcess=[Diagnostics.Process]::GetProcessById([int]$wrapper.ProcessId)
                        try { $wrapperStarted=$wrapperProcess.StartTime.ToUniversalTime().ToString('o') } finally { $wrapperProcess.Dispose() }
                        if ([datetime]$wrapperStarted-lt [datetime]$sourceStarted -or [datetime]$started-lt [datetime]$wrapperStarted) { continue }
                        $helper = @{pid=$process.Id; startedUtc=$started; version=$Version; sourceDigest=$Digest}
                        @{status='observed'; helper=$helper; events=@($frame); wrapperPid=$wrapper.ProcessId; wrapperStartedUtc=$wrapperStarted; sourcePid=$SourcePid; sourceStartedUtc=$sourceStarted; observedSegment='source-to-outer-wrapper-to-coordinator-first-frame'; visibleWindow=$true; crossProcessDurationMs=$null} |
                            ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $Output -Encoding utf8
                        exit 0
                    } finally { $process.Dispose() }
                } catch { }
            }
        }
        Start-Sleep -Milliseconds 200
    }
    @{status='unconfirmed'; events=@(); sourcePid=$SourcePid; crossProcessDurationMs=$null} | ConvertTo-Json -Compress | Set-Content -LiteralPath $Output -Encoding utf8
} catch {
    @{status='failed'; reason=$_.Exception.GetType().Name; events=@()} | ConvertTo-Json -Compress | Set-Content -LiteralPath $Output -Encoding utf8
    exit 1
}
