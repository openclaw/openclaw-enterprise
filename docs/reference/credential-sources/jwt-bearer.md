# JWT Bearer service accounts

Use **Credentials → Connection templates → OAuth → JWT Bearer (service account)**
to configure a signed grant instead of browser consent. No callback is needed.
The grant type cannot change after you save the Template.

## Configure the Template

Set `mode: "oauth"`, `oauthMetadata.setup: "manual"` and
`oauthMetadata.grantType: "jwt_bearer"`. Enter the token URL, audience, subject
mode, scope placement and scopes under `oauthMetadata`. The Google preset
sets the token URL and audience, omits the subject and puts scopes in the
assertion. Add the scopes your service needs. You can edit these settings
for another issuer.

For [saved Model Providers](../drivers/kubernetes-compute/model-provider.md#saved-model-providers),
use an Installation-wide Template. Approve the inference `POST` in
`destinations`, not the token endpoint. The signing Client can still be
Namespace-scoped.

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

Select the ready Source for a saved Model Provider. Both the Client's approved
version and the current Template must allow the inference request.
A JWT Bearer Source does not grant direct or Plugin access.
If issuance fails before OCC saves the Source, correct the settings and retry.
After an uncertain save, check the Source list first.
