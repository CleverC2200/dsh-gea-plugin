function Assert-GeaRebootInventory([string]$Directory,[string]$Manifest,[bool]$SystemCompiler) {
    $module=Join-Path $PSScriptRoot $(if($SystemCompiler){'resume-fixture.mjs'}else{'360-msi.mjs'})
    $method=if($SystemCompiler){'verifyRebootSystemFiles'}else{'verifyInstalledFiles'}
    $directoryPath=(Get-Item -LiteralPath $Directory -ErrorAction Stop).FullName
    $manifestPath=(Get-Item -LiteralPath $Manifest -ErrorAction Stop).FullName
    node --input-type=module -e 'import{pathToFileURL}from"node:url";const module=await import(pathToFileURL(process.argv[2]).href);await module[process.argv[3]](process.argv[4],process.argv[5]);' gea-reboot-inventory $module $method $directoryPath $manifestPath
    if ($LASTEXITCODE -ne 0) { throw 'REBOOT_INVENTORY_MISMATCH' }
}

function Get-GeaRebootNativeCodes([string]$Path) {
    foreach ($line in Get-Content -LiteralPath $Path -ErrorAction Stop) {
        foreach ($match in [regex]::Matches($line,'MainEngineThread is returning ([0-9]+)(?:[.\s]|$)')) {
            [int]::Parse($match.Groups[1].Value,[Globalization.CultureInfo]::InvariantCulture)
        }
    }
}
