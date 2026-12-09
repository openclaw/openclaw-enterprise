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
