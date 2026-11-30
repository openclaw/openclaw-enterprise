---
rfc: ../rfcs/20261118-strands-box/index.md
---

# Strands and Box protected execution

- **ID:** RFC-20261118-strands-box
- **Delivery status:** Planned
- **Authority:** [RFC-20261118-strands-box](../rfcs/20261118-strands-box/index.md)
- **Source baseline:** `962a41087083053b585b477d4791f8aded6a9f4e`

## Outcome and scope

On a clean ARM64 Helm installation, the normal Worker deploys one saved Codex Agent revision
admitted for model and Git together in Box. The Agent must complete a real HTTP model turn, push a
commit to its assigned GitHub repository, and open a draft
pull request. Withdraw its Git access. The next Git operation must fail, and the next model turn
must succeed in the same conversation.

V1 covers HTTP API-key inference only. Admission must refuse personal access tokens (PATs),
interactive login, and WebSocket credential delivery. All five milestones below are pending.

## Credential and execution boundary

Use released Box 0.3.3. Its trusted parent starts the trampoline and child in the same
container. Box checks the network operation and, separately, permission to attach the credential.
Box sends the request directly to the provider. OCE owns authorization and credential lifecycle.

- [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370) and
  [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) cover the dedicated model key.
  Users can chat. Only trusted OCE components and operators may change workloads or use exec.
  Stop the Agent, confirm retirement and prevent redeployment with that key. Revoking the key at the provider
  affects every consumer. If the key changes, deploy a new revision with the replacement.
  Git stays disabled. This pilot needs no migration.
