$ErrorActionPreference='Stop'
node --test "$PSScriptRoot/../../desktop/installation-readiness.test.cjs"
if ($LASTEXITCODE) {throw 'Installation readiness public contract failed'}
