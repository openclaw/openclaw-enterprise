# Configure Agent channels and credentials

These are the **Channels** and **Credentials** tabs of the [Agent detail page](agent-details.md). Changes on both tabs apply only after **Deploy new version**.

## Channels tab

The Slack card shows **Not configured**, **Disabled**, or
**Configured (enabled)** based on saved settings: Socket Mode, selected channels, and allowed users. This is not a
live connection indicator.

Version cards are read-only. On the new version draft, **Configure Slack** or **Edit Slack**
opens a drawer; **Disable Slack** saves a disabled channel setting. These changes affect
future deployments, including other Agents sharing that Configuration. They do
not stop a running channel or modify an existing version. Channels require
Dedicated execution; unsupported native settings can make the simple editor
unavailable.

### Slack editor

| Control                                      | Purpose                                                                                                                                                                                                         |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Enable Slack**                             | Enables Slack in the draft when saved.                                                                                                                                                                          |
| **Slack bot token** / **Slack app token**    | Select a ready static Credential Source or choose **Add new credential…**. Both tokens are required while Slack is enabled. Saving checks exact Source `operate` and owner support.                             |
| **Channels**                                 | Search channels by name with the bot token Credential Source, or paste exact channel IDs. Existing properties of retained channels are preserved.                                                               |
| **Who can use the agent in these channels?** | **Specific people** limits mentions to **Allowed people in these channels**; **Everyone in these channels** allows any Slack user there. Direct-message access is separate.                                     |
| **Allowed people in these channels**         | Slack users, by name search or exact user ID, who may mention the Agent in the selected channels.                                                                                                               |
| **Require a mention**                        | Applies the mention requirement to the listed channels.                                                                                                                                                         |
| **Direct-message policy**                    | **Pairing** (approve new senders), **Allowlist** (selected users only, the default for a new setup), **Open** (anyone) or **Disabled**. An existing setup without a policy shows **Runtime default (pairing)**. |
| **Allowed people in direct messages**        | Users allowed to send direct messages under Allowlist, or preapproved under Pairing. Allowlist needs at least one.                                                                                              |
| **Save configuration**                       | Saves channel settings and selected Credential Source bindings to the shared draft. It stays disabled until you change a setting or binding.                                                                    |
| **Cancel** / **Close**                       | Discards the drawer's unsaved inputs.                                                                                                                                                                           |

