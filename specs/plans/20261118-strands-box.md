---
rfc: ../rfcs/20261118-strands-box/index.md
---

# Strands and Box protected execution

- **ID:** RFC-20261118-strands-box
- **Delivery status:** In progress
- **Authority:** [RFC-20261118-strands-box](../rfcs/20261118-strands-box/index.md)
- **Historical source baseline:** `962a41087083053b585b477d4791f8aded6a9f4e`

## Outcome and scope

Qualify the [saved Agent journey](../rfcs/20261118-strands-box/index.md#ac-5) on clean ARM64 Helm.
Prove publication and renewal on the running revision, then withdrawal with verified Stop and
separately authorized replacement. Test expiry without renewal independently.

## Credential and execution boundary

- **Startup dispatch (AC-2).** [#8214](https://github.com/openclaw/openclaw-enterprise/pull/8214)
  adds a [Worker check](../../docs/reference/drivers/credential-proxy.md#startup-write-dispatch)
  when each Driver starts its POST. After dispatch, separately order initial material delivery
  and actual Box launch with admission of Stop or withdrawal. Test both orders for each event
  against the [held startup requirements](../rfcs/20261118-strands-box/strands-box-held-launch.md#authorization-at-send).
- **Dedicated model, merged.** [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
  and [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) run stock Box `v0.3.3` with
  a dedicated revision Secret, no Git, and no migration. ARM64 qualification on `v0.3.3` remains
  open.
- **Managed model, merged.** [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
  and [#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382) let an operator grant a
  dedicated Codex Agent one static OpenAI Source through TokenService.
- **Managed stock launcher.** [#8191](https://github.com/openclaw/openclaw-enterprise/pull/8191)
  uses the approved model requests for static Sources and Codex device login.
  Verify startup, substitution, denial, renewal and retirement on a fresh
  Installation with a confined Box. Decide separately whether to retain
  dedicated-key mode.
- **Development receiver, pending.** Keep the ARM64 test endpoint and masked
  procfs. Implement the [static Source exception](../rfcs/20261118-strands-box/index.md#development-exception-for-the-default-receiver)
  in [#8235](https://github.com/openclaw/openclaw-enterprise/pull/8235).
  Verify that admission requires an explicit choice for each deployment and
  that retries match the saved revision. Check exact Source access, delivery
  to Codex, rotation and cleanup with the matched build.
- **GitHub repository access, merged.** [#7744](https://github.com/openclaw/openclaw-enterprise/pull/7744)
  adds opt-in Git and pull request creation. OCE can rotate the GitHub App token without
  restarting Box. See the [managed Source and repository setup](../../docs/reference/drivers/strands-box.md#use-a-managed-model-source).
- **Direct API credentials, proposed separately.** [#7766](https://github.com/openclaw/openclaw-enterprise/pull/7766)
  covers direct bindings to static and OAuth Sources. It is not a prerequisite for the model
  and GitHub routes above.

The [evidence summary](../rfcs/20261118-strands-box/index.md#delivery-and-verification) separates
the earlier hosted draft PR from standalone renewal on Box `v0.3.3`. The earlier
[Box #703](https://github.com/strands-agents/box/pull/703) expiry check used synthetic credentials.
The combined installed workflow remains unverified. See
[credential ownership](../rfcs/20261124-credential-design-1-0/installation-credential-ownership.md),
[held startup](../rfcs/20261118-strands-box/strands-box-held-launch.md), and
[Agent-wide policy](../rfcs/20261118-strands-box/strands-box-agent-policy.md).

## Ordered pull requests

Prefer PRs under 2,000 changed lines. Submit an RFC for human review before changing a Driver
contract. Preserve holds and ownership, import reviewed changes only, and update references and
flows with each behavior change. Verify the
[acceptance criteria](../rfcs/20261118-strands-box/index.md#acceptance-criteria) in order.

1. **Establish the boundary (AC-0–AC-4).** Exercise
   [selection](../rfcs/20261118-strands-box/strands-box-held-launch.md#credentialproxy-contract-selection)
   through Installation, package loader, Compute, and Worker. Extend staged activation to all
   Sources. Add the [repository validator](../rfcs/20261118-strands-box/index.md#database-entities).
   Prove [containment](../rfcs/20261118-strands-box/strands-box-held-launch.md#acceptance-criteria)
   with [two subprocesses](../rfcs/20261118-strands-box/strands-box-agent-policy.md#acceptance-criteria).
2. **Qualify inference (AC-4, AC-5).** Verify mandatory egress, injection at the admitted origin,
   and a real Codex reply. Reject other destinations, dangerous redirects, missing credentials,
   incompatible presentation, and unsupported authentication. Block sentinel disclosure in headers,
   bodies, trailers, errors, and logs.
3. **Add Git and PR publication (AC-4, AC-5).** Compose the [Git and API routes](../rfcs/20261118-strands-box/strands-box-agent-policy.md#policy-and-credential-boundary)
   with model access under one TokenService through normal Installation and revision admission.
   Deny access to a repository eligible for the Source but absent from the Agent grant. Preserve legacy executable `v7`, `bindRepositoryGit`,
   exact dispatch, and OpenShell behavior and tests. Keep raw and encoded credentials out of Agent
   arguments, configuration, inference, responses, and logs.
4. **Implement withdrawal and expiry (AC-2, AC-4, AC-5).** Add
   [verified Stop, recovery, and replacement](../rfcs/20261118-strands-box/strands-box-held-launch.md#ownership-and-release).
   Exercise failed delivery, stale copies, rejected withdrawal, and lost replies. Run the
   [separate renewal, withdrawal, and expiry checks](../rfcs/20261118-strands-box/index.md#ac-5).
   For stretch in-place withdrawal, require denial of a fresh push in the same conversation.
5. **Qualify the installation (AC-0–AC-5).** On clean ARM64, install the chart and Worker built from
   the reviewed commit and verify image digests. Check installer egress, RBAC, DNS, bootstrap, and
   held-start diagnostics. Run the [journey](#outcome-and-scope), denials, `credsd://` rotation,
   withdrawal, recovery, and cleanup. Record independent provider evidence, failures, and gaps
   separately from fixture checks.

## Delivery baseline

Use [Box 0.3.3](https://github.com/strands-agents/box/releases/tag/v0.3.3) at
`b4e3d3999d0df8d3b916dfc081868c451b7bbfe9`.
[Box #735](https://github.com/strands-agents/box/pull/735) added on-demand renewal of expiring
`credsd` tokens and refusal of expired tokens without restart. Static environment keys stay fixed
for the run. Background refresh in [Box #751](https://github.com/strands-agents/box/pull/751)
landed later. Qualify TLS, addressing, identity, and request handling for each route.

The [historical Pod readiness gate](../rfcs/20261118-strands-box/strands-box-held-launch.md#problem-and-decision)
explains the first milestone. [#6098](https://github.com/openclaw/openclaw-enterprise/pull/6098)
covers Sandbox maintenance cadence, [RFC-0024](../rfcs/0024-sandbox-harness-mode-support.md) covers
OpenClaw mode reporting (Box and Codex require their own qualification), and the
[platform design](../../docs/design.md#implementation-status) lists general credential-free
inference as planned.

## Manual Notes

## Changelog

- 2026-11-18 — Record the v1 decision and delivery order against the source baseline above.
- 2026-11-19 — Select the direct native Box parent experiment and retain conditional descriptor-handoff requirements.
- 2026-11-30 — Align with C6 native GitHub PR publication, `#7641` `subject: "agent"` + `0102`, stock Box `v0.3.3` `credsd://` renewal, and verified Stop-and-redeploy withdrawal.
- 2026-12-02 — Record merged model and GitHub support and separate the direct API proposal.
- 2026-12-07 07:08 — Track the two remaining AC-2 checks after dispatch. (authoring-run/ac4dd0e1-5899-4595-95a6-87bba0e61a60 - 40542e617100618b05c0052ba4c718082bb56959)
