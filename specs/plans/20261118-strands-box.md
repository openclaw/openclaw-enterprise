---
rfc: ../rfcs/20261118-strands-box/index.md
---

# Strands and Box protected execution

- **ID:** RFC-20261118-strands-box
- **Delivery status:** Planned
- **Authority:** [RFC-20261118-strands-box](../rfcs/20261118-strands-box/index.md)
- **Historical source baseline:** `962a41087083053b585b477d4791f8aded6a9f4e`

## Outcome and scope

One saved Codex Agent on clean ARM64 Helm gets a real model reply, pushes a fix to its assigned
GitHub repository, and opens a draft PR. In the first release, the operator withdraws or narrows
Git access through verified Stop, confirmed retirement, and redeployment of a new revision that
keeps model access without permission to push to the original ref. In-place Git withdrawal on the
same running execution and conversation without Stop is a stretch goal. V1 admits HTTP API-key
inference. Refuse personal access tokens, interactive login, and WebSocket credential delivery.

## Credential and execution boundary

- **Dedicated model, merged.** [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
  and [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) use stock Box 0.3.3.
  Its trusted parent injects and sends directly from the child’s container. Users get chat access.
  Only trusted operators and OCE components can change workloads or exec. Stop one Agent, verify
  retirement, and prevent redeployment with that key. Revoking the provider key affects everyone
  using it. Deploy a new revision after replacement. No Git or migration. Installed ARM64
  qualification remains open.
- **Managed model, proposed.** [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
  covers [#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382). TokenService holds
  the material. The OCE Box Sandbox driver verifies its binding privately in `activateStagedHarness`.
  The migration needs separate approval.
- **Both grants, proposed.** Verify delivery to the same execution before release. Measure and
  document the longest withdrawal delay and how to end access before piloting Git. A short,
  documented delay need not block the model upgrade. For first-release Git withdrawal via Stop,
  block new issuance and renewal for the withdrawn scope, keep withdrawal `pending` until OCE
  verifies that the Pod, execution, route, and all delivered credential copies are retired, and
  report the last possible credential-use timestamp (or `unknown` when OCE cannot prove that
  boundary). Refuse stale copies, rollback to a pre-withdrawal revision, and any redeployment that
  would silently restore withdrawn Git access.

The [evidence summary](../rfcs/20261118-strands-box/index.md#delivery-and-verification)
distinguishes the hosted draft PR from standalone stock Box renewal. An earlier controlled
[Box #703](https://github.com/strands-agents/box/pull/703) trial also pushed from the same
Pod after synthetic token expiry. The combined installed workflow remains open.

See [credential ownership](../rfcs/20261124-credential-design-1-0/installation-credential-ownership.md),
[held startup](../rfcs/20261118-strands-box/strands-box-held-launch.md) and
[Agent-wide policy](../rfcs/20261118-strands-box/strands-box-agent-policy.md).

## Ordered pull requests

Prefer PRs under 2,000 changed lines. Submit an RFC for human review before changing a Driver contract.
Preserve holds and ownership. Import reviewed changes only. Update references and flows with
each behavior change. Verify the [criteria](../rfcs/20261118-strands-box/index.md#acceptance-criteria) in order.

1. **Establish the boundary (AC-0–AC-4).** Exercise [selection](../rfcs/20261118-strands-box/strands-box-held-launch.md#credentialproxy-contract-selection)
   through Installation, package loader, Compute and Worker. Test native parent, trampoline and
   child with sentinels. Connect the Box callback to the trusted recipient. Prove
   [startup and containment](../rfcs/20261118-strands-box/strands-box-held-launch.md#acceptance-criteria)
   and [two subprocesses](../rfcs/20261118-strands-box/strands-box-agent-policy.md#acceptance-criteria)
   through the deployed Agent.
2. **Qualify inference (AC-4, AC-5).** Verify mandatory egress, injection at the admitted origin
   and a real Codex reply. Reject another destination, dangerous redirects, missing credentials,
   incompatible presentation and unsupported authentication. Block sentinel disclosure in response
   headers, bodies, trailers, errors and logs.
3. **Push and open a draft (AC-4, AC-5).** Admit both bindings under one TokenService owner
   through normal Installation pairing and revision admission. Reject unsupported pairs before
   provisioning. Follow the [native publication proposal](../rfcs/20261126-native-github-pr-publication.md).
   - Staged `credentialDeployment` v8 can represent both. Legacy `egressPlan` requires exact
     dispatch, `policyReduction.version` 2, `assertAvailable` success and v7 for both grants.
     Git alone also supports v7. Preserve legacy `bindRepositoryGit`, OpenShell behavior and tests.
     Representation alone cannot release a child.
   - Restrict Git pushes to assigned refs. Require explicit REST operations and head/base grants.
     Default-deny GraphQL. Stock `gh` needs a selector for exact requests, variables, repository,
     refs, and draft PR limits. Reconcile uncertain creation to one verified draft PR. Exclude
     installation-wide API access.
   - Push, create a draft PR, and read back both at GitHub. Reject another eligible repository,
     unauthorized refs, and other PR actions. Renew the repository token through TokenService,
     push from the same running revision, and verify the ref. Keep raw and encoded credentials
     out of Agent arguments, configuration, inference, responses, and logs.
4. **Rotate and withdraw (AC-2, AC-4, AC-5).** Exercise [failed delivery, stale copies, rejected withdrawal, and lost replies](../rfcs/20261118-strands-box/strands-box-held-launch.md#ownership-and-release).
   Run separate withdrawal and expiry trials, each starting with fresh grants and an authorized
   push. Test a send authorized before withdrawal that starts after acknowledgment, and read back
   uncertain GitHub effects without replay.
   - **Withdrawal (first-release path).** Stop the Agent, block new issuance and renewal for the
     withdrawn Git scope, keep withdrawal `pending` until OCE verifies that the Pod, execution,
     route, and all delivered credential copies are retired, and report the last possible
     credential-use timestamp (or `unknown` when OCE cannot prove that boundary). Refuse stale
     copies, rollback to a pre-withdrawal revision, and any redeployment that would silently
     restore withdrawn Git access. Remove or narrow Git, retain model access, deploy a new revision
     of the same saved Agent, and record both revision IDs. On that new revision, run the
     [AC-5 withdrawal checks](../rfcs/20261118-strands-box/index.md#ac-5): require an authorization
     denial for pushing a distinct child commit of the last accepted commit to the same ref,
     unchanged GitHub refs, an independent check that GitHub still accepts the original
     installation token for that repository, and a fresh model reply proving model access still
     works. In-place withdrawal on the same running execution and conversation without Stop remains
     a stretch goal.
   - **Expiry without renewal (single running revision).** Without stopping or redeploying, let the
     Git token expire on the same running revision. Require an authorization denial for pushing a
     distinct commit to the same ref, verify the GitHub ref is unchanged, and get another model
     reply in the same running revision and conversation. Verify both providers independently.
5. **Qualify the installation (AC-0–AC-5).** On clean ARM64, install the chart and Worker built from
   the reviewed commit. Verify the running image digests against those builds. Check installer egress, RBAC, DNS, bootstrap and held-start diagnostics.
   Run the [journey](#outcome-and-scope), denials, rotation, withdrawal, recovery and cleanup.
   Record independent provider evidence, failures and gaps separately from source and fixture checks.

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
- 2026-11-30 — Propose verified Stop and redeployment for Git withdrawal in the first release.
