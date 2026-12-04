#!/usr/bin/env bash
set -euo pipefail

KUBECTL_VERSION="v1.35.0"
K3D_VERSION="v5.8.3"
HELM_VERSION="v3.19.2"
WORK_DIR=""
CURL_PROTO_ARGS=()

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
then launch `occ dev up`.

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
  [[ "${dir}" == /* ]] || die "Install directory (--bin-dir) must be an absolute path: ${dir}"
  case "${dir}/" in
    */../*) die "Install directory (--bin-dir) must not contain '..' segments: ${dir}" ;;
  esac
  while [[ "${dir}" != "/" && "${dir}" == */ ]]; do dir="${dir%/}"; done
  printf '%s\n' "${dir}"
}

validate_url() {
  local name="$1" url="$2"
  local re_https='^https://[^/[:space:]]+(/[^[:space:]]*)?$'
  local re_loopback='^http://(127\.0\.0\.1|\[::1\]):[0-9]+(/[^[:space:]]*)?$'
  [[ -n "${url}" ]] || die "${name} must not be empty."
  if [[ ! "${url}" =~ ${re_https} && ! "${url}" =~ ${re_loopback} ]]; then
    die "${name} must use https:// (or loopback http://127.0.0.1:<port> / http://[::1]:<port>): ${url}"
  fi
  while [[ "${url}" == */ ]]; do url="${url%/}"; done
  printf '%s\n' "${url}"
}

set_curl_proto() {
  if [[ "$1" == https://* ]]; then
    CURL_PROTO_ARGS=(--proto '=https' --proto-redir '=https' --tlsv1.2)
  else
    CURL_PROTO_ARGS=(--proto '=http' --proto-redir '=http')
  fi
}

download_url() {
  local url="$1" dest="$2"
  set_curl_proto "${url}"
  (umask 077 && : >"${dest}")
  chmod 0600 "${dest}"
  curl --fail --show-error --silent --location --globoff --retry 3 --retry-delay 2 \
    --connect-timeout 20 --max-time 300 "${CURL_PROTO_ARGS[@]}" \
    --output "${dest}" -- "${url}"
}

resolve_latest_version() {
  local latest_url="$1/latest" meta="" status=0 http_code="" effective_url="" tag=""
  local re_ok='^2[0-9][0-9]$'
  set_curl_proto "${latest_url}"
  meta="$(curl --silent --show-error --location --globoff --retry 3 --retry-delay 2 \
    --connect-timeout 20 --max-time 300 "${CURL_PROTO_ARGS[@]}" \
    --output /dev/null --write-out '%{http_code} %{url_effective}' -- "${latest_url}")" || status=$?
  http_code="${meta%% *}"
  effective_url="${meta#* }"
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
  case "${tool}" in
    kubectl)
      current="$("${cmd}" version --client=true 2>/dev/null | awk '$1 == "Client" && $2 == "Version:" { print $3; exit }' || true)"
      if [[ -z "${current}" ]]; then
        current="$("${cmd}" version --client -o yaml 2>/dev/null | awk '$1 == "gitVersion:" { gsub(/["'\'']/, "", $2); print $2; exit }' || true)"
      fi
      ;;
    k3d) current="$("${cmd}" version 2>/dev/null | awk '$1 == "k3d" && $2 == "version" { print $3; exit }' || true)" ;;
    helm)
      current="$("${cmd}" version --short 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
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

publish_binary() {
  [[ ! -L "$2" ]] || die "Refusing to overwrite symlink at $2."
  [[ ! -d "$2" ]] || die "Install target is a directory: $2."
  chmod 0755 "$1"
  mv -f "$1" "$2"
}

