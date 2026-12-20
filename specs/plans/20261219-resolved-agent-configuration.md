---
rfc: ../rfcs/20261219-resolved-agent-configuration.md
---

# Implementation plan: review an Agent configuration before deployment

- **ID:** RFC-20261219-resolved-agent-configuration
- **Delivery status:** In progress
- **Owner:** stevenlee-oai
- **Authority:** [Resolved Agent configuration](../rfcs/20261219-resolved-agent-configuration.md)
- **Source baseline:** `0b3d4a448532158b2963612c60493d3688150930`

## Outcome and scope

An administrator can review the saved settings and the settings OCC derives,
then ask OCC to deploy only that result. For example, an administrator can
change a Connection Template without changing the Agent's Configuration
generation. A deployment that specifies the old review must refuse the new routes.

Phase 1 adds an HTTP review and records the inputs for each new Agent revision.
OCC resolves the draft on read. The Agent still references a reusable
Configuration. This phase does not change how editors save it, add a Console
policy tester, change Driver enforcement or create revisions for live edits.

## Implementation

1. Add the [review type](../../packages/contracts/src/agent-configuration.ts)
   to the exact Agent and Agent revision reads. Keep ordinary reads and lists
   unchanged. Authorize each resource separately. Show Source names and
   injection rules in context, never private credential material.
2. Reuse [deployment admission](../../packages/occ/src/agent-deployment-admission.ts)
   to resolve saved settings with the default deployment options. A review
   must not provision runtime credentials or enqueue work. Do not issue a
   review ID when the caller cannot inspect the complete result.
3. Check an optional `expectedReviewId` against the result of fresh admission.
   Recheck permissions even on a match. On success, save authored settings and
   Source names with the [revision](../../packages/occ/src/state/postgres-revisions.ts).
   Read that revision without consulting today's draft or Source names.
   Keep review fields out of the execution inputs that Drivers receive.
4. Document the [HTTP procedure](../../docs/guides/topics/agent-revisions.md#review-before-deployment-with-the-http-api),
   [deployment contract](../../docs/reference/agents/deployment.md#configuration-review)
   and [review flow](../../docs/flows/agent-configuration-review.md).

## Verification

Use the [PostgreSQL Agent workflow](../../tests/integration/postgres-agent-sandbox-policy-draft.test.ts)
with the [test database](../../docs/testing/postgresql.md). Check these outcomes:

- A Template edit changes the review ID without changing the authored settings.
  A stale request creates no revision or work. A matching request saves both
  views. Editing the draft afterward does not change the saved review.
- A reader without Configuration access can see the policies but cannot read
  the draft documents or obtain the review ID. Removing Agent access blocks
  the draft but not a separately authorized revision. Removing revision
  access hides its review. Neither review reads a credential value.
- A policy the selected Drivers cannot support yields an explanation instead
  of a deployable result.

## Delivery record

The integration uses selected Drivers with controlled Kubernetes and Workspace
calls. It cannot establish which requests reach a service or receive a
credential. The [RFC acceptance checks](../rfcs/20261219-resolved-agent-configuration.md#acceptance-criteria)
still need separate Console, worker, live Driver and service evidence.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-20 02:52: Scope the first API and storage changes (authoring-run/b771bed5-6130-45c4-9d13-a5622411f9b5 - 0b3d4a448532158b2963612c60493d3688150930).