- [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641) proposes managed per-Agent
  Credential Source grants for [#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382).
  TokenService holds the material. The Box driver verifies the binding at activation in
  `activateStagedHarness`. The migration needs separate approval.
- This plan adds Git. Verify both grants for the same execution before releasing the child.
  A short delay in ending Git access need not block the Box upgrade. Before piloting Git,
  measure and document the maximum delay and how to end access. Keep withdrawal pending
  until every serving copy enforces it. To qualify protected withdrawal, prove that a fresh push
  fails while the token still works at GitHub.

| Decision                                                                          | Contract                                                                                                         |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Who holds, issues, and delivers credentials?                                      | [Installation credential ownership](../rfcs/20261124-credential-design-1-0/installation-credential-ownership.md) |
| How does Installation select the Drivers, and when can Compute release the child? | [Held startup](../rfcs/20261118-strands-box/strands-box-held-launch.md)                                          |
| When may every process in one Sandbox use a binding?                              | [Agent-wide Box policy for the isolated pilot](../rfcs/20261118-strands-box/strands-box-agent-policy.md)         |

## Ordered pull requests

Deliver these in order, preferably under 2,000 changed lines per PR. Update the owning references
and flows with each behavior change. Submit a covering RFC for human review before changing a Driver
interface, required behavior, or configuration. Respect explicit holds and existing branch
ownership. Import only reviewed changes.

Each milestone lists the [acceptance criteria](../rfcs/20261118-strands-box/index.md#acceptance-criteria)
it must demonstrate.

1. **Establish the boundary (AC-0–AC-4).** Start with
   [contract selection](../rfcs/20261118-strands-box/strands-box-held-launch.md#credentialproxy-contract-selection)
   through Installation setup, the default package loader, Compute, and the Worker. Next exercise
   the native parent, trampoline, and child with invented sentinels. Connect the real Box callback
   to the trusted recipient through the paired Sandbox and CredentialProxy. Prove the
   [startup and containment criteria (AC-0 through AC-4)](../rfcs/20261118-strands-box/strands-box-held-launch.md#acceptance-criteria)
   and the
   [two-subprocess pilot criteria](../rfcs/20261118-strands-box/strands-box-agent-policy.md#acceptance-criteria)
   through the real Agent.
2. **Protect inference (AC-4, AC-5).** Route a Codex turn through mandatory egress. Verify injection at the
   admitted HTTP origin and a genuine model reply. Exercise admission and request handling with
   another destination, a dangerous redirect, a missing credential, incompatible presentation, and
   unsupported authentication. Require refusal. Use invented sentinels to verify that the injector
   blocks known disclosures in response headers, bodies, trailers, errors, and logs.
3. **Push and open a draft (AC-4, AC-5).** Use the saved Agent revision already admitted for both grants.
   Use the existing Installation pairing and revision admission paths. Verify that one TokenService
   owner can serve both bindings under the complete policy. Preserve the existing legacy Git
   dispatch and refusal rules. Reject an unsupported pair before provisioning. The
   [native GitHub publication proposal](../rfcs/20261126-native-github-pr-publication.md)
   covers pull request creation. Qualify the following operations through the selected Strands pair.
   - Preserve the original compatibility cases. Staged `credentialDeployment` (v8) can represent
     both bindings. The legacy `egressPlan` path requires exact dispatch, `policyReduction.version`
     2, a successful `assertAvailable` check, and v7 for mixed model and Git. Git alone can also
     use v7. Keep `bindRepositoryGit` on the legacy path. These cases do not establish that a
     Strands pair supports a joint release.
   - Limit pushes to permitted refs in the assigned repository and REST pull request operations to
     explicit grants and head/base refs. Deny GraphQL by default.
   - Stock `gh` needs a selector change for its exact GraphQL requests and variables, repository
     identity, head/base refs, and draft restrictions. Qualify that change with trusted effect
     readback and recovery that reconciles an uncertain creation to a single draft. Keep
     installation-wide GitHub API access out of scope.
   - Only then push and create a draft from that running Agent revision. Read back both effects at GitHub.
     Refuse another eligible repository, unauthorized refs, and out-of-scope PR actions. Preserve
     OpenShell Git behavior and coverage.
   - Renew the repository-scoped token through TokenService and push again from the same
     running revision. Verify the ref at GitHub. Keep the token and its encoded Git credential
     out of Agent arguments, configuration, model inputs, responses and logs.
4. **Rotate and withdraw access (AC-2, AC-4, AC-5).** Exercise a failed delivery, a stale serving copy, a rejected
   withdrawal, expiry, and a lost reply against the
   [delivery and recovery rules](../rfcs/20261118-strands-box/strands-box-held-launch.md#ownership-and-release).
   Run separate withdrawal and expiry journeys, each starting with a fresh Git grant and an authorized
   push. For withdrawal, exercise a push whose final authorization check precedes withdrawal and whose
   send starts after acknowledgment. Read back the ref at GitHub to establish whether it took effect.
   Reconcile any unknown effect without replay. After confirmed withdrawal, attempt a fresh push of a
   different commit while an independent check confirms that GitHub still accepts the token.
   For expiry, let the separate grant expire, then attempt a fresh push of a different
   commit. In each journey, require an authorization denial, verify the GitHub ref is unchanged from
   its last readback, and require the next model turn to succeed in the same conversation on the
   same Agent revision. Use independent provider readback to prove that Git withdrawal did not
   withdraw the model grant.
5. **Qualify the installation (AC-0–AC-5).** Install the Helm chart and Worker built from the exact reviewed
   candidate on clean ARM64. Record chart, image, and source identities. Check installer egress,
   RBAC, DNS, bootstrap, and diagnostics for held startups. Run the
   [full journey](#outcome-and-scope), denials, rotation, withdrawal, recovery, and cleanup with
   authorized provider and GitHub access. Capture independent evidence at each provider. Report
   unmet prerequisites and failures separately from source and fixture results.

## Delivery baseline

Use [Box 0.3.3](https://github.com/strands-agents/box/releases/tag/v0.3.3)
at `b4e3d3999d0df8d3b916dfc081868c451b7bbfe9`.
[Box #735](https://github.com/strands-agents/box/pull/735) renews expiring `credsd` tokens
when a request needs them. A static key from the environment stays fixed for that run.
Background refresh in
[Box #751](https://github.com/strands-agents/box/pull/751) came after this release.
Qualify TLS, addressing, identity and request handling for each route.

The
[historical Pod readiness gate](../rfcs/20261118-strands-box/strands-box-held-launch.md#problem-and-decision)
explains the first milestone. [#6098](https://github.com/openclaw/openclaw-enterprise/pull/6098)
covers Sandbox maintenance cadence. [RFC-0024](../rfcs/0024-sandbox-harness-mode-support.md) covers
OpenClaw mode reporting. Box and Codex require their own qualification. The
[platform design](../../docs/design.md#implementation-status) lists general credential-free
inference as planned.

## Manual Notes

## Changelog

- 2026-11-18 — Record the v1 decision and delivery order against the source baseline above.
- 2026-11-19 — Select the direct native Box parent experiment and retain conditional descriptor-handoff requirements.
