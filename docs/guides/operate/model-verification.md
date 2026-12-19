# Verify a production Agent's model response

Verify that a trusted-proxy Kubernetes gateway rejects an unauthenticated
request and returns a real model response. The private OCC workspace proxy
serves workspace administration; this check uses a separate gateway password
over a Kubernetes port-forward bound to your machine's loopback address. For
an interactive check with the same loopback password, use the
[OpenClaw TUI](../deploy/production-tui.md).

## The startup model check failed

`RUNTIME_MODEL_PROBE_FAILED` means the runtime could not complete its model check.
It does not establish whether the credential works. Use the **failed** revision ID,
even if an earlier version is still serving.

```bash
occ --namespace NAMESPACE_ID agent deployment-status AGENT_ID REVISION_ID
```

A timeout can leave an earlier failure in `failed-deployment.json`. To check
the file offline, use the same Kubernetes quickstart shell and replace
`REVISION_ID` with the ID from the deployment message or Console URL.
`deploy_and_wait` also saves that ID in `$RUN_DIR/requested-revision`.
`wait_deployment` alone leaves that file unchanged.

```bash
if ! jq -es --arg ns "${namespace:?}" --arg agent "${agent:?}" --arg revision 'REVISION_ID' '
  select(length == 1) | .[0].data
  | select(.namespaceId == $ns and .agentId == $agent and .deploymentId == $revision)
  | select(.status == "failed" and .error.code == "RUNTIME_MODEL_PROBE_FAILED")
  | .error | {code, cause: (.data.runtimeFailure.cause | {kind, detail})}
' "${RUN_DIR:?}/failed-deployment.json"; then
  echo 'No matching saved model failure. Run the deployment-status command above.' >&2
fi
```

| Saved cause                                         | What to check                                                                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model_not_found` or `no_model`                     | Check the [model ID](../topics/agent-troubleshoot.md#the-configured-model-is-unavailable) and the account’s access to it.                                                                                                      |
| `rate_limit` or `billing`                           | Check quota, rate limits and billing with the provider.                                                                                                                                                                        |
| `format`, `turn-failed` or `error-event`            | Compare the failed revision’s [provider and protocol](../../reference/drivers/kubernetes-compute/model-provider.md) with the endpoint. Check TLS and egress from the runtime. These codes alone cannot identify an HTTP error. |
| `PROCESS_EXIT`, `INVALID_OUTPUT` or `WRAPPER_ERROR` | Ask an operator to inspect the runtime image and startup logs for that revision. The provider may never have received a request.                                                                                               |

The suffix `-attempt2` identifies a failed retry. If the
[recorded cause](../../reference/agents/deployment.md#model-check-failure-cause)
is missing or inconclusive, check the failed revision’s model probe event for a
provider status or error code. Keep full logs and the deployment file private.

## Check a private endpoint on OpenShell

Open the failed revision’s [Sandbox logs](../topics/agent-logs.md#sandbox-source).
Look for the configured host and port. A policy decision to allow the connection
does not confirm that TLS succeeded.

Check that the OpenShell supervisor can reach the endpoint. Confirm the
port and DNS answers. The [cluster exclusions](../../reference/drivers/kubernetes-compute/configuration.md#network)
block protected Pod, Service and node addresses even when a Template
approves the exact name. Use an endpoint outside those ranges.
For exact private destinations, the [OpenShell supervisor](https://github.com/ai-openshell/openshell/blob/v0.1.11/crates/openshell-supervisor-network/src/proxy.rs#L5038-L5044)
reserves ports 2379, 2380, 6443, 10250 and 10255 for control plane services.

The server certificate must cover the name or IP in the URL. For an IP address,
serve a certificate with that IP in its subject alternative names even when
the client sends no server name. For a private CA, configure the supervisor’s
`supervisor.network.additionalCaConfigMapName` with a ConfigMap containing
`ca.crt`. If the cause is unclear, check the
[supervisor logs](../topics/agent-troubleshoot.md#read-openshell-sandbox-and-supervisor-logs).
If the [failed version remains selected](../../reference/agents/deployment.md#the-selected-version-after-a-failed-deployment),
stop the Agent before replacing its managed credential route. Correct the route
or trust settings and deploy again.

## Choose a model for dedicated Codex

**Custom gateway** — Get a Responses-compatible model ID from the gateway
administrator or its approved catalog. Skip the public discovery commands
below. They send credentials directly from your shell, outside the Agent’s
Credential Proxy and its destination checks.

For public services, use each command only with a credential issued for its destination. If you use an existing credential source and only have its registered name, ask its owner for a Codex model ID that works with it.

**ChatGPT service account token.** From the operator’s Bash shell, use the private token file to look up its workspace account, then list the model IDs in that account’s Codex catalog. Set `credential_file` to the token file you selected in the quickstart.

```bash
(
  set +x
  set -euo pipefail
  token_header() {
    jq -nr --rawfile token "$credential_file" '"Authorization: Bearer " + ($token | rtrimstr("\n"))'
  }
  identity=$(token_header | curl -fsS --header @- \
    https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami)
  account=$(jq -er '.chatgpt_account_id | select(test("^[a-zA-Z0-9_-]+$"))' <<<"$identity")
  headers=(--header "ChatGPT-Account-ID: $account")
  if jq -e '.chatgpt_account_is_fedramp' <<<"$identity" >/dev/null; then
    headers+=(--header 'X-OpenAI-Fedramp: true')
  fi
  token_header | curl -fsS --header @- "${headers[@]}" \
    'https://chatgpt.com/backend-api/codex/models?client_version=0.156.0' |
    jq -r '.models[] | select(.visibility == "list") | .slug'
)
```

The [OCE model discovery API](../../reference/api.md#post-namespacesnamespaceidagentsmodels) can also look up the catalog when the API Pods have [model discovery egress](../../reference/console/create-and-deploy.md#create-an-agent).

**OpenAI API key.** Query the [OpenAI Models API](https://developers.openai.com/api/reference/resources/models/methods/list) with the same private key file. Pass the authorization header through standard input so the key stays out of the command arguments.

```bash
jq -nr --rawfile key "$credential_file" '"Authorization: Bearer " + ($key|rtrimstr("\n"))' |
  curl --fail --silent --show-error --header @- https://api.openai.com/v1/models |
  jq -r '.data[].id' | sort
