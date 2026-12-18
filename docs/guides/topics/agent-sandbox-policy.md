# Review policy denials and change one Agent's network access

## Repository access

For OpenShell or managed stock Strands Box Git, open the Agent draft's **Repositories** settings.
Select its GitHub App Client, repositories, and Git access level. For
Console-managed accounts, one **Read-only Git** or **Read/write Git** choice
applies to all selected repositories. Save the draft, then stop any active managed
revision before deploying. OCC derives the Git rules from those choices.
Clear the selections to withdraw managed Git access. Network policy may
still allow public Git reads.

A [separately saved repository policy](../../reference/sandbox-policies.md#separately-saved-repository-grants)
is read-only. Even an empty list blocks native Git deployment. The
[upgrade from protected execution](../deploy/production-upgrade-credentials.md)
removes these lists only for Agents with a retired `protected` revision.

## Network denials

Open an Agent in the OCE console, select its running version, and choose
**Policy denials**. You need the Agent's existing Sandbox log permissions to see
observed denials. A version that runs without a Sandbox records none, and the tab
says so. On an Installation that selects no Sandbox Driver, the tab says that
instead, and policy changes, including turning editing on, are refused. Policy reads and changes have independent permissions; see the
[policy reference](../../reference/sandbox-policies.md).

1. Check the **Network policy** card above the log. **Policy details** shows saved
   and confirmed live versions and read-only Installation defaults. **Deployed**
   means the version runs the saved policy it was deployed with and no live change
   was requested. **View network
   limits** opens the Installation ceiling, which grants no access by itself.
   Suggestions are untrusted candidates. The card shows three at a time; **Show all**
   expands the list. Expand **Full executable path** before reviewing a suggestion.
   With editing off, **View suggestions** still lets you inspect candidates.
2. Read the denial count and any gap notices. The log starts with five rows per
   page. Search the loaded window or use **Next** to inspect more records. Expand
   a row for decision metadata and its sanitized log. Missing fields stay unknown.
   **Follow** collects updates without moving the rows you are inspecting; select
   **Show newest** to display them.
3. Choose **Allow this** for one denial, or select several and choose
   **Allow selected**. **Select page** selects eligible rows on the visible page.
   Selection carries across pages; the count includes selections outside the
   current page. Exact executable, host, and port requests become proposed rules.
   Repeated requests and requests covered by saved or proposed rules do not add
   duplicate rules. Incomplete metadata cannot prefill a rule. A denial that
   names only OpenShell's placeholder address, without the record of its
   hostname, reads **Hostname not logged** and proposes nothing.
4. Administrators can use the **Policy editing** switch beside **Manage rules**.
   Its **On** or **Off** label states the current setting. Disabling editing preserves
   saved rules. **View rules** remains available with editing off. To change rules,
   enable editing and choose **Manage rules**. Search or page through five rules at
   a time. Use **Add rule** or a row's menu to edit or remove a rule.
   New rules default to **Whole Agent**. Every process in the Sandbox
   can use the rule. On OpenShell, choose **Executable path or pattern**
   to narrow access. Box rejects executable-specific rules. The draft stays
   local. **Done** closes without saving and retains the proposal on this page.
5. Select **Review changes** after editing a rule. A batch opens this review
   directly. Review the policy against the draft Configuration and Sources
   for the next deployment. Check the rules and any **Restricted ports**.
   [Read permissions](../../reference/sandbox-policies.md#discovery-and-preview)
   determine whether you can see the allowed requests.
   For example, a model binding can restrict port 443 to one POST while
   keeping 8443 open. Preview shows errors without saving or applying.
   **Back to editing** retains the proposal.
6. Choose **Save for later** to persist the policy without changing the current
   revision, or **Save and apply to current revision** to save the reviewed rules and queue
   their application together. Wait for **Applied** before retrying the original tool action.
   A successful tool result provides the final execution evidence.
   If the combined response is lost, the Console reads the policy again. If that
   read fails, select **Refresh policy** in the editor to see the saved version
   and application status before making another change.
7. To apply a policy saved earlier, choose **Apply saved rules** on the card or
   in the **Manage rules** footer. This action is unavailable while the proposal
   has unsaved edits. **Applying…** waits for provider confirmation. If application
   is unconfirmed, use **Refresh status** to read the outcome without submitting
   another request. If the refreshed application still failed, **Retry application**
   offers a separate explicit request to authorized users. When live application
   is unsupported, use **Deploy new version** explicitly. Deployment requires deploy
   permission and can interrupt the Agent.

The schema supplies field descriptions and constraints. Shapes without a form
use a schema-aware JSON editor. A preview for an older draft or policy version
cannot replace newer edits. An addition outside the ceiling is rejected with a visible error. Correct the
retained edit and review it again; the saved policy remains unchanged and no
application is requested. If the running revision changes before
OCC accepts a combined save and apply, refresh the Agent and review the edit again.
If the request outcome is uncertain, refresh the saved version and application
status before submitting another change.

An administrator must first enable editing for the Agent and separately grant
exact-Agent `manage_policy` and exact-SandboxPolicy `update`. Viewing the policy
and live application also need exact-SandboxPolicy `read`, as do deploying and
updating an Agent with a repository binding while it has saved grants. Enabling editing
alone grants none of these permissions. The ordinary editor cannot alter Installation
or generated rules. Disabling editing preserves approved grants. To remove
access, re-enable editing if needed, remove the addition, and apply or deploy it.

If a read fails, retry that read. Manual policy editing remains available when
logs or recommendations are unavailable. If saving reports a stale version,
refresh and review the current additions. After a timeout or unconfirmed
application, refresh and inspect the recorded state before submitting another
request.

On OpenShell, wait for activation to finish before applying ordinary rules
to a revision with managed credentials. Preview uses the draft. Apply also
checks the running revision's credential restrictions. If the bindings differ,
a rule can pass preview but fail to apply. Save for the next deployment instead.

For Strands Box or repository access, deploy a new version. To remove access
before deployment, stop the Agent and wait for Stop to complete.

Deployment checks the rules against the Installation ceiling and the Sandbox
Driver's policy. For native Git, the Credential Proxy also rejects any rule
that overlaps an admitted Repository credential route.

## Manage Installation network limits

An Installation administrator can open **Settings → Network policy ceiling** to
change which network additions Agents may request. The ceiling grants no access
by itself. Saving it does not revoke access from running Agents; future Agent
policy admission and pending applications use the saved limits.

1. Read the current rules and version. Add, edit or remove a rule. Supply
   the executable path, destination and ports. Use `/**` for the whole Agent.
   A ceiling entry for `/usr/bin/curl` cannot authorize that scope.
   To allow private DNS answers, specify the exact host and ports in
   the ceiling. A [wildcard ceiling](../../reference/settings/installation-network-policy-ceiling.md)
   delegates public addresses only, even when the Agent addition names one host.
   On Strands Box, check who controls DNS for each exact name that can use
   [a shared private address and port](../../reference/drivers/strands-box.md#private-addresses-on-shared-ports).
2. Select **Review changes** and inspect the complete proposal. Removing rules or
   clearing the ceiling reduces future delegation; check the warning before saving.
3. Save and wait for the confirmed version. A later Agent policy change still
   requires its usual permissions and explicit save, deploy, or application.

If another administrator saved first, reload the current version and review your
draft against it. Validation, permission, and network failures retain your draft.
After an uncertain save, read the current ceiling before deciding whether another
save is needed; do not automatically repeat the request. A permission denial needs
an Installation administrator to restore access.

Startup configuration supplies an initial seed only. Restarting with a different
seed does not replace saved rules or disable this editor. See the
[ceiling reference](../../reference/sandbox-policies.md#installation-ceiling).

## CLI

Use the same Namespace and authenticated OCC context as other Agent commands.
Get the current saved policy version and the ID of the active revision before
preparing a change. The active revision is `activeRevisionId` in the Agent's
JSON output, which needs only Agent read.

```sh
occ agent policy get AGENT_ID --facet networking -o json
occ agent get AGENT_ID -o json
```

On an eligible OpenShell revision, save and queue application in one request.
Create
`apply.json` as the [HTTP request body](../../reference/api.md#post-namespacesnamespaceidagentsagentidsandboxpolicyfacetapply).
Set `revisionId` to the active running revision ID and `expectedVersion` to
the current saved policy version. Include the complete desired `additions`
array. An empty array clears Agent-specific grants. Omit `additions` to apply
the saved version. This example clears the existing Agent-specific grants.

```json
{
  "revisionId": "rev_33333333-3333-4333-8333-333333333333",
  "expectedVersion": 2,
  "additions": []
}
```

```sh
occ agent policy apply AGENT_ID --file apply.json
```

To save a replacement for later, use `update` with `additions.json`
containing the current `expectedVersion` and the complete `additions` array.
For example, this rule grants every Sandbox process access to one destination
because it omits `binary`. Replace the example version and host. Keep any
existing additions that you still need.

```json
{
  "expectedVersion": 3,
  "additions": [
    { "id": "catalog", "host": "catalog.example.com", "ports": [{ "from": 8080, "to": 8080 }] }
  ]
}
```

```sh
occ agent policy update AGENT_ID --file additions.json
occ agent policy get AGENT_ID --facet networking -o json
```

Confirm that the saved rule includes `binary: "/**"`. On Box, deploy a new version.
For live application on OpenShell, confirm the active revision. Pass the saved
version and revision ID together without `--file`.

```sh
occ agent policy apply AGENT_ID --revision REVISION_ID --expected-version VERSION
```

OCC returns HTTP 202 when it queues the application. From the CLI’s `apply`
output, record `application.id`, `application.revisionId` and
`application.policyVersion`. Run `occ agent policy get AGENT_ID` and match
those three fields in `policy.application`.

Poll only while the matching application is `pending`. Stop at `applied` or
`failed`. After a failure, check `policy.application.reason` against the
[reason codes](../../reference/sandbox-policies.md#desired-and-applied-versions).
The provider may have applied the policy. If the outcome is unconfirmed, the
response was lost, or the application is missing or no longer matches,
reconcile the original request before submitting another change.

An authorized administrator can enable editing with
`occ agent policy editing AGENT_ID --enabled=true`. Policy commands print
JSON by default. Use `-o yaml` for YAML. Policy reads show saved Agent rules
and admitted or Driver defaults. Generated model and Git rules can still apply
when the arrays are empty. See [Local Setup policy files](../deploy/local-sandbox-network-policy.md)
for defaults and operator ceiling inputs.

## Set GitHub access before the first deployment

In **Create Agent → Repository access**, choose the registered GitHub App
Client and the repositories the dedicated Codex Agent needs. Use **Read-only
Git** for clone and fetch. Choose **Read/write Git** when the Agent needs push
access. Review the [metadata GET and other API permissions](../../reference/repository-credentials/access-levels.md#public-repository-metadata) that accompany each selection.

Choose **Save Agent draft**. Review the selections in **Repositories**, then
deploy. OCC checks current approval at deployment. If an older draft asks
you to **Review saved GitHub access**, confirm its saved list before the
first deployment. If the policy version has changed, reload the draft and
review the list again. [GitHub App setup](../repository-credentials.md#set-github-app-access-for-an-openshell-agent)
