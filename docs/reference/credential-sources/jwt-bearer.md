# JWT Bearer grants

Under **Credentials → Connection templates**, choose **OAuth** and set
**Grant type** to **JWT Bearer**. TokenService exchanges a signed JWT for
an access token without browser sign-in or a callback.
The grant type cannot change after you save the Template.

## Configure the Template

Set `mode: "oauth"`, `oauthMetadata.setup: "manual"` and
`oauthMetadata.grantType: "jwt_bearer"`. Enter the token URL, audience, subject
mode, scope placement and scopes under `oauthMetadata`. The Google preset
sets the token URL and audience, omits the subject and puts scopes in the
assertion. Add the scopes your service needs. You can edit these settings
for another issuer.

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
