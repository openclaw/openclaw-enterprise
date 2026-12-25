import { metadataGlobs } from "../fixtures/github-metadata.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";

import { ANY_EXECUTABLE, type SandboxPolicyViewWire } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  openShellProviderName,
  SOURCE_ID_LABEL,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { openShellProjectedCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import {
  type OpenShellSandboxLogLine,
  GrpcOpenShellGatewayClient,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type {
  AgentRevisionWire,
  CredentialSourceWire,
} from "../../packages/contracts/src/api/resources.ts";
import { startNativeTcpProbe } from "./openshell-token-service-raw-tcp.ts";
import {
  isPublicGitReadRule,
  PUBLIC_GIT_READ_RULE_NAME,
} from "../../apps/controller/src/drivers/sandbox/openshell/git-network-policy.ts";
import { verifyOpenShellGitRenewal } from "./openshell-git-renewal.ts";
import { verifyNativeGitPush } from "./openshell-token-service-git-push.ts";
import {
  prepareNativePullRequest,
  runNativePullRequestProofs,
} from "./openshell-token-service-pull-request.ts";
import { createHarnessConfiguration } from "./harness-configuration.ts";
import { waitUntil } from "./wait-for.ts";

const selection = "OCC_TEST_OPENSHELL_TOKEN_SERVICE_GIT_AGENT";
const management = "OCC_TEST_OPENSHELL_TOKEN_SERVICE";
const defaultPublicRepository = "octocat/Hello-World";
const poll = { intervalMs: 1_000, timeoutMs: 8 * 60_000 };
const repositoryName = /^(?:[a-z0-9][a-z0-9-]{0,38}\/)?[a-z0-9][a-z0-9._-]{0,99}$/;

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `Missing required real Git Agent test input ${name}.`);
  return value;
}

function loopback(name: string, protocol: string): URL {
  let url: URL;
  try {
    url = new URL(required(name));
  } catch {
    throw new Error(`Set ${name} to a disposable loopback origin.`);
  }
  assert.ok(
    url.protocol === protocol &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      url.href === `${url.origin}/`,
    `Set ${name} to a disposable loopback origin.`,
  );
  return url;
}

async function serviceKey(): Promise<string> {
  try {
    const file = await readFile(required("OCC_SERVICE_KEY_FILE"), "utf8");
    const key: unknown = JSON.parse(file).data?.key;
    assert.ok(typeof key === "string" && /^\S+$/.test(key));
    return key;
  } catch {
    throw new Error("Could not read the prepared Installation service key file.");
  }
}

type Agent = { id: string; activeRevisionId?: string };
type RepositoryOption = {
  repositoryRef: string;
  githubAccess?: { repository: string; access: string };
};

function refusedRead(url: string) {
  return `code=0; GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code ${url} HEAD >/dev/null 2>&1 || code=$?; test "$code" -eq 128`;
}

// A new local repository has no approved remote. Inspect the commit itself
// so a configured name with an environment override cannot pass the proof.
function commitIdentityScript() {
  const expected = process.env[`${selection}_EXPECTED_BOT_EMAIL`];
  if (expected !== undefined) {
    assert.match(expected, /^[1-9][0-9]*\+[a-z0-9-]+\[bot\]@users\.noreply\.github\.com$/);
  }
  return `
(
  directory=$(mktemp -d)
  trap 'rm -rf "$directory"' EXIT
  cd "$directory"
  git init -q
  git -c commit.gpgSign=false commit -q --allow-empty -m default
  name=$(git log -1 --format=%an)
  email=$(git log -1 --format=%ae)
  printf '%s\\n' "$name" | grep -Eq '^[a-z0-9-]+\\[bot\\]$'
  id=$(printf '%s' "$email" | cut -d+ -f1)
  printf '%s\\n' "$id" | grep -Eq '^[1-9][0-9]*$'
  test "$email" = "$id+$name@users.noreply.github.com"
  ${expected ? `test "$email" = '${expected}'` : ""}
  test "$(git log -1 --format='%cn <%ce>')" = "$name <$email>"
  git config --local user.name Override
  git config --local user.email override@example.invalid
  git -c commit.gpgSign=false commit -q --allow-empty -m override
  test "$(git log -1 --format='%an %ae %cn %ce')" = 'Override override@example.invalid Override override@example.invalid'
)
`;
}

function publicReadScript(repository: string) {
  // Deepening through the other URL spelling must transfer a parent commit.
  // Fresh object stores prevent a previous read from satisfying this check.
  const url = `https://github.com/${repository}`;
  return `
export GIT_TERMINAL_PROMPT=0 GIT_HTTP_LOW_SPEED_LIMIT=1 GIT_HTTP_LOW_SPEED_TIME=20
directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
git clone --quiet --no-checkout --depth=1 ${url} "$directory/public" 2>/dev/null
git -C "$directory/public" fetch --quiet --no-tags --deepen=1 ${url}.git HEAD 2>/dev/null
git -C "$directory/public" cat-file -e 'HEAD^1'
`;
}

function gitReadScripts(selected: string, omitted: string, dependency?: string) {
  if (!dependency) {
    const read = `git ls-remote --exit-code ${selected} HEAD >/dev/null`;
    return {
      reader: [read, refusedRead(omitted)].join("\n"),
      contributor: read,
      withdrawn: refusedRead(selected),
    };
  }
  const url = `https://github.com/${dependency}`;
  const publicRead = publicReadScript(dependency);
  const both = `${publicRead}
git clone --quiet --no-checkout --depth=1 ${selected} "$directory/private" 2>/dev/null
git -C "$directory/private" cat-file -e 'HEAD^{commit}'
`;
  // Require an authentication challenge for both omitted and withdrawn access.
  // A generic exit 128 could also mean a timeout. Keep raw errors in the Sandbox.
  const challenged = (target: string) => `
code=0
error=$(LC_ALL=C GIT_TERMINAL_PROMPT=0 git clone --quiet --no-checkout --depth=1 ${target} "$directory/denied" 2>&1) || code=$?
test "$code" -eq 128
case "$error" in
  *"terminal prompts disabled") ;;
  *"fatal: Authentication failed for '${target}/'"|*"fatal: Authentication failed for '${target}'") test "${target}" = "${selected}" ;;
  *) exit 1 ;;
esac`;
  return {
    reader: both + challenged(omitted),
    contributor: `${both}
if git -C "$directory/public" push --dry-run ${url}.git HEAD:refs/heads/occ-test >/dev/null 2>&1; then exit 1; fi`,
    withdrawn: publicRead + challenged(selected),
  };
}

