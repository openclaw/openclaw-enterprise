---
rfc: ../rfcs/20261118-strands-box/index.md
---

# Strands and Box protected execution

- **ID:** RFC-20261118-strands-box
- **Delivery status:** Planned
- **Authority:** [RFC-20261118-strands-box](../rfcs/20261118-strands-box/index.md)
- **Historical source baseline:** `962a41087083053b585b477d4791f8aded6a9f4e`

## Outcome and scope

One saved Codex Agent on clean ARM64 Helm gets a real model reply, pushes a fix over native Git
smart-HTTP to its assigned GitHub repository, and opens a draft PR via `gh api`
(`POST api.github.com:443/repos/{owner}/{repo}/pulls`), optionally combining approved managed API
Sources under `subject: "agent"`. Live token renewal runs through stock Box `v0.3.3` `credsd://`
without restarting Box. First-release withdrawal sets `pending` immediately (`503` on new HTTP chat
for required model Sources), blocks further renewals, confirms Stop retirement, and redeploys a new
Agent revision with Git removed or narrowed while model access continues. In-place withdrawal
without Stop is a stretch goal. V1 admits HTTP API keys, GitHub App installation tokens, and
approved Connection Template static or OAuth Bearer Sources; refuse personal access tokens,
interactive login, and WebSocket credential delivery.

## Credential and execution boundary