```

Choose a text model that supports Codex. The API-key catalog can also include models for images, audio, and embeddings. The deployment’s startup probe checks inference with the selected ID and credential.

## What each check establishes

| Check                                                      | Evidence                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Authenticated `occ installation get`                       | The control plane accepts the caller's credential.                                                      |
| Accepted deployment                                        | OCC stored a version and queued work.                                                                   |
| Deployment `succeeded` and the expected `activeRevisionId` | The worker completed the requested work and OCC selected that version; this is not a live health probe. |
| Successful OCC workspace-file read                         | Private routing and file access work for that Agent and caller.                                         |
| Fresh nonce returned by the model                          | The selected Agent executed a model request.                                                            |

Run the checks needed for your task. A model response does not establish tool,
plugin, repository, sandbox, or workspace-file behavior; verify those operations
separately. The console reports persisted deployment state, not live gateway health.

## Qualify a custom Codex provider

Before relying on a custom Responses endpoint for an installation or upgrade, use the deployed Codex Agent and its actual configured endpoint, model, credential, and runtime version:

1. Open a saved chat with the Agent, for example through the [OpenClaw TUI](../deploy/production-tui.md).
2. Ask the Agent to complete a harmless task that requires a real local tool, such as reading a trial-owned workspace file. Confirm the tool ran and the Agent returned the result.
3. Send a second message in the same chat and confirm that the Agent can use the earlier result. Save the chat before upgrading. If you use the TUI, save its `TUI_SESSION` value.
4. After cutover, reopen the same chat and repeat the tool check. If you use the TUI, select the replacement Agent revision's Gateway and pass the saved value to `--session` in place of the newly generated session key. Confirm the Agent can still use the result from before the upgrade.

The startup model probe asks for a text-only reply and fails if Codex uses a tool. The request can still advertise tools. A direct Responses request with a `function` tool checks only that tool type.

If the first chat fails with HTTP 400 after a successful deployment, inspect the provider error without recording credentials or chat content. A provider error that rejects tool type `custom` identifies a request-schema mismatch. In that case, select an endpoint and model that accept the installed runtime's tool types, then repeat the saved-chat check.

## Prepare the Agent

You need a working model credential, the Agent's local gateway password, Bash,
Python 3, and `kubectl` permission to get and list Pods and create
`pods/portforward` requests in the Gateway's physical namespace. If you retrieve the generated
password from Kubernetes, you also need read access to the Agent's `gateway-password-<suffix>` Secret (and to its
transport Secret for an Agent deployed before that separate Secret existed). Keep `AGENT_ID`, `NAMESPACE_ID`, and `TENANT_NAMESPACE` from the
[production Agent guide](../deploy/production-agents.md). Set `REVISION_ID` to
the deployed revision you want to verify and `AGENT_EXECUTION_MODE` to that
revision’s Harness mode. Before forwarding, verify the kubeconfig, context, and
physical namespace with the operator responsible for that deployment.

- For embedded execution, set `KUBECONFIG_FILE` and `CONTEXT` for the execution cluster.
  Use the execution tenant’s physical namespace for `TENANT_NAMESPACE`.
- For dedicated execution on one cluster, set `KUBECONFIG_FILE` and `CONTEXT` for that cluster
  and explicitly set `GATEWAY_RUNTIME_NAMESPACE` to the execution tenant’s
  verified physical namespace.
- For dedicated execution on two clusters, set `KUBECONFIG_FILE` and `CONTEXT` for the control
  cluster and explicitly set `GATEWAY_RUNTIME_NAMESPACE` to the verified
  control-plane Gateway namespace.

Stop if the revision’s mode or any target value is unknown. These steps do not
require permission to list Kubernetes Namespaces.

Configure the Agent to serve model requests and use the Kubernetes-managed local
password. Add these fields to the existing native gateway Configuration without
removing the [trusted-proxy settings](../deploy/workspace-routing.md#configure-native-gateway-authentication)
or the Agent's model and Harness settings:

```yaml
gateway:
  auth:
    password:
      source: env
      provider: default
      id: OPENCLAW_GATEWAY_PASSWORD
  http:
    endpoints:
      chatCompletions:
        enabled: true
