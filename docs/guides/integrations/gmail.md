# Connect Gmail to a dedicated OpenClaw Agent

Give a dedicated OpenClaw Agent read-only Gmail access through the managed
**Google Workspace** Plugin, then ask it to list and read a message. The Agent
runs the pinned `gog` CLI in its OpenShell Sandbox. The Credential Proxy adds
the Google token only to the Gmail requests that the Connection Template
allows. The Agent's processes receive only a placeholder.

This guide continues the [local k3d setup](../deploy/local-setup.md). For the
Plugin picker and its permissions on any Installation, see
[Get started with managed OpenClaw plugins](../topics/openclaw-plugins.md).

## Before you start

- Complete [local setup](../deploy/local-setup.md) through step 4 with
  `OCC_DEVELOPMENT_BROWSER_DOMAIN=oce.localtest.me` exported before
  `occ dev up`. Google refuses redirect URIs below `.localhost`, and the
  domain is fixed when the cluster is created. Continue in the setup's Bash
  shell from the same checkout, or source the private `session.sh` that
  `save_session` wrote.
- Have an OpenAI API key in a private file, and an OpenAI model ID that the key
  can use. This guide uses the OpenClaw runtime, not Codex.
- In a Google Cloud project, enable the **Gmail API**. On the OAuth consent
  screen, add the Google account that you will connect as a test user while
  the app is in testing. The account's mailbox must contain at least one
  message for the read check in step 5.
