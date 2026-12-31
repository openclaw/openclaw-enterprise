# Source after verifying the fixed walkthrough's installation.
[[ ${PLATFORM_NS:-} == oce-system ]] || {
  echo 'Expected PLATFORM_NS=oce-system' >&2
  return 1
}
OPENSHELL_NAMESPACE="$PLATFORM_NS"
: "${RUN_DIR:?Set the verified run directory}"
install -m 600 docs/snippets/openshell-quickstart/platform-kubernetes.sh \
  "$RUN_DIR/platform-kubernetes.sh" || return 1
install -m 600 docs/snippets/openshell-quickstart/platform-fixed-gateway.sh \
  "$RUN_DIR/platform.sh" || return 1
source "$RUN_DIR/platform.sh"
