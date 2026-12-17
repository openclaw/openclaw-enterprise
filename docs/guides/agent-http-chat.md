# Submit work to an Agent over HTTP

Use a deployed Kubernetes Compute Agent and a human session or non-Agent
service API key with [exact-Agent `interact`](topics/iam.md#grant-chat-on-one-agent).
Obtain the OCE Agent ID from its API response.
[Create and deploy an Agent](http-api-agent.md) if needed. Browser chat does not
need to be enabled. Configure an external API proxy to accept 20 MiB bodies,
allow at least 660 seconds per request, and relay SSE without response buffering.
Set its idle timeout to at least 660 seconds too: a response carries no bytes
while tools run.

## Send a turn

Store the service-key issuance response in a private file. With shell tracing
disabled, run this Bash example after replacing the origin, key path and Agent ID:

```bash
set -euo pipefail
umask 077
OCC_URL='http://127.0.0.1:3000'
OCC_SERVICE_KEY_FILE='/private/path/occ-service-key.json'
AGENT_ID='agt_00000000-0000-4000-8000-000000000001'
key="$(jq -er '.data.key' "$OCC_SERVICE_KEY_FILE")"
[[ "$key" != *$'\r'* && "$key" != *$'\n'* ]]
printf 'x-api-key: %s\n' "$key" |
  curl -q --fail-with-body --silent --show-error --no-buffer \
    --header @- --header 'Content-Type: application/json' \
    --data '{"messages":[{"role":"user","content":"Reply with a short greeting."}],"stream":true}' \
    "$OCC_URL/agents/$AGENT_ID/chat"
unset key
```

Keep `-q` first so curl ignores its default configuration file, which can enable redirects.

The response contains SSE events and ends with `data: [DONE]` on success. Omit
`stream` to receive native completion JSON. The response has no OCC `data`
envelope. For a private CA, set `CURL_CA_BUNDLE`; keep certificate verification
enabled. Human clients send their session cookie and trusted console Origin.

## Continue a conversation

Add the same `user` label to each new request, for example
`"user":"incident-42"`. Send only new messages. The label selects history only
for that principal and Agent; rotating its service key preserves that selection.
Omit the label for independent turns.

A turn can execute tools. Disconnects, revoked access and timeouts do not undo
those effects. The label is not an idempotency key.

At the 10-minute deadline, OCC closes the upstream connection. A running
command can still finish. For longer work, tell the Agent to record its progress
in the workspace. Before you retry or continue, follow the
[HTTP chat recovery steps](../reference/agents/interrupted-turns.md#http-chat-callers).
See the [HTTP chat contract](../reference/agent-http-chat.md) for limits, status
codes, conversation boundaries and audit behavior.

## Stop background model requests

After a turn, the Gateway can send a separate background request to the model
provider to write an Activity recap of the session. API callers do not receive
the recap. Independent turns (requests without `user`) each start a new session
and can each trigger a recap request.

To disable utility routing, set `agents.defaults.utilityModel` to `""` in the
Agent's Configuration and
[deploy a new Agent revision](topics/agent-revisions.md):

```json
{
  "agents": {
    "defaults": {
      "utilityModel": ""
    }
  }
}
```

This is a fragment of Configuration `values`, not a complete replacement.
Preserve the remaining settings when updating: a Configuration `PATCH` replaces
the full `values` document (see the
[Configuration update contract](../reference/configuration.md#create-read-update-and-delete)).
Saving alone does not change a running revision; deploy each Agent that shares
the Configuration.

Setting `utilityModel` to `""` turns off utility routing for every native agent
entry that inherits the default (check `agents.entries.*.utilityModel` for
overrides). Other Gateway tasks that use the utility model, such as generated
titles, progress narration and utility-model observation, are also affected.
Primary chat is unchanged.

Use the empty string `""`. The Gateway reads other text such as `"disabled"` or
`"none"` as a model name or alias and continues the requests. Configuration save
refuses `null` and objects with keys other than `primary` and `fallbacks`. To
restore automatic selection, remove `agents.defaults.utilityModel` and deploy
again.

## Disable HTTP chat

Set `gateway.http.endpoints.chatCompletions.enabled` to `false` in the Agent's
Configuration and deploy a new revision. Requests then return `503`. The setting
does not modify an already running revision. Docker and SSH Compute do not
support this operation and return `501`.
