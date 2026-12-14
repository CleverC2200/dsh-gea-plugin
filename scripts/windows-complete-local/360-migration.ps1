function Get-GeaRegistration {
    $root = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    @(Get-ItemProperty -Path "$root\*" | Where-Object { $_.DisplayName -like '*GEA*' -and $_.DisplayIcon -like "*$install\*" -or $_.DisplayName -eq 'Synear GEA' })
}

function Get-GeaLegacyInstall {
    Set-GeaProbeStage 'legacy-registration'
    $record = $report.stages['legacy-registration']
    $keys = @(Get-GeaRegistration)
    $record.entries = $keys.Count
    if ($keys.Count -ne 1) { throw 'legacy-registration-missing' }
    $key = $keys[0]
    $id = $key.PSChildName
    if ($id -notmatch '^[0-9a-f-]{36}$') { throw 'legacy-registration-id' }
    $record.id = $id
    $record.displayVersion = $key.DisplayVersion
    $record.installLocationMatches = (Get-ItemPropertyValue -LiteralPath "HKCU:\Software\$id" -Name InstallLocation) -eq $install
    $record.rootFiles = @(Get-ChildItem -LiteralPath $install -File -Force | Where-Object { $_.Name -match '^(Uninstall .*\.exe|uninstallerIcon\.ico|7zip-.*\.txt)$' } | ForEach-Object Name)
    if ($key.UninstallString -notmatch '^"D:\\GEA\\(Uninstall [a-zA-Z ]+\.exe)" /currentuser$' -or !$record.installLocationMatches) { throw 'legacy-registration-mismatch' }
    $record.uninstaller = $Matches[1]
    $record.status = 'passed'
    Save-GeaReport
}
