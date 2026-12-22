# Inspect model configuration and save a Credential Source

Open **Pages/Create Agent → Create a model credential in a dialog**. The
**Create Credential Source** dialog opens with **OpenAI API key** selected.
Enter a dummy key and press Escape. Check that focus returns to
**Model credential** and **Research model** is still selected.

Choose **Add new credential…** again. Check that the value is empty. Enter
a Source name and dummy key, then select **Create Source**. Check that the
dialog closes and the form selects the new Source. The Agent name and model
stay the same. The request log shows one simulated `POST …/credential-sources`.
The Source remains available even if you cancel the Agent draft.

In **Codex with model Credential Source**, the form already selects a new
Source. Save the Agent and check that it uses the returned Source ID without
submitting the credential a second time.

Also inspect these changed states.

- **Dedicated model delivery unavailable** explains why you cannot add a key.
  Select **Service Accounts** and confirm that the form also keeps the token
  field hidden.
- **Credential Source creation denied** shows a simulated permission refusal.
- **Credential Source outcome unknown** shows a simulated TokenService outage and clears the entered key.
- **Credential Source creation pending** shows the submitting state while the request waits.

Open **Pages/Create Agent → Embedded OpenClaw with a Credential Source**. Select the saved
static Template Source, then select **Add new credential…** and enter a dummy key. Check the
notice that Embedded is a testing mode and that the Gateway and its tools can read and use
the key directly. Select **Create Source**, save the draft and inspect its **Credentials**
tab. Updating the Source requires a managed redeploy. This story does not deploy the Agent.
**Embedded Preset with a saved Credential Source** shows the same notice when a Preset
fixes the Source.

**Pages/Settings → Shared model provider** remains a read-only view of Installation
startup configuration; Source creation does not change that configuration.

## Reuse an Installation provider

In **Pages/Model providers → Agent Creator**, visit **Agents** and return
through **Model providers**. Engineering lists **Research inference** with
all discovered models and preferred `qwen3-8b`. **Team gateway** shows
specific models **Filtered by credential**. Neither **Add model provider**
nor **Edit** appears. Switch to Research, where the member lacks Agent
creation permission. The list disappears. Return to Engineering to restore
it. In **Creator Unavailable**, retry to load providers.

In **Pages/Model providers → Administrator**, edit **Team gateway**.
Check the POST to `10.42.0.12:8443` and Dedicated OpenClaw for Chat Completions.
Cancel. In **Add model provider**, enter a name and
`https://models.example.com/team/ai/`. For **OpenAI Responses**, expect
`POST https://models.example.com/team/ai/responses`. Choose **Create connection template**.
Verify the host, port 443 and POST path. Save the Template.
Under **Specific models**, enter a default model ID and save.
Reopen and switch to **OpenAI Chat Completions**.
`/team/ai/chat/completions` no longer matches the Template. Cancel.

Choose **Add model provider → Presets → Google Vertex AI**. Enter `demo-project`
and select **Apply preset**. Check the global Chat Completions POST and starter
model without discovery. Cancel.

Edit **Research inference**. Check both templates, save and reopen. Both
stay checked. Clear both. The form prevents saving.

In **Pages/Create Agent → Saved provider with a key and an account**, switch
**Model credential** from **Research key · 32B only** to **Research account**.
Three models replace one. Choose **Add new credential…**, **Research sign-in**
and **Research client**. Cancel before sign-in.
**Connect model account denied** blocks sign-in with a permission error.
In **Pages/Agent detail → Change provider authentication**, replace the draft
key with **Research account**.

In **Pages/Credentials**, check these scenarios:

- **Create Google workload identity template**: save POST and PUT on one
  destination. Reopen to verify both methods without a client or service account.
- **OpenShell TokenService enrollment**: the picker offers **Research inference API**
  but not **Vertex AI**.
- **Google workload identity**: create **Research Vertex** with
  `vertex@example.iam.gserviceaccount.com`, without a key.

In **Pages/Create Agent**, check these scenarios:

