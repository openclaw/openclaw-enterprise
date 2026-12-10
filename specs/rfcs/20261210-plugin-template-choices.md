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

Allow the [Namespace Template list](../../apps/controller/src/http/connections.ts) to select a plugin and credential slot together. OCC filters visible Templates by the slot's trusted OAuth endpoints and requires at least one overlapping credentialed request. This lets a Template grant just one operation. Requests without a filter retain their current behavior.

### IAM

No changes. The existing Source creation and Namespace checks apply. Listing a choice grants no access.

### Database entities

No changes.

### Driver contracts

The [Plugin Driver](../../packages/contracts/src/drivers/plugin/index.ts) can declare a manual OAuth slot's trusted endpoints and credentialed request matches before an account exists. OCC compares these requirements with each current Template. Only enabled Drivers participate. An unknown or ambiguous slot yields no choices.

## Simplifications

Use the same matching rule when verifying an existing Source. Keep provider declarations in the Driver and eliminate manual OAuth matching from the Console. MCP discovery and static keys retain their own connection flows.

## Acceptance Criteria

Offer an inbox-only Graph Template. Exclude an Azure-only Template with the same issuer and a Template mixing two trusted endpoint sets. Refresh choices after edits and retain the Template version check at consent. Agent admission still checks the actual binding and permitted routes.
