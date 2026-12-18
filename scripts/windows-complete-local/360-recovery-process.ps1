function Wait-GeaRecoveryChild {
    param([Diagnostics.Process]$Owner, [string]$Name, [scriptblock]$Query, [int]$Seconds = 150)
    $end = [DateTime]::UtcNow.AddSeconds($Seconds)
    while (!$Owner.HasExited -and [DateTime]::UtcNow -lt $end) {
        $row = & $Query $Owner $Name
        if ($row) {
            $child = $null
            try {
                $child = [Diagnostics.Process]::GetProcessById($row.ProcessId)
                $null = $child.Handle
                if (!$child.HasExited) { return $child }
                $child.Dispose()
            } catch {
                if ($child) { $child.Dispose() }
                if ($_.Exception -isnot [ArgumentException] -and $_.Exception.InnerException -isnot [ArgumentException] -and
                    $_.Exception -isnot [InvalidOperationException] -and $_.Exception.InnerException -isnot [InvalidOperationException]) { throw }
            }
        }
        Start-Sleep -Milliseconds 60
    }
    throw "No $Name under $($Owner.Id)"
}
