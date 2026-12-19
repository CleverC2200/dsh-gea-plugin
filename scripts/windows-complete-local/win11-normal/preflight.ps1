$ErrorActionPreference='Stop'
foreach($relative in 'prepare.ps1','normal-first.ps1','normal-first.test.ps1','observe.ps1','../360-standard-user.ps1','../360-path.test.ps1','../resume-check.ps1'){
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
