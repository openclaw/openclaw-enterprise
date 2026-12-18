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

Open **Pages/Model providers → Agent Creator**. Select **Agents** and return
through **Model providers** in the sidebar. In Engineering, check that
**Research inference** offers all discovered models and prefers `qwen3-8b`.
**Team gateway** lists specific models with **Filtered by credential**.
The page has no **Add model provider** or **Edit** buttons. Switch to Research,
where the member cannot create Agents. The provider list should disappear.
Switch back to Engineering to restore it. In **Creator Unavailable**,
retry the request and check that the providers appear.

In **Pages/Model providers → Administrator**, edit **Team gateway**.
Check the POST to `10.42.0.12:8443` and Dedicated OpenClaw for Chat Completions.
Cancel. Add a provider with base URL `https://models.example.com/team/ai/`.
For **OpenAI Responses**, create a **Namespace · Engineering** Template.
Check the host, port 443 and `POST /team/ai/responses`. Save the Template.
Under **Specific models**, add a default model and save.
Reopen and switch to **OpenAI Chat Completions**.
`/team/ai/chat/completions` no longer matches the Template. Cancel.

Open **Add model provider → Presets**. Choose **Google Vertex AI**, enter
`demo-project` and select **Apply preset**. Check the global Chat Completions
POST and the starter model without discovery. Cancel.

Edit **Research inference**. Add **Research sign-in** for Engineering to the
Installation-wide key. Save and reopen. Clear both selections and choose
**Unpublish provider**. Check **Unpublished** in the list. Reopen, select
a Template and choose **Publish provider**.

In **Pages/Create Agent → Saved provider with a key and an account**, switch
from **Research key · 32B only** to **Research account** in **Model credential**.
Three models replace one. Choose **Add new credential…** and compare the
Installation-wide key with **Research sign-in** for this Namespace. Select
**Research sign-in** and **Research client**. Cancel before sign-in.
In **Connect model account denied**, check that the permission error prevents
sign-in.
In **Pages/Agent detail → Change provider authentication**, replace the draft key
with **Research account**.

In **Pages/Agent detail → Unpublished model provider**, change Gateway managed
mode. The draft saves, the warning stays visible and **Deploy new version**
remains unavailable.

In **Proxy without saved model providers**, check that **Research shared** and
**Add model provider** are unavailable. For the built-in **OpenAI** provider,
check that you can still select **Research model** as the API key credential.

Open **Pages/Create Agent → Add a model provider in Create Agent**. Register a
Chat Completions endpoint with its matching template and **All discovered models**. Save the
provider and check that it is selected in the Agent draft. The Agent name
stays in place. Choose **Team inference key**, then check a discovered model.
In **Retry loading model provider templates**, retry the first
failed template read and check that the provider editor opens.

Open **Pages/Create Agent → Create Saved Provider**. Select **Research inference**,
choose a Namespace key and switch from Codex to OpenClaw. Check **qwen3-coder**
and set it as the default. Both models stay checked.
Select **Team gateway**. Both providers use port 8443, but only **Research
inference** uses Responses. Check that only OpenClaw is available for
**Team gateway** and the previous key clears. Choose
**Add new credential…** and check the Template before canceling. In **Create
Saved Provider Missing Key**, confirm the form offers to create a credential.
These scenarios use simulated responses.

In **Create Multiple Models**, use the arrow keys on the default radio buttons.
Only checked models can become the default. To remove the current default,
select another default first. Check **Configuration** for the selected models.
In **Create Built In Models**, check another model. Choose **Use only the default
model** to return to the single model picker.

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
