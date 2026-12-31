#!/usr/bin/env bash
set -euo pipefail

# On disposable Blacksmith runners, APT retries a dead regional mirror
# for every index and package. Use the configured fallback when needed.
mirrors=/etc/apt/blacksmith-ubuntu-mirrors.txt
if [[ "${GITHUB_ACTIONS:-}" == true && -f "$mirrors" ]] &&
  grep -Eq '^http://archive\.ubuntu\.com/ubuntu/?([[:space:]]|$)' "$mirrors" &&
  grep -Eq '^http://us\.archive\.ubuntu\.com/ubuntu/?([[:space:]]|$)' "$mirrors" &&
  ! curl -fsS --max-time 5 -o /dev/null http://us.archive.ubuntu.com/ubuntu/dists/noble/InRelease; then
  echo "Ubuntu US mirror unavailable. Using the runner's other Ubuntu mirrors."
  sudo -n sed -i -E '\#^http://us\.archive\.ubuntu\.com/ubuntu/?([[:space:]]|$)#d' "$mirrors"
fi

# On GitHub-hosted Jammy, APT can return to Azure for each package index
# even after the fallback served InRelease.
mirrors=/etc/apt/apt-mirrors.txt
priority=$'(\tpriority:[0-9]+)?$'
azure="^http://azure\.archive\.ubuntu\.com/ubuntu/?${priority}"
archive="^https://archive\.ubuntu\.com/ubuntu/?${priority}"
if [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
  "${RUNNER_OS:-}" == Linux && "${ImageOS:-}" == ubuntu22 && -f "$mirrors" ]] &&
  grep -Eq "$azure" "$mirrors" &&
  grep -Eq "$archive" "$mirrors" &&
  ! curl -fsS --max-time 5 -o /dev/null http://azure.archive.ubuntu.com/ubuntu/dists/jammy-updates/InRelease &&
  curl -fsS --max-time 5 -o /dev/null https://archive.ubuntu.com/ubuntu/dists/jammy-updates/InRelease; then
  echo "Ubuntu Azure mirror unavailable. Using the runner's other Ubuntu mirrors."
  sudo -n sed -i -E "\#${azure}#d" "$mirrors"
fi
