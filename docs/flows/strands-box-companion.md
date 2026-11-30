# Run the Strands Box companion

Build the provider layer from [its Dockerfile](../../deploy/runtime/strands-box/Dockerfile) against the OCE runtime for the target architecture. In the build context, supply the reviewed `strands-box`, `strands-box-sock-alias` and `strands-box-contain-trampoline` binaries. Put the matching bridge modules in `bridge/`. Set the build arguments `OCE_RUNTIME_IMAGE` and `STRANDS_BOX_SOURCE_REVISION`. The image runs as `node`. The Sandbox Driver owns Pod creation and admission.

## Startup and transport

The OpenAI credential preview uses the container receiver from
[Strands Box #482](https://github.com/strands-agents/box/pull/482). If you use a
released Box binary, use the separate [stock Box preview](https://github.com/openclaw/openclaw-enterprise/pull/7373).

For the receiver preview, start with a new Agent and follow the
[upgrade guidance](../reference/drivers/strands-box.md#experimental-openai-api-key-isolation).
The API records a distinct Sandbox Driver ID. The Worker checks that ID before
projecting the key. The revision still uses ordinary `unprotected` admission.

1. The supervisor reads the mounted manifest and runs Box with `/etc/strands-box/box.toml`. [outer.mjs](../../deploy/runtime/strands-box/outer.mjs) owns the child lifetime. Box supplies the private PID namespace. Its standard input and output carry framed channel messages. Child logs go to standard error.
2. The contained [bootstrap](../../deploy/runtime/strands-box/inner.mjs) opens the projected files named by `secretEnvironment` and starts the admitted `command` in `workspace`. By default, the model credential is among these inputs. With the [OpenAI preview](../reference/drivers/strands-box.md#experimental-openai-api-key-isolation), only the supervisor mounts the key and passes it to Box. The bootstrap refuses a missing or malformed placeholder and any secret projection. Box checks the exact placeholder at dispatch before substituting the key.
3. The [listener initializer](../../deploy/runtime/strands-box/initialize-listener.mjs) creates a certificate for the Pod. The Gateway and worker verify the admitted certificate before sending credentials. The [supervisor](../../deploy/runtime/strands-box/supervisor.mjs) validates the revision bearer before passing native traffic to the contained process. The diagnostic listener accepts the revision readiness request and cannot upgrade to a native session. The [handshake](../../deploy/runtime/strands-box/handshake.mjs) checks native initialization. Readiness retains capacity when session channels are full.
4. The contained proxy forwards the configured Gateway address over the private stream. Other destinations use Box's policy proxy. A failed connection closes the channel. A normal EOF lets the destination finish its queued writes.

## Kubernetes startup convergence

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) requests the Harness endpoint, then reads its status. The [Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box.ts) reuses an owned, immutable listener receipt with a valid pinned certificate. Without a receipt, startup is pending only for an empty Pod list or one revision-labelled Pod with a valid UID, no deletion request and a verified controller chain through its ReplicaSet to the expected Deployment. Its phase must be absent, `Pending` or `Running`. The initializer must be absent, running, or waiting with no reason, `ContainerCreating` or `PodInitializing`.

Pending startup raises `TransientDependencyError` without creating a receipt or granting readiness. A successful initializer must provide a certificate matching the Pod UID and both Service hostnames, with a valid self-signature and non-CA status. Ownership, state and certificate failures refuse discovery. Endpoint preparation spends an attempt on these refusals. The later status read also treats `DependencyUnavailableError` as transient.

The [Worker](../../apps/controller/src/worker.ts) defers pending startup, and the [PostgreSQL queue](../../packages/occ/src/state/postgres-work-queue.ts) restores the attempt. The [deadline](../reference/controller/reconciliation.md#deferred-namespace-and-agent-convergence) defaults to 15 minutes from operation creation. Startup still pending at the deadline fails with `SANDBOX_GATEWAY_UNAVAILABLE`. The [status tests](../../tests/conformance/strands-box-status.test.ts) cover refusals.

Run `node --test tests/conformance/strands-box-transport.test.ts` for channel limits, proxy handling and shutdown. When startup stalls, check for a refused native handshake, a failed child, or missing projected files. An HTTP 401 on the native listener indicates missing or invalid transport credentials. Inspect revision and Pod status without logging bearer headers or Secret values.
