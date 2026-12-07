# Agent Sandbox Core lifecycle test

The opt-in Core test uses an operator-owned, empty namespace on disposable k3d.
Its synthetic Harness stays unready; it does not prove OCC API deployment, model
inference, network enforcement, or runtime isolation.

## Prepare the fixture

The operator installs the Core v0.5.2 controller, a RuntimeClass, and a storage
class. Import the Node image pinned in the test. The test does not install a
controller, create a namespace, or grant permissions.

The kubeconfig must select an explicit `k3d-*` context and loopback HTTPS API.
Give its identity `get` for the named namespace and controller Deployment. In
the test namespace, grant `get`, `list`, `create`, and `delete` for Pods and
NetworkPolicies. Grant `get`, `create`, and `delete` for PVCs, Secrets,
ConfigMaps and Services. Grant `get`, `list`, `create`, and `delete` for Core
Sandboxes. The API discovery endpoints must be readable by the Kubernetes client.
The operator sets namespace label `testing.openclaw.dev/disposable-owner` to a
fresh 32-character lowercase hex marker. Supply the marker and the namespace UID
to the test. Use a namespace whose name starts with `oce-as-test-`.

The test creates a synthetic model key in its owned Secret. The driver requires
the fixture configuration field `credentialSha256` to contain the lowercase
SHA-256 digest of that exact test key. It checks the OCE Secret identity, keys,
and digest before it creates a Sandbox. Do not use a real model credential.
The check does not make the OCE-generated Secret immutable. The disposable
cluster must prevent other writers from changing it after the check.

## Run the test

Set the inputs in the [Core test lane](../../scripts/ci/test-suites/agent-sandbox-core-real.json)
in a private environment file. Run:

```sh
OCC_TEST_AGENT_SANDBOX_CORE_REAL=1 \
  node --env-file="$TEST_ENV_FILE" --test tests/integration/agent-sandbox-core-real.test.ts
```

The test checks the controller image digest, rejects a different model-key digest,
refuses existing names, creates the
fixture, and checks create, retry, ownership refusal, and removal against the
Core API. It removes only names and UIDs that it owns. The Driver removes the
revision NetworkPolicy after the Sandbox and Pod are gone. If cleanup fails,
retain the namespace and reconcile its named resources before another run.

## Test the OCC API path

The separate [API test lane](../../scripts/ci/test-suites/agent-sandbox-api-real.json)
requires a loopback disposable `openclaw_k8s_*` database, the local Envoy Gateway,
and a ready synthetic Responses fixture. Its Installation file must select the
experimental driver, an embedded-data kubeconfig, the local Gateway, and the
SHA-256 of the generated synthetic key in `OCC_TEST_AGENT_SANDBOX_MODEL_KEY`.
That key must match `SYNTHETIC-OCE-EGRESS-<uuid>-v1`. Set the fixture hostname
to `model.as03.test`, its port to 8443, and Compute's `runtime.modelProvider`
to `https://model.as03.test:8443/v1` with the `openai-responses` protocol.
The runtime image must trust both
the fixture CA and the Gateway CA. The Gateway API key file and CA file must be
local test files.

The host test process also needs a verified DNS or loopback TLS route to the
local Envoy Gateway. Preserve the original Envoy hostname for SNI and certificate
verification, and trust its public CA. Keep the in-cluster Gateway URL and route
unchanged. See the [host relay helper](../../tests/helpers/workspace-gateway-host-relay.ts)
for the existing local relay pattern.

Prepare a separate empty external tenant Namespace with the lifecycle annotation,
restricted Pod Security, the disposable-owner marker, and scoped test access.
Supply its name, UID, and marker in the `OCC_TEST_AGENT_SANDBOX_API_NAMESPACE`,
`OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_UID`, and
`OCC_TEST_AGENT_SANDBOX_API_NAMESPACE_OWNER` inputs. Startup reads both the
fixture and tenant through the pinned cluster client. Compute, Configuration,
and Secret resolve only this named tenant and check its identity on each read.
This scoped binding cannot establish global Namespace-label uniqueness; it is
for a disposable installation with a single external tenant. It rejects partial
or split-layout ownership on that tenant. The test creates the synthetic
Secret through OCC, waits for the Agent and Core Pod to become ready, stops the
Agent, and requests cleanup through OCC. If the Agent identity or cleanup cannot
be confirmed, stop the worker and preserve the test Namespace for inspection.
The test reports the first provisioning failure and any cleanup failure separately.
Cleanup reports only redacted API status, code, and message; it stops before
deleting the Namespace when resource termination or ownership is uncertain.
The disposable local API lifecycle passed: deploy, Ready, stop, and cleanup.
This result does not prove a live production deployment, a user turn, or
process-memory isolation. The runtime Pod uses an ephemeral HOME and keeps its
root filesystem read-only.

The local-only QA matrix selector is `agent-sandbox-local`. Select Kubernetes and
Codex and provide the same inputs. Managed QA also requires
`OCC_TEST_AGENT_SANDBOX_NETWORK_EVIDENCE_FILE`: an absolute path in a private,
runner-owned temporary directory. After the Ready diagnostic, the independent
operator probe must atomically write a private JSON file with exactly the matching
`sandboxUid`, `podUid`, `controlReachable: true`, and `sandboxBlocked: true`.
The test waits at most 25 seconds before Stop. This experimental scenario is not
part of the hosted advisory selection.

The direct command below can omit the evidence path for a lifecycle-only run.
That run does not prove the network fence; the test reports that limit.

```sh
OCC_TEST_AGENT_SANDBOX_API_REAL=1 OCC_AGENT_SANDBOX_DISPOSABLE=1 OCC_HOST=127.0.0.1 \
  node --env-file="$TEST_ENV_FILE" --test tests/integration/agent-sandbox-api-real.test.ts
```

## Recover a retained operation lock

The experimental Driver creates one operation ConfigMap per Driver and namespace.
It retains that lock if a write or cancellation has an uncertain result. Do not
remove it while any worker might still complete a request. Stop the disposable
workers and confirm that all their requests have ended. Inspect the lock UID and
the exact Sandbox, Pod, Service, launch ConfigMap, and NetworkPolicy for the
revision. Resolve any remaining resources and preserve the network fence while a
Pod exists. An authorized operator can then delete the verified lock with its UID
precondition and retry cleanup. The test leaves the namespace intact when a lock
remains; it does not recover an uncertain operation automatically.

An owned revision Stop claim remains while foreground deletion is pending. It
blocks provisioning between Stop retries. The Driver removes it by UID only after
the Sandbox and its Pods are absent and the revision resources are cleaned up.
Keep the claim and fence during recovery; do not remove them to force a retry.
