---
rfc: index.md
---

# Match the current test sources to the proposed workflows

[Decision](index.md) · [Capability map](capabilities.md) · [Merge policy](merge.md) · [End2End](end2end.md)

This inventory uses [main at d5575b5ef](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882).
[CI](../../../docs/testing/ci.md) and its check pages own the current triggers
and gates. The paths below do not change what today's runner accepts.

## QA Advisory first

The [hosted map](advisory.md) traces files and individual cases.
The [selector](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-selection.mjs#L4-L102)
defines 21 Agent selectors and a separate `scim-staging` selection.
Local `all` starts with eight Agent selectors before profile checks.

A [full Advisory run](advisory-files.md#which-files-run-together) selects **six**
IDs directly. Four other [matrix selections](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L453-L550)
call the same cases as hosted files. Count each alias once. The remaining
**twelve** IDs have no Advisory selection. Other workflows can still run them.

| Existing selector | Proposed path | QA Advisory | Keep or split |
| --- | --- | --- | --- |
| `http-chat` | `agent/chat` | [M1](advisory-files.md#matrix) | Keep both Harness choices on Compose and Kubernetes. |
| `agent-audit` | `observability/trace-audit` | [M2](advisory-files.md#matrix) | Retain the exact Agent grant. |
| `console-secrets` | `credentials/manage-source` and `installation/remove-namespace` | [M3](advisory-files.md#matrix) | Separate Source binding and deletion from the Namespace blocker. |
| `model-ui` | `agent/switch-model` and `agent/chat` | [M4](advisory-files.md#matrix) | Separate provider setup from chat. Verify the answering service and recall. |
| `gateway-startup-credentials` | `credentials/start-gateway` | [M5](advisory-files.md#matrix) | Verify delivery, denial, replacement and cleanup on the standard store. |
| `vault-gateway-startup-credentials` | `credentials/start-gateway` | [M6](advisory-files.md#matrix) | Keep the same outcome on a separate Vault installation. |
| `oidc-agent-chat` | `identity/sign-in` and [G5 splits](advisory.md) | Alias of [G5](advisory-files.md#gateway-routing) | Separate enrollment, access, schedules, interrupted chat and recovery. |
| `namespace-lifecycle` | `drivers/sandbox/openshell/isolate-workspace` and [O10 splits](advisory.md#drivers) | Alias of [O10](advisory-files.md#openshell) | Keep provisioning, Agent deployment, IAM and deletion separate. |
| `scratch-volume` | `drivers/sandbox/openshell/provision` | Alias of [O9](advisory-files.md#openshell) | Both [file selectors](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-openshell-workflow.mjs#L10-L36) run the registered entry. |
| `openshell-optional-plugin-withdrawal` | `drivers/sandbox/openshell/withdraw-plugin` and [child cases](advisory-checks.md#optional-plugin) | Alias of [O2](advisory-files.md#openshell) | Keep unrelated routes usable. |
| `native-restart` | `agent/recover` | No | Verify continuation or [refusal without caller identity](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/harness-topology-k3d-real.mjs#L4074-L4094). Reject replay. |
| `codex-search-config` | `agent/configure-search` | No | Keep all settings and Pod replacement together. |
| `harness-overrides` | `agent/override-harness` | No | Verify the chosen destination handles the turn. |
| `git-write`, `git-push-denied` | `drivers/repo/git-access` | No | Verify the granted commit and absent denied ref together. |
| `slack` | `drivers/channel/deliver` | No | Keep both thread and root delivery. Use an isolated app. |
| `channel-egress-upgrade` | `installation/upgrade` | No | Check legacy Slack retirement and continued chat for the other Agent. |
| `openshell-template-resources` | `drivers/sandbox/openshell/provision` | No | Check sizing and access after deployment with managed storage. |
| `openshell-linear-read` | `drivers/plugin/use-tool` | No | Match real Linear data. |
| `openshell-token-service-agent` | `drivers/sandbox/openshell/rotate-credential` | No | Reuse the registered Agent case. |
| `sandbox-github-actions` | `repository/compare-downloads` | No | End2End. Compare two live Agents with independent GitHub bytes. |
| `scim-staging` | `identity/provision-staging` | No | End2End. Require the named disposable target. Create and remove the user and group without an Agent. |

Map each independent outcome once. Until the runner can separate assertions,
combine paths for the same invocation and configuration. Preserve shared setup.
Keep prepared use cases on their current authorized entry points until End2End
can run them. Preserve existing eligibility. A move alone cannot add a caller.

## Other test lanes

The original [registry](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites.json) had **56 lanes and 664 unique files**.
The 21 `ci` lanes contain 603 files. The 34 `full` lanes include all 21
plus 13 with 32 more files. The other 22 lanes contain 29 files.
The [registry at `2045b6429`](https://github.com/openclaw/openclaw-enterprise/blob/2045b64290ef1b771bd5530ed88b718d414086b0/scripts/ci/test-suites.json)
has the same lane groups. File counts above describe the earlier commit only.
Use these [proposed tags](merge.md#selection-tags) for the cases and configurations
each group runs. A whole lane can include different scenarios. QA Advisory owns
feature cases. End2End owns the use cases marked below.

| Source | Proposed tags | Lanes | Where to start |
| --- | --- | --- | --- |
| Ordinary | `require-on-every-merge`, `full-integ` | `checks-baseline-1`, `checks-baseline-2` | Split by feature. Keep CLI, API, unit and conformance checks beside their caller. Route contributor tools under `tooling`. |
| Ordinary | `require-on-every-merge`, `full-integ` | `checks-browser`, `checks-browser-2` | Map each Console action to its feature. A browser is a client. |
| Ordinary | `require-on-every-merge`, `full-integ` | `postgres`, `postgres-application`, `postgres-auth`, `postgres-platform` | Attach storage and recovery to the client operation. Include [multi-provider OIDC](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/postgres-oidc-multi-provider.test.ts) under `identity/sign-in`. |
| Ordinary | `require-on-every-merge`, `full-integ` | `images-packaging`, `images-runtime-startup`, `images-runtime-startup-2`, `images-runtime-startup-3`, `runtime-image-fixture` | Use `delivery/start-images` for startup. Preserve each architecture and image identity. Assign packaging to `delivery/verify-artifact`. |
| Ordinary | `require-on-every-merge`, `full-integ` | `k3d-fixture-configuration`, `k3d-fixture-state`, `k3d-fixture-network`, `k3d-fixture-plugins` | Route by configuration, deployment, egress or plugin result. Keep fixture evidence explicit. |
| Ordinary | `require-on-every-merge`, `full-integ` | `logging-collector`, `k3d-observability`, `repository-credentials-container`, `keycloak-oidc` | Split monitoring, repository, identity and access checks by caller. |
| Full adds | `full-integ` | `docker-model`, `k3d-model`, `gateway-routing`, `production-tui`, `slack` | Split chat, routing, access, proxy and channel cases. Keep real turns distinct from simulations. |
| Full adds | `full-integ` | `openshell`, `qa-matrix`, `dev-up-k3d`, `helper-timeout` | Resolve matrix aliases above. Preserve both OpenShell partitions. Keep installer refusal, readiness and cleanup in `installation/initialize`. |
| Full adds | `full-integ` | `k3d-otel`, `k3d-observability-demo` | Use `observability/trace-turn` and `observability/dashboard` respectively. |
| Full adds | `full-integ` | `keycloak-oidc-k3d` | `identity/sign-in` and `installation/upgrade`. [Full checks the selected commit](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/full-integration-execution.yml#L95-L107) before requiring this lane. |
| Full adds | `full-integ` | `skipper-prepared-git-installed` | End2End `repository/withdraw-during-fetch`. One installed Agent keeps chatting through Git withdrawal. |
| Other | `[]` | `dev-up-podman`, `provider-cutover`, `channel-egress-upgrade`, `plugin-model` | Split installation, routing, upgrade and plugin results. |
| Other | `[]` | `strands-listener-replacement`, `strands-stock-model`, `strands-stock-workspaces` | Use the three [Strands Box paths](capabilities.md#drivers). |
| Other | `[]` | `openshell-linear`, `openshell-token-service`, `openshell-token-service-renewable`, `openshell-token-service-agent`, `openshell-token-service-pat-agent` | Split plugin calls, TokenService lifecycle and Agent credential use. |
| Other | `[]` | `openshell-token-service-git-agent`, `openshell-token-service-openclaw-git-agent`, `openshell-token-service-pull-request-agent` | Separate Git role checks from repository API writes. |
| Other | `[]` | `openshell-token-service-git-renewal-agent` | End2End `repository/renew-and-withdraw`. Wait for actual issuer expiry on a prepared private repository. |
| Other | `[]` | `postgres-azure-workload-identity`, `ssh-host` | Exercise the real database identity and SSH host lifecycle under `identity/connect-database` and `drivers/compute/manage-host`. |
| Other | `[]` | `vault-token-service` | [Prepared Vault custody](../../../docs/testing/vault.md) supports `drivers/secret/rotate` and `drivers/token-service/renew`. It exercises no Agent. |
| Other | `[]` | `image-pair-qualification`, `k3d-two-cluster`, `sandbox-github-actions` | End2End `delivery/qualify-image-pair`, `installation/operate-two-clusters` and `repository/compare-downloads`. Preserve release or explicit dispatch restrictions. |

### Callers outside the lane list

The [direct caller list](../../../scripts/ci/direct-test-callers.json) records
the configurations below. An empty list requires an explicit caller. Keep the current permissions and consequences for each result.

| Test or configuration | Proposed tags | Caller to preserve |
| --- | --- | --- |
| Go cases selected by `checks-baseline-1` | `require-on-every-merge`, `full-integ` | Keep the [lane command](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/actions/run-ci-lane/action.yml#L316-L322) and its build constraints. |
| Interface sketches | `[]` | Keep the [existing path filters](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/workflows/interface-sketches.yml#L1-L16). |
| First Agent Smoke | `[]` | Keep [full CI mode](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/workflows/ci.yml#L525-L531), outside `CI Required`. Preserve its publication check. Full CI mode and Full Integration are separate requests. |
| Standalone observability demo | `[]` | Keep path filters, merge group and manual dispatch. The `k3d-observability-demo` lane in Full Integration has `full-integ`. |
| Local k3d quickstart and demo commands | `[]` | Keep the [reviewed SHA and protected manual restrictions](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/workflows/k3d-quickstart-e2e.yml#L3-L20) for quickstart. Keep local commands explicit. |
| Native image checks, bridge verification, CLI checks and staging variants outside Full Integration | `[]` | Keep each build, release or staging caller. Verify each architecture, digest and target separately. |

### What a merge can prove about renewal

Keep the [PostgreSQL and OpenShell renewal checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/postgres-openshell-github-app.test.ts)
under `drivers/token-service/renew`. They exercise the service with a controlled
issuer. The [live journey](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/openshell-token-service-git-renewal-agent-real.test.ts#L5-L14)
waits through GitHub's one-hour token lifetime. It checks GitHub's clock,
reads the private repository again and withdraws access from the same Agent.
Run that journey only on protected End2End requests. A merge result cannot
certify that a real GitHub token expired.

## Reconcile the inventory

1. At this commit, read each manifest's `files[].path` once. Count 471
   integration, 134 conformance, 51 browser, four docs and four helper files.
2. Compare with `git ls-files '*.test.ts' '*.test.mjs'`. Of 673 files, the
   nine extras are [one imported helper](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/runtime-images.test.ts#L19)
   and eight [interface-sketches tests](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/interface-sketches.yml#L36).
   Include [Go packages](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/actions/run-ci-lane/action.yml#L268-L274)
   from 90 `*_test.go` files. Count runnable registrations, including
   imports and generated cases. Configuration, shared setup and aliases add no tests.
3. Trace direct calls in workflows, actions, package scripts and image builds.
   [First Agent Smoke](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/first-agent-smoke.ts) supplies three QA
   flows. [Quickstart](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/k3d-quickstart-e2e.yml) supplies
   End2End steps. [The demo](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/observability-demo.yml)
   reuses a lane. Keep [bridge and native image tests](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/container-check.yml)
   and [published-image checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/staging-qualification.yml)
   as QA variants where they run the same cases. Route the [supervised sign-in
   rehearsal](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/staging-qualification.yml#L211-L235)
   to End2End `identity/rehearse-sign-in`. Keep builds and publication with
   their existing owners.
4. Follow the [direct k3d commands](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/k3d#L1163-L1198).
   The test and demo reuse [one native OpenShell entry](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/openshell-native-lifecycle.mjs#L3)
   outside the filename search. Count its workspace and Gateway outcomes once.
   Keep the [Codex demo turn](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/k3d-demo.ts#L147) under `agent/chat`.
   [Bridge verification](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/deploy/runtime/Dockerfile#L233-L323)
   selects upstream OpenClaw tests. Track them as build inputs for
   `delivery/verify-artifact`, outside the OCE file total.

A file count cannot establish case coverage. Publish the per-case difference
before moving a caller. Reject a missing owner, duplicated case, empty expansion
or unexplained removal.

## Check this map without running tests

At the source commit above, compare the first table's selectors with the keys
of `scenarioPresets` plus `scim-staging`. Compare the lane table with `groups.ci`,
the additional members of `groups.full` and the remaining `lanes` keys.
Require each name once with the indicated tags. Repeat at the migration SHA,
including direct calls. Compare actual event selections before switching.
Check the [catalog](capabilities.md#proposed-scenario-catalog)
for 52 QA paths and 11 End2End paths. Match the eleven Driver keys in
[the contract](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/packages/contracts/src/drivers/index.ts#L18-L30)
after converting underscores to hyphens. Follow the [Advisory case check](advisory-checks.md#repeat-the-inventory-review).
Reconcile changed registrations before moving any caller.
