---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# What the OpenShell Sandbox suite proves

The [OpenShell workflow fixture](../../tests/helpers/openshell-sandbox-workflows.mjs)
uses OCC TokenService for Gateway tool policy, Scratch, and model Source withdrawal.
Namespace bootstrap also uses OCC TokenService. The upstream outage scenario still uses the retired
Credential Gateway Driver and requires a matching pre-cutover release.
The [archived scenarios](https://github.com/openclaw/openclaw-enterprise/blob/bfe2cc4cac1ba1de94a471a0c24e1f47ef0247db/docs/testing/openshell-coverage.md)
describe the former Gateway OAuth refresh, generic credential injection, and
in-place network policy tests.
See [current Source verification](../reference/credential-sources.md#implementation-status).

## Installation ceiling qualification gap

The retired `sandbox-policy` QA scenario contained the saved Installation ceiling
checks. That scenario used retired revision contracts and cannot qualify current
behavior. PostgreSQL and HTTP tests cover saved ceiling administration and
admission. A supported real Agent workflow still needs to prove ceiling changes
and allowed and denied traffic with OpenShell and model execution. The retained
OpenShell scenarios do not provide that proof.

## Gateway tool policy

Select `openshell-gateway-tool-policy-real.test.ts` with either
`OCC_TEST_OPENSHELL_HARNESS=openclaw` or `codex`. Supply `OPENAI_API_KEY` for
the static OpenAI Source. The Installation admits the stock Harness executable
for the Source's model requests. The full lane also requires `CODEX_ACCESS_TOKEN`
for its PAT-specific cases.

The scenario deploys the first revision with Gateway managed mode off so a human
administrator can run the command-job control. A live Control UI administrator turn enters through authenticated Envoy.
The model runs shell and child tasks on the Harness and creates, runs and updates a caller-owned schedule.
It then checks refusals to convert that schedule to a command or retarget it to
another Agent. After a human converts the same owned job to a disabled command,
model attempts to update, enable or run it must leave the job unchanged and the
command canary absent. A foreign-job update is also refused. Direct human updates
and a successful canary command remain positive controls.

Separate `tools.invoke` probes check an excluded administrative tool and a denied
message action. They are direct invocation checks, not model-origin execution.

The scenario then stops the Agent, waits for its runtime to be removed,
enables Gateway managed mode and deploys a revision with a
narrower tool policy. The Gateway refuses the saved command job. The test
observes replacement Gateway and Harness Pods and retirement of the old Sandbox
before continuing the same conversation. It checks that the removed tool is
withheld from discovery or that its reconstructed callback refuses execution,
while a permitted automation call still succeeds. This tests policy activation
through replacement after old work ends. It does not test mid-turn policy changes.

A reconstructed Codex thread checks omission of excluded declarations. OpenClaw owner tests cover retained and fallback callbacks. Harness-local configuration, credentials and process protection require separate proof.

The tool-policy proof reports structured worker failures while it runs. If an
initial or replacement revision fails to activate, it also reports persisted
work state and a bounded summary of recent worker events before cleanup. Compute
preparation summaries retain the step, error class, status, and cleanup cause;
they exclude provider responses and chat text. Its bounded teardown attempts every
registered cleanup and emits an `openshell-fixture-teardown` outcome, so a failed
deployment and an incomplete cleanup remain distinguishable.
Cached provisioning failures print before diagnostic reads; a fixed notice reports budget expiry.
Both failure paths use one 60-second diagnostic budget and preserve the original
error if evidence collection fails. Printed `ACCESS_DENIED` means the worker's
fixed `AUTHORIZATION_DENIED` code; this spelling survives the log exporter's
credential redaction. Queue rows print separately to avoid line clipping.

## Native permission refusals

A refused Codex PAT revision collects a bounded diagnostic before preserving the
original failure. See [native permission diagnostics](openshell-permission-diagnostics.md)
for requirement/grant comparisons, fallback-source observations and proof limits.

## Outages

The upstream outage test replaces the Harness after a successful model turn, then
redirects the model host to a receiver with an untrusted certificate. The turn
must fail with a rejected handshake and no HTTP request at the receiver. The
test restores DNS before it checks each outage.

- **Tool upstream.** The echo Service selects no Pod. OpenShell must end the
  request without a response (curl exit 52), or hold it until curl's bounded
  timeout (exit 28). The upstream must receive the source's own token again once
  the Service is restored.
- **Model provider.** For a DNS endpoint, cluster DNS sends the model host to a
  Service with no endpoints. The turn must fail without exposing the model
  credential, and the same version must serve the next turn once DNS is
  restored. An IP endpoint reports this check as not run.

## Update and withdrawal

The withdrawal case checks the running Harness for exposed credential material,
pushes the static model Source, replaces its credential, then withdraws the binding.
It waits for revocation and confirms the same Sandbox lost its model Provider.
The Harness Pod and process must survive, and the next model turn must fail.
The failed request alone does not identify the refusal cause.

## Namespace bootstrap

`namespace-driver-openshell-k3d-real.test.ts` uses shipped Installation bootstrap,
PostgreSQL and the queued worker. It renders gateway configuration without
installing gateway workloads. Selected Drivers create the gateway, signing key,
and Workspace. The test checks zero persisted Agents, actual Pod readiness,
gateway health, Workspace ownership, and distinct resources for a later Namespace.
Prerequisites: operator-installed CRDs, RBAC and Envoy Agent routing. Retain restricted tenant PSA; OCE configures no RuntimeClass or exemption.
Select `OCC_TEST_NAMESPACE_OPENSHELL_REAL=1` with the prepared `openshell` lane
file environment, or QA scenario `namespace-lifecycle` with
`OCC_TEST_QA_SANDBOX_ENV`.
After both checkpoints, the test creates a native OpenClaw Agent in each Namespace
through the API, deploys it through the same worker and OpenShell gateway, and
checks a real model reply through authenticated Agent routing. It deletes each
Agent through the API before Namespace cleanup. Each Agent uses a static OpenAI Source in its own Namespace. The API and worker
use separate grants on the private TokenService store. This case does not exercise
projected workload identity.

The selected file requires `OPENAI_API_KEY` and `OCC_TEST_OPENAI_MODEL`. The QA
entry point requires `OCC_TEST_QA_OPENAI_KEY_FILE`, `OCC_TEST_QA_OPENAI_MODEL` and
`OCC_TEST_QA_SANDBOX_ENV`, with the `OpenClaw` preset and Kubernetes installation.
It also checks pending setup, graceful worker restart, IAM denial and revocation,
quota refusal, unavailable gateway cleanup, deletion without tenant RoleBindings,
and deletion of an unclaimed external Namespace while preserving its operator-owned resources. Active database-lease
loss remains outside this live case. See the [implementation plan](../../specs/plans/0035-namespace-driver-lifecycle.md)
for recorded run results and remaining delivery checks.