```

The [Gateway-password Secret](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#runtime-credentials)
must have a `gateway-password` key. Both execution modes keep it in the
`gateway-password-<suffix>` Secret next to the Gateway (for two-cluster dedicated
execution, in the control-plane Gateway namespace); an Agent deployed before that
separate Secret existed keeps it in its transport Secret until its next
deployment. The initial credential API generates the password;
external operators can provision one during [Agent deployment](../deploy/production-agents.md#configure-the-agent-runtime).
If these Configuration fields changed, [deploy a new version](../deploy/production-agents.md#configure-the-agent-runtime)
and capture its new `REVISION_ID`. Wait for that deployment to succeed and for OCC
to report that exact ID as active.
The password is separate from the model provider's credential.

## Open a local connection

A selected version can still be replacing the previous gateway. In the first
operator shell, run the entire block below. It waits for exactly one Running,
Ready, nonterminating Pod for the requested version and confirms that it mounts
that version's immutable ConfigMap. It polls every five seconds for up to 60
attempts. No match, multiple Ready matches, or a Kubernetes error stops the
check without opening a connection to another version.

```bash
forward_requested_gateway() {
  local expected_configmap pods_json pod selection_code attempt
  unset GATEWAY_NAMESPACE
  case "${AGENT_EXECUTION_MODE:-}" in
    embedded)
      GATEWAY_NAMESPACE="${TENANT_NAMESPACE:-}"
      ;;
    dedicated)
      GATEWAY_NAMESPACE="${GATEWAY_RUNTIME_NAMESPACE:-}"
      ;;
    *)
      printf '%s\n' 'Set the deployed revision’s execution mode to embedded or dedicated.' >&2
      return 1
      ;;
  esac
  if [ -z "${AGENT_ID:-}" ] || [ -z "${REVISION_ID:-}" ] || [ -z "${NAMESPACE_ID:-}" ] ||
     [ -z "${GATEWAY_NAMESPACE:-}" ] || [ -z "${KUBECONFIG_FILE:-}" ] || [ -z "${CONTEXT:-}" ]; then
    printf '%s\n' 'Set the Agent, revision, OCC and Kubernetes namespaces, kubeconfig, and context first.' >&2
    return 1
  fi
  export GATEWAY_NAMESPACE
  if ! expected_configmap="$(python3 -c '
