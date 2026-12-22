#!/usr/bin/env bash
# Prepare a proposal from the protected, bound Application. Never contact Argo.
set +x
set -euo pipefail
umask 077
export GIT_ALLOW_PROTOCOL= GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1

stop() { echo "$1" >&2; exit 1; }
[[ $# == 4 ]] || stop "Usage: bash promote-values.sh APPLICATION SITE REVIEWED_COMMIT NEW_DIRECTORY"
app=$1
site=$2
next=$3
out=$4
git_site() { git -C "$site" "$@"; }

# Accept one plain mapping. Reject aliases, merge keys and duplicate keys before conversion.
json() {
  yq -o=json '[., ([... | select(kind == "alias" or tag == "!!merge" or
    (kind == "map" and ((keys | length) != (keys | unique | length))))] | length)]' - 2>/dev/null |
    jq -ces 'select(length == 1 and .[0][1] == 0) | .[0][0] | objects' 2>/dev/null
}

[[ $next =~ ^[0-9a-f]{40}$ && $(git_site rev-parse HEAD) == "$next" ]] ||
  stop "Check out the exact reviewed site commit."
origin=$(git_site remote get-url origin)
template=$(json < "$(dirname "$0")/application.yaml")
bound=$(json < "$app") || stop "Expected one Application."
[[ $(jq -r '.spec.sources[1].repoURL' <<< "$bound" 2>/dev/null) == "$origin" ]] ||
  stop "The site origin must match the Application."

# Use the example itself to check source order, overrides and manual sync policy.
old=$(printf '%s\n' "$template" "$bound" | jq -ser '
  def fixed: del(.spec.sources[0].targetRevision, .spec.sources[1].repoURL,
    .spec.sources[1].targetRevision, .spec.sources[0].helm.valuesObject.images.controller,
    .spec.sources[0].helm.valuesObject.installation.argoCD.installationId);
  select((.[0] | fixed) == (.[1] | fixed)) | .[1].spec.sources |
  .[0].helm.valuesObject as $v |
  select((.[0].targetRevision | test("^[0-9a-f]{40}$")) and
    ($v.images.controller | test("^\\S+@sha256:[0-9a-f]{64}$")) and
    ($v.installation.argoCD.installationId | test("^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"))) |
  .[1].targetRevision | select(test("^[0-9a-f]{40}$"))' 2>/dev/null) ||
  stop "Start with the bound example and fixed chart and controller pins."
[[ $old != "$next" && $(git_site cat-file -t "$old") == commit ]] &&
  git_site merge-base --is-ancestor "$old" "$next" ||
  stop "The reviewed commit must advance the pinned site history."

# Read Git objects, ignoring uncommitted files. Keep runtime settings in the
# same immutable Installation Secret and leave image changes to the operator.
pins() {
  [[ $(git_site ls-tree --format='%(objectmode)' "$1" -- oce/values.yaml) == 100??? ]] || return 1
  git_site cat-file blob "$1:oce/values.yaml" | json | jq -ceS '
    select(.installation.argoCD == {phase:"verify"} and .images.controller == null and
      (.installation.secretName | strings | length > 0) and
      (.controlPlane.installationChecksum | test("^[0-9a-f]{64}$")) and
      .channelEgress.enabled == false and (.gatewayRouting.envoyImage | test("@sha256:[0-9a-f]{64}$"))) |
    [.installation, .controlPlane.installationChecksum, .gatewayRouting.envoyImage,
     .logging.collector.image, .repositoryCredentials.image]' 2>/dev/null
}
before=$(pins "$old") || stop "Expected the pinned verify settings."
after=$(pins "$next") || stop "Expected reviewed verify settings."
[[ $before == "$after" ]] || stop "Review Installation or image changes separately."

# Preserve local comments and formatting. Check the edited document before writing.
line=$(yq '.spec.sources[1].targetRevision | line' - < "$app")
expected=$(jq -c --arg next "$next" '.spec.sources[1].targetRevision = $next' <<< "$bound")
mkdir -- "$out" || stop "Choose a new output directory."
sed "${line}s/$old/$next/" < "$app" > "$out/proposal"
[[ $(json < "$out/proposal") == "$expected" ]] || stop "Expected a single site revision change."
mv -- "$out/proposal" "$out/application.yaml"
