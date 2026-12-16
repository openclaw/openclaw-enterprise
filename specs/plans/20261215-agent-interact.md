---
rfc: ../rfcs/20261215-agent-interact/index.md
---

# Give Agent chat its own permission

- **ID** RFC-20261215-agent-interact
- **Delivery status** Planned
- **Owner** OpenClaw Enterprise maintainers
- **Authority** [Chat permission decision](../rfcs/20261215-agent-interact/index.md)
- **Source baseline** [e9559f8ea](https://github.com/openclaw/openclaw-enterprise/commit/e9559f8ead55cf021fe11564801630b0af9fd1c0)

## Outcome and scope

A colleague can use native chat without access to direct Agent operations.
A service can use HTTP chat with the same grant. Preserve the
[decision matrix](../rfcs/20261215-agent-interact/index.md#proposal) for each
Agent, including admin precedence in the browser. Keep the existing Gateway
scopes, shared history, tool authority and checks for settings.

## Implementation

### 1. Qualify readers

1. Extend [stored policy validation](../../packages/occ/src/state/postgres-iam-policy.ts),
   [Native IAM](../../packages/iam/src/index.ts) and policy responses to preserve
   the new Agent permission. Keep public writes, startup input, seeds and
   authorization on the previous action set.
2. Test a populated database. Prove that the old APIs still work with a converted
   Role and that premature grants fail. Release this reader separately.
3. Run the [released controller check](../../docs/testing/postgresql.md#released-controller-compatibility)
   against the candidate below. Block the upgrade unless the API and worker can
   read the converted policy, including after restart. Keep old writers stopped
   when the new permissions take effect.

### 2. Convert policy and activate chat

1. Follow the [migration procedure](../rfcs/20261215-agent-interact/migration.md).
   Compare startup policy before reconciliation. Admit only the reviewed
   conversion for this upgrade and its verified resume. Record the migration
   and copy matching allows and denies in one transaction. Preserve every
   [binding and membership](../rfcs/20261215-agent-interact/grant-audit.md).
   Keep traffic closed on any mismatch.
2. Enable the new action in the shared contract, fresh administrator seed and
   sample Owner Role. Use the same accepted actions for reads and writes again.
   A new custom Role can omit chat. Reconciliation must honor that choice.
3. Update [Agent access checks](../../packages/occ/src/agent-queries.ts),
   browser and HTTP audit attribution, permission advice and generated API
   documentation. Default Console sharing to Chat. Preserve the separate
   confirmation for native administration.
4. Update [browser access](../../docs/flows/agent-native-admin.md),
   [HTTP chat](../../docs/flows/agent-http-chat.md), sharing, IAM, and upgrade
   instructions. Verify both transports before reopening. After independent
   policy edits, a controller that checks only `operate` cannot safely roll back.

## Verification

| [Criterion](../rfcs/20261215-agent-interact/index.md#acceptance-criteria) | Required proof                                                                                                                                                                                            | Result  |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| AC-1 Upgrade                                                              | Migrate populated PostgreSQL with configured, custom and unbound Roles. Compare every deny scope, then restart, revoke chat and upgrade again. Check stale inputs and resume after a failed rollout.      | Pending |
| AC-2 Ownership                                                            | Exercise direct and guided creation, Namespace ownership, retries, sibling isolation, missing Owner Role and revoked bindings. Use an Owner without native administration to expose a missing chat grant. | Pending |
| AC-3 Browser                                                              | Use real OIDC and the Gateway with both cookie modes. Verify sessions, copied links, denied operations, admin precedence and closure on revocation. Inspect the Share Agent stories and browser flow.     | Pending |
| AC-4 HTTP                                                                 | Use session and scoped service credentials for JSON and streaming turns. Verify exact Agent and Namespace checks, denial evidence, lost access during a turn, final revalidation and IAM failure.         | Pending |

## Delivery record

The reader release and cutover are separate delivery steps. A local check cannot
qualify a released controller image or a live model turn.

## Manual Notes

## Changelog

- 2026-12-16 22:56 UTC — Recorded release order and verification at `e9559f8ea`.
