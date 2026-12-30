#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export PATH="$temp:$PATH"
export EBA_PROJECT=synthetic EBA_REGION=us-central1 EBA_API_SERVICE=api EBA_WEB_SERVICE=web EBA_MIGRATION_JOB=migrate
export EBA_EDGE_URL=https://example.invalid EBA_RELEASE_REPOSITORY=registry.invalid/eba/repo
export old_digest="sha256:$(printf '%064d' 0)" new_digest="sha256:$(printf '%064d' 1)"
export EBA_API_IMAGE="$EBA_RELEASE_REPOSITORY/api@$new_digest"
export EBA_WEB_IMAGE="$EBA_RELEASE_REPOSITORY/web@$new_digest"
export calls="$temp/calls"
export fail_web=false
cat > "$temp/gcloud" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$calls"
service="$4"
case "$2 $3" in
  'services describe')
    if grep -Fq "run deploy $service " "$calls"; then
      jq -n --arg ready "$service-new" '{status:{latestReadyRevisionName:$ready,latestCreatedRevisionName:$ready}}'
    else
      jq -n --arg revision "$service-old" '{status:{traffic:[{percent:100,revisionName:$revision}]}}'
    fi ;;
  'revisions describe')
    target="${service%-old}"
    name="$target"
    if [[ "$target" == api ]]; then name=app; fi
    jq -n --arg name "$name" --arg image "$EBA_RELEASE_REPOSITORY/$target@$old_digest" '{spec:{containers:[{name:$name,image:$image}]}}' ;;
esac
MOCK
cat > "$temp/curl" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "${!#}" in
  */api) echo 404 ;;
  */api/health) echo '{"ok":true,"productionMode":true}' ;;
  */web-manifest.json) echo '{"assets":{"app.js":"/app.js?v=test"}}' ;;
  */web-healthz)
    if "$fail_web" && grep -Fq -- '--to-revisions web-new=100' "$calls"; then exit 22; fi
    echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
MOCK
chmod +x "$temp/gcloud" "$temp/curl"
bash "$root/scripts/release-cloud-run.sh"
grep -Fq 'run jobs execute migrate' "$calls"
grep -Fq -- '--to-revisions api-new=100' "$calls"
grep -Fq -- '--to-revisions web-new=100' "$calls"
: > "$calls"
export fail_web=true
if bash "$root/scripts/release-cloud-run.sh"; then
  echo 'Failed edge health must fail the release.' >&2
  exit 1
fi
grep -Fq -- '--to-revisions web-old=100' "$calls"
grep -Fq -- '--to-revisions api-old=100' "$calls"
: > "$calls"
export fail_web=false EBA_API_IMAGE="$EBA_RELEASE_REPOSITORY/api@$old_digest"
bash "$root/scripts/release-cloud-run.sh"
! grep -Fq 'run jobs' "$calls"
! grep -Fq 'run deploy api' "$calls"
grep -Fq -- '--to-revisions web-new=100' "$calls"
echo "Cloud Run release, rollback and web-only release simulation passed."
