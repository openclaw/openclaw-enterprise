---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Manual tests

Review the [Credential Proxy limits](../reference/drivers/credential-proxy.md#limits)
before supplying any test credentials. Use only synthetic credentials for
plaintext requests. OpenShell 0.1.11 can inject a credential into a matching
HTTP request on port 443.

These lanes have no configured recurring GitHub runs and are excluded from
`ci`, `full`, and Full Integration dispatch. Select a lane explicitly after
completing its linked setup; see [lane execution and cleanup](ci/run-lanes.md#results-and-cleanup).

- [`channel-egress-upgrade`](../../scripts/ci/test-suites/channel-egress-upgrade.json): requires prepared source/target controller images, the pre-PR-6529 chart, a disposable enforcing cluster, and authorized model/Slack credentials. Run both database modes through the [explicit QA scenario](slack.md#one-off-channel-upgrade-proof).
- [`postgres-azure-workload-identity`](../../scripts/ci/test-suites/postgres-azure-workload-identity.json): see [Azure PostgreSQL tests](postgresql.md#azure-workload-identity-connections).
- [`ssh-host`](../../scripts/ci/test-suites/ssh-host.json): requires a disposable Linux/systemd host. Its optional model selector adds provider execution. See [SSH tests](ssh.md).
- [`plugin-model`](../../scripts/ci/test-suites/plugin-model.json): requires a disposable cluster with Envoy Gateway and cert-manager, its Gateway CA certificate and key, an authorized Codex account, an immutable Agent image and three distinct scenario databases. See [plugin tests](plugins.md#native-runtime-prerequisites).
- For [`openshell-token-service-git-agent`](../../scripts/ci/test-suites/openshell-token-service-git-agent.json),
  follow the [OpenShell setup](openshell.md#model-and-git-on-the-same-agent).
  Authorize branch creation and removal only in the disposable write repository.

  ```sh
  node scripts/ci/run-tests.ts run openshell-token-service-git-agent --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

  For [public reads](openshell.md#model-and-git-on-the-same-agent), use
  `OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_PUBLIC_REPOSITORY`. For strict
  checks, remove GitHub passthrough, set `sandboxNetworkPolicyDefaults: []`
  before deploying and set the test variable to `off`.

- For [public repository metadata](../reference/repository-credentials/access-levels.md#public-repository-metadata),
  use two public repositories, an empty Sandbox network ceiling and no ordinary
  GitHub rules. Reuse the model Source, OpenShell and GitHub App inputs.
  Omit write and TCP inputs. This case uses curl and Node for the selected GET.
  It checks denial of `HEAD`, the commits subpath and the other repository.

  ```sh
  OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_PUBLIC_METADATA_REAL=1 \
    node --test --test-name-pattern='Dedicated Codex Agent reads public metadata only for its selected Repository' \
    tests/integration/openshell-token-service-git-agent-real.test.ts
  ```

- Run [`openshell-token-service-openclaw-git-agent`](../../scripts/ci/test-suites/openshell-token-service-openclaw-git-agent.json) on a disposable [managed OpenShell Installation](../reference/drivers/kubernetes-openshell-compute.md#configure-managed-execution). Pin the Gateway image for the Dedicated OpenClaw worker. Enroll a static OpenAI model Source and a GitHub App Client in the same Namespace. Approve two private repositories and allow the test identity to enroll the read-only Source. The test selects one repository for the Agent, checks a model turn, and runs Git for both repositories through the paired OpenClaw worker. Check that the selected private read succeeds. With public reads enabled, expect OpenShell to allow discovery of the omitted repository and Git to report an authentication challenge. In strict mode, expect OpenShell to deny that discovery. Use the prefixed variables in the manifest. This lane and the renewal lane below also accept the public repository setting for mixed reads.

- Run [`openshell-token-service-git-renewal-agent`](../../scripts/ci/test-suites/openshell-token-service-git-renewal-agent.json)
  to check automatic renewal in a running Dedicated OpenClaw Sandbox. Allow
  about two hours. The test makes model calls and reads Git repositories.
  It never pushes or opens a pull request.

  1. Set up a disposable [managed OpenShell Installation](../reference/drivers/kubernetes-openshell-compute.md#configure-managed-execution).
     Configure [GitHub App custody](../reference/credential-sources/openshell.md#github-app-custody). Check
     [Sandbox storage permissions](../reference/drivers/kubernetes-openshell-compute.md#lifecycle-and-retained-files)
     and remove any custom network rule that overlaps the managed GitHub
     routes. If a private CA signs the [Envoy certificate](../reference/gateway-routing.md#native-node-endpoint),
     make sure the Sandbox supervisor trusts that CA.
  2. Use an isolated Namespace with a static OpenAI model Source, a registered
     GitHub App Client and no GitHub Sources. Grant read access in the registry
     to two private repositories under the same owner. Include each full name and
     numeric `repositoryId`. Both need an initial commit.
  3. Set the inputs in the manifest. The test creates its own Git Source.
     Give the service key permission to manage the Configuration, Agent and
     Source, deploy, chat, inspect policy and withdraw Git. Provide Gateway
     management mTLS for exec, logs, policy and Provider status. Allow HTTPS
     from the runner to `github.com` so it can check that anonymous access fails.

  ```sh
  CI_RUNNER_DEADLINE_MS=$(node -p 'Date.now() + 140 * 60000') \
  CI_RUNNER_TEST_TIMEOUT_MS=7800000 \
  node scripts/ci/run-tests.ts run openshell-token-service-git-renewal-agent --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

  After the original token expires, the test checks that the same Sandbox
  applied the renewed Provider version. It repeats the allowed and denied
  Git reads, withdraws managed Git, then checks that private access fails
  and the model still works. Cleanup removes the test Agent, Configuration
  and Source. It keeps the model Source and the App Client. If a run fails
  or stops early, check the disposable Namespace before retrying. Remove
  any Agent, Configuration or Git Source left by that run.

  To use controlled servers, set the optional variables below with the
  `OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_` prefix. Record that result
  separately from a run against live GitHub.

  - Set `MODEL_HOST` to the HTTPS Responses fixture at
    `<service>.<namespace>.svc.cluster.local`. Limit its Static Template to
    `POST /v1/responses`. Allow `/usr/local/bin/node` to reach that host on
    port 443 in the network ceiling and grant Sandbox networking edit access.
  - Set `GITHUB_LOOPBACK_PORT` to route the runner's anonymous check through
    `127.0.0.1` with TLS verification for `github.com`. Set
    `NODE_EXTRA_CA_CERTS` for the fixture CA. Configure fixture routing and
    trust separately for the installed controller, Gateway and Sandbox.
    Serve the public repository on the fixture too, or use the strict setup above.

- Run [`openshell-token-service-pull-request-agent`](../../scripts/ci/test-suites/openshell-token-service-pull-request-agent.json) once per Dedicated Harness. Reserve the disposable repository through cleanup. See [setup, draft checks and recovery](openshell.md#create-draft-pull-requests).

- Run [`openshell-token-service-pat-agent`](../../scripts/ci/test-suites/openshell-token-service-pat-agent.json) against an active Dedicated Codex Agent bound to a ready `codex-pat` Source. With its Agent and Namespace IDs, a loopback OCC URL and an authorized service key, the test checks the model reply and a new allowed HTTPS request in that revision’s Supervisor log.
- [`openshell-linear`](../../scripts/ci/test-suites/openshell-linear.json): starts a shipped OpenShell installation and verifies a Linear read through a normal Agent turn. It requires the connected-account file, model and read fixture from [Linear qualification](openshell.md#linear-tool-use-qualification).
- [`k3d-two-cluster`](../../scripts/ci/test-suites/k3d-two-cluster.json): requires two separately prepared clusters, a private configuration file and an OpenAI API key. See [two-cluster validation](kubernetes.md#two-cluster-validation).
- Run [`openshell-token-service`](../../scripts/ci/test-suites/openshell-token-service.json) with [isolated PostgreSQL](postgresql.md#version-worker-tests). Enable [Workspace Secrets and operator access](../reference/credential-sources/openshell.md#configure-the-installation) on a disposable loopback Gateway. Supply the endpoint and separate management and operator mTLS files.
  - For Embedded delivery, leave Secret reveal off and select [`postgres-openshell-token-service-gateway.test.ts`](../../tests/integration/postgres-openshell-token-service-gateway.test.ts). A Kubernetes fixture checks rotation, restart, denied export and cleanup without starting an Agent Pod.
  - The full suite also tests Source management and interrupted registration. Enable reveal on the disposable Gateway to verify Client Secrets.
- Run [`openshell-token-service-renewable`](../../scripts/ci/test-suites/openshell-token-service-renewable.json) with the same disposable Gateway and PostgreSQL. Enable Workspace Secrets, operator authentication and Secret reveal. Supply a test issuer certificate valid for `127.0.0.1` and its key. Both the Gateway and Node must trust its CA. The Gateway must reach the test process directly over loopback. The suite exercises OAuth consent, shared Client rotation and automatic renewal with controlled issuers. The JWT Bearer case checks signing key rotation at a controlled issuer without giving OCC operator credentials. Device authorization uses a synthetic issuer. The GitHub App case checks installation URL restrictions, signing key rotation, Gateway renewal, interrupted registration and automatic retirement.
  To verify [configured Git](../reference/credential-sources/openshell.md#github-app-custody) independently, leave Secret reveal disabled on the disposable Gateway, set `OCC_TEST_OPENSHELL_TOKEN_SERVICE_EXPECT_REVEAL_DISABLED=1` and run only `tests/integration/postgres-openshell-github-app.test.ts` with the same test settings.
- Run [`openshell-token-service-agent`](../../scripts/ci/test-suites/openshell-token-service-agent.json) to check live model access, rotation and withdrawal on a Dedicated Agent. Prepare an isolated development Installation with a controller, worker, PostgreSQL, Kubernetes Compute on a disposable k3d cluster, private Agent routing and [OpenShell custody](../reference/credential-sources/openshell.md). Use stock OpenShell 0.1.11 and a pinned [runtime image](openshell.md#test-setup-and-cleanup). Supply the loopback OCC URL and Gateway management certificates. The service key must be able to list Agents, manage the Configuration and Source, deploy the Agent, send chat requests and delete the test resources.

  Use a Namespace with no Agents. Supply its ID, a disposable Source ID and an authorized model in the manifest variables. **Both cases delete the Source during cleanup, even if deployment fails.**

  - **OpenClaw (default)** uses a static OpenAI Source. The [preset](../reference/credential-sources/managed-static.md#openai-api-key) approves the model route without a network ceiling entry. The test replaces the Source key with synthetic material after a live turn.
  - **Codex** uses a disposable account enrolled through device login. The [built-in model routes](../reference/credential-sources.md#codex-account-model-requests) need no network ceiling entry. Grant the service key access to Sandbox logs. Set `OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_HARNESS=codex`. Put the expected Source owner’s principal ID in `OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_DISPOSABLE_OWNER_PRINCIPAL_ID`. After a live turn, the test forces renewal, checks the updated Provider version on the same Sandbox and verifies another turn with a fresh model request.

  The original Codex token may still be valid. To wait for its expiry before the second turn, set `OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_WAIT_FOR_EXPIRY=1` and start within 20 minutes of the first token’s expiry, before automatic renewal.

  ```sh
  node scripts/ci/run-tests.ts run openshell-token-service-agent --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

- [`image-pair-qualification`](../../scripts/ci/test-suites/image-pair-qualification.json): requires staged old and new controller and broker images. See [image-pair qualification](docker.md#repository-image-pair-qualification).
- [Strands listener replacement](../../scripts/ci/test-suites/strands-listener-replacement.json) requires a disposable, active Strands Agent in a loopback k3d cluster, the standard Helm worker, and an authenticated OCC CLI. The test replaces the Harness Pod, checks that both clients refuse its new certificate, and deploys a fresh revision to restore the Agent.
- [`strands-stock-workspaces`](../../scripts/ci/test-suites/strands-stock-workspaces.json)
  redeploys two disposable Codex Agents in one approved Installation and OCE-managed tenant.
  Keep stock admission, pinned images, node profiles and NetworkPolicies enforced.
  Exclude concurrent writers, grant changes and single-Agent pilots.

  - **Default.** Leave both optional inputs unset. Use a self-managed Restricted
    tenant and [dedicated keys](../reference/drivers/strands-box.md#stock-launcher-preview).
    Bind each Agent to a separate ready static Source with a distinct synthetic key.
    Omit provider presets and Connection Templates.
  - **Shared Source.** Use only a build that supports [managed delivery](../reference/drivers/strands-box.md#use-a-managed-openai-source)
    in a [commissioned tenant](../reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant).
    Independently verify both admission guards, their Deny bindings and writer
    restrictions on each API server. Use the original approved Deployment for
    [admission checks](../guides/deploy/strands-box-installation.md).
    Match server dry runs to audit records. Keep the RuntimeClass exemption off.
    The test checks the live Namespace, including its UID and v1.36 labels.
    Set `OCC_TEST_STRANDS_STOCK_SOURCE_ID` to the static OpenAI Source ID shared by both Agents.
    Set `OCC_TEST_STRANDS_STOCK_GATEWAY` to the Installation's expected Gateway
    `namespace/name`. Supply both values independently of the observed workloads.
  1. Block external traffic. Serve the stock hostname privately with verified TLS
     and synthetic keys only. Authenticate requests and answer readiness
     probes. Verify arrivals independently.
  2. Enable [file access](../guides/deploy/workspace-routing.md#agent-workspace-files).
     Seed `USER.md` through
     `initialWorkspaceFiles` with `Disposable workspace A` or `Disposable workspace B`
     plus one newline. Deploy both.
  3. Supply the manifest inputs, using the peer inputs for B. Use numeric loopback HTTP
     for OCC and private [key responses](../reference/authentication/service-api-keys.md)
     for distinct Namespace service principals. Each needs [read and operate](../reference/agents/workspace-files.md#live-file-access),
     [deploy](../reference/agents/deployment.md#versions-and-deployment), current and
     future revision read, Configuration read and `operate` on its exact model Source.
     Shared Source runs also use Agent `operate` to [stop each Agent](../reference/agents/deployment.md#stop-and-resume).
     Each Agent principal needs `operate` on its Source.
     Exclude access to the other Agent.
  4. Verify the disposable loopback cluster, kubeconfig context and tenant UID.
     The trusted observer reads Pods, Namespace, claims, volumes and listener
     ConfigMaps. Only the observer needs Pod exec to check `workspace-node`.
  5. On Linux, use a new attempt path under a private directory. Set
     `CI_RUNNER_DEADLINE_MS` (absolute epoch milliseconds) within the approved window.
     Raise the 30-minute default for preparation and the 40-minute case.
     Check `CI_RUNNER_TEST_TIMEOUT_MS`. Reserve cleanup time.
  6. Export `OCC_TEST_STRANDS_WORKSPACE_RECEIPT` to a new absolute file path outside
     the attempt. Use a trusted directory you own (0700), without symlinks.
     Keep the private JSON lines file (0600) for audit and recovery.

  ```sh
  test -d "$(dirname -- "${OCC_TEST_STRANDS_WORKSPACE_RECEIPT:?}")" &&
  node scripts/ci/run-tests.ts run strands-stock-workspaces --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

  With a shared Source, the test stops one Agent at a time. It sends one Stop
  with `expectedActiveRevisionId` per original Agent revision. Allow two minutes
  for OCC to clear `activeRevisionId` and two for the original Pod to disappear.
  The test checks that the peer still runs and the saved Agent still selects
  the same Source before each deployment. Allow ten minutes per deployment.

  Expect `403 FORBIDDEN` for cross-Agent API reads and writes. Match 14 distinct
  request IDs (eight denials, four writes, two deployments) or 16 with a shared
  Source (two additional Stops) to audit actors, key IDs, actions and targets.
  Verify actors against the original key responses.
  Each replacement Pod must retain its Agent’s claim, volume and edit before new writes. The [file check](../../tests/helpers/strands-stock-workspaces.ts)
  plants markers and checks separate mounts, local UID 1000 and absent peer
  paths (`ENOENT`) in the file node. Check [other isolation boundaries](../flows/strands-box-companion.md#stock-launcher) separately.

  For **native workload evidence**, run a separate approved rehearsal.
  Plant distinct markers. Use controlled chats in both Agents before and
  after redeployment. Substitute unique directories and fresh copy names.
  Require `cat own/marker` and `cp own/marker own/copy` to succeed.
  Require `cat peer/marker` and `cp own/marker peer/copy` to fail.
  Match commands, call IDs and terminal results to completed turns.
  Verify copies and unchanged peer files independently.

  The receipt records intent before changes. Treat missing replies or partial
  lines as uncertain. Check audit and state without replay.
  The runner leaves both Agents in place. Stop each exact revision, verify
  retirement, revoke test keys and remove owned resources. Check claim and
  volume disposition before retiring the guarded setup.

- Run the [sandbox network policy scenario](sandbox-network-policy.md)
  separately for each Driver. For a native Box check, use a synthetic key
  and a controlled receiver. An allowed request outside the credential
  route can carry the unchanged placeholder. Confirm that the receiver
  gets no real key.
- [`sandbox-github-actions`](sandbox-github-actions.md): real OpenShell and Strands Box Agents download logs and artifacts with managed credentials. The runner compares bytes with independent references.
- Run [`strands-stock-model`](../../scripts/ci/test-suites/strands-stock-model.json)
  on a disposable [stock launcher](../reference/drivers/strands-box.md#stock-launcher-preview)
  with HTTP chat. Supply the loopback OCC URL (`127.0.0.1` or `[::1]`),
  Namespace and Agent IDs, and a service key for Agent read, chat and
  workspace file reads and writes. Keep the Agent idle during the test.
  The test appends a unique comment to `USER.md`, reads it through OCC and
  restores the file if no other contents changed.
  Set `OCC_TEST_STRANDS_STOCK_SOURCE_ID` for managed delivery. Omit it for
  the dedicated-key interceptor. The test verifies Sandbox identity and an
  exact reply in a new conversation on the same revision. Provider charges
  can apply. To verify substitution, match the reported SHA-256 challenge
  to an authenticated Responses request at a controlled TLS origin with
  a synthetic key.

  - Select the stock Harness Pod to verify a native shell read and its output
    against a separate file with random contents. OCC alone cannot prove shell execution.
  - To test GitHub reads, use a dedicated, idle test Agent with a staged Source. Select **Read** on one private test repository. Leave a second test repository in the same App installation outside the selection. Verify both issues exist. Use real GitHub or a controlled HTTPS origin that requires the expected credential.
  - After deployment, give the selected issue a fresh title of `BOX_READ_` followed by 32 random lowercase hexadecimal digits. Keep it out of prompts, the workspace and prior conversations. Set `OCC_TEST_STRANDS_STOCK_WITNESS_SHA256` to the SHA-256 of those title bytes without a newline. Set `OCC_TEST_STRANDS_STOCK_GITHUB_ISSUE` and `OCC_TEST_STRANDS_STOCK_DENIED_ISSUE` to the respective lowercase `https://github.com/owner/repo/issues/number` URLs.
  - Use an operator already authorized to read the Harness Pod and run `kubectl exec` in its trusted launcher on this disposable installation. Set `OCC_TEST_KUBERNETES_KUBECONFIG`, `OCC_TEST_KUBERNETES_CONTEXT`, `OCC_TEST_PROVIDER_TENANT` (Kubernetes namespace) and `OCC_TEST_STRANDS_STOCK_POD`. Keep this access outside the Agent.
  - The test checks the installed skill against this checkout and asks the Agent to use it in two more chats. It checks the private title and fresh Box decisions for both GET requests in the same run. The journal stays in the Pod. Inspect the tool trace separately to verify which skill and client the Agent used. On a controlled origin, also verify authenticated arrival for the first issue and no request for the second.

- [`provider-cutover`](../../scripts/ci/test-suites/provider-cutover.json) requires a disposable, active dedicated Agent with namespace-local Harness routing, its tenant on local k3d, and an authenticated loopback OCC CLI. The [test](../../tests/integration/provider-cutover-real.test.ts) deploys a new revision, temporarily denies its Harness Deployment, verifies that the Gateway has no candidate route, then releases the hold and checks the activated route.
