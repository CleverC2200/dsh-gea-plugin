$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot '../../desktop/build/RebootContinuation.cs')
$folder=[IO.Directory]::CreateTempSubdirectory('gea-reboot-').FullName
try {
    $state=Join-Path $folder 'journal'
    $read=[Func[string]]{ if ([IO.File]::Exists($state)) { [IO.File]::ReadAllText($state) } else { [NullString]::Value } }
    $write=[Action[string]]{ param($value) [IO.File]::WriteAllText($state,$value) }
    $boot=[Func[string]]{ 'boot-one' }
    foreach ($code in 3010,1641) {
        if (Test-Path $state) { Remove-Item $state }
        $protocol=[GeaUpdate.RebootContinuation]::new($read,$write,$boot)
        $protocol.Arm()
        $protocol.Installed($code)
        $protocol.Installed(0)
        $resumed=[GeaUpdate.RebootContinuation]::new($read,$write,$boot)
        if ($resumed.BeforeVerify() -ne $code) { throw 'Same boot accepted pending reboot as ready' }
        if (![IO.File]::ReadAllText($state).Contains('installed-pending-reboot')) { throw 'Pending result was discarded' }
        $next=[GeaUpdate.RebootContinuation]::new($read,$write,[Func[string]]{ 'boot-two' })
        if ($next.BeforeVerify() -ne 0) { throw 'Boot transition could not resume verification' }
        $again=[GeaUpdate.RebootContinuation]::new($read,$write,[Func[string]]{ 'boot-two' })
        if ($again.BeforeVerify() -ne 0 -or ![IO.File]::ReadAllText($state).Contains('verifying')) { throw 'Second interruption lost verification progress' }
    }
    Write-Host 'PASS durable reboot continuation: 3010/1641, same boot blocked, next boot and second interruption retained'
} finally { Remove-Item $folder -Recurse -Force }
