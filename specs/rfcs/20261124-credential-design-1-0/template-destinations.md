---
rfc: index.md
---

# One destination format for Connection Templates

Use one destination per host, port and path. An administrator can select
both `GET` and `POST` on the same row. Previously, static keys required two
rows while manual OAuth used one. OCC and Plugin Drivers had to check both
formats.

## Template model and examples

An administrator names a Template and chooses its scope.
**Authentication method** sets `mode` (`static` or `oauth`). For OAuth,
**OAuth configuration** sets `oauthMetadata.setup` (`manual` or `mcp_discovery`). The separate OAuth
Client's `tokenEndpointAuthMethod` controls how OCC authenticates to the issuer.

OCC saves the settings in an immutable version. Both modes share one
destination type. The [settings types](../../../packages/contracts/src/connection-templates.ts)
below omit read-only modifiers and some OAuth fields.

```ts
interface ConnectionEndpoint {
  host: string;
  port: number;
  path: string;
  methods?: string[];
}

interface OAuthTemplateMetadata {
  setup: "manual" | "mcp_discovery";
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
}

interface TemplateBase {
  destinations: ConnectionEndpoint[];
}
interface StaticTemplateSettings extends TemplateBase {
  mode: "static";
}
interface OAuthTemplateSettings extends TemplateBase {
  mode: "oauth";
  oauthMetadata: OAuthTemplateMetadata;
}

type ConnectionTemplateSettings = StaticTemplateSettings | OAuthTemplateSettings;
type ConnectionTemplateVersion = ConnectionTemplateSettings & {
  templateId: string;
  version: number;
  createdAt: string;
};

interface ConnectionTemplate {
  id: string;
  namespaceId?: string;
  displayName: string;
  current: ConnectionTemplateVersion;
  createdAt: string;
}
```

These are `POST /connection-templates` request bodies. Omit `namespaceId` for
an Installation-wide Template. On read, the name stays at `data.displayName`
and the settings appear under `data.current`. A rename keeps the version.
Changing the allowed methods creates a version for the next deployment.
Changing `mode` requires a new Template.

### Static key

One row permits two requests. The key belongs to the Credential Source.

```json
{
  "displayName": "Reports key",
  "mode": "static",
  "destinations": [
    { "host": "reports.example.com", "port": 443, "path": "/reports", "methods": ["GET", "POST"] }
  ]
}
```

### Manual OAuth

OCC exchanges the authorization code at `tokenUrl`. The Agent can use the
resulting token only for `GET /reports` on the Reports API.

```json
{
  "displayName": "Reports account",
  "mode": "oauth",
  "oauthMetadata": {
    "setup": "manual",
    "issuer": "https://identity.example.com",
    "authorizationUrl": "https://identity.example.com/authorize",
    "tokenUrl": "https://identity.example.com/token",
    "scopes": ["reports.read"]
  },
  "destinations": [
    { "host": "reports.example.com", "port": 443, "path": "/reports", "methods": ["GET"] }
  ]
}
```

### OAuth with MCP discovery

The administrator selects the server and issuer. OCC verifies the issuer,
discovers the OAuth endpoints and derives `current.destinations` from the
server URL. The request does not supply a second list of destinations.

```json
{
  "displayName": "Reports MCP",
  "mode": "oauth",
  "oauthMetadata": {
    "setup": "mcp_discovery",
    "issuer": "https://identity.example.com",
    "serverUrl": "https://reports.example.com/mcp",
    "scopes": ["reports.read"]
  }
}
```

For a shared grant, replace `serverUrl` and `scopes` inside `oauthMetadata`
with the following field. Each selected server can receive the token with
all granted scopes. This is still OAuth, not a separate mode.

```json
{
  "mcpServers": [
    { "serverUrl": "https://reports.example.com/mcp", "scopes": ["reports.read"] },
    { "serverUrl": "https://tickets.example.com/mcp", "scopes": ["tickets.read"] }
  ]
}
```

### Next mode: Google Workload Identity Federation

[The WIF follow-up](https://github.com/openclaw/openclaw-enterprise/pull/8913)
would add this variant to `ConnectionTemplateSettings`. It uses the same
explicit destination rules as a static key. Each Namespace selects its
`serviceAccountEmail` on the Credential Source, not on the shared Template.

```ts
interface GcpWorkloadIdentityTemplateSettings extends TemplateBase {
  mode: "gcp-workload-identity";
}
```

[GitHub App Repository Access](github-app-template-policy.md) stays separate.
OCC checks each Agent's repository grants even when Agents share an
installation token.

## Interface changes

### APIs

The [Connection Template API](../../../docs/reference/connection-templates.md)
requires explicit methods for static keys.
Manual OAuth may omit methods for plugin use: only requests the plugin
declares are eligible. Omission never authorizes direct attachment or
model inference. For MCP OAuth, OCC derives destinations from the approved
servers. When adding, changing or removing a shared server list, include
`expectedVersion` on `PATCH`. OCC rejects a stale edit with `409`.

### IAM

No changes.

### Database entities

No schema change. The PostgreSQL adapter stores one entry per static HTTP
request and groups the entries by host, port and path on read. The OAuth
version table keeps the setup choice in its existing `mode` column.
OAuth renewal still uses the version saved at consent.

### Driver contracts

OCC passes the revised `ConnectionTemplateVersion` to
[PluginDriver](../../../docs/reference/drivers/plugin.md#credential-slots)
for credential choices, validation and MCP tool discovery. The Template
contains no credential values.

OCC checks each HTTP request against the Plugin declaration and the Template.
If a Plugin declares `GET` and `DELETE` on `/reports` at `reports.example.com`,
the static example permits only `GET`. The Plugin did not declare `POST` and
the Template did not approve `DELETE`.

## Simplifications

Converting only in the Console would leave two permission checks in OCC and
each Plugin Driver. Use one representation through admission instead. Keep
consumer-specific checks, such as requiring an explicit inference POST.

## Acceptance Criteria

- **AC-1:** An Installation administrator saves two methods on one static
  destination through the API backed by PostgreSQL. Reading the Template
  returns one row. Reordering the methods does not create a version.
  Removing a method creates a version and excludes that request at the next
  Agent deployment.
- **AC-2:** A manual OAuth Template without methods still works with a
  matching plugin but cannot authorize direct access. A static Template
  without methods fails validation. Verify both through OCC and check that
  MCP discovery cannot add an unapproved recipient.
