# Agent revisions

An **Agent revision** (`AgentRevision`) is the saved resource for one requested
Agent version. It stores the Agent's configuration and execution settings. These
saved values cannot change. An accepted deployment creates this resource and
queues work; it does not mean that the workload or its route is ready.

Saving a Configuration or changing which Configuration an Agent uses does not
change a running Agent. Deploy again to apply the changes. Multiple Agents can
share a Configuration, but you must deploy each Agent that should use the change.

## Update and deploy

Use the [OCC CLI](../cli.md#connect-to-your-installation) with an identity that
can read the Agent, read and update its Configuration, and deploy the exact
Agent. Deployment requires `operate` on each bound Credential Source,
including the [model Source](../../reference/agents.md#harness-authentication).
Deployment status and version history need `agent_revision`
`read` on each Agent revision by ID. Without a broader Role, an administrator
must bind it after each deployment. OCC refuses a Namespace-scoped binding of a
Role that grants access only to Agent revisions. The Namespace must be `ready`.
The commands below also use `jq`.

1. Set the Namespace and Agent IDs and find the Agent's Configuration:

   ```bash
   export OCC_NAMESPACE='<namespace-id>'
   export AGENT_ID='<agent-id>'
   CONFIGURATION_ID="$(occ agent get "$AGENT_ID" --output json | jq -r .configurationId)"
   occ configuration get "$CONFIGURATION_ID" --output json |
     jq '{values: .values}' > configuration-update.json
   ```

2. Edit `configuration-update.json`. Keep the entire `values` document: the
   update replaces it, so any setting you omit is deleted. Omit `secretBindings`
   to preserve the existing bindings; send `{}` only if you mean to clear them.
   Never put credential values in the file. Use
   [Secret references and bindings](../../reference/configuration/secrets.md).

3. Save the Configuration and review its new generation.

   ```bash
   occ configuration update "$CONFIGURATION_ID" --file configuration-update.json
   ```

   For a first deployment, you can [use `deploy-first`](#guarded-first-deployment-and-receipt-recovery)
   instead of the `deploy` commands below. It checks the Configuration ID and
   generation you reviewed. If OCC accepts the request, it saves a receipt you
   can look up after a timeout.

   The command below deploys without a provider override. This can change
   the model endpoint. To retain or change an override, use
   [Choose a Harness destination](#choose-a-harness-destination).

   When replacing an active revision, check both revisions. If either uses
   Credential Proxy for its model, [complete Stop](../../reference/agents/deployment.md#stop-and-resume)
   before deploying the replacement. Stop requires `operate` on the Agent.
   The Source remains available for redeployment. Check the
   [delivery limits](../../reference/credential-sources.md#implementation-status)
   before rotating a credential.

   ```bash
   occ agent deploy "$AGENT_ID" --output json
   ```

   Save the returned Agent revision `id`, version number, and
   `configurationGeneration`. An accepted request means the control plane stored
   the version and queued deployment; it does not mean the Agent is running.
   OCC may have accepted the deployment even if the reply is lost, names
   no matching revision, or reports HTTP 408 or a server error (5xx).
   A `Retry-After` delay alone cannot tell you whether another deploy is safe.
   Keep the same connection options and run `occ agent revisions "$AGENT_ID"`.
   If you identify your revision, check its deployment status in step 4.
   Older versions can remain visible even if you lack `read` on the new Agent
   revision. Your request may still be in progress, and another caller may
   deploy concurrently. If you cannot identify your revision, ask an
   administrator to inspect the result. Do not retry while the outcome is
   uncertain. A second accepted request creates another version.

   For some HTTP 503 errors, the CLI shows a request ID when the response
   header and the error agree. Use this hint only if you trust that OCC sent
   this reply for your request. A human who can
   [read this Agent’s audit events](audit-log.md#read-an-agents-audit-events)
   can check the pages for that time. Look for one successful
   `openclaw.agents.deploy` lifecycle event with the expected actor and
   matching `requestId`. Each page has its own request ID. Use the event’s
   `agentRevisionId` in step 4. A missing or ambiguous match leaves the
   outcome unresolved. Never deploy again to obtain a request ID.

4. Check the Agent revision ID you saved in step 3.

   ```bash
   REVISION_ID='<revision-id>'
   occ agent deployment-status "$AGENT_ID" "$REVISION_ID" --output json
   ```

   A successful read exits zero even when the deployment failed. In a script,
   check the exit code, confirm that `deploymentId` matches `REVISION_ID`,
   and inspect the [top-level `status`](../../reference/agents.md#deployment-status).
   If the read fails or you reach your deadline without a final status, the
   outcome is unknown. Keep the revision ID and check again before redeploying.

   - `queued` or `running` — Repeat only the status read.
   - `failed` — Inspect `error`. The
     [failed revision can remain selected](../../reference/agents/deployment.md#the-active-revision-after-a-failed-deployment).
   - `succeeded` — Review any warnings or repository access notices, then
     check which revision the Agent has selected.

   ```bash
   agent_json="$(occ agent get "$AGENT_ID" --output json)" &&
     jq '{status, desiredRuntimeState, activeRevisionId}' <<<"$agent_json"
   ```

   Here `status` describes the Agent's lifecycle. Confirm it is `active`,
   `desiredRuntimeState` is `running`, and `activeRevisionId` matches
   `REVISION_ID`. Selection alone does not establish readiness.
   If your Installation uses private Gateway routing,
   [check routing and workspace access](../deploy/production-agents.md#verify-workspace-access).
   In either case, [verify a model response](../deploy/production-agents.md#verify-production-workloads)
   from the selected revision.

## Review before deployment with the HTTP API

An administrator can change a Connection Template without editing your Agent.
Use the HTTP API to check which requests could receive a credential, then
deploy only if the result still matches.

1. Read the saved draft and, for comparison, the previous Agent revision.
   You need [read access](../../reference/cheatsheets/permissions.md) to each.

   ```http
   GET /namespaces/:namespaceId/agents/:agentId?view=configuration
   GET /namespaces/:namespaceId/agents/:agentId/revisions/:revisionId?view=configuration
   ```

   An older revision without a review snapshot returns `409`. Omit the query
   to inspect its ordinary details.

2. Compare `data.configuration` (your inputs) with `data.resolvedConfiguration`
   (OCC's result). If `status` is `unavailable`, check `reason`. Draft review
   requires `harnessAuth.method` to be `runtime` or `credential_source`.
   OCC cannot review drafts that select repository access or Platform Drivers,
   or require hosted account discovery. An unavailable draft has no review ID.

   When `status` is `resolved`, compare `networkAccessPolicy.allowed` with
   each binding's `injectionPolicy.allowedRequests` in `credentialBindings`.
   A network rule alone does not authorize credential use. The review shows
   deployment rules, not all Driver defaults or
   [live policy changes](../../reference/sandbox-policies.md#desired-and-applied-versions).

3. The draft uses [default deployment options](../../reference/agents/deployment.md#configuration-review).
   If you need development mode or a Harness override, this review does
   not cover that deployment. Otherwise, copy the draft's `data.reviewId`
   into the request body. If you cannot read
   the referenced Configuration, OCC omits `configuration.values`,
   `configuration.secretBindings`, `resolvedConfiguration.native` and the review ID.
   It also hides the resolved Harness settings.

   ```http
   POST /namespaces/:namespaceId/agents/:agentId/deploy
   Content-Type: application/json

   {"expectedReviewId":"<draft-review-id>"}
   ```

   If OCC reports a stale review, repeat the comparison. Omitting
   `expectedReviewId` skips the comparison. On `202`, save `data.id` and
   [check deployment status](../../reference/agents.md#deployment-status).

## Choose a Harness destination

Open **Harness destination** to omit, retain or enter a provider override.
**Use Installation default** sends no override. The [effective default](../../reference/drivers/kubernetes-compute/model-provider.md)
depends on the Harness and key. For example, Dedicated OpenClaw with a managed
static OpenAI Source reads the Agent Configuration.

Select **Deploy new version**. If admission refuses the request, correct the
settings or Source permissions and retry. Check the admitted revision for
the resolved destination.

To supply a new override with the CLI, create `harness-overrides.json`.
Enter the provider’s HTTPS base URL. For example, if Codex should send
`POST /team/ai/responses`, use `/team/ai` as the base path.

```json
{
  "modelProvider": {
    "protocol": "openai-responses",
    "baseUrl": "https://evaluation.example.com/team/ai"
  }
}
```

Choose one deployment command. Each accepted request creates a new version.

To deploy with the override file, run the following command.

```sh
occ agent deploy "$AGENT_ID" --harness-overrides harness-overrides.json --output json
```

To retain the requested overrides from an earlier Agent revision, use its ID.

```sh
occ agent deploy "$AGENT_ID" --retain-harness-overrides '<revision-id>' --output json
```

The flags are mutually exclusive. With neither flag, the CLI sends no override.
If OCC cannot read the revision's saved settings, the CLI uses the overrides
in the revision list. If the revision predates saved overrides, the CLI uses
current Installation defaults. In both cases, keep stderr writable. The CLI
must print a notice before it submits the deployment. See
[provider overrides](../../reference/drivers/kubernetes-compute/model-provider.md#deployment-overrides)
for authentication and network limits.

To opt in to [development mode](../../reference/agents/deployment.md#development-mode),
pass `--development` for each new deployment. Retaining Harness overrides
does not retain this choice. If the first deployment used `--development`,
include it on receipt recovery.

For `deploy-first`, use the same `--harness-overrides` file on
`recover-first-deployment`. Normalized overrides are part of the intent identity;
a changed endpoint cannot recover or reuse a receipt for another destination.

## Guarded first deployment and receipt recovery

To deploy a saved Agent only at its reviewed Configuration ID and generation, use:

```sh
occ --namespace NAMESPACE_ID agent deploy-first AGENT_ID \
  --configuration CONFIGURATION_ID --generation 1 --key review-1
```

Use the Configuration ID and generation you reviewed; `1` above is an example.
The key must start with a letter or digit and contain 1–128 ASCII letters, digits, `.`,
`_`, `~`, or `-`. Write the generation as decimal digits from `1` through
`9007199254740991`, without leading zeros.
Keep the nonsecret key with those values, the Namespace and Agent IDs, and the
caller identity. Fresh admission requires an active, stopped Agent with no revision history
and the same saved Configuration binding and generation. The
[deployment reference](../../reference/agents/deployment.md#guarded-first-deployment)
defines permissions and receipt behavior.

If the reply is lost or its outcome is uncertain, recover with the same caller and
all the original values. Do not substitute the Agent's current Configuration or a
new key:

```sh
occ --namespace NAMESPACE_ID agent recover-first-deployment AGENT_ID \
  --configuration CONFIGURATION_ID --generation 1 --key review-1
```

If `deploy-first` loses its reply, receives an invalid or mismatched receipt, or
receives HTTP `408` or `5xx`, the CLI keeps the original error and prints a
read-only recovery command to stderr.
It preserves the connection options and original request values; it sends no
automatic request. Use the same caller: the printed service-key file path must
still identify that caller. Completed `3xx` and other `4xx` responses omit this
uncertainty hint; follow the reported refusal or redirect guidance. A definite
network dial failure also omits the hint because no request reached the server.

A matching receipt identifies the original Agent revision. Check that revision's
deployment status as described above; a receipt proves admission, not workload
readiness. Recovery does not start or repeat deployment work and still works after
a later deployment, a change to the Agent's Configuration, or the start of Agent deletion.

A missing receipt (`null`) does not prove that an in-flight request failed. Do not
resend, change the key, or use ordinary `deploy` to resolve that uncertainty. Repeat
the read-only recovery with the original values and inspect deployment status when
a receipt becomes available.

After a first-deployment conflict, recover the original request before choosing a
new action:

- If the binding or generation changed, review the current Configuration and the
  Agent's binding before deciding whether to deploy it.
- If revision history exists, inspect it and the deployment status. Use ordinary
  `deploy` only when you deliberately want a later version.
- If the Agent is no longer stopped, inspect its deployment status before proceeding.

An empty revision list is not proof of failure: it can hide versions you lack
permission to read. Ask an administrator to inspect the result if receipt recovery
or status access is denied. See the [admission flow](../../flows/configuration-driver/persistence-and-revisions.md#guarded-first-admission)
for the concurrency and persistence boundaries.

<span id="inspect-an-earlier-revision" class="anchor-alias"></span>

## Inspect an earlier version

In the console, use **Viewing version** on the Agent page. **Selected for service**
marks the version selected by OCC. Choosing a version opens its read-only
snapshot. **Open draft** in the header, or **Draft** in the picker, opens the
current saved Configuration. **Deploy new version** uses those saved settings
and Agent plugin selections. Browsing an older version does not deploy it.

The **Deployment** tab contains the latest visible deployment activity, the
viewed version's deployment record, and **Run diagnostics for this version**.
Pending deployments, startup warnings, and incomplete cleanup also show a
message above the tabs. **Logs** retains the viewed version's runtime output.
**Workspace files** and **Access** apply to the whole Agent.

The [HTTP API](../../reference/api.md#agent-revisions) also lists and reads
Agent revisions; `occ agent revisions "$AGENT_ID"` lists them. Lists hold
summaries, newest first, 50 to a page (`limit` up to 100). Pass `meta.nextCursor`
as `cursor` for older versions. In the CLI, omit `--cursor` for the first page.
For older versions, pass the nonempty cursor from the previous page to `--cursor`.
In the console, **Load older versions** appends the next page to the picker.
Read a revision by ID for its saved settings. For versions that used the
retired `protected` mode, the upgrade removes those settings and keeps
[revision metadata](../../reference/agents.md#unreadable-saved-settings).
To run the Agent again, review the current draft and deploy a new version.
You can add [native Git](../../reference/sandbox-policies.md#source-backed-native-git)
to the same Agent.

The **Plugins** tab shows saved Agent selections in the draft and the selections
stored in a saved version. Save draft plugin policies before deploying;
editing Configuration JSON does not update these Agent-owned selections.

The public API has no rollback operation. To return to an earlier configuration,
restore the settings you need from your saved source file, using the older
version for comparison, then deploy. A Sandbox Driver can transform the
configuration before the version is stored, so avoid copying its snapshot
wholesale. The new deployment uses current permissions and dependencies; Secret
references do not restore earlier credential values. See the
[Agent revision contract](../../reference/agents/deployment.md#revisions-and-deployment)
for what it captures.

If a revision removes a model, a saved OpenClaw chat may still show it.
Run `/model default -s` in that chat to clear the saved selection. Even if
the reset names the Agent's default, a matching `channels.modelByChannel`
rule can select a different model. Check the rule and confirm which model
handled a harmless turn in the same chat before sending more work.
If you need the removed model, wait until it's available again.
