---
rfc: index.md
---

# One destination format for Connection Templates

An administrator who allows `GET` and `POST` on one path must enter two rows for
a static key but only one for manual OAuth. Every caller that checks the
Template has to understand both formats.

Every Template has a `mode` and a list of `destinations` where an Agent can
use the credential. Only `mode: "oauth"` has `oauthMetadata`. Its `setup` field
distinguishes manual configuration from MCP discovery. New modes can add
their own settings without changing the destination format.

```json
{
  "displayName": "Reports",
  "mode": "static",
  "destinations": [
    { "host": "reports.example.com", "port": 443, "path": "/reports", "methods": ["GET", "POST"] }
  ]
}
```

## Interface changes

### APIs

Create and update requests and the current version returned by the
[Connection Template API](../../../docs/reference/connection-templates.md)
use the same field names. Static destinations require explicit methods.
Manual OAuth may omit methods for plugin use: only requests the plugin
declares are eligible. Omission never authorizes direct attachment or
model inference. For MCP OAuth, OCC derives destinations from the approved
servers. Rename-only edits do not change the version.

### IAM

No changes.

### Database entities

No changes. OCC reads and writes the existing immutable version records.
OAuth renewal still uses the version saved at consent.

### Driver contracts

OCC passes the revised `ConnectionTemplateVersion` to
[PluginDriver](../../../docs/reference/drivers/plugin.md#credential-slots)
for credential choices, validation and MCP tool discovery. Drivers read
`mode` and check the destination's method list instead of
choosing a matching algorithm by credential type. A deployed request still
has a single method. No credential values cross this interface.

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
