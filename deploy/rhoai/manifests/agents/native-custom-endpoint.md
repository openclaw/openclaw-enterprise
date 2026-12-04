# Native Agent with a custom model endpoint

Deploy a dedicated native OpenClaw Agent that reaches a custom OpenAI-compatible
HTTPS model endpoint whose base URL ends in `/v1`. The endpoint is approved
once as a connection template, the key is enrolled once as a static credential
source, and every Agent in the Namespace selects the same source. Complete
[Enable private Agent routing](../openshift/README.md#enable-private-agent-routing)
first: the Installation change below renders correct gateway policies only for
Namespaces provisioned after routing is enabled, so create the Agent Namespace
after that step, not before.

Set the shared identifiers once:

```bash
export MODEL_ENDPOINT_HOST='models.example.test'
export MODEL_ENDPOINT_BASE_URL="https://$MODEL_ENDPOINT_HOST/v1"
export AGENT_NAME='<Agent display name>'
```

## Select the tenant

Create the Namespace and wait for its tenant Kubernetes namespace:

```bash
export OCC_NAMESPACE="$(deploy/rhoai/bin/occ namespace create "$AGENT_NAME-tenant" \
  -o json | jq -r .id)"
until oc get namespaces -l "openclaw.dev/namespace=$OCC_NAMESPACE" \
  --no-headers 2>/dev/null | grep -q .; do sleep 10; done
export TENANT_NAMESPACE="$(oc get namespaces \
  -l "openclaw.dev/namespace=$OCC_NAMESPACE" -o json |
  jq -er '.items[0].metadata.name')"
export GATEWAY_NAMESPACE="$TENANT_NAMESPACE"
```

Attach the tenant to the private Gateway and apply the tenant grants, exactly
as in [Select the tenant](README.md#select-the-tenant): the routing label is
required, or the Agent Gateway route stays refused and deployment retries
forever.

## Approve the endpoint and register the credential

Approve the endpoint once per Namespace with a static connection template. The
service key file authorizes the call; keep it out of shell history. The
destination path is the API the Configuration selects: `/v1/chat/completions`
for `openai-completions` providers, or `/v1/responses` for endpoints serving
the OpenAI Responses API.

```bash
jq -n --arg ns "$OCC_NAMESPACE" --arg host "$MODEL_ENDPOINT_HOST" \
  '{displayName: "Custom model endpoint", mode: "static", namespaceId: $ns,
    destinations: [{host: $host, method: "POST",
      path: "/v1/chat/completions", port: 443}]}' |
  curl -fsS -X POST "$OCC_URL/connection-templates" \
    -H "x-api-key: $(jq -r .data.key "$OCC_SERVICE_KEY_FILE")" \
    -H 'content-type: application/json' -d @- |
  jq -r .data.id > "$OCC_INPUT_DIRECTORY/model-template-id"
```

Enroll the API key as a static source bound to that template. The template, not
the source, carries the endpoint; do not set `config.provider_preset` beside a
`connectionTemplateId`, the API refuses both.

```bash
umask 077
jq -Rs --arg name "$AGENT_NAME-model" \
    --arg template "$(cat "$OCC_INPUT_DIRECTORY/model-template-id")" \
  '{name: $name, type: "static", connectionTemplateId: $template,
    secret: gsub("\n"; "")}' < /path/to/api-key \
  > "$OCC_INPUT_DIRECTORY/model-source.json"
deploy/rhoai/bin/occ credential-source create \
  --file "$OCC_INPUT_DIRECTORY/model-source.json" -o json |
  jq -r .id > "$OCC_INPUT_DIRECTORY/model-source-id"
rm -f "$OCC_INPUT_DIRECTORY/model-source.json"
```

Expect the source `STATE` to be `ready`.

## Set the Installation model default and egress ceiling

Once per endpoint, set the default Harness model provider and permit the model
egress for the native runtime. The native OpenClaw runtime calls the endpoint
with `/usr/local/bin/node`.

```bash
yq -i '.drivers.compute.configuration.runtime.modelProvider = {
  "protocol": "openai-completions", "baseUrl": strenv(MODEL_ENDPOINT_BASE_URL),
  "supportsStandaloneWebSearch": false} |
  .sandboxNetworkPolicyCeiling += {"id": "native-model-egress",
    "binary": "/usr/local/bin/node", "host": strenv(MODEL_ENDPOINT_HOST),
    "ports": [{"from": 443, "to": 443}]}' \
  "$OCC_INPUT_DIRECTORY/installation.yaml"
deploy/rhoai/scripts/validate-installation "$OCC_INPUT_DIRECTORY/installation.yaml"
```

Replace the startup Secret and restart OCC with the same patch and rollout
commands as [Enable private Agent routing](../openshift/README.md#enable-private-agent-routing).

## Create the Configuration

The Configuration selects the provider, its model catalog, and the primary
model with fallbacks. Every catalog entry needs `contextWindow`, `maxTokens`,
and `cost` (`input`, `output`, `cacheRead`, `cacheWrite`). Set
`compat.supportsDeveloperRole: false` for endpoints that reject the developer
role. A model that serves tools only without an enabled reasoning effort maps
every level to `"none"` through `thinkingLevelMap` and lists
`compat.supportedReasoningEfforts: ["none"]`.

```bash
jq -n --arg url "$MODEL_ENDPOINT_BASE_URL" --arg agent "$AGENT_NAME" '{
  kind: "agent",
  values: {
    agents: {
      defaults: {
        model: {primary: "openai/primary-model",
          fallbacks: ["openai/fallback-model"]},
        modelPolicy: {allow: ["openai/primary-model", "openai/fallback-model"]},
        models: {
          "openai/primary-model": {agentRuntime: {id: "openclaw"}},
          "openai/fallback-model": {agentRuntime: {id: "openclaw"}}},
        thinkingDefault: "high"
      },
      entries: {main: {name: $agent, identity: {name: $agent}}}
    },
    gateway: {
      mode: "local", bind: "lan",
      controlUi: {enabled: true, allowedOrigins: [
        "http://127.0.0.1:18789", "http://localhost:18789"]},
      auth: {password: {source: "env", provider: "default",
        id: "OPENCLAW_GATEWAY_PASSWORD"}},
      http: {endpoints: {chatCompletions: {enabled: true}}}
    },
    models: {providers: {openai: {
      api: "openai-completions", baseUrl: $url,
      apiKey: {id: "OPENAI_API_KEY", provider: "model", source: "env"},
      models: [
        {id: "primary-model", name: "Primary", reasoning: true,
          input: ["text"], contextWindow: 1048576, maxTokens: 131072,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
          compat: {supportsDeveloperRole: false}},
        {id: "fallback-model", name: "Fallback", reasoning: true,
          input: ["text"], contextWindow: 1048576, maxTokens: 131072,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
          thinkingLevelMap: {off: "none", minimal: "none", low: "none",
            medium: "none", high: "none", xhigh: "none", max: "none"},
          compat: {supportsDeveloperRole: false,
            supportedReasoningEfforts: ["none"]}}]
    }}},
    secrets: {providers: {model: {
      allowlist: ["OPENAI_API_KEY"], source: "env"}}}
  }}' > "$OCC_INPUT_DIRECTORY/native-configuration.json"
deploy/rhoai/bin/occ configuration create \
  --file "$OCC_INPUT_DIRECTORY/native-configuration.json" -o json |
  jq -r .id > "$OCC_INPUT_DIRECTORY/native-configuration-id"
```

Keep the document free of the Codex plugin entry; native Agents use no plugin.

## Create the Agent and admit its identities

Create the Agent bound to the source, then follow
[Create the Configuration and Agent](README.md#create-the-configuration-and-agent)
from the IAM binding onward for the exact same grants: the source `operate`
binding, the Gateway SCC admission, and the image-pull grants.

```bash
jq -n --arg configuration "$(cat "$OCC_INPUT_DIRECTORY/native-configuration-id")" \
    --arg source "$(cat "$OCC_INPUT_DIRECTORY/model-source-id")" \
    --arg name "$AGENT_NAME" \
  '{name: $name, configurationId: $configuration,
    executionMode: "dedicated",
    harnessAuth: {method: "credential_source", sourceId: $source},
    credentialSources: [{sourceId: $source}]}' \
  > "$OCC_INPUT_DIRECTORY/native-agent.json"
deploy/rhoai/bin/occ agent create --file "$OCC_INPUT_DIRECTORY/native-agent.json" \
  -o json > "$OCC_INPUT_DIRECTORY/native-agent-response.json"
export AGENT_ID="$(jq -r .id "$OCC_INPUT_DIRECTORY/native-agent-response.json")"
```

## Save the model egress grant and deploy

Save the per-Agent network grant for the endpoint before deploying. The
addition must match the ceiling entry: the native binary, the endpoint host,
and port 443.

```bash
deploy/rhoai/bin/occ agent policy editing "$AGENT_ID" --enabled=true
export POLICY_VERSION="$(deploy/rhoai/bin/occ agent policy get "$AGENT_ID" \
  -o json | jq -er .policy.version)"
jq -n --argjson version "$POLICY_VERSION" \
    --arg host "$MODEL_ENDPOINT_HOST" \
  '{expectedVersion: $version, additions: [{id: "model-egress",
    binary: "/usr/local/bin/node", host: $host,
    ports: [{from: 443, to: 443}]}]}' \
  > "$OCC_INPUT_DIRECTORY/native-model-egress.json"
deploy/rhoai/bin/occ agent policy update "$AGENT_ID" \
  --file "$OCC_INPUT_DIRECTORY/native-model-egress.json"
deploy/rhoai/bin/occ agent deploy "$AGENT_ID"
```

The deploy needs no Harness overrides: the revision inherits the Installation
model provider set above.

## Verify

Require `succeeded` from `occ agent deployment-status "$AGENT_ID"`, then check
the model probe in the Sandbox logs. The first deployment creates the
OpenShell-managed workspace Namespace, named after the tenant:

```bash
export WORKSPACE_NAMESPACE="$(oc get namespaces \
  -l "openshell.ai/managed-by=openshell,openshell.ai/gateway-id=openshell-gateway,openshell.ai/sandbox-workspace=$TENANT_NAMESPACE" \
  -o json | jq -er '.items[0].metadata.name')"
oc logs -n "$WORKSPACE_NAMESPACE" "$(oc get pods -n "$WORKSPACE_NAMESPACE" \
  -l openshell.ai/managed-by=openshell -o name | head -1)" |
  grep 'model_probe'
```

Complete a model turn through the Control UI Route. The Agent Gateway's own
catalog refresh reports a fetch failure; the key is delivered only inside the
Sandbox, so that message is expected.
