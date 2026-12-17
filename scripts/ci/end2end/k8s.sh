#!/usr/bin/env bash
# Create a stand-alone host on the disposable runner. The installation must
# leave that host running, including when installation or verification fails.
set -euo pipefail
set +x
umask 077
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux &&
   ${GITHUB_RUN_ATTEMPT:-} == 1 && ${GITHUB_RUN_ID:-} =~ ^[1-9][0-9]*$ &&
   ${RUNNER_TEMP:-} == /* && -z ${KUBECONFIG:-} ]]
owner="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
root="$RUNNER_TEMP/oce-k8s"
name="oce-k8s-$owner"
export KUBECONFIG="$root/kubeconfig" KUBECTL_KUBERC=false
export HELM_DRIVER=secret DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
for key in ${!HELM_KUBE@} http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY; do
  unset "$key"
done

# Read the admin credentials only from this run's server. Never adopt a
# kubeconfig from the runner, including when re-entering for cleanup.
connect_host() {
  local id port
  id=$(<"$root/server")
  [[ $id =~ ^[a-f0-9]{64}$ ]]
  test "$(docker inspect -f '{{.Name}}' "$id")" = "/$name"
  test "$(docker inspect -f '{{index .Config.Labels "openclaw.dev/bootstrap-owner"}}' "$id")" = "$owner"
  port=$(docker port "$id" 6443/tcp)
  [[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]]
  docker exec "$id" cat /etc/rancher/k3s/k3s.yaml |
    sed "s|https://127.0.0.1:6443|https://$port|" > "$root/config.new"
  mv "$root/config.new" "$KUBECONFIG"
  test "$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')" = "https://$port"
  test "$(kubectl config current-context)" = default
  OCC_BOOTSTRAP_CLUSTER_UID=$(kubectl --request-timeout=15s get namespace kube-system -o jsonpath='{.metadata.uid}')
  [[ $OCC_BOOTSTRAP_CLUSTER_UID =~ ^[0-9a-f-]{36}$ ]]
  export OCC_BOOTSTRAP_CLUSTER_UID
}

prepare_host() {
  local image registry address controller endpoint id
  image=${OCC_DEVELOPMENT_K3S_IMAGE:?}
  [[ $image =~ @sha256:[a-f0-9]{64}$ ]]
  # The loopback registry lives on the runner. Use its private bridge address
  # inside K3s and retain the original digest references in the chart.
  controller=${OCC_DEVELOPMENT_CONTROLLER_IMAGE:?}
  [[ $controller =~ ^127\.0\.0\.1:[0-9]+/oce-controller@sha256:[0-9a-f]{64}$ ]]
  endpoint=${controller%%/*}
  [[ ${OCC_KUBERNETES_RUNTIME_IMAGE:?} =~ ^127\.0\.0\.1:[0-9]+/oce-runtime@sha256:[0-9a-f]{64}$ ]]
  test "${OCC_KUBERNETES_RUNTIME_IMAGE%%/*}" = "$endpoint"
  registry="oce-quickstart-images-$owner"
  test "$(docker inspect -f '{{index .Config.Labels "openclaw.dev/quickstart-image-owner"}}' "$registry")" = "$owner"
  test "$(docker port "$registry" 5000/tcp)" = "$endpoint"
  address=$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$registry")
  [[ $address =~ ^[0-9]+(\.[0-9]+){3}$ ]]
  printf 'mirrors:\n  "%s":\n    endpoint: ["http://%s:5000"]\n' "$endpoint" "$address" > "$root/registries.yaml"
  docker run --detach --privileged --name "$name" --label "openclaw.dev/bootstrap-owner=$owner" \
    --publish 127.0.0.1::6443 --tmpfs /run --tmpfs /var/run --volume /var/lib/rancher/k3s \
    --volume "$root/registries.yaml:/etc/rancher/k3s/registries.yaml:ro" \
    "$image" server --disable traefik --disable servicelb --disable metrics-server \
    --disable-default-registry-endpoint > "$root/server"
  id=$(<"$root/server")
  timeout 180 bash -c 'until docker exec "$1" kubectl get --raw=/readyz; do sleep 2; done' _ "$id"
  connect_host
  # The API can be ready before the Node and the packaged controllers exist.
  timeout 180 bash -c 'until [[ -n $(kubectl get nodes -o name) ]]; do sleep 2; done'
  kubectl wait --for=condition=Ready nodes --all --timeout=180s
  kubectl -n kube-system wait --for=create deployment/coredns --timeout=180s
  kubectl -n kube-system wait --for=create deployment/local-path-provisioner --timeout=180s
  kubectl wait --for=create storageclass/local-path --timeout=180s
  kubectl -n kube-system rollout status deployment/coredns --timeout=180s
  kubectl -n kube-system rollout status deployment/local-path-provisioner --timeout=180s
  docker exec "$id" crictl pull "$controller"
  docker exec "$id" crictl pull "$OCC_KUBERNETES_RUNTIME_IMAGE"
  printf '%s\n' "$OCC_BOOTSTRAP_CLUSTER_UID" > "$root/uid"
}

# The private log can contain credentials. Report only fixed messages, even
# when the installer times out or the stage file is missing or incomplete.
report_install_failure() {
  local stage=
  if [[ -f $root/stage ]]; then
    stage=$(<"$root/stage")
  fi
  case "$stage" in
    helm) echo "::error::Helm installation failed. Check the chart, database and image settings." ;;
    doctor) echo "::error::Installation verification failed. Compare the bootstrap Job with the installation receipt." ;;
    network) echo "::error::Traffic verification failed. Check Pod readiness and NetworkPolicy enforcement." ;;
    operator) echo "::error::Operator verification failed. Check API access and tenant role bindings." ;;
    evidence) echo "::error::Evidence verification failed. Check the cluster and namespace UIDs." ;;
    *) echo "::error::Kubernetes setup failed. Check the host, image references and database TLS setup." ;;
  esac
}

case "$*" in
  "")
    mkdir -m 700 "$root"
    printf '%s\n' "$owner" > "$root/owner"
    trap 'echo "::error::Could not prepare the disposable Kubernetes host."' ERR
    prepare_host > "$root/host.log" 2>&1
    trap report_install_failure ERR
    timeout --kill-after=15s 50m node scripts/ci/end2end/k8s.ts > "$root/install.log" 2>&1
    jq -er --arg uid "$OCC_BOOTSTRAP_CLUSTER_UID" \
      'select(.clusterUid == $uid) | [.clusterUid,.systemUid,.tenantUid] | select(all(.[]; type == "string" and test("^[0-9a-f-]{36}$"))) | .[]' \
      "$root/evidence.json" > "$RUNNER_TEMP/oce-k8s-uids"
    ;;
  teardown)
    if [[ -e $RUNNER_TEMP/oce-k8s-uids || -e $root/installation ]]; then
      test -s "$root/uid"
      test -d "$root/installation"
    fi
    [[ -e $root ]] || exit 0
    [[ -O $root && ! -L $root && -f $root/owner ]]
    test "$(<"$root/owner")" = "$owner"
    # The installer can start only after the host and its identity are ready.
    if [[ -s $root/uid ]]; then
      connect_host
      test "$OCC_BOOTSTRAP_CLUSTER_UID" = "$(<"$root/uid")"
      trap 'echo "::error::Kubernetes uninstall failed. Output is private."' ERR
      timeout --kill-after=15s 17m node scripts/ci/end2end/k8s.ts teardown > "$root/teardown.log" 2>&1
      connect_host
      test "$OCC_BOOTSTRAP_CLUSTER_UID" = "$(<"$root/uid")"
      kubectl get --raw=/readyz
    fi
    rm -rf -- "$root"
    test ! -e "$root"
    ;;
  *) exit 2 ;;
esac
