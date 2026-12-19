$ErrorActionPreference='Stop'
node --test "$PSScriptRoot/../../desktop/installation-readiness.test.cjs" "$PSScriptRoot/resume-fixture.test.mjs"
if ($LASTEXITCODE) {throw 'Installation readiness public contract failed'}
