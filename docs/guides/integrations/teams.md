# Connect an Agent to Microsoft Teams

Use a Dedicated Agent with the Kubernetes Compute Driver and a runtime image
that bundles `msteams`. The console supports one selected Team, channel and member name lookup, exact
IDs, channel sender restrictions, mentions, and separate personal-message
policies. The native Teams plugin handles messages and replies.

The integration supports Microsoft Public cloud with an app password.
Configuration save and deployment refuse other clouds. See the
[supported scope and limits](../../reference/drivers/teams-channel.md#limits)
before using it beyond testing.

## Prepare the operator prerequisites

Register an [Azure Bot and Teams app](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/create-a-bot-for-teams).
Enable the Microsoft Teams channel on the bot. Keep its application ID, tenant
ID, and client secret available; the client secret becomes a static
[Credential Source](../../reference/credential-sources.md) in the Namespace.
Install the Teams app in the personal or team scopes you intend to use.

Configure a public HTTPS hostname for callbacks, with a certificate that
Microsoft trusts. Add it to the shared public listener as a `channels` domain,
and forward public TCP/443 to that listener only. Set these Helm values,
replacing the hostname, Secret, and ingress selectors:

```yaml
gatewayRouting:
  enabled: true
  public:
    tlsSecretName: oce-public-tls
    ingressPeers:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: public-ingress
        podSelector:
          matchLabels:
            app: public-ingress
    domains:
      - hostname: teams.example.com
        purpose: channels
```

The listener, its certificate and its peers also serve HTML previews when a
`sandbox` domain is listed. See the
[public domain rules](../../reference/gateway-routing.md#public-domains) and the
[checks that your ingress must apply](../../reference/drivers/channel.md#callback-ingress).

Enable the
[managed channel egress fleet](../../reference/drivers/kubernetes-compute/channel-egress.md).
The Teams Driver admits the exact Public cloud messaging and authentication
hosts over TCP 443. A Teams Agent must be Dedicated and keep
[Gateway managed mode](../../reference/agents/gateway-managed-mode.md) on.

If you later remove the `channels` domain, deployments of new Teams versions are
refused, and Compute withdraws the callback route, so Microsoft can no longer
reach the Agent.

## Configure and deploy the Agent

1. Open the Dedicated Agent's **Channels** tab and select **Configure Microsoft
   Teams**. Enter the app and tenant UUIDs. Select a ready static **Teams app
   password** Credential Source, or add one; OCE binds it to `MSTEAMS_APP_PASSWORD`.
2. Paste a Team link in **Team ID or link** and search its standard channels
   and members by name, or enter native Team and channel IDs manually. Use
   Entra object IDs for people. You can use names only for lookup, which
   requires [Team-scoped directory consent](#enable-team-scoped-name-lookup).
   If the shared policy disables channel conversations, select **Enable channel
   conversations** to enable them for Teams. Choose selected people or everyone
   in those channels and keep **Require a mention** enabled. Personal messages
   have a separate Disabled, Allowlist, Open, or Pairing policy. Leave both team
   and channel IDs empty for personal messages only. Pairing requires the native
   approval workflow for new senders; the console does not approve pairings.
3. Save the configuration. The **Credentials** tab identifies a missing app
   password binding. When you deploy a version, OCC checks the app password with
   Microsoft before it starts deployment. If Microsoft rejects it, check the app
   and tenant IDs and select a valid Source. The deployment delivers the password
   only to this Agent's Gateway. A Namespace Secret binding is refused; recreate
   an existing password Secret as a Source and select it.
4. Set the Azure Bot messaging endpoint to
   `https://teams.example.com/namespaces/<namespace-id>/agents/<agent-id>/channels/msteams`.
   Use OCE resource IDs, not Kubernetes namespace names. Send a permitted
   personal message or channel mention and verify the reply in Teams.

The [callback route](../../reference/drivers/kubernetes-compute/networking-and-isolation.md#teams-callbacks)
accepts only this path and follows the serving revision. Configuration save and
deployment refuse native Teams accounts, name matching, a custom webhook path,
a legacy webhook listener, and app or tenant IDs that are not literal GUIDs. See the
[Teams settings rules](../../reference/drivers/teams-channel.md#limits). The editor does not
flatten multiple Teams or wildcard access rules; see
[advanced channel shapes](../../reference/console/versions-and-channel-drafts.md).

## Keep channel files read-only

Use a dedicated Microsoft app. For channel file downloads, grant
`Sites.Selected` and ask a SharePoint or Global Administrator to give the app
[read access](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)
only on the Team's site. Remove any broader file or site permissions that give
the app write access. Verify the app's effective permissions in Microsoft.

Leave **SharePoint site ID** blank. This field sets the native upload
destination (`channels.msteams.sharePointSiteId`). Clearing it lets the plugin
find a standard channel's site automatically. It does not revoke permissions.
If the app can write, the [native plugin](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/extensions/msteams/src/graph-upload.ts)
can create an [organization link](https://learn.microsoft.com/en-us/graph/api/driveitem-createlink?view=graph-rest-1.0#scope-types).
Anyone signed in to your organization who gets the link can open the file,
including people outside the Team.

With read access only, the bot cannot upload a channel document. Text replies,
inline images and personal-chat file consent still work without site write access.
See [attachment downloads](#prepare-attachment-downloads) for the network settings.

## Prepare attachment downloads

For images embedded in a channel message, add the application permission
`ChannelMessage.Read.Group` to the Teams app manifest. Have a Team owner
consent to it in the Team that contains the channel. This permission lets the
bot read channel messages in that Team, including messages without a mention.
Set `channels.msteams.graphMediaFallback` to `true` to recover media through
Graph when the callback does not provide a downloadable attachment.
[Microsoft Graph documents the scope for Teams-hosted images](https://learn.microsoft.com/en-us/graph/api/chatmessagehostedcontent-get?view=graph-rest-1.0).

For a controlled trial, review the actual attachment and redirect hostnames
without recording signed URLs. Set the required hosts in the Installation's
[Teams Channel Driver selection](../../reference/drivers/channel.md#installation-selection).
List every Channel Driver that the Installation needs, because a supplied list
installs only its entries:

```yaml
drivers:
  channel:
    - id: slack-channel
      configuration: {}
    - id: teams-channel
      configuration:
        fileHosts:
          - tenant.sharepoint.com
          - files.blob.core.windows.net
```

Enter each required redirect hostname separately; the
[`fileHosts` reference](../../reference/drivers/teams-channel.md#configuration)
lists the accepted names. Restart OCC to load the change, then deploy a revision
to apply the updated destination policy.

## Use an upstream proxy

A Teams Agent can send its Microsoft traffic through an
[Agent Gateway channel proxy](../../reference/agents/network-proxy.md). Envoy
still admits only the Teams destinations and your `fileHosts`, then connects
through the selected proxy. The proxy resolves those names and owns the
final-address check, including for attachment downloads: select only a proxy
that you trust to refuse private and internal addresses. Messaging, OCC
directory lookup and the Harness connection do not change.

Native `channels.msteams.mediaAllowHosts` may also need an exact destination
that its defaults do not admit. This is separate from proxy admission and
`channels.msteams.mediaAuthAllowHosts`: a signed storage URL does not justify forwarding Microsoft's
bearer token to that host. Preserve the native authentication-host restrictions.

## Enable Team-scoped name lookup

Update the Teams app package, using manifest v1.12 or later. Set
`webApplicationInfo.id` to the same Entra application ID as the bot, retain the
app's resource URI, and add these application permissions to
`authorization.permissions.resourceSpecific`:

```json
[
  { "name": "ChannelSettings.Read.Group", "type": "Application" },
  { "name": "TeamMember.Read.Group", "type": "Application" }
]
```

Keep the bot's `team` installation scope enabled. Upload the revised package,
then have an authorized Team owner install it in the selected Team and consent
to those permissions, subject to your tenant's app and RSC policies. A personal
installation alone does not grant access to a Team. See Microsoft's
[RSC installation instructions](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/grant-resource-specific-consent).
No tenant-wide user or Team read grant is required, and these permissions do
not allow reading channel messages.

In the editor, enter app and tenant IDs and select the app password Credential
Source. In Teams, use **Get link to team**, then paste that link in **Team ID or
link**. Search **Channels** and the appropriate **Allowed people** field and
select a result. For people outside that Team, enter their Microsoft Entra object
IDs. Bot Framework IDs (`29:…`) cannot grant sender access.
For a new Team, you can also enter its group UUID and search to resolve its
native ID before saving. Paste the link again to browse names after reopening.
If the API saved a group UUID or a prefixed native ID, you can edit other
settings without a lookup. The editor keeps the Team key and its rules. See the
[directory reference](../../reference/drivers/teams-channel.md) for bounds and
visibility limits.

The API uses the managed fleet's OCC listener for Microsoft OAuth and Graph
requests. If consent or egress is missing, enter exact IDs.

## Diagnose a missing reply

- A callback 404 usually means the hostname, exact Agent path, or serving route
  is missing. Check the Agent's `HTTPRoute` and its accepted listener.
- A 401 or 403 means SDK authentication rejected the request. Check the Azure
  Bot registration, app password, tenant ID, and Microsoft token issuer.
- A callback can authenticate while the native access policy rejects its
  sender. Check personal-message rules, team/channel IDs, and mention policy.
- Token or reply timeouts can indicate denied proxy egress. Check the proxy
  host policy and the Gateway's NetworkPolicy; do not grant blanket Gateway
  internet access to bypass a missing endpoint.
- A missing attachment can indicate native media-host rejection, a denied
  storage or redirect host. Check the native
  download error and proxy destination policy before changing either allowlist.

See [credential ownership](../../reference/drivers/kubernetes-compute/storage-and-credentials.md)
and the [callback flow](../../flows/agent-channel-ingress.md).
