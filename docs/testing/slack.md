---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Slack and ChatGPT service-account tests

## Overview

Run live Slack integration checks with the [Kubernetes runtime](kubernetes.md#kubernetes-model-turns-and-secrets) and a [private environment file](README.md#requirements-and-credentials).

## Slack

Run the credential-free final-authority filter proof with Docker:
`OCC_TEST_CHANNEL_ENVOY_REAL=1 node --test tests/integration/channel-egress-envoy-authority-real.test.ts`.
The pinned Envoy image checks CIDR, excluded-IP and alternate numeric authority
denials. It also checks the [Slack and Teams listener rules](teams.md#managed-egress-on-helm)
against a loopback proxy. No request reaches a provider.

The [QA matrix](ci/qa-advisory.md) checks live ingress and a threaded reply. The focused test below checks root replies, credential placement, proxy isolation, and Socket Mode. Prepare an authorized model credential.

Use an authorized test channel in one Slack workspace. The gateway bot and the authorized sender must join it. Use a distinct authorized sender bot. Use an existing Socket Mode app and compatible controller, Gateway, and Codex app-server images. CI builds the controller and the runtime with the pinned OpenClaw source, Codex, and Slack plugin when image overrides are absent. To select existing runtime images, supply both `OCC_TEST_KUBERNETES_GATEWAY_IMAGE` and `OCC_TEST_KUBERNETES_AGENT_IMAGE` as digest references; omit both to use the CI build. Direct test execution requires the imported immutable image references from [runtime preparation](kubernetes.md#kubernetes-model-turns-and-secrets). Run the [image smoke](docker.md#images-and-helm) first; version output alone does not prove compatibility.

Install Helm and yq. Enable EnvoyPatchPolicy on the selected Envoy Gateway.
The fixture renders the production chart's separate egress fleet, listener,
network and RBAC resources. It verifies the assigned Gateway listener and
Harness denial, OCC credential and directory requests, and failure with the
actual Envoy Pods stopped. This proves rendered resources and real API/worker Pods, not
an entire Helm release installation or upgrade lifecycle.

`channel-egress-helm-real.test.ts` supplies that separate installation proof. It
installs the actual OCC chart and a disposable PostgreSQL Helm fixture, binds the
chart's tenant roles, uses a permitted HTTPS operator peer, and exercises dedicated
model turns across revision cutover plus Slack delivery. PostgreSQL uses the
repository's pinned fixture image unless `OCC_TEST_PRODUCTION_POSTGRES_IMAGE`
selects another qualified immutable reference.

On a fresh installation, the Helm case configures both Channel Drivers and checks
that the Slack Gateway cannot reach the Teams storage host. Hosted Slack Live
has no Teams bot. To check the Teams-only and combined deployments, follow
[Managed egress on Helm](teams.md#managed-egress-on-helm).

Before provisioning the Slack-enabled topology or posting, the test uses the Gateway bot's `conversations.info` response to identify the exact public or private channel. The response must explicitly report `false` for both `is_im` and `is_mpim`, including for legacy private channels. The Gateway bot's paginated `conversations.members` response must include both bot users. The distinct sender must independently read channel history. The sender does not need channel-read scope.

Put these settings in the private environment file:

| Variable                          | Value                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------- |
| `OCC_TEST_SLACK_CHANNEL_ID`       | Shared test channel.                                                                    |
| `SLACK_APP_TOKEN`                 | Gateway Socket Mode token, starting with `xapp-`.                                       |
| `SLACK_BOT_TOKEN`                 | Gateway bot token, starting with `xoxb-`.                                               |
| `OCC_TEST_SLACK_SENDER_BOT_TOKEN` | Distinct sender bot token, starting with `xoxb-`; it stays with the test runner.        |
| `OCC_TEST_CODEX_TOKEN_FILE`       | Optional private Codex service-account PAT file for the focused dedicated suites below. |

```sh
OCC_TEST_SLACK_LIVE=1 \
  node --env-file="$TEST_ENV_FILE" --test tests/integration/harness-topology-k3d-slack-real.test.mjs
```

`OCC_TEST_SLACK_EVIDENCE_PATH` optionally retains the nonsecret delivery receipt
outside the checkout. The test verifies the sender against Slack history and
correlates the reply with one completed native Codex turn.

`OCC_TEST_CODEX_TOKEN_FILE` selects Codex PAT authentication only for
`harness-topology-k3d-slack-real.test.mjs` and
`channel-egress-kubernetes-real.test.ts`. Use an owner-only mode-0600 file that
passes the protected-file checks. Only the dedicated Harness receives the PAT;
the Gateway does not. Dedicated startup performs a bounded model authentication
probe even when a case requests no chat turn. The full Helm Slack runner still
requires API-key authentication and does not accept this option.

The same lane runs `channel-egress-kubernetes-real.test.ts` through normal Agent
APIs and real workers. It covers distinct Driver generations, concurrent
allocation, rejected allocation writes, capacity refusal, retry, channel disable,
port reuse and deletion. A unique DNS name in the disposable cluster points first
to a public Slack address, then to private and mixed answers. The test restores
its DNS configuration during teardown. Private addresses are negative cases only.
Its controlled endpoint checks are transport proof, not a second provider integration.

The test posts a real message and leaves it in the channel. It checks the reply and delayed duplicates. Run live Slack suites serially so Socket Mode consumers do not compete. The fixture enables bot mentions only for the test channel and keeps `requireMention` enabled. Do not enable bot access account-wide. Run the ordinary runtime file separately for its coverage; this Slack test does not verify Teams.

## Service-account coverage

The [ServiceAccount Driver conformance suite](../../tests/conformance/service-account-driver.test.ts)
covers the provider contract with synthetic data. The
[ServiceAccount HTTP suite](../../tests/integration/occ-service-account-lifecycle.test.ts)
covers native accounts, credential privacy, and Namespace access.
The [PostgreSQL issuance case](../../tests/integration/postgres-service-account-compensation.test.ts)
checks fresh PAT enrollment, Source binding, and independent issuer revocation
with loopback HTTPS. Use the [PostgreSQL setup](postgresql.md). Live provider
revocation and model execution require separate verification.

## One-off channel upgrade proof

Run the [manual lane](../../scripts/ci/test-suites/channel-egress-upgrade.json)
to verify both the [disabled installation](../../tests/integration/channel-egress-disabled-helm-real.test.ts)
and the [Slack upgrade](../../tests/integration/channel-egress-upgrade-helm-real.test.ts).
The Kubernetes/Codex QA selector runs both files and checks for skips.
The manual lane also requires a passing result for each named test.

**This command enables live Slack and model calls.** Reserve the Socket Mode
app and use an approved test channel. Messages remain in the channel.

1. Prepare a disposable [k3d cluster](kubernetes.md#kubernetes-model-turns-and-secrets)
   that enforces NetworkPolicy. Select a `k3d-*` context with a loopback HTTPS
   endpoint and an explicit port. Use the Envoy setup above in
   `envoy-gateway-system`. Check that you can list nodes and ServiceCIDRs.
2. Stage the images by digest on the nodes. Use the same commit
   before PR #6529 for the chart directory (`OCC_TEST_CHANNEL_EGRESS_SOURCE_CHART`)
   and controller (`OCC_TEST_CHANNEL_EGRESS_SOURCE_CONTROLLER_IMAGE`).
   Build both target controller images from the tested commit. Give the
   subsequent image (`OCC_TEST_CHANNEL_EGRESS_NEXT_CONTROLLER_IMAGE`) a different digest.
3. In a clean shell, set `TEST_ENV_FILE` to a [private file](README.md#requirements-and-credentials)
   outside the checkout. Supply every `requiredEnv` input in the manifest,
   including the model API key, Slack credentials, Gateway CA certificate and
   key paths, seccomp profile and actual proxy source CIDRs.
4. Set `PRIVATE_PARENT` to an existing private directory you own. Each attempt
   needs an unused path. By default, preparation and both serial tests share
   30 minutes. [Final cleanup](ci/run-lanes.md#results-and-cleanup) has a separate
   120-second budget.

From the target checkout on Linux, set `mode=hook` and run this command.

```sh
OCC_TEST_CHANNEL_EGRESS_DATABASE_MODE="${mode:?}" node --env-file="${TEST_ENV_FILE:?}" \
  scripts/ci/run-tests.ts run channel-egress-upgrade --lifecycle complete \
  --attempt "${PRIVATE_PARENT:?}/${mode:?}"
```

Require exit zero. In `$PRIVATE_PARENT/$mode`, verify both named passes in
`run.json` and successful preparation, execution and cleanup in `result.json`.
Keep the mode, source commits and image digests with each private result.
Check the cluster for leftover resources even if cleanup passed. Resolve
any uncertain effects before another attempt.

Then set `mode=separate` and repeat the command and checks. Only the Slack
upgrade case selects the migration mode. In separate mode it runs the migrator
and verifies the database at each handoff.
