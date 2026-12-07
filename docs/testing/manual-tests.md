---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Manual tests

These lanes have no configured recurring GitHub runs and are excluded from
`ci`, `full`, and Full Integration dispatch. Select a lane explicitly after
completing its linked setup; see [lane execution and cleanup](ci/run-lanes.md#results-and-cleanup).

- The explicit [Actions job log test](actions-job-logs.md) clears repository access on one disposable Agent.
- [`channel-egress-upgrade`](../../scripts/ci/test-suites/channel-egress-upgrade.json): requires prepared source/target controller images, the pre-PR-6529 chart, a disposable enforcing cluster, and authorized model/Slack credentials. Run both database modes through the [explicit QA scenario](slack.md#one-off-channel-upgrade-proof).
- [`postgres-azure-workload-identity`](../../scripts/ci/test-suites/postgres-azure-workload-identity.json): see [Azure PostgreSQL tests](postgresql.md#azure-workload-identity-connections).
- [`ssh-host`](../../scripts/ci/test-suites/ssh-host.json): requires a disposable Linux/systemd host. Its optional model selector adds provider execution. See [SSH tests](ssh.md).
- [`plugin-model`](../../scripts/ci/test-suites/plugin-model.json): requires a disposable cluster with Envoy Gateway and cert-manager, its Gateway CA certificate and key, an authorized Codex account, an immutable Agent image and three distinct scenario databases. See [plugin tests](plugins.md#native-runtime-prerequisites).
- Run [`openshell-token-service-git-agent`](../../scripts/ci/test-suites/openshell-token-service-git-agent.json) on a disposable Installation with OCC TokenService, native Credential Proxy, OpenShell, a managed Workspace route, and the selected Dedicated Codex runtime and Gateway images. Prepare a ready Codex OAuth Source, a GitHub App Client, and two approved private repositories. Authorize the test to create and remove a unique branch in the selected disposable repository. The selected repository needs an initial commit, and its registry entry and installation must allow Contents write. Set `DISPOSABLE_WRITE_REPOSITORY` (with the manifest prefix) to its exact `owner/name`.

  The suite deploys a Contributor and a Reader with distinct write and read tokens. It pushes a commit, checks the remote ref after the Reader attempts a fast-forward push, and checks the Reader’s OpenShell denial. It clears Git access on the Reader and checks a fresh model turn on that revision. The second repository exercises omission from the Agent’s grants.

  For the TCP check, choose a free port on a private IPv4 address of the test runner, reachable from the Sandbox. Configure a DNS name resolving to that address and allow `/usr/bin/curl` to reach that exact name and port in the Installation network ceiling. Supply the three `TCP_CONTROL_*` manifest inputs. The test opens a credential-free listener, confirms an admitted request reaches it, and checks whether a direct workload socket reaches the same listener.

  Supply loopback OCC and OpenShell management URLs, the service key, and management mTLS files as listed in the manifest. The service key needs permission to create, configure, deploy and delete the test Agents and their test resources. Use genuine credentials only with their intended issuers and repositories.

  ```sh
  node scripts/ci/run-tests.ts run openshell-token-service-git-agent --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

- For the read-only public Repository metadata case, use two public repositories
  in the same prepared Installation and add `/usr/bin/curl` and `api.github.com:443`
  to the Sandbox network ceiling. Use the same model Source, OpenShell, and GitHub App
  inputs with the write and TCP inputs omitted. Run the named case directly:

  ```sh
  OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT_PUBLIC_METADATA_REAL=1 \
    node --test --test-name-pattern='Dedicated Codex Agent reads public metadata only for its selected Repository' \
    tests/integration/openshell-token-service-git-agent-real.test.ts
  ```

- Run [`openshell-token-service-openclaw-git-agent`](../../scripts/ci/test-suites/openshell-token-service-openclaw-git-agent.json) on a disposable service-mode Installation. Pin the Gateway image for the Dedicated OpenClaw worker. Enroll a static OpenAI model Source and a GitHub App Client in the same Namespace. Approve two private repositories and allow the test identity to enroll the read-only Source. The test selects one repository for the Agent, checks a model turn, and runs Git for both repositories through the paired OpenClaw worker. Inspect the native allow and denial for that revision. Use the prefixed variables in the manifest.

- Run [`openshell-token-service-git-renewal-agent`](../../scripts/ci/test-suites/openshell-token-service-git-renewal-agent.json)
  to check automatic renewal in a running Dedicated OpenClaw Sandbox. Allow
  about two hours. The test makes model calls and reads Git repositories.
  It never pushes or opens a pull request.

  1. Configure [OpenShell custody](../reference/credential-sources/openshell.md#github-app-custody)
     on a disposable Installation with `integrationMode: service`. Check
     [Sandbox storage permissions](../reference/drivers/kubernetes-openshell-compute.md#lifecycle-and-retained-files)
     and remove any default network rule that overlaps the managed GitHub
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
  Git reads, withdraws Git, then checks that Git fails and the model still
  works. Cleanup removes the test Agent, Configuration and Source. It keeps
  the model Source and the App Client. If a run fails or stops early, check
  the disposable Namespace before retrying. Remove any Agent, Configuration
  or Git Source left by that run.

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

- Run [`openshell-token-service-pull-request-agent`](../../scripts/ci/test-suites/openshell-token-service-pull-request-agent.json) once per Dedicated Harness on an approved disposable Installation and GitHub repository. Use the selected Harness runtime image. Set the prefixed `PR_HARNESS` to `codex` with a ready Codex OAuth Source or `openclaw` with a ready static OpenAI Source. For Codex also set the prefixed `MODEL_BINARY` and `MODEL_HOST` from the native Git lane.

  Enroll a ready shared Git Source for both approved private repositories with `contents: write` and `pull_requests: write`. Use `ALLOWED_REPOSITORY_REF` for the exact disposable write target and `DENIED_REPOSITORY_REF` for its Read-only sibling in this lane. Supply the GitHub observer input directory as `PR_OBSERVER_APP_INPUT_DIR`. Its private `registry.json` must identify only the disposable repository, and its `private-key.pem` stays on the test host.

  The observer prepares a separate branch and file change for each turn. The same Agent opens the first draft with `curl`. The second turn receives only the goal, title, body, head and base. Check a fresh allowed OpenShell request and the exact draft on GitHub for each turn. The second reply must include the draft link.

  A lost reply can leave the Agent running. Before remote cleanup, the test stops the Agent and checks that it has no active revision, its original Sandbox has stopped and the GitHub Provider is detached. If any check is uncertain, retain the recorded branches and drafts.

  Reconcile each attempted branch independently. Require confirmed branch creation and the exact prepared commit. If the Agent never tried to publish, there must be no pull request. After an attempt, even one with a lost reply, require a single matching draft. Keep the branch if the draft is missing, ambiguous or changed. The test checks the draft again before closing it and uses a commit lease when deleting the branch. A final read cannot prevent a simultaneous edit, so reserve the fixtures through cleanup.

  ```sh
  node scripts/ci/run-tests.ts run openshell-token-service-pull-request-agent --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

- Run [`openshell-token-service-pat-agent`](../../scripts/ci/test-suites/openshell-token-service-pat-agent.json) against an active Dedicated Codex Agent bound to a ready `codex-pat` Source. With its Agent and Namespace IDs, a loopback OCC URL and an authorized service key, the test checks the model reply and a new allowed HTTPS request in that revision’s Supervisor log.
- [`openshell-linear`](../../scripts/ci/test-suites/openshell-linear.json): starts a shipped OpenShell installation and verifies a Linear read through a normal Agent turn. It requires the connected-account file, model and read fixture from [Linear qualification](openshell.md#linear-tool-use-qualification).
- [`k3d-two-cluster`](../../scripts/ci/test-suites/k3d-two-cluster.json): requires two separately prepared clusters, a private configuration file and an OpenAI API key. See [two-cluster validation](kubernetes.md#two-cluster-validation).
- Run [`openshell-token-service`](../../scripts/ci/test-suites/openshell-token-service.json) to verify static Source enrollment, IAM denial, rotation, deletion and recovery of interrupted Client registrations through the API, PostgreSQL and a disposable loopback Gateway. The suite uses a controlled Slack transport for directory lookup. It checks the revision Secret and Deployment reference in a Kubernetes fixture without starting a Gateway Pod. Enable [Workspace Secrets and operator access](../reference/credential-sources/openshell.md#configure-the-installation). Provide the Gateway endpoint and separate management and operator mTLS files listed in the manifest. Select this lane in the [isolated PostgreSQL runner](postgresql.md#version-worker-tests).
- Run [`openshell-token-service-renewable`](../../scripts/ci/test-suites/openshell-token-service-renewable.json) with the same disposable Gateway and PostgreSQL. Enable Workspace Secrets, operator authentication and Secret reveal. Supply a test issuer certificate valid for `127.0.0.1` and its key. Both the Gateway and Node must trust its CA. The Gateway must reach the test process directly over loopback. The suite exercises OAuth consent, shared Client rotation and automatic renewal with controlled issuers. Device authorization uses a synthetic issuer. The GitHub App case checks installation URL restrictions, signing key rotation, Gateway renewal, interrupted registration and automatic retirement.
  To verify [configured Git](../reference/credential-sources/openshell.md#github-app-custody) independently, leave Secret reveal disabled on the disposable Gateway, set `OCC_TEST_OPENSHELL_TOKEN_SERVICE_EXPECT_REVEAL_DISABLED=1` and run only `tests/integration/postgres-openshell-github-app.test.ts` with the same test settings.
- Run [`openshell-token-service-agent`](../../scripts/ci/test-suites/openshell-token-service-agent.json) to check live model access, rotation and withdrawal on a Dedicated Agent. Prepare an isolated development Installation with a controller, worker, PostgreSQL, Kubernetes Compute on a disposable k3d cluster, private Agent routing and [OpenShell custody](../reference/credential-sources/openshell.md). Use stock OpenShell 0.1.11 and a pinned [runtime image](openshell.md#test-setup-and-cleanup). Set `drivers.sandbox.configuration.sandboxNamePrefix` to `os`. Supply the loopback OCC URL and Gateway management certificates. The service key must be able to list Agents, manage the Configuration and Source, deploy the Agent, send chat requests and delete the test resources.

  Use a Namespace with no Agents. Supply its ID, a disposable Source ID and an authorized model in the manifest variables. **Both cases delete the Source during cleanup, even if deployment fails.**

  - **OpenClaw (default)** uses a static OpenAI Source. Admit `api.openai.com:443` for the runtime Node.js executable. The test replaces the Source key with synthetic material after a live turn.
  - **Codex** uses a disposable account enrolled through device login. In the Installation network ceiling, admit `chatgpt.com:443` for exactly one Codex executable that matches the runtime. Grant the service key access to Sandbox logs. Set `OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_HARNESS=codex`. Put the expected Source owner’s principal ID in `OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_DISPOSABLE_OWNER_PRINCIPAL_ID`. After a live turn, the test forces renewal, checks the updated Provider version on the same Sandbox and verifies another turn with a fresh model request.

  The original Codex token may still be valid. To wait for its expiry before the second turn, set `OCC_TEST_OPENSHELL_TOKEN_SERVICE_AGENT_WAIT_FOR_EXPIRY=1` and start within 20 minutes of the first token’s expiry, before automatic renewal.

  ```sh
  node scripts/ci/run-tests.ts run openshell-token-service-agent --lifecycle complete \
    --attempt "${PRIVATE_FRESH_ATTEMPT:?}"
  ```

- [`image-pair-qualification`](../../scripts/ci/test-suites/image-pair-qualification.json): requires staged old and new controller and broker images. See [image-pair qualification](docker.md#repository-image-pair-qualification).
- [Strands listener replacement](../../scripts/ci/test-suites/strands-listener-replacement.json) requires a disposable, active Strands Agent in a loopback k3d cluster, the standard Helm worker, and an authenticated OCC CLI. The test replaces the Harness Pod, checks that both clients refuse its new certificate, and deploys a fresh revision to restore the Agent.
- Run [`strands-stock-model`](../../scripts/ci/test-suites/strands-stock-model.json) on a disposable [stock launcher installation](../reference/drivers/strands-box.md#stock-launcher-preview) with HTTP chat enabled. Supply the OCC URL on `127.0.0.1` or `[::1]`, a service key authorized to read the Agent and send chat, the Namespace ID and the Agent ID. For staged delivery, set `OCC_TEST_STRANDS_STOCK_SOURCE_ID` to the expected managed Source ID. Leave it unset for direct API key delivery. The test checks the saved revision’s Sandbox identity, sends one message in a fresh conversation and requires the exact reply on the same active revision. A live provider may charge for the turn. To check credential substitution separately, use a synthetic key and a controlled HTTPS origin. Match the test’s SHA-256 digest to the challenge in the authenticated Responses request.
  - To test GitHub reads, use a dedicated, idle test Agent with a staged Source. Select **Read** on one private test repository. Leave a second test repository in the same App installation outside the selection. Verify both issues exist. Use real GitHub or a controlled HTTPS origin that requires the expected credential.
  - After deployment, give the selected issue a fresh title of `BOX_READ_` followed by 32 random lowercase hexadecimal digits. Keep it out of prompts, the workspace and prior conversations. Set `OCC_TEST_STRANDS_STOCK_WITNESS_SHA256` to the SHA-256 of those title bytes without a newline. Set `OCC_TEST_STRANDS_STOCK_GITHUB_ISSUE` and `OCC_TEST_STRANDS_STOCK_DENIED_ISSUE` to the respective lowercase `https://github.com/owner/repo/issues/number` URLs.
  - Use an operator already authorized to read the Harness Pod and run `kubectl exec` in its trusted launcher on this disposable installation. Set `OCC_TEST_KUBERNETES_KUBECONFIG`, `OCC_TEST_KUBERNETES_CONTEXT`, `OCC_TEST_PROVIDER_TENANT` (Kubernetes namespace) and `OCC_TEST_STRANDS_STOCK_POD`. Keep this access outside the Agent.
  - The test checks the installed skill against this checkout and asks the Agent to use it in two more chats. It checks the private title and fresh Box decisions for both GET requests in the same run. The journal stays in the Pod. Inspect the tool trace separately to verify which skill and client the Agent used. On a controlled origin, also verify authenticated arrival for the first issue and no request for the second.
- [`provider-cutover`](../../scripts/ci/test-suites/provider-cutover.json) requires a disposable, active dedicated Agent with namespace-local Harness routing, its tenant on local k3d, and an authenticated loopback OCC CLI. The [test](../../tests/integration/provider-cutover-real.test.ts) deploys a new revision, temporarily denies its Harness Deployment, verifies that the Gateway has no candidate route, then releases the hold and checks the activated route.
