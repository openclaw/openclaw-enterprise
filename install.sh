#!/usr/bin/env bash
set -euo pipefail

KUBECTL_VERSION="v1.35.0"
K3D_VERSION="v5.8.3"
HELM_VERSION="v3.19.2"
WORK_DIR=""
STAGED_FILES=()
STAGED_NAMES=()
STAGED_VERSIONS=()

cleanup() {
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
    WORK_DIR=""
  fi
}
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
usage_error() { printf 'error: %s\nRun with --help for usage.\n' "$*" >&2; exit 2; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install the SHA-256-verified occ CLI and pinned tools (kubectl, k3d, helm),
then launch `occ dev up`. Run the installer from a trusted OpenClaw Enterprise
source checkout (or a subdirectory) that matches the occ version. To install
from any directory without starting the local stack, use --no-start.

Options:
  --version <vX.Y.Z>  Install a specific occ version (default: latest)
  --bin-dir <dir>     Install directory (default: $OCC_INSTALL_DIR,
                      $XDG_BIN_HOME, or $HOME/.local/bin)
  --skip-tools        Install only occ; skip kubectl, k3d, and helm
  --force-tools       Re-download pinned tools even when matching versions exist
  --no-start          Install without running `occ dev up`
  --no-open           Do not pass --open when starting `occ dev up`
  -h, --help          Show this help text and exit

Environment overrides:
  OCC_VERSION, OCC_INSTALL_DIR, OCC_INSTALL_RELEASES_URL,
  OCC_INSTALL_KUBECTL_BASE_URL, OCC_INSTALL_K3D_BASE_URL,
  OCC_INSTALL_HELM_BASE_URL
EOF
}

require_commands() {
  local cmd
  for cmd in curl tar mktemp uname awk grep chmod mv mkdir rm; do
    command -v "${cmd}" >/dev/null 2>&1 || die "Missing required command: ${cmd}"
  done
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    die "Missing required command: sha256sum or shasum"
  fi
}

validate_version() {
  local re='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
  [[ "$1" =~ ${re} ]] || die "Invalid ${2:-version}: '$1' (expected vX.Y.Z, e.g. v0.1.0)."
}

validate_bin_dir() {
  local dir="$1"
  [[ -n "${dir}" ]] || die "Install directory (--bin-dir) must not be empty."
  [[ "${dir}" != *$'\n'* && "${dir}" != *$'\r'* ]] || die "Install directory (--bin-dir) must not contain newlines."
  [[ "${dir}" != *:* ]] || die "Install directory (--bin-dir) must not contain ':': ${dir}"
  [[ "${dir}" == /* ]] || die "Install directory (--bin-dir) must be an absolute path: ${dir}"
  case "${dir}/" in
    */../*) die "Install directory (--bin-dir) must not contain '..' segments: ${dir}" ;;
  esac
  while [[ "${dir}" != "/" && "${dir}" == */ ]]; do dir="${dir%/}"; done
  [[ "${dir}" != "/" ]] || die "Install directory (--bin-dir) must not be '/'."
  printf '%s\n' "${dir}"
}

is_loopback_http_url() {
  local url="$1"
  local re_ctrl='[[:cntrl:][:space:]]'
  local re_loop='^http://(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})(/.*)?$'
  case "${url}" in
    *@*|*\?*|*\#*|*\\*) return 1 ;;
  esac
  [[ ! "${url}" =~ ${re_ctrl} ]] || return 1
  [[ "${url}" =~ ${re_loop} ]] && [[ "${BASH_REMATCH[2]}" -le 65535 ]]
}

validate_url() {
  local name="$1" url="$2"
  local re_ctrl='[[:cntrl:][:space:]]'
  local re_https='^https://([A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(:([1-9][0-9]{0,4}))?(/.*)?$'
  [[ -n "${url}" ]] || die "${name} must not be empty."
  [[ ! "${url}" =~ ${re_ctrl} ]] || die "${name} must not contain whitespace or control characters."
  case "${url}" in
    *@*|*\?*|*\#*|*\\*)
      die "${name} must not contain userinfo, query, fragment, or backslash characters."
      ;;
  esac
  if [[ "${url}" =~ ${re_https} ]]; then
    if [[ -n "${BASH_REMATCH[3]:-}" && "${BASH_REMATCH[3]}" -gt 65535 ]]; then
      die "${name} port must be between 1 and 65535."
    fi
  elif ! is_loopback_http_url "${url}"; then
    die "${name} must use https:// (or loopback http://127.0.0.1:<port> / http://[::1]:<port>)."
  fi
  while [[ "${url}" == */ ]]; do url="${url%/}"; done
  printf '%s\n' "${url}"
}

