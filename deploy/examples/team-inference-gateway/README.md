# Call Azure Databricks with one Microsoft Entra identity per Namespace

Run `node --test` in this directory with Node.js 24.22.1. No install or secrets
are required. Two loopback HTTP listeners exercise separate team keys and
synthetic upstreams. These checks cannot qualify a deployed Agent.

OpenClaw Enterprise (OCE) can deliver a static bearer key to a custom Responses
endpoint. This standalone [gateway](gateway.ts) exchanges its own Microsoft
Entra client credentials for an Azure Databricks access token. OCE holds only
the team key. Databricks sees one service principal for every caller in the
team. Workload identity federation would require a separate implementation.

**Keep this example offline unless you enforce TLS before key injection.**
[OpenShell can inject the key into a matching plaintext request](../../../docs/reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints)
from any process in the Sandbox. An HTTPS-only server cannot prevent that
exposure. Use a synthetic key to verify that a matching plaintext request
receives no credential.

## Start one gateway per Namespace

1. Assign a dedicated Microsoft Entra service principal to the Azure Databricks
   workspace. Grant [model service access](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services)
   with `USE CATALOG` and `USE SCHEMA` on its parents and `EXECUTE` on the service.
   Check inherited grants, including `system.ai`, and the service's destinations.
2. Set `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID` to the directory and application
   GUIDs. Inject the app registration's secret **value** as `ENTRA_CLIENT_SECRET`
   and an independent `TEAM_KEY` through your secret manager. Generate each
   team key from 32 random bytes encoded as unpadded base64url. Keep credentials
   out of Git, logs and shell history. Workspace OAuth secrets cannot be used.
3. Replace the workspace hostname and fully qualified service name, then start the gateway.

   ```sh
   export DATABRICKS_HOSTNAME=adb-1234567890123456.12.azuredatabricks.net
   export MODEL_SERVICE=catalog.schema.team_model
   node gateway.ts
   ```

4. In the same isolated network namespace, route only
   `POST https://inference.example.com/v1/responses` to `127.0.0.1:8080`.
   Substitute a team DNS name and trusted certificate. Never expose the HTTP
   listener. Preserve Authorization, limit request size and rate, and disable
   retries, sensitive logging and response buffering. Restrict ingress to
   approved callers and HTTPS egress to `login.microsoftonline.com` and the
   configured workspace.

## Connect Dedicated Codex on OpenShell

1. [Create a Static Template](../../../docs/reference/connection-templates.md#create-a-template)
   in the Namespace for exactly `POST`, `inference.example.com`, port `443`,
   path `/v1/responses`. [Register a static Source](../../../docs/reference/credential-sources/managed-static.md#register-a-source)
   with that `connectionTemplateId` and the raw team key. Omit `config.provider_preset`.
2. Use the [Standard Codex Configuration](../../presets/standard-codex.json)
   with model variable `catalog.schema.team_model`. Keep `codex/` in Agent
   defaults and the Gateway's `http://127.0.0.1:9` base URL. For the dedicated
   Agent set `harnessAuth.method` to `credential_source` and use the same
   Source ID in `harnessAuth.sourceId` and `credentialSources[0].sourceId`.
3. Send this [deployment override](../../../docs/reference/drivers/kubernetes-compute/model-provider.md#deployment-overrides)
   with the Agent's deploy request. Leave standalone web search disabled.

   ```json
   {
     "harnessOverrides": {
       "modelProvider": {
         "protocol": "openai-responses",
         "baseUrl": "https://inference.example.com/v1"
       }
     }
   }
   ```

4. [Verify a streamed conversation, tool call and follow-up](../../../docs/guides/operate/model-verification.md#qualify-a-custom-codex-provider).
   The gateway accepts only `function` tools. Codex can send `custom` grammar
   tools such as `exec` or `apply_patch` even after a successful text probe.
   Those requests fail with HTTP 400. Use a compatible runtime and model.

## Operation and recovery

On demand the gateway uses the [Entra client credentials flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
with [Azure Databricks scope](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual)
`2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default`. It caches the Bearer token in
memory until 60 seconds before expiry, then requests another on demand.
It rejects refresh tokens and lifetimes over 24 hours. It sends the access
token only to the workspace's [Unified Responses API](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/query-model-services)
at `/ai-gateway/mlflow/v1/responses`. A workspace 401 clears the rejected token.

The gateway accepts JSON (1 MiB request, 8 MiB reply) and streams single-line
JSON events (1,048,576 UTF-16 code units per line). It drops `client_metadata`
and checks selected fields only. WebSockets and Chat Completions are unsupported.
Inference has a three-minute deadline. The gateway never follows redirects or
retries inference. Upstream HTTP errors return an empty 502. An interrupted
stream can contain partial output. Check audit records before retrying.

Restart after rotating the Entra secret. For a team key change, stop the
affected Agents, replace the key, restart, [update the Source](../../../docs/reference/credential-sources/managed-static.md#update-a-source)
and redeploy before restoring traffic.
