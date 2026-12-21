# Create and deploy Agents in the console

Create Agents and supported Dedicated runtimes with the [platform console](../console.md). Model and Channel credentials are reusable Credential Sources. Enrollment requires Source `create`; binding requires exact Source `operate`. Deployment admission delegates exact Agent access with supported native IAM. Existing managed Proxy profiles retain their explicit Agent grant workflow. Kubernetes also needs a [ready Namespace](../../guides/deploy/production-agents.md#prepare-each-namespace). After deployment, [verify the same Agent and version](../../guides/deploy/production-agents.md#verify-production-workloads).

## Create an Agent

Starters enable native Control UI at `http://127.0.0.1:18789` and
`http://localhost:18789`. Compute renders gateway authentication from Installation
trust; starters supply no token and reference only the generated
`OPENCLAW_GATEWAY_PASSWORD`. Do not expose the gateway publicly.
Select **Enable browser chat** (initially unchecked) after
[installation setup](../../guides/deploy/native-admin.md), for ordinary creation
or supported guided provisioning. After deployment, `operate` permits **Open chat**;
`administer` permits **Open Agent UI**.
See [creation-time preparation](../agent-native-admin.md#enable-during-creation)
for the exact Agent HTTPS origin, trusted-proxy settings, and refused conflicts.

Experimental Dedicated OpenClaw requires [native worker support](../harness-execution.md#native-worker-support)
and full-facet Sandbox provisioning. The pinned runtime enables it. Compute
initializes private workspace files before Sandbox handoff; the Harness verifies
their completion marker. [Sandbox limits](../../flows/openshell-sandbox-provisioning.md#3-validate-and-serialize-the-sandbox)
block unsupported direct model and environment projection. An Installation that
lists only Embedded OpenClaw selects no Sandbox Driver, so Create Agent names that
as the reason Dedicated OpenClaw is disabled.

1. Sign in, select the Namespace, then choose **Agents** → **Create Agent**.
2. On **Basics**, choose **Start with default Preset** (`default-codex`) or select a [Preset](../presets.md).
   If **Use Preset** appears, fill any variables and select it. Each tab names the applied Preset.
   To keep your edits, reselect it or choose **No Preset** if none is in use.
   Apply or discard pending Preset changes before adding a model credential.
3. Name the Agent uniquely in its Namespace. Choose **Provider** and **Harness**. OpenAI offers Dedicated **Codex** (default) or **OpenClaw** (initially Embedded). Anthropic uses Embedded **OpenClaw**. Some installations also offer Dedicated [**Pi (Experimental)**](../dedicated-pi-harness.md#select-pi-in-the-console).
   Codex accepts an [OpenAI API key](https://platform.openai.com/api-keys), a PAT from [OpenAI admin](https://admin.openai.com/) → workspace → **Service accounts**, or [experimental ChatGPT OAuth](../../guides/deploy/credential-lifecycle.md#use-a-personal-codex-login). OpenClaw accepts provider API keys.
   Under **Model credential**, choose a ready Namespace Source (listing requires `read`), **Add new credential…** (API key or PAT), or **Sign in with OAuth** (Codex). For a new Source, review the preset, enter name and value, then select **Create Source**. **Cancel** keeps your selection.

   For [managed Strands Box](../drivers/strands-box.md#use-a-managed-openai-source), use Dedicated Codex with a ready static OpenAI preset Source and no Connection Template. Leave **Gateway channel proxy** unset. In **Configure plugins**, use **More actions → Remove** for each Agent plugin, even if disabled. You can reuse the saved Source after correcting the form.

   Other managed Credential Proxies accept matching model presets or supported Codex sign-in. The older interceptor accepts a plain API key Source. Direct Codex supports static API keys and imported `codex-pat` Sources. Where direct delivery is enabled, Embedded accepts only static Sources, including static Template Sources.

   On OpenShell, Installation administrators can **Add model provider** on **Basics**. For a [saved provider](../drivers/kubernetes-compute/model-provider.md#saved-model-providers), choose a Dedicated Harness and a matching key, OAuth account or Google workload identity. Switching credentials refreshes discovery if enabled. Choose another **Default** before removing one.

   For [Vertex AI](../drivers/kubernetes-compute/model-provider.md#vertex-ai-with-openai-chat-completions), keep the full model ID that the endpoint expects.

   No matches? Check the credential and provider list. On outage, **Retry model discovery**, enter IDs for **All discovered models**, or use the configured **Specific models**. On denial, check access or switch credentials.

   Built-in providers have no default. Choose a starter model, **Enter model ID manually** or **Choose multiple models**. Returning to the starter list clears unlisted IDs.

4. Check that the models share a provider and Harness. [Session choices](../harness-execution.md#native-runtime-selection) do not trigger automatic fallback. Model changes keep
   unrelated JSON and authored `plugins.allow`/`plugins.deny`. **Configuration** → **Reset template** replaces them.
   If a malformed provider list, malformed Codex `plugins.allow`, or a number
   outside JavaScript's finite range blocks a JSON rewrite, the form keeps the draft
   and focuses **Configuration JSON**. Fix or remove the malformed field, or replace `1e400` with a finite value; retry.
   Provider lists take model objects with string `id` values in an array.
   `plugins.allow` takes a string array.
5. **Repositories** (optional). [Set access](repository-access.md) for up to
   16 approved repositories. Select **Open Repositories** if shown.
   Without a Sandbox, the Kubernetes [GitHub App broker](../repository-credentials/prepared-native-git.md)
   requires **Dedicated Codex**. Supported Sandboxes allow Dedicated Codex
   (use for Slack) or managed OpenShell’s Dedicated OpenClaw.

   Use **Save Agent draft** in step 8 for repositories selected through
   Console-managed or **Per-repository access**, or after checking
   **Assign this account…** (administrators). Deploy separately.

6. For Slack, select **Dedicated** and open **Channels**. Select or create a
   static Credential Source for each token. **Apply channel settings** keeps
   other Gateway bindings. **Cancel** discards selections but keeps new Sources.
   To change tokens later, open the Agent's **Credentials** tab.
   See [Gateway channel proxy](../../guides/deploy/channel-egress.md#select-an-agent-proxy).
7. Optionally edit **Plugins**, **Workspace files**, or **Configuration** (JSON or [Settings](../../guides/console/configuration-plugins-and-files.md#change-a-setting-in-the-settings-view)). Presets prefill
   overrides. Omitted files use OpenClaw defaults. Clear a field to submit an empty file.
   The browser submits LF newlines. See [initial contents](../agents.md#initial-contents-at-creation) for limits.
8. If creation deploys the Agent, **Development mode** starts off. Select it for
   [test deployments](../agents/deployment.md#development-mode) that run Embedded,
   run without a Sandbox, or let the Agent, Harness or tools read credentials.
   If creation saves a stopped draft, make this choice when you deploy.
9. Select **Create Agent**.
   A field to correct selects its tab.
   Create opens the first revision's **Deployment** tab for progress and recovery as soon as
   it can read the deployment. If Create sees job success first, it opens **Configuration**.
   If a newer deployment takes over while Create is open, Create offers no retry or link.
   For a failure on Create, follow the linked version's recovery guidance. After a Stop,
   deploy again when ready.
   Ordinary creation saves Configuration first and opens a draft on **Open draft**,
   without a workload. After deployment, use the
   [workspace editor](../console.md#edit-workspace-files). Pending inputs have no
   update API; see [workspace recovery](../../guides/topics/workspace-files.md#set-files-when-creating-an-agent).

Navigation retains drafts and noncredential Preset variables. Typed credential values are not retained.
**Cancel** and **Start over** confirm discarding edits. Saved resources
remain. Sign-out discards drafts. Reload asks first. See below
for rejected or uncertain writes.

Open **Configure plugins**. OpenClaw discovery uses no model credential.
For [hosted Codex discovery](../drivers/codex-plugin.md#configuration), sign in with ChatGPT or
[enroll a service account token](../../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source).
Search the catalog or filter saved selections locally. Select a plugin to load
tools, then **Add**. Adjust toggles and **Tool policy** across pages. **Done**
closes the dialog. **Create Agent** saves changes.

Hosted [discovery](../../flows/agent-plugins.md#credential-scoped-discovery) requires
`credential_source:operate` on the selected Source. The server resolves the
credential through TokenService. Credential, provider, and Harness changes clear results. **Plugin
selections JSON** preserves selections separately from Configuration. Check permissions
or outbound access on failure, then retry. Editing follows installation capabilities
and the [policy contract](../agent-plugins.md); browsing proves no runtime permission.

OCC stores a new [Credential Source](../credential-sources.md) through the selected
TokenService. You need `create` to enroll it and `operate` to bind it. Reads return metadata only.

Dedicated setup can use a Source selected under **Model credential** or supplied by a Preset,
including through a Preset variable, for guided provisioning. Selecting a Plugin account or adding
a [direct API credential](../../guides/console/channels-and-credentials.md#direct-api-credentials)
saves a draft for separate deployment. See also
[Gateway bindings](../../guides/console/channels-and-credentials.md#gateway-configuration-credential-bindings).

For a method-only Preset, choose the credential in the form. A bound API key
fixes the provider, even in JSON edits. A bound `codex_pat` requires Codex.
A Preset bound to a ServiceAccount also fixes the provider.
OpenClaw Presets retain their configured Harness independently of execution mode.
Without model runtime policy, Presets keep the default Harness.
Mode changes preserve provider transport settings.
Operator-managed credentials fix OpenClaw across provider changes. Where the Compute Driver
does not supply them (Kubernetes Compute), the form refuses the Preset when it opens and names
what an administrator changes. Start with
`default-codex` to change these choices, or edit authentication later in **Credentials**.

Changing providers resets Harness, credential and model. Authentication changes
reset credential and model. Switching to OpenClaw replaces PAT authentication
with API-key authentication and clears the model unless JSON specifies it.
API-key Harness switches preserve both. Starter models do not guarantee compatibility.

Discovery requires Namespace Agent `create` and, for saved keys, Source `operate`.
For built-ins, the [API](../api.md#post-namespacesnamespaceidagentsmodels)
uses the supplied credential without saving it and lists Codex models for
`codex_pat`. Check DNS and HTTPS access from the API Pod, not the Harness Sandbox.

Errors distinguish rejection, throttling, connectivity and invalid responses.
They include request IDs, never upstream bodies.

Model Sources require a selected TokenService and a compatible delivery profile. Saving a Source does not prove provider acceptance or runtime readiness. See
[harness authentication](../agents.md#harness-authentication).

Successful draft saves retain IDs and freeze inputs, including authentication.
Correct names or permissions, then retry failed resources.
If an explicit managed model Source grant fails after Agent creation,
select **Retry credential access** or ask an administrator to check its grants.
The same action is safe if the Console saved the Agent but could not confirm its service
principal. It checks the saved Agent before granting access, without creating another Agent.
A member gets no retry; the member's deploy writes the grants. If your permissions could not be checked,
select **Retry permission check**.
If the configuration check times out, your entries stay in the form. Select
**Create Agent** again to repeat the check and continue.
If a create response is missing or identifies a different resource, the write may still
have succeeded. Check the displayed IDs and the Agents list before starting again.

If the Console cannot confirm a ChatGPT OAuth sign-in started, it blocks another
start in that form. Without the session reference it cannot poll or cancel the
attempt. Follow [interrupted sign-in recovery](../../guides/deploy/credential-lifecycle.md#recover-an-interrupted-codex-sign-in).

Only the account that started provisioning can check or retry the job.
It still needs the required permissions. If the outcome is uncertain,
check with the Namespace administrator before resubmitting.

After Agent deletion finishes, retrying the job returns 404. Resubmitting
the create request in the same Namespace with the same request ID can start
a new job. The original account gets the old status URL. Another account
gets a different URL.

**Retry provisioning request** targets the accepted job, or resends the same
request ID and Source references if admission was unconfirmed. An invalid Agent
or version ID, or a changed or missing known version, leaves **Outcome unknown**
without a recovery link. If retry is refused during recovery, **Create Agent**
resends the original request. A refused retry of a confirmed failure names the
reason when available; **Create Agent** then starts a new request. Saved Credential Sources are reused and are not deleted automatically.
If Source creation is uncertain, open **Credentials** and refresh Credential Sources. If absent, ask the owner to inspect custody before retrying.
The Console clears the entered key and does not repeat the write automatically. If a later
Agent save fails after Source creation succeeds, retry in the same form to reuse that Source.
See the [provisioning flow](../../flows/agent-provisioning.md).

If the first deployment fails with valid Agent and version IDs, follow the linked
version's recovery guidance even without an error message. A stopped or superseded
deployment follows the separate guidance above.
After a Stop, including `PROVISIONING_CANCELLED` before deployment, open the
Agent and deploy when ready.

After an ordinary Agent refusal, correct editable fields or check the named
permission. If access changes, select **Create Agent** in this draft to reuse
the Configuration without repository setup. **Cancel** warns that the
Configuration stays saved. A fresh draft can save another.

An unknown Agent response may mean a successful save; the form hides rejection
actions. Check the **Agents** list and any displayed Configuration ID's
[exact Configuration](../configuration.md#create-read-update-and-delete) before
starting again. For [initial workspace files](../agents/workspace-files.md#initial-contents-at-creation),
check the original submission too.

Repository discovery, default and custom access levels, policy checks, and save
recovery are in [Choose repository access in the console](repository-access.md).

## Use repositories and Slack on the same Agent

Combine approved repositories and Slack on one Codex Dedicated Agent with
[the same-Agent sequence](repository-access.md#use-repositories-and-slack-on-the-same-agent).

## Initial runtime credentials

Select model authentication and bind Slack tokens as Credential Sources. When
Compute requires them, OCC creates missing transport credentials before saving the first
version; supported Dedicated provisioning does so during creation.
Neither path creates the selected `harnessAuth` model credential or channel tokens.

Kubernetes generates an app-server token and local gateway password, never
returned by the API; gateway authentication is trusted-proxy only. Generation
checks for Agent runtime Deployments to prevent changes after startup.

The credential API retains `GET` and initial `POST {}` on
`/namespaces/:namespaceId/agents/:agentId/runtime-credentials` for API clients.
Reading requires exact Agent `read`; generation also requires `operate`.
Deploying requires `deploy`. Status reports transport storage only. The browser
receives no generated values. Audit records contain the actor, target, action,
and outcome, never credential bytes.

Generation creates missing whole Secrets before any AgentRevision. It never
rotates existing values and reuses complete, owned groups on retry. Secret
names, shapes, password projection, and delivery per execution mode are in
[Kubernetes runtime credentials](../drivers/kubernetes-compute/storage-and-credentials.md#runtime-credentials).
Unexpected keys, foreign ownership, or malformed values cause a conflict. Failed generation creates no Agent revision;
retries reread status. After a lost deployment reply, read version
history. Created Secrets remain after later storage or audit failure. Missing
credentials after an earlier Agent revision require investigation, not regeneration.

On the **Credentials** tab, Slack fields select ready static Credential Sources.
[Channel credentials](../../guides/console/channels-and-credentials.md#channel-credentials)
lists the save requirements. Saving writes canonical Source references in Configuration
`secretBindings` and preserves unchanged bindings. Deploy admission delegates exact Source use
to the Agent service principal. The browser never reads saved values. A saved binding does not
prove provider acceptance, runtime readiness, or a channel connection.

<span id="deploy-a-saved-draft"></span>

<a id="deploy-a-new-revision" class="anchor-alias"></a>

## Deploy a new version

Select **Open draft**. Save credentials, channel bindings and Harness authentication.
Before replacing a revision that uses Credential Proxy for inference, [stop the Agent](../agents/deployment.md#stop-and-resume).
For a test deployment that needs [development mode](../agents/deployment.md#development-mode),
select **Development mode** each time. Then select **Deploy new version**.
The saved version shows your choice. A Preset or previous version cannot select it for you.
To change plugins, edit **Plugins**, select **Save plugin selections**, then
deploy. Deployment uses saved Configuration, plugins, and [Gateway managed mode](../agent-native-admin.md#gateway-managed-mode); it does
not redeploy or roll back viewed snapshots. Each accepted deployment creates a new
Agent revision, even when the Configuration generation is unchanged. Earlier versions
retain their snapshots; see the
[Plugins tab guide](../../guides/console/configuration-plugins-and-files.md#plugins-tab).

The console rereads Agent and Configuration before admission. Refresh if
generation, association, authentication, plugins, or managed mode changed since loading.
These reads are not atomic with admission.
Teams drafts require the app-password Credential Source binding and operator-configured
public callback routing and proxy egress. See [Teams setup](../../guides/integrations/teams.md).

A refused deployment creates no Agent revision. The console shows any reason
the API names, such as a Configuration setting Compute cannot serve or a grant the
Agent's service principal lacks. Your own denial and unexplained conflicts keep
the console's guidance.

After a lost response, inspect **Versions** before retrying; the console does not
repeat uncertain requests. **Deployment activity** follows the latest visible
deployment; use the
[deployment status API](../agents.md#deployment-status) for a specific Agent revision.
Missing startup evidence leaves the cause unspecified. Stored evidence and
[on-demand diagnostics](../../guides/console/agent-details.md#browse-versions-or-create-a-new-version)
(Slack configuration, authentication, and connectivity when supported) do not
prove serving or a model response. Give your operator Namespace ID, Agent ID, and the full Agent revision ID from the URL's
`revision` query parameter. Ask them to
[verify that exact workload and get a real model response](../../guides/deploy/production-agents.md#verify-production-workloads).
Do not create another Agent to verify this one.