download_url() {
  local url="$1" dest="$2" http_code="" re_ok='^2[0-9][0-9]$'
  (umask 077 && : >"${dest}")
  chmod 0600 "${dest}"
  if [[ "${url}" == https://* ]]; then
    curl -q --fail --show-error --silent --location --globoff --retry 3 --retry-delay 2 \
      --connect-timeout 20 --max-time 300 \
      --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --output "${dest}" -- "${url}"
  else
    http_code="$(curl -q --fail --show-error --silent --globoff --retry 3 --retry-delay 2 \
      --connect-timeout 20 --max-time 300 --noproxy '*' --proto '=http' \
      --write-out '%{http_code}' --output "${dest}" -- "${url}")"
    [[ "${http_code}" =~ ${re_ok} ]] || die "Refusing HTTP ${http_code:-unknown} redirect or non-2xx response for loopback download: ${url}"
  fi
}

resolve_latest_version() {
  local latest_url="$1/latest" meta="" status=0 http_code="" effective_url="" tag=""
  local re_ok='^2[0-9][0-9]$' re_ctrl='[[:cntrl:][:space:]]'
  if [[ "${latest_url}" == https://* ]]; then
    meta="$(curl -q --silent --show-error --location --globoff --retry 3 --retry-delay 2 \
      --connect-timeout 20 --max-time 300 \
      --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --output /dev/null --write-out '%{http_code} %{url_effective}' -- "${latest_url}")" || status=$?
    http_code="${meta%% *}"
    effective_url="${meta#* }"
  else
    local current_url="${latest_url}" hops=0 target=""
    while :; do
      meta="$(curl -q --silent --show-error --globoff --retry 3 --retry-delay 2 \
        --connect-timeout 20 --max-time 300 --noproxy '*' --proto '=http' \
        --output /dev/null --write-out '%{http_code} %{redirect_url}' -- "${current_url}")" || status=$?
      http_code="${meta%% *}"
      target="${meta#* }"
      [[ "${status}" -eq 0 ]] || break
      case "${http_code}" in
        301|302|303|307|308)
          hops=$((hops + 1))
          [[ "${hops}" -le 5 ]] || die "Too many redirects resolving ${latest_url}."
          [[ -n "${target}" ]] || die "Redirect from ${current_url} missing Location header."
          [[ ! "${target}" =~ ${re_ctrl} ]] || die "Invalid redirect target while resolving ${latest_url}."
          is_loopback_http_url "${target%%[?#]*}" || die "Refusing off-loopback redirect while resolving ${latest_url}."
          current_url="${target}"
          ;;
        *)
          effective_url="${current_url}"
          break
          ;;
      esac
    done
  fi
  if [[ "${http_code}" == "404" ]]; then
    die "No published occ CLI release was found yet at ${latest_url} (HTTP 404). Pass --version vX.Y.Z once a release is available."
  fi
  [[ "${status}" -eq 0 ]] || die "Failed to resolve latest occ CLI release from ${latest_url} (curl exit ${status})."
  [[ "${http_code}" =~ ${re_ok} ]] || die "Failed to resolve latest occ CLI release from ${latest_url} (HTTP ${http_code:-unknown})."
  effective_url="${effective_url%%[?#]*}"
  while [[ "${effective_url}" == */ ]]; do effective_url="${effective_url%/}"; done
  case "${effective_url}" in
    */tag/*) tag="${effective_url##*/tag/}" ;;
    *) die "No published occ CLI release was found yet at ${latest_url}." ;;
  esac
  validate_version "${tag}" "resolved latest release tag"
  printf '%s\n' "${tag}"
}

verify_sha256() {
  local file="$1" expected="$2" label="$3" actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum <"${file}" | awk '{ print $1 }')"
  else
    actual="$(shasum -a 256 <"${file}" | awk '{ print $1 }')"
  fi
  [[ "${actual}" == "${expected}" ]] || die "SHA-256 mismatch for ${label}: expected ${expected}, got ${actual:-<empty>}."
}

lookup_checksum() {
  local sums_file="$1" asset="$2" re_hex='^[0-9a-f]{64}$'
  local line="" digest="" found="" count=0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" == *"  ${asset}" ]]; then
      digest="${line%"  ${asset}"}"
      [[ "${digest}" =~ ${re_hex} ]] || die "Malformed SHA-256 entry for ${asset} in SHA256SUMS."
      found="${digest}"
      count=$((count + 1))
    fi
  done <"${sums_file}"
  [[ "${count}" -gt 0 ]] || die "Missing SHA-256 entry for ${asset} in SHA256SUMS."
  [[ "${count}" -eq 1 ]] || die "Duplicate SHA-256 entries for ${asset} in SHA256SUMS."
  printf '%s\n' "${found}"
}

