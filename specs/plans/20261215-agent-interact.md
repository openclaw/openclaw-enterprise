---
rfc: ../rfcs/20261215-agent-interact/index.md
---

# Give Agent chat its own permission

- **ID** RFC-20261215-agent-interact
- **Delivery status** In progress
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

| [Criterion](../rfcs/20261215-agent-interact/index.md#acceptance-criteria) | Verified locally                                                                                                                                                                                                                                                       | Release check                                                                                                                 |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| AC-1 Upgrade                                                              | PostgreSQL 18.6 migrated populated, configured and unbound Roles. The checks covered matching deny scopes, collisions, rollback, replays, stale configuration, restart and revocation. The upgrade command exercised plan, apply and resume with simulated Kubernetes. | Rehearse with the exact released reader and candidate images. Compare the target policy and decisions under the write freeze. |
| AC-2 Ownership                                                            | Direct creation, guided provisioning, Namespace ownership, sibling isolation, missing Owner policy, retry and revoked bindings passed with PostgreSQL. Tests include an Owner without native administration.                                                           | Verify the installed Owner Role on the populated rehearsal before reopening.                                                  |
| AC-3 Browser                                                              | Console sharing, admin precedence, the browser launch flow and WebSocket renewal passed. PostgreSQL checks cover revocation, mode changes, outages and denial evidence.                                                                                                | Run real OIDC and Gateway turns with both cookie modes, copied links, forbidden writes and revocation.                        |
| AC-4 HTTP                                                                 | Session and scoped service key checks passed. PostgreSQL tests revoked bindings before JSON and streamed completion and exercised dependency failure.                                                                                                                  | Obtain live JSON and streaming replies with both credential types. Revoke access midstream and inspect audit evidence.        |

### Hosted verification

At `e2848f2cb`, the [Kubernetes Gateway run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50871520227/job/157019926444)
passed all six OIDC checks. An Owner created and deployed one Agent. Two
other people signed in through Keycloak. Both could read that Agent.

| Grant            | Native chat                                                  | HTTP chat                    | Stop Agent                              |
| ---------------- | ------------------------------------------------------------ | ---------------------------- | --------------------------------------- |
| `agent:interact` | Received a model reply                                       | Received a model reply (200) | Denied (403)                            |
| `agent:operate`  | Denied (403). A copied link and a new WebSocket also failed. | Denied (403)                 | Accepted (202). The Gateway Pod exited. |

The [HTTP check](https://github.com/openclaw/openclaw-enterprise/actions/runs/50871520227/job/157019504143)
completed 10 JSON replies and two streaming replies. The
[PostgreSQL job](https://github.com/openclaw/openclaw-enterprise/actions/runs/50871484391/job/157019524905)
passed. The local PostgreSQL 18.6 run passed 697 migration checks, including
the upgrade of Owner grants and scoped denies, and 18 browser access and
session checks.

## Delivery record

1. Release the compatible reader at `d914f64fa` separately. It accepts stored
   policy after conversion and rejects premature grants. On a populated
   database, the earlier controller returned 503 on a Namespace read after
   conversion. The compatible reader returned 200. The source rehearsal also
   exercised the worker, saved connections and restart.
2. The [startup checksum](../../apps/controller/src/composition/startup-file.ts)
   at `cbc8774b2` and [permission change](../../packages/occ/src/agent-queries.ts)
   at `374d688ef` form the second release. Follow the
   [upgrade procedure](../../docs/guides/deploy/one-off-upgrades.md#agent-chat-permissions).
   Never combine the two releases. The reader cannot enforce an independent
   chat revocation or reverse the database migration.
3. Review [Console sharing](../../docs/reference/console/agent-sharing.md),
   [native access](../../docs/flows/agent-native-admin.md) and
   [HTTP chat](../../docs/reference/agent-http-chat.md) before opening traffic.
   Repeat the release checks with the exact controller images and target policy.

All 3,959 conformance checks passed on Linux with Node.js 24.22.1.
On macOS, the same 30 checks failed on both the candidate and the unchanged
baseline. The PostgreSQL suite passed 248 upgrade and rollback checks and
22 ownership and provisioning checks. The upgrade command passed 88 checks
with simulated Kubernetes responses.

The focused controller suite passed 121 checks. The Console suite passed 38
checks on macOS and skipped six Linux certificate-store cases. The host-only
browser check passed in a temporary run with the test certificate pinned
because Chromium on macOS rejected the fixture CA. The committed test still
uses the standard trust setup. Storybook covered desktop and mobile sharing.

## Manual Notes

## Changelog

- 2026-12-21 19:20 UTC — Recorded the two-user Gateway run and the migration results at `e2848f2cb`.
- 2026-12-16 23:33 UTC — Recorded implementation and local verification at `fbf7e7fe6`.
- 2026-12-16 22:56 UTC — Recorded release order and verification at `e9559f8ea`.
