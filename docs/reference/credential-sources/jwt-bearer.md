# JWT Bearer grants

Under **Credentials → Connection templates**, choose **OAuth** and set
**Grant type** to **JWT Bearer**. TokenService exchanges a signed JWT for
an access token without browser sign-in or a callback.
The grant type cannot change after you save the Template.

You can attach the Source directly or select it for a Plugin without a Model
Provider.

## Configure the Template

Set `mode: "oauth"`, `oauthMetadata.setup: "manual"` and
`oauthMetadata.grantType: "jwt_bearer"`. Enter the token URL, audience, subject
mode, scope placement and scopes under `oauthMetadata`. The Google preset
sets the token URL and audience, omits the subject and puts scopes in the
assertion. Add the scopes your service needs. You can edit these settings
for another issuer.

In `destinations`, approve the requests that can receive the access token,
not the endpoint that issues it.

- **Direct API:** Specify HTTP methods on every destination. Review the
  [direct binding limits](../credential-sources.md#bind-a-source-to-an-agent).
- **HTTP Plugin:** The Plugin must declare each request. If you omit `methods`
  on a destination, every method the Plugin declares there can qualify,
  including writes. This option applies only to HTTP Plugins.
- **Managed MCP:** Explicitly allow `POST` to the MCP server path.
  Approve any additional methods needed for [tool discovery](../drivers/plugin.md#credential-slots).
- **[Saved Model Provider](../drivers/kubernetes-compute/model-provider.md#saved-model-providers):**
  Use an Installation-wide Template and explicitly allow the inference `POST`.
  The signing Client can still be Namespace-scoped.

## TokenService requirements

- **OCC TokenService** supports Installation and Namespace signing Clients.
  It verifies the bearer token, expiry and returned scopes.
- **OpenShell TokenService** uses a Namespace Workspace Secret. Its Gateway
  requires the token URL as audience, at least one scope in the JWT and no key ID.
  It trusts the issuer to honor the requested scopes and token type. If the
  issuer omits the expiry, the Gateway uses its configured lifetime.

For either Driver, OCC verifies a replacement key against the approved token
URL before rotation. OCC must reach the issuer and receive a bearer token
with a positive lifetime and compatible scopes. If verification fails, the
existing key stays in use.

## Register a signing Client

On the saved Template, choose **Register client**. Check the
version, token URL, claims, scopes and destinations before selecting the RSA
private key file. For Google, enter the service account email as **Issuer**.
Supply a subject only if the Template requires one.

The API uses `POST /credential-clients` with `kind: "oauth2-signing"`,
`displayName`, `issuer`, `connectionTemplateId`, `connectionTemplateVersion`
and write-only `privateKey` (PEM). Include `namespaceId`, `subject` and `keyId`
when applicable. To change the identity, key ID or approved settings, register
a new Client. To replace only the key, rotate it under **Credential clients**.

## Enroll a Namespace Source

An Installation administrator with Namespace Source creation
permission can select the Template and Client in **Create Credential Source** or
**Create Agent → Add new credential**. The API accepts `type: "oauth2-jwt-bearer"`,
`name`, `connectionTemplateId` and `clientId` at
`POST /namespaces/{namespaceId}/credential-sources`.

If issuance fails before OCC saves the Source, correct the settings and retry.
After an uncertain save, check the Source list first.

## Use the Source on an Agent

Choose the ready Source under **Direct API credentials**, in a
[Plugin credential slot](../../guides/topics/openclaw-plugins.md#select-a-plugin-and-account)
or under **Model credential** for a saved provider. For direct access, assign
a placeholder such as `REPORTS_TOKEN`. The Agent receives neither the signing
key nor the signed assertion.

OCC permits only requests that both the signing Client’s saved Template
version and the current version allow. It checks host, port, path and method.
For example, if the Client approved `GET` and `PUT` on `/reports` and an
administrator changes the Template to `GET` and `POST`, only `GET` remains.
OCC rejects a binding with no approved requests.

Each Agent revision keeps its approved requests across token renewals.
Deploy a new revision to apply a narrower Template. To expand access beyond
the Client’s approval, register a new Client and enroll a new Source.