tool_sha256() {
  case "$1:$2/$3" in
    kubectl:linux/amd64) printf 'a2e984a18a0c063279d692533031c1eff93a262afcc0afdc517375432d060989\n' ;;
    kubectl:linux/arm64) printf '58f82f9fe796c375c5c4b8439850b0f3f4d401a52434052f2df46035a8789e25\n' ;;
    kubectl:darwin/amd64) printf '2447cb78911b10a667202b078eeb30541ec78d1280c3682921dc81607e148d96\n' ;;
    kubectl:darwin/arm64) printf 'cf699c56340dc775230fde4ef84237d27563ea6ef52164c7d078072b586c3918\n' ;;
    k3d:linux/amd64) printf 'dbaa79a76ace7f4ca230a1ff41dc7d8a5036a8ad0309e9c54f9bf3836dbe853e\n' ;;
    k3d:linux/arm64) printf '0b8110f2229631af7402fb828259330985918b08fefd38b7f1b788a1c8687216\n' ;;
    k3d:darwin/amd64) printf 'fd0f8e9e8ea4d8bc3674572ca6ed0833b639bf57c43c708616d937377324cfea\n' ;;
    k3d:darwin/arm64) printf '8da468daa7dc7cf7cdd4735f90a9bb05179fa27858250f62e3d8cdf5b5ca0698\n' ;;
    helm:linux/amd64) printf '2114c9dea2844dce6d0ee2d792a9aae846be8cf53d5b19dc2988b5a0e8fec26e\n' ;;
    helm:linux/arm64) printf '566e9f3a5a83a81e4b03503ae37e368edd52d699619e8a9bb1fdf21561ae0e88\n' ;;
    helm:darwin/amd64) printf '7ef4416cdef4c2d78a09e1c8f07a51e945dc0343c883a46b1f628deab52690b7\n' ;;
    helm:darwin/arm64) printf 'f0847f899479b66a6dd8d9fcd452e8db2562e4cf3f7de28103f9fcf2b824f1d5\n' ;;
    *) die "No pinned SHA-256 checksum for $1 on $2/$3." ;;
  esac
}

tool_version_matches() {
  local tool="$1" cmd="$2" expected="$3" current=""
  # pipefail checks both statuses. Read through EOF so a tool that prints
  # more lines after its version can finish without a broken pipe.
  case "${tool}" in
    kubectl)
      current="$("${cmd}" version --client=true 2>/dev/null |
        awk '!seen && $1 == "Client" && $2 == "Version:" { print $3; seen = 1 }')" || current=""
      if [[ -z "${current}" ]]; then
        current="$("${cmd}" version --client -o yaml 2>/dev/null |
          awk '!seen && $1 == "gitVersion:" { gsub(/["'\'']/, "", $2); print $2; seen = 1 }')" || return 1
      fi
      ;;
    k3d)
      current="$("${cmd}" version 2>/dev/null |
        awk '!seen && $1 == "k3d" && $2 == "version" { print $3; seen = 1 }')" || return 1
      ;;
    helm)
      current="$("${cmd}" version --short 2>/dev/null | awk 'NR == 1 { print $1 }')" || return 1
      current="${current%%+*}"
      ;;
    *) return 1 ;;
  esac
  [[ "${current}" == "${expected}" ]]
}

tool_reusable() {
  local tool="$1" version="$2" candidate="$3/$1"
  if [[ -e "${candidate}" || -L "${candidate}" ]]; then
    [[ -x "${candidate}" && ! -d "${candidate}" ]] && tool_version_matches "${tool}" "${candidate}" "${version}"
    return $?
  fi
  candidate="$(command -v "${tool}" 2>/dev/null || true)"
  [[ -n "${candidate}" ]] && tool_version_matches "${tool}" "${candidate}" "${version}"
}

stage_binary() {
  STAGED_FILES+=("$1")
  STAGED_NAMES+=("$2")
  STAGED_VERSIONS+=("$3")
}

check_destination() {
  [[ ! -L "$1" ]] || die "Refusing to overwrite symlink at $1."
  [[ ! -d "$1" ]] || die "Install target is a directory: $1."
  [[ ! -e "$1" || -f "$1" ]] || die "Install target is not a regular file: $1."
}

