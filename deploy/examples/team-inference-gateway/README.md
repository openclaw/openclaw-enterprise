# One Databricks inference gateway per team

Run one copy per team. The team supplies a static bearer key through OpenClaw
Enterprise (OCE). The gateway uses a separate Databricks service principal to
call one [Unified Responses model service](https://docs.databricks.com/aws/en/ai-gateway/query-model-services).
Databricks sees that principal for every request. This standalone example
requires Node.js 24.22.1 and no package installation.

## Try it offline

From this directory, run `node --test`. The tests use a real loopback HTTP
listener, generated team keys and synthetic upstream responses. They exercise
denial, credential separation, renewal and streaming. They make no external
requests and require no secrets.

## Run a team instance

1. Give a dedicated [Databricks OAuth service principal](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-m2m)
   workspace access and permission to use only the approved service. Check
   inherited grants. The workspace token requests `all-apis`.
2. Inject `DATABRICKS_CLIENT_ID`, `DATABRICKS_CLIENT_SECRET` and `TEAM_KEY`
   through your secret manager. Generate a unique team key from 32 random
   bytes encoded as unpadded base64url. Keep secrets out of Git and logs.
3. Replace the two public settings below and start the process.

   ```sh
   export DATABRICKS_HOSTNAME=adb-1234567890123456.12.azuredatabricks.net
   export MODEL_SERVICE=catalog.schema.team_model
   node gateway.ts
   ```

4. In the same isolated network namespace, put a trusted TLS reverse proxy
   in front of `127.0.0.1:8080`. Expose only HTTPS on port 443 with a trusted
   DNS certificate. Accept only `POST /v1/responses`, preserve Authorization,
   disable retries, response buffering and sensitive logging, and enforce
   rate and size limits. Restrict ingress to the intended callers and gateway
   egress to the configured workspace on HTTPS. Never expose the HTTP listener.

The gateway obtains a token at `/oidc/v1/token` on demand, renews it within
60 seconds of expiry and calls `/ai-gateway/mlflow/v1/responses` on the same
workspace. A rejected token (401) clears the cache for the next call.
The gateway returns an empty 502 on upstream HTTP failures and never retries
inference. A failed stream may close abruptly. Check provider audit records
before retrying a request with an unknown outcome.

## Connect Dedicated OpenClaw on OpenShell

**Before you deploy**, review the [transport limits](../../../docs/reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints).
Every process in the Sandbox can use the approved route. OpenShell can inject
the key into a matching plaintext request even when the gateway accepts only
HTTPS. Require independent transport enforcement before injection or keep the
example offline.

1. Approve a Namespace Static Template for exactly `POST` on
   `inference.example.com:443` at `/v1/responses`. Substitute your gateway DNS
   name. [Register a static Source](../../../docs/reference/credential-sources/managed-static.md#register-a-source)
   with its `connectionTemplateId` and the raw team key. Omit
   `config.provider_preset` from the linked example. Keep both Databricks
   credentials exclusively at the gateway.
2. Follow [Deploy an Agent](../../../docs/reference/credential-sources/managed-static.md#deploy-an-agent-with-the-source).
   Set `models.providers.openai.api` to `openai-responses` and `baseUrl` to
   `https://inference.example.com/v1`. OCE appends `/responses`. Set the model
   ID to `catalog.schema.team_model` and use `openai/catalog.schema.team_model`
   in both Agent defaults. Use the same Source ID in `credentialSources` and
   `harnessAuth`.

Rotate a team key during a maintenance window. Stop traffic, replace the
gateway secret, restart the process, [update the Source](../../../docs/reference/credential-sources/managed-static.md#update-a-source)
and redeploy affected Agents before restoring traffic. Restart after rotating
the OAuth secret too.

## Scope

The gateway accepts a stream only after a `response.completed` or
`response.incomplete` event. An interrupted stream can contain partial output.

Use a trusted team and review model permissions, input content and tool use.
The gateway accepts the top-level fields listed in [gateway.ts](gateway.ts)
and only function tool declarations. It does not validate every Responses field or
isolate individual users. It supports JSON (1 MiB request, 8 MiB reply) and
single-line JSON SSE events (up to 1,048,576 UTF-16 code units per line), with a
three-minute upstream deadline. WebSockets, Chat Completions and custom
provider headers are unsupported. Verify TLS, streaming, tool compatibility
and a real Agent turn in your environment before relying on this example.
