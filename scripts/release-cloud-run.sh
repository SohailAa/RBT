#!/usr/bin/env bash
set -euo pipefail

: "${EBA_PROJECT:?}" "${EBA_REGION:?}" "${EBA_API_SERVICE:?}" "${EBA_WEB_SERVICE:?}"
: "${EBA_MIGRATION_JOB:?}" "${EBA_EDGE_URL:?}" "${EBA_RELEASE_REPOSITORY:?}"
: "${EBA_API_IMAGE:?}" "${EBA_WEB_IMAGE:?}"
for image in "$EBA_API_IMAGE" "$EBA_WEB_IMAGE"; do
  [[ "$image" == "$EBA_RELEASE_REPOSITORY/"* ]] && [[ "$image" =~ @sha256:[0-9a-f]{64}$ ]] ||
    { echo "Use a digest in the configured registry." >&2; exit 1; }
done
[[ "$EBA_EDGE_URL" =~ ^https://[a-z0-9.-]+$ ]] || { echo "An HTTPS clinical origin is required." >&2; exit 1; }
export CLOUDSDK_CORE_DISABLE_PROMPTS=1
common=(--project "$EBA_PROJECT" --region "$EBA_REGION")

snapshot() {
  local revision
  revision=$(gcloud run services describe "$1" "${common[@]}" --format=json |
    jq -er '
      (.status.traffic | map(select(.percent > 0))) as $traffic |
      if ($traffic|length) != 1 or $traffic[0].percent != 100 then
        error("Release requires a single known-good serving revision")
      else $traffic[0].revisionName end')
  gcloud run revisions describe "$revision" "${common[@]}" --format=json |
    jq -ce --arg name "$2" --arg revision "$revision" '
      {revision: $revision, image: (.spec.containers[] | select(.name == $name) | .image)}'
}
candidate() {
  local service="$1" container="$2" image="$3"
  gcloud run deploy "$service" "${common[@]}" --container "$container" --image "$image" --no-traffic --quiet >&2
  gcloud run services describe "$service" "${common[@]}" --format=json |
    jq -er '.status | select(.latestReadyRevisionName == .latestCreatedRevisionName) | .latestReadyRevisionName'
}
traffic() {
  gcloud run services update-traffic "$1" "${common[@]}" --to-revisions "$2=100" --quiet
}
smoke() {
  curl -fsS --retry 3 --max-time 10 "$EBA_EDGE_URL/web-healthz" | jq -e '.ok == true' >/dev/null
  curl -fsS --retry 3 --max-time 10 "$EBA_EDGE_URL/api/health" | jq -e '.ok == true and .productionMode == true' >/dev/null
  curl -fsS --retry 3 --max-time 10 "$EBA_EDGE_URL/web-manifest.json" | jq -e '.assets["app.js"] | strings' >/dev/null
  [[ "$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$EBA_EDGE_URL/api")" == 404 ]]
}

# The currently serving edge must be reachable before a release can modify traffic.
smoke
old_api=$(snapshot "$EBA_API_SERVICE" app)
old_web=$(snapshot "$EBA_WEB_SERVICE" web)
api_revision=$(jq -er .revision <<<"$old_api")
web_revision=$(jq -er .revision <<<"$old_web")
api_promoted=false
web_promoted=false
rollback() {
  status=$?
  if ((status != 0)); then
    if "$web_promoted"; then traffic "$EBA_WEB_SERVICE" "$web_revision" || echo "Web rollback failed" >&2; fi
    if "$api_promoted"; then traffic "$EBA_API_SERVICE" "$api_revision" || echo "API rollback failed" >&2; fi
  fi
  exit "$status"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
new_api=""
new_web=""
if [[ "$(jq -er .image <<<"$old_api")" != "$EBA_API_IMAGE" ]]; then
  gcloud run jobs update "$EBA_MIGRATION_JOB" "${common[@]}" --image "$EBA_API_IMAGE" --quiet
  gcloud run jobs execute "$EBA_MIGRATION_JOB" "${common[@]}" --wait --quiet
  new_api=$(candidate "$EBA_API_SERVICE" app "$EBA_API_IMAGE")
fi
if [[ "$(jq -er .image <<<"$old_web")" != "$EBA_WEB_IMAGE" ]]; then
  new_web=$(candidate "$EBA_WEB_SERVICE" web "$EBA_WEB_IMAGE")
fi
if [[ -n "$new_api" ]]; then
  api_promoted=true
  traffic "$EBA_API_SERVICE" "$new_api"
  smoke
fi
if [[ -n "$new_web" ]]; then
  web_promoted=true
  traffic "$EBA_WEB_SERVICE" "$new_web"
  smoke
fi
