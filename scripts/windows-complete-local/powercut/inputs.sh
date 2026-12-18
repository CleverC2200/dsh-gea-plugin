set -euo pipefail
cd "$RUNNER_TEMP"
url="repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
for attempt in $(seq 1 130); do
  artifact=$(gh api "$url/artifacts" --jq ".artifacts[] | select(.name==\"sealed-$GITHUB_RUN_ATTEMPT\")|.id" || true)
  if [[ "$artifact" =~ ^[0-9]+$ ]]; then
    if ! gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$artifact/zip" > sealed.zip; then
      sleep 20
      continue
    fi
    unzip -q sealed.zip gea-updates.enc key.bin
    node "$GITHUB_WORKSPACE/scripts/windows-complete-local/powercut/transport.mjs" open
    mkdir -p media
    tar -xf gea-updates.tar -C media replay.exe manifest.txt
    exit 0
  fi
  if [[ $(gh api "$url/jobs" --jq '[.jobs[]|select(.name=="candidate" and .conclusion=="failure")]|length' || true) = 1 ]]; then exit 1; fi
  sleep 20
done
exit 1
