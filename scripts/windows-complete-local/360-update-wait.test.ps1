$ErrorActionPreference = 'Stop'
Add-Type -Path @(
    (Join-Path $PSScriptRoot '../../desktop/build/UpdateInstallation.cs'),
    (Join-Path $PSScriptRoot '360-update-wait-fixture.cs')
) -CompilerOptions '/langversion:5'
$folder = [IO.Directory]::CreateTempSubdirectory('gea-install-wait-').FullName
try {
    $worker = Join-Path $folder 'worker.cjs'
    [IO.File]::WriteAllText($worker, 'setTimeout(() => process.exit(Number(process.argv[2])), Number(process.argv[3]));')
    [GeaUpdate.Tests.InstallWaitFixture]::Run((Get-Command node).Source, $worker)
} finally {
    Remove-Item -LiteralPath $folder -Recurse -Force
}