import hashlib, sys
def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()[:12]
print(f"gateway-{digest(sys.argv[1])}-rev-{digest(sys.argv[2])}")
' "$AGENT_ID" "$REVISION_ID")"; then
    return 1
  fi
  for ((attempt = 1; attempt <= 60; attempt++)); do
    if ! pods_json="$(kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
      -n "$GATEWAY_NAMESPACE" get pods \
      -l "app.kubernetes.io/managed-by=openclaw-enterprise,openclaw.dev/workload-role=gateway,openclaw.dev/namespace=$NAMESPACE_ID,openclaw.dev/agent=$AGENT_ID,openclaw.dev/revision=$REVISION_ID" \
      -o json)"; then
      return 1
    fi
    if pod="$(printf '%s' "$pods_json" | python3 -c '
import json, sys
expected = sys.argv[1]
ready = [
    pod for pod in json.load(sys.stdin)["items"]
    if not pod["metadata"].get("deletionTimestamp")
    and pod.get("status", {}).get("phase") == "Running"
    and any(c.get("type") == "Ready" and c.get("status") == "True"
            for c in pod.get("status", {}).get("conditions", []))
    and any(v.get("configMap", {}).get("name") == expected
            for v in pod["spec"].get("volumes", []))
]
if len(ready) > 1:
    print(f"Found {len(ready)} Ready Pods for the requested revision; refusing to choose.", file=sys.stderr)
    sys.exit(1)
if not ready:
    sys.exit(3)
print(ready[0]["metadata"]["name"])
' "$expected_configmap")"; then
      printf 'Forwarding to revision %s on Pod %s.\n' "$REVISION_ID" "$pod" >&2
      kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n "$GATEWAY_NAMESPACE" \
        port-forward --address 127.0.0.1 "pod/$pod" 18789:http
      return $?
    else
      selection_code=$?
      if [ "$selection_code" -ne 3 ]; then
        return "$selection_code"
      fi
    fi
    if [ "$attempt" -lt 60 ]; then sleep 5; fi
  done
  printf 'No Ready gateway Pod for revision %s; stop and inspect the rollout.\n' "$REVISION_ID" >&2
  return 1
}
forward_requested_gateway
```

Leave the command running after `Forwarding from 127.0.0.1:18789` appears.
If no Pod matches, check the requested Agent revision. Inspect its Gateway
Pods in `$GATEWAY_NAMESPACE` using the same kubeconfig and context before
rerunning the block. Do not forward to the Agent-wide Service.

If the local port is occupied, change `18789` in both the forward and the verification
example. In a second Bash shell, set `AGENT_ID`, `KUBECONFIG_FILE`, `CONTEXT`,
and `GATEWAY_NAMESPACE` to the exact values used by the first shell. Verify
that they identify the same Agent, cluster, and physical namespace before
reading a Secret. Set and export `GATEWAY_PASSWORD_FILE` if you already have a
protected file containing the password. If the credential API created it, the
following block retrieves and exports the file path without printing the value.
Stop if the block fails.

```bash
umask 077
fetch_gateway_password() {
  set +x
  local working_directory agent_suffix transport_secret secret_json
  unset GATEWAY_PASSWORD_FILE GATEWAY_PASSWORD_DIRECTORY
  if [ -z "${AGENT_ID:-}" ] || [ -z "${KUBECONFIG_FILE:-}" ] ||
     [ -z "${CONTEXT:-}" ] || [ -z "${GATEWAY_NAMESPACE:-}" ]; then
    printf '%s\n' 'Set the Agent, kubeconfig, context, and Kubernetes namespace first.' >&2
    return 1
  fi
  if ! working_directory="$(mktemp -d /tmp/occ-gateway-password.XXXXXXXX)"; then
    printf '%s\n' 'Could not create the temporary password directory; stop here.' >&2
    return 1
  fi
  if ! agent_suffix="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest()[:12])' "$AGENT_ID")"; then
    rmdir -- "$working_directory"
    return 1
  fi
  # Both execution modes keep the password in the Agent's separate password Secret.
  # An Agent deployed before that Secret existed still carries it in its transport Secret.
  if ! secret_json="$(kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n "$GATEWAY_NAMESPACE" \
    get secret "gateway-password-$agent_suffix" --ignore-not-found -o json)"; then
    rmdir -- "$working_directory"
    return 1
  fi
  if [ -z "$secret_json" ]; then
    transport_secret="openclaw-agent-transport-$agent_suffix"
    if ! secret_json="$(kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n "$GATEWAY_NAMESPACE" \
      get secret "$transport_secret" -o json)"; then
      rmdir -- "$working_directory"
      return 1
    fi
  fi
  if ! python3 -c '
import base64, json, sys
from pathlib import Path
password = base64.b64decode(json.load(sys.stdin)["data"]["gateway-password"], validate=True)
if not password:
    raise SystemExit("The gateway password is empty.")
Path(sys.argv[1]).write_bytes(password)
' "$working_directory/gateway-password" <<< "$secret_json"; then
    rm -f -- "$working_directory/gateway-password"
    rmdir -- "$working_directory"
    printf '%s\n' 'Could not write the gateway password; stop here.' >&2
    return 1
  fi
  export GATEWAY_PASSWORD_DIRECTORY="$working_directory"
  export GATEWAY_PASSWORD_FILE="$working_directory/gateway-password"
}
fetch_gateway_password
```

Embedded and dedicated Agents both keep the password in the
`gateway-password-<suffix>` Secret next to the Gateway. The fallback to the
`openclaw-agent-transport-<suffix>` Secret is for Agents deployed before that
separate Secret existed; replace `openclaw-agent-transport-` if your Installation
sets a different `runtime.transportSecretPrefix`. Export `GATEWAY_PASSWORD_FILE`
if you use your own protected file.

## Verify rejection and a real response

Run from the second shell while the forward is active:

```bash
python3 - <<'PY'
import json, os, secrets, urllib.error, urllib.request
from pathlib import Path

