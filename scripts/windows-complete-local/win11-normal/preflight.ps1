$ErrorActionPreference='Stop'
foreach($relative in 'snapshot.ps1','resume-guard.ps1','trust.ps1','trust-check.ps1','prepare.ps1','prepare-fresh.ps1','fresh.ps1','protected.ps1','restore.ps1','installed.ps1','client.ps1','normal-first.ps1','normal-first.test.ps1','observe.ps1','../360-standard-user.ps1','../360-path.test.ps1','../resume-check.ps1'){
    $path=(Resolve-Path (Join-Path $PSScriptRoot $relative)).Path
    $errors=$null
    [void][Management.Automation.Language.Parser]::ParseFile($path,[ref]$null,[ref]$errors)
    if($errors){throw "invalid-script $relative $($errors[0].Extent.StartLineNumber)"}
}
$commands=@(Get-Content "$PSScriptRoot/observe.cmd" | Where-Object {$_ -match ' -Command '})
if($commands.Count -ne 3){throw 'bootstrap-command-count'}
foreach($command in $commands){
    [void][scriptblock]::Create($command.Split(' -Command ')[1].Trim([char]34))
}

$pin=[regex]::Match([IO.File]::ReadAllText("$PSScriptRoot/prepare.ps1"),"(?m)^\`$product='([0-9a-f]{40})'").Groups[1].Value
if(!$pin -or ![IO.File]::ReadAllText("$PSScriptRoot/host.py").Contains("PRODUCT = '$pin'") -or
   ![IO.File]::ReadAllText("$PSScriptRoot/../360-standard-user.ps1").Contains("productSource-ne '$pin'") -or
   ![IO.File]::ReadAllText("$PSScriptRoot/../360-standard-user.test.ps1").Contains("productSource='$pin'")){throw 'win11-product-source-mismatch'}
