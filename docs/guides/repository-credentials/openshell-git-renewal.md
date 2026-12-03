# Verify Git token renewal

Keep the API running for scheduled renewal. All Agents attached to a GitHub
App Source share the installation token. Each request still needs a valid
token and must match the revision's Repository grant. The grant survives
token expiry.

With [OpenShell custody](../../reference/credential-sources/openshell.md#github-app-custody),
the API checks every attached Agent before updating the shared Provider and
confirms delivery on subsequent scans. If an Agent loses access but remains
attached, TokenService refuses delivery. Manual rotation returns HTTP 503.

Check `git-source.maintenance-failed` and `git-source.delivery-recipient-warning`.
If the Installation ceiling or registry changed, stop or
[withdraw](../../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent)
the affected revision and deploy with the new grant.

Use [Source-backed Git enrollment](../repository-credentials.md#set-github-app-access-for-an-openshell-agent) and the operator shell
from [first Agent setup](../deploy/deploy-first-agent.md), which defines `request`.
Set the Agent and Namespace IDs. Confirm the Namespace is ready before listing
the active revision's Source IDs. The operator needs read access to the Namespace,
Agent, active revision, and Sources:

```bash
namespace='<Namespace ID>'
agent='<Agent ID>'
base="/namespaces/$namespace"
request GET "$base" |
  jq -e --arg id "$namespace" '.data.id == $id and .data.status == "ready"' >/dev/null &&
revision=$(request GET "$base/agents/$agent" | jq -er .data.activeRevisionId) &&
request GET "$base/agents/$agent/revisions/$revision" |
  jq -r '.data.credentialSources[].sourceId'
```

Read each Source with `GET $base/credential-sources/<id>` and set `gitSource`
to the `github-app-installation` Source for the expected Client and repository
scope. Before renewal, run an allowed Git read from the active Agent and confirm
a read of an unselected repository is denied. Record those results. An operator
with `credential_source:update` can then request renewal explicitly:

```bash
request POST "$base/credential-sources/${gitSource:?}/rotate"
```

Repeat both reads from the same active Agent. To verify **scheduled** renewal,
let maintenance renew a due token without calling the rotation endpoint.
A successful read before the original token expires could still use that token.
Check that the running Sandbox applied the new Provider version, or repeat
the allowed read after the original token expires. The Source API omits the
material version.

The [manual tests](../../testing/manual-tests.md) include
`openshell-token-service-git-renewal-agent`. It checks scheduled renewal
and withdrawal on a Dedicated OpenClaw Agent with OpenShell custody.

For the separate prepared Git path, see
[Repository sessions and closure](../../reference/repository-credentials.md#sessions-and-closure).
