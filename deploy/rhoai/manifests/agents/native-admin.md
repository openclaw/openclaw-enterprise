# OCC admin launcher

Enable the per-Agent native admin console so an authorized human can open an
Agent's Control UI straight from its OCC page. The Console's
**Open admin console** action runs as the `occ-workspace-files` machine
identity, authorized by the signer's OCC session and their exact Agent
`administer` permission. It is separate from a member login Route.

Complete
[Deploy and verify](README.md#deploy-and-verify) first: the launcher needs
private Gateway routing and an Agent with an active revision. The chart keeps
`agentNativeAdmin.enabled` false during bootstrap; no Installation change is
needed, the launcher is configured entirely through Helm values.

## Enable the launcher

`prepare-inputs` fills `agentNativeAdmin.domain` with `agents.` plus the
Console host's parent domain; the shared parent domain scopes the browser
session cookie. Turn the feature on and roll the control plane:

```bash
yq -i '.agentNativeAdmin.enabled = true' "$OCC_INPUT_DIRECTORY/values.yaml"
helm upgrade --install oce "$OCE_CHECKOUT/deploy/helm/openclaw-enterprise" \
  --namespace openclaw-system -f "$OCC_INPUT_DIRECTORY/values.yaml" \
  --wait --timeout 7m
```

Apply the public issuer and its solver network policy once per cluster:

```bash
export TLS_NAMESPACE=openclaw-system
envsubst < deploy/rhoai/manifests/native-admin/issuer.yaml | oc apply -f -
envsubst < deploy/rhoai/manifests/native-admin/solver-network-policy.yaml | oc apply -f -
```

## Publish the Agent's admin endpoint

Each Agent gets an HTTPS endpoint under the launcher domain. The host derives
from the Installation, Namespace, and Agent IDs:

```bash
export INSTALLATION_ID="$(deploy/rhoai/bin/occ installation get -o json | jq -r .id)"
export ENDPOINT_HOST="agent-$(printf '%s\0%s\0%s' "$INSTALLATION_ID" "$OCC_NAMESPACE" \
  "$AGENT_ID" | sha256sum | awk '{print substr($1, 1, 32)}').agents.$CLUSTER_APPS_DOMAIN"
export ENDPOINT_NAME="occ-admin-${AGENT_SA#agent-}"
export ENDPOINT_SERVICE=openclaw-enterprise-api
export ENDPOINT_PORT=8080
for f in ingress certificate; do
  envsubst < "deploy/rhoai/manifests/native-admin/$f.yaml" | oc apply -f -
done
oc -n openclaw-system wait --for=condition=Ready \
  certificate/"$ENDPOINT_NAME" --timeout=5m
```

The endpoint routes to the OCC API, which checks the caller's Agent permission
before relaying; it is not a direct Agent Gateway route.

## Declare the browser access the Console checks

The Console enables **Open admin console** only when the Agent's saved
Configuration declares the browser access Compute renders: trusted-proxy
authentication with the machine identity and its exact grant, plus the
endpoint origin. Compute already deploys these values; the saved document must
match, or the button stays hidden. Merge them into the Configuration's
`gateway` block and redeploy:

```bash
jq --arg origin "https://$ENDPOINT_HOST" '.values.gateway = {
  mode: "local", bind: "lan",
  controlUi: {enabled: true, allowedOrigins: [
    "http://127.0.0.1:18789", "http://localhost:18789", $origin]},
  auth: {
    mode: "trusted-proxy",
    password: {source: "env", provider: "default",
      id: "OPENCLAW_GATEWAY_PASSWORD"},
    trustedProxy: {userHeader: "x-occ-identity",
      requiredHeaders: ["x-openclaw-scopes"],
      allowUsers: ["occ-workspace-files"]},
    identityScopes: {"occ-workspace-files": ["operator.admin"]}
  },
  http: {endpoints: {chatCompletions: {enabled: true}}}
}' "$OCC_INPUT_DIRECTORY/native-configuration.json" \
  > "$OCC_INPUT_DIRECTORY/native-configuration-admin.json"
```

Keep the loopback password SecretRef: it stays the only way to sign in to the
Gateway directly. Stop the Agent before deploying a replacement revision; an
active managed-credential revision refuses an in-place replacement:

```bash
deploy/rhoai/bin/occ agent stop "$AGENT_ID"
deploy/rhoai/bin/occ agent deploy "$AGENT_ID"
```

Require `succeeded` from `occ agent deployment-status "$AGENT_ID"`, then open
the Agent's OCC page and use **Open admin console**. Device approval pairs the
browser once; sessions are revocable from OCC.
