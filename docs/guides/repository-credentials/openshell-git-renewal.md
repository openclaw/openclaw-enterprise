# Verify Git token renewal

For Source-backed Git, TokenService renews the GitHub installation token for every Agent attached to the Source. It refuses delivery, and `POST .../rotate` answers 503, while any attached Agent is withdrawn or no longer covered by its saved repository access; see [withdrawal](../../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent). A request still needs a valid Source credential and must match the revision's Repository grant. Token expiry does not withdraw the grant.

Keep the API running for scheduled renewal. With [OpenShell custody](../../reference/credential-sources/openshell.md#github-app-custody),
the API checks every attached Agent before updating the shared Provider. After
a failure, check `git-source.maintenance-failed` and
`git-source.delivery-recipient-warning`. If the Installation ceiling or registry
changed, stop or withdraw the affected revision and deploy with the new grant.
The API checks delivery again on later scans.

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

Repeat both reads from the same active Agent after renewal. Confirm the allowed
result at GitHub and that the unselected repository remains denied. This manual request does not prove scheduled renewal. To check
the schedule, repeat the observation when maintenance renews a due Source
without the manual request. A successful mint alone does not establish that the
running Agent received the replacement token. Reads made while the original
token is still valid could use that token. To prove replacement delivery,
confirm a corresponding Source/Provider version advance through qualified
evidence, or repeat the allowed read after the original token expires. Source
GET does not expose the material version.

For the separate prepared Git path, see
[Repository sessions and closure](../../reference/repository-credentials.md#sessions-and-closure).
