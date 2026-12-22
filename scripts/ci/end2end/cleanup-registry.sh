#!/usr/bin/env bash
set -euo pipefail
owner="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
id=$(docker ps --all --quiet --no-trunc --filter "label=openclaw.dev/quickstart-image-owner=$owner")
if [[ -n "$id" ]]; then
  [[ "$id" =~ ^[a-f0-9]{64}$ ]]
  test "$(docker inspect --format '{{.Name}}' "$id")" = "/oce-quickstart-images-$owner"
  docker rm --force --volumes "$id"
fi
remaining=$(docker ps --all --quiet --filter "label=openclaw.dev/quickstart-image-owner=$owner")
test -z "$remaining"