publish_binaries() {
  local bin_dir="$1" i target
  # Check the whole set before the first rename. Each rename can still fail.
  for i in "${!STAGED_FILES[@]}"; do
    check_destination "${bin_dir}/${STAGED_NAMES[i]}"
    chmod 0755 "${STAGED_FILES[i]}"
  done
  for i in "${!STAGED_FILES[@]}"; do
    target="${bin_dir}/${STAGED_NAMES[i]}"
    check_destination "${target}"
    mv -f "${STAGED_FILES[i]}" "${target}"
    printf 'Installed %s %s to %s\n' "${STAGED_NAMES[i]}" "${STAGED_VERSIONS[i]}" "${target}"
  done
}

prepare_tool() {
  local tool="$1" version="$2" url="$3" bin_dir="$4" os="$5" arch="$6" force="$7"
  if [[ "${force}" -eq 0 ]] && tool_reusable "${tool}" "${version}" "${bin_dir}"; then
    printf 'Reusing %s %s\n' "${tool}" "${version}"
    return 0
  fi
  check_destination "${bin_dir}/${tool}"
  local expected staged="${WORK_DIR}/${tool}.staged"
  expected="$(tool_sha256 "${tool}" "${os}" "${arch}")"
  printf 'Downloading %s %s (%s/%s)\n' "${tool}" "${version}" "${os}" "${arch}"
  download_url "${url}" "${staged}"
  verify_sha256 "${staged}" "${expected}" "${tool} ${version} (${os}/${arch})"
  if [[ "${tool}" == "helm" ]]; then
    local extract_dir="${WORK_DIR}/helm-extract" member="${os}-${arch}/helm"
    rm -rf "${extract_dir}"
    mkdir -m 0700 "${extract_dir}"
    tar -xzof "${staged}" -C "${extract_dir}" "${member}"
    [[ -d "${extract_dir}/${os}-${arch}" && ! -L "${extract_dir}/${os}-${arch}" ]] || die "Unexpected helm archive directory: ${member}"
    [[ -f "${extract_dir}/${member}" && ! -L "${extract_dir}/${member}" ]] || die "Extracted helm binary is not a regular file: ${member}"
    staged="${extract_dir}/${member}"
  fi
  stage_binary "${staged}" "${tool}" "${version}"
}

# Look for a candidate only. occ validates the checkout before starting the stack.
has_checkout_candidate() {
  local dir="${PWD%/}" module=""
  while :; do
    if [[ -f "${dir}/go.mod" && ( -e "${dir}/compose.yaml" || -L "${dir}/compose.yaml" ) ]] &&
      IFS= read -r module <"${dir}/go.mod" &&
      [[ "${module%$'\r'}" == 'module github.com/openclaw/openclaw-enterprise' ]]; then
      return 0
    fi
    [[ -n "${dir}" ]] || return 1
    dir="${dir%/*}"
  done
}

print_start_hint() {
  printf "From a trusted OpenClaw Enterprise source checkout for %s, run:\n  PATH=%q:\"\$PATH\" occ dev up\n" "$1" "$2"
}

