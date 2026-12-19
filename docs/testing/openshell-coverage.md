---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# What the OpenShell Sandbox suite proves

The [OpenShell workflow fixture](../../tests/helpers/openshell-sandbox-workflows.mjs)
uses OCC TokenService for Gateway tool policy, Scratch, model Source withdrawal,
and upstream outages. Namespace bootstrap also uses OCC TokenService.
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

## Private inference

Run [Dedicated Codex and OpenClaw](../../scripts/ci/test-suites/openshell-private-model.json)
in parallel against controlled HTTPS servers. Each test has its
own database and namespaces in the same disposable cluster. For a local
controller build, [export `NODE_BASE_IMAGE`](openshell.md#openshell)
to an approved Node 24 image pinned by digest. The tests use synthetic
credentials, a local OAuth issuer and scripted model replies.

```sh
(
  set -e
  run=$(mktemp -d)
  trap 'node scripts/ci/cleanup.ts --state "$run/state.json"' EXIT
  node scripts/ci/prepare.ts --lane openshell-private-model --state "$run/state.json"
  node scripts/ci/run-tests.ts run openshell-private-model \
    --state "$run/state.json" --results "$run/results.json"
)
```

The server runs on the private k3d network outside the
[protected cluster ranges](../reference/drivers/kubernetes-compute/configuration.md#network).
Each Harness first calls the private IPv4 address on port 8443 with a static
key. A closed port then blocks Codex startup. A certificate name mismatch
blocks OpenClaw startup.

Both recover using a saved provider at a headless Service’s DNS name.
The test simulates the browser redirect and exchanges the code through OCC.
The server checks the injected token and tool result before and after renewal
on the same revision. Codex uses Responses. OpenClaw uses Chat Completions.
After withdrawal, the Supervisor must deny the next attempt in the same Sandbox.
The server must receive no new authenticated request. These tests do not
check model quality or enforce TLS for arbitrary Sandbox clients.

## Outages

The upstream outage case uses a dedicated Codex Agent, TokenService, and the
OpenShell Credential Proxy. Supply `OPENAI_API_KEY` and `OCC_TEST_OPENAI_MODEL`.
The case needs no GitHub or Codex PAT. It uses the OpenAI preset for the standard
endpoint or a Namespace-scoped Static Template for an approved custom HTTPS
endpoint with a DNS hostname. Native OpenClaw qualification remains separate.

After a successful Gateway shell turn, the test suspends the original provider
Sandbox and waits for its Pod to disappear. Redeploying the active Agent must be
refused. Stop retires the old Sandbox. The replacement must serve the same
Workspace file. The supervisor trusts the Workspace Gateway CA for inspected
node enrollment and the Git receiver CA for the relay.

Both model DNS overrides use private k3d peers outside the
[protected cluster ranges](../reference/drivers/kubernetes-compute/configuration.md#network).
Each peer forwards TCP to one test Pod without terminating TLS. For the first
override, OpenShell must reach the receiver and reject its untrusted certificate
without sending an HTTP request. The test restores DNS before checking the outages.

- **Git upstream.** A local GitHub App issuer grants read access to one repository.
  From the same Harness, stock Git runs `ls-remote` through CONNECT to a disposable
  HTTPS receiver. The admitted revision must bind the model to `OPENAI_API_KEY`
  and Git to `GITHUB_TOKEN`. Before and after the outage, the receiver hashes
  the Authorization header. The fixture compares that digest with the expected
  Basic header digest for the issued token. During the outage the dial must fail
  and the receiver must see no request.
- **Model provider.** A client in the Agent Gateway Pod asks the Codex app
  server to start a turn. Codex must acknowledge the turn and report that same
  turn failed. Before and after the request, the model hostname in that Pod
  must resolve to the same TCP relay. The relay must receive a TLS connection
  during the turn. Each connection attempt from the relay to the same Service
  with no endpoints must fail. The relay closes the client connection after
  a failed dial or a two-second timeout. It does not decrypt the request.
  After DNS restoration, the client must receive the recovery reply on the
  same active revision. Neither result may expose the model credential.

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