- Use a browser that trusts the [local Console CA](../operate/troubleshooting.md#the-local-console-reports-a-certificate-error).

## 1. Allow `gog` to reach Google APIs

Deployment admission checks each Plugin route against the Installation's
[Sandbox network ceiling](../../reference/sandbox-policies.md). The local
launcher's default ceiling contains only the Codex hosts. Add one grant for the
Google Workspace CLI, then reload the Installation:

```bash
yq -i '.sandboxNetworkPolicyCeiling += [{"id": "google-workspace-gog",
  "binary": "/usr/local/lib/oce/plugins/google/bin/gog",
  "host": "*.googleapis.com", "ports": [{"from": 443, "to": 443}]}]' "$INSTALLATION_FILE"
upgrade_installation
```

`gog` reads Google API discovery documents from `*.googleapis.com` without a
credential. The grant applies only to this executable and does not give `gog`
the Google token; the Template in step 2 controls that. Run the command once; a
second run adds a duplicate grant.

Without this grant, deployment fails with HTTP 409 and
`The selected Sandbox and Credential Proxy cannot enforce the Plugin credential policy.`

## 2. Configure Google OAuth

Each Installation starts with a **Google OAuth** Connection Template and no
OAuth Client. Restrict the Template to read-only Gmail messages, register a
Client, then register the callback URL with Google.

1. In Google Cloud, open **Google Auth Platform** → **Clients** →
   **Create client**. Select **Web application** and download the client JSON.
   Install it in the run directory. The file contains the client secret.

   ```bash
   install -m 600 /path/to/client_secret.json "$RUN_DIR/google-web-client.json"
   ```

2. Define a helper for Installation-level REST calls. The `request` helper
   accepts only Namespace paths. The helper sends the administrator key, and
   later calls send the client secret. Read the API port from the selected
   Local Setup state, and confirm that the API serves that Installation before
   you send a change.

   ```bash
   state=$OCC_DEVELOPMENT_STATE_DIRECTORY
   api="http://127.0.0.1:$(jq -er .apiPort "$state/state.json")"
   occ_api() {
     curl -sS -H @<(jq -r '"x-api-key: \(.data.key)"' "$OCC_SERVICE_KEY_FILE") \
       -H 'content-type: application/json' "$@"
   }
   occ_api "$api/installation" |
     jq -e --arg id "$(jq -er .installationId "$state/state.json")" '.data.id == $id'
   ```

   The last command prints `true`. Stop if it prints anything else.

3. Configure the Template. It requests only `gmail.readonly`. The destination
   allows `GET` on messages and the paths below them, which include
   attachments. Set `methods` explicitly; a destination without methods can
   also admit writes such as sending mail.

   ```bash
   template=$(occ_api "$api/connection-templates" |
     jq -er '[.data[] | select(.displayName=="Google OAuth")] | select(length==1) | first.id')
   jq -n '{mode:"manual", issuer:"https://accounts.google.com",
     authorizationUrl:"https://accounts.google.com/o/oauth2/v2/auth",
     tokenUrl:"https://oauth2.googleapis.com/token",
     revocationUrl:"https://oauth2.googleapis.com/revoke",
     scopes:["https://www.googleapis.com/auth/gmail.readonly"],
     authorizationParameters:{prompt:"consent", access_type:"offline"},
     useSharedCallback:false,
     destinations:[{host:"gmail.googleapis.com", port:443,
       path:"/gmail/v1/users/me/messages/**", methods:["GET"]}]}' |
     occ_api -X PATCH --data-binary @- "$api/connection-templates/$template" |
     jq -er '.data.current | select(.configured) | .redirectUri'
   ```

   The command prints the Template's callback URL.

4. Register the Client for the Installation. The secret goes to TokenService
   and is not returned.

   ```bash
   jq '.web | {kind:"oauth2", displayName:"Google Gmail",
     clientId:.client_id, clientSecret:.client_secret,
     tokenEndpointAuthMethod:"client_secret_post", issuer:"https://accounts.google.com",
     allowedTokenUrls:["https://oauth2.googleapis.com/token"]}' "$RUN_DIR/google-web-client.json" |
     occ_api -X POST --data-binary @- "$api/credential-clients" | jq -er .data.id
   ```

5. In Google Cloud, open the client and add the callback URL from item 3 under
   **Authorized redirect URIs**. Save. Google can take a few minutes to apply
   the change.

In the Console, the same settings are under **Credentials** →
**Connection templates** → **Edit Google OAuth** and **Register client**. See
[Connection templates and OAuth clients](../../reference/connection-templates.md)
for each field and for OpenShell TokenService requirements.

## 3. Create the OpenClaw Agent

Register the model key as a Source, as in
[Use an OpenAI API key](../deploy/deploy-first-agent.md#use-an-openai-api-key):

```bash
name=gina
resource_prefix="$name-$(date +%s)"
credential_file=/secure/oce/openai-api-key
jq -n --arg name "$resource_prefix-model" --rawfile key "$credential_file" \
  '{name:$name,type:"static",config:{provider_preset:"openai"},secret:($key|rtrimstr("\n"))}' |
  request POST "$base/credential-sources" --data-binary @- > "$RUN_DIR/model-source.json"
modelSource=$(jq -er '.data | select(.state=="ready") | .id' "$RUN_DIR/model-source.json")
```

Select the model and stage the Configuration file. Replace the illustrative
`contextWindow`, `maxTokens` and `cost` values with the model's catalog
metadata. OpenClaw refuses to start when the model entry has no `name`.

```bash
read -r -p "OpenAI model ID: " MODEL
install -m 600 docs/snippets/openshell-quickstart/openclaw-configuration.jq "$RUN_DIR/openclaw-configuration.jq"
```

<Snippet file="../../snippets/openshell-quickstart/openclaw-configuration.jq" lang="jq" />

Create the Configuration and the Agent with the Google Workspace Plugin
enabled. The account is selected in step 4.

```bash
jq -n --arg model "$MODEL" -f "$RUN_DIR/openclaw-configuration.jq" |
  request POST "$base/configurations" --data-binary @- > "$RUN_DIR/configuration"

jq -n --arg name "$name" --arg cfg "$(jq -er .data.id "$RUN_DIR/configuration")" \
  --arg m "$modelSource" '{
    name:$name,configurationId:$cfg,executionMode:"dedicated",
    harnessAuth:{method:"credential_source",sourceId:$m},credentialSources:[{sourceId:$m}],
    plugins:{"occ-plugin:google@1.0.0":{enabled:true}}}' |
  request POST "$base/agents" --data-binary @- > "$RUN_DIR/agent"
agent=$(jq -er .data.id "$RUN_DIR/agent")
principal=$(jq -er .data.servicePrincipalId "$RUN_DIR/agent")
save_session
```

Then run the commands in [Bind the origin before deployment](../deploy/deploy-first-agent.md#bind-the-origin-before-deployment)
and the role, binding and transport commands in
[Grant model access and deploy](../deploy/deploy-first-agent.md#3-grant-model-access-and-deploy).
Stop before `deploy_and_wait`.

## 4. Connect the Google account

1. In the Console, open the Agent and choose **Open draft** → **Plugins** →
   **Configure plugins**.
2. In **Google Workspace**, choose **Connect account**. Select the
   **Google OAuth** Template and the **Google Gmail** Client.
3. Sign in to Google and approve read-only Gmail access.
4. Save the Plugin selection. Saving grants the Agent's service principal
   access to the new Source.

Check that the draft selects the account:

```bash
request GET "$base/agents/$agent" |
  jq -er '.data.plugins["occ-plugin:google@1.0.0"].driverPolicy.credentials.account'
```

The command prints the Google Source ID.

## 5. Deploy and verify

```bash
deploy_and_wait
```

`deploy_and_wait` returns status `0` when the revision is active, and prints
the revision state when it fails. Record the start time, then ask the Agent to
list one message ID and read that message's labels:

```bash
start=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cat > "$RUN_DIR/gmail-prompt" <<'EOF'
Use the gog CLI. Run these commands and report each exit status and output. Do not print message bodies.
1. gog --json --no-input api call gmail v1 gmail.users.messages.list --params '{"userId":"me","maxResults":1,"fields":"messages(id)"}'
2. With the ID from step 1: gog --json --no-input api call gmail v1 gmail.users.messages.get --params '{"userId":"me","id":"<ID>","format":"metadata","fields":"id,labelIds"}'
EOF
turn "$RUN_DIR/gmail-prompt" > "$RUN_DIR/gmail-result"
jq -r '.outcome.terminalReply.text' "$RUN_DIR/gmail-result"
```

Both commands exit with status `0`. The first returns one message ID. The
second returns the same ID and its labels. `gog` also prints a
`Using direct access token` note.

To check enforcement, open this Agent's deployed version, choose **Logs**, then
**Sandbox (policy decisions)** ([Agent logs](../topics/agent-logs.md#sandbox-source)).
Operators with Kubernetes access can instead read the supervisor log of this
version's Sandbox with the
[Sandbox ID procedure](../topics/agent-troubleshoot.md#read-openshell-sandbox-and-supervisor-logs);
add `--since-time="$start"` to its `logs` commands.

After `$start`, each Gmail read shows `ALLOWED GET` with `engine:l7`. A request
outside the Template, such as `POST /gmail/v1/users/me/labels`, shows `DENIED`
with `engine:l7`, and `gog` reports `policy_denied`. Policy decisions carry no
turn or request ID: matching times and paths support the turn result, but do
not prove that a decision came from this turn.

## Troubleshooting

| Symptom                                                                                                       | Fix                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Deploy returns HTTP 409, `cannot enforce the Plugin credential policy`                                        | Add the [`gog` ceiling grant](#1-allow-gog-to-reach-google-apis) and run `upgrade_installation`.                                 |
| Deployment fails with `RUNTIME_STARTUP_FAILED`; the Gateway log names `models.providers.openai.models.0.name` | Add `name` to the model entry, update the Configuration and deploy again.                                                        |
| Google shows `redirect_uri_mismatch`                                                                          | Register the exact callback URL from step 2.                                                                                     |
| `gog` returns `policy_denied` for a Gmail path                                                                | The Template does not allow that method or path. Change the destination, reconnect if the scope changes, then stop and redeploy. |
| Redeploy returns HTTP 409 for an active revision                                                              | Stop the Agent, wait until it has no active revision, then deploy.                                                               |

## Related documentation

- [Get started with managed OpenClaw plugins](../topics/openclaw-plugins.md)
- [OpenClaw Plugin Driver: Google Workspace requests](../../reference/drivers/openclaw-plugin.md#google-workspace-requests)
- [Verify Google Workspace delivery](../../testing/plugins.md#verify-google-workspace-delivery)
- [Clean up the local installation](../deploy/local-cleanup.md)
