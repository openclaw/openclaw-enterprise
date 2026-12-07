# Use the ChatGPT Backend (experimental)

> **Experimental / work in progress.** This guide covers the current managed
> service-account workflow. Read the [Backend scope and limits](../../reference/backends.md)
> before configuring it.

The ChatGPT Backend lets an Installation issue ChatGPT service-account
credentials for dedicated Codex Agents. It manages accounts and credentials;
it does not choose the model or route inference. If you already have an OpenAI
API key, use [Agent model authentication](../../reference/agents.md#harness-authentication)
instead; you do not need a Backend.

## Before you start

An Installation operator needs Kubernetes Compute, PostgreSQL, the upstream
workspace ID, and an admin key authorized for that workspace with
`chatgpt.enterprise.service_account.write`. The key must be available to the OCC
API as a mounted file. Only one ChatGPT Backend is supported per Installation.

To issue a token, the caller needs `update` on the account and permission to
create Credential Sources in its Namespace. To use the token, the Agent
operator needs `operate` on that Source. See
[service-account permissions](../../reference/service-accounts.md#account-ownership-and-authorization).

## Configure and use the Backend

1. As the Installation operator, add the ChatGPT Backend and matching
   `service_account` Driver to the trusted Installation YAML. In production,
   configure the Helm Secret mount and confirm that API Pods can reach
   `api.chatgpt.com:443`. The Helm value only permits a destination; it does not
   configure a forward proxy. Follow the [Installation settings](../../reference/backends.md#installation-configuration)
   and [production networking requirements](../../reference/backends.md#production-packaging-and-verification).
2. Confirm that the Backend appears in `GET /backends`. This requires
   `administer` on the Installation and checks OCC configuration only; it does
   not call ChatGPT or validate the admin key.
3. In the Agent's Namespace, create a service account with
   `POST /namespaces/:namespaceId/service-accounts` and a body such as
   `{"name":"support-model"}`. Save the returned `data.id`. Then issue its credential
   separately with
   `POST /namespaces/:namespaceId/service-accounts/:serviceAccountId/credentials`
   and the body `{}`. Both requests return `201`. Use the
   [verification example](#verify-backend-access) for the second request. See the
   [service-account lifecycle](../../reference/service-accounts.md#account-and-credential-lifecycle).
4. Use the returned `data.credentialSourceId` in both fields below when you
   [bind the Source](../../reference/credential-sources.md#bind-a-source-to-an-agent)
   to a Dedicated Codex Agent in the same Namespace.

   ```json
   {
     "harnessAuth": { "method": "credential_source", "sourceId": "<source-id>" },
     "credentialSources": [{ "sourceId": "<source-id>" }]
   }
   ```

5. Deploy the saved Agent and [verify the production Agent](../deploy/production-agents.md#verify-production-workloads).
   For a trusted-proxy gateway, [verify a model response](../operate/model-verification.md).
   Backend credential issuance does not prove the Agent can use it; only a
   real model response verifies that path.

## Verify Backend access

In a shell with Node.js, set `OCC_URL` to the approved HTTPS origin,
`OCC_SERVICE_KEY_FILE` to an owner-readable [OCC service API key file](../http-api.md#set-up-the-connection),
`OCC_NAMESPACE` to the Namespace ID, and `SERVICE_ACCOUNT_ID` to the account ID
from step 3. For a private certificate authority, set `NODE_EXTRA_CA_CERTS` to
its PEM bundle. This command issues a real token. Run it once per account.
It prints only the OCC account and Source IDs.

```bash
: "${OCC_URL:?set the approved HTTPS OCC origin}"
: "${OCC_SERVICE_KEY_FILE:?set the path to the OCC service API key response}"
: "${OCC_NAMESPACE:?set the Namespace ID}"
: "${SERVICE_ACCOUNT_ID:?set the account ID returned by OCC}"
export OCC_URL OCC_SERVICE_KEY_FILE OCC_NAMESPACE SERVICE_ACCOUNT_ID
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";

const origin = new URL(process.env.OCC_URL);
if (origin.protocol !== "https:") throw new Error("OCC_URL must use HTTPS");
const { data: { key } } = JSON.parse(readFileSync(process.env.OCC_SERVICE_KEY_FILE, "utf8"));
if (typeof key !== "string" || !key.trim() || /[\r\n]/.test(key)) throw new Error("Invalid OCC service key file");
const namespace = encodeURIComponent(process.env.OCC_NAMESPACE);
const account = encodeURIComponent(process.env.SERVICE_ACCOUNT_ID);
const url = new URL(`/namespaces/${namespace}/service-accounts/${account}/credentials`, origin);
const response = await fetch(url, {
  method: "POST", redirect: "error", body: "{}",
  headers: { "x-api-key": key, "content-type": "application/json" },
});
const body = await response.json().catch(() => ({}));
const credentialSourceId = body?.data?.credentialSourceId;
if (response.status !== 201 || typeof credentialSourceId !== "string" || !credentialSourceId.startsWith("cs_") ||
    body?.data?.id !== process.env.SERVICE_ACCOUNT_ID) {
  const requestId = typeof body?.meta?.requestId === "string" && /^req_[a-z0-9_-]+$/i.test(body.meta.requestId)
    ? body.meta.requestId : "unavailable";
  throw new Error(`Credential issuance was not confirmed (HTTP ${response.status}, request ID ${requestId})`);
}
console.log(JSON.stringify({ id: body.data.id, credentialSourceId }));
JS
```

A `credentialSourceId` confirms that OCC recorded the issued token as a Source.
If the request times out or returns `409`, read the account before retrying.
Use `GET /namespaces/:namespaceId/service-accounts/:serviceAccountId` with
`read` on that account. If `data.credentialSourceId` is present, use it.
Each account can issue only one token. To check new network settings, issue
a token for a new account.

## Troubleshoot

- **`403` from OCC:** check the exact Namespace, account, or Installation
  permission for the operation. Provider-side authorization is separate.
- **`404` from OCC:** check that the account exists in the Agent's exact
  Namespace.
- **`409 RESOURCE_CONFLICT` on deployment:** check the
  [Codex PAT Source requirements](../../reference/credential-sources.md#use-a-codex-pat-source).
- **`409 SERVICE_ACCOUNT_DRIVER_NOT_CONFIGURED` when issuing a token or
  deleting an account:** the Installation has no ChatGPT Backend (`GET /backends`
  lists none). Complete step 1, then retry. Deleting an account that holds an
  issued token needs the same Backend (same `backendId`) to revoke that token.
  If that Backend is gone for good and no ChatGPT Backend is configured,
  [force the delete](../../reference/service-accounts.md#force-delete-when-the-backend-is-gone)
  and revoke the token at the provider.
- **`503 DEPENDENCY_UNAVAILABLE` when issuing:** the selected ServiceAccount
  Driver failed or does not match its Backend. Have the network operator check
  API Pod DNS and the destination allowed by the NetworkPolicy; also check the
  mounted admin key's workspace and scope, and whether TokenService can
  store the token. Use the OCC request ID to find the API log entry
  `http.dependency_unavailable`. Check [failed issuance](../../reference/service-accounts.md#failures-and-current-limitations)
  before you retry. Keep the key and token private.
- **An existing credential stopped working:** expired credentials do not refresh
  automatically; issuing a second credential on the same account returns `409`.
  Create a replacement account, issue its credential, rebind and redeploy
  affected Agents, then delete the old account after nothing references it.
  See [service-account limits](../../reference/service-accounts.md#failures-and-current-limitations).

## Related

- [Backends reference](../../reference/backends.md)
- [Kubernetes Compute](../../reference/drivers/kubernetes-compute.md)
- [Agent model authentication](../../reference/agents.md#harness-authentication)