install_tool() {
  local tool="$1" version="$2" url="$3" bin_dir="$4" os="$5" arch="$6" force="$7"
  if [[ "${force}" -eq 0 ]] && tool_reusable "${tool}" "${version}" "${bin_dir}"; then
    printf 'Reusing %s %s\n' "${tool}" "${version}"
    return 0
  fi
  local expected staged="${WORK_DIR}/${tool}.staged"
  expected="$(tool_sha256 "${tool}" "${os}" "${arch}")"
  printf 'Downloading %s %s (%s/%s)\n' "${tool}" "${version}" "${os}" "${arch}"
  download_url "${url}" "${staged}"
  verify_sha256 "${staged}" "${expected}" "${tool} ${version} (${os}/${arch})"
  if [[ "${tool}" == "helm" ]]; then
    local extract_dir="${WORK_DIR}/helm-extract" member="${os}-${arch}/helm"
    rm -rf "${extract_dir}"
    mkdir -m 0700 "${extract_dir}"
    tar -xzf "${staged}" -C "${extract_dir}" "${member}"
    [[ -d "${extract_dir}/${os}-${arch}" && ! -L "${extract_dir}/${os}-${arch}" ]] || die "Unexpected helm archive directory: ${member}"
    [[ -f "${extract_dir}/${member}" && ! -L "${extract_dir}/${member}" ]] || die "Extracted helm binary is not a regular file: ${member}"
    staged="${extract_dir}/${member}"
  fi
  publish_binary "${staged}" "${bin_dir}/${tool}"
  printf 'Installed %s %s to %s/%s\n' "${tool}" "${version}" "${bin_dir}" "${tool}"
}

container_engine_ready() {
  local docker_version=""
  if command -v docker >/dev/null 2>&1; then
    docker_version="$(docker --version 2>/dev/null || true)"
    if printf '%s\n' "${docker_version}" | grep -qi podman; then
      command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1
      return $?
    fi
    docker info >/dev/null 2>&1 && return 0
  fi
  command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1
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
  publish_binary "${occ_staged}" "${bin_dir}/occ"
  printf 'Installed occ %s to %s/occ\n' "${version}" "${bin_dir}"

  if [[ "${skip_tools}" -eq 0 ]]; then
    install_tool kubectl "${KUBECTL_VERSION}" "${kubectl_base}/${KUBECTL_VERSION}/bin/${os}/${arch}/kubectl" "${bin_dir}" "${os}" "${arch}" "${force_tools}"
    install_tool k3d "${K3D_VERSION}" "${k3d_base}/${K3D_VERSION}/k3d-${os}-${arch}" "${bin_dir}" "${os}" "${arch}" "${force_tools}"
    install_tool helm "${HELM_VERSION}" "${helm_base}/helm-${HELM_VERSION}-${os}-${arch}.tar.gz" "${bin_dir}" "${os}" "${arch}" "${force_tools}"
  fi

  case ":${PATH:-}:" in
    *":${bin_dir}:"*) ;;
    *) printf "Add %s to your PATH:\n  export PATH=\"%s:\$PATH\"\n" "${bin_dir}" "${bin_dir}" ;;
  esac

  if [[ "${no_start}" -eq 1 ]]; then
    printf 'Next step: occ dev up\n'
    return 0
  fi

  if ! container_engine_ready; then
    printf 'error: No running container engine was detected.\nocc is already installed at %s/occ.\n' "${bin_dir}" >&2
    if [[ "${os}" == "darwin" ]]; then
      printf 'Install and start Docker Desktop, OrbStack, or Colima, then run:\n  occ dev up\n' >&2
    else
      printf 'Install and start Docker Engine (for example: sudo systemctl start docker), then run:\n  occ dev up\n' >&2
    fi
    exit 1
  fi

  export PATH="${bin_dir}:${PATH:-}"
  local dev_up_args=() dev_up_help=""
  if [[ "${no_open}" -eq 0 ]]; then
    dev_up_help="$("${bin_dir}/occ" dev up --help 2>/dev/null || true)"
    if printf '%s\n' "${dev_up_help}" | grep -Eq '(^|[^[:alnum:]_-])--open([^[:alnum:]_-]|$)'; then
      dev_up_args+=(--open)
    fi
  fi

  cleanup
  exec "${bin_dir}/occ" dev up ${dev_up_args[@]+"${dev_up_args[@]}"}
}

main "$@"
