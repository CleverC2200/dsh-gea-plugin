#!/usr/bin/env bash
set -euo pipefail
out="$GITHUB_WORKSPACE/outputs"
candidate="$GITHUB_WORKSPACE/candidate"
gea="$candidate/dsh-gea-plugin"
workbench="$candidate/dsh-agent-workbench"
manage="$candidate/dsh-agent-manage"
core="$GITHUB_WORKSPACE/official-latest-standard"
core_head=17746ac35c8fa08e2da98f2127b05f421132cb16
source="$GITHUB_WORKSPACE/source/official-core"

mkdir -p "$out"
cd "$gea"
corepack enable
cp "$RUNNER_TEMP/hosted-sdk-capacity.json" "$out/hosted-sdk-capacity.json"
test "$(git -C "$core" rev-parse HEAD)" = "$core_head"

jq -n --arg root "$candidate" --arg core "$core_head" --arg workbench "$(git -C "$workbench" rev-parse HEAD)" --arg manage "$(git -C "$manage" rev-parse HEAD)" --arg gea "$(git -C "$gea" rev-parse HEAD)" '
 {task:"gea-startup-recovery-0.0.392",core:$core,repositories:[
  {repo:"dsh-agent-workbench",path:($root+"/dsh-agent-workbench"),head:$workbench},
  {repo:"dsh-agent-manage",path:($root+"/dsh-agent-manage"),head:$manage},
  {repo:"dsh-gea-plugin",path:($root+"/dsh-gea-plugin"),head:$gea}
 ]}' > "$out/source.json"

node --input-type=module <<'NODE' 2>&1 | tee "$out/prepare-dsh-gea-plugin-upstreams.log"
import {prepareQualityUpstreams,bindQualityUpstreamInputs} from './scripts/quality-upstreams.mjs';
const upstream=process.env.GITHUB_WORKSPACE+'/quality-upstreams';
const inputs=process.env.GITHUB_WORKSPACE+'/upstream-inputs';
await prepareQualityUpstreams(upstream);
await bindQualityUpstreamInputs(upstream,inputs,{prepare:true});
NODE

for repo in dsh-agent-manage dsh-agent-workbench dsh-gea-plugin; do
  printf "Preparing %s\n" "$repo"
  node scripts/plugin-split-development.mjs prepare --input "$out/source.json" --repo "$repo" 2>&1 | tee "$out/prepare-$repo.log"
done
node --input-type=module <<'NODE' 2>&1 | tee "$out/prepare-dsh-agent-workbench-aps.log"
import {execFileSync} from 'node:child_process';
import {acquireBuild} from './scripts/build-admission.mjs';
const cwd=process.env.GITHUB_WORKSPACE+'/candidate/dsh-agent-workbench/business/inventory-apsplan/source';
const release=acquireBuild({operation:'prepare',cwd});
try {
  execFileSync('npm',['ci','--ignore-scripts','--prefer-offline','--no-audit','--no-fund'],{cwd,stdio:'inherit'});
} finally {
  release();
}
NODE
for repo in dsh-agent-manage dsh-agent-workbench dsh-gea-plugin; do
  target=plugin
  if [[ "$repo" == dsh-agent-workbench ]]; then target=all; fi
  node scripts/plugin-split-development.mjs build --input "$out/source.json" --repo "$repo" --target "$target" 2>&1 | tee "$out/build-$repo.log"
done

npm install --prefix "$RUNNER_TEMP/packing-pnpm" --ignore-scripts --no-package-lock --no-audit --no-fund pnpm@11.7.0
pnpm="$RUNNER_TEMP/packing-pnpm/node_modules/pnpm/bin/pnpm.mjs"
test -r "$pnpm"
jq --arg core "$core" --arg pnpm "$pnpm" '
  {core:{path:$core,head:.core,version:"0.2.0-rc.2"},pnpm:$pnpm,
   versions:{"@cleverc2200/dsh-agent-workbench":"0.1.196","dsh-agent-manage":"0.6.3-company.96","@cleverc2200/gea-dsh-prototype":"0.0.392","@changfenhuang/dsh-genui":"0.16.0-company.1","dsh-better-sidebar":"0.24.1"},
   repositories:[.repositories[] | .buildReceipt=(.path+"/.runtime/development/build-"+(if .repo=="dsh-agent-workbench" then "all" else "plugin" end)+".json")] }
' "$out/source.json" > "$out/raw-package-input.json"
for repo in dsh-agent-workbench dsh-agent-manage; do
  node scripts/pack-raw.mjs --input "$out/raw-package-input.json" --repo "$repo" --destination "$out/raw-$repo" > "$out/raw-$repo.json"
done
jq --slurpfile wb "$out/raw-dsh-agent-workbench.json" --slurpfile mg "$out/raw-dsh-agent-manage.json" '
 .repositories |= map(if .repo=="dsh-agent-workbench" then .archive=$wb[0].artifact elif .repo=="dsh-agent-manage" then .archive=$mg[0].artifact else . end)
' "$out/raw-package-input.json" > "$out/official-request.json"
runtime="$GITHUB_WORKSPACE/delivery-runtime"
mkdir "$runtime"
cp scripts/delivery-runtime/{package.json,pnpm-lock.yaml} "$runtime/"
(cd "$runtime" && corepack pnpm install --frozen-lockfile --ignore-scripts --prefer-offline)
node scripts/plugin-split-development.mjs deliver --input "$out/official-request.json" --destination "$out/official-delivery" --tool-head "$(git rev-parse HEAD)" --runtime "$runtime"

support="$GITHUB_WORKSPACE/build-task/release-support"
cp "$support"/{baseline.py,prepare-official.mjs,prepare-channels.mjs,desktop-core-environment.json,desktop-2026*.json} "$out/"
python3 "$out/baseline.py" "$out/deployed-baseline"
jq '[.sources[]|{key:.repo,value:.head}]|from_entries' "$out/deployed-baseline/baseline.json" >"$out/observed-main-heads.json"
jq '[.repositories[]|{key:.repo,value:.head}]|from_entries' "$out/source.json" >"$out/release-source-heads.json"
jq -e --slurpfile sources "$out/release-source-heads.json" '
 ."dsh-gea-plugin"==$sources[0]."dsh-gea-plugin" and
 ."dsh-agent-workbench"=="60c44c76d66ce6b3ef962028156799dd30196fff" and
 ."dsh-agent-manage"=="867e744006386c9a867c0143444921e47eccb32e"
' "$out/observed-main-heads.json" >/dev/null
git -C "$workbench" merge-base --is-ancestor HEAD 60c44c76d66ce6b3ef962028156799dd30196fff
git -C "$manage" merge-base --is-ancestor HEAD 867e744006386c9a867c0143444921e47eccb32e
node "$out/prepare-official.mjs"
node "$out/prepare-channels.mjs" official-release deployed-baseline channels-ready

mkdir "$out/release-proof"
for repo in dsh-agent-manage dsh-agent-workbench dsh-gea-plugin; do
  cp "$candidate/$repo"/.runtime/development/build-*.json "$out/release-proof/$repo-build.json"
done
(cd "$out/release-suite/packages" && shasum -a 256 *.tgz > "$out/release-proof/SHA256SUMS")

node scripts/runtime-environment.mjs --core "$core" --purpose reception
node scripts/plugin-reception.mjs --manifest "$out/release-suite/manifest.json" --core "$core" --pnpm "$pnpm" --home "$out/reception-home" --evidence "$out/reception" 2>&1 | tee "$out/reception.log"
jq -e '.success and .status=="installed-and-host-observed"' "$out/reception/result.json"
