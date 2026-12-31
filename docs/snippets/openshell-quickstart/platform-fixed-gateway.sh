# The Kubernetes and EKS walkthroughs install both releases in oce-system.
source "$RUN_DIR/platform-kubernetes.sh" || return 1

openshell_gateway_namespace() {
  if [[ ${PLATFORM_NS:-} != oce-system || ${OPENSHELL_NAMESPACE:-oce-system} != oce-system ]]; then
    echo 'Check the saved Kubernetes or EKS session. Both namespaces must be oce-system.' >&2
    return 1
  fi
  printf '%s\n' "$PLATFORM_NS"
}