Name search needs a reachable Slack directory; when it is unavailable, the drawer says so and
exact IDs still work. Channel access and direct-message access are independent:
channel people edit the selected channels' `users`. Switching to **Open** writes
`allowFrom: ["*"]`, Pairing or Allowlist write the listed people to `allowFrom`, and Disabled
keeps the saved list. Save channel edits before changing
credentials on the Credentials tab. A save keeps bindings it does not change and requires exact
`operate` on each bound credential, as described in [Channel credentials](#channel-credentials).

A Configuration save refuses an enabled channel whose token reference has no
credential binding. The refusal names the setting and the binding, for example
`channels.slack.botToken` and `SLACK_BOT_TOKEN`, once, under the Configuration JSON
when you edit it there or on Create Agent. Select the token Sources in the Slack
editor or on the Credentials tab, or remove the reference. A token must be
exactly one `${NAME}`: `$NAME`, a fallback, or other text, spaces or references
with `${NAME}` are refused, and the message names the form. The Slack editor opens tokens saved as `${SLACK_APP_TOKEN}` and
`${SLACK_BOT_TOKEN}` and keeps that form.
See [Slack setup](../integrations/slack.md) for credentials and policy details.

**Add new credential…** opens **Create Credential Source** with **Static credential** selected. Enter a Source name and token, then choose **Create Source**. The picker selects the new Source. Creation requires `credential_source:create` in the Namespace. Saving the binding also requires exact Source `operate`. The Source is saved independently of the Agent. Canceling the Channel editor or Agent setup does not delete it.

If creation cannot be confirmed, check **Credentials** before trying again. You can also create Sources there and refresh the list. Former Secret-backed settings require newly created Sources. Selection stays staged until the channel changes are saved.

For native Slack settings, Create Agent and the Configuration JSON editor show Source selectors for references in unsaved settings. Select the Source before saving the reference. The Agent **Credentials** tab can replace a Source for each saved app token, bot token, signing secret, user token, or relay authentication token, including named accounts. Directory search and approver lookup use the selected bot Source and require exact Source `operate` plus permission to edit the target. The Console never retrieves stored credential values. After you change Slack Sources, check the save message. If deployment cannot grant access, ask an Installation administrator to grant the Agent access to those Sources. Deploy the draft to apply the change.

For Microsoft Teams, configure app and tenant IDs, select or add the app
password Credential Source, and choose channel and personal-message access in the Teams
editor. Paste a Team link to search its standard channels and members by name
when its app has Team-scoped directory consent. Exact-ID entry remains available.
Follow [Teams setup](../integrations/teams.md) for the required public
callback listener and Microsoft app registration. A missing password binding
blocks console deployment. Advanced native shapes remain inspectable through
Configuration JSON.

## Credentials tab

### Harness authentication

**Authentication source** selects how the Harness authenticates with the model provider.

| Choice                           | Input                                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **API key**                      | Select a compatible ready static Credential Source, or create one with a write-only API key.                     |
| **Service Accounts**             | For Codex, select or create an imported static `codex-pat` Credential Source.                                    |
| **Credential Source**            | Select a compatible existing model Source, including supported built-in Codex OAuth.                             |
| **ChatGPT OAuth (Experimental)** | Complete the supported Codex device-code sign-in. See [credential lifecycle](../deploy/credential-lifecycle.md). |
| **Operator-managed credentials** | Use credentials configured by the runtime operator.                                                              |
| **ChatGPT service account**      | Select an already issued account in the Namespace.                                                               |

For a saved Model Provider with a [JWT Bearer Template](../../reference/credential-sources/jwt-bearer.md), select an enrolled Source under **Model credential** in **Create Agent**. An Installation administrator can also choose **Add new credential** and select a registered signing Client. Do not enter the signing key as an API key.

The selected delivery profile determines compatibility. A managed Proxy requires its matching model preset or supported OAuth login. The older interceptor accepts only a plain static API key Source.

For direct Codex and Embedded OpenClaw, select [Development mode](../../reference/agents/deployment.md#development-mode) each time you deploy. Direct Codex supports static API keys and imported `codex-pat` Sources. Embedded OpenClaw accepts static API keys, including approved static Template Sources. It rejects PATs and renewable credentials. Its Gateway and tools can read the key directly, so Template routes cannot restrict its use.

Source `read` permits discovery. Saving an existing binding requires Agent `update`, Configuration `read`, exact Source `operate`, and any other existing bound-resource authority checked by the API. A known Source reference does not require metadata discovery. **Save authentication source** saves the canonical Source binding for a future deployment and preserves unrelated Source bindings. Source updates require a redeployment.

You need `operate` on each selected Source. If the Console says deployment grants access, **Deploy new version** can give the Agent missing access. Otherwise, ask an Installation administrator to grant access first. A missing Agent grant alone leaves Deploy available. If the authentication save succeeded but the grant failed, select **Retry credential access** or **Reload authentication source** to refresh the saved settings before deployment. After an uncertain save, use **Reload authentication source** before retrying. Saving a Source or grant does not establish provider acceptance or runtime readiness. See [Harness authentication](../../reference/harness-execution.md#harness-authentication).

<a id="channel-secrets" class="anchor-alias"></a>

### Direct API credentials

Use **Direct API credentials** on Create Agent or the Agent **Credentials** tab to attach ready Template-associated Credential Sources in the same Namespace and assign each an uppercase placeholder environment variable name (for example `REPORTS_TOKEN`). The Agent sees a placeholder in that variable; the credential is added outside the Sandbox, on approved requests only. Client-side checks reject invalid syntax, duplicate Sources or variables, and reserved variable names before saving; the API also refuses names used by Configuration `secretBindings` or `env`. The Source list offers only Sources whose Template can be used directly (see [direct bindings](../../reference/credential-sources.md#bind-a-source-to-an-agent)); an attached Source that no longer qualifies stays in its row.

**Save direct API credentials** updates only direct `{ sourceId, environment }` entries, preserving existing model and repository bindings on `agent.credentialSources`. Unsaved edits stay intact when you save **Harness authentication**; choose **Reload direct API credentials** to discard them. Deploy the saved draft before expecting the runtime to use changes.

On an active deployed revision (and under **Active deployment direct API credentials** on the **Credentials** tab), the Console reads immutable bindings from the deployed revision rather than the mutable draft. Select **Withdraw** to revoke access for that active revision. If the runtime cannot withdraw staged credentials in place, the status shows **Pending · Stop required** until you stop the Agent. Historical revision snapshots list recorded bindings as **Snapshot** without live withdrawal controls.

Limits:

- On OpenShell or managed stock Box, every Sandbox process can use an approved direct binding. The Template authorizes the routes without an ordinary network rule. Remove a wildcard addition that covers the host on port 443 or replace it with an exact name. Review the [Credential Proxy limits](../../reference/drivers/credential-proxy.md#limits).
- [Withdrawal](../../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent) covers the active version. It also covers earlier versions that may still run with the Source and later versions already admitted with it. Check for **Revoked** to confirm withdrawal. To keep the Source out of future deployments, remove it from the draft and save.
- The status does not update by itself; select **Refresh status**. If the Agent no longer serves that revision, the row shows **Not deployed**.
- A request already sent cannot be recalled. To stop a leaked credential, also revoke it at the provider. See [withdrawal](../../reference/credential-sources/withdrawal.md).

### Gateway Configuration credential bindings

On Kubernetes, open **Configuration** on Create Agent or **Edit Configuration** on the draft.
Under **Gateway credential bindings**, enter the environment variable used by `${NAME}`.
Select **Add binding** and choose or create a ready static Source. Discovery needs Source
`read`. Saving requires exact `operate` on every Source you keep. If you lose access,
replace or remove the binding before saving.

OCC checks the selected owner and delivery at admission. The Gateway can use the value
outside Connection Template and Credential Proxy restrictions. In Embedded testing,
the Harness and its tools share the Gateway Pod and can read the value. Channels require
Dedicated execution. Deploy a new version after a Source update. Renewable Sources are not supported here.

### Channel credentials

When Slack is enabled, the Agent **Credentials** tab lists every credential name the saved Slack settings reference. The status reports whether a ready static Credential Source is bound; it does not prove Slack accepts the value.

Choose an existing Source for each missing or changed credential, then select **Save channel credentials**. The panel supports app and bot tokens, signing secrets, user tokens, relay authentication tokens, and named accounts. Source selection changes the Configuration binding; it does not replace the Source value. Former Namespace Secret-backed settings require newly created Sources.

Saving requires Configuration `update` and exact `credential_source:operate` on each Source the saved Configuration binds. If you cannot operate a currently bound Source, choose a replacement you can operate before saving. The simple Slack drawer permits replacement of its standard app and bot bindings; use the Credentials panel for other referenced names. **Disable Slack** keeps existing bindings and is unavailable when that write would keep a binding you cannot operate.

Deploy the saved draft to apply the change. Deployment requires exact Source `operate` for both the caller and the Agent service principal. With OCC-managed transactional Native IAM, admission can create a missing exact Agent grant. Otherwise, the selected IAM Driver must already authorize the Agent. The Console does not issue Source grants. See [Source-grant requirements](../../reference/credential-sources.md#bind-a-source-to-an-agent).

A refusal names the missing permission or unsupported Source owner when the API can report it. **Outcome unknown** requires refreshing saved state before retrying. The Console does not retrieve stored credential values.