- **Register a Google service account**: under **Model credential**, choose
  **Add new credential… → Vertex AI · Google workload identity**. Enter
  `denied@example.iam.gserviceaccount.com` and select **Create Source**.
  Check that the form reports the simulated issuance failure. Without reloading,
  switch to `vertex@example.iam.gserviceaccount.com` and select **Create Source**.
  Check that the draft selects the new Source.
- **Vertex AI with Google workload identity**: as a member, switch from
  **Vertex account** to **Research Vertex**. Select **Gemini Flash**.
  **Add new credential…** offers OAuth, not service account registration.
- **Proxy without saved model providers**: **Research shared** and
  **Add model provider** are unavailable. Built-in **OpenAI** still accepts
  **Research model** as its API key.
- **Add a model provider in Create Agent**: register a Chat Completions endpoint,
  matching template and **All discovered models**. Saving selects the provider
  without changing the Agent name. Choose **Team inference key** and a discovered model.
- **Retry loading model provider templates**: retry the failed read to open the editor.
- **Create Saved Provider**: select **Research inference**, a Namespace key,
  then OpenClaw instead of Codex. Make **qwen3-coder** the default. Both models
  stay checked. Switch to **Team gateway**. Both providers use port 8443, but only
  **Research inference** uses Responses. Only OpenClaw remains available and the
  previous key clears. Check the Template under **Add new credential…**, then cancel.
- **Create Saved Provider Missing Key** offers credential creation.
- **Create Multiple Models**: arrow keys move between checked models.
  Change the default before removing it. Verify selections under **Configuration**.
- **Create Built In Models**: check a second model, then **Use only the default model**
  to restore single selection.

## Import a template from JSON

Open **Pages/Credentials → Manual OAuth template**. The form opens blank.
Choose **Import JSON** beside **Template name**. Cancel the import and check
that the form keeps your edits. Plugin examples are available from the
Agent editor when configuring the corresponding plugin.

Open **Import template JSON**. Remove the last brace and select **Use JSON**.
Check the error and restore the brace. Select **Use JSON** again and inspect
the Reports settings. Cancel and confirm the list stays empty. Repeat with a
sample JSON file that contains no credentials.

Open **Import a shared MCP template** and choose **Use JSON**. Check that
both server URLs and the warning about the full token are visible. Clear
`reports.write` and `tickets.write`, then choose **Create template**.
Edit **Team operations** and verify that each server still lists `read`.
This preview simulates OAuth discovery and storage.

Open **Import Google Workspace**. Choose the
[Google Workspace example](../../apps/controller/plugins/oce-google-workspace/ai.openclaw.oce/connection-templates/google-workspace.json)
and select **Use JSON**. Check that all three servers and six scopes are selected.
Clear the Gmail server. Under Drive, clear `drive` and keep `drive.readonly`.
Check that **Selected scopes** shows the full URLs for `drive.readonly`
and both Calendar scopes. Choose **Create template**. Reopen it and check that only `drive.readonly`
and both Calendar scopes are selected. Storybook simulates discovery and saving.

Open **Edit Google Workspace servers and scopes**. Leave only `gmail.modify`
under Gmail and `drive.readonly` under Drive. Clear the Calendar server.
Choose **Save new version** and reopen **Team Workspace**. Check that the two
scopes are still selected and that the other options remain available.
Clear the Drive server and save again. Choose **Add MCP servers** on
**Team Workspace**. Only Gmail and `gmail.modify` should be selected.
Expand **OAuth settings**. Check that `hd` still has the value `example.com`.

Open **Google Workspace scopes**. Check that the Credential Source form lists
six selected scopes and the three servers that can receive the same token.
Choose **Unselect all**. Check that the server list is empty and **Continue to
sign in** is disabled. Select only `drive.readonly`. Check that only Drive
appears and you can continue. Choose **Select all** to restore all three
servers. Stop before sign-in.