main() {
  local version="${OCC_VERSION:-latest}" bin_dir=""
  local skip_tools=0 force_tools=0 no_start=0 no_open=0
  if [[ -n "${OCC_INSTALL_DIR:-}" ]]; then bin_dir="${OCC_INSTALL_DIR}"
  elif [[ -n "${XDG_BIN_HOME:-}" ]]; then bin_dir="${XDG_BIN_HOME}"
  elif [[ -n "${HOME:-}" ]]; then bin_dir="${HOME}/.local/bin"
  fi

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version) [[ $# -ge 2 ]] || usage_error "--version requires a value."; version="$2"; shift 2 ;;
      --version=*) version="${1#--version=}"; shift ;;
      --bin-dir) [[ $# -ge 2 ]] || usage_error "--bin-dir requires a value."; bin_dir="$2"; shift 2 ;;
      --bin-dir=*) bin_dir="${1#--bin-dir=}"; shift ;;
      --skip-tools) skip_tools=1; shift ;;
      --force-tools) force_tools=1; shift ;;
      --no-start) no_start=1; shift ;;
      --no-open) no_open=1; shift ;;
      -h|--help) usage; return 0 ;;
      -*) usage_error "Unknown option: $1" ;;
      *) usage_error "Unexpected positional argument: $1" ;;
    esac
  done

  require_commands
  local raw_os raw_arch os arch
  raw_os="$(uname -s)"
  case "${raw_os}" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) die "Unsupported operating system: ${raw_os} (expected Linux or Darwin)." ;;
  esac
  raw_arch="$(uname -m)"
  case "${raw_arch}" in
    x86_64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) die "Unsupported CPU architecture: ${raw_arch} (expected x86_64, aarch64, or arm64)." ;;
  esac
  if [[ "${os}" == "linux" && "${skip_tools}" -eq 0 ]]; then
    command -v gzip >/dev/null 2>&1 || die "Missing required command: gzip"
  fi
  bin_dir="$(validate_bin_dir "${bin_dir}")"
  [[ "${version}" == "latest" ]] || validate_version "${version}"

  local releases_url kubectl_base k3d_base helm_base
  releases_url="$(validate_url OCC_INSTALL_RELEASES_URL "${OCC_INSTALL_RELEASES_URL:-https://github.com/openclaw/openclaw-enterprise/releases}")"
  kubectl_base="$(validate_url OCC_INSTALL_KUBECTL_BASE_URL "${OCC_INSTALL_KUBECTL_BASE_URL:-https://dl.k8s.io/release}")"
  k3d_base="$(validate_url OCC_INSTALL_K3D_BASE_URL "${OCC_INSTALL_K3D_BASE_URL:-https://github.com/k3d-io/k3d/releases/download}")"
  helm_base="$(validate_url OCC_INSTALL_HELM_BASE_URL "${OCC_INSTALL_HELM_BASE_URL:-https://get.helm.sh}")"

  [[ "${version}" != "latest" ]] || version="$(resolve_latest_version "${releases_url}")"
  [[ ( ! -e "${bin_dir}" && ! -L "${bin_dir}" ) || -d "${bin_dir}" ]] || die "Install directory exists and is not a directory: ${bin_dir}"
  mkdir -p "${bin_dir}"

  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap cleanup EXIT
  WORK_DIR="$(mktemp -d "${bin_dir}/.occ-install.XXXXXX")"
  chmod 0700 "${WORK_DIR}"

  local asset="occ-${version}-${os}-${arch}" sums_file="${WORK_DIR}/SHA256SUMS" occ_staged expected_occ
  occ_staged="${WORK_DIR}/${asset}"
  printf 'Downloading occ %s (%s/%s)\n' "${version}" "${os}" "${arch}"
  download_url "${releases_url}/download/${version}/SHA256SUMS" "${sums_file}"
  expected_occ="$(lookup_checksum "${sums_file}" "${asset}")"
  download_url "${releases_url}/download/${version}/${asset}" "${occ_staged}"
  verify_sha256 "${occ_staged}" "${expected_occ}" "${asset}"
  check_destination "${bin_dir}/occ"
  if [[ "${skip_tools}" -eq 0 ]]; then
    prepare_tool kubectl "${KUBECTL_VERSION}" "${kubectl_base}/${KUBECTL_VERSION}/bin/${os}/${arch}/kubectl" "${bin_dir}" "${os}" "${arch}" "${force_tools}"
    prepare_tool k3d "${K3D_VERSION}" "${k3d_base}/${K3D_VERSION}/k3d-${os}-${arch}" "${bin_dir}" "${os}" "${arch}" "${force_tools}"
    prepare_tool helm "${HELM_VERSION}" "${helm_base}/helm-${HELM_VERSION}-${os}-${arch}.tar.gz" "${bin_dir}" "${os}" "${arch}" "${force_tools}"
  fi

  stage_binary "${occ_staged}" occ "${version}"
  publish_binaries "${bin_dir}"

  case ":${PATH:-}:" in
    *":${bin_dir}:"*) ;;
    *) printf "Add %s to your PATH:\n  export PATH=%q:\"\$PATH\"\n" "${bin_dir}" "${bin_dir}" ;;
  esac

  if [[ "${no_start}" -eq 1 ]]; then
    print_start_hint "${version}" "${bin_dir}"
    return 0
  fi

  if ! has_checkout_candidate; then
    printf 'error: Installation succeeded, but startup requires an OpenClaw Enterprise source checkout.\n' >&2
    print_start_hint "${version}" "${bin_dir}" >&2
    return 1
  fi

  export PATH="${bin_dir}:${PATH:-}"
  local dev_up_args=() dev_up_help=""
  if [[ "${no_open}" -eq 0 ]]; then
    dev_up_help="$("${bin_dir}/occ" dev up --help 2>/dev/null || true)"
    if printf '%s\n' "${dev_up_help}" | grep -E '(^|[^[:alnum:]_-])--open([^[:alnum:]_-]|$)' >/dev/null; then
      dev_up_args+=(--open)
    fi
  fi

  cleanup
  exec "${bin_dir}/occ" dev up ${dev_up_args[@]+"${dev_up_args[@]}"}
}

# Parse the whole call before running it so a truncated pipe cannot drop the arguments.
{ main "$@"; }
