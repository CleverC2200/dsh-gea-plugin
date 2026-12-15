$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '360-matrix.ps1')
$sample = @{status='partial'; stages=@{native=@{acceptance=@{downloadUrl='http://127.0.0.1:1234/private';pid=742};hops=@(@{candidateFeedUrl='https://example.invalid?secret';draft=$true})}}}
$output = ConvertTo-GeaPublicReceipt $sample
$restored = $output | ConvertFrom-Json
if ($output -match 'http|private|secret|downloadUrl|candidateFeedUrl' -or $restored.stages.native.acceptance.pid -ne 742 -or !$restored.stages.native.hops[0].draft) { throw 'unsafe-or-incomplete-receipt' }
$versions = '20261125.1','20261125.4','20261130.2','20261207.3','20261211.2','20261214.1' | ForEach-Object { "0.2.0-rc.2.$_" }
$cases = @(Get-GeaSignedCases $versions)
if (($cases.id -join ',') -ne 'A,B,C,D-20261125.1,D-20261125.4,D-20261130.2,D-20261207.3,D-20261211.2,E-I,F,G,H') { throw 'signed-case-missing' }
if (($cases | Where-Object id -eq 'E-I').baseline -ne $versions[-1]) { throw 'wrong-live-baseline' }
foreach ($invalid in @(@($versions[1..5]),@($versions+$versions[0]),@($versions[0..4]))) {
    try { Get-GeaSignedCases $invalid }
    catch { if ($_.Exception.Message -eq 'invalid-signed-baselines') { continue }; throw }
    throw 'invalid-baselines-accepted'
}
$env:RUNNER_TEMP = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid())
$env:GITHUB_ACTIONS = 'false'
try {
    foreach ($case in $cases) {
        & (Join-Path $PSScriptRoot '360-probe.ps1') -Candidate -Qualification -Group $case.group -Baseline $case.baseline
        $receipt = Get-Content (Join-Path $env:RUNNER_TEMP 'gea-360-evidence/result.json') -Raw | ConvertFrom-Json
        $timing = @{A='none';B='before-install';C='before-first-launch';D='after-old';E='after-old';F='before-install';G='after-old';H='after-path-migration'}
        if ($receipt.mode -ne 'qualification' -or $receipt.guard.plannedInstall -ne $timing[$case.group]) { throw 'wrong-signed-guard-order' }
        if ($receipt.failure.stage -ne 'runner' -or $receipt.status -ne 'failed' -or $receipt.baseline -ne $case.baseline -or $receipt.group -ne $case.group) { throw 'wrong-signed-case' }
        if ($receipt.guard.expected -ne ($case.group -ne 'A') -or ($receipt.stages.old.status -eq 'blocked') -ne ($case.group -in 'D','E','G')) { throw 'wrong-security-or-upgrade-expectation' }
    }
} finally {
    Remove-Item -LiteralPath $env:RUNNER_TEMP -Recurse -Force -ErrorAction SilentlyContinue
}
$bridge = @{version='0.2.0-rc.2.20261125.1';signer='bridge'}
$signature = @{Status='NotTrusted';SignerCertificate=@{Thumbprint='CF9D9B12FE43DA6DF5411A00AAE2C0DD0ED280E2'};TimeStamperCertificate=$true}
foreach ($errorCase in 'installed','modern','thumbprint','tampered') {
    $row = $bridge.Clone()
    $sample = $signature.Clone()
    if ($errorCase -eq 'modern') { $row.version='0.2.0-rc.2.20261214.1' }
    if ($errorCase -eq 'thumbprint') { $sample.SignerCertificate=@{Thumbprint='wrong'} }
    if ($errorCase -eq 'tampered') { $sample.Status='HashMismatch' }
    try { Assert-GeaPredecessorSignature $row $sample }
    catch { if ($_.Exception.Message -eq 'invalid-predecessor-signature') { continue }; throw }
    throw 'unexpected-legacy-signer-accepted'
}
$env:GITHUB_SHA = 'a' * 40
$env:GITHUB_RUN_ID = '55'
$env:GEA_WINDOWS_STORE_CERT_SHA1 = 'e' * 40
$item = @{run='55';source=$env:GITHUB_SHA;signed=$true;timestampedSigner=$env:GEA_WINDOWS_STORE_CERT_SHA1;recoverySha256=('b' * 64);version='0.2.0-rc.2.20261215.921';artifact='Synear-GEA-0.2.0-rc.2.20261215.921-win-x64-signed.exe'}
Assert-GeaSignedInput $item
foreach ($key in 'run','source','signed','timestampedSigner','recoverySha256','artifact') {
    $invalid = $item.Clone()
    $invalid[$key] = 'wrong'
    try { Assert-GeaSignedInput $invalid }
    catch { if ($_.Exception.Message -eq 'signed-input-mismatch') { continue }; throw }
    throw 'candidate-identity-not-verified'
}
& {
    $row = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows-predecessors.json') -Raw | ConvertFrom-Json)[0]
    $downloads = $PSScriptRoot
    $stage = 'download-old'
    $report = @{stages=@{'download-old'=@{}}}
    function Set-GeaProbeStage {}
    function Invoke-WebRequest {}
    function Get-FileHash { @{Hash=$row.sha256} }
    $check = @{prepared=$false; after='NotTrusted'}
    function Get-AuthenticodeSignature {
        $result = $signature.Clone()
        if ($check.prepared) { $result.Status = $check.after }
        $result
    }
    function Install-GeaProbePackage { throw 'install-started' }
    try { Install-GeaPredecessor $row; throw 'bridge-requires-isolation' }
    catch { if ($_.Exception.Message -ne 'isolated-bridge-required') { throw } }
    function Initialize-GeaBridgeTrust { $check.prepared = $true }
    try { Install-GeaPredecessor $row; throw 'bridge-requires-valid-status' }
    catch { if ($_.Exception.Message -ne 'invalid-predecessor-signature' -or !$check.prepared) { throw } }
    $check.prepared = $false
    $signature = $signature.Clone()
    $signature.Status = 'UnknownError'
    $signature.TimeStamperCertificate = $null
    $check.after = 'UnknownError'
    try { Install-GeaPredecessor $row; throw 'unknown-bridge-accepted' }
    catch { if ($_.Exception.Message -ne 'invalid-predecessor-signature' -or !$check.prepared) { throw } }
    $check.prepared = $false
    $check.after = 'Valid'
    try { Install-GeaPredecessor $row; throw 'untimestamped-bridge-accepted' }
    catch { if ($_.Exception.Message -ne 'invalid-predecessor-signature' -or !$check.prepared) { throw } }
    $check.prepared = $false
    $signature.TimeStamperCertificate = $true
    try { Install-GeaPredecessor $row; throw 'missing-install' }
    catch { if ($_.Exception.Message -ne 'install-started' -or $report.stages[$stage].signatureAfterTrust -ne 'Valid') { throw } }
}
