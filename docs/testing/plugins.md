---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Agent plugin testing

## Overview

Run Agent plugin tests for API, Driver, persistence, and runtime behavior from the repository root. The [plugin reference](../reference/agent-plugins.md) describes supported behavior.

## Verify Google Workspace delivery

Use a disposable Installation and test mailbox. Repeat with each TokenService
Driver. Record the commit, image digests, actual OpenClaw, OpenShell and
`gog` versions and the selected owner. Keep mail, account identifiers,
placeholders and credentials out of evidence.

1. Follow [Dedicated OpenClaw setup](../guides/topics/openclaw-plugins.md#select-a-plugin-and-account)
   with a GET-only Gmail messages subtree and a separate model Source. Use the native
   OpenShell Credential Proxy. Check that no Plugin middleware is registered.
2. Compare the admitted requests with the loaded policy and Provider. In a
   real Agent turn, list one ID and read it with `gmail.users.messages.get`.
   Request only `fields=id` on the read. Compare IDs inside the worker and
   return only whether they match. Check that discovery on the
   same host has no binding. A successful public response cannot prove the
   absence of an Authorization header.
3. In an isolated run with synthetic credentials and a controlled HTTPS receiver,
   confirm an authorized request carries a credential and discovery carries none.
   Record only presence and counts. Block all external delivery. Verify the
   Sandbox denies HEAD, a write and a path outside the subtree (such as a
   thread read) before they reach the receiver. Never send a write to Google.
4. Withdraw the account. Verify that credentialed list access stops and the
   model remains usable. Stop the Agent and remove the disposable resources.

### Recorded Gmail checks

[OCC](https://github.com/openclaw/openclaw-enterprise/issues/8123#issuecomment-7401015972)
and [OpenShell](https://github.com/openclaw/openclaw-enterprise/issues/8123#issuecomment-7401321424)
each passed on local controller `d8b5637b77924b3b1351430d783ff6eb23a316d0`.
The Linux amd64 worker ran OpenClaw 2026.11.10 and `gog` 0.46.0 with
OpenShell 0.1.11. Each Agent listed one message and read it by ID with
`fields=id`. OpenShell blocked a thread read. After withdrawal, the model
and discovery still worked and OpenShell blocked the list. OCC removed its
delivery copy. OpenShell kept its Source Provider.

The [isolated receiver](https://github.com/openclaw/openclaw-enterprise/issues/8123#issuecomment-7400449326)
saw no credential on either discovery host. OpenShell blocked the test POST
before forwarding it. Neither live run attempted a write or fetched an
attachment. The [messages subtree](../reference/drivers/openclaw-plugin.md#google-workspace-requests)
allows attachment reads.

## Local and integration suites

| Coverage                 | Command                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API and contracts        | `pnpm test:conformance` and `node --test tests/integration/occ-api.test.mjs`                                                                                                     |
| Plugin discovery         | `node --test tests/integration/plugin-discovery-api.test.ts`                                                                                                                     |
| Driver and startup       | `node --test tests/conformance/plugin-driver.test.ts tests/integration/plugin-driver-startup.test.ts`                                                                            |
| Compute boundaries       | `node --test tests/conformance/plugin-compute.test.ts tests/conformance/plugin-compute-codex-install.test.ts tests/conformance/ssh-compute.test.ts`                              |
| Persistence and recovery | Run the prepared `postgres-application` and `postgres-platform` lanes using the [PostgreSQL procedure](postgresql.md#revision-worker-tests); each lane needs its own state file. |

The discovery fixture uses simulated provider responses. These checks do not prove a live provider or native runtime.

### Kubernetes status transport

Add `--agents 1` to `k3d cluster create` in the [Kubernetes HTTP fixture](kubernetes.md#kubernetes-http-fixture).
Follow that setup through image import. This standalone test needs a ready,
schedulable worker node and does not require PostgreSQL.

Set `OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS` to the comma-separated IPv4
CIDRs for the [API server’s Pod proxy source addresses](../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking).
This command uses the fixture’s example paths and cluster name.

```sh
OCC_TEST_KUBERNETES_KUBECONFIG=/tmp/oce-k3d/kubeconfig \
OCC_TEST_KUBERNETES_CONTEXT=k3d-oce \
OCC_TEST_KUBERNETES_IMAGE=oce-fixture:local \
OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS="${OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS:?Set the API-server Pod-proxy source CIDRs}" \
  node --test tests/integration/kubernetes-plugin-status-real.test.ts
```

This checks status transport and restart behavior with controlled producers. It does not prove native plugin compatibility.

## Imported plugins on dedicated OpenClaw

Use a dedicated Kubernetes OpenClaw Agent with the OpenShell Sandbox for hosted
MCP. [Import a package](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent)
and record the release digest, Agent revision and runtime image digest.

- For skills, check a supporting file from a fresh turn. Restart and repeat
  without the upload archive. Verify a new release changes the result only after
  a new deployment. A workspace skill with the same name can take precedence.
- For a hosted server, enable one harmless tool and leave another disabled.
  Check the provider's request count. The selected tool must reach the server,
  and the disabled tool must produce zero requests. Withdraw the Source, restart
  the worker and check again. Repeat both paths for a mixed release.

The [delivery plan](../../specs/plans/20261105-dedicated-openclaw-plugin-import.md#verification)
distinguishes earlier runs with patched Gateways from this runtime. A Console
preview or saved release is insufficient evidence of deployment.

### Check companion files on a dedicated Harness

Use the [disposable k3d model setup](kubernetes.md#kubernetes-model-turns-and-secrets).
Run each Harness with its own runtime policy. Start with dedicated OpenClaw.
Repeat on dedicated Codex when the release is selectable there. Record an
admission refusal as blocked. Keep the Harness mounts and tool policy unchanged.

```bash
probe=tests/fixtures/imported-skill-companions.ts
work=$(mktemp -d)
node "$probe" make "$work/plugin.tgz"
```

1. Import the generated Claude archive. Check the digest and both skill names,
   publish the release and deploy it to a fresh Agent. Verify the active revision
   and confirm the Harness Pod has no imported skill mount.
2. Send the two printed prompts in separate, fresh [Gateway TUI sessions](../guides/deploy/production-tui.md).
   Save their full keys as `READ_SESSION` and `REFUSAL_SESSION` (for example,
   `agent:main:$TUI_SESSION`). Set `HARNESS` to `openclaw` or `codex`.
3. Compare the read reply with the two lines below, in order. The refusal reply
   must contain neither line. Check the Gateway transcript with the same
   `OCC_TEST_KUBERNETES_KUBECONFIG` and `OCC_TEST_KUBERNETES_CONTEXT`.

```bash
for side in east west; do
  tar -xOf "$work/plugin.tgz" "skills/companion-$side/references/nested/marker.txt"
done
node "$probe" check "$work/plugin.tgz" "$HARNESS" "$GATEWAY_NAMESPACE" \
  "$REVISION_ID" "$READ_SESSION" "$REFUSAL_SESSION"
```

Require a read-only Gateway release, successful `skills_read` calls for both
instruction files and both nested UTF-8 files, and a rejected path into the
other skill. A placement can allow instructions alone. Record the image digests,
revision, release digest and result for each Harness. Remove the temporary
archive and disposable resources after both checks.

## Native startup metadata reads

After credential authorization under the [contribution policy](../../CONTRIBUTING.md), inject `CODEX_ACCESS_TOKEN` without printing it. Set `OCC_TEST_KUBERNETES_AGENT_IMAGE` to an available immutable image containing Codex `0.164.0`, and start Docker.

```sh
OCC_TEST_CODEX_STARTUP_READS_REAL=1 node --test \
  --test-name-pattern='native Codex app-server' \
  tests/integration/codex-plugin-startup-reads-real.test.ts
```

The test removes its container. It checks the authenticated metadata protocol, not a model turn or connector call.

### Offline native local plugins

With a qualified image containing stock Codex `0.164.0`, Node, and `ws`, run:

```sh
OCC_TEST_RUNTIME_IMAGE=<qualified-image> node --test \
  tests/integration/runtime-image-codex-local-plugins.test.ts
```

The `images-runtime-startup-3` lane runs two cases in separate containers, with
`--network none`, UID 1000, fresh homes, and read-only mounts of two synthetic
skill packages. The test stages only its TypeScript clients, setup data, packages,
and generated OCE launcher in a temporary read-only context. Node loads the clients
from files; the normal tests project typechecks them. No account credentials, host
home, or model turn are used.

The protected control runs the generated OCE launcher with empty selections and
its original disabled plugin features. The production release signer supplies
synthetic enrollment. A wrong bearer cannot upgrade; the correct external client
initializes and reads the native session. Both packages are registered locally on the read-only mount. Native detail
requests must fail with plugins disabled, and neither skill may load. This client
performs no configuration write or installation. The Harness receives only the
bearer verifier and public release key.

The second case tests stock-native compatibility for the proposed plugin
preparation path. It selects one trusted package before starting a separate
stdio app-server, installs it, and checks the plugin ID and installed skill file.
The excluded package must stay uninstalled and disabled; disabling or omitting
the selected entry must remove its loaded skill. This is not a protected OCE
selection or a serving-client installation contract. A component-only image can
prove these cases without qualifying an OCE runtime image or deployment.

No image input means a reported skip. OpenShell's nonempty-selection refusal and
the remaining protected plugin acceptance requirements are unchanged.

## Native runtime prerequisites

Prepare the [Kubernetes runtime setup](kubernetes.md#kubernetes-model-turns-and-secrets), including immutable gateway and Agent images, an authorized model, a disposable cluster, and the proxy CIDRs above. For one scenario, set its database URL below or use `OCC_TEST_DATABASE_URL`. Set one scenario flag:

Dedicated Codex cases also require the real Envoy Gateway and cert-manager
controllers from [Gateway routing setup](kubernetes.md#private-gateway-routing). Provide
`OCC_TEST_GATEWAY_CA_CERT_PATH` and `OCC_TEST_GATEWAY_CA_KEY_PATH` for that fixture.
The test creates an owned Gateway; Kubernetes Compute creates each Agent route.
Set `OCC_DOCKER_RUNTIME_IMAGE` to the qualified runtime for the fixture's
TLS-preserving host relay. This fixture runs its controller on the host; the
[OpenShell Linear case](openshell.md#linear-tool-use-qualification) instead starts
the shipped control plane and uses its configured OCE Gateway route directly.

| Scenario                                | Flag                                        | Database variable                                   |
| --------------------------------------- | ------------------------------------------- | --------------------------------------------------- |
| Embedded OpenClaw Diffs                 | `OCC_TEST_PLUGIN_DRIVER_OPENCLAW_REAL`      | `OCC_TEST_PLUGIN_DRIVER_OPENCLAW_DATABASE_URL`      |
| Dedicated Codex Linear                  | `OCC_TEST_PLUGIN_DRIVER_CODEX_LINEAR_REAL`  | `OCC_TEST_PLUGIN_DRIVER_CODEX_LINEAR_DATABASE_URL`  |
| Dedicated Codex install or auth failure | `OCC_TEST_PLUGIN_DRIVER_CODEX_FAILURE_REAL` | `OCC_TEST_PLUGIN_DRIVER_CODEX_FAILURE_DATABASE_URL` |

Set the chosen flag to `1`, then run:

```sh
node --test tests/integration/plugin-driver-real.test.mjs
```

`OCC_TEST_PLUGIN_DRIVER_REAL=1` selects all three and requires all three scenario-specific URLs with distinct databases; separate host aliases for one database do not count. Unselected cases skip. The OpenClaw case needs `OPENAI_API_KEY`; the repository's pinned runtime supports `plugins install --no-enable`. Codex cases need an existing authorized account's `CODEX_ACCESS_TOKEN`, an immutable `OCC_TEST_KUBERNETES_AGENT_IMAGE` or `OCC_TEST_KUBERNETES_CODEX_IMAGE`, and the [Codex sandbox profile](../guides/deploy/codex-sandbox.md) on each test node, selected with `OCC_TEST_KUBERNETES_CODEX_SECCOMP_PROFILE`. Choose a supported model with `OCC_TEST_OPENAI_MODEL`; the default is `gpt-6-astra`. Provide sufficient cluster memory for version overlap.

For Linear, connect the account and set `OCC_TEST_CODEX_LINEAR_PROMPT`, `OCC_TEST_CODEX_LINEAR_TOOL_NAME`, and `OCC_TEST_CODEX_LINEAR_RESULT_EXPECT` for a harmless read. For the failure case, connect the successful plugin account and select a real failing plugin; use `OCC_TEST_CODEX_SUCCESS_PLUGIN_ID` and newline-separated `OCC_TEST_CODEX_FAILURE_PLUGIN_IDS` to override the defaults. Calendar tool names differ between accounts: set `OCC_TEST_CODEX_CALENDAR_TOOL_NAME`, `OCC_TEST_CODEX_CALENDAR_RESULT_EXPECT`, and, if needed, `OCC_TEST_CODEX_CALENDAR_PROMPT` for an available harmless read. Never print credentials or account identifiers.

## Per-call approval acceptance

The [dedicated Codex failure case](../../tests/integration/plugin-driver-real.test.mjs) verifies a successful harmless Calendar read after a plugin failure. To verify human and automatic approval separately, use normal Agent turns and record the approval decision and tool execution for each turn.

## Tool override acceptance

To verify a tool override, enable a harmless read and confirm execution in the session transcript. Disable the same tool and confirm that the Agent cannot execute it.

## Current proof notes

The nested policy contract has not been verified in a real Kubernetes Agent deployment. Before claiming approval enforcement, verify effective native configuration, session approval and permissions, reviewer availability, and a normal Agent turn. Check `write_actions` with both a read and a non-read action; a permissive session can bypass MCP review. Native effective-policy introspection, installation composition, and later session or model changes remain unverified. Historical installation results in [PR #228](https://github.com/openclaw/openclaw-enterprise/pull/228) do not prove these policies or production Helm and shared-cluster admission guardrails.

Record the commit, selected cases, nonsecret image references, runtime versions, model, pass/fail/skip counts, and sanitized evidence for any claimed proof.
