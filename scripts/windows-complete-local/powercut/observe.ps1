. "$PSScriptRoot\common.ps1"
try {
    Boot
    Send result @{startup=$true}
} catch {Send fail @{line=$_.InvocationInfo.ScriptLineNumber;type=$_.Exception.GetType().Name;code=$_.Exception.HResult};throw}