- **Dedicated model, merged.** [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
  and [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) run stock Box `v0.3.3` with
  a dedicated revision Secret, no Git, and no migration. ARM64 qualification on `v0.3.3` remains
  open.
- **Managed model, proposed.** [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
  (`#7382`) binds one static OpenAI `CredentialSource` via `occ` `TokenService`, PostgreSQL `0101`
  `subject: "agent"` validation, staged activation (`provisionStagedHarness`, `prepareStagedHarness`,
  `activateStagedHarness`), `503` chat gating during `pending` withdrawal, and Stop-confirmed
  revocation.
- **Combined model, Git, and managed APIs, proposed.** Extends `#7641` with migration `0102` for
  `subject: "agent"` `repository` matches, multi-Source `[egress.<name>]` + Cedar `policy.dw`
  rendering, `credsd://` live token renewal for finite GitHub App and OAuth tokens, and verified
  Stop-and-redeploy withdrawal that fences every grant of the retiring execution before admitting a
  replacement.

The [evidence summary](../rfcs/20261118-strands-box/index.md#delivery-and-verification) separates
earlier hosted draft-PR checks from standalone Box `v0.3.3` renewal (and an earlier
[Box #703](https://github.com/strands-agents/box/pull/703) synthetic expiry check); the combined
installed workflow remains open. See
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
   through Installation, package loader, Compute, and Worker. Extend `#7641`'s staged activation
   handshake across all staged Sources, add migration `0102` admitting `subject: "agent"` on
   `repository` `DeploymentRequestMatch` entries (rejecting mixed `subject: "agent"` and `binary`
   rules), and prove [containment](../rfcs/20261118-strands-box/strands-box-held-launch.md#acceptance-criteria)
   and [two subprocesses](../rfcs/20261118-strands-box/strands-box-agent-policy.md#acceptance-criteria).
2. **Qualify inference (AC-4, AC-5).** Verify mandatory egress, injection at the admitted origin,
   and a real Codex reply. Reject other destinations, dangerous redirects, missing credentials,
   incompatible presentation, and unsupported authentication. Block sentinel disclosure in headers,
   bodies, trailers, errors, and logs.
3. **Push, open a draft PR, and compose managed APIs (AC-4, AC-5).** Admit model, GitHub App, and
   any approved Connection Template static/OAuth Bearer bindings under one TokenService owner
   through normal Installation pairing and revision admission. Reject unsupported pairs before
   provisioning. Follow [RFC-20261126-native-github-pr-publication](../rfcs/20261126-native-github-pr-publication.md)
   and [Credential Design 1.0](../rfcs/20261124-credential-design-1-0/index.md):
   - Staged v8 `standalone` (`0102`) represents combined `subject: "agent"` bindings; preserve
     legacy executable `v7` / `bindRepositoryGit`, exact dispatch, and OpenShell behavior and tests.
     Representation alone never releases a child.
   - Render distinct Box `v0.3.3` `[egress.<name>]` sections and Cedar `policy.dw` permits: dual
     presentation from one GitHub App installation token (`placement = "basic_auth"` for
     `github.com:443/{owner}/{repo}.git` smart-HTTP and `Bearer` for `api.github.com:443`, with
     distinct phantoms), path-based read-only vs write gating on
     `POST /{owner}/{repo}.git/git-receive-pack` (GitHub branch/repo rules enforce ref policy), C6
     full-Source read-coverage checks for `POST api.github.com:443/repos/{owner}/{repo}/pulls` via
     `gh api`, and approved managed API Sources. Keep `#7482` PR readback and `#7642` Issues out of
     scope.
   - Push, open a draft PR via `gh api`, and read back both at GitHub. Reject another eligible
     repository, wrong method/path/phantom, PR creation without full-Source read coverage, and
     out-of-scope GitHub endpoints. Renew the 1-hour GitHub App token through TokenService and the
     local `credsd://` socket without restarting Box, push from the same running revision, and
     verify the ref. Keep raw and encoded credentials out of Agent arguments, configuration,
     inference, responses, and logs.
4. **Rotate and withdraw (AC-2, AC-4, AC-5).** Exercise
   [failed delivery, stale copies, rejected withdrawal, and lost replies](../rfcs/20261118-strands-box/strands-box-held-launch.md#ownership-and-release).
   Run separate withdrawal and expiry trials, each starting from fresh grants and an authorized
   push. Read back uncertain GitHub effects without replay:
   - **Withdrawal (first-release path).** Request withdrawal/Stop and record admission separately
     from retirement. While `pending`, verify `503` on new HTTP chat when withdrawing a required
     model Source, refusal of issuance and renewal at TokenService and `credsd://` for every grant
     of the retiring execution, and refusal of delivery at CredentialProxy. Block replacement until
     Compute and CredentialProxy confirm retirement of the Pod, execution, route, and every copy
     (reporting last possible use or `unknown`). Refuse stale copies, rollback, and silent grant
     restoration. Only then, with separate authorization, remove or narrow Git, retain model access,
     deploy a new Agent revision, record both revision IDs, and run the
     [AC-5 withdrawal checks](../rfcs/20261118-strands-box/index.md#ac-5).
   - **In-place withdrawal (stretch goal only).** On one running execution and conversation, verify
     the reduced policy on every serving copy before acknowledgment, and test a send authorized
     before acknowledgment that starts afterward.
   - **Expiry without renewal (single running revision).** Without stopping or redeploying, let the
     Git token expire on the running revision. Confirm `credsd://` refuses the expired token without
     restarting Box, the push is denied, the GitHub ref is unchanged, and another model reply
     succeeds in the same running revision and conversation.
5. **Qualify the installation (AC-0–AC-5).** On clean ARM64, install the chart and Worker built from
   the reviewed commit and verify image digests. Check installer egress, RBAC, DNS, bootstrap, and
   held-start diagnostics. Run the [journey](#outcome-and-scope), denials, `credsd://` rotation,
   withdrawal, recovery, and cleanup. Record independent provider evidence, failures, and gaps
   separately from fixture checks.

## Delivery baseline

Use [Box 0.3.3](https://github.com/strands-agents/box/releases/tag/v0.3.3) at
`b4e3d3999d0df8d3b916dfc081868c451b7bbfe9`. Unmodified Box `v0.3.3` supports rotating opaque tokens
over its local `credsd://` (`type = "token"`) Unix socket (`CREDSD_SOCKET` inside the outer launcher
container, outside Box's PID and mount namespaces):
[Box #735](https://github.com/strands-agents/box/pull/735) renews expiring `credsd` tokens on demand
and refuses expired tokens without restarting Box, whereas static environment keys remain fixed for
the run. Background refresh in [Box #751](https://github.com/strands-agents/box/pull/751) landed
after `v0.3.3`. Qualify TLS, addressing, identity, and request handling for each route.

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