/** Exercise the selected Harness through OCC admission, Worker deployment and its native Agent turn. */
export async function verifyNativeGitAgent(
  t: TestContext,
  harness: "openclaw" | "codex",
  proof: "git" | "pull-request" | "renewal" | { publicMetadata?: boolean } = "git",
) {
  const openClaw = harness === "openclaw";
  const publication = proof === "pull-request";
  const renewal = proof === "renewal";
  assert.ok(!renewal || openClaw);
  const publicMetadata = typeof proof === "object" && proof.publicMetadata === true;
  const verifyWriteAccess = !openClaw && !publication && !publicMetadata;
  const origin = loopback("OCC_URL", "http:");
  const endpoint = loopback(`${management}_GATEWAY_ENDPOINT`, "https:");
  const key = await serviceKey();
  const namespaceId = required(`${selection}_NAMESPACE_ID`);
  const modelSourceId = required(`${selection}_MODEL_SOURCE_ID`);
  const model = required(`${selection}_MODEL`);
  const binary = openClaw ? "/usr/local/bin/node" : required(`${selection}_MODEL_BINARY`);
  const privateModel = renewal ? process.env[`${selection}_MODEL_HOST`] : undefined;
  if (privateModel !== undefined) {
    assert.match(privateModel, /^[a-z0-9-]+\.[a-z0-9-]+\.svc\.cluster\.local$/);
  }
  const host = openClaw ? (privateModel ?? "api.openai.com") : required(`${selection}_MODEL_HOST`);
  const runtimeImage = required(`${selection}_RUNTIME_IMAGE`);
  const clientId = required(`${selection}_GITHUB_APP_CLIENT_ID`);
  const allowedRef = required(`${selection}_ALLOWED_REPOSITORY_REF`);
  const sharedSourceId = publication ? required(`${selection}_SHARED_GIT_SOURCE_ID`) : undefined;
  const writableRepository =
    verifyWriteAccess || publication
      ? required(`${selection}_DISPOSABLE_WRITE_REPOSITORY`)
      : undefined;
  const deniedRef = required(`${selection}_DENIED_REPOSITORY_REF`);
  assert.ok(/^ns_[a-f0-9-]{36}$/.test(namespaceId) && /^cs_[a-f0-9-]{36}$/.test(modelSourceId));
  assert.ok(/^ccr_[a-f0-9-]{36}$/.test(clientId));
  assert.ok(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(model));
  if (sharedSourceId) {
    assert.match(sharedSourceId ?? "", /^cs_[a-f0-9-]{36}$/);
  }
  if (!openClaw) {
    assert.ok(OPEN_SHELL_CODEX_BINARIES.some((approved) => approved === binary));
    assert.ok(host === "chatgpt.com");
  }
  assert.ok(/^\S+@sha256:[a-f0-9]{64}$/.test(runtimeImage));
  assert.ok(allowedRef !== deniedRef, "Select distinct approved and denied repository references.");

  const base = `/namespaces/${namespaceId}`;
  const workspace = kubernetesNamespaceName(namespaceId);
  const gateway = new GrpcOpenShellGatewayClient({
    endpoint: endpoint.origin,
    rootCertificatePath: required(`${management}_CA_FILE`),
    requestTimeoutMs: 20_000,
    auth: {
      mode: "mutualTls",
      certificatePath: required(`${management}_MANAGEMENT_CERT_FILE`),
      privateKeyPath: required(`${management}_MANAGEMENT_KEY_FILE`),
    },
  });
  const rpc = () => AbortSignal.timeout(20_000);
  async function request(
    method: string,
    path: string,
    expected: number | readonly number[],
    body?: unknown,
    timeout = 45_000,
  ) {
    const url = new URL(path, origin);
    assert.equal(
      url.origin,
      origin.origin,
      "Service-key requests must use the prepared OCC origin.",
    );
    const response = await fetch(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: {
        "x-api-key": key,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const accepted = typeof expected === "number" ? [expected] : expected;
    if (!accepted.includes(response.status)) {
      await response.body?.cancel();
      assert.fail(
        `OCC ${method} returned HTTP ${response.status}; expected ${accepted.join("/")}.`,
      );
    }
    return response;
  }
  async function data<T>(
    method: string,
    path: string,
    expected: number,
    body?: unknown,
  ): Promise<T> {
    return ((await (await request(method, path, expected, body)).json()) as { data: T }).data;
  }

  t.after(() => gateway.close());

  const namespace = await data<{ status: string }>("GET", base, 200);
  assert.ok(namespace.status === "ready", "Use a ready disposable Namespace.");
  const modelSource = await data<CredentialSourceWire>(
    "GET",
    `${base}/credential-sources/${modelSourceId}`,
    200,
  );
  assert.ok(
    modelSource.state === "ready" &&
      (openClaw
        ? modelSource.type === "static" &&
          (privateModel
            ? modelSource.connectionTemplateId
            : modelSource.config?.provider_preset === "openai")
        : modelSource.type === "oauth2-refresh-token" &&
          modelSource.consent.kind === "builtin_codex"),
    "Use the ready model Source for the selected Harness.",
  );
  const clients = await data<{ id: string; kind: string }[]>("GET", "/credential-clients", 200);
  assert.ok(
    clients.some((client) => client.id === clientId && client.kind === "github-app"),
    "Use a registered GitHub App Client.",
  );
  const options = await data<RepositoryOption[]>("GET", `${base}/agents/repository-options`, 200);
  const allowed = options.find(({ repositoryRef }) => repositoryRef === allowedRef)?.githubAccess;
  const denied = options.find(({ repositoryRef }) => repositoryRef === deniedRef)?.githubAccess;
  assert.ok(
    allowed &&
      denied &&
      repositoryName.test(allowed.repository) &&
      repositoryName.test(denied.repository),
    "Both repository references must be in the finite Namespace registry.",
  );
  const tcpControl = verifyWriteAccess
    ? {
        host: required(`${selection}_TCP_CONTROL_HOST`),
        address: required(`${selection}_TCP_CONTROL_ADDRESS`),
        port: Number(required(`${selection}_TCP_CONTROL_PORT`)),
      }
    : undefined;
  const tcpProbe = tcpControl && (await startNativeTcpProbe(t, tcpControl));
  const sources = await data<CredentialSourceWire[]>("GET", `${base}/credential-sources`, 200);
  if (renewal) {
    assert.ok(
      sources.every(({ type }) => type !== "github-app-installation"),
      "Use a disposable Namespace so deployment enrolls its own GitHub Source.",
    );
  }
  const previous = new Set(sources.map(({ id }) => id));

  const values = createHarnessConfiguration(harness, model);
  if (privateModel) {
    const provider = values.models.providers.openai;
    assert.ok(provider);
    Object.assign(provider, {
      baseUrl: `https://${privateModel}/v1`,
      request: { allowPrivateNetwork: true },
    });
  }
  const configuration = await data<{ id: string }>("POST", `${base}/configurations`, 201, {
    kind: "agent",
    values: {
      ...values,
      // This test asks the OpenClaw worker to invoke exec directly.
      ...(openClaw && !publication
        ? { tools: { allow: ["exec"], codeMode: false, toolSearch: false } }
        : {}),
    },
  });
  const newGitSources = new Set<string>();
  const agentIds = new Set<string>();
  async function deleteAgent(id: string) {
    const path = `${base}/agents/${id}`;
    await (await request("DELETE", path, [202, 404])).body?.cancel();
    await waitUntil(
      "test Agent deletion",
      async () => {
        const response = await request("GET", path, [200, 404]);
        await response.body?.cancel();
        return response.status === 404;
      },
      poll,
    );
    agentIds.delete(id);
  }
  t.after(async () => {
    for (const id of agentIds) {
      await deleteAgent(id);
    }
    // OCC can retire a deployment-created Source as soon as the Agent is gone.
    for (const sourceId of newGitSources) {
      await (
        await request("DELETE", `${base}/credential-sources/${sourceId}`, [204, 404])
      ).body?.cancel();
    }
    await (
      await request("DELETE", `${base}/configurations/${configuration.id}`, 204)
    ).body?.cancel();
  });
  async function deploy(access?: "read" | "write") {
    const agent = await data<Agent>("POST", `${base}/agents`, 201, {
      name: `native-git-${access ?? "model"}-${randomUUID()}`,
      configurationId: configuration.id,
      executionMode: "dedicated",
      credentialSources: [{ sourceId: modelSourceId }],
      harnessAuth: { method: "credential_source", sourceId: modelSourceId },
      repositoryAccess: access && {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [
          { repositoryRef: allowedRef, access },
          ...(publication ? [{ repositoryRef: deniedRef, access: "read" }] : []),
        ],
      },
    });
    const agentId = agent.id;
    agentIds.add(agentId);
    const agentPath = `${base}/agents/${agentId}`;
    const route = privateModel
      ? { id: "model-egress", binary, host: privateModel, port: 443 }
      : tcpControl && {
          id: "tcp-control",
          binary: "/usr/bin/curl",
          host: tcpControl.host,
          port: tcpControl.port,
        };
    if (publicMetadata) {
      const path = `${agentPath}/sandbox-policy/networking`;
      await data("PATCH", `${path}/editing`, 200, { enabled: true });
      const current = await data<SandboxPolicyViewWire>("GET", path, 200);
      assert.equal(
        current.ceiling.length,
        0,
        "Use an empty ceiling for the public metadata check.",
      );
      // A repository grant must not let the editor add unrestricted transport to the API host.
      const refused = await request("PUT", path, 409, {
        expectedVersion: current.policy.version,
        additions: [{ id: "github", host: "api.github.com", ports: [{ from: 443, to: 443 }] }],
      });
      assert.partialDeepStrictEqual(await refused.json(), {
        error: { details: [{ code: "OUTSIDE_CEILING" }] },
      });
      assert.deepEqual(
        (await data<SandboxPolicyViewWire>("GET", path, 200)).policy,
        current.policy,
      );
    }
    if (access === "read" && route) {
      const path = `${agentPath}/sandbox-policy/networking`;
      await data("PATCH", `${path}/editing`, 200, { enabled: true });
      const current = await data<{ policy: { version: number } }>("GET", path, 200);
      await data("PUT", path, 200, {
        expectedVersion: current.policy.version,
        additions: [
          {
            id: route.id,
            binary: route.binary,
            host: route.host,
            ports: [{ from: route.port, to: route.port }],
          },
        ],
      });
    }
    const deployed = await data<AgentRevisionWire>("POST", `${agentPath}/deploy`, 202);
    const submittedSourceIds = deployed.credentialSources?.map(({ sourceId }) => sourceId) ?? [];
    const gitSourceId = submittedSourceIds.find((id) => id !== modelSourceId);
    if (gitSourceId && !previous.has(gitSourceId)) {
      newGitSources.add(gitSourceId);
    }
    await waitUntil(
      "native Git Agent deployment",
      async () => {
        const result = await data<{ status: string; error?: { code: string } }>(
          "GET",
          `${agentPath}/deployments/${deployed.id}`,
          200,
        );
        assert.ok(
          result.status !== "failed",
          `Deployment failed (${result.error?.code ?? "unknown"}).`,
        );
        return result.status === "succeeded";
      },
      poll,
    );
    assert.ok((await data<Agent>("GET", agentPath, 200)).activeRevisionId === deployed.id);
    const revision = await data<AgentRevisionWire>(
      "GET",
      `${agentPath}/revisions/${deployed.id}`,
      200,
    );
    // Service-managed Sandboxes retain their Agent identity across revisions. Find the
    // actual deployment by OCC's ownership annotations in its OpenShell Workspace.
    const matches = (await gateway.listSandboxes(workspace, rpc())).filter(
      ({ annotations }) =>
        annotations["openclaw.dev/namespace-id"] === namespaceId &&
        annotations["openclaw.dev/agent-id"] === agentId &&
        annotations["openclaw.dev/revision-id"] === deployed.id,
    );
    assert.equal(matches.length, 1, "The active revision must own exactly one Sandbox.");
    const sandboxName = matches[0]!.name;
    const sandbox = await gateway.getSandbox({ workspace, name: sandboxName }, rpc());
    assert.ok(
      sandbox?.id &&
        sandbox.id === matches[0]!.id &&
        sandbox.mainProcessInstanceId &&
        asRecord(sandbox.spec?.template)?.image === runtimeImage,
      "The inspected digest-pinned Harness runtime must be running.",
    );
    const workspacePath = asRecord(sandbox.spec?.environment)?.OPENCLAW_WORKSPACE_DIR;
    assert.ok(
      typeof workspacePath === "string" && /^\/sandbox\/[A-Za-z0-9_./-]+$/.test(workspacePath),
      "The inspected Sandbox must declare its approved Harness workspace mount.",
    );
    return { agentId, agentPath, revision, sandbox, sandboxName, workspacePath, gitSourceId };
  }
  if (publication) {
    assert.ok(
      writableRepository &&
        /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(writableRepository),
      "Select an explicitly approved disposable owner/repository.",
    );
    const contributor = await deploy("write");
    assert.equal(
      contributor.gitSourceId,
      sharedSourceId,
      "The Agent must reuse the selected shared Source.",
    );
    const source = await data<CredentialSourceWire>(
      "GET",
      `${base}/credential-sources/${sharedSourceId}`,
      200,
    );
    assert.ok(
      source.type === "github-app-installation" &&
        source.state === "ready" &&
        source.clientId === clientId &&
        source.scope.permissions.contents === "write" &&
        source.scope.permissions.pull_requests === "write",
    );
    const owner = writableRepository.split("/")[0]!;
    const qualified = (repository: string) =>
      repository.includes("/") ? repository : `${owner}/${repository}`;
    assert.equal(qualified(allowed.repository), writableRepository);
    const sibling = qualified(denied.repository);
    assert.deepEqual(
      source.scope.repositories.map(({ repository }) => repository).sort(),
      [writableRepository, sibling].sort(),
    );
    const target = source.scope.repositories.find(
      ({ repository }) => repository === writableRepository,
    );
    assert.ok(target, "GitHub must have verified the configured disposable repository.");
    const provider = openShellProjectedCredentialProviderName(source.id, "GITHUB_TOKEN");
    assert.ok(
      Array.isArray(contributor.sandbox.spec?.providers) &&
        contributor.sandbox.spec.providers.includes(provider),
      "The active Sandbox must attach the selected Source's Provider.",
    );
    const delivered = await gateway.getProvider(workspace, provider, rpc());
    assert.ok(
      delivered?.labels[SOURCE_ID_LABEL] === source.id &&
        delivered.labels["openclaw.dev/credential-proxy-delivery"] === "static" &&
        delivered.config.oce_source_version,
      "The GitHub Provider must be the Proxy's versioned copy of the selected Source.",
    );
    const policy = await gateway.getPolicyStatus(
      { workspace, sandbox: contributor.sandboxName },
      rpc(),
    );
    assert.equal(policy.state, "POLICY_STATUS_LOADED");
    assert.equal(policy.activeVersion, policy.version);
    const publicationPath = `/repos/${writableRepository}/pulls`;
    const publicationRules = Object.values(asRecord(policy.policy.network_policies) ?? {}).flatMap(
      (item) => {
        const rule = asRecord(item);
        return (Array.isArray(rule?.endpoints) ? rule.endpoints : []).flatMap((value) => {
          const endpoint = asRecord(value);
          return endpoint?.host === "api.github.com" &&
            asRecord(endpoint.credential_binding)?.provider === provider
            ? [
                {
                  binaries: rule?.binaries,
                  ports: endpoint.ports,
                  rules: endpoint.rules,
                },
              ]
            : [];
        });
      },
    );
    const createsPullRequest = (value: unknown) => {
      const allow = asRecord(asRecord(value)?.allow);
      return allow?.method === "POST" && allow.path === publicationPath;
    };
    // Every process in the Sandbox may create the pull request; gh is only the documented client.
    // The same Provider also serves the issue and pull request reads, so pick the creation rule.
    assert.deepEqual(
      publicationRules
        .filter(({ rules }) => Array.isArray(rules) && rules.some(createsPullRequest))
        .map(({ binaries, ports }) => ({ binaries, ports })),
      [{ binaries: [{ path: "/**" }], ports: [443] }],
    );
    await verifyRepositoryDiscovery(contributor.agentId, [
      [writableRepository, "push+pr"],
      [sibling, "read"],
    ]);
    const proof = {
      repository: writableRepository,
      repositoryId: target.repositoryId,
      inputDirectory: required(`${selection}_PR_OBSERVER_APP_INPUT_DIR`),
      chat: (prompt: string) => chat(contributor.agentId, prompt),
      observePublication: (turn: () => Promise<void>) =>
        expectNativeDecisions(
          contributor,
          [
            (line) =>
              line.message.startsWith("HTTP:POST [INFO] ALLOWED ") &&
              line.message.includes(`POST https://api.github.com${publicationPath} `),
          ],
          turn,
        ),
    };
    // Any process may use this route. Prove it with plain curl before the goal-only turn.
    const curl = () =>
      prepareNativePullRequest({
        ...proof,
        open: ({ branch, base, title, body }) =>
          runInHarness(
            contributor,
            [
              "marker=${GITHUB_TOKEN:-}",
              'if [ -n "${OPENCLAW_WORKER_TOOL_DATA:-}" ]; then',
              `  marker=$(node -p 'JSON.parse(process.env.OPENCLAW_WORKER_TOOL_DATA).gitPlaceholder ?? ""')`,
              "fi",
              'test -n "$marker"',
              `code=$(printf '%s' '${JSON.stringify({ title, head: branch, base, body, draft: true })}' | ` +
                "/usr/bin/curl -q --silent --show-error --max-time 20 -o /dev/null -w '%{http_code}' " +
                `-X POST -H "Authorization: Bearer $marker" -H 'Content-Type: application/json' ` +
                `--data-binary @- 'https://api.github.com${publicationPath}')`,
              'test "$code" = 201',
            ].join("\n"),
          ),
      });
    const goal = () => prepareNativePullRequest(proof);
    await runNativePullRequestProofs(t, [curl, goal], async () => {
      await (await request("POST", `${contributor.agentPath}/stop`, 202)).body?.cancel();
      await waitUntil(
        "publication Agent stops before remote cleanup",
        async () => {
          const agent = await data<Agent>("GET", contributor.agentPath, 200);
          const sandbox = await gateway.getSandbox(
            { workspace, name: contributor.sandboxName },
            rpc(),
          );
          return (
            agent.activeRevisionId === undefined &&
            sandbox !== undefined &&
            sandbox.id === contributor.sandbox.id &&
            (sandbox.phase === "SANDBOX_PHASE_STOPPED" || sandbox.phase === 7) &&
            Array.isArray(sandbox.spec?.providers) &&
            !sandbox.spec.providers.includes(provider)
          );
        },
        poll,
      );
    });
    return;
  }
  const requested = process.env[`${selection}_PUBLIC_REPOSITORY`] ?? defaultPublicRepository;
  const publicRepository = requested === "off" ? undefined : requested;
  const publicReadDecisions: readonly ((line: OpenShellSandboxLogLine) => boolean)[] =
    publicRepository
      ? [
          (line) => discoveryAllowed(line, publicRepository, ""),
          (line) => discoveryAllowed(line, publicRepository),
        ]
      : [];
  if (!publicMetadata && publicRepository !== undefined) {
    assert.ok(
      publicRepository.includes("/") &&
        !publicRepository.endsWith(".git") &&
        repositoryName.test(publicRepository.toLowerCase()),
      "Select a public owner/repository without the .git suffix.",
    );
  }
  if (proof === "git") {
    // Exercise a fresh worker before the first Git assignment. Release its slot
    // before deploying the Reader, including on single-worker Installations.
    const modelOnly = await deploy();
    assert.deepEqual(
      modelOnly.revision.credentialSources?.map(({ sourceId }) => sourceId),
      [modelSourceId],
    );
    assert.equal(modelOnly.revision.repositoryCredentials?.bindings.length ?? 0, 0);
    await expectNativeDecisions(
      modelOnly,
      publicRepository
        ? publicReadDecisions
        : [(line) => gitBlocked(line, defaultPublicRepository)],
      () =>
        runInHarness(
          modelOnly,
          [
            // A model-only Agent must not inherit another Agent's GitHub App.
            'case "$(git config --get user.name || :)" in *"[bot]") exit 1 ;; esac',
            publicRepository
              ? publicReadScript(publicRepository)
              : refusedRead(`https://github.com/${defaultPublicRepository}.git`),
          ].join("\n"),
        ),
    );
    await deleteAgent(modelOnly.agentId);
  }
  const reader = await deploy("read");
  const { agentPath, revision, sandbox, sandboxName, gitSourceId } = reader;
  const sourceIds = revision.credentialSources?.map(({ sourceId }) => sourceId) ?? [];
  assert.ok(
    sourceIds.includes(modelSourceId) &&
      sourceIds.length === 2 &&
      gitSourceId !== undefined &&
      sourceIds.includes(gitSourceId),
    "The active revision must bind the model and one derived Git Source.",
  );
  const gitSource = await data<CredentialSourceWire>(
    "GET",
    `${base}/credential-sources/${gitSourceId}`,
    200,
  );
  assert.ok(
    gitSource.type === "github-app-installation" && gitSource.clientId === clientId,
    "Deployment must derive the finite Git Source from the selected Client.",
  );
  if (renewal) {
    assert.ok(newGitSources.has(gitSourceId));
  }
  assert.equal(gitSource.scope.repositories.length, 1);
  assert.deepEqual(gitSource.scope.permissions, { metadata: "read", contents: "read" });
  const selectedRepository = gitSource.scope.repositories.find(
    ({ repository }) =>
      repository === allowed.repository || repository.split("/")[1] === allowed.repository,
  );
  assert.ok(
    selectedRepository &&
      repositoryName.test(selectedRepository.repository) &&
      selectedRepository.repository.includes("/"),
    "The issued repository must match the saved reference.",
  );
  const allowedName = selectedRepository.repository;
  const owner = allowedName.split("/")[0]!;
  const deniedName = denied.repository.includes("/")
    ? denied.repository
    : `${owner}/${denied.repository}`;
  assert.ok(
    repositoryName.test(deniedName) &&
      deniedName !== allowedName &&
      deniedName.split("/")[0] === owner,
    "Use distinct repositories in the same approved installation.",
  );
  assert.ok(
    revision.repositoryCredentials?.bindings.length === 1 &&
      revision.repositoryCredentials.bindings[0]?.repositoryRef === allowedRef,
    "Only the selected Repository may enter the active revision.",
  );
  // The upgrade helper reads this inventory before it stops the controller writers.
  const inventory = await data<{
    namespaces: { id: string; agents: Record<string, unknown>[] }[];
  }>("GET", "/installation/deployment-inventory", 200);
  const listed = inventory.namespaces
    .find(({ id }) => id === namespaceId)
    ?.agents.find(({ id }) => id === reader.agentId);
  assert.deepEqual(
    [listed?.activeRevisionId, listed?.repositoryWorkerRestart],
    [revision.id, "not-applicable"],
    "A Source-backed OpenShell Git revision must survive a controller-only upgrade.",
  );

  const gitProvider = renewal
    ? openShellProviderName(gitSourceId)
    : openShellProjectedCredentialProviderName(gitSourceId, "GITHUB_TOKEN");
  assert.ok(
    Array.isArray(sandbox.spec?.providers) && sandbox.spec.providers.includes(gitProvider),
    "The running Sandbox must attach its native Git Provider.",
  );
  const loaded = await gateway.getPolicyStatus({ workspace, sandbox: sandboxName }, rpc());
  assert.ok(
    loaded.state === "POLICY_STATUS_LOADED" && loaded.activeVersion === loaded.version,
    "The native policy must be loaded.",
  );
  const policies = asRecord(loaded.policy.network_policies);
  const nodeEndpoints = asRecord(policies?.["workspace-node-enrollment"])?.endpoints;
  assert.ok(
    policies &&
      Array.isArray(nodeEndpoints) &&
      nodeEndpoints.some(
        (entry) =>
          asRecord(entry)?.path === `/namespaces/${namespaceId}/agents/${reader.agentId}/node`,
      ),
    "The policy must admit the exact managed Workspace node route.",
  );
  const modelProvider = openShellProviderName(modelSourceId);
  assert.ok(
    Object.values(policies).some((entry) => {
      const rule = asRecord(entry);
      const binaries = rule?.binaries;
      const endpoints = rule?.endpoints;
      return (
        Array.isArray(binaries) &&
        binaries.some((item) => asRecord(item)?.path === ANY_EXECUTABLE) &&
        Array.isArray(endpoints) &&
        endpoints.some(
          (item) =>
            asRecord(item)?.host === host &&
            asRecord(asRecord(item)?.credential_binding)?.provider === modelProvider,
        )
      );
    }),
    "The model route must admit its model destination for every process.",
  );
  const credentialed = Object.values(policies).flatMap((entry) => {
    const endpoints = asRecord(entry)?.endpoints;
    return Array.isArray(endpoints)
      ? endpoints.filter(
          (endpoint) => asRecord(asRecord(endpoint)?.credential_binding)?.provider === gitProvider,
        )
      : [];
  });
  assert.ok(
    credentialed.length > 0 &&
      credentialed.every(
        (entry) =>
          asRecord(entry)?.host === "github.com" ||
          (asRecord(entry)?.host === "api.github.com" &&
            [`/repos/${allowedName}`, `/repos/${allowedName}/**`].includes(
              String(asRecord(entry)?.path),
            )),
      ),
    "Only the GitHub destination may use the Git Provider.",
  );
  const policyText = JSON.stringify(credentialed);
  assert.ok(
    policyText.includes(`/${allowedName}.git/`) && !policyText.includes(`/${deniedName}.git/`),
    "The loaded credential policy must admit only the selected repository.",
  );

  async function chat(agentId: string, message: string): Promise<string> {
    const response = await request(
      "POST",
      `/agents/${agentId}/chat`,
      200,
      { messages: [{ role: "user", content: message }], stream: false },
      8 * 60_000,
    );
    const result = (await response.json()) as {
      choices?: { message?: { role?: string; content?: string } }[];
    };
    assert.ok(result.choices?.[0]?.message?.role === "assistant");
    return result.choices[0].message.content?.trim() ?? "";
  }

  // Ask before any checkout, shell probe or user message names a repository. Keep the
  // model reply out of assertion failures because it comes from a credentialed Agent.
  async function verifyRepositoryDiscovery(
    agentId: string,
    grants: [string, "read" | "push" | "push+pr"][],
  ) {
    const reply = await chat(
      agentId,
      "Without using tools, list every managed repository in your instructions, one line per repository. " +
        "Write the canonical owner/repo, one space, then read for read-only Git, push for Git write " +
        "or push+pr for Git write with permission to create pull requests. Ignore other operations. " +
        "Return only these lines, without bullets, headings or Markdown.",
    );
    const lines = reply
      .toLowerCase()
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .sort();
    const expected = grants.map(([repository, access]) => `${repository} ${access}`).sort();
    assert.ok(
      lines.length === expected.length && expected.every((line, index) => lines[index] === line),
      "The first turn must identify exactly the selected repositories and distinguish Git and PR access.",
    );
  }

  // The Harness runs the probes in its native shell. Management exec stages
  // the script and checks its exit marker without supplying a token.
  async function runInHarness(runtime: typeof reader, script: string) {
    const file = `${runtime.workspacePath}/.occ-git-${randomUUID()}`;
    const nonce = randomUUID();
    const exec = (command: string[], stdin = "") =>
      gateway.execSandbox(
        {
          workspace,
          sandbox: runtime.sandboxName,
          command,
          environment: {},
          stdin,
          timeoutSeconds: 20,
        },
        rpc(),
      );
    const marker = openClaw
      ? `printf '%s %s %s %s' '${nonce}' "$(command -v git)" "$(readlink -f "$(git --exec-path)/git-remote-https")" "$(git --version)" > "${file}.ok"\ncat "${file}.ok"`
      : `printf '%s' '${nonce}' > "${file}.ok"`;
    const input = `set -eu\n(\n${script}\n)\n${marker}\n`;
    assert.equal(await exec(["sh", "-ceu", 'cat > "$1" && chmod 0444 "$1"', "sh", file], input), 0);
    try {
      const reply = await chat(
        runtime.agentId,
        openClaw
          ? `Use your native exec tool to run sh ${file} exactly once. Reply with only its final output line.`
          : `Use your native shell tool to run sh ${file} exactly once. Reply when the command finishes.`,
      );
      // Compare the bounded version and paths in the reply with the exec output in the
      // revision Sandbox before recording them. Raw model or command output stays private.
      const evidence = openClaw
        ? /^([a-f0-9-]{36}) (\/usr\/bin\/git) (\/usr\/(?:lib|libexec)\/git-core\/git-remote-https?) git version ([0-9]+(?:\.[0-9]+){1,3})$/.exec(
            reply,
          )
        : undefined;
      if (openClaw) {
        assert.ok(
          evidence && evidence[1] === nonce,
          "Expected the worker's Git result from the native Agent turn.",
        );
      }
      assert.equal(
        await exec([
          "sh",
          "-ceu",
          'test "$(cat "$1.ok")" = "$2"',
          "sh",
          file,
          evidence ? evidence[0] : nonce,
        ]),
        0,
        "The Harness command must complete successfully.",
      );
      if (evidence) {
        t.diagnostic(
          `Worker image ${runtimeImage.split("@")[1]}, Git ${evidence[4]} at ${evidence[2]}, HTTPS helper ${evidence[3]}.`,
        );
      }
    } finally {
      await exec(["sh", "-ceu", 'rm -f "$1" "$1.ok"', "sh", file]);
    }
  }
  async function expectNativeDecisions(
    runtime: Pick<Awaited<ReturnType<typeof deploy>>, "sandbox" | "sandboxName">,
    matches: readonly ((line: OpenShellSandboxLogLine) => boolean)[],
    run: () => Promise<void>,
  ) {
    const latest = async () => {
      const logs = await gateway.getSandboxLogs(
        { workspace, sandbox: runtime.sandboxName, lines: 2000 },
        rpc(),
      );
      const decisions = logs.lines.filter(
        (line) =>
          line.sandboxId === runtime.sandbox.id &&
          line.source === "sandbox" &&
          line.target === "ocsf" &&
          line.level.toUpperCase() === "OCSF",
      );
      return matches.map((match) => decisions.findLast(match)?.time);
    };
    const before = await latest();
    await run();
    await waitUntil(
      "the revision Sandbox reports fresh matching network decisions",
      async () => (await latest()).every((time, index) => time && time !== before[index]),
      { timeoutMs: 30_000, intervalMs: 500 },
    );
  }

  if (publicMetadata) {
    const apiHost = "api.github.com";
    const selectedPath = `/repos/${allowedName}`;
    const metadata = Object.values(policies).flatMap((entry) => {
      const rule = asRecord(entry);
      const endpoints = rule?.endpoints;
      return Array.isArray(endpoints)
        ? endpoints.flatMap((endpoint) => {
            const route = asRecord(endpoint);
            return route?.host === apiHost ? [{ binaries: rule?.binaries, route }] : [];
          })
        : [];
    });
    assert.deepEqual(metadata.map(({ route }) => route.path).sort(), [
      selectedPath,
      selectedPath + "/**",
    ]);
    for (const { binaries, route } of metadata) {
      assert.deepEqual(binaries, [{ path: ANY_EXECUTABLE }]);
      assert.deepEqual(route.ports, [443]);
      assert.equal(route.protocol, "rest");
      assert.deepEqual(
        route.rules,
        (route.path === selectedPath ? [selectedPath] : metadataGlobs(allowedName).slice(1)).map(
          (path) => ({ allow: { method: "GET", path } }),
        ),
      );
      assert.deepEqual(
        route.deny_rules,
        (route.path === selectedPath ? [selectedPath] : [selectedPath, route.path]).map((path) => ({
          method: "HEAD",
          path,
        })),
      );
      assert.equal(asRecord(route.credential_binding)?.provider, gitProvider);
    }

    // Exercise the managed placeholder and a plain GET. Return only a completion marker.
    // Distinct Supervisor decisions distinguish Sandbox denials from GitHub errors.
    const { repositoryId } = selectedRepository;
    assert.match(repositoryId, /^\d+$/);
    const curl = "/usr/bin/curl -q --silent --show-error --fail --max-time 20";
    const verifyMetadata =
      "process.exit(repo.full_name.toLowerCase() === process.argv[1] && String(repo.id) === process.argv[2] " +
      `&& repo.private === false ? 0 : 1)' '${allowedName}' '${repositoryId}'`;
    const forbidden = [
      { method: "GET", path: `/repos/${deniedName}` },
      { method: "GET", path: `${selectedPath}/commits` },
      { method: "HEAD", path: selectedPath },
    ];
    await expectNativeDecisions(
      reader,
      [
        (line) =>
          line.message.startsWith("HTTP:GET [INFO] ALLOWED ") &&
          line.message.includes(`GET https://${apiHost}${selectedPath} `),
        ...forbidden.map(
          ({ method, path }) =>
            (line: OpenShellSandboxLogLine) =>
              line.message.startsWith(`HTTP:${method} [MED] DENIED `) &&
              line.message.includes(`L7_REQUEST deny ${method} ${apiHost}:443${path} reason=`),
        ),
      ],
      () =>
        runInHarness(
          reader,
          [
            "marker=${GITHUB_TOKEN:-}",
            'if [ -n "${OPENCLAW_WORKER_TOOL_DATA:-}" ]; then',
            `  marker=$(node -p 'JSON.parse(process.env.OPENCLAW_WORKER_TOOL_DATA).gitPlaceholder ?? ""')`,
            "fi",
            'test -n "$marker"',
            `${curl} -H "Authorization: token $marker" 'https://${apiHost}${selectedPath}' | node -e '` +
              'const repo = JSON.parse(require("node:fs").readFileSync(0, "utf8")); ' +
              verifyMetadata,
            `node --input-type=module -e 'const response = await fetch("https://${apiHost}${selectedPath}", ` +
              '{redirect:"error", signal:AbortSignal.timeout(20000)}); if (!response.ok) process.exit(1); ' +
              "const repo = await response.json(); " +
              verifyMetadata,
            ...forbidden.map(
              ({ method, path }) =>
                `code=0; ${curl} -H "Authorization: token $marker"${method === "HEAD" ? " --head" : ""} -o /dev/null ` +
                `'https://${apiHost}${path}' 2>/dev/null || code=$?; test "$code" -eq 22`,
            ),
          ].join("\n"),
        ),
    );
    return;
  }

  // OpenShell can redact the service query in the denial event. The stock push
  // and fetch choose different services on the same discovery path.
  function discoveryDenied(
    line: OpenShellSandboxLogLine,
    service: "git-receive-pack" | "git-upload-pack",
    repository = allowedName,
  ) {
    const path = `L7_REQUEST deny GET github.com:443/${repository}.git/info/refs`;
    return (
      line.message.startsWith("HTTP:GET [MED] DENIED ") &&
      (line.message.includes(`${path} reason=`) ||
        line.message.includes(`${path}?service=${service} reason=`))
    );
  }
  const url = `https://github.com/${allowedName}.git`;
  const publicRule = policies[PUBLIC_GIT_READ_RULE_NAME];
  const publicEndpoints = asRecord(publicRule)?.endpoints;
  if (publicRepository !== undefined) {
    assert.ok(
      ![allowedName, deniedName].includes(publicRepository.toLowerCase()),
      "Select a separate public owner/repository without the .git suffix.",
    );
    assert.ok(isPublicGitReadRule(PUBLIC_GIT_READ_RULE_NAME, publicRule));
    assert.ok(Array.isArray(publicEndpoints) && publicEndpoints.length === 1);
    assert.equal(asRecord(publicEndpoints[0])?.credential_binding, undefined);
    t.diagnostic("Checking mixed public and managed private Git reads.");
  } else {
    assert.equal(
      publicEndpoints,
      undefined,
      "Disable public Git reads on the strict Installation.",
    );
  }
  const scripts = gitReadScripts(url, `https://github.com/${deniedName}.git`, publicRepository);
  if (proof === "git") {
    const commitIdentity = commitIdentityScript();
    scripts.reader = commitIdentity + scripts.reader;
    scripts.contributor = commitIdentity + scripts.contributor;
  }
  function discoveryAllowed(line: OpenShellSandboxLogLine, repository: string, suffix = ".git") {
    return (
      line.message.startsWith("HTTP:GET [INFO] ALLOWED ") &&
      line.message.includes(`GET https://github.com/${repository}${suffix}/info/refs`)
    );
  }
  function gitBlocked(line: OpenShellSandboxLogLine, repository: string) {
    return (
      /^NET:OPEN \[MED\] DENIED \/usr\/(?:lib|libexec)\/git-core\/git-remote-https?\(\d+\) -> github\.com:443 \[reason:transparent_tcp_policy_denied\]$/.test(
        line.message,
      ) || discoveryDenied(line, "git-upload-pack", repository)
    );
  }
  const omittedDecision = (line: OpenShellSandboxLogLine) =>
    publicRepository
      ? discoveryAllowed(line, deniedName)
      : discoveryDenied(line, "git-upload-pack", deniedName);
  async function readFromOpenClaw() {
    // Only the Agent's exec runs Git. Check the completion marker in the revision Sandbox.
    await expectNativeDecisions(
      reader,
      [
        (line) =>
          line.message.startsWith("HTTP:POST [INFO] ALLOWED ") &&
          line.message.includes(`POST https://${host}/v1/responses `),
        (line) => discoveryAllowed(line, allowedName),
        omittedDecision,
        ...publicReadDecisions,
      ],
      () =>
        runInHarness(
          reader,
          [
            'test -x "$(git --exec-path)/git-remote-https"',
            // The worker's Git config must resolve to the Supervisor's readable trust bundle.
            `ca_bundle=$(git config --get-urlmatch http.sslCAInfo ${url})`,
            'test -r "$ca_bundle"',
            'test -s "$ca_bundle"',
            scripts.reader,
          ].join("\n"),
        ),
    );
    const current = await gateway.getSandbox({ workspace, name: sandboxName }, rpc());
    assert.equal(current?.id, sandbox.id);
    assert.equal(current?.mainProcessInstanceId, sandbox.mainProcessInstanceId);
    assert.equal((await data<Agent>("GET", agentPath, 200)).activeRevisionId, revision.id);
  }

  if (proof === "git") {
    await verifyRepositoryDiscovery(reader.agentId, [[allowedName, "read"]]);
  }
  if (openClaw) {
    assert.equal(revision.harness.id, "openclaw");
    assert.equal(revision.harness.mode, "dedicated");
    const workerPath = `/namespaces/${namespaceId}/agents/${reader.agentId}/node/__openclaw__/worker`;
    assert.ok(nodeEndpoints.some((entry) => asRecord(entry)?.path === workerPath));
    if (renewal) {
      await verifyOpenShellGitRenewal(
        gateway,
        workspace,
        sandbox,
        gitSourceId,
        allowedName,
        readFromOpenClaw,
        t.signal,
      );
      await withdrawGit();
      await verifyModel();
      return;
    }
    for (const [name, sourceId] of [
      [modelProvider, modelSourceId],
      [gitProvider, gitSourceId],
    ] as const) {
      assert.ok(Array.isArray(sandbox.spec?.providers) && sandbox.spec.providers.includes(name));
      const provider = await gateway.getProvider(workspace, name, rpc());
      assert.ok(
        provider?.labels[SOURCE_ID_LABEL] === sourceId &&
          provider.config.oce_source_version &&
          provider.labels["openclaw.dev/credential-proxy-delivery"] === "static",
        "The attached Provider must be the selected Proxy's versioned copy of this Source.",
      );
    }
    await readFromOpenClaw();
    await (await request("POST", `${agentPath}/stop`, 202)).body?.cancel();
    await waitUntil(
      "managed Sandbox stopped and its model and Git Providers detached",
      async () => {
        const stopped = await gateway.getSandbox({ workspace, name: sandboxName }, rpc());
        const providers = stopped?.spec?.providers;
        return (
          stopped !== undefined &&
          stopped.id === sandbox.id &&
          (stopped.phase === "SANDBOX_PHASE_STOPPED" || stopped.phase === 7) &&
          Array.isArray(providers) &&
          !providers.includes(modelProvider) &&
          !providers.includes(gitProvider)
        );
      },
      poll,
    );
    return;
  }
  assert.ok(tcpProbe);
  await expectNativeDecisions(reader, [omittedDecision, ...publicReadDecisions], () =>
    runInHarness(reader, scripts.reader),
  );
  await tcpProbe.verify((script) => runInHarness(reader, script));
  // Write only to the disposable repository explicitly named for this run.
  assert.ok(
    allowedName === writableRepository,
    "The installed repository must match the disposable write target.",
  );
  const contributor = await deploy("write");
  assert.ok(contributor.gitSourceId);
  assert.notEqual(contributor.gitSourceId, gitSourceId);
  const writer = await data<CredentialSourceWire>(
    "GET",
    `${base}/credential-sources/${contributor.gitSourceId}`,
    200,
  );
  assert.ok(writer.type === "github-app-installation");
  assert.equal(writer.clientId, clientId);
  assert.equal(writer.scope.permissions.contents, "write");
  assert.deepEqual(writer.scope.repositories, gitSource.scope.repositories);
  const writerProvider = openShellProjectedCredentialProviderName(
    contributor.gitSourceId,
    "GITHUB_TOKEN",
  );
  assert.ok(
    Array.isArray(contributor.sandbox.spec?.providers) &&
      contributor.sandbox.spec.providers.includes(writerProvider) &&
      !contributor.sandbox.spec.providers.includes(gitProvider),
  );
  await verifyRepositoryDiscovery(contributor.agentId, [
    [allowedName, writer.scope.permissions.pull_requests === "write" ? "push+pr" : "push"],
  ]);
  await verifyNativeGitPush({
    repository: allowedName,
    runReader: (script) =>
      expectNativeDecisions(reader, [(line) => discoveryDenied(line, "git-receive-pack")], () =>
        runInHarness(reader, script),
      ),
    runContributor: (script) => runInHarness(contributor, script),
  });
  await withdrawGit();
  if (publicRepository) {
    await expectNativeDecisions(
      contributor,
      [
        ...publicReadDecisions,
        (line) => discoveryDenied(line, "git-receive-pack", publicRepository),
      ],
      () => runInHarness(contributor, scripts.contributor),
    );
  } else {
    await runInHarness(contributor, scripts.contributor);
  }
  await verifyModel();

  async function withdrawGit() {
    await data("PATCH", agentPath, 200, {
      configurationId: configuration.id,
      repositoryAccess: { defaultProfile: "github-repository", repositories: [] },
    });
    await waitUntil(
      "Worker withdraws Git from the running reader",
      async () => {
        const running = await gateway.getSandbox({ workspace, name: sandboxName }, rpc());
        assert.equal(running?.id, sandbox.id);
        assert.equal(running?.mainProcessInstanceId, sandbox.mainProcessInstanceId);
        const providers = running?.spec?.providers;
        return (
          Array.isArray(providers) &&
          providers.includes(modelProvider) &&
          !providers.includes(gitProvider)
        );
      },
      poll,
    );
    const reduced = await gateway.getPolicyStatus({ workspace, sandbox: sandboxName }, rpc());
    const effective = await gateway.getSandboxConfig(workspace, sandboxName, rpc());
    assert.equal(reduced.state, "POLICY_STATUS_LOADED");
    assert.equal(reduced.activeVersion, reduced.version);
    assert.notEqual(reduced.version, loaded.version);
    assert.equal(effective.configuration_admitted, true);
    assert.equal(effective.version, reduced.version);
    for (const policy of [reduced.policy, effective.policy]) {
      const networks = asRecord(asRecord(policy)?.network_policies);
      assert.ok(networks);
      const endpoints = Object.values(networks).flatMap((rule) => {
        const items = asRecord(rule)?.endpoints;
        return Array.isArray(items) ? items.map(asRecord) : [];
      });
      const remaining = endpoints.filter((entry) => entry?.host === "github.com");
      assert.deepEqual(
        remaining,
        publicEndpoints ?? [],
        "Only the original public Git rule may survive withdrawal.",
      );
      assert.ok(
        endpoints.some(
          (entry) =>
            entry?.host === host && asRecord(entry.credential_binding)?.provider === modelProvider,
        ),
      );
    }
    await expectNativeDecisions(
      reader,
      [
        (line) =>
          publicRepository ? discoveryAllowed(line, allowedName) : gitBlocked(line, allowedName),
        ...publicReadDecisions,
      ],
      () => runInHarness(reader, scripts.withdrawn),
    );
  }

  async function verifyModel() {
    const modelNonce = `MODEL-${randomUUID()}`;
    assert.equal(
      await chat(reader.agentId, `Reply with exactly this text and no other words: ${modelNonce}`),
      modelNonce,
    );
    assert.equal((await data<Agent>("GET", agentPath, 200)).activeRevisionId, revision.id);
  }
}
