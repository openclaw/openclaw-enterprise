---
rfc: ../rfcs/20261221-console-native-git-pat.md
---

# Implementation plan for Console setup of native Git with a GitHub PAT

- **ID** RFC-20261221-console-native-git-pat
- **Delivery status** In progress
- **Owner** russellb
- **Authority** [Console native Git proposal](../rfcs/20261221-console-native-git-pat.md)
- **Source baseline** `fedce5300c3c98b2867b5c36e96dd9c832fa68f4`

## Outcome and scope

An administrator enrolls a token and approves repositories for its Namespace.
An Agent editor selects approved Git access and deploys, using the Console for
each step. The [RFC acceptance criteria](../rfcs/20261221-console-native-git-pat.md#acceptance-criteria)
define the result and the required evidence.

## Contract and source touchpoints

- Use the [managed Source API](../../apps/controller/src/http/credential-sources.ts)
  and [Source dialog](../../apps/controller/src/console/credential-source-dialog.mts)
  for enrollment.
- Add the approval to [repository policy](../../packages/occ/src/repository-policy.ts).
  Follow the current [Console-managed policy composition](../../apps/controller/src/composition/live-repository-policy.ts)
  and reuse [native Git admission](../../apps/controller/src/composition/github-repository-admission.ts).
- Extend the [Agent repository editor](../../apps/controller/src/console/agents/repositories.mts).
  Use the [Worker credential delivery](../../apps/controller/src/worker.ts) and
  native Provider lifecycle.

## Implementation

1. Extend existing repository policy for PAT-backed approval and withdrawal.
   Reuse Installation repository administration and verify repository identity
   before applying an existing Installation limit. Use the current version
   checks and check Source deletion against approvals.
2. Resolve repository options and draft selections through the same policy.
   Preserve the Source and Agent authorization checks on save for both the
   caller and Agent principal. Reuse deployment admission, the Worker Provider
   write fence, and copy retirement.
3. Connect enrollment, approval and Agent selection using the existing Console
   credential and repository controls. Preserve existing App and registry modes.
   Add Storybook scenarios for no approvals, stale policy, missing authority,
   and saved and deployed access.
4. Update the [PAT setup guide](../../docs/guides/repository-credentials/repository-token.md),
   [Console repository reference](../../docs/reference/console/repository-access.md),
   and [Agent repository flow](../../docs/flows/agent-repository-credentials.md).
   Regenerate the OpenAPI reference and check permissions and database entities
   against their owning sources.

## Verification

| Criteria       | Check                                                                                                                                                                                                                                                                        | Result  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| AC-1 and AC-2  | Exercise the Agent workflow with real PostgreSQL, a supported OpenShell installation and an authorized fine-grained test PAT on private GitHub repositories. Use a disposable branch for Write.                                                                              | Pending |
| AC-3 and AC-4  | Extend the existing [PostgreSQL repository admission workflow](../../tests/integration/postgres-staged-github-source-admission.test.ts) with approvals, concurrent policy edits, authorization and withdrawal. Verify renewal and retirement in the real OpenShell workflow. | Pending |
| AC-5           | Exercise native GitHub App and configured PAT paths through the Agent workflow.                                                                                                                                                                                              | Pending |
| Console states | Rebuild Storybook and capture desktop screenshots and a short recording of enrollment, approval and deployment selection. Report simulated UI proof separately from hosted-equivalent runtime results.                                                                       | Pending |

Register real-runtime coverage in the repository QA matrix. Use existing
authorized credentials and test-owned resources for all Git verification.

## Open decisions

- The GitHub Backend must establish repository identity for Installation limits
  without requiring a GitHub App. The current PAT routes match GitHub owner and
  repository names. Review how the approved immutable ID binds to the route
  after a rename or transfer before enabling Console-managed approvals.

## Delivery record

The configured-registry path has Console enrollment, effective access
discovery, and draft selection. The PostgreSQL admission test verifies an exact
Source read denial, the effective Read ceiling, and the admitted Git-only
revision. Storybook previews exercise enrollment and selecting and saving
Read-only Git. Live Git and registry-free approval remain pending.

## Manual Notes

## Changelog

- 2026-12-21. Added Console setup with a configured registry.
- 2026-12-21. Clarified PAT scope and reuse of existing authorization controls.
- 2026-12-21. Drafted against `fedce5300c`.
