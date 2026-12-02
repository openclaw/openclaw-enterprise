---
rfc: index.md
---

# Authorize hosted plugin requests for a dedicated Codex Agent

A dedicated Agent can complete a model turn with a managed Codex PAT and still fail on its first native plugin search. The model preset admits seven account and model requests. The recorded catalog lets the operator select Linear without a discovery credential. The subsequent native operations need the Agent's PAT.

## Proposed decision

Give the selected Plugin Driver an optional contract to describe the native account requests for the Agent's saved plugin selections. The Codex implementation owns each HTTP method, host and path. It resolves exact detail and install paths from trusted catalog identities. Unknown identities fail admission. OCC calls the Driver during dedicated PAT deployment, binds its requests to the executable admitted for the model, and checks each grant against the Installation ceiling. It stages the additional requests in the existing PAT binding. A second credential projection is unnecessary.

With an enabled hosted plugin, allow catalog search, installed-state lookup and selected release reads. Allow installation only for enabled remote IDs. For hosted apps, admit the exact app metadata and MCP transport requests. Codex continues to check app identity, enabled tools and review policy. The shared MCP endpoint transports operations for multiple apps. An HTTP rule cannot enforce the choice of tool inside that request. Package downloads use credential-free, read-only access on approved hosts. With zero enabled selections, native startup skips remote discovery and admission adds no plugin requests.

This proposal extends the [PAT transport exception](tokenservice-cutover-contract.md#source-lifecycle) to the exact authenticated plugin requests for that Agent. Native substitution can also send the PAT on a matching plaintext request on port 443. The Installation ceiling and executable restriction apply to each request. Review this extension before merge. Controller catalog discovery and external account connection keep their existing authority.

## Interface changes

### API

No changes.

### IAM

No changes.

### Database entities

No changes. The revision records its admitted request policies.

### Driver contracts

The Plugin Driver can return account request requirements for a selected deployment. It receives no PAT. Sandbox network-policy admission accepts an optional artifact consumer. OCC supplies the selected executable for a staged PAT deployment with an enabled hosted plugin. It selects no consumer for a standalone dedicated Codex Agent without an enabled plugin, regardless of its model credential. OpenShell removes its named artifact rules when there is no consumer. Otherwise it qualifies those Installation rules and narrows them to that executable before freezing the revision defaults. The Proxy uses the existing request and binding contracts.

## Simplifications

Reuse the model binding, revision policy and native tool controls. Adding these routes to the model preset would grant them to every model-only Agent. A catalog subtree grant would also permit installation of an unselected plugin.

## Acceptance criteria

Deploy a model-only Agent and confirm that plugin requests are denied. Select an enabled hosted plugin and verify its exact authenticated routes on the selected executable, including denial outside the ceiling. Confirm that package downloads receive no PAT. Verify a selected read-only Linear tool through the deployed Agent and compare its result with an authorized read of the same workspace.
