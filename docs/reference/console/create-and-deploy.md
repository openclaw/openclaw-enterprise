# Create and deploy Agents in the console

Create Agents and supported Dedicated runtimes with the
[platform console](../console.md). Kubernetes needs a
[ready Namespace and Secret storage](../../guides/deploy/production-agents.md#prepare-each-namespace)
to deploy; while it provisions, drafts needing no new Secret or sign-in still save, unless it
[adopts](../namespaces.md#lifecycle) an existing namespace. Creating tokens requires Secret creation permission. Provisioning grants accepted
Secret access. For a draft, an Installation administrator's console grants Agent key access; a
member's console opens the draft, and the member's deploy
[grants that access](../authorization/default-users.md#grant-an-agent-its-credentials-at-deployment). After deployment, [verify the same
Agent and version](../../guides/deploy/production-agents.md#verify-production-workloads).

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
block direct Secret-backed model and environment projection. An Installation that
lists only Embedded OpenClaw selects no Sandbox Driver, so Create Agent names that
as the reason Dedicated OpenClaw is disabled.

1. Sign in, select the intended Namespace, open **Agents**, and select
   **Create Agent**.
2. On **Basics**, **Start with default Preset** fills the form from `default-codex`.
   For another [Preset](../presets.md), choose it in **Preset**, fill its variables,
   and select **Use Preset**; **Create Agent** waits until then.
   Review defaults and choose the model credential.
3. Give the Agent a unique Namespace name. Choose **Provider** and **Harness**. OpenAI offers Dedicated **Codex** by default and **OpenClaw**; Anthropic requires Embedded **OpenClaw**. OpenClaw normally starts Embedded, which uses a Secret. For Source reuse, choose Dedicated under **Runtime details** when supported.
   Codex accepts an [OpenAI API key](https://platform.openai.com/api-keys), a PAT from [OpenAI admin](https://admin.openai.com/) → workspace → **Service accounts**, or [experimental ChatGPT OAuth](../../guides/deploy/credential-lifecycle.md#use-a-personal-codex-login). OpenClaw accepts provider API keys.
   When Source authentication is supported, use **Model credential** to select a saved Source, choose **Add new credential…** for an API key or PAT, or choose **Sign in with OAuth** for a new Codex login. Saved Sources must be readable, ready, in this Namespace, and match the API-key/PAT preset or built-in Codex OAuth consent. Template OAuth cannot authenticate a model. Saving requires exact Source `operate`; a new credential or sign-in creates a Source and saves a draft for later deployment. Changing provider or method clears the choice. Other supported configurations use the Namespace Secret picker.
   No model is preselected. Choose a starter model or **Enter model ID manually**. Returning to the list preserves listed models and other settings; reselect an unlisted ID.
4. Check Installation, credential, and runtime model support. Primary and
   fallback models must share a supported provider and Harness. Model changes keep
   unrelated JSON and authored `plugins.allow`/`plugins.deny`. **Configuration** → **Reset template** replaces them.
   If a malformed provider list, malformed Codex `plugins.allow`, or a number
   outside JavaScript's finite range blocks a JSON rewrite, the form keeps the draft
   and focuses **Configuration JSON**. Fix or remove the malformed field, or replace `1e400` with a finite value; retry.
   Provider lists take model objects with string `id` values in an array.
   `plugins.allow` takes a string array.
5. On **Repositories**, optionally select up to 16 approved repositories
   and set their [access levels](repository-access.md). Kubernetes supports Codex (Dedicated) and Embedded
   OpenClaw without a Sandbox Driver, not Dedicated OpenClaw. Use Codex for repositories
   with Slack. If they block **Create Agent**, the action row says so beside
   **Open Repositories**.

6. For Slack, select **Dedicated** execution and open the **Channels** Slack card.
   Each token menu offers readable Namespace Secrets and **Create new Secret...**.
   **Apply channel settings** stages settings and bindings. **Cancel** discards selections.
   Configuration stores settings and Secret bindings. The Agent stores plugin selections.
   After creation, you can supply Slack credentials on the Agent's **Credentials** tab.
   See [Gateway channel proxy](../../guides/deploy/channel-egress.md#select-an-agent-proxy).
7. Optionally edit **Plugins**, **Workspace files**, or **Configuration** (JSON or [Settings](../../guides/console/configuration-plugins-and-files.md#change-a-setting-in-the-settings-view)). Presets prefill
   overrides. Omitted files use OpenClaw defaults. Clear a field to submit an empty file.
   The browser submits LF newlines. [Limits](../agents.md#initial-contents-at-creation).
8. Select **Create Agent** to submit Configuration, Secret references,
   Agent inputs, repositories, and workspace files for supported Dedicated provisioning.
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

Navigation retains drafts and Preset variables and clears passwords.
**Cancel** and **Start over** confirm discarding edits. Saved resources
remain. Sign-out discards drafts. Reload asks first. See below
for rejected or uncertain writes.

For Codex plugins, open **Configure plugins**. With the
[OpenAI curated catalog](../drivers/plugin-bundled.md#selection-and-catalogs),
you can browse and select supported plugins without a discovery credential. Their
tool inventory and account access are unknown. For a hosted catalog, complete
Codex sign-in or [enroll a service account token](../../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source)
as a TokenService Source. **Previous page** and **Next page** fetch hosted pages.
**Search plugins** queries the catalog. **Filter configured plugins** filters saved selections locally.
Select a plugin to load tools, then **Add**. Use toggles and **Tool policy** for
overrides. **Configured plugins** includes selections from other pages. **Done** closes the modal;
**Create Agent** saves changes.

Hosted [discovery](../../flows/agent-plugins.md#credential-scoped-discovery) requires
`credential_source:operate` on the selected Source. The server resolves the
credential through TokenService. Credential, provider, and Harness changes clear results. **Plugin
selections JSON** preserves selections separately from Configuration. Check permissions
or outbound access on failure, then retry. Editing follows installation capabilities
and the [policy contract](../agent-plugins.md); browsing proves no runtime permission.

The Console submits a new static [Credential Source](../credential-sources.md) directly
to the selected TokenService through OCC. Creating it requires CredentialSource `create`;
binding it requires `operate`. Source reads return metadata, not the credential value.
Guided provisioning does not accept managed Sources or direct Template-associated `agent.credentialSources` (including from a Preset), so those choices save an ordinary draft (`POST /agents`) for later deployment; see [Direct API credentials](../../guides/console/channels-and-credentials.md#direct-api-credentials).
For Secret-backed authentication, each Secret menu disables a readable Secret if the caller
lacks Secret `operate`. A new Secret has no `operate` grant, so a Preset's **Create new Secret**
is disabled when that access is denied. Credential values stay out of Configuration JSON,
Agent responses, and browser storage.

Presets preselect their authentication method or retain saved bindings.
Method-only Presets require a model Secret. Bound API-key and Service Accounts
Presets fix the provider, including JSON edits; saved service account tokens also fix Codex.
OpenClaw Presets retain their configured Harness independently of execution mode.
Without model runtime policy, Presets keep the default Harness.
Mode changes preserve provider transport settings.
Operator-managed credentials fix OpenClaw across provider changes. Where the Compute Driver
does not supply them (Kubernetes Compute), the form refuses the Preset when it opens and names
what an administrator changes. Start with
`default-codex` to change these choices, or edit authentication later in **Credentials**.

Provider changes reset Harness, credential, and model; authentication changes
reset credential/model. Selecting OpenClaw clears an unsaved PAT and model and
selects API-key auth; JSON edits preserve their explicit model. API-key Harness
changes preserve both. Credential edits preserve the selected model.
The starter list proves neither runtime compatibility nor provider acceptance.

Optional model discovery requires Namespace Agent `create`, sends credentials
upstream without saving them, and lists Codex models for `codex_pat`.

Model discovery uses the API's unrestricted control-plane egress. Verify API Pod
DNS and HTTPS connectivity to the selected provider. Harness networking remains
subject to its separate Sandbox policy.

Failures distinguish credential/model-list rejection, rate limits, connectivity,
and invalid responses. Errors include request IDs, never upstream response bodies.
Listing rejection does not prove model execution is denied; manual entry remains
available.

Managed keys require a Secret Driver and compatible Compute. Kubernetes supports
both providers; Docker development
has no managed Secret storage or model-key delivery. Saving a key does not prove
provider acceptance or runtime readiness. See
[harness authentication](../agents.md#harness-authentication).

Successful draft saves retain IDs and freeze inputs, including authentication.
Correct names or permissions, then retry failed resources.
If a legacy model Secret grant fails after Agent creation,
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

**Retry provisioning request** targets the accepted job, or resends the same
request ID and Secret references if admission was unconfirmed. An invalid Agent
or version ID, or a changed or missing known version, leaves **Outcome unknown**
without a recovery link. If retry is refused during recovery, **Create Agent**
resends the original request. A refused retry of a confirmed failure names the
reason when available; **Create Agent** then starts a new request. Saved
Secrets are reused, never deleted automatically. After a lost Secret save, check
existing Namespace Secrets before starting again.
If Source creation is uncertain, open **Credentials** and refresh Credential Sources. If absent, ask the owner to inspect custody before retrying.
The Console clears the entered key and does not repeat the write automatically. If a later
Agent save fails after Source creation succeeds, retry in the same form to reuse that Source.
See the [provisioning flow](../../flows/agent-provisioning.md) for Secret-backed provisioning.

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
starting again.

Repository discovery, default and custom access levels, policy checks, and save
recovery are in [Choose repository access in the console](repository-access.md).

If a password Preset's model Secret name already exists, the form offers
**Choose existing Secret** or **Use another Secret name** under **Model provider**.
The notice names the attempted collision. Name edits and new attempts clear old
feedback, preserving an edited alternate. Credential changes clear
recovery; switching back does not restore it. Select a readable Secret deliberately,
or enter a valid **New Secret name** and select **Create Agent** again. Other draft fields stay unchanged. Selecting an existing
Secret clears the entered key and uses metadata only; it does not read or replace
the stored value. An Agent-name conflict still requires a different Agent name.
An uncertain Secret write does not enable this recovery or another create attempt.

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

Open **Open draft** and select **Deploy new version** after storing
credentials, saving channel Credential Source bindings, and selecting harness authentication.
To change plugins, edit **Plugins**, select **Save plugin selections**, then
deploy. Deployment uses saved Configuration, plugins, and [Gateway managed mode](../agent-native-admin.md#gateway-managed-mode); it does
not redeploy or roll back viewed snapshots. Each accepted deployment creates a new
Agent revision, even when the Configuration generation is unchanged. Earlier versions
retain their snapshots; see the
[Plugins tab guide](../../guides/console/configuration-plugins-and-files.md#plugins-tab).

The console rereads Agent and Configuration before admission. Refresh if
generation, association, authentication, plugins, or managed mode changed since loading.
These reads are not atomic with admission.
Teams-enabled drafts cannot deploy through this console path because Teams credential
readiness is not exposed; use the operator deployment workflow for those Agents.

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
