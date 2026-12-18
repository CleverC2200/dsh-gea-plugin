function Get-GeaRecoveryLogOffset([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)) { return 0L }
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try { return $stream.Length } finally { $stream.Dispose() }
}

function Get-GeaRecoveryAttempt([string]$Path, [long]$Offset) {
    if ($Offset -lt 0) { throw 'Invalid recovery log offset' }
    $state = [pscustomobject]@{ Resumed = $false; Completed = $false; Succeeded = $false; Code = $null; Failure = $null }
    if (!(Test-Path -LiteralPath $Path)) {
        if ($Offset -ne 0) { throw 'Recovery log disappeared after dispatch boundary' }
        return $state
    }
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
        if ($stream.Length -lt $Offset) { throw 'Recovery log truncated after dispatch boundary' }
        $stream.Position = $Offset
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true)
        try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
    $end = $text.LastIndexOf("`n")
    if ($end -lt 0) { return $state }
    foreach ($line in $text.Substring(0, $end).Split("`n")) {
        if ($line.TrimEnd([char]13) -notmatch '^\S+ (.+)$') { continue }
        $stage = $Matches[1]
        if ($stage -eq 'resume') {
            if ($state.Resumed) { throw 'Multiple resume attempts after one dispatch boundary' }
            $state.Resumed = $true
            continue
        }
        if (!$state.Resumed -or $state.Completed) { continue }
        if ($stage -match '^finished ([0-9]+)$') {
            $state.Completed = $true
            $state.Code = $Matches[1]
            $state.Succeeded = $state.Code -ceq '0'
            if (!$state.Succeeded) { $state.Failure = 'finished-nonzero' }
        } elseif ($stage -match '^error(?:\s|$)') {
            $state.Completed = $true
            $state.Failure = 'error'
        }
    }
    return $state
}