url = 'http://127.0.0.1:18789/v1/chat/completions'
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
password = Path(os.environ['GATEWAY_PASSWORD_FILE']).read_text().strip()
if not password:
    raise SystemExit('The gateway password file is empty.')

def request(payload, password=None):
    headers = {'Content-Type': 'application/json'}
    if password:
        headers['Authorization'] = f'Bearer {password}'
    req = urllib.request.Request(url, json.dumps(payload).encode(), headers=headers)
    return opener.open(req, timeout=180)

try:
    with request({'model': 'openclaw/default', 'messages': []}):
        raise SystemExit('The gateway unexpectedly allowed an unauthenticated request.')
except urllib.error.HTTPError as error:
    if error.code not in (401, 403):
        raise SystemExit(f'Expected 401 or 403 without credentials; received {error.code}.')

nonce = 'OPENCLAW_' + secrets.token_hex(12)
payload = {'model': 'openclaw/default', 'stream': False, 'messages': [
    {'role': 'user', 'content': f'Reply with exactly this nonce and no other text: {nonce}'}]}
with request(payload, password) as response:
    message = json.load(response)['choices'][0]['message']['content']
if nonce not in message:
    raise SystemExit('The response did not contain the requested nonce.')
print(f'Model response verified ({nonce}).')
PY
```

Expect `Model response verified (OPENCLAW_...).` If the denial check fails, stop
and review gateway authentication before exposing the endpoint. If the model
call fails, check that OCC selected the expected version, its model credential
is valid, and the gateway and Harness are available. Use [platform troubleshooting](troubleshooting.md)
when the control plane or several Agents are affected.

Stop the port-forward with Ctrl+C. This removes the temporary password copy
created above and leaves a password file you supplied yourself untouched:

```bash
case "${GATEWAY_PASSWORD_DIRECTORY:-}" in
  /tmp/occ-gateway-password.[[:alnum:]][[:alnum:]][[:alnum:]][[:alnum:]][[:alnum:]][[:alnum:]][[:alnum:]][[:alnum:]])
    if [ ! -L "$GATEWAY_PASSWORD_DIRECTORY" ] &&
       [ "${GATEWAY_PASSWORD_FILE:-}" = "$GATEWAY_PASSWORD_DIRECTORY/gateway-password" ]; then
      rm -- "$GATEWAY_PASSWORD_DIRECTORY/gateway-password" &&
        rmdir -- "$GATEWAY_PASSWORD_DIRECTORY"
    fi ;;
esac
```