Open **Shared MCP scope**. In this simulation, Gmail and Drive both advertise
`userinfo.email`. Check that one checkbox lists both server URLs. Choose
**Unselect all**, then select only `userinfo.email`. Check that the recipient
list shows only Gmail and Drive and that **Continue to sign in** becomes
available. Stop before sign-in.

## Limit OAuth methods

Open **Pages/Credentials → Manual OAuth template**. Under **API destinations**,
enter `graph.microsoft.com` and `/v1.0/me/events`. Check that the hint explains
what happens when all methods are unchecked. Select **GET** for calendar reads.
Select **POST** to allow event creation too. Clear **POST** to return to GET only.

## Choose manual OAuth scopes

Open **Pages/Credentials → Manual OAuth requested scopes**. Enter two scopes
in **Requested scopes**. Switch **Scope selection** to **Choose when connecting**.
Check that the field disappears and the hint explains provider defaults.
Switch back to **Use fixed scopes** and check that both entries remain.
Change **OAuth configuration** to MCP discovery. Check that the editor now
shows **OAuth scope limit** and **Allowed OAuth scopes**.

## Register a client from a saved template

Open **Pages/Credentials → Connection templates**. Choose **Register client**
on the Support MCP row. Check the issuer, token URL and callback. Cancel and
check that focus returns to the same button. Repeat at phone width.
Open registration on the existing Google OAuth Template. Check the issuer, token URL
and setup instructions. Cancel, save the template and reopen registration.
The form now shows the callback URL.
Reporting API uses static credentials and has no registration action.

## Discover, create, and reuse a Source

Open **Pages/Credentials → Credentials**. The **Credentials** inventory shows metadata for readable Sources.
Confirm that the inventory does not show credential values.
Check that **Support OAuth** shows **Reconnect required** and still offers **Disconnect**.
Open **Create Credential Source** with the keyboard. If you Tab to **Cancel** while templates load,
focus should stay on **Cancel** when the form appears. Press Enter to close the dialog.
If you leave focus on the heading, **Preset or Connection Template** should receive focus instead. The
Credentials browser test delays the response so it can check Cancel even when the
preview loads too quickly.

In **Create a Credential Source**, choose **OpenAI API key**, **Codex PAT**, **Static credential**,
or an approved static Connection Template. The static choices show **Source name** and
**Credential value**. Enter a dummy value and select **Create Source**. Confirm that the
Source appears in the inventory and its value is not returned. A saved provider
offers Sources that use its Template. Qualified Embedded OpenClaw can use a ready static Template Source;
the Gateway and its tools can use its key outside the Template routes.

Open **Create with Codex OAuth** and confirm that the static fields are absent and
**Sign in with OAuth** is available. Open **Create with an OAuth Template** and confirm
that **Credential Client** lists compatible Clients and **Continue to sign in** is available.
**OAuth Template without a compatible Client** cannot start consent. These stories simulate
the UI; they do not complete provider consent or establish custody.
**Created Source without exact read access** confirms creation without adding the Source to the readable inventory.
**Source created but inventory access denied** confirms creation, clears stale rows, and shows the denied Namespace read operation.

Open **Pages/Create Agent → Reuse an existing Credential Source**. Confirm the saved
Source is selected under **Model credential**, then select **Create Agent**. Check
that the draft uses the selected Source ID and the request log
contains no `POST …/credential-sources`. If the Source list fails, select **Retry Source list**
before choosing a Source. **Reuse a saved ChatGPT OAuth Source** selects a compatible
built-in OAuth Source in the same field without starting another sign-in. Open
**Components/Credentials → Replace an existing
Credential Source**, select **Save authentication source**, and check that the Agent
uses the replacement ID without another Source enrollment. Deployment is separate.
Open **Replace an Embedded OpenClaw Credential Source** and save the selected static Template
Source. Check the testing-mode notice and the updated draft. The simulated save does not deploy
the Agent or apply the updated key to its runtime.
**Select a first managed Source for Codex** shows the Stop requirement and the destination check that occurs at deployment.
Open **Components/Credentials → Codex PAT Source with a previous model provider override**.
The simulated draft has switched from an OpenAI Source to a Codex PAT Source. Expand
**Harness destination** if needed. Confirm that **Harness settings** selects
**Use Installation default**, the previous model provider override cannot be retained, and
**Override model provider** is unavailable. The Credentials guidance identifies the PAT Source's
fixed destination. This story does not deploy the draft.

