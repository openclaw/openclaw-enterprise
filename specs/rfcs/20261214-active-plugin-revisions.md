---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# Keep idle MCP connections out of Agent revisions

An Agent owner may disable the last tool on a server and still want the plugin's skills. Keep the saved account in the draft for discovery. Omit that server and its credential binding from the next deployment. This amends the [plugin selection design](20261210-codex-imported-plugins.md).

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No schema changes. The revision records the settings the Agent will use. When checking plugin bindings, both stores recompute those settings from the locked draft and reject a mismatch.

### Driver contracts

The optional [Plugin Driver method](../../docs/reference/drivers/plugin.md#method-revision-selections) `revisionSelections(selections)` returns the settings for deployment. It must be deterministic and leave the draft unchanged. OCC uses the result for both credential grants and revision creation. Drivers that omit the method keep the entire selection.

## Simplifications

The Driver already understands its settings. Filtering there keeps MCP rules out of OCC and avoids deleting a saved account when an owner deselects a tool.

## Acceptance criteria

[#8585](https://github.com/openclaw/openclaw-enterprise/pull/8585) exercises both paths through the Agent API.

- **AC-1.** Deploy a plugin with skills after disabling the last tool on one server. The [PostgreSQL test](../../tests/integration/postgres-plugin-discovery.test.ts) verifies that the draft retains its account, the revision retains the release and only the other plugin receives its credential.
- **AC-2.** Deploy a plugin with active and idle servers. The [in-memory test](../../tests/integration/occ-api.test.mjs) verifies that the revision lists only the active server.
