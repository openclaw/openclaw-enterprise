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
It executes the product filter chain in the pinned Envoy image and checks CIDR,
excluded-IP, and alternate numeric authority denials before proxy contact. It
does not prove an Agent deployment or a live Slack connection.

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

Slack Live runs without Microsoft credentials. To check Teams and combined
Slack and Teams egress on a fresh Helm installation, set all three variables
for a dedicated Teams test bot. Set `OCC_TEST_TEAMS_APP_ID` and
`OCC_TEST_TEAMS_TENANT_ID` to the app and tenant UUIDs. Set
`OCC_TEST_TEAMS_APP_PASSWORD_FILE` to the path of its private password file.
The Helm test reports when it runs only Slack checks. It rejects incomplete
Teams settings before setup. The Teams checks use Microsoft OAuth during
deployment. They do not change a Teams endpoint or send a Teams message.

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

Use the explicit `channel-egress-upgrade` QA scenario with Kubernetes and Codex.
Its [upgrade case](../../tests/integration/channel-egress-upgrade-helm-real.test.ts)
shares the real workflow with the fresh-install case. Supply the Slack lane inputs plus `OCC_TEST_CHANNEL_EGRESS_SOURCE_CONTROLLER_IMAGE` and `OCC_TEST_CHANNEL_EGRESS_SOURCE_CHART` for the matching pre-PR-6529 source. Supply
`OCC_TEST_CHANNEL_EGRESS_NEXT_CONTROLLER_IMAGE` for the subsequent ordinary image
upgrade; that image must be built from the target source commit with a different
image digest. This operator-selected scenario runs the actual script and regular Agent workflow; it is outside the default advisory matrix.

Run the one-off scenario once with `OCC_TEST_CHANNEL_EGRESS_DATABASE_MODE=hook`
and once with `separate`. The separate case executes the chart-selected migrator
and its require-current check during each handoff.