Inspect these list and failure stories:

- **Pages/Credentials → No readable Credential Sources** shows an empty Source inventory.
- **Credential Sources loading** shows the pending Source request.
- **Pages/Create Agent → Existing Source list loading**, **Retry an unavailable Source list**,
  and **No eligible model Credential Source** show pending, retry, and missing-choice states.
- **Pages/Credentials → Credential Source inventory denied** and **Credential Source
  creation denied** show the applicable access failure.
- **Model Source creation when Templates are unavailable** keeps model Source creation
  available after Template discovery fails.
- **Credential Source create outcome unknown** clears the value and blocks another create.
  Close the dialog and select **Refresh** to find the Source saved by the simulated API.
- **Credential Source conflict outcome unknown** simulates a `409 RESOURCE_CONFLICT` response,
  clears the value, and blocks another create. Close the dialog and select **Refresh**. If the Source
  is absent, the guidance directs an operator to check the credential owner before another attempt.
  The preview cannot establish whether the owner holds the value.
- **Pages/Create Agent → Existing Source operate denied after Configuration save** reports
  the retained Configuration and the refused Agent create.
- **Components/Credentials → Credential Source replacement denied** leaves the saved Agent
  bound to its previous Source.
- **Model Source unavailable without an approved destination** preserves the current Source
  and disables replacement for a Configuration that cannot use the approved model preset.
- **Pages/Create Agent → Existing Source destination mismatch** refuses an incompatible
  **Configuration** tab route before saving Configuration or Agent state.

## Bind a Gateway Configuration credential

Open **Pages/Create Agent → Gateway Configuration credential binding**. Under **Configuration**, inspect `WEB_FETCH_TOKEN`, its ready static Source and the direct Gateway delivery notice. Apply Slack settings on **Channels**. Return to **Configuration** and confirm the same Source is selected. Reference `${WEB_FETCH_TOKEN}` in Configuration JSON, then save the draft. Open **Pages/Agent detail → Edit Gateway Configuration credential binding** to save and reopen a staged binding. Check **Gateway Source list refused** for a simulated list refusal. These previews do not check real Source authorization, delivery or deployment.

## Correct an edited model catalog

Open **Pages/Create Agent → Model choices before credential entry**. Use the
story's catalog correction steps before entering credentials:

1. On the **Configuration** tab, add `models.providers.codex.models` as `{}` to
   **Configuration JSON**. Return to **Basics** and choose `gpt-6-sol`.
   Confirm the list returns to **Choose a model**, the Configuration tab opens, and
   JSON receives focus. The inline guidance says to use an array of model
   objects with an `id` or remove the field. The raw text stays unchanged.
2. Correct the list to `[{"id":"gpt-6-astra","cost":{"input":1}}]` and choose
   `gpt-6-astra`. Change the list to `[null]`, then edit **Model ID** to
   `gpt-6-sol` and press Tab. Confirm the guidance returns without changing the JSON.
   **Choose a model from the list** must keep manual entry visible.
3. Restore the valid list, retry `gpt-6-sol`, and press Tab. Confirm the guidance clears,
   the primary becomes `codex/gpt-6-sol`, and `cost.input` remains `1`.
   Return to the list and choose `gpt-6-luna` to confirm recovery.

Do not create an Agent during this check. Reset the story before checking
credentials. The production form performs this validation; the story adds no
validation or error responses.

Storybook uses production Console components with simulated API responses.
These stories prove field rendering, request construction, and visible results.
They do not prove backend authorization, deployment, persistence, or model execution.
The source API and provider lifecycle tests own those backend checks.
