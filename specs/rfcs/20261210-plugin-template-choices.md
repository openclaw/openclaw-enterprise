---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Check plugin destinations before OAuth consent

## Summary

A Microsoft Graph account and an Azure Management account can share every sign-in URL. Choosing a Template limited to Azure Management can complete consent but leave the Agent without a usable Graph account. OCC should check destination coverage before offering a manual OAuth Template.

## Interface changes

### APIs

Allow the [Namespace Template list](../../apps/controller/src/http/connections.ts) to select a plugin and credential slot together. OCC offers a visible manual OAuth Template when it covers at least one credentialed request for the slot. This lets a Template grant just one operation. Requests without a filter retain their current behavior.

### IAM

No changes. The existing Source creation and Namespace checks apply. Listing a choice grants no access.

### Database entities

No changes.

### Driver contracts

The [Plugin Driver](../../packages/contracts/src/drivers/plugin/index.ts) declares the slot's credentialed requests before an account exists. The manual slot identifies its connection flow without specifying an issuer or OAuth endpoints. OCC compares the requests with each current manual Template's destinations. Only enabled Drivers participate. An unknown or ambiguous slot yields no choices.

## Simplifications

Use the same matching rule when verifying an existing Source. Administrators configure trusted OAuth endpoints on the Template. Client eligibility, consent version checks, callback verification and Source qualification remain in force. Destination coverage alone cannot prove that a provider will honor a requested scope. MCP discovery and static keys retain their own connection flows.

## Acceptance Criteria

Offer an inbox-only Graph Template, including one configured for a specific tenant. Exclude an Azure-only Template with the same issuer. Refresh choices after edits and retain the Template version check at consent. Agent admission still checks the actual binding and permitted routes.
