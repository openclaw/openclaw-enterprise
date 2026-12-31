import { metadataPaths, metadataGlobs } from "../fixtures/github-metadata.ts";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join, posix } from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

import type {
  V1ConfigMap,
  V1Deployment,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { nodeProgramArguments } from "../../apps/controller/src/drivers/compute/node-program.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { decodeGitHubAppSourceCredential } from "../../apps/controller/src/drivers/token-service/github-app-source.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import {
  ANY_EXECUTABLE,
  type AgentRevision,
  type ComputeAgentBinding,
  type CredentialDeploymentContext,
} from "../../packages/contracts/src/index.ts";
import {
  ActivationPendingError,
  OpenClawController,
  PostgresPlatformState,
  PostgresWorkQueue,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../../packages/occ/src/index.ts";
import {
  repositoryRemovalWorkKey,
  repositoryRetirementWorkKey,
} from "../../packages/occ/src/repository-withdrawal.ts";
import { asRecord, sha256Hex } from "../../packages/utils/src/index.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import { stockGitConfig } from "../../deploy/runtime/strands-box/stock-guard.mjs";
import {
  boxWorkspaceProgram,
  managedBoxSelection,
  selection as boxSelection,
  credsdClient,
  credsdSocketPath,
} from "../fixtures/strands-box.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { fixtureRelease } from "../helpers/inspected-workspace-release.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { callbackGate, waitFor, within } from "../helpers/wait-for.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { assertCredentialFailureRetirement } from "./staged-credential-binding-fixture.ts";
import { attachStagedBoxKubernetesHarness } from "./strands-box-staged-fixture.ts";
import { baseInput } from "./profile-renderer-inputs.ts";
import {
  render,
  loadYaml,
  objectAt,
  arrayAt,
  textAt,
  profileChartRouting,
} from "./profile-renderer-fixture.ts";
import { gatewayRoutingHostname } from "../../apps/controller/src/drivers/compute/kubernetes/gateway-routing-hostname.ts";

import {
  liveDeploymentPermissions,
  settleNamespaceWork,
  namespaceMember,
  deployWithTemporaryOperate,
  seedTokenServiceStoreIdentity,
  withInstallationSecret,
} from "./staged-github-admission-fixture.ts";

const boxGitOptions = {
  skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
};

const boxGitCases = [
  [
    "rendered stock GitHub profile scopes Git writes and authenticated metadata reads",
    {
      kind: "discovery",
      when: "serving",
      reduction: "installation",
      metadataOnly: true,
      disablePublicGit: true,
    },
  ],
  [
    "rendered stock GitHub profile deploys and retries a model-only Agent without enrollment",
    { kind: "discovery", when: "unconfigured", disablePublicGit: true },
  ],
  [
    "Strands Box refuses activation when Stop commits after material preparation",
    { kind: "recheck", during: "activation", change: "stop" },
  ],
  [
    "Strands Box refuses activation when a new deploy supersedes the prepared revision",
    { kind: "recheck", during: "activation", change: "supersede" },
  ],
  [
    "Strands Box refuses material when repository access narrows during a custody read",
    { kind: "recheck", during: "custody", change: "downgrade-repo" },
  ],
  [
    "Strands Box refuses the material POST when model authority is lost during SDK authentication",
    { kind: "recheck", during: "sdk-auth", change: "revoke-actor-model" },
  ],
  [
    "Strands Box refuses the release POST when model authority is lost during SDK authentication",
    { kind: "recheck", during: "release-auth", change: "revoke-actor-model" },
  ],
  [
    "Strands Box refuses the material POST when its prepare transaction rolls back",
    { kind: "recheck", during: "sdk-auth", change: "rollback", stage: "prepare" },
  ],
  [
    "Strands Box refuses the release POST when its prepare transaction rolls back",
    { kind: "recheck", during: "release-auth", change: "rollback", stage: "prepare" },
  ],
  [
    "Strands Box refuses the material POST when its Compute preparation dispatch rolls back",
    { kind: "recheck", during: "sdk-auth", change: "rollback", stage: "compute" },
  ],
  [
    "Strands Box refuses the material POST when its enclosing Worker handoff rolls back",
    { kind: "recheck", during: "sdk-auth", change: "rollback", stage: "handoff" },
  ],
  [
    "Strands Box refuses the release POST when its enclosing Worker handoff rolls back",
    { kind: "recheck", during: "release-auth", change: "rollback", stage: "handoff" },
  ],
  [
    "Strands Box sends one authenticated release POST when model authority is retained",
    { kind: "recheck", during: "release-auth", change: "retain-actor-model" },
  ],
  [
    "Strands Box refuses activation when model authority is lost after the authenticated material POST",
    { kind: "recheck", during: "stored", change: "revoke-actor-model" },
  ],
  [
    "Strands Box recovers stored material after losing the SDK reply",
    { kind: "recheck", during: "sdk-auth", change: "retain-actor-model" },
  ],
  [
    "Strands Box refuses material delivery when repository access is downgraded after admission",
    { kind: "recheck", during: "queued", change: "downgrade-repo" },
  ],
  [
    "Strands Box refuses material delivery when repository access narrows before resolution",
    { kind: "recheck", during: "material", change: "downgrade-repo" },
  ],
  [
    "Strands Box refuses activation when model Source is withdrawn after preparation",
    { kind: "recheck", during: "activation", change: "withdraw-model" },
  ],
  [
    "Strands Box refuses activation when direct Source withdrawal is pending after preparation",
    { kind: "recheck", during: "activation", change: "withdraw-direct" },
  ],
  [
    "Strands Box refuses material delivery and audits authorization_denial when deployer loses model Source IAM",
    { kind: "recheck", during: "material", change: "revoke-actor-model" },
  ],
  [
    "Strands Box refuses activation and audits authorization_denial when Agent loses repository Source IAM",
    { kind: "recheck", during: "activation", change: "revoke-agent-repo" },
  ],
  [
    "Strands Box grants issue and pull request reads by name and ID until repository withdrawal",
    { kind: "discovery", when: "serving", reduction: "reader" },
  ],
  [
    "Strands Box grants commit checks and statuses reads with guardRepositoryFamily until revoked",
    { kind: "discovery", when: "serving", reduction: "checks-reader" },
  ],
  [
    "Box grants selected repositories Git and API access with public Git disabled",
    { kind: "discovery", when: "serving", reduction: "pull_request", disablePublicGit: true },
  ],
  [
    "Strands Box discovers GitHub after startup and withdraws serving access when PR permission narrows",
    // This revision also checks that adding the REST skill preserves an explicit selection.
    { kind: "discovery", when: "serving", reduction: "pull_request", allowBundled: ["weather"] },
  ],
  [
    "A local Read grant preserves another Client's Box writer until an Installation cap withdraws it",
    { kind: "discovery", when: "serving", reduction: "installation" },
  ],
  [
    "Strands Box deploys the model after an editor removes the last repository but keeps the account",
    { kind: "discovery", when: "empty" },
  ],
  [
    "Restoring a GitHub grant cannot activate an already withdrawn queued Box deployment",
    { kind: "discovery", when: "queued" },
  ],
  [
    "The Worker checks GitHub again before releasing an admitted Box revision",
    { kind: "discovery", when: "activation" },
  ],
  [
    "A GitHub withdrawal committed during Box publication wins on a Repeatable Read pool",
    { kind: "discovery", when: "publication" },
  ],
  [
    "A GitHub withdrawal committed after Box publication prevents activation dispatch",
    { kind: "discovery", when: "dispatch" },
  ],
  [
    "The Worker skips GitHub discovery signing when Stop commits while waiting on the Namespace lock",
    { kind: "discovery", when: "stop-race" },
  ],
  [
    "Strands Box queues retirement with credential failure during finite Git removal",
    { kind: "discovery", when: "credential-failure" },
  ],
  [
    "Active staged revision rethrows bindAgent IAM denial and persists authorization_denial",
    { kind: "discovery", when: "bind-agent" },
  ],
  [
    "Strands Box renews managed Git while Namespace API limits withhold publication",
    {
      kind: "rotation",
      during: "maintenance",
      reason: "REVISION_INCOMPLETE",
      gitOnly: true,
    },
  ],
  [
    "Strands Box whole-Agent deployment admits GitHub Git + PR publication and offline renewal authorization",
    { kind: "renewal" },
  ],
  [
    "Strands Box whole-Agent deployment releases just before Git expiry and recovers the same release",
    { kind: "expiry", firstRelease: "before", expectedCreates: 1 },
  ],
  [
    "Strands Box whole-Agent deployment refuses first release at effective Git expiry",
    { kind: "expiry", firstRelease: "at", expectedCreates: 0 },
  ],
  [
    "Strands Box refuses first release once custody shortens the held Git token",
    { kind: "expiry", firstRelease: "shortened", expectedCreates: 0 },
  ],
  [
    "Strands Box refuses first release once custody closes the held Git token",
    { kind: "expiry", firstRelease: "closed", expectedCreates: 0 },
  ],
  [
    "Strands Box keeps a released revision active when Git rotation overlaps maintenance",
    { kind: "rotation", during: "maintenance", reason: "REVISION_INCOMPLETE" },
  ],
  [
    "Strands Box keeps a released revision active when Git rotation starts after maintenance preparation",
    {
      kind: "rotation",
      during: "activation",
      reason: "REVISION_FINALIZATION_INCOMPLETE",
      botUnavailable: true,
    },
  ],
  [
    "Strands Box with Repository access reads only the OAuth delivery status behind a pending withdrawal",
    { kind: "withdrawal" },
  ],
  [
    "Strands Box with Repository access retires a revision whose activation a pending withdrawal stopped",
    { kind: "activation-withdrawal" },
  ],
  [
    "Strands Box with Repository access retires an activation-blocked revision after a second lost lease",
    { kind: "activation-withdrawal-stale-lease" },
  ],
  [
    "Strands Box with Repository access retires an activation-blocked revision on exhausted queued recovery",
    { kind: "activation-withdrawal-exhausted-queued" },
  ],
  [
    "Strands Box stale-lease recovery sees a withdrawal committed during its Namespace and Agent lock wait",
    { kind: "activation-withdrawal-lock-wait-snapshot" },
  ],
] as const;

for (const [name, scenario] of boxGitCases) {
  test(name, boxGitOptions, boxGitCase(scenario));
}

// Execute the Worker's actual Box startup prelude with stock Git in place of
// the Codex payload. This proves the generated launch inputs, not a live Box.
async function assertGitIdentity(t: TestContext, workload: string, unavailable: boolean) {
  const { command, environment, managedGitRepositories } = JSON.parse(workload);
  assert.deepEqual(command.slice(0, 2), ["node", "-e"]);
  const directory = await temporaryDirectory(t, "box-identity-");
  // With or without a bot, the Box launcher must keep its header scoped to the approved repository.
  const phantom = `strands_box_${"0".repeat(64)}`;
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${phantom}`).toString("base64")}`;
  const config = join(directory, "gitconfig");
  await writeFile(config, stockGitConfig(phantom, managedGitRepositories));
  const probe = `
    const assert = require("node:assert/strict");
    const { execFileSync, spawnSync } = require("node:child_process");
    const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
    git("init", "-q");
    const match = ["config", "--get-urlmatch", "http.extraHeader"];
    assert.equal(git(...match, "https://github.com/${fixtureRepository}.git/").trim(), ${JSON.stringify(header)});
    assert.equal(spawnSync("git", [...match, "https://github.com/fixture/fork.git/"]).status, 1);
    if (${unavailable}) {
      assert.doesNotMatch(git("config", "--list"), /^user\\.(name|email)=/m);
    } else {
      git("commit", "--allow-empty", "-qm", "identity");
      process.stdout.write(git("log", "-1", "--format=%an <%ae>|%cn <%ce>"));
    }
  `;
  const output = execFileSync(
    process.execPath,
    ["-e", command[2], ...nodeProgramArguments(probe).slice(1)],
    {
      cwd: directory,
      env: {
        HOME: directory,
        TMPDIR: directory,
        PATH: process.env.PATH,
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_GLOBAL: config,
        OCE_GIT_COMMIT_IDENTITY: environment.OCE_GIT_COMMIT_IDENTITY,
      },
      timeout: 10_000,
      encoding: "utf8",
    },
  );
  const bot = "fixture-app[bot] <47382+fixture-app[bot]@users.noreply.github.com>";
  assert.equal(output.trim(), unavailable ? "" : `${bot}|${bot}`);
}

// OpenClaw discovers the skill in the Gateway. Box must serve the catalog path from its own home.
function assertRepositorySkill(
  harness: Awaited<ReturnType<typeof attachStagedBoxKubernetesHarness>>,
  revisionId: string,
  api: boolean,
  expectedBundled: readonly string[],
) {
  const pod = (name: string) => {
    const template = harness.getObject<V1Deployment>("Deployment", name)?.spec?.template;
    assert.equal(template?.metadata?.labels?.["openclaw.dev/revision"], revisionId);
    return template!.spec!;
  };
  const gateway = pod(harness.gatewayName);
  const box = pod(harness.harnessName);
  const config = (spec: typeof gateway, volume: string) => {
    const name = spec.volumes!.find((v) => v.name === volume)!.configMap!.name!;
    return harness.getObject<V1ConfigMap>("ConfigMap", name)!.data!;
  };
  const { skills } = JSON.parse(config(gateway, "openclaw-configuration")["openclaw.json"]!);
  assert.deepEqual(skills.allowBundled, expectedBundled);
  assert.equal(skills.entries.github.enabled, false);
  assert.equal(skills.entries["github-repository-rest"]?.enabled !== false, api);
  assert.deepEqual(
    skills.load?.extraDirs ?? [],
    api ? ["/home/node/.oce/skills/github-repository-rest"] : [],
  );

  const prepare = gateway.initContainers!.find((c) => c.name === "prepare-private-state")!;
  if (!api) {
    assert.doesNotMatch(prepare.args![0]!, /oce\/skills/u);
    return;
  }
  const initialize = box.initContainers!.find(
    (c) => c.name === "initialize-workspace-directories",
  )!;
  for (const [spec, container, init, program] of [
    [gateway, "gateway", prepare, prepare.args![0]!],
    [box, "box-workload", initialize, boxWorkspaceProgram(initialize.command!)],
  ] as const) {
    // The Gateway mounts a subdirectory of its init volume. Box mounts the whole volume.
    const workload = spec.containers.find((c) => c.name === container)!;
    const home = workload.volumeMounts!.find((m) => m.mountPath === "/home/node")!;
    const source = init.volumeMounts!.find((m) => m.name === home.name)!;
    assert.equal(source.subPath ?? "", "");
    const directory = posix.dirname(skills.load.extraDirs[0]);
    const destination = posix.join(
      source.mountPath,
      home.subPath ?? "",
      posix.relative(home.mountPath, directory),
    );
    assert.ok(
      program.includes(`fs.cpSync("/usr/local/lib/oce/skills","${destination}",{recursive:true})`),
      `${container} must copy the skill to ${destination}`,
    );
  }
  const inputs = config(box, "inputs");
  assert.match(inputs["box.toml"]!, /^read = \[[^\n]*"\/home\/node\/\.oce\/skills"/mu);
  assert.doesNotMatch(inputs["box.toml"]!, /^write = \[[^\n]*\.oce\/skills/mu);
  assert.ok(inputs["policy.dw"]!.includes('context.input.path like "~/.oce/skills/*"'));
}

function boxGitCase(scenario: (typeof boxGitCases)[number][1]) {
  return async (t: TestContext) => {
    const useRenderedProfile = scenario.kind === "discovery";
    const { controller, createApp, inject, principal, state, pool, adminAccount } =
      await createPostgresAgentApp(t, {
        label: "strands-box-github-pr-and-apis",
        ...(useRenderedProfile && { computeDriverId: "compute-kubernetes" }),
        authSecret: "strands-box-github-pr-and-apis-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        },
        appOptions: {
          provisionAuthAccount: (
            ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
          ) => provision(...args),
        },
      });
    const provision = createPostgresAuthAccountProvisioner({
      state,
      installationId: controller.installation.id,
    });
    await controller.applyIAMConfiguration();
    const createdNamespace = await inject("POST", "/namespaces", {
      name: `Strands Box PR ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    let stopLiveWorker: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await stopLiveWorker?.();
      } finally {
        await settleNamespaceWork([namespaceId]);
      }
    });
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const { core, driver } = useInstallationSecretDriver(controller);

    const checksReader =
      scenario.kind === "discovery" &&
      scenario.when === "serving" &&
      scenario.reduction === "checks-reader";
    const reader =
      checksReader ||
      (scenario.kind === "discovery" &&
        scenario.when === "serving" &&
        scenario.reduction === "reader");
    const gitOnly = "gitOnly" in scenario;
    const metadataOnly = "metadataOnly" in scenario;
    const permissions = {
      metadata: "read",
      contents: "write",
      issues: "read",
      pull_requests: "write",
    };
    const registryPath = join(
      await temporaryDirectory(t, "occ-box-git-registry-"),
      "registry.json",
    );
    const backend = {
      id: "box-github-backend",
      type: "github" as const,
      configuration: scenario.kind === "discovery" ? {} : { registryPath },
      drivers: { repo: "box-github-repo-policy" },
    };
    const writeRegistry = (allowed: Record<string, string>) =>
      writeFile(
        registryPath,
        JSON.stringify({
          version: 1,
          backendId: backend.id,
          providerInstanceId: "box-github-provider",
          appId: fixtureAppId,
          githubInstallationId: fixtureInstallationId,
          maximumDurationSeconds: 600,
          repositories: [
            {
              repository: fixtureRepository.split("/")[1]!.toUpperCase(),
              repositoryRef: "app",
              namespaces: [
                {
                  namespaceId,
                  profiles: ["github-repository"],
                  nativeGit: "v1",
                  permissions: allowed,
                  ...(gitOnly && { apiLimits: { default: "none" } }),
                },
              ],
            },
          ],
        }),
        { mode: 0o644 },
      );
    if (scenario.kind !== "discovery") {
      await writeRegistry(permissions);
    }

    const clock = createControlledClock();
    const tls = await createTlsMaterial(t);
    let beforeIssue: (() => Promise<void>) | undefined;
    let tokenLifetimeMs = 3_600_000;
    let repeatedToken: string | undefined;
    let wrongRepository = false;
    // GitHub answers each mint with this status while it is set.
    let refuseMint: number | undefined;
    let refusedMints = 0;
    let onRevokeRequest: (() => Promise<void>) | undefined;
    let abortAfterResponse: AbortController | undefined;
    let responseReady = false;
    // Only the issuer observes this clock. Its first read after the provider
    // produces a mint packet is after consuming and parsing the entire body.
    const issuerClock = {
      wallNow() {
        if (responseReady && abortAfterResponse) {
          responseReady = false;
          abortAfterResponse.abort(new DOMException("Maintenance deadline", "TimeoutError"));
        }
        return clock.wallNow();
      },
    };
    const github = createGitHubProtocol({
      beforeIssue: async () => {
        await beforeIssue?.();
      },
      clock,
      tokenLifetimeMs: () => tokenLifetimeMs,
      tokenResponse: (packet) => {
        responseReady = abortAfterResponse !== undefined;
        return {
          ...packet,
          token: repeatedToken ?? packet.token,
          repositories: wrongRepository
            ? packet.repositories.map((repo) => ({ ...repo, full_name: "fixture/renamed" }))
            : packet.repositories,
        };
      },
      expectedRepositoryIds: [fixtureRepositoryId],
      additionalPermissions: [
        { metadata: "read", contents: "write", pull_requests: "write" },
        { metadata: "read", contents: "write", pull_requests: "write", issues: "write" },
        {
          metadata: "read",
          contents: "write",
          issues: "write",
          pull_requests: "read",
          checks: "read",
          statuses: "read",
        },
        { metadata: "read", contents: "write", checks: "read", statuses: "read" },
        { metadata: "read", contents: "read" },
        { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
        { metadata: "read", contents: "read", checks: "read", statuses: "read" },
        { metadata: "read", contents: "write" },
      ],
    });
    if (metadataOnly) {
      // The reviewed App grants Git writes and repository metadata, with no broader REST access.
      github.installations[0]!.permissions = { metadata: "read", contents: "write" };
    }
    if (checksReader) {
      github.installations[0]!.permissions = {
        metadata: "read",
        contents: "read",
        checks: "read",
        statuses: "read",
      };
    }
    const botUnavailable = "botUnavailable" in scenario;
    let botLookups = 0;
    const apiOrigin = await listen(
      t,
      createServer(tls, async (request, response) => {
        if (request.method === "GET" && request.url === "/users/fixture-app%5Bbot%5D") {
          botLookups++;
          if (botUnavailable) {
            request.resume();
            response.writeHead(503, { "content-type": "application/json" });
            response.end(JSON.stringify({ message: "bot fixture private error" }));
            return;
          }
        }
        if (request.method === "DELETE" && request.url === "/installation/token") {
          await onRevokeRequest?.();
        }
        if (refuseMint && request.method === "POST" && request.url?.endsWith("/access_tokens")) {
          refusedMints++;
          request.resume();
          response.writeHead(refuseMint, { "content-type": "application/json" });
          response.end(JSON.stringify({ message: "Resource not accessible by integration" }));
          return;
        }
        return github.handleRequest(request, response);
      }),
    );
    const k8sNamespace = kubernetesNamespaceName(namespaceId);
    const workspace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(workspace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });

    await seedTokenServiceStoreIdentity(pool, driver, controller.installation.id);

    const baseInstallation = buildSandboxInstallation();
    const computeConfig = baseInstallation.drivers.compute.configuration;
    computeConfig.images = {
      ...computeConfig.images,
      gateway: fixtureRelease.gateway,
      agent: fixtureRelease.agent,
    };
    Reflect.deleteProperty(computeConfig.network, "gatewayClients");
    Object.assign(computeConfig.network, {
      excludedCidrs: managedBoxSelection.excludedCidrs,
      pluginStatusProxySourceCidrs: ["127.0.0.1/32"],
      providerHarness: { mode: "namespace", port: 18790 },
    });
    Object.assign(computeConfig, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const disablePublicGit = "disablePublicGit" in scenario;
    let renderedInstallation: unknown;
    let renderedGateway: string | undefined;
    if (useRenderedProfile) {
      // Preserve the production render. Only the Kubernetes/GitHub transports
      // below are synthetic; the API and Worker consume its selected Drivers.
      const chart = objectAt(JSON.parse(profileChartRouting));
      const gatewayName = textAt(chart, "gatewayName");
      const gatewayNamespace = textAt(chart, "gatewayNamespace");
      renderedGateway = gatewayRoutingHostname({
        gatewayName,
        gatewayNamespace,
        envoyNamespace: textAt(chart, "envoyNamespace"),
      });
      const uid = randomUUID();
      const metadata = namespaceObject.metadata;
      Object.assign(metadata, { uid });
      Object.assign(metadata.labels, {
        "kubernetes.io/metadata.name": k8sNamespace,
        "openclaw-enterprise.io/gateway": sha256Hex(`${gatewayNamespace}/${gatewayName}`, 12),
        "pod-security.kubernetes.io/enforce": "baseline",
        "pod-security.kubernetes.io/audit": "restricted",
        "pod-security.kubernetes.io/warn": "restricted",
        ...Object.fromEntries(
          ["enforce", "audit", "warn"].map((mode) => [
            `pod-security.kubernetes.io/${mode}-version`,
            "v1.36",
          ]),
        ),
      });
      const site = baseInput();
      const output = await render("stock-box", {
        ...site,
        controlPlane: { ...site.controlPlane, pluginStatusProxySourceCidrs: ["127.0.0.1/32"] },
        runtime: {
          ...site.runtime,
          image: fixtureRelease.gateway,
          nodeSelector: {
            "kubernetes.io/os": "linux",
            "kubernetes.io/arch": "amd64",
            "example.org.node-restriction.kubernetes.io/stock": "qualified",
          },
        },
        channels: {
          ...site.channels,
          managedEgress: false,
          excludedCidrs: managedBoxSelection.excludedCidrs,
        },
        ...(disablePublicGit && { sandboxNetworkPolicyDefaults: [] }),
        stockBox: {
          phase: "bound",
          credentialDelivery: "managed",
          github: true,
          companionImage: fixtureRelease.agent,
          policyVersion: "v1.36",
          namespaceId,
          namespaceName: k8sNamespace,
          namespaceUid: uid,
        },
      });
      renderedInstallation = loadYaml(output.installation);
      assert.equal(
        textAt(renderedInstallation, "drivers", "compute", "id"),
        controller.selectedDriver("compute").id,
      );
      assert.deepEqual(
        arrayAt(
          renderedInstallation,
          "drivers",
          "sandbox",
          "configuration",
          "policy",
          "networkPolicies",
        ),
        [],
      );
      assert.deepEqual(arrayAt(renderedInstallation, "backend"), [
        {
          id: "github-primary",
          type: "github",
          configuration: {},
          drivers: { repo: "repository-credentials" },
        },
      ]);
    }
    const boxOptions = boxSelection(k8sNamespace, "amd64");
    const makeBoxRuntime = async (access: "read" | "write" = "write") => {
      const installation = useRenderedProfile
        ? renderedInstallation
        : {
            ...baseInstallation,
            backend: [backend],
            repository: {
              id: backend.drivers.repo,
              configuration: { sessionDurationSeconds: 600 },
            },
            sandboxNetworkPolicyCeiling: [],
            ...(disablePublicGit && { sandboxNetworkPolicyDefaults: [] }),
            repositoryNetworkPolicyCeiling: [{ repository: fixtureRepository, access }],
            runtime: { nativeWorkerSupport: "custom-image" as const },
            drivers: {
              ...baseInstallation.drivers,
              compute: {
                ...baseInstallation.drivers.compute,
                id: controller.selectedDriver("compute").id,
              },
              token_service: { id: "occ", configuration: {} },
              credential_proxy: { id: "strands-box-sandbox", implementation: "strands-box" },
              sandbox: {
                id: "strands-box-sandbox",
                configuration: {
                  ...boxOptions,
                  kubernetes: {
                    ...boxOptions.kubernetes,
                    stockLauncher: {
                      namespace: k8sNamespace,
                    },
                  },
                },
              },
            },
          };
      const runtime = await loadInstallationFile(
        t,
        installation,
        useRenderedProfile
          ? {
              environment: {
                OCC_CHART_GATEWAY_ROUTING: profileChartRouting,
                OCC_CHART_STRANDS_BOX_WORKER_READINESS: "enabled",
              },
            }
          : {},
      );
      assert.ok(runtime?.repositoryAdmission);
      if (useRenderedProfile) {
        assert.equal(runtime.repositoryAdmission.backendId, "github-primary");
        assert.equal(runtime.nativeRepositorySender, undefined);
        assert.equal(runtime.preparedRepositoryGit, undefined);
      }
      assert.ok(
        Reflect.set(
          runtime.computeDriver,
          "apiClients",
          Promise.resolve({
            core,
            apps: {
              async listNamespacedDeployment() {
                return { items: [] };
              },
            },
            version: {
              async getCode() {
                return { gitVersion: useRenderedProfile ? "v1.36.0" : "v1.35.0" };
              },
            },
          }),
        ),
      );
      const delivery = credentialSourceDeliveryBinding(runtime);
      assert.ok(delivery);
      const boxed = OpenClawController.forInstallation(
        controller.installation,
        {
          state,
          ...installationControllerOptions(runtime),
          credentialSourceDelivery: delivery,
          namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
          backends: runtime.installation.backend,
        },
        runtime.repositoryAdmission,
      );
      for (const capability of ["iam", "configuration", "secret"] as const) {
        const selected = controller.selectedDriver(capability);
        boxed.registerDriver(selected);
        boxed.selectDriver(capability, selected.id);
      }
      boxed.registerDriver(runtime.computeDriver);
      boxed.selectDriver("compute", runtime.computeDriver.id);
      installSelectedSandboxDrivers(boxed, runtime);
      boxed.installPluginDrivers([new OCCPluginDriver()]);
      const owner = await installTokenServiceDriver(
        boxed,
        { ...runtime, secretDriver: driver },
        state,
        { githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock: issuerClock } },
      );
      assert.ok(owner);
      const app = createApp(boxed);
      return {
        runtime,
        boxed,
        app,
        owner,
        request: (
          method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
          url: string,
          body?: unknown,
        ) => inject(method, url, body, app),
      };
    };

    // Loading the rendered profile registers capabilities, not GitHub identities or grants.
    const clientsBefore = await state.read((view) => view.credentialClients.list());
    const sourcesBefore = await state.read((view) =>
      view.credentialSources.listCredentialSources(namespaceId),
    );
    // Enroll and deploy through one Installation, before any Agent or Source IDs exist.
    const bootstrap = await makeBoxRuntime();
    if (useRenderedProfile) {
      assert.deepEqual(await state.read((view) => view.credentialClients.list()), clientsBefore);
      assert.deepEqual(
        await state.read((view) => view.credentialSources.listCredentialSources(namespaceId)),
        sourcesBefore,
      );
      assert.deepEqual(github.trace, []);
    }
    const appKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const register = async (runtime: typeof bootstrap, reviewed?: object) => {
      const client = await runtime.request("POST", "/credential-clients", {
        kind: "github-app",
        displayName: "Strands Box GitHub App",
        appId: fixtureAppId,
        privateKey: appKey,
        ...reviewed,
      });
      assert.equal(client.statusCode, 201, client.body);
      return client.json().data.id as string;
    };
    const clientId = scenario.kind === "discovery" ? undefined : await register(bootstrap);

    const modelSourceRes = await bootstrap.request("POST", `${base}/credential-sources`, {
      name: "Box OpenAI Model",
      type: "static",
      config: { provider_preset: "openai" },
      secret: `sk-box-openai-${randomUUID()}`,
    });
    assert.equal(modelSourceRes.statusCode, 201, modelSourceRes.body);
    const modelSourceId: string = modelSourceRes.json().data.id;

    let directSourceId: string | undefined;
    if (scenario.kind === "recheck" && scenario.change === "withdraw-direct") {
      const directTemplate = await bootstrap.request("POST", "/connection-templates", {
        namespaceId,
        displayName: "GitHub User Direct API",
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path: "/user", methods: ["GET"] }],
      });
      assert.equal(directTemplate.statusCode, 201, directTemplate.body);
      const directSource = await bootstrap.request("POST", `${base}/credential-sources`, {
        name: "GitHub User Direct Source",
        type: "static",
        connectionTemplateId: directTemplate.json().data.id,
        secret: `ghp-user-direct-${randomUUID()}`,
      });
      assert.equal(directSource.statusCode, 201, directSource.body);
      directSourceId = directSource.json().data.id;
    }

    const allowBundled = "allowBundled" in scenario ? scenario.allowBundled : undefined;
    const configRes = await bootstrap.request("POST", `${base}/configurations`, {
      kind: "agent",
      values: {
        ...createHarnessConfiguration("codex", "gpt-4.1"),
        ...(allowBundled && { skills: { allowBundled } }),
      },
    });
    assert.equal(configRes.statusCode, 201, configRes.body);

    const repositoryAccess = (access: "read" | "write") => ({
      githubAppClientId: clientId,
      defaultProfile: "github-repository",
      repositories: [{ repositoryRef: "app", access }],
    });
    const agentRes = await bootstrap.request("POST", `${base}/agents`, {
      name: `Strands Box PR Agent ${randomUUID()}`,
      configurationId: configRes.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSourceId },
      credentialSources: [
        { sourceId: modelSourceId },
        ...(directSourceId ? [{ sourceId: directSourceId, environment: "DIRECT_USER_TOKEN" }] : []),
      ],
      ...(clientId && { repositoryAccess: repositoryAccess("write") }),
    });
    assert.equal(agentRes.statusCode, 201, agentRes.body);
    const agentId: string = agentRes.json().data.id;

    const active = bootstrap;
    // The Kubernetes fixture needs the real admitted revision ID. Hold the already
    // started Worker's idle health callback until that fixture can accept requests.
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const race =
      scenario.kind === "discovery" &&
      (scenario.when === "publication" || scenario.when === "dispatch");
    const stopRace = scenario.kind === "discovery" && scenario.when === "stop-race";
    const workerName = `github-publication-${randomUUID()}`;
    const makeWorker = (emit: (event: Readonly<Record<string, unknown>>) => void = () => {}) =>
      createControllerWorker({
        pool: new pg.Pool({
          connectionString: databaseUrl,
          ...((race || stopRace) && { application_name: workerName }),
          ...(race && {
            options: "-c default_transaction_isolation=repeatable\\ read",
          }),
        }),
        drivers: withInstallationSecret(active.runtime, driver),
        githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
        // Cover the five-second status read and keep the first periodic heartbeat
        // out of the ten-second race gate. Under Repeatable Read it can conflict
        // with a foreground renewal and record a retry before withdrawal.
        ...((scenario.kind === "withdrawal" || race) && { leaseDurationMs: 30_000 }),
        ...(scenario.kind === "discovery" && {
          onHealthy: async () => {
            ready.resolve();
            await resume.promise;
          },
        }),
        pollIntervalMs: 15,
        maxAttempts: 5,
        emit,
      });
    const liveWorker = scenario.kind === "discovery" ? makeWorker() : undefined;
    const signSpy = stopRace
      ? t.mock.method(OCCTokenServiceDriver.prototype, "signClientAssertion")
      : undefined;
    const agentPath = `${base}/agents/${agentId}`;
    const policyPath = (client: string) =>
      `/credential-clients/${client}/github-app/installations/${fixtureInstallationId}/repositories`;
    const identity = { repositoryId: fixtureRepositoryId, repository: fixtureRepository };
    const updatePolicy = async (client: string, edit: object) => {
      const path = policyPath(client);
      const current = await active.request("GET", path);
      assert.equal(current.statusCode, 200, current.body);
      const { version, repositories } = current.json().data;
      assert.deepEqual(repositories, [identity]);
      const save = await active.request("PUT", path, { version, ...edit });
      assert.equal(save.statusCode, 200, save.body);
    };
    const changeAccess = (client: string, level: "read" | "write" | "publish") =>
      updatePolicy(client, {
        changes: [
          {
            ...identity,
            namespaces: [
              {
                namespaceId,
                access: level === "read" ? "read" : "write",
                ...(!metadataOnly &&
                  level === "publish" && { apiLimits: { pull_requests: "write" } }),
              },
            ],
          },
        ],
      });
    const attachHarness = async (
      revision: Readonly<AgentRevision>,
      box = active.runtime,
      retainedObjects?: Awaited<
        ReturnType<typeof attachStagedBoxKubernetesHarness>
      >["retainedObjects"],
    ) => {
      const namespace = await state.read((view) => view.namespaces.findNamespace(namespaceId));
      assert.ok(namespace?.status === "ready");
      return attachStagedBoxKubernetesHarness(t, {
        box,
        ...(retainedObjects && { retainedObjects }),
        namespaceId,
        kubernetesNamespace: k8sNamespace,
        namespaceObject,
        ...(renderedGateway && {
          gatewayHostname: renderedGateway,
          placement: {
            version: {
              async getCode() {
                return { gitVersion: "v1.36.0" };
              },
            },
            readNamespace: core.readNamespace.bind(core),
          },
        }),
        placedNamespace: { ...namespace, name: k8sNamespace, status: namespace.status },
        agentId,
        revision,
        core,
      });
    };
    const settled = (key: string) =>
      waitFor(key, async () => {
        const work = await state.read((view) => view.operations.findWork(key));
        return work && work.state !== "queued" && work.state !== "claimed" ? work : undefined;
      });
    const request = (
      host: string,
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      path: string,
    ) => ({
      binary: ANY_EXECUTABLE,
      host,
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method, path },
    });
    const modelRoute = request("api.openai.com", "POST", "/v1/responses");
    let liveClient: string | undefined;
    let offeredIssueCreation: boolean | undefined;
    if (scenario.kind === "discovery") {
      assert.ok(liveWorker);
      stopLiveWorker = async () => {
        resume.resolve();
        await liveWorker.stop();
      };
      await liveWorker.start();
      await within(ready.promise, "the running Worker to report healthy");
      if (scenario.when === "unconfigured") {
        // Save and submit once without an App, account assignment or repository grant.
        const saved = await active.request("PATCH", agentPath, {
          configurationId: configRes.json().data.id,
        });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.equal(saved.json().data.repositoryAccess, undefined);
        const deployed = await active.request("POST", `${agentPath}/deploy`, {});
        assert.equal(deployed.statusCode, 202, deployed.body);
        const revisionId: string = deployed.json().data.id;
        const revision = await state.read((view) =>
          view.revisions.findRevision(namespaceId, agentId, revisionId),
        );
        assert.ok(revision?.credentialDeployment);
        assert.equal(revision.repositoryCredentials, undefined);
        assert.deepEqual(revision.sandboxPolicy?.defaults, {});
        assert.deepEqual(revision.credentialDeployment.networkAccessPolicy.allowed, [modelRoute]);
        const harness = await attachHarness(revision);
        const sandbox = active.runtime.sandboxDriver;
        assert.ok(sandbox instanceof StrandsBoxSandboxDriver);
        const { client } = await sandbox.stagedScope(namespaceId, t.signal);
        const create = client.create.bind(client);
        let deploymentCreates = 0;
        // Fail only the transport's first companion write, before storing that Deployment.
        // The real Worker must requeue the transient API outage and retry this revision.
        t.mock.method(client, "create", async (...args: Parameters<typeof create>) => {
          const [resource] = args;
          if (resource.kind === "Deployment" && resource.metadata?.name === harness.harnessName) {
            deploymentCreates++;
            if (deploymentCreates === 1) {
              assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
              assert.equal(harness.releaseCreates(), 0);
              throw Object.assign(new Error("Kubernetes temporarily unavailable"), {
                statusCode: 503,
              });
            }
          }
          return create(...args);
        });
        resume.resolve();
        const key = `agent_revision:${revision.id}:reconcile`;
        const work = await settled(key);
        assert.equal(work.state, "succeeded", work.reasonCode ?? "model-only retry");
        assert.equal(deploymentCreates, 2);
        const { rows: progress } = await pool.query(
          `SELECT outcome, reason_code FROM occ.controller_work_progress
           WHERE work_id = $1 ORDER BY occurred_at, id`,
          [key],
        );
        // A Kubernetes 503 defers reconciliation without consuming the retry budget.
        // Persisted progress must show that outage before this same Work activates.
        assert.deepEqual(progress[0], {
          outcome: "success",
          reason_code: "KUBERNETES_API_UNAVAILABLE",
        });
        assert.deepEqual(progress.at(-1), {
          outcome: "success",
          reason_code: "REVISION_ACTIVATED",
        });
        const revisions = await state.read((view) =>
          view.revisions.listRevisions(namespaceId, agentId),
        );
        assert.deepEqual(
          revisions.map(({ id }) => id),
          [revision.id],
        );
        assert.equal(revisions[0]?.repositoryCredentials, undefined);
        assert.deepEqual(revisions[0]?.sandboxPolicy?.defaults, {});
        assert.deepEqual(revisions[0]?.credentialDeployment?.networkAccessPolicy.allowed, [
          modelRoute,
        ]);
        assert.equal(harness.releaseCreates(), 1);
        assert.equal(
          (await active.request("GET", agentPath)).json().data.activeRevisionId,
          revision.id,
        );
        assert.deepEqual(await state.read((view) => view.credentialClients.list()), clientsBefore);
        const sources = await state.read((view) =>
          view.credentialSources.listCredentialSources(namespaceId),
        );
        assert.equal(
          sources.some((source) => source.type === "github-app-installation"),
          false,
        );
        assert.deepEqual(github.trace, []);
        return;
      }
      const preview = await active.request("POST", "/credential-clients/github-app/preview", {
        appId: fixtureAppId,
        privateKey: appKey,
      });
      assert.equal(preview.statusCode, 200, preview.body);
      liveClient = await register(active, {
        registrationId: randomUUID(),
        installations: preview.json().data.installations,
      });
      await changeAccess(liveClient, reader ? "read" : "publish");
      const pair = { githubAppClientId: liveClient, githubInstallationId: fixtureInstallationId };
      const assigned = { defaultProfile: "github-repository", ...pair, repositories: [] };
      const body = (repositoryAccess: object) => ({
        configurationId: configRes.json().data.id,
        repositoryAccess,
      });
      if (scenario.when === "queued") {
        // Sign out this administrator while GitHub is preparing the discovery
        // token. The pending save must not assign the account to future editors.
        const admin = await signInToControllerApp(active.app, adminAccount);
        const headers = { host: new URL(admin.origin).host, ...authenticatedHeaders(admin) };
        beforeIssue = async () => {
          const logout = await active.app.inject({
            method: "POST",
            url: "/api/auth/sign-out",
            headers,
            payload: {},
          });
          assert.equal(logout.statusCode, 200, logout.body);
        };
        const refused = await active.app.inject({
          method: "PATCH",
          url: agentPath,
          headers,
          payload: body(assigned),
        });
        beforeIssue = undefined;
        assert.equal(refused.statusCode, 403, refused.body);
        const unchanged = await active.request("GET", agentPath);
        assert.equal(unchanged.statusCode, 200, unchanged.body);
        assert.equal(unchanged.json().data.repositoryAccess, undefined);
      }
      const assignedResponse = await active.request("PATCH", agentPath, body(assigned));
      assert.equal(assignedResponse.statusCode, 200, assignedResponse.body);
      if (scenario.when === "serving") {
        await t.test(
          "a stale Clear preserves the replacement empty GitHub assignment",
          async () => {
            const prior = await active.request("GET", agentPath);
            assert.equal(prior.statusCode, 200, prior.body);
            assert.deepEqual(prior.json().data.repositoryAccess, assigned);
            const priorVersion = prior.json().data.repositoryAssignmentVersion;
            assert.match(priorVersion, /^[a-f0-9]{32}$/);
            const clear = body({ defaultProfile: assigned.defaultProfile, repositories: [] });

            const currentClear = await active.request("PATCH", agentPath, {
              ...clear,
              expectedRepositoryAssignmentVersion: priorVersion,
            });
            assert.equal(currentClear.statusCode, 200, currentClear.body);
            assert.equal(currentClear.json().data.repositoryAssignmentVersion, undefined);
            const replacement = await active.request("PATCH", agentPath, body(assigned));
            assert.equal(replacement.statusCode, 200, replacement.body);
            const replacementVersion = replacement.json().data.repositoryAssignmentVersion;
            assert.match(replacementVersion, /^[a-f0-9]{32}$/);
            assert.notEqual(replacementVersion, priorVersion);
            assert.deepEqual(replacement.json().data.repositoryAccess, assigned);
            const unchanged = await active.request("PATCH", agentPath, body(assigned));
            assert.equal(unchanged.statusCode, 200, unchanged.body);
            assert.equal(unchanged.json().data.repositoryAssignmentVersion, replacementVersion);

            const stale = await active.request("PATCH", agentPath, {
              ...clear,
              expectedRepositoryAssignmentVersion: priorVersion,
            });
            assert.equal(stale.statusCode, 409, stale.body);
            const staleWithoutRepositoryAccess = await active.request("PATCH", agentPath, {
              configurationId: configRes.json().data.id,
              expectedRepositoryAssignmentVersion: priorVersion,
            });
            assert.equal(
              staleWithoutRepositoryAccess.statusCode,
              409,
              staleWithoutRepositoryAccess.body,
            );
            const missing = await active.request("PATCH", agentPath, clear);
            assert.equal(missing.statusCode, 409, missing.body);
            for (const refused of [stale, staleWithoutRepositoryAccess, missing]) {
              assert.equal(refused.json().error.code, "RESOURCE_CONFLICT");
              assert.deepEqual(refused.json().error.details, [
                { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
              ]);
            }
            const matchingWithoutRepositoryAccess = await active.request("PATCH", agentPath, {
              configurationId: configRes.json().data.id,
              expectedRepositoryAssignmentVersion: replacementVersion,
            });
            assert.equal(
              matchingWithoutRepositoryAccess.statusCode,
              200,
              matchingWithoutRepositoryAccess.body,
            );
            assert.equal(
              matchingWithoutRepositoryAccess.json().data.repositoryAssignmentVersion,
              replacementVersion,
            );
            const after = await active.request("GET", agentPath);
            assert.equal(after.statusCode, 200, after.body);
            assert.deepEqual(after.json().data.repositoryAccess, assigned);
            assert.equal(after.json().data.repositoryAssignmentVersion, replacementVersion);

            const fresh = await active.request("PATCH", agentPath, {
              ...clear,
              expectedRepositoryAssignmentVersion: replacementVersion,
            });
            assert.equal(fresh.statusCode, 200, fresh.body);
            assert.equal(fresh.json().data.repositoryAssignmentVersion, undefined);
            assert.equal(fresh.json().data.repositoryAccess.githubInstallationId, undefined);
            const staleAfterClearWithoutRepositoryAccess = await active.request(
              "PATCH",
              agentPath,
              {
                configurationId: configRes.json().data.id,
                expectedRepositoryAssignmentVersion: replacementVersion,
              },
            );
            assert.equal(
              staleAfterClearWithoutRepositoryAccess.statusCode,
              409,
              staleAfterClearWithoutRepositoryAccess.body,
            );
            assert.equal(
              staleAfterClearWithoutRepositoryAccess.json().error.code,
              "RESOURCE_CONFLICT",
            );
            assert.deepEqual(staleAfterClearWithoutRepositoryAccess.json().error.details, [
              { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
            ]);
            const restored = await active.request("PATCH", agentPath, body(assigned));
            assert.equal(restored.statusCode, 200, restored.body);
          },
        );
      }
      // A separate Namespace editor can select an approved repository but cannot
      // change the account or use a guessed installation to trigger another reveal.
      const credentials = { email: `editor-${randomUUID()}@example.test`, password: randomUUID() };
      const editor = await inject("POST", "/api/auth/accounts", {
        ...credentials,
        name: "Repository editor",
      });
      assert.equal(editor.statusCode, 201, editor.body);
      for (const [resourceKind, resourceId, actions] of [
        [
          "agent",
          agentId,
          scenario.when === "empty" ? ["read", "update", "deploy", "operate"] : ["read", "update"],
        ],
        ["configuration", configRes.json().data.id, ["read"]],
        ["credential_source", modelSourceId, ["operate"]],
        ["namespace", namespaceId, ["read"]],
      ] as const) {
        const role = await active.request("POST", `${base}/iam/roles`, {
          name: `Editor ${resourceKind}`,
          permissions: actions.map((action) => ({ action, resourceKind })),
        });
        assert.equal(role.statusCode, 201, role.body);
        const binding = await active.request("POST", `${base}/iam/access-bindings`, {
          subjectKind: "identity",
          subjectId: editor.json().data.principalId,
          roleId: role.json().data.id,
          resourceKind,
          resourceId,
        });
        assert.equal(binding.statusCode, 201, binding.body);
      }
      const session = await signInToControllerApp(active.app, credentials);
      const edit = (method: "GET" | "PATCH" | "POST", url: string, payload?: object) =>
        active.app.inject({
          method,
          url,
          headers: { host: new URL(session.origin).host, ...authenticatedHeaders(session) },
          ...(payload && { payload }),
        });
      const optionsPath = `${agentPath}/repository-options`;
      const before = github.issuesOfTokens.length;
      const switched = await edit(
        "PATCH",
        agentPath,
        body({ ...assigned, githubInstallationId: "999" }),
      );
      assert.equal(switched.statusCode, 403, switched.body);
      const cleared = await edit(
        "PATCH",
        agentPath,
        body({ defaultProfile: assigned.defaultProfile, repositories: [] }),
      );
      assert.equal(cleared.statusCode, 403, cleared.body);
      assert.equal(github.issuesOfTokens.length, before);
      const offered = await edit("GET", `${optionsPath}?${new URLSearchParams(pair)}`);
      assert.equal(offered.statusCode, 200, offered.body);
      const [option] = offered.json().data;
      offeredIssueCreation = option.githubSelection.issueCreation;
      assert.equal(option.repositoryRef, fixtureRepositoryId);
      assert.equal(option.displayName, fixtureRepository);
      assert.equal(option.githubSelection.repository, fixtureRepository);
      assert.equal(option.githubSelection.access, reader ? "read" : "write");
      const grantedApiLimits = reader || metadataOnly ? undefined : { pull_requests: "write" };
      assert.deepEqual(option.githubSelection.apiLimits, grantedApiLimits);
      assert.equal(option.githubAccess, undefined);
      const selected = {
        ...assigned,
        repositories: [
          {
            repositoryRef: option.repositoryRef,
            repository: option.githubSelection.repository,
            review: option.githubSelection.review,
            access: reader ? "read" : "write",
          },
        ],
      };
      const empty = await edit("GET", agentPath);
      assert.equal(empty.statusCode, 200, empty.body);
      if (scenario.when === "serving") {
        await t.test(
          "an in-flight first edit must not adopt a replacement assignment",
          async () => {
            const initial = await active.request("GET", agentPath);
            assert.equal(initial.statusCode, 200, initial.body);
            assert.deepEqual(initial.json().data.repositoryAccess, assigned);
            const oldVersion = initial.json().data.repositoryAssignmentVersion;
            assert.match(oldVersion, /^[a-f0-9]{32}$/);
            const secondAgent = await active.request("POST", `${base}/agents`, {
              name: `Independent member Agent ${randomUUID()}`,
              configurationId: configRes.json().data.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSourceId },
              credentialSources: [{ sourceId: modelSourceId }],
            });
            assert.equal(secondAgent.statusCode, 201, secondAgent.body);
            assert.equal(secondAgent.json().data.repositoryAccess, undefined);
            const secondId = secondAgent.json().data.id;
            const secondPath = `${base}/agents/${secondId}`;
            const other = {
              email: `member-${randomUUID()}@example.test`,
              password: randomUUID(),
            };
            const otherActor = await inject("POST", "/api/auth/accounts", {
              ...other,
              name: "Independent repository editor",
            });
            assert.equal(otherActor.statusCode, 201, otherActor.body);
            for (const [resourceKind, resourceId, actions] of [
              ["agent", secondId, ["read", "update"]],
              ["configuration", configRes.json().data.id, ["read"]],
              ["credential_source", modelSourceId, ["operate"]],
              ["namespace", namespaceId, ["read"]],
            ] as const) {
              const role = await active.request("POST", `${base}/iam/roles`, {
                name: `Independent Editor ${resourceKind}`,
                permissions: actions.map((action) => ({ action, resourceKind })),
              });
              assert.equal(role.statusCode, 201, role.body);
              const binding = await active.request("POST", `${base}/iam/access-bindings`, {
                subjectKind: "identity",
                subjectId: otherActor.json().data.principalId,
                roleId: role.json().data.id,
                resourceKind,
                resourceId,
              });
              assert.equal(binding.statusCode, 201, binding.body);
            }
            const otherSession = await signInToControllerApp(active.app, other);
            const otherEdit = (method: "GET" | "PATCH", url: string, payload?: object) =>
              active.app.inject({
                method,
                url,
                headers: {
                  host: new URL(otherSession.origin).host,
                  ...authenticatedHeaders(otherSession),
                },
                ...(payload && { payload }),
              });
            const beforeForbidden = github.issuesOfTokens.length;
            const unsolicited = await otherEdit("PATCH", secondPath, body(selected));
            assert.equal(unsolicited.statusCode, 403, unsolicited.body);
            const crossAgent = await otherEdit("PATCH", agentPath, body(selected));
            assert.equal(crossAgent.statusCode, 403, crossAgent.body);
            assert.equal(github.issuesOfTokens.length, beforeForbidden);
            const secondAssigned = await active.request("PATCH", secondPath, body(assigned));
            assert.equal(secondAssigned.statusCode, 200, secondAssigned.body);
            const secondOffered = await otherEdit(
              "GET",
              `${secondPath}/repository-options?${new URLSearchParams(pair)}`,
            );
            assert.equal(secondOffered.statusCode, 200, secondOffered.body);
            const [secondChoice] = secondOffered.json().data;
            const secondSelection = {
              ...assigned,
              repositories: [
                {
                  repositoryRef: secondChoice.repositoryRef,
                  repository: secondChoice.githubSelection.repository,
                  review: secondChoice.githubSelection.review,
                  access: "read",
                },
              ],
            };
            const secondSaved = await otherEdit("PATCH", secondPath, body(secondSelection));
            assert.equal(secondSaved.statusCode, 200, secondSaved.body);
            assert.deepEqual(secondSaved.json().data.repositoryAccess, secondSelection);
            const secondSavedVersion = secondSaved.json().data.repositoryAssignmentVersion;
            assert.match(secondSavedVersion, /^[a-f0-9]{32}$/);

            let replacementVersion: string | undefined;
            let pauseFirstSave = true;
            const prepareUpdate = active.boxed.prepareUpdateAgent.bind(active.boxed);
            const pause = t.mock.method(
              active.boxed,
              "prepareUpdateAgent",
              async (...args: Parameters<typeof prepareUpdate>) => {
                const save = await prepareUpdate(...args);
                if (!pauseFirstSave) {
                  return save;
                }
                pauseFirstSave = false;
                // Leave live discovery and its Client lock before placing the admin writes.
                // Route commit and all IAM checks still execute through the real callers.
                const cleared = await active.request("PATCH", agentPath, {
                  ...body({ defaultProfile: assigned.defaultProfile, repositories: [] }),
                  expectedRepositoryAssignmentVersion: oldVersion,
                });
                assert.equal(cleared.statusCode, 200, cleared.body);
                const replacement = await active.request("PATCH", agentPath, body(assigned));
                assert.equal(replacement.statusCode, 200, replacement.body);
                replacementVersion = replacement.json().data.repositoryAssignmentVersion;
                assert.notEqual(replacementVersion, oldVersion);
                return save;
              },
            );
            const firstAttempt = await edit("PATCH", agentPath, body(selected));
            pause.mock.restore();
            assert.ok(
              replacementVersion,
              "the admin must replace the assignment after preparation",
            );
            const firstStored = await active.request("GET", agentPath);
            const secondStored = await otherEdit("GET", secondPath);
            assert.equal(firstStored.statusCode, 200, firstStored.body);
            assert.equal(secondStored.statusCode, 200, secondStored.body);
            assert.deepEqual(secondStored.json().data.repositoryAccess, secondSelection);
            assert.equal(secondStored.json().data.repositoryAssignmentVersion, secondSavedVersion);
            t.diagnostic(
              `independent-member status=${secondSaved.statusCode}, unassigned/cross-Agent status=${unsolicited.statusCode}/${crossAgent.statusCode}, first stale selection status=${firstAttempt.statusCode}, first repositories=${firstStored.json().data.repositoryAccess.repositories.length}`,
            );
            assert.equal(firstAttempt.statusCode, 409, firstAttempt.body);
            assert.deepEqual(firstStored.json().data.repositoryAccess, assigned);
            assert.equal(firstStored.json().data.repositoryAssignmentVersion, replacementVersion);
          },
        );
      }
      const saved = await edit("PATCH", agentPath, body(selected));
      assert.equal(saved.statusCode, 200, saved.body);
      assert.deepEqual(saved.json().data.repositoryAccess, selected);
      const emptyVersion = empty.json().data.repositoryAssignmentVersion;
      assert.match(emptyVersion, /^[a-f0-9]{32}$/);
      assert.notEqual(saved.json().data.repositoryAssignmentVersion, emptyVersion);
      const staleClear = await active.request("PATCH", agentPath, {
        ...body({ defaultProfile: assigned.defaultProfile, repositories: [] }),
        expectedRepositoryAssignmentVersion: emptyVersion,
      });
      assert.equal(staleClear.statusCode, 409, staleClear.body);
      const stillSelected = await edit("GET", agentPath);
      assert.deepEqual(stillSelected.json().data.repositoryAccess, selected);
      if (reader) {
        const foreign = await edit(
          "PATCH",
          agentPath,
          body({
            ...selected,
            repositories: [{ ...selected.repositories[0], repositoryRef: "999" }],
          }),
        );
        assert.equal(foreign.statusCode, 409, foreign.body);
        const retained = await edit("GET", agentPath);
        assert.equal(retained.statusCode, 200, retained.body);
        assert.deepEqual(retained.json().data.repositoryAccess, selected);
      }
      // Dropping access under the assigned account works without a GitHub read.
      const requestsBeforeRemoval = github.trace.length;
      const removed = await edit("PATCH", agentPath, body(assigned));
      assert.equal(removed.statusCode, 200, removed.body);
      assert.deepEqual(removed.json().data.repositoryAccess, assigned);
      assert.equal(github.trace.length, requestsBeforeRemoval);
      if (scenario.when === "empty") {
        const version = removed.json().data.repositoryAssignmentVersion;
        assert.match(version, /^[a-f0-9]{32}$/);
        assert.notEqual(version, saved.json().data.repositoryAssignmentVersion);

        // The account stays available for future edits. This deployment needs only the model.
        const deployed = await edit("POST", `${agentPath}/deploy`, {});
        assert.equal(deployed.statusCode, 202, deployed.body);
        const revision = await state.read((view) =>
          view.revisions.findRevision(namespaceId, agentId, deployed.json().data.id),
        );
        assert.ok(revision);
        assert.equal(revision.repositoryCredentials, undefined);
        assert.equal(revision.sandboxPolicy?.repositoryNetworkPolicy, undefined);
        const policy = revision.credentialDeployment;
        assert.ok(policy);
        assert.deepEqual(
          policy.bindings.map(({ consumer, sourceRef }) => [consumer.kind, sourceRef.id]),
          [["model", modelSourceId]],
        );
        assert.deepEqual(policy.networkAccessPolicy.allowed, [modelRoute]);

        const harness = await attachHarness(revision);
        resume.resolve();
        const work = await settled(`agent_revision:${revision.id}:reconcile`);
        assert.equal(work.state, "succeeded", work.reasonCode ?? "model-only deployment");
        assert.equal(harness.releaseCreates(), 1);
        const current = await edit("GET", agentPath);
        assert.equal(current.statusCode, 200, current.body);
        assert.equal(current.json().data.activeRevisionId, revision.id);
        assert.deepEqual(current.json().data.repositoryAccess, assigned);
        assert.equal(current.json().data.repositoryAssignmentVersion, version);
        assert.equal(github.trace.length, requestsBeforeRemoval);
        return;
      }
      const restored = await edit("PATCH", agentPath, body(selected));
      assert.equal(restored.statusCode, 200, restored.body);
    }
    // The first deployment needs Agent operate to provision runtime credentials.
    // Losing it later must not prevent withdrawal of claimed or newly published work.
    const deployer =
      scenario.kind === "discovery" &&
      (scenario.when === "publication" || scenario.when === "dispatch")
        ? await deployWithTemporaryOperate({ app: active.app, pool, inject, namespaceId }, agentId)
        : undefined;
    let delegateDeployer = principal.id;
    const deploy = async () => {
      if (
        scenario.kind !== "recheck" ||
        (scenario.change !== "revoke-actor-model" &&
          scenario.change !== "retain-actor-model" &&
          scenario.change !== "rollback")
      ) {
        return active.request("POST", `${agentPath}/deploy`, {});
      }
      const { id, headers } = await namespaceMember(
        { app: active.app, pool, inject, namespaceId },
        "Staged deployment delegate",
        [
          { action: "create", resourceKind: "credential_source" },
          { action: "deploy", resourceKind: "agent" },
          { action: "read", resourceKind: "agent" },
          { action: "operate", resourceKind: "agent" },
          { action: "update", resourceKind: "agent" },
          { action: "manage_policy", resourceKind: "agent" },
          { action: "read", resourceKind: "namespace" },
          { action: "read", resourceKind: "sandbox_policy" },
          { action: "update", resourceKind: "sandbox_policy" },
          { action: "read", resourceKind: "configuration" },
        ],
      );
      delegateDeployer = id;
      const role = await active.request("POST", `${base}/iam/roles`, {
        name: "Use source for staged deployment",
        permissions: [{ action: "operate", resourceKind: "credential_source" }],
      });
      assert.equal(role.statusCode, 201, role.body);
      const admitted = await active.request("POST", `${agentPath}/deploy`, {});
      assert.equal(admitted.statusCode, 202, admitted.body);
      const first = await state.read(({ revisions }) =>
        revisions.findRevision(namespaceId, agentId, admitted.json().data.id),
      );
      const git = first?.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.ok(git);
      for (const resourceId of [modelSourceId, git.sourceRef.id]) {
        const grant = await active.request("POST", `${base}/iam/access-bindings`, {
          subjectKind: "identity",
          subjectId: delegateDeployer,
          roleId: role.json().data.id,
          resourceKind: "credential_source",
          resourceId,
        });
        assert.equal(grant.statusCode, 201, grant.body);
      }
      return active.app.inject({
        method: "POST",
        url: `${agentPath}/deploy`,
        headers,
        payload: {},
      });
    };
    let bindDeployer:
      | {
          id: string;
          deployed: Awaited<ReturnType<typeof active.request>>;
          revoke: () => Promise<void>;
        }
      | undefined;
    if (scenario.kind === "discovery" && scenario.when === "bind-agent") {
      const { id, headers } = await namespaceMember(
        { app: active.app, pool, inject, namespaceId },
        "Live bindAgent deployer",
        [
          ...liveDeploymentPermissions.filter(
            ({ action, resourceKind }) => !(action === "deploy" && resourceKind === "agent"),
          ),
          { action: "operate", resourceKind: "agent" },
        ],
      );
      const deployRole = await active.request("POST", `${base}/iam/roles`, {
        name: "Temporary Agent deployer",
        permissions: [{ action: "deploy", resourceKind: "agent" }],
      });
      assert.equal(deployRole.statusCode, 201, deployRole.body);
      const deployGrant = await active.request("POST", `${base}/iam/access-bindings`, {
        subjectKind: "identity",
        subjectId: id,
        roleId: deployRole.json().data.id,
        resourceKind: "agent",
        resourceId: agentId,
      });
      assert.equal(deployGrant.statusCode, 201, deployGrant.body);
      const admitted = await active.app.inject({
        method: "POST",
        url: `${agentPath}/deploy`,
        headers,
        payload: {},
      });
      assert.equal(admitted.statusCode, 202, admitted.body);
      bindDeployer = {
        id,
        deployed: admitted,
        async revoke() {
          const revoked = await active.request(
            "DELETE",
            `${base}/iam/access-bindings/${deployGrant.json().data.id}`,
          );
          assert.equal(revoked.statusCode, 204, revoked.body);
        },
      };
    }
    const deployed = deployer?.deployed ?? bindDeployer?.deployed ?? (await deploy());
    await deployer?.revoke();
    assert.equal(deployed.statusCode, 202, deployed.body);
    const revisionId: string = deployed.json().data.id;

    const revision = await active.boxed.transact((unit) =>
      unit.revisions.findRevision(namespaceId, agentId, revisionId),
    );
    assert.ok(revision);
    const deployment = revision.credentialDeployment;
    assert.ok(deployment);
    assert.deepEqual(deployment.bindings.map(({ consumer }) => consumer.kind).sort(), [
      ...(directSourceId ? ["credential_source"] : []),
      "model",
      "repository",
    ]);
    if (disablePublicGit) {
      assert.deepEqual(revision.sandboxPolicy?.defaults, {});
    }
    const gitPath = `/${fixtureRepository}.git`;
    const writeSubtree = (family: "issues" | "pulls") =>
      (["POST", "PATCH", "PUT", "DELETE"] as const).map((method) =>
        request("api.github.com", method, `/repos/${fixtureRepository}/${family}/**`),
      );
    const repository = [
      request("github.com", "GET", `${gitPath}/info/refs`),
      request("github.com", "POST", `${gitPath}/git-upload-pack`),
      ...(!reader ? [request("github.com", "POST", `${gitPath}/git-receive-pack`)] : []),
      // One Write repository with the reads admitted: each creation route carries its write subtree.
      ...(!gitOnly && !metadataOnly && !reader
        ? [
            request("api.github.com", "POST", `/repos/${fixtureRepository}/pulls`),
            ...(scenario.kind === "discovery" ? writeSubtree("pulls") : []),
          ]
        : []),
      ...(!gitOnly && !metadataOnly && !reader && scenario.kind === "discovery"
        ? [
            request("api.github.com", "POST", `/repos/${fixtureRepository}/issues`),
            ...writeSubtree("issues"),
          ]
        : []),
      ...(scenario.kind === "discovery" && !metadataOnly && !checksReader
        ? [
            request("api.github.com", "GET", `/repos/${fixtureRepository}/issues/**`),
            request("api.github.com", "GET", `/repos/${fixtureRepository}/pulls/**`),
            request("api.github.com", "GET", `/repositories/${fixtureRepositoryId}/issues/**`),
            request("api.github.com", "GET", `/repositories/${fixtureRepositoryId}/pulls/**`),
          ]
        : []),
      ...(scenario.kind === "discovery" && !metadataOnly
        ? [
            request("api.github.com", "GET", `/repos/${fixtureRepository}/commits/**`),
            request("api.github.com", "GET", `/repos/${fixtureRepository}/check-runs/**`),
            request("api.github.com", "GET", `/repos/${fixtureRepository}/check-suites/**`),
            request("api.github.com", "GET", `/repositories/${fixtureRepositoryId}/commits/**`),
            request("api.github.com", "GET", `/repositories/${fixtureRepositoryId}/check-runs/**`),
            request(
              "api.github.com",
              "GET",
              `/repositories/${fixtureRepositoryId}/check-suites/**`,
            ),
          ]
        : []),
    ];
    // Every grant permits the root GET. The registry's explicit API opt-out
    // keeps that GET anonymous; reviewed Console App metadata authenticates the allowlist.
    const metadata = metadataPaths(fixtureRepository).map((path) =>
      request("api.github.com", "GET", path),
    );
    const directRoute = request("api.github.com", "GET", "/user");
    const directBinding = deployment.bindings.find(
      ({ consumer }) => consumer.kind === "credential_source",
    );
    const expected = [
      modelRoute,
      metadata[0]!,
      ...(directSourceId ? [directRoute] : []),
      ...(gitOnly ? [] : metadata.slice(1)),
      ...repository,
    ];
    assert.deepEqual(deployment.networkAccessPolicy.allowed, expected);
    const authenticated = (match: ReturnType<typeof request>) => ({
      ...match,
      presentation: { header: "authorization" },
    });
    assert.deepEqual(
      deployment.bindings.map(({ bindingRef, injectionPolicy }) => ({
        bindingRef,
        ...injectionPolicy,
      })),
      [
        { bindingRef: "model", allowedRequests: [authenticated(modelRoute)] },
        {
          bindingRef: "repository",
          allowedRequests: (gitOnly ? repository : [...metadata, ...repository]).map(authenticated),
        },
        ...(directBinding
          ? [
              {
                bindingRef: directBinding.bindingRef,
                allowedRequests: [authenticated(directRoute)],
              },
            ]
          : []),
      ],
    );

    // Stored revision passes Compute execution admission validation cleanly.
    active.runtime.computeDriver.validateExecutionAdmission!(revision, "stored");

    // TokenService currentSourceVersion works for both static and github-app-installation Sources.
    const repoBinding = deployment.bindings.find(({ consumer }) => consumer.kind === "repository")!;
    assert.equal(revision.harnessAuth?.method, "credential_source");
    const modelBinding = deployment.bindings.find(({ consumer }) => consumer.kind === "model")!;
    const instanceId = revision.credentialSources?.find(
      ({ sourceId }) => sourceId === modelBinding.sourceRef.id,
    )?.tokenServiceInstanceId;
    assert.ok(instanceId);
    const boxOwner = active.owner;
    assert.ok(boxOwner instanceof OCCTokenServiceDriver);
    const modelVersion = await boxOwner.currentSourceVersion(
      { sourceRef: modelBinding.sourceRef, tokenServiceInstanceId: instanceId },
      t.signal,
    );
    const source = { sourceRef: repoBinding.sourceRef, tokenServiceInstanceId: instanceId };
    const repoVersion = await boxOwner.currentSourceVersion(source, t.signal);
    assert.ok(typeof modelVersion === "string" && modelVersion.length > 0);
    assert.ok(typeof repoVersion === "string" && repoVersion.length > 0);

    const sandbox = active.runtime.sandboxDriver;
    assert.ok(sandbox instanceof StrandsBoxSandboxDriver);
    const sourceId = repoBinding.sourceRef.id;
    const storageFor = (id: string) => ({
      installationId: controller.installation.id,
      id: JSON.stringify(["token_service", instanceId, "credential_source", namespaceId, id]),
    });
    const storage = storageFor(sourceId);
    const readReceipt = (id = sourceId) =>
      driver.withValue(storageFor(id), async (value) => decodeGitHubAppSourceCredential(value));
    if (scenario.kind !== "renewal") {
      const harness = await attachHarness(revision);
      const receipt = await readReceipt();
      assert.equal(receipt.version, repoVersion);
      const deadline = Date.parse(receipt.expiresAt);
      assert.ok(deadline < Date.parse(receipt.providerExpiresAt));
      const releaseName = `${harness.harnessName}-release`;
      const materialName = `${harness.harnessName}-material`;
      const release = () => harness.getObject("ConfigMap", releaseName);
      const materialUid = () => harness.getObject("Secret", materialName)?.metadata?.uid;
      const assertSeed = () => {
        const material = harness.getObject("Secret", materialName);
        assert.ok(material && "data" in material);
        const data = asRecord(material.data);
        const payload = data?.["material.json"];
        assert.ok(data && typeof payload === "string");
        const seed = asRecord(JSON.parse(Buffer.from(payload, "base64").toString("utf8")));
        assert.ok(seed);
        const deliveries = seed.deliveries;
        assert.ok(Array.isArray(deliveries) && deliveries.length === (directSourceId ? 3 : 2));
        if (directSourceId) {
          assert.ok(
            deliveries.some((delivery) => asRecord(delivery)?.sourceId === directSourceId),
            "direct Source must be in the prepared material",
          );
        }
        const [git, model] = [sourceId, modelSourceId].map((id) =>
          deliveries.map(asRecord).find((delivery) => delivery?.sourceId === id),
        );
        assert.equal(git?.version, receipt.version);
        assert.ok(git && git.value === receipt.credential);
        assert.equal(git.expiresAt, receipt.expiresAt);
        assert.equal(model?.version, modelVersion);
        assert.equal(model?.expiresAt, undefined);
        return { data, payload, seed, git };
      };
      // Advance only the time at which the Worker's own maintenance row can be claimed.
      const dueMaintenance = async () => {
        const due = await pool.query<{ idempotency_key: string }>(
          `UPDATE occ.controller_work SET available_at=clock_timestamp()
             WHERE namespace_id=$1 AND revision_id=$2
               AND starts_with(idempotency_key,$3) AND state='queued'
             RETURNING idempotency_key`,
          [namespaceId, revisionId, `agent_revision:${revisionId}:maintenance:`],
        );
        assert.equal(due.rowCount, 1);
        return due.rows[0]!.idempotency_key;
      };
      let changed = false;
      const settledAfterChange = callbackGate<Readonly<Record<string, unknown>>>(
        "Worker settled after staged authority change",
      );
      const withdrawalRelease = callbackGate<Promise<void>>("initial release before withdrawal");
      let draining: Promise<void> | undefined;
      const identityWarnings: Readonly<Record<string, unknown>>[] = [];
      const worker =
        liveWorker ??
        makeWorker((event) => {
          if (event.event === "worker.git-identity-warning") {
            identityWarnings.push(event);
          }
          if (
            scenario.kind === "withdrawal" &&
            event.event === "worker.completed" &&
            event.workId === `agent_revision:${revisionId}:reconcile` &&
            (event.outcome === "success" || event.outcome === "permanent")
          ) {
            withdrawalRelease.resolve(worker.stopLoop());
          }
          if (
            changed &&
            event.event === "worker.completed" &&
            event.workId === `agent_revision:${revisionId}:reconcile`
          ) {
            if (scenario.kind === "recheck" && scenario.change === "rollback") {
              // Isolate this attempt. A later, authorized retry could legitimately write.
              draining = worker.stopLoop();
              void draining.catch(() => {});
            }
            settledAfterChange.resolve(event);
          }
        });
      if (scenario.kind === "recheck" && scenario.change === "rollback") {
        const releasing = scenario.during === "release-auth";
        const preparing = scenario.stage === "compute";
        const enclosing = scenario.stage !== "prepare";
        const workKey = `agent_revision:${revisionId}:reconcile`;
        const grants = async () =>
          (await state.read((view) => view.iamPolicy.listAccessBindings(namespaceId))).filter(
            (entry) =>
              entry.subjectId === delegateDeployer &&
              entry.resourceKind === "credential_source" &&
              entry.resourceId === modelSourceId,
          );
        const before = await grants();
        assert.equal(before.length, 1);
        const authenticated = callbackGate("authenticated SDK request before prepare rollback");
        const resume = callbackGate("verified rollback before resuming the staged write");
        let sdkStarted = false;
        let verifiedRollback = false;
        let faultFailure: unknown;
        let handoffClaim: string | undefined;
        let driverStarts = 0;
        const posts = await harness.observeStagedCreate(
          scenario.during,
          async () => {
            authenticated.resolve();
            await resume.reached();
          },
          () => {
            sdkStarted = true;
            if (enclosing && !verifiedRollback) {
              faultFailure = new Error("SDK started before the enclosing rollback was verified");
            }
          },
        );

        // Tag only the selected transaction. The later POST fence and the Worker's
        // other transactions run normally, even when the original claim stays live.
        const selected = new AsyncLocalStorage<boolean>();
        type Dispatch = NonNullable<CredentialDeploymentContext["dispatchStagedWrite"]>;
        const markPrepare = (dispatch: Dispatch | undefined): Dispatch => {
          assert.ok(dispatch);
          return (send) => selected.run(true, () => dispatch(send));
        };
        const matchingClaimToken = (args: readonly unknown[]) => {
          const claim = asRecord(args[0]);
          if (
            changed ||
            !claim ||
            claim.idempotencyKey !== workKey ||
            asRecord(args[1])?.id !== revisionId
          ) {
            return undefined;
          }
          const token = claim.claimToken;
          assert.ok(typeof token === "string" && token.length > 0);
          return token;
        };
        if (preparing) {
          // bindAgent uses the same dispatch earlier in the pass. The Worker marks
          // preparation immediately before dispatching Compute, before any Proxy fence.
          assert.ok(revision.sandboxPolicy?.repositoryNetworkPolicy);
          type DispatchArgs = Parameters<(typeof worker)["withRevisionDispatch"]>;
          const target = worker as unknown as {
            withRevisionDispatch: (...args: DispatchArgs) => Promise<unknown>;
          };
          const dispatch = target.withRevisionDispatch.bind(target);
          t.mock.method(target, "withRevisionDispatch", (...args: DispatchArgs) => {
            const token = matchingClaimToken(args);
            if (token === undefined || Reflect.get(worker, "preparedThisPass") !== revisionId) {
              return dispatch(...args);
            }
            handoffClaim = token;
            return selected.run(true, () => dispatch(...args));
          });
        } else if (enclosing) {
          // With these static model and GitHub App Sources, the first matching fence is
          // the Driver handoff. Tag it before it invokes the Driver so a fix can suppress
          // the Driver entirely. A later custody/prepare fence must never select itself.
          type FenceArgs = Parameters<(typeof worker)["withStagedHandoffFence"]>;
          const target = worker as unknown as {
            withStagedHandoffFence: (...args: FenceArgs) => Promise<unknown>;
          };
          const fence = target.withStagedHandoffFence.bind(target);
          t.mock.method(target, "withStagedHandoffFence", (...args: FenceArgs) => {
            const token = matchingClaimToken(args);
            if (token === undefined || args[2] !== releasing) {
              return fence(...args);
            }
            handoffClaim = token;
            return selected.run(true, () => fence(...args));
          });
        }

        if (enclosing) {
          // Do not wait for nested locks, SDK discovery or authentication while the
          // outer transaction owns the claim. Only an already-started Driver waits.
          const pause = async () => {
            driverStarts++;
            try {
              assert.ok(changed && handoffClaim, "Driver belongs to the selected handoff");
              await resume.reached();
              assert.ok(verifiedRollback, "rollback must precede nested work");
            } catch (error) {
              // The Worker handles Driver failures. Surface a broken gate to the test too.
              faultFailure ??= error;
              throw error;
            }
          };
          if (preparing) {
            const compute = active.runtime.computeDriver;
            assert.ok(compute instanceof KubernetesComputeDriver);
            const prepare = compute.prepareRevision.bind(compute);
            t.mock.method(
              compute,
              "prepareRevision",
              async (...args: Parameters<typeof prepare>) => {
                if (args[0].id === revisionId) {
                  await pause();
                }
                return prepare(...args);
              },
            );
          } else if (releasing) {
            const compute = active.runtime.computeDriver;
            assert.ok(compute instanceof KubernetesComputeDriver);
            const activate = compute.activateRevision.bind(compute);
            t.mock.method(
              compute,
              "activateRevision",
              async (...args: Parameters<typeof activate>) => {
                if (args[0].id === revisionId) {
                  await pause();
                }
                return activate(...args);
              },
            );
          } else {
            const proxy = active.boxed.selectedDriver("credential_proxy");
            const configure = proxy.configureDeployment.bind(proxy);
            t.mock.method(
              proxy,
              "configureDeployment",
              async (...args: Parameters<typeof configure>) => {
                if (args[0].revision.id === revisionId) {
                  await pause();
                }
                return configure(...args);
              },
            );
          }
        } else if (releasing) {
          const activate = sandbox.activateStagedHarness.bind(sandbox);
          t.mock.method(
            sandbox,
            "activateStagedHarness",
            (context: Parameters<typeof activate>[0]) =>
              activate(
                context.revision.id === revisionId
                  ? { ...context, dispatchStagedWrite: markPrepare(context.dispatchStagedWrite) }
                  : context,
              ),
          );
        } else {
          const proxy = active.boxed.selectedDriver("credential_proxy");
          const configure = proxy.configureDeployment.bind(proxy);
          t.mock.method(
            proxy,
            "configureDeployment",
            (context: Parameters<typeof configure>[0], input: Parameters<typeof configure>[1]) =>
              configure(
                context.revision.id === revisionId
                  ? { ...context, dispatchStagedWrite: markPrepare(context.dispatchStagedWrite) }
                  : context,
                input,
              ),
          );
        }

        const workerState: unknown = Reflect.get(worker, "state");
        assert.ok(workerState instanceof PostgresPlatformState);
        const transact = workerState.transactWithQueue.bind(workerState);
        t.mock.method(
          workerState,
          "transactWithQueue",
          async (...[work, options]: Parameters<typeof transact>) => {
            if (!selected.getStore() || changed) {
              return transact(work, options);
            }
            changed = true;
            let claimToken: string | undefined;
            let xid: string | undefined;
            try {
              return await transact(async (unit, queue) => {
                await work(unit, queue);
                const claimed = await queue.findWork(workKey);
                assert.ok(claimed?.claimToken && claimed.leaseActive);
                claimToken = claimed.claimToken;
                if (enclosing) {
                  assert.ok(claimToken === handoffClaim, "the selected handoff owns this claim");
                }
                const id = await workerState.queryInTransaction(
                  unit,
                  "SELECT pg_current_xact_id()::text AS xid",
                );
                xid = (id.rows[0] as { xid: string }).xid;
                if (releasing) {
                  assertSeed();
                  assert.equal(release(), undefined);
                }
                // Only the prepare regression can start SDK authentication by this point.
                // The enclosing rollback gates the Driver earlier, before any nested locks.
                if (!enclosing && sdkStarted) {
                  await authenticated.reached();
                }
                assert.deepEqual(posts, []);
                // Fail a real statement after the Worker's decision and heartbeat.
                // The transaction owner must roll back before the blocked call resumes.
                await workerState.queryInTransaction(unit, "SELECT 1 / 0");
                assert.fail("the selected transaction should have failed");
              }, options);
            } catch (error) {
              try {
                assert.equal(
                  asRecord(error)?.code,
                  "22012",
                  "expected PostgreSQL division by zero",
                );
                assert.ok(xid && claimToken);
                const rolledBack = await pool.query("SELECT pg_xact_status($1::xid8) AS status", [
                  xid,
                ]);
                assert.equal(rolledBack.rows[0]?.status, "aborted");
                const live = await state.read((view) => view.operations.findWork(workKey));
                assert.ok(live?.leaseActive && live.claimToken === claimToken);
                assert.deepEqual(
                  await grants(),
                  before,
                  "the original model grant must still exist",
                );
                verifiedRollback = true;
              } catch (verificationError) {
                faultFailure = verificationError;
              }
              throw error;
            } finally {
              resume.resolve();
            }
          },
        );
        try {
          await worker.start();
          const settled = await settledAfterChange.reached();
          await draining;
          if (faultFailure) {
            throw faultFailure;
          }
          assert.ok(verifiedRollback, "the selected transaction must really roll back");
          assert.equal(settled.revisionId, revisionId);
          if (enclosing) {
            assert.ok(driverStarts <= 1, "no second Driver handoff for the same revision");
            if (posts.length > 0) {
              // A regression must be the selected authenticated write from this attempt,
              // after rollback. A duplicate or a different endpoint is a separate fault.
              assert.equal(driverStarts, 1);
              assert.equal(sdkStarted, true);
              assert.equal(releasing ? harness.releaseCreates() : harness.materialCreates(), 1);
              const collection = releasing ? "configmaps" : "secrets";
              assert.deepEqual(posts, [`/api/v1/namespaces/${k8sNamespace}/${collection}`]);
            }
          }
          assert.deepEqual(
            posts,
            [],
            `no authenticated ${releasing ? "release" : "material"} POST after ${scenario.stage} rollback`,
          );
          assert.notEqual(settled.outcome, "success");
          assert.equal(harness.materialCreates(), releasing ? 1 : 0);
          assert.equal(harness.releaseCreates(), 0);
          assert.equal(release(), undefined);
          if (!releasing) {
            assert.equal(materialUid(), undefined);
          }
          assert.equal(sdkStarted, false, "the failed checkpoint must prevent SDK preparation");
        } finally {
          resume.resolve();
          await worker.stop();
        }
        return;
      }
      if (scenario.kind === "recheck") {
        if (scenario.change === "withdraw-model" || scenario.change === "withdraw-direct") {
          const targetId = scenario.change === "withdraw-model" ? modelSourceId : directSourceId!;
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          try {
            await worker.start();
            const work = await settled(`agent_revision:${revisionId}:reconcile`);
            assert.equal(work.state, "succeeded", work.reasonCode ?? "initial release");
            assert.equal(
              (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
                ?.activeRevisionId,
              revisionId,
            );
            assertSeed();
            assert.ok(release()?.metadata?.uid);
          } finally {
            await worker.stop();
          }
          // Only the published revision can be withdrawn. Let the real retained
          // Harness finish preparation, then admit withdrawal while maintenance
          // still holds the Agent claim and before it can dispatch activation.
          const prepare = compute.prepareRevision.bind(compute);
          const activate = t.mock.method(compute, "activateRevision");
          const completed = callbackGate<{ drained: Promise<void>; code: unknown }>(
            "Box maintenance refused after withdrawal",
          );
          t.mock.method(compute, "prepareRevision", async (...args: Parameters<typeof prepare>) => {
            const result = await prepare(...args);
            await completed.run(async () => {
              assert.equal(args[0].id, revisionId);
              assert.equal(args[1]?.existingHarnessOnly, true);
              const withdrawal = await active.request(
                "POST",
                `${agentPath}/credential-sources/${targetId}/withdraw`,
              );
              assert.equal(withdrawal.statusCode, 202, withdrawal.body);
              assert.equal(withdrawal.json().data.revisionId, revisionId);
              assert.equal(withdrawal.json().data.credentialSourceId, targetId);
              assert.equal(withdrawal.json().data.state, "pending");
              assert.equal(withdrawal.json().data.withdrawalInProgress, true);
              changed = true;
            });
            return result;
          });
          const key = await dueMaintenance();
          const maintenance = makeWorker((event) => {
            if (event.event === "worker.completed" && event.workId === key) {
              const drained = maintenance.stopLoop();
              void drained.catch(() => {});
              completed.resolve({ drained, code: event.code });
            }
          });
          try {
            await maintenance.start();
            const pass = await completed.reached();
            await pass.drained;
            assert.ok(changed, "withdrawal must be admitted during maintenance");
            assert.equal(pass.code, "DEPENDENCY_UNAVAILABLE");
            assert.equal(activate.mock.callCount(), 0, "no activation after pending withdrawal");
            assert.equal(harness.releaseCreates(), 1, "only the original release was created");
          } finally {
            await maintenance.stop();
          }
          return;
        }
        const triggerChange = async () => {
          if (changed) {
            return;
          }
          if (scenario.change === "retain-actor-model") {
            // Keep the exact grant that the paired case removes.
            changed = true;
            return;
          } else if (scenario.change === "stop" || scenario.change === "supersede") {
            assertSeed();
            const next =
              scenario.change === "stop"
                ? await active.request("POST", `${agentPath}/stop`)
                : await active.request("POST", `${agentPath}/deploy`, {});
            assert.equal(next.statusCode, 202, next.body);
            if (scenario.change === "supersede") {
              assert.ok(next.json().data.id);
              assert.notEqual(next.json().data.id, revisionId);
              const newest = await state.read(async (view) =>
                (await view.revisions.listRevisionMetadata(namespaceId, agentId)).at(-1),
              );
              assert.equal(newest?.id, next.json().data.id);
            } else {
              const stopped = await state.read((view) =>
                view.agents.findAgent(namespaceId, agentId),
              );
              assert.equal(stopped?.desiredRuntimeState, "stopped");
            }
          } else if (scenario.change === "downgrade-repo") {
            const updated = await active.request("PATCH", `${base}/agents/${agentId}`, {
              configurationId: configRes.json().data.id,
              repositoryAccess: repositoryAccess("read"),
            });
            assert.equal(updated.statusCode, 200, updated.body);
            const saved = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
            assert.equal(saved?.repositoryAccess?.repositories[0]?.access, "read");
          } else {
            const subjectId =
              scenario.change === "revoke-actor-model"
                ? delegateDeployer
                : revision.servicePrincipalId;
            const targetId = scenario.change === "revoke-actor-model" ? modelSourceId : sourceId;
            const bindings = await state.read(({ iamPolicy }) =>
              iamPolicy.listAccessBindings(namespaceId),
            );
            const exact = bindings.filter(
              (binding) =>
                binding.subjectId === subjectId &&
                binding.resourceKind === "credential_source" &&
                binding.resourceId === targetId,
            );
            assert.equal(exact.length, 1, "expected one exact Source IAM binding");
            const revoked = await active.request(
              "DELETE",
              `${base}/iam/access-bindings/${exact[0]!.id}`,
            );
            assert.equal(revoked.statusCode, 204, revoked.body);
          }
          changed = true;
        };
        let posts: readonly string[] = [];
        if (scenario.during === "queued") {
          await triggerChange();
        } else if (
          scenario.during === "sdk-auth" ||
          scenario.during === "stored" ||
          scenario.during === "release-auth"
        ) {
          posts = await harness.observeStagedCreate(scenario.during, () =>
            settledAfterChange.run(async () => {
              if (scenario.during === "stored" || scenario.during === "release-auth") {
                assertSeed();
                assert.ok(materialUid());
                assert.equal(release(), undefined);
              }
              await triggerChange();
            }),
          );
        } else if (scenario.during === "custody") {
          // The API and the Worker install separate instances of the same custody driver.
          const resolve = OCCTokenServiceDriver.prototype.resolveCredential;
          t.mock.method(
            OCCTokenServiceDriver.prototype,
            "resolveCredential",
            async function (this: OCCTokenServiceDriver, ...args: Parameters<typeof resolve>) {
              const credential = await resolve.apply(this, args);
              if (args[0].sourceRef.id === sourceId) {
                await settledAfterChange.run(triggerChange);
              }
              return credential;
            },
          );
        } else {
          const proxy = active.boxed.selectedDriver("credential_proxy");
          const configure = proxy.configureDeployment.bind(proxy);
          t.mock.method(
            proxy,
            "configureDeployment",
            async (
              context: Parameters<typeof configure>[0],
              input: Parameters<typeof configure>[1],
            ) => {
              if (scenario.during === "material") {
                return configure(context, {
                  ...input,
                  bindings: input.bindings.map((entry) => ({
                    ...entry,
                    resolveCredential: async () => {
                      await settledAfterChange.run(triggerChange);
                      return entry.resolveCredential();
                    },
                  })),
                });
              }
              const configured = await configure(context, input);
              await settledAfterChange.run(triggerChange);
              return configured;
            },
          );
        }
        const compute = active.runtime.computeDriver;
        assert.ok(compute instanceof KubernetesComputeDriver);
        const activate = t.mock.method(compute, "activateRevision");
        const prepared =
          scenario.during === "stored"
            ? t.mock.method(active.boxed.selectedDriver("credential_proxy"), "configureDeployment")
            : undefined;
        const resolveCredentialSpy =
          scenario.during === "material"
            ? t.mock.method(OCCTokenServiceDriver.prototype, "resolveCredential")
            : undefined;
        try {
          await worker.start();
          const settled = await settledAfterChange.reached();
          assert.equal(settled.revisionId, revisionId);
          assert.ok(changed, "the selected handoff must be reached");
          const activated = activate.mock.calls.some(
            ({ arguments: [revision] }) => revision.id === revisionId,
          );
          if (scenario.during === "release-auth") {
            assert.ok(
              activated,
              "the Worker must enter activation for this revision before release authentication",
            );
            assert.equal(harness.materialCreates(), 1);
          }
          if (scenario.change === "retain-actor-model") {
            const collection = scenario.during === "release-auth" ? "configmaps" : "secrets";
            assert.deepEqual(posts, [`/api/v1/namespaces/${k8sNamespace}/${collection}`]);
            assert.equal(harness.materialCreates(), 1);
            assertSeed();
            assert.equal(harness.releaseCreates(), 1);
            assert.ok(release()?.metadata?.uid);
            return;
          }
          if (
            scenario.during === "queued" ||
            scenario.during === "material" ||
            scenario.during === "custody"
          ) {
            assert.equal(
              harness.materialCreates(),
              0,
              "no material Secret create after authority loss",
            );
            assert.equal(materialUid(), undefined, "no material Secret after authority loss");
          }
          if (scenario.during === "release-auth") {
            assert.deepEqual(posts, [], "the final dispatch check must refuse the release POST");
          } else if (scenario.during === "sdk-auth") {
            assert.deepEqual(posts, [], "the final dispatch check must refuse the material POST");
            assert.equal(harness.materialCreates(), 0);
            assert.equal(materialUid(), undefined);
          } else if (scenario.during === "stored") {
            assert.deepEqual(posts, [`/api/v1/namespaces/${k8sNamespace}/secrets`]);
            assert.equal(harness.materialCreates(), 1);
            // The Driver recovered the lost reply. The Worker must independently refuse
            // activation even though material preparation succeeded.
            assert.equal(prepared?.mock.callCount(), 1);
            assert.ok(await prepared?.mock.calls[0]?.result);
          }
          if (resolveCredentialSpy !== undefined) {
            assert.equal(
              resolveCredentialSpy.mock.callCount(),
              0,
              "withdrawn or unauthorized Sources must never export credentials into Worker memory",
            );
          }
          if (scenario.during !== "release-auth") {
            assert.equal(
              activated,
              false,
              "the Worker must not dispatch activation of the stale revision",
            );
          }
          assert.equal(harness.releaseCreates(), 0, "no release ConfigMap after authority loss");
          assert.equal(release(), undefined);
          if (scenario.change === "revoke-actor-model" || scenario.change === "revoke-agent-repo") {
            const expectedPrincipalId =
              scenario.change === "revoke-actor-model"
                ? delegateDeployer
                : revision.servicePrincipalId;
            const expectedSourceId =
              scenario.change === "revoke-actor-model" ? modelSourceId : sourceId;
            await waitFor(
              `persisted authorization_denial for ${expectedPrincipalId} on ${expectedSourceId}`,
              async () =>
                (await state.transact((unit) => unit.audit.list())).find(
                  (event) =>
                    event.kind === "authorization_denial" &&
                    event.namespaceId === namespaceId &&
                    event.details?.revisionId === revisionId &&
                    event.authorization?.principalId === expectedPrincipalId &&
                    event.authorization?.action === "operate" &&
                    event.authorization?.resource.kind === "credential_source" &&
                    event.authorization?.resource.id === expectedSourceId,
                ),
            );
          }
        } finally {
          await worker.stop();
        }
        return;
      }
      if (scenario.kind === "discovery") {
        assert.ok(liveClient);
        const reconcile = `agent_revision:${revisionId}:reconcile`;
        const removal = repositoryRemovalWorkKey(revisionId);
        if (race) {
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          const activation = t.mock.method(compute, "activateRevision");
          const paused = callbackGate(`Box before ${scenario.when}`);
          const proceed = Promise.withResolvers<void>();
          if (scenario.when === "publication") {
            // Stop between real preparation and publication.
            const prepare = compute.prepareRevision.bind(compute);
            t.mock.method(
              compute,
              "prepareRevision",
              async (...args: Parameters<typeof prepare>) => {
                const result = await prepare(...args);
                paused.resolve();
                await proceed.promise;
                return result;
              },
            );
          } else {
            // The last discovery after publication precedes the activation handoff.
            beforeIssue = async () => {
              const agent = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
              if (agent?.activeRevisionId === revisionId) {
                paused.resolve();
                await proceed.promise;
              }
            };
          }
          try {
            resume.resolve();
            await paused.reached();
            await state.transact(async (unit) => {
              // Take the same Namespace share and Agent locks as withdrawal, then
              // let the Worker finish its earlier checks and wait on those locks.
              const held = await state.queryInTransaction(
                unit,
                "SELECT pg_backend_pid() AS pid FROM occ.namespaces WHERE id=$1 FOR SHARE",
                [namespaceId],
              );
              const { pid } = held.rows[0] as { pid: number };
              await unit.agents.lockAgent(namespaceId, agentId);
              proceed.resolve();
              await waitFor("Worker to wait for the withdrawing transaction", async () => {
                // Publication has already updated the claim heartbeat. Dispatch
                // takes the Namespace lock first. An earlier read cannot satisfy either wait.
                const blocked = await pool.query(
                  `SELECT 1 FROM pg_stat_activity a
                   WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(a.pid))
                     AND query LIKE '%FROM occ.namespaces%FOR NO KEY UPDATE%'
                     AND EXISTS (
                       SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.granted
                       AND l.relation='occ.controller_work'::regclass AND l.mode='RowExclusiveLock'
                     ) = $3`,
                  [workerName, pid, scenario.when === "publication"],
                );
                return blocked.rowCount ? true : undefined;
              });
              // Keep every current grant intact, as after reapproval. Only the
              // committed removal records that this revision lost its authority.
              await unit.repositorySessions.withdrawFinite(
                { namespaceId, agentId, revisionId },
                new Date().toISOString(),
              );
            });
          } finally {
            proceed.resolve();
          }
          const first = await waitFor("first reconcile result", async () => {
            const result = await pool.query(
              `SELECT details->>'reasonCode' AS reason FROM occ.audit_events
               WHERE namespace_id=$1 AND resource_id=$2 AND action='reconcile'
                 AND details->>'workId'=$3 AND details ? 'reasonCode'
               ORDER BY occurred_at LIMIT 1`,
              [namespaceId, revisionId, reconcile],
            );
            return result.rows[0]?.reason;
          });
          assert.equal(first, "REPOSITORY_BINDING_UNAVAILABLE");
          if (scenario.when === "publication") {
            assert.equal(
              (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
                ?.activeRevisionId,
              undefined,
            );
          }
          assert.equal(activation.mock.callCount(), 0);
          assert.equal(release(), undefined);
          return;
        }
        if (stopRace) {
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          const activation = t.mock.method(compute, "activateRevision");
          const paused = callbackGate("Box before post-prepare GitHub discovery");
          const proceed = Promise.withResolvers<void>();
          const prepare = compute.prepareRevision.bind(compute);
          t.mock.method(compute, "prepareRevision", async (...args: Parameters<typeof prepare>) => {
            const result = await prepare(...args);
            paused.resolve();
            await proceed.promise;
            return result;
          });
          let signsBefore: number;
          let traceBefore: number;
          let tokensBefore: number;
          let keyReads: ReturnType<typeof t.mock.method> | undefined;
          try {
            resume.resolve();
            await paused.reached();
            assert.ok(signSpy);
            assert.ok(
              signSpy.mock.callCount() >= 1,
              "expected prepare-phase discovery to sign a GitHub App JWT",
            );
            signsBefore = signSpy.mock.callCount();
            keyReads = t.mock.method(driver, "withValue");
            traceBefore = github.trace.length;
            tokensBefore = github.issuesOfTokens.length;
            await state.transact(async (unit) => {
              // Hold the same Namespace FOR NO KEY UPDATE and Agent locks as Stop, then let the
              // Worker reach verifyGitHubMembership()'s checkAssignment path under READ COMMITTED.
              await unit.namespaces.lockNamespace(namespaceId);
              const lockedAgent = await unit.agents.lockAgent(namespaceId, agentId);
              assert.equal(lockedAgent?.desiredRuntimeState, "running");
              const held = await state.queryInTransaction(unit, "SELECT pg_backend_pid() AS pid");
              const { pid } = held.rows[0] as { pid: number };
              proceed.resolve();
              await waitFor("Worker GitHub discovery to wait behind Namespace lock", async () => {
                const blocked = await pool.query(
                  `SELECT 1 FROM pg_stat_activity a
                   WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(a.pid))
                     AND query LIKE '%FROM occ.namespaces%FOR SHARE%'`,
                  [workerName, pid],
                );
                return blocked.rowCount ? true : undefined;
              });
              const stopped = await unit.agents.transitionAgentDesiredRuntimeState(
                namespaceId,
                agentId,
                "running",
                "stopped",
              );
              assert.equal(stopped?.desiredRuntimeState, "stopped");
            });
          } finally {
            proceed.resolve();
          }
          const failed = await settled(reconcile);
          assert.equal(failed.state, "failed_permanent", failed.reasonCode ?? "stopped discovery");
          assert.equal(failed.reasonCode, "REPOSITORY_BINDING_UNAVAILABLE");
          assert.equal(
            signSpy.mock.callCount(),
            signsBefore,
            "Worker must not sign a GitHub App JWT when Stop commits during the lock wait",
          );
          assert.equal(
            keyReads.mock.callCount(),
            0,
            "Worker must not read the GitHub App private key when Stop commits during the lock wait",
          );
          assert.equal(
            github.trace.length,
            traceBefore,
            "Worker must not send authenticated GitHub requests when Stop commits during the lock wait",
          );
          assert.equal(
            github.issuesOfTokens.length,
            tokensBefore,
            "Worker must not issue a GitHub App discovery token when Stop commits during the lock wait",
          );
          assert.equal(activation.mock.callCount(), 0);
          assert.equal(release(), undefined);
          assert.equal(
            (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
              ?.activeRevisionId,
            undefined,
          );
          return;
        }
        if (scenario.when === "credential-failure") {
          assert.ok(liveWorker);
          resume.resolve();
          assert.equal((await settled(reconcile)).state, "succeeded");
          await liveWorker.stop();
          stopLiveWorker = undefined;
          assert.ok(release() && materialUid());
          const withdrawal = await active.request(
            "POST",
            `${agentPath}/credential-sources/${sourceId}/withdraw`,
          );
          assert.equal(withdrawal.statusCode, 202, withdrawal.body);
          assert.equal(withdrawal.json().data.state, "pending");

          // The Worker must enter the retained status read before finite removal commits.
          // Otherwise it correctly dispatches removal instead of checking the credential.
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          const queue = new PostgresWorkQueue(pool);
          const retirement = repositoryRetirementWorkKey(revisionId);
          const client = liveClient;
          await assertCredentialFailureRetirement(t, {
            pool,
            compute,
            key: await dueMaintenance(),
            revisionId,
            makeWorker,
            duringRead: async (reportFailure) => {
              assert.equal(await queue.findWork(removal), undefined);
              await changeAccess(client, "read");
              assert.equal((await queue.findWork(removal))?.state, "queued");
              assert.equal(await queue.findWork(retirement), undefined);
              reportFailure();
            },
          });
          assert.equal((await queue.findWork(removal))?.state, "queued");
          assert.equal(
            await queue.repositoryExpiryState({ namespaceId, agentId, revisionId }),
            "retiring",
          );
          assert.ok(release() && materialUid());

          const cleanup = makeWorker();
          try {
            await cleanup.start();
            assert.equal((await settled(removal)).state, "succeeded");
            assert.equal((await settled(retirement)).state, "succeeded");
            assert.equal(harness.hasPod(), false);
            assert.equal(release(), undefined);
            assert.equal(materialUid(), undefined);
            const agent = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
            assert.ok(agent);
            assert.equal(agent.activeRevisionId, undefined);
            const retired = await state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(namespaceId, revisionId, sourceId),
            );
            assert.equal(retired?.state, "revoked");
            assert.equal(retired.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          } finally {
            await cleanup.stop();
          }
          return;
        }
        if (scenario.when === "bind-agent") {
          assert.ok(bindDeployer && liveWorker);
          resume.resolve();
          const initial = await settled(reconcile);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          assert.equal(
            (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
              ?.activeRevisionId,
            revisionId,
          );
          await liveWorker.stop();
          stopLiveWorker = undefined;

          let targetBinds = 0;
          const bindAgentSpy = async ({ namespace, agent }: ComputeAgentBinding) => {
            if (namespace.id === namespaceId && agent.id === agentId) {
              targetBinds++;
            }
          };
          assert.ok(Reflect.set(active.runtime.computeDriver, "bindAgent", bindAgentSpy));
          t.after(() => {
            Reflect.deleteProperty(active.runtime.computeDriver, "bindAgent");
          });
          let revokedDeploy = false;
          // Let both admission and the staged repository check finish their IAM reads.
          // Remove the real grant after checking this Source, before the Worker binds Compute.
          const checkScope = OCCTokenServiceDriver.prototype.assertCurrentGitHubAppSourceScope;
          t.mock.method(
            OCCTokenServiceDriver.prototype,
            "assertCurrentGitHubAppSourceScope",
            async function (this: OCCTokenServiceDriver, source: Parameters<typeof checkScope>[0]) {
              const result = await checkScope.call(this, source);
              if (!revokedDeploy && source.id === sourceId) {
                await bindDeployer.revoke();
                revokedDeploy = true;
              }
              return result;
            },
          );
          const completed = callbackGate<{ drained: Promise<void>; code: unknown }>(
            "denied maintenance commit",
          );
          const maintenanceWorker = createControllerWorker({
            pool: new pg.Pool({ connectionString: databaseUrl }),
            drivers: withInstallationSecret(active.runtime, driver),
            githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
            pollIntervalMs: 15,
            maxAttempts: 5,
            emit(event) {
              if (event.event === "worker.completed" && event.workId === key) {
                // Stop taking claims before retirement can legitimately bind this same Agent.
                const drained = maintenanceWorker.stopLoop();
                void drained.catch(() => {});
                completed.resolve({ drained, code: event.code });
              }
            },
          });
          const key = await dueMaintenance();
          try {
            await maintenanceWorker.start();
            const pass = await completed.reached();
            await pass.drained;
            assert.equal(pass.code, "AUTHORIZATION_DENIED");
            const denied = await settled(key);
            assert.ok(revokedDeploy, "expected deployer IAM revocation before bindAgent fence");
            assert.equal(denied.state, "failed_permanent");
            assert.equal(
              denied.reasonCode,
              "AUTHORIZATION_DENIED",
              "bindAgent IAM denial must not be swallowed into COMPUTE_BINDING_INCOMPLETE",
            );
            assert.equal(targetBinds, 0, "the denied maintenance pass must not bind the Agent");
            await waitFor(
              `persisted authorization_denial for ${bindDeployer.id} on ${agentId}`,
              async () =>
                (await state.transact((unit) => unit.audit.list())).find(
                  (event) =>
                    event.kind === "authorization_denial" &&
                    event.namespaceId === namespaceId &&
                    event.details?.revisionId === revisionId &&
                    event.authorization?.principalId === bindDeployer.id &&
                    event.authorization?.action === "deploy" &&
                    event.authorization?.resource.kind === "agent" &&
                    event.authorization?.resource.id === agentId,
                ),
            );
          } finally {
            await maintenanceWorker.stop();
          }
          return;
        }
        if (scenario.when !== "serving") {
          // GitHub has reassigned the reviewed path to a different immutable ID.
          github.setRepositories([{ repository: fixtureRepository, repositoryId: "983" }]);
          if (scenario.when === "queued") {
            // A ready exact Source already exists. Reuse must still discover loss,
            // persist withdrawal on refusal and leave the original candidate fenced.
            const denied = await active.request("POST", `${agentPath}/deploy`, {});
            assert.equal(denied.statusCode, 409, denied.body);
            assert.equal(
              (await state.read((view) => view.revisions.listRevisions(namespaceId, agentId)))
                .length,
              1,
            );
            assert.ok(await state.read((view) => view.operations.findWork(removal)));
            github.setRepositories([
              { repository: fixtureRepository, repositoryId: fixtureRepositoryId },
            ]);
            await changeAccess(liveClient, "publish");
          }
          resume.resolve();
          const failed = await settled(reconcile);
          assert.equal(
            failed.state,
            "failed_permanent",
            failed.reasonCode ?? "withdrawn deployment",
          );
          assert.ok(await state.read((view) => view.operations.findWork(removal)));
          assert.equal(release(), undefined);
          assert.equal(
            (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
              ?.activeRevisionId,
            undefined,
          );
        } else {
          resume.resolve();
          const initial = await settled(reconcile);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          assert.ok(release());
          assertRepositorySkill(harness, revisionId, !gitOnly, allowBundled ?? []);
          const { git } = assertSeed();
          assert.ok(github.authorize("Bearer " + String(git.value)));
          const token = github.issuesOfTokens.find(
            (x) => x.index === github.authenticationAttempts.at(-1)?.tokenIndex,
          );
          assert.ok(token);
          // The live Namespace policy determines the offered operations and token permissions.
          assert.equal(offeredIssueCreation, token.permissions.issues === "write");
          if (metadataOnly) {
            assert.deepEqual(token.permissions, { metadata: "read", contents: "write" });
            const inputs = harness.getObject<V1ConfigMap>("ConfigMap", harness.harnessName)?.data;
            assert.ok(inputs);
            assert.ok(inputs["policy.dw"]?.includes(`${gitPath}/git-receive-pack`));
            // Box collapses overlapping credential destinations to a repository prefix.
            // The delivered Cedar policy must still contain only the exact metadata GETs.
            const egress = JSON.parse(
              execFileSync(
                "python3",
                [
                  "-c",
                  'import json,sys,tomllib; print(json.dumps(tomllib.load(sys.stdin.buffer)["egress"]))',
                ],
                { input: inputs["box.toml"], encoding: "utf8" },
              ),
            );
            assert.deepEqual(Object.keys(egress).sort(), ["github_api", "github_git", "model"]);
            assert.deepEqual(egress.model.destinations, ["api.openai.com:443/v1/responses"]);
            assert.deepEqual(egress.github_git.destinations, [
              `github.com:443${gitPath}/info/refs`,
              `github.com:443${gitPath}/git-upload-pack`,
              `github.com:443${gitPath}/git-receive-pack`,
            ]);
            assert.deepEqual(egress.github_api.destinations, [
              `api.github.com:443/repos/${fixtureRepository}`,
            ]);
            const apiPermits = inputs["policy.dw"]!.split("@id").filter(
              (block) => block.includes("http:request") && block.includes('"api.github.com"'),
            );
            assert.equal(apiPermits.length, 1);
            const requests = [
              ...apiPermits[0]!.matchAll(
                /context\.input\.method == "([A-Z]+)" && \(?context\.input\.path (?:==|like) "([^"]+)"/gu,
              ),
            ].map(([, method, path]) => [method, path]);
            assert.deepEqual(
              requests,
              metadataGlobs(fixtureRepository).map((path) => ["GET", path]),
            );
            assert.equal(egress.github_api.secret.ref, "credsd://github_api");
            const manifest = asRecord(JSON.parse(inputs["workload.json"]!));
            const sources = asRecord(manifest?.stockStaged)?.sources;
            assert.ok(Array.isArray(sources));
            const delivered = sources.map(asRecord).find((entry) => entry?.sourceId === sourceId);
            assert.deepEqual(delivered?.credsd, ["github_git", "github_api"]);
          } else if (checksReader) {
            assert.deepEqual(token.permissions, {
              metadata: "read",
              contents: "read",
              checks: "read",
              statuses: "read",
            });
            // Rendered Strands Box inputs must enforce guardRepositoryFamily on commits/check-runs/check-suites.
            const boxDeploy = harness.getObject<V1Deployment>("Deployment", harness.harnessName)!;
            const inputsName = boxDeploy.spec!.template!.spec!.volumes!.find(
              (v) => v.name === "inputs",
            )!.configMap!.name!;
            const inputs = harness.getObject<V1ConfigMap>("ConfigMap", inputsName)!.data!;
            const checkPrefixes = [
              `/repos/${fixtureRepository}`,
              `/repositories/${fixtureRepositoryId}`,
            ];
            // Box collapses nested credential destinations. Cedar still checks each method and path.
            assert.ok(
              inputs["box.toml"]!.includes(`"api.github.com:443/repos/${fixtureRepository}"`),
            );
            assert.ok(
              inputs["policy.dw"]!.includes(`context.input.path == "/repos/${fixtureRepository}"`),
            );
            assert.ok(
              !inputs["policy.dw"]!.includes(
                `context.input.path like "/repos/${fixtureRepository}/*"`,
              ),
            );
            for (const prefix of checkPrefixes) {
              for (const resource of ["commits", "check-runs", "check-suites"] as const) {
                const basePath = `${prefix}/${resource}`;
                assert.ok(
                  inputs["box.toml"]!.includes(
                    `"api.github.com:443${prefix.startsWith("/repos/") ? prefix : basePath}"`,
                  ),
                  basePath,
                );
                assert.ok(
                  inputs["policy.dw"]!.includes(
                    `!(context.input.path like ${JSON.stringify(`${basePath}/*..*`)})`,
                  ),
                  `Box Cedar must guard ${basePath}`,
                );
              }
            }
            // SQL rejects POST/PATCH/DELETE on Strands Box checks/statuses routes.
            const storedSpec = (
              await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1", [
                revisionId,
              ])
            ).rows[0].admitted_spec;
            const retarget = (path: string, change: { method?: string; path?: string }) => {
              const mutated = structuredClone(storedSpec);
              for (const list of [
                mutated.credential_deployment.networkAccessPolicy.allowed,
                mutated.credential_deployment.bindings.find(
                  (p: { bindingRef: string }) => p.bindingRef === "repository",
                )?.injectionPolicy.allowedRequests,
              ]) {
                const entry = list.find(
                  (r: { requestPolicy?: { path?: string } }) => r.requestPolicy?.path === path,
                );
                Object.assign(entry.requestPolicy, change);
              }
              return mutated;
            };
            const validSpec = async (spec: unknown) =>
              (
                await pool.query(
                  "SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid",
                  [JSON.stringify(spec), namespaceId],
                )
              ).rows[0].valid;
            // GitHub's pagination links use the numeric form: GET only, the Agent's repository only.
            assert.equal(await validSpec(storedSpec), true);
            for (const prefix of checkPrefixes) {
              for (const badMethod of ["POST", "PATCH", "DELETE"] as const) {
                assert.equal(
                  await validSpec(retarget(`${prefix}/commits/**`, { method: badMethod })),
                  false,
                  `SQL must reject ${badMethod} on Strands Box ${prefix}/commits/**`,
                );
              }
            }
            const otherSpec = retarget(`/repositories/${fixtureRepositoryId}/commits/**`, {
              path: "/repositories/999/commits/**",
            });
            assert.equal(await validSpec(otherSpec), false, "another repository's ID");
            await assert.rejects(
              pool.query(
                `INSERT INTO occ.agent_revisions
                  (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
                SELECT $1,namespace_id,agent_id,revision_number+1,$3::jsonb,admitted_at,backend_id,gateway_managed_mode
                FROM occ.agent_revisions WHERE id=$2`,
                ["rev_" + randomUUID(), revisionId, JSON.stringify(otherSpec)],
              ),
              {
                code: "23514",
                message: "GitHub checks and statuses reads require the verified Source repository",
              },
            );
          } else if (reader) {
            assert.deepEqual(token.permissions, {
              metadata: "read",
              contents: "read",
              issues: "read",
              pull_requests: "read",
              checks: "read",
              statuses: "read",
            });
          } else {
            assert.equal(token.permissions.issues, "write");
            if (scenario.kind === "discovery") {
              // SQL requires each whole-Agent write subtree to have its creation route.
              const storedSpec = (
                await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1", [
                  revisionId,
                ])
              ).rows[0].admitted_spec;
              type StoredRule = {
                binary?: string;
                requestPolicy?: { method?: string; path?: string };
              };
              const valid = async (edit: (rules: StoredRule[]) => StoredRule[]) => {
                const mutated = structuredClone(storedSpec);
                const policy = mutated.credential_deployment;
                const injection = policy.bindings.find(
                  (p: { bindingRef: string }) => p.bindingRef === "repository",
                )?.injectionPolicy;
                policy.networkAccessPolicy.allowed = edit(policy.networkAccessPolicy.allowed);
                injection.allowedRequests = edit(injection.allowedRequests);
                const { rows } = await pool.query(
                  "SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid",
                  [JSON.stringify(mutated), namespaceId],
                );
                return rows[0].valid as boolean;
              };
              const issues = `/repos/${fixtureRepository}/issues`;
              assert.equal(await valid((rules) => rules), true);
              assert.equal(
                await valid((rules) =>
                  rules.filter(
                    (rule) =>
                      !(
                        rule.requestPolicy?.method === "POST" && rule.requestPolicy.path === issues
                      ),
                  ),
                ),
                false,
                "an issues write subtree needs issue creation",
              );
              assert.equal(
                await valid((rules) =>
                  rules.map((rule) => {
                    if (rule.requestPolicy?.path !== `${issues}/**`) {
                      return rule;
                    }
                    return rule.requestPolicy.method === "GET"
                      ? rule
                      : { ...rule, binary: "/usr/bin/curl" };
                  }),
                ),
                false,
                "Box cannot enforce an executable-specific write subtree",
              );
              const pulls = `/repos/${fixtureRepository}/pulls`;
              const without =
                (...drop: ((rule: StoredRule) => boolean)[]) =>
                (rules: StoredRule[]) =>
                  rules.filter((rule) => !drop.some((test) => test(rule)));
              const pullWrites = (rule: StoredRule) =>
                rule.requestPolicy?.method !== "GET" &&
                rule.requestPolicy?.path?.startsWith(pulls) === true;
              const issueWrites = (rule: StoredRule) =>
                rule.requestPolicy?.method !== "GET" && rule.requestPolicy?.path === `${issues}/**`;
              const issueReads = (rule: StoredRule) =>
                rule.requestPolicy?.method === "GET" && rule.requestPolicy.path === `${issues}/**`;
              assert.equal(
                await valid(without(pullWrites)),
                false,
                "an issues write subtree needs pull request creation",
              );
              assert.equal(
                await valid(without(issueReads)),
                false,
                "a write subtree needs its family's reads",
              );
              assert.equal(await valid(without(pullWrites, issueWrites, issueReads)), true);
            }
          }
          if (scenario.reduction === "installation") {
            // The same repository is granted Read under a Namespace-scoped Client.
            // That local edit must not reduce the original Client's reviewed permissions.
            const saved = await active.request(
              "GET",
              `/credential-clients/${liveClient}/github-app/installations?savedOnly=true`,
            );
            assert.equal(saved.statusCode, 200, saved.body);
            const editingClient = await register(active, {
              namespaceId,
              displayName: "Namespace reader",
              registrationId: randomUUID(),
              installations: saved.json().data.approved,
            });
            await changeAccess(editingClient, "read");
            const stillAllowed = await active.request(
              "POST",
              `${base}/credential-sources/${sourceId}/rotate`,
            );
            assert.equal(stillAllowed.statusCode, 200, stillAllowed.body);
            assert.equal(github.issuesOfTokens.at(-1)?.permissions.contents, "write");
            assert.equal(
              github.issuesOfTokens.at(-1)?.permissions.pull_requests,
              metadataOnly ? undefined : "write",
            );
            assert.equal(await state.read((view) => view.operations.findWork(removal)), undefined);
            await updatePolicy(editingClient, {
              installationLimits: [{ ...identity, access: "read" }],
            });
            assert.ok(await state.read((view) => view.operations.findWork(removal)));
            // Removing the cap must not restore previously withdrawn Write or PR access.
            await updatePolicy(editingClient, {
              installationLimits: [{ ...identity, access: null }],
            });
            const pair = {
              githubAppClientId: liveClient,
              githubInstallationId: fixtureInstallationId,
            };
            const options = await active.request(
              "GET",
              `${agentPath}/repository-options?${new URLSearchParams(pair)}`,
            );
            assert.equal(options.statusCode, 200, options.body);
            assert.equal(options.json().data[0].githubSelection.access, "read");
          } else if (checksReader) {
            Reflect.deleteProperty(github.installations[0]!.permissions, "checks");
            Reflect.deleteProperty(github.installations[0]!.permissions, "statuses");
            const lost = await active.request(
              "GET",
              `/credential-clients/${liveClient}/github-app/installations`,
            );
            assert.equal(lost.statusCode, 200, lost.body);
            assert.ok(await state.read((view) => view.operations.findWork(removal)));
            await assert.rejects(
              pool.query(
                `INSERT INTO occ.agent_revisions
                  (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
                SELECT $1,namespace_id,agent_id,revision_number+1,admitted_spec,admitted_at,backend_id,gateway_managed_mode
                FROM occ.agent_revisions WHERE id=$2`,
                ["rev_" + randomUUID(), revisionId],
              ),
              {
                code: "23514",
                message:
                  "GitHub checks and statuses reads require current approval for the repository",
              },
            );
            // The numeric form alone needs the same current approval.
            const numericOnly = structuredClone(
              (
                await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1", [
                  revisionId,
                ])
              ).rows[0].admitted_spec,
            );
            const keepNumeric = (r: { requestPolicy?: { path?: string } }) =>
              !/^\/repos\/.+\/(commits|check-runs|check-suites)\/\*\*$/u.test(
                r.requestPolicy?.path ?? "",
              );
            for (const { injectionPolicy: p } of numericOnly.credential_deployment.bindings) {
              p.allowedRequests = p.allowedRequests.filter(keepNumeric);
            }
            numericOnly.credential_deployment.networkAccessPolicy.allowed =
              numericOnly.credential_deployment.networkAccessPolicy.allowed.filter(keepNumeric);
            await assert.rejects(
              pool.query(
                `INSERT INTO occ.agent_revisions
                  (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
                SELECT $1,namespace_id,agent_id,revision_number+1,$3::jsonb,admitted_at,backend_id,gateway_managed_mode
                FROM occ.agent_revisions WHERE id=$2`,
                ["rev_" + randomUUID(), revisionId, JSON.stringify(numericOnly)],
              ),
              {
                code: "23514",
                message:
                  "GitHub checks and statuses reads require current approval for the repository",
              },
            );
          } else if (reader) {
            await updatePolicy(liveClient, { changes: [{ ...identity, namespaces: [] }] });
            assert.ok(await state.read((view) => view.operations.findWork(removal)));
          } else {
            // A narrower API grant must stop delivery even though Git Write still fits.
            await changeAccess(liveClient, "write");
          }
          const before = github.issuesOfTokens.length;
          const rotate = await active.request(
            "POST",
            `${base}/credential-sources/${sourceId}/rotate`,
          );
          assert.equal(rotate.statusCode, 409, rotate.body);
          assert.equal(github.issuesOfTokens.length, before);
          assert.equal((await settled(removal)).state, "succeeded");
          await waitFor("withdrawn Box release", () => release() === undefined || undefined);
          if (reader && !checksReader) {
            // A new approval does not extend the old revision or restore its release.
            await changeAccess(liveClient, "publish");
            const retained = await state.read((view) =>
              view.revisions.findRevision(namespaceId, agentId, revisionId),
            );
            assert.deepEqual(retained?.credentialDeployment, deployment);
            assert.equal(release(), undefined);
          }
        }
        return;
      }
      if (
        scenario.kind === "activation-withdrawal" ||
        scenario.kind === "activation-withdrawal-stale-lease" ||
        scenario.kind === "activation-withdrawal-exhausted-queued" ||
        scenario.kind === "activation-withdrawal-lock-wait-snapshot"
      ) {
        // A withdrawal submitted through the Agent API while first activation still waits for the
        // Box execution blocks every later pass. Retry exhaustion (in a single Read Committed
        // transaction), second lost-lease recovery, exhausted-queued recovery, and concurrent
        // withdrawals committed during the recovery lock wait must all fail the deployment
        // CREDENTIAL_WITHDRAWN and queue terminal-runtime retirement so the Pod stops, the
        // withdrawal settles, and the active revision pointer clears.
        const compute = active.runtime.computeDriver;
        assert.ok(compute instanceof KubernetesComputeDriver);
        const boxProxy = active.boxed.selectedDriver("credential_proxy");
        assert.ok(boxProxy instanceof StrandsBoxCredentialProxyDriver);
        const stagedRetirementDriver = {
          id: boxProxy.id,
          implementation: boxProxy.implementation,
        };
        const reconcileKey = `agent_revision:${revisionId}:reconcile`;
        const pendingActivation = t.mock.method(compute, "activateRevision", async () => {
          throw new ActivationPendingError(
            "CREDENTIAL_ACTIVATION_PENDING",
            "Awaiting the retained Box execution.",
          );
        });
        const queue = new PostgresWorkQueue(pool, {
          maxAttempts: 5,
          stagedRetirementDriver,
        });
        const findAgent = () => state.read((view) => view.agents.findAgent(namespaceId, agentId));
        const due = () =>
          pool.query(
            `UPDATE occ.controller_work SET available_at=clock_timestamp()
             WHERE namespace_id=$1 AND revision_id=$2 AND state='queued'`,
            [namespaceId, revisionId],
          );
        const withdrawViaApi = async (credentialSourceId: string) => {
          const response = await active.request(
            "POST",
            `${base}/agents/${agentId}/credential-sources/${credentialSourceId}/withdraw`,
          );
          assert.equal(response.statusCode, 202, response.body);
          assert.equal(response.json().data.state, "pending");
        };
        const expireFinalClaim = async () => {
          const stale = await pool.query(
            `UPDATE occ.controller_work
             SET state = 'claimed',
                 claim_token = gen_random_uuid(),
                 lease_expires_at = clock_timestamp() - interval '1 second',
                 attempt_count = 5,
                 updated_at = clock_timestamp()
             WHERE idempotency_key = $1`,
            [reconcileKey],
          );
          assert.equal(stale.rowCount, 1);
        };
        let activeWorker = worker;
        let commitTransitionSpy: ReturnType<typeof t.mock.method> | undefined;
        try {
          await activeWorker.start();
          await waitFor("the activation to wait for the Box execution", async () => {
            const attempt = await queue.findWorkAttempt(
              reconcileKey,
              "CREDENTIAL_ACTIVATION_PENDING",
            );
            return attempt && (await findAgent())?.activeRevisionId === revisionId
              ? attempt
              : undefined;
          });
          if (scenario.kind === "activation-withdrawal") {
            await withdrawViaApi(sourceId);
            // Stop the running worker and set attempt_count = 5 so the next pass exhausts
            // retries inside continueExhaustedActiveRevision without entering
            // commitRevisionTransition (single-transaction fail + retirement transfer).
            await activeWorker.stop();
            pendingActivation.mock.restore();
            const atLimit = await pool.query(
              `UPDATE occ.controller_work
               SET state = 'queued', claim_token = NULL, lease_expires_at = NULL,
                   attempt_count = 4,
                   available_at = clock_timestamp(),
                   updated_at = clock_timestamp()
               WHERE idempotency_key = $1`,
              [reconcileKey],
            );
            assert.equal(atLimit.rowCount, 1);
            activeWorker = makeWorker();
            commitTransitionSpy = t.mock.method(
              activeWorker as unknown as {
                commitRevisionTransition: (...args: unknown[]) => unknown;
              },
              "commitRevisionTransition",
            );
            await activeWorker.start();
          } else if (scenario.kind === "activation-withdrawal-stale-lease") {
            // Spend the single ACTIVE_REVISION_RECOVERY requeue BEFORE the withdrawal arrives,
            // then withdraw via API and lose a second lease so recovery itself must fail
            // CREDENTIAL_WITHDRAWN and queue terminal-runtime retirement.
            await activeWorker.stop();
            pendingActivation.mock.restore();
            await expireFinalClaim();
            const firstRecovery = await queue.recoverStale();
            assert.equal(firstRecovery.requeued, 1);
            assert.equal(firstRecovery.failedPermanent, 0);
            assert.ok(
              await queue.findWorkAttempt(reconcileKey, "ACTIVE_REVISION_RECOVERY"),
              "first lost lease spent the one ACTIVE_REVISION_RECOVERY requeue",
            );
            await withdrawViaApi(sourceId);
            await expireFinalClaim();
            activeWorker = makeWorker();
            await activeWorker.start();
          } else if (scenario.kind === "activation-withdrawal-exhausted-queued") {
            // Exhausted queued :reconcile rows have no RECOVERING_ACTIVATIONS_SQL path;
            // recovery must fail CREDENTIAL_WITHDRAWN and queue retirement atomically.
            await withdrawViaApi(sourceId);
            await activeWorker.stop();
            pendingActivation.mock.restore();
            const exhausted = await pool.query(
              `UPDATE occ.controller_work
               SET state = 'queued', claim_token = NULL, lease_expires_at = NULL,
                   attempt_count = 5,
                   available_at = clock_timestamp(),
                   updated_at = clock_timestamp()
               WHERE idempotency_key = $1`,
              [reconcileKey],
            );
            assert.equal(exhausted.rowCount, 1);
            activeWorker = makeWorker();
            await activeWorker.start();
          } else {
            // Kevin's snapshot race: spend the single ACTIVE_REVISION_RECOVERY requeue, then hold
            // the Namespace and Agent locks while inserting the pending withdrawal so recoverStale
            // blocks on the lock and must read the withdrawal on a fresh READ COMMITTED snapshot
            // after the lock is released (even on a Repeatable Read default pool).
            await activeWorker.stop();
            pendingActivation.mock.restore();
            await expireFinalClaim();
            const firstRecovery = await queue.recoverStale();
            assert.equal(firstRecovery.requeued, 1);
            assert.ok(await queue.findWorkAttempt(reconcileKey, "ACTIVE_REVISION_RECOVERY"));
            await expireFinalClaim();

            // Calling recoverStale with stagedRetirementDriver inside an explicit REPEATABLE READ
            // transaction must fail closed instead of silently reading a stale snapshot.
            const rrClient = await pool.connect();
            try {
              await rrClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
              await assert.rejects(
                new PostgresWorkQueue(rrClient, {
                  maxAttempts: 5,
                  stagedRetirementDriver,
                }).recoverStale(),
                ScopeViolationError,
              );
            } finally {
              await rrClient.query("ROLLBACK").catch(() => {});
              rrClient.release();
            }

            const rrPool = new pg.Pool({
              connectionString: databaseUrl,
              options: "-c default_transaction_isolation=repeatable\\ read",
            });
            const blocker = await pool.connect();
            let blockerCommitted = false;
            try {
              const { rows: rrSetting } = await rrPool.query("SHOW default_transaction_isolation");
              assert.equal(rrSetting[0].default_transaction_isolation, "repeatable read");
              await blocker.query("BEGIN ISOLATION LEVEL READ COMMITTED");
              const { rows: pidRows } = await blocker.query<{ pid: number }>(
                "SELECT pg_backend_pid() AS pid",
              );
              const holderPid = pidRows[0]!.pid;
              await blocker.query("SELECT id FROM occ.namespaces WHERE id = $1 FOR UPDATE", [
                namespaceId,
              ]);
              await blocker.query(
                "SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR UPDATE",
                [namespaceId, agentId],
              );
              // Insert the pending withdrawal while holding the Namespace and Agent locks
              // (uncommitted until after recoverStale blocks on the lock).
              await blocker.query(
                `INSERT INTO occ.credential_withdrawals (
                   namespace_id, agent_id, revision_id, credential_source_id,
                   state, requested_by, requested_at, completed_at
                 ) VALUES ($1, $2, $3, $4, 'pending', $5, clock_timestamp(), NULL)`,
                [namespaceId, agentId, revisionId, sourceId, principal.id],
              );
              const recoveryPromise = new PostgresWorkQueue(rrPool, {
                maxAttempts: 5,
                stagedRetirementDriver,
              }).recoverStale();
              await waitForLockWaiter(
                pool,
                holderPid,
                "recoverStale to block on the Namespace lock before withdrawal commits",
              );
              await blocker.query("COMMIT");
              blockerCommitted = true;
              const summary = await recoveryPromise;
              assert.equal(summary.failedPermanent, 1);
              assert.equal(summary.failed[0]?.idempotencyKey, reconcileKey);
              assert.equal(summary.failed[0]?.reasonCode, "CREDENTIAL_WITHDRAWN");
              assert.ok(
                await state.read((view) =>
                  view.operations.findWork(repositoryRetirementWorkKey(revisionId)),
                ),
                "recoverStale must enqueue terminal-runtime retirement atomically with CREDENTIAL_WITHDRAWN",
              );
            } finally {
              if (!blockerCommitted) {
                await blocker.query("ROLLBACK").catch(() => {});
              }
              blocker.release();
              await rrPool.end();
            }
            activeWorker = makeWorker();
            await activeWorker.start();
          }
          const failed = await waitFor("the withdrawn activation to fail", async () => {
            await due();
            const work = await state.read((view) => view.operations.findWork(reconcileKey));
            return work?.state === "failed_permanent" ? work : undefined;
          });
          assert.equal(failed.reasonCode, "CREDENTIAL_WITHDRAWN");
          if (commitTransitionSpy !== undefined) {
            assert.equal(
              commitTransitionSpy.mock.callCount(),
              0,
              "continueExhaustedActiveRevision must fail and enqueue retirement in one transaction without entering commitRevisionTransition",
            );
          }
          await waitFor("the withdrawn activation to retire", async () => {
            await due();
            const [agent, withdrawal] = await Promise.all([
              findAgent(),
              state.read((view) =>
                view.credentialSources.findCredentialWithdrawal(namespaceId, revisionId, sourceId),
              ),
            ]);
            return agent?.activeRevisionId === undefined &&
              withdrawal?.state === "revoked" &&
              !harness.hasObject("Deployment", harness.harnessName) &&
              !harness.hasPod()
              ? true
              : undefined;
          });
          const withdrawal = await state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, revisionId, sourceId),
          );
          assert.equal(withdrawal?.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          assert.equal(
            (
              await state.read((view) =>
                view.operations.findWork(repositoryRetirementWorkKey(revisionId)),
              )
            )?.state,
            "succeeded",
          );
          const deploymentRead = await active.request(
            "GET",
            `${agentPath}/deployments/${revisionId}`,
          );
          assert.equal(deploymentRead.statusCode, 200, deploymentRead.body);
          assert.equal(deploymentRead.json().data.status, "failed");
          assert.equal(deploymentRead.json().data.error?.code, "CREDENTIAL_WITHDRAWN");
        } finally {
          commitTransitionSpy?.mock.restore();
          pendingActivation.mock.restore();
          await activeWorker.stop();
        }
        return;
      }
      if (scenario.kind === "withdrawal") {
        // With Repository access, active maintenance still checks the retained OAuth delivery
        // status behind a pending non-model withdrawal (submitted through the real Agent API),
        // without preparing or delivering credentials.
        const compute = active.runtime.computeDriver;
        assert.ok(compute instanceof KubernetesComputeDriver);
        const prefix = `agent_revision:${revisionId}:`;
        const queue = new PostgresWorkQueue(pool);
        const findWork = (key: string) => state.read((view) => view.operations.findWork(key));
        const maintain = async (
          observe: KubernetesComputeDriver["observeCredentialDeployment"],
          code: string,
          reads = true,
        ) => {
          // A retry can be due immediately. Stop claiming in the completion callback
          // so each status belongs to one committed pass, even with zero backoff.
          const key = await dueMaintenance();
          const completed = callbackGate<Promise<unknown>>(
            `maintenance behind the withdrawal (${code})`,
          );
          const maintenance = makeWorker((event) => {
            if (event.event === "worker.completed" && event.workId === key) {
              completed.resolve(maintenance.stopLoop().then(() => event.code));
            }
          });
          const observed = t.mock.method(compute, "observeCredentialDeployment", observe);
          const prepare = t.mock.method(compute, "prepareRevision");
          try {
            await maintenance.start();
            assert.equal(await completed.reached(), code);
            const work = await findWork(key);
            assert.ok(work);
            assert.equal(
              work.state,
              code === "DEPENDENCY_UNAVAILABLE" ? "queued" : "failed_permanent",
            );
            // Consecutive refusals have the same code. Require fresh persisted
            // evidence for every claim, including the one that ends the revision.
            const progress = await pool.query(
              "SELECT id FROM occ.controller_work_progress WHERE work_id = $1",
              [key],
            );
            assert.equal(progress.rowCount, work.attemptCount);
            assert.equal((await queue.findWorkAttempt(key))?.code, code);
            assert.equal(observed.mock.callCount(), reads ? 1 : 0);
            assert.ok(observed.mock.calls.every(({ arguments: [read] }) => read.id === revisionId));
            assert.equal(prepare.mock.callCount(), 0);
            return work;
          } finally {
            try {
              await maintenance.stop();
            } finally {
              observed.mock.restore();
              prepare.mock.restore();
            }
          }
        };
        const withdrawViaApi = async (credentialSourceId: string) => {
          const response = await active.request(
            "POST",
            `${base}/agents/${agentId}/credential-sources/${credentialSourceId}/withdraw`,
          );
          assert.equal(response.statusCode, 202, response.body);
          assert.equal(response.json().data.state, "pending");
        };
        try {
          await worker.start();
          await withdrawalRelease.reached();
          const initial = await findWork(`${prefix}reconcile`);
          assert.ok(initial);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          const expiredStatus = async () => ({
            state: "failed" as const,
            code: "CREDENTIAL_SOURCE_VERSION_CHANGED",
          });
          // A pending withdrawal of only the model Source never reads the status, even one that
          // would report an expiry: the authority check refuses as before.
          await withdrawViaApi(modelSourceId);
          const modelOnly = await maintain(expiredStatus, "DEPENDENCY_UNAVAILABLE", false);
          assert.notEqual(modelOnly?.state, "failed_permanent");
          // Now withdraw the non-model repository Source via API.
          await withdrawViaApi(sourceId);
          // A still-valid token and an unavailable status keep today's refusal.
          for (const observe of [
            async () => ({ state: "pending" as const }),
            async () => {
              throw new Error("status unavailable");
            },
          ]) {
            const work = await maintain(observe, "DEPENDENCY_UNAVAILABLE");
            assert.notEqual(work?.state, "failed_permanent");
          }
          // Let the failed read cross the deadline in the same turn, before the timeout
          // callback can run. The same answer must retire the revision only when timely.
          const now = performance.now.bind(performance);
          let elapsed = 0;
          const monotonic = t.mock.method(performance, "now", () => now() + elapsed);
          try {
            await maintain(async () => {
              elapsed = 5_000;
              return expiredStatus();
            }, "DEPENDENCY_UNAVAILABLE");
            assert.equal(await queue.findWork(repositoryRetirementWorkKey(revisionId)), undefined);
          } finally {
            monotonic.mock.restore();
          }
          // An expired OAuth token ends the revision as the unblocked pass does.
          const expired = await maintain(expiredStatus, "CREDENTIAL_SOURCE_VERSION_CHANGED");
          assert.equal(expired?.state, "failed_permanent");
          assert.equal(expired.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
          // With Repository access the permanent result queues the terminal-runtime cleanup that
          // retires the Pod, as on the unblocked path.
          assert.ok(
            await state.read((view) =>
              view.operations.findWork(repositoryRetirementWorkKey(revisionId)),
            ),
            "the permanent result must queue the terminal-runtime repository cleanup",
          );
        } finally {
          await worker.stop();
        }
        return;
      }
      if (scenario.kind === "rotation") {
        const proxy = active.boxed.selectedDriver("credential_proxy");
        assert.ok(proxy instanceof StrandsBoxCredentialProxyDriver);
        const notify = proxy.notifyCredentialUpdated.bind(proxy);
        const name = harness.harnessName;
        const refreshName = `${name}-refresh`;
        const prefix = `agent_revision:${revisionId}:`;
        const runMaintenance = async () => settled(await dueMaintenance());
        const releases = t.mock.method(sandbox, "activateStagedHarness");
        try {
          await worker.start();
          const initial = await settled(`${prefix}reconcile`);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          const releaseUid = release()?.metadata?.uid;
          const seedUid = materialUid();
          assert.ok(releaseUid && seedUid);
          assertSeed();
          const readConfig = () => harness.getObject<V1ConfigMap>("ConfigMap", name)?.data;
          const config = { ...readConfig() };
          // A failed public bot lookup leaves the authenticated release usable.
          assert.equal(botLookups, 1);
          assert.deepEqual(
            identityWarnings.map((event) => event.code),
            botUnavailable ? ["GIT_COMMIT_IDENTITY_UNAVAILABLE"] : [],
          );
          assert.doesNotMatch(JSON.stringify(identityWarnings), /bot fixture private error/);
          await assertGitIdentity(t, config["workload.json"]!, botUnavailable);
          if (gitOnly) {
            assert.equal(github.issuesOfTokens.at(-1)?.permissions.pull_requests, undefined);
            // Anonymous metadata must not trigger GitHub API injection or install a REST skill.
            assertRepositorySkill(harness, revisionId, false, []);
            const policy = config["policy.dw"]!;
            assert.ok(policy.includes(`${gitPath}/git-receive-pack`));
            assert.ok(policy.includes(`/repos/${fixtureRepository}`));
            const toml = config["box.toml"]!;
            assert.match(toml, /^\[egress\.github_git\]/mu);
            assert.equal(toml.includes("github_api"), false);
            const manifest = asRecord(JSON.parse(config["workload.json"]!));
            const sources = asRecord(manifest?.stockStaged)?.sources;
            assert.ok(Array.isArray(sources));
            const descriptor = sources.map(asRecord).find((entry) => entry?.sourceId === sourceId);
            assert.equal(descriptor?.rotating, true);
            assert.deepEqual(descriptor?.credsd, ["github_git"]);
          }
          const listener = harness.getObject("ConfigMap", `${name}-listener`);
          assert.ok(listener && "data" in listener);
          assert.equal(asRecord(listener.data)?.podUid, harness.podUid);
          const mints = github.issuesOfTokens.length;
          // In the late overlap, start maintenance first and pause after preparation is ready.
          // Let the real activation recheck custody while the first refresh is still blocked.
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          const activate = compute.activateRevision.bind(compute);
          const entered =
            scenario.during === "activation"
              ? callbackGate<void>("retained activation")
              : undefined;
          const resume = Promise.withResolvers<void>();
          const activation = entered
            ? t.mock.method(
                compute,
                "activateRevision",
                async (...args: Parameters<typeof activate>) => {
                  assert.equal(args[0].id, revisionId);
                  assert.equal(args[1]?.existingHarnessOnly, true);
                  entered.resolve(undefined);
                  await resume.promise;
                  return activate(...args);
                },
              )
            : undefined;
          let maintenance: ReturnType<typeof runMaintenance> | undefined;
          const observed = callbackGate<Awaited<ReturnType<typeof runMaintenance>>>("overlap");
          const hook = t.mock.method(
            proxy,
            "notifyCredentialUpdated",
            async (...args: Parameters<typeof notify>) => {
              await observed.run(async () => {
                const [event] = args;
                assert.equal(event.sourceRef.id, sourceId);
                const pending = await readReceipt();
                assert.ok(event.version && pending.version === event.version);
                assert.notEqual(event.version, receipt.version);
                assert.equal(pending.deliveryPending, true);
                assert.ok(Date.now() < deadline && Date.now() < Date.parse(pending.expiresAt));
                assert.equal(harness.hasObject("Secret", refreshName), false);
                resume.resolve();
                const work = await (maintenance ?? runMaintenance());
                assert.equal(harness.hasObject("Secret", refreshName), false);
                assert.equal((await readReceipt()).deliveryPending, true);
                observed.resolve(work);
              });
              return notify(...args);
            },
          );
          const rotate = async () => {
            try {
              if (entered) {
                maintenance = runMaintenance();
                await Promise.race([
                  entered.reached(),
                  maintenance.then((work) =>
                    assert.fail(
                      `Maintenance ended before activation: ${work.state}/${work.reasonCode}`,
                    ),
                  ),
                ]);
              }
              return await active.request("POST", `${base}/credential-sources/${sourceId}/rotate`);
            } finally {
              resume.resolve();
              activation?.mock.restore();
              hook.mock.restore();
              await maintenance;
            }
          };
          const response = await rotate();
          assert.equal(hook.mock.callCount(), 1);
          const overlap = await observed.reached();
          assert.equal(
            response.statusCode,
            200,
            `Rotation after ${overlap.state}/${overlap.reasonCode}`,
          );
          assert.equal(overlap.state, "failed_permanent");
          assert.equal(overlap.reasonCode, scenario.reason);
          const stored = await readReceipt();
          assert.equal(stored.version, hook.mock.calls[0]!.arguments[0].version);
          assert.equal(stored.deliveryPending, undefined);
          const refresh = harness.getObject("Secret", refreshName);
          assert.ok(refresh && "data" in refresh);
          const encoded = asRecord(refresh.data)?.["tokens.json"];
          assert.ok(typeof encoded === "string");
          const tokens = asRecord(
            JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
          )?.tokens;
          const token = asRecord(asRecord(tokens)?.[sourceId]);
          assert.ok(
            token?.version === stored.version &&
              token.value === stored.credential &&
              token.expiresAt === stored.expiresAt,
          );

          if (scenario.during === "activation") {
            // Recheck the actual release after changing only the acknowledged refresh expiry.
            const call = releases.mock.calls[0];
            assert.ok(call);
            const context = { ...call.arguments[0], signal: t.signal };
            const data = asRecord(refresh.data);
            assert.ok(data && token);
            assert.ok(Date.parse(stored.providerExpiresAt) > Date.parse(stored.expiresAt));
            await sandbox.activateStagedHarness(context);
            token.expiresAt = stored.providerExpiresAt;
            data["tokens.json"] = Buffer.from(JSON.stringify({ tokens })).toString("base64");
            try {
              await assert.rejects(
                sandbox.activateStagedHarness(context),
                /The projected Box credential version changed/,
              );
            } finally {
              data["tokens.json"] = encoded;
            }
            await sandbox.activateStagedHarness(context);
          }

          // A stale delivery observation must preserve the release and its next maintenance.
          const next = await runMaintenance();
          assert.equal(next.state, "succeeded");
          assert.equal(next.reasonCode, "REVISION_ALREADY_ACTIVE");
          assert.equal(
            botLookups,
            1,
            "Token rotation and maintenance must preserve the launch identity",
          );
          const inventory = await pool.query<{ idempotency_key: string }>(
            `SELECT idempotency_key FROM occ.controller_work WHERE namespace_id=$1 AND revision_id=$2
             AND ((starts_with(idempotency_key,$3) AND state='queued') OR starts_with(idempotency_key,$4))`,
            [namespaceId, revisionId, `${prefix}maintenance:`, `${prefix}repository_cleanup:`],
          );
          assert.equal(inventory.rowCount, 1);
          assert.ok(inventory.rows[0]!.idempotency_key.startsWith(`${prefix}maintenance:`));
          const agent = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
          assert.equal(agent?.activeRevisionId, revisionId);
          assert.equal(agent?.desiredRuntimeState, "running");
          assert.equal(release()?.metadata?.uid, releaseUid);
          assert.equal(materialUid(), seedUid);
          assertSeed();
          assert.equal(harness.releaseCreates(), 1);
          assert.equal(github.issuesOfTokens.length, mints + 1);
          // Rotation replaced only the credential. The saved and rendered grants stayed frozen.
          const after = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agentId, revisionId),
          );
          assert.deepEqual(after?.credentialDeployment, deployment);
          assert.deepEqual(readConfig(), config);
        } finally {
          await worker.stop();
        }
        return;
      }
      const activate = sandbox.activateStagedHarness.bind(sandbox);
      const first = callbackGate<{ result: Promise<void> }>("first Worker Box release");
      const rejectMismatchedExpiry = async (
        attempt: () => Promise<void>,
        { data, payload, seed, git }: ReturnType<typeof assertSeed>,
        uid: string,
        issued: number,
      ) => {
        // Both deadlines are still ahead. The seed must match the exact Source expiry.
        git.expiresAt = receipt.providerExpiresAt;
        data["material.json"] = Buffer.from(JSON.stringify(seed)).toString("base64");
        try {
          await assert.rejects(
            attempt(),
            (error: unknown) =>
              error instanceof ResourceStateConflictError &&
              error.message === "The projected Box credential expiry differs from its Source.",
          );
          assert.equal(harness.releaseCreates(), 0);
          assert.equal(harness.hasObject("ConfigMap", releaseName), false);
          assert.equal(materialUid(), uid);
          assert.equal(github.issuesOfTokens.length, issued);
        } finally {
          data["material.json"] = payload;
        }
        assertSeed();
      };

      // Compute has checked ready. Exercise the real release with both clocks on the boundary.
      const exercise = async (context: Parameters<typeof activate>[0]) => {
        const uid = materialUid();
        assert.ok(uid);
        const original = assertSeed();
        assert.equal(harness.hasObject("ConfigMap", releaseName), false);
        assert.equal(harness.releaseCreates(), 0);
        const issued = github.issuesOfTokens.length;
        if (scenario.firstRelease === "shortened" || scenario.firstRelease === "closed") {
          // While the launcher is held, GitHub returns the seed's own bearer to a forced
          // rotation: with an earlier expiry (custody shortens it) or for another
          // repository (custody closes it). Either decision stores a new version.
          const closed = scenario.firstRelease === "closed";
          repeatedToken = receipt.credential;
          wrongRepository = closed;
          tokenLifetimeMs = 600_000;
          try {
            await active.request("POST", `${base}/credential-sources/${sourceId}/rotate`);
          } finally {
            repeatedToken = undefined;
            wrongRepository = false;
            tokenLifetimeMs = 3_600_000;
          }
          const decided = await readReceipt();
          assert.ok(decided.credential === receipt.credential);
          assert.notEqual(decided.version, receipt.version);
          const custodyDeadline = Date.parse(decided.expiresAt);
          assert.ok(closed ? custodyDeadline === 0 : custodyDeadline < deadline);
          // The immutable seed still carries the old version and the original expiry.
          assertSeed();
          const at = Math.max(custodyDeadline, clock.wallNow());
          await clock.advance(at - clock.wallNow());
          t.mock.timers.enable({ apis: ["Date"], now: at });
          try {
            assert.ok(Date.now() < deadline);
            const result = activate(context);
            const [outcome] = await Promise.allSettled([result]);
            // The same refusal as any changed version before held renewals were released.
            assert.ok(
              outcome.status === "rejected" &&
                outcome.reason instanceof Error &&
                outcome.reason.message === "The projected Box credential version changed.",
            );
            assert.equal(
              harness.releaseCreates(),
              0,
              "Released a token custody shortened or closed",
            );
            assert.equal(harness.hasObject("ConfigMap", releaseName), false);
            assert.equal(materialUid(), uid);
            return { result };
          } finally {
            t.mock.timers.reset();
          }
        }
        await clock.advance(deadline - 1 - clock.wallNow());
        t.mock.timers.enable({ apis: ["Date"], now: deadline - 1 });
        try {
          assert.equal(Date.now(), deadline - 1);
          assert.equal(clock.wallNow(), deadline - 1);
          assert.equal((await boxOwner.resolveCredential(source, t.signal)).version, repoVersion);
          if (scenario.firstRelease === "before") {
            await rejectMismatchedExpiry(() => activate(context), original, uid, issued);
            assert.equal(Date.now(), deadline - 1);
            await activate(context);
            assert.equal(harness.releaseCreates(), 1);
            assert.ok(release()?.metadata?.uid);
          }
          const previous = structuredClone(release());
          await clock.advance(1);
          t.mock.timers.tick(1);
          assert.equal(Date.now(), deadline);
          assert.equal(clock.wallNow(), deadline);
          assert.ok(github.authorize(`Bearer ${receipt.credential}`));
          await assert.rejects(
            boxOwner.resolveCredential(source, t.signal),
            /GitHub App Source credential has expired/,
          );
          const result = activate(context);
          const [outcome] = await Promise.allSettled([result]);
          // Count attempts even when CREATE throws or a later cleanup removes the object.
          assert.equal(
            harness.releaseCreates(),
            scenario.expectedCreates,
            "No Box release may be written at effective Git expiry",
          );
          assert.equal(harness.hasObject("ConfigMap", releaseName), scenario.expectedCreates === 1);
          assert.ok(isDeepStrictEqual(release(), previous), "Release changed at expiry");
          assert.equal(materialUid(), uid);
          assert.equal(github.issuesOfTokens.length, issued);
          if (scenario.firstRelease === "at") {
            assert.ok(
              outcome.status === "rejected" && outcome.reason instanceof ActivationPendingError,
            );
            assert.equal(outcome.reason.code, "CREDENTIAL_ACTIVATION_PENDING");
          } else {
            await result;
          }
          return { result };
        } finally {
          t.mock.timers.reset();
        }
      };
      const hook = t.mock.method(
        sandbox,
        "activateStagedHarness",
        (context: Parameters<typeof activate>[0]) => {
          assert.equal(
            scenario.firstRelease,
            "before",
            "A held revision may not be released on a later pass",
          );
          return activate(context);
        },
      );
      hook.mock.mockImplementationOnce(async (context) => {
        await first.run(async () => first.resolve(await exercise(context)));
        // Both observers see a failed check. Otherwise the Worker gets the original release outcome.
        return (await first.reached()).result;
      });
      try {
        await worker.start();
        await first.reached();
        if (scenario.firstRelease === "before") {
          await waitFor("the released two-Source revision to activate", async () => {
            const work = await state.read((view) =>
              view.operations.findWork(`agent_revision:${revisionId}:reconcile`),
            );
            if (work?.state === "failed_permanent") {
              assert.fail(`Box activation failed: ${work.reasonCode}`);
            }
            return work?.state === "succeeded" ? true : undefined;
          });
        }
      } finally {
        await worker.stop();
      }
      assert.equal(harness.releaseCreates(), scenario.expectedCreates);
      return;
    }

    // Verify the production renewalAuthorizer wired by installTokenServiceDriver fails closed
    // while Worker is offline on persisted Stop intent, persisted Source withdrawal, or IAM revocation.
    const boxProxy = active.boxed.selectedDriver("credential_proxy");
    const renewalAuthorizer = Reflect.get(boxProxy as object, "renewalAuthorizer") as
      | ((
          sourceRef: typeof repoBinding.sourceRef,
          agent: string,
          rev: string,
          signal: AbortSignal,
        ) => Promise<boolean>)
      | undefined;
    assert.ok(typeof renewalAuthorizer === "function");
    const assertRenewal = async (expected: boolean, reason?: string) => {
      const allowed = await renewalAuthorizer(repoBinding.sourceRef, agentId, revisionId, t.signal);
      assert.equal(allowed, expected, reason ?? "Unexpected Git renewal decision");
    };
    const markRevisionRunning = () =>
      pool.query(
        `UPDATE occ.agents
         SET active_revision_id = $1, desired_runtime_state = 'running'
       WHERE namespace_id = $2 AND id = $3`,
        [revisionId, namespaceId, agentId],
      );

    // Let the Worker prepare this Box and pin its listener to the Pod before
    // exercising renewal with the Worker offline.
    const harness = await attachHarness(revision);
    const servingWorker = makeWorker();
    await servingWorker.start();
    try {
      const work = await settled(`agent_revision:${revisionId}:reconcile`);
      assert.equal(work.state, "succeeded");
    } finally {
      await servingWorker.stop();
    }
    await assertRenewal(true, "Running revision, ready Source and IAM grant must allow renewal");

    // (a) Revoked IAM grant immediately blocks renewal while Worker is offline.
    const iamDriver = active.boxed.selectedDriver("iam");
    const originalAuthorizeDescriptor = Object.getOwnPropertyDescriptor(iamDriver, "authorize");
    const originalAuthorize = iamDriver.authorize.bind(iamDriver);
    Object.assign(iamDriver, {
      async authorize(input: Parameters<typeof originalAuthorize>[0]) {
        if (input.principalId === revision.servicePrincipalId) {
          return { driverId: iamDriver.id, allowed: false, reason: "revoked" };
        }
        return originalAuthorize(input);
      },
    });
    await assertRenewal(false, "Revoked IAM access must block renewal while Worker is offline");
    if (originalAuthorizeDescriptor) {
      Object.defineProperty(iamDriver, "authorize", originalAuthorizeDescriptor);
    } else {
      Reflect.deleteProperty(iamDriver, "authorize");
    }
    await assertRenewal(true);

    // (b) Persisted Agent Stop while Worker is offline immediately blocks renewal.
    const stopRes = await active.request("POST", `${base}/agents/${agentId}/stop`);
    assert.equal(stopRes.statusCode, 202, stopRes.body);
    await assertRenewal(false, "Persisted Agent Stop must block renewal while Worker is offline");

    // Restore running state so the append-only withdrawal check isolates Source withdrawal.
    await markRevisionRunning();
    await assertRenewal(true);

    const { client: kube } = await sandbox.stagedScope(namespaceId, t.signal);
    const rotatePath = `${base}/credential-sources/${sourceId}/rotate`;
    const readLatestMint = async () => {
      const receipt = await readReceipt();
      assert.ok(github.authorize(`Bearer ${receipt.credential}`));
      const latest = github.issuesOfTokens.at(-1);
      assert.equal(github.authenticationAttempts.at(-1)?.tokenIndex, latest?.index);
      return receipt;
    };
    const refreshName = `${harness.harnessName}-refresh`;
    const readRefresh = () => {
      const secret = harness.getObject("Secret", refreshName);
      assert.ok(secret?.metadata?.resourceVersion && "data" in secret);
      const payload = asRecord(secret.data)?.["tokens.json"];
      assert.ok(typeof payload === "string" && payload);
      return { payload, resourceVersion: secret.metadata.resourceVersion };
    };

    // Kubernetes also creates this ConfigMap. The Box selector must exclude it.
    await kube.create({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "kube-root-ca.crt", namespace: k8sNamespace },
      data: { "ca.crt": tls.ca.toString("utf8") },
    });

    // The same Source and namespace do not authorize another revision or an
    // unattributed recipient. Restore the original target for the positive rotation.
    const target = harness.getObject("ConfigMap", harness.harnessName);
    assert.ok(target?.metadata?.labels);
    const recipientLabels = target.metadata.labels;
    assert.equal(recipientLabels["openclaw.dev/agent"], agentId);
    assert.equal(recipientLabels["openclaw.dev/revision"], revisionId);
    assert.equal(harness.hasObject("Secret", refreshName), false);
    const otherId = (id: string) => id.slice(0, -1) + (id.endsWith("0") ? "1" : "0");
    for (const [label, value] of [
      ["openclaw.dev/agent", otherId(agentId)],
      ["openclaw.dev/revision", otherId(revisionId)],
      ["openclaw.dev/agent", undefined],
      ["openclaw.dev/revision", undefined],
    ] as const) {
      const original = recipientLabels[label];
      assert.ok(original);
      try {
        if (value === undefined) {
          delete recipientLabels[label];
        } else {
          recipientLabels[label] = value;
        }
        const prior = github.issuesOfTokens.length;
        const refusedTarget = await active.request("POST", rotatePath);
        assert.equal(refusedTarget.statusCode, 503);
        assert.equal(refusedTarget.json().error.code, "DEPENDENCY_UNAVAILABLE");
        assert.equal(github.issuesOfTokens.length, prior + 1);
        assert.equal((await readLatestMint()).deliveryPending, true);
        assert.equal(harness.hasObject("Secret", refreshName), false);
      } finally {
        recipientLabels[label] = original;
      }
    }

    // Restart the API without the Worker and lower the Installation ceiling to read.
    // Both the expanded and unchanged registries allow minting the saved token.
    // Neither permits delivery to this revision's write routes under the new ceiling.
    for (const allowed of [{ ...permissions, workflows: "write" }, permissions]) {
      await writeRegistry(allowed);
      const restricted = await makeBoxRuntime("read");
      const retained = await attachHarness(revision, restricted.runtime, harness.retainedObjects);
      const prior = github.issuesOfTokens.length;
      const refusedWrite = await restricted.request("POST", rotatePath);
      assert.equal(refusedWrite.statusCode, 503, refusedWrite.body);
      assert.equal(github.issuesOfTokens.length, prior + 1);
      assert.equal((await readLatestMint()).deliveryPending, true);
      assert.equal(retained.hasObject("Secret", refreshName), false);
    }

    // A failed rotation is retried against the restored recipient without another mint.
    const readRefreshSecretToken = () => {
      const projection = asRecord(
        JSON.parse(Buffer.from(readRefresh().payload, "base64").toString("utf8")),
      );
      return asRecord(asRecord(projection?.tokens)?.[sourceId]);
    };
    const awaitingRetry = await readReceipt();
    const beforeRetry = github.issuesOfTokens.length;

    // Check the saved deadline on either side of each boundary with both clocks in sync.
    const now = Date.now();
    await clock.advance(now - clock.wallNow());
    t.mock.timers.enable({ apis: ["Date"], now });
    try {
      const advance = async (ms: number) => {
        await clock.advance(ms);
        t.mock.timers.tick(ms);
      };
      const renewAtBoundary = async (lead: number, nextLifetime: number) => {
        const previous = await readReceipt();
        const before = github.issuesOfTokens.length;
        await advance(Date.parse(previous.expiresAt) - Date.now() - lead - 1);
        await boxOwner.maintainGitSources(100);
        assert.equal(github.issuesOfTokens.length, before);
        tokenLifetimeMs = nextLifetime;
        await advance(1);
        await boxOwner.maintainGitSources(100);
        assert.equal(github.issuesOfTokens.length, before + 1);
        const next = await readLatestMint();
        assert.notEqual(next.version, previous.version);
        assert.equal(next.deliveryPending, undefined);
        assert.equal(readRefreshSecretToken()?.version, next.version);
        assert.equal(Date.parse(next.expiresAt) - Date.now(), nextLifetime - 60_000);
      };
      // Project the API Secret through a Kubernetes-style ..data swap. When a
      // prior payload is available, observe immediate correction and stale replay.
      // Use a separate daemon clock so the Source and provider clocks never move backwards.
      const checkProjection = async (
        seed: Awaited<ReturnType<typeof readReceipt>>,
        lead: number,
        replacement: Awaited<ReturnType<typeof readReceipt>>,
        priorPayload?: string,
      ) => {
        const dir = await temporaryDirectory(t, "occ-box-projection-");
        const expiry = Date.parse(seed.expiresAt);
        const visibleAt = expiry - lead + (priorPayload ? 0 : 60_000);
        const observations = priorPayload
          ? [visibleAt - 1, visibleAt, visibleAt + 1]
          : [expiry - 60_001, expiry - 60_000, expiry - 30_000, expiry, expiry + 15_000];
        let observedAt = observations[0]!;
        const initial = {
          value: seed.credential,
          version: seed.version,
          expiresAt: seed.expiresAt,
        };
        const daemon = await startStockCredsd({
          socketPath: await credsdSocketPath(t),
          refreshPath: join(dir, "tokens.json"),
          now: () => observedAt,
          credentials: [
            { sourceId, initial, credential: "github_git", format: "github_basic" },
            { sourceId, initial, credential: "github_api", format: "bearer" },
          ],
        });
        const rpc = credsdClient(daemon.socketPath);
        try {
          await mkdir(join(dir, "old"));
          await mkdir(join(dir, "new"));
          if (priorPayload) {
            await writeFile(join(dir, "old/tokens.json"), Buffer.from(priorPayload, "base64"));
          }
          await symlink("old", join(dir, "..data"));
          await symlink("..data/tokens.json", join(dir, "tokens.json"));
          await writeFile(
            join(dir, "new/tokens.json"),
            Buffer.from(readRefresh().payload, "base64"),
          );
          await symlink("new", join(dir, "..next"));
          for (observedAt of observations) {
            if (observedAt === visibleAt) {
              await rename(join(dir, "..next"), join(dir, "..data"));
            }
            const expected = observedAt < visibleAt ? seed : replacement;
            for (const credential of ["github_git", "github_api"]) {
              const reply = await rpc({ method: "credential/get", params: { credential } });
              if (observedAt < Date.parse(expected.expiresAt)) {
                const leaseEnd = Math.min(observedAt + 30_000, Date.parse(expected.expiresAt));
                assert.equal(asRecord(reply.result)?.expires_at, new Date(leaseEnd).toISOString());
                const material = asRecord(asRecord(reply.result)?.material);
                const prefix = credential === "github_git" ? "x-access-token:" : "";
                assert.ok(
                  material?.token === prefix + expected.credential,
                  "Expected usable token",
                );
              } else {
                assert.equal(asRecord(asRecord(reply.error)?.data)?.code, "REAUTH_REQUIRED");
                assert.ok(reply.result === undefined, "Refusal must not include material");
              }
            }
          }
          if (priorPayload) {
            // A stale projection cannot revive the earlier version after correction.
            await symlink("old", join(dir, "..next"));
            await rename(join(dir, "..next"), join(dir, "..data"));
            for (const credential of ["github_git", "github_api"]) {
              const reply = await rpc({ method: "credential/get", params: { credential } });
              assert.equal(asRecord(asRecord(reply.error)?.data)?.code, "REAUTH_REQUIRED");
              assert.ok(reply.result === undefined, "Refusal must not include material");
            }
          }
        } finally {
          daemon.close();
        }
      };
      // At 90 seconds, give a recovered recipient its committed version even when
      // the issuer cannot mint a usable token. Acknowledgment enables early renewal.
      await advance(Date.parse(awaitingRetry.expiresAt) - Date.now() - 90_000);
      tokenLifetimeMs = 119_999;
      const requestsBeforeRetry = github.trace.length;
      await boxOwner.maintainGitSources(100);
      const delivered = await readReceipt();
      assert.equal(github.trace.length, requestsBeforeRetry);
      assert.equal(github.issuesOfTokens.length, beforeRetry);
      assert.equal(delivered.version, awaitingRetry.version);
      assert.equal(delivered.deliveryPending, undefined);
      assert.equal(delivered.renewalLeadMs, 120_000);
      assert.equal(readRefreshSecretToken()?.version, awaitingRetry.version);
      tokenLifetimeMs = 3_600_000;
      await boxOwner.maintainGitSources(100);
      const retried = await readLatestMint();
      assert.equal(github.issuesOfTokens.length, beforeRetry + 1);
      assert.equal(readRefreshSecretToken()?.version, retried.version);

      // GitHub refuses a mint while a saved version waits for a broken recipient. The next
      // mint waits 30 seconds while delivery continues to the recovered recipient.
      recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
      try {
        await advance(Date.parse(retried.expiresAt) - Date.now() - 40_000);
        tokenLifetimeMs = 130_000;
        assert.equal((await boxOwner.maintainGitSources(100)).deliveryFailed, true);
        const saved = await readLatestMint();
        assert.equal(saved.deliveryPending, true);
        // Inside the 45-second window, delivery and minting alternate.
        await advance(Date.parse(saved.expiresAt) - Date.now() - 40_000);
        refuseMint = 403;
        assert.equal((await boxOwner.maintainGitSources(100)).deliveryFailed, true);
        await advance(1_000);
        assert.equal((await boxOwner.maintainGitSources(100)).failed, true);
        assert.equal(refusedMints, 1);
        await advance(5_000);
        assert.equal((await boxOwner.maintainGitSources(100)).deliveryFailed, true);
        recipientLabels["openclaw.dev/revision"] = revisionId;
        await advance(5_000);
        // The mint turn during the wait delivers the saved version instead of asking GitHub.
        const during = await boxOwner.maintainGitSources(100);
        assert.equal(during.failed, false);
        assert.equal(during.deliveryFailed, false);
        assert.equal(refusedMints, 1);
        assert.equal((await readReceipt()).deliveryPending, undefined);
        assert.equal(readRefreshSecretToken()?.version, saved.version);
      } finally {
        recipientLabels["openclaw.dev/revision"] = revisionId;
        refuseMint = undefined;
        tokenLifetimeMs = 3_600_000;
      }
      // Two five-second scans have elapsed. Retry at 30 seconds, before the saved token expires.
      const issuedBeforeWaitEnds = github.issuesOfTokens.length;
      await advance(19_999);
      await boxOwner.maintainGitSources(100);
      assert.equal(github.issuesOfTokens.length, issuedBeforeWaitEnds);
      await advance(1);
      assert.ok(Date.parse((await readReceipt()).expiresAt) > Date.now());
      await boxOwner.maintainGitSources(100);
      assert.equal(github.issuesOfTokens.length, issuedBeforeWaitEnds + 1);
      const resumed = await readLatestMint();
      assert.equal(readRefreshSecretToken()?.version, resumed.version);

      const revocations = () =>
        github.trace.filter(
          ({ method, target }) => method === "DELETE" && target === "/installation/token",
        );
      const rotateWithLifetime = async (lifetimeMs: number) => {
        tokenLifetimeMs = lifetimeMs;
        const rotation = await active.request("POST", rotatePath);
        assert.equal(rotation.statusCode, 200, rotation.body);
        return readLatestMint();
      };
      const maintainWithReissuedToken = async (token: string) => {
        repeatedToken = token;
        try {
          return await boxOwner.maintainGitSources(100);
        } finally {
          repeatedToken = undefined;
        }
      };
      const reissueEarlier = async (lateByMs: number, earlierLifetimeMs = 240_000) => {
        // The Pod has read A. A forced rotation delivers B to the API, but the Pod
        // can still hold A until its projected Secret catches up.
        const earlier = await rotateWithLifetime(earlierLifetimeMs);
        const stillProjected = readRefreshSecretToken();
        assert.ok(stillProjected?.value === earlier.credential);
        assert.equal(stillProjected.version, earlier.version);
        const seed = await rotateWithLifetime(300_000);
        assert.ok(Date.parse(seed.expiresAt) < Date.parse(resumed.expiresAt));
        assert.equal(seed.renewalLeadMs, 120_000);
        assert.notEqual(seed.version, earlier.version);
        assert.equal(seed.deliveryPending, undefined);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        const originalRefresh = readRefresh();
        const beforeEarly = github.issuesOfTokens.length;
        await advance(Date.parse(seed.expiresAt) - Date.now() - 120_001);
        const beforeRevoke = revocations().length;
        await boxOwner.maintainGitSources(100);
        assert.equal(github.issuesOfTokens.length, beforeEarly);
        await advance(1 + lateByMs);
        // GitHub returns A with its original expiry, at or below the acceptance floor.
        // Revoking the returned bearer would break the Pod's still-valid copy.
        tokenLifetimeMs = Date.parse(earlier.providerExpiresAt) - Date.now();
        assert.equal(tokenLifetimeMs, earlierLifetimeMs - 120_000 - lateByMs);
        assert.ok(github.authorize(`Bearer ${stillProjected.value}`));
        await maintainWithReissuedToken(earlier.credential);
        assert.equal(github.issuesOfTokens.length, beforeEarly + 1);
        const deferred = await readReceipt();
        assert.equal(deferred.version, seed.version);
        assert.equal(deferred.renewalLeadMs, 45_000);
        assert.equal(deferred.expiresAt, seed.expiresAt);
        assert.equal(readRefresh().resourceVersion, originalRefresh.resourceVersion);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        assert.ok(github.authorize(`Bearer ${stillProjected.value}`));
        assert.equal(revocations().length, beforeRevoke);
        assert.ok(github.authorize(`Bearer ${deferred.credential}`));
        if (Date.parse(earlier.expiresAt) > Date.parse(seed.expiresAt)) {
          // At the ordinary retry A still outlives B, but is still too short to admit.
          await advance(Date.parse(seed.expiresAt) - Date.now() - 45_000);
          tokenLifetimeMs = Date.parse(earlier.providerExpiresAt) - Date.now();
          assert.equal(tokenLifetimeMs, 110_000);
          await maintainWithReissuedToken(earlier.credential);
          assert.equal(github.issuesOfTokens.length, beforeEarly + 2);
          const fallback = await readReceipt();
          assert.equal(fallback.version, deferred.version);
          assert.equal(fallback.expiresAt, deferred.expiresAt);
          assert.equal(fallback.renewalLeadMs, 45_000);
          assert.ok(fallback.credential === deferred.credential);
          assert.equal(readRefresh().resourceVersion, originalRefresh.resourceVersion);
          assert.equal(revocations().length, beforeRevoke);
          assert.ok(github.authorize(`Bearer ${stillProjected.value}`));
          assert.ok(github.authorize(`Bearer ${deferred.credential}`));
          tokenLifetimeMs = 120_000;
          await boxOwner.maintainGitSources(100);
          const replacement = await readLatestMint();
          assert.notEqual(replacement.version, seed.version);
          assert.equal(readRefreshSecretToken()?.version, replacement.version);
        } else {
          await renewAtBoundary(45_000, 120_000);
        }
        return deferred;
      };
      await reissueEarlier(0);
      await reissueEarlier(1);
      // A can outlive B and still have too little time left to accept as a new mint.
      const deferred = await reissueEarlier(70_000, 305_000);
      await checkProjection(deferred, 45_000, await readReceipt());
      await renewAtBoundary(45_000, 180_000); // Minimum token, then 120 s usable.
      await renewAtBoundary(60_000, 300_000); // Half the usable lifetime.
      const longSeed = await readReceipt();
      await renewAtBoundary(120_000, 3_600_000); // A long replacement still gets the full lead.
      await checkProjection(longSeed, 120_000, await readReceipt());

      // An older writer can drop the private field. Keep the old deadline for that version.
      await driver.update(
        storage,
        JSON.stringify({ ...(await readReceipt()), renewalLeadMs: undefined }),
      );
      await renewAtBoundary(45_000, 3_600_000);

      // Keep delivery unavailable into the next normal mint window. The first
      // scan retries the committed version. The next must mint for other Boxes
      // while more than the minimum 45 seconds of lifetime remain.
      recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
      try {
        const refused = await active.request("POST", rotatePath);
        assert.equal(refused.statusCode, 503, refused.body);
        const pending = await readReceipt();
        const issued = github.issuesOfTokens.length;
        await advance(Date.parse(pending.expiresAt) - Date.now() - 90_000);
        assert.equal((await boxOwner.maintainGitSources(100)).deliveryFailed, true);
        assert.equal(github.issuesOfTokens.length, issued);
        assert.equal((await boxOwner.maintainGitSources(100)).deliveryFailed, true);
        assert.equal(github.issuesOfTokens.length, issued + 1);
        assert.notEqual((await readReceipt()).version, pending.version);
      } finally {
        recipientLabels["openclaw.dev/revision"] = revisionId;
      }
      await boxOwner.maintainGitSources(100);
      assert.equal(readRefreshSecretToken()?.version, (await readReceipt()).version);

      // One millisecond past the midpoint, unchanged B has just missed the mint floor.
      // Keep the exact version and its projection. Resume at the ordinary deadline.
      const unchanged = await rotateWithLifetime(180_000);
      assert.equal(unchanged.renewalLeadMs, 60_000);
      const unchangedRefresh = readRefresh();
      const previousRevocations = revocations().length;
      const previousMints = github.issuesOfTokens.length;
      await advance(60_001);
      tokenLifetimeMs = 119_999;
      await maintainWithReissuedToken(unchanged.credential);
      assert.equal(github.issuesOfTokens.length, previousMints + 1);
      assert.equal(revocations().length, previousRevocations);
      const retained = await readReceipt();
      assert.equal(retained.version, unchanged.version);
      assert.equal(retained.expiresAt, unchanged.expiresAt);
      assert.equal(retained.renewalLeadMs, 45_000);
      assert.ok(retained.credential === unchanged.credential);
      assert.equal(readRefresh().resourceVersion, unchangedRefresh.resourceVersion);
      assert.ok(github.authorize(`Bearer ${unchanged.credential}`));
      await renewAtBoundary(45_000, 3_600_000);

      // GitHub can return the same bearer with an earlier expiry. Block delivery once so
      // custody must retain the new deadline and retry that exact version without minting.
      const current = await readReceipt();
      await advance(Date.parse(current.expiresAt) - Date.now() - 120_000);
      const priorMints = github.issuesOfTokens.length;
      const priorRevocations = revocations().length;
      const priorRefresh = readRefresh();
      tokenLifetimeMs = 119_999;
      recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
      try {
        assert.equal((await maintainWithReissuedToken(current.credential)).deliveryFailed, true);
      } finally {
        recipientLabels["openclaw.dev/revision"] = revisionId;
        tokenLifetimeMs = 3_600_000;
      }
      const shortened = await readReceipt();
      assert.ok(shortened.credential === current.credential);
      assert.notEqual(shortened.version, current.version);
      assert.equal(shortened.providerExpiresAt, new Date(Date.now() + 119_999).toISOString());
      assert.equal(shortened.expiresAt, new Date(Date.now() + 59_999).toISOString());
      assert.equal(shortened.deliveryPending, true);
      assert.equal(readRefresh().resourceVersion, priorRefresh.resourceVersion);
      await boxOwner.maintainGitSources(100);
      const redelivered = await readReceipt();
      assert.equal(github.issuesOfTokens.length, priorMints + 1);
      assert.equal(revocations().length, priorRevocations);
      assert.equal(redelivered.version, shortened.version);
      assert.equal(redelivered.deliveryPending, undefined);
      const projectedToken = readRefreshSecretToken();
      assert.equal(projectedToken?.version, shortened.version);
      assert.equal(projectedToken?.expiresAt, shortened.expiresAt);
      assert.ok(projectedToken?.value === current.credential);
      await checkProjection(current, 120_000, shortened);
      await advance(59_998);
      assert.equal((await boxOwner.resolveCredential(source, t.signal)).version, shortened.version);
      await advance(1);
      assert.ok(github.authorize(`Bearer ${current.credential}`));
      await assert.rejects(
        boxOwner.resolveCredential(source, t.signal),
        /GitHub App Source credential has expired/,
      );

      // Reissue the current bearer with +1, 0 or -1,000 ms left after skew.
      // Local refusal and projected invalidation must hold even if GitHub
      // cannot revoke the original grant or mint a replacement.
      for (const usableMs of [1, 0, -1_000]) {
        const seed = await rotateWithLifetime(300_000);
        const seedIndex = github.authenticationAttempts.at(-1)?.tokenIndex;
        assert.ok(seedIndex);
        const original = readRefresh();
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        const legacy = usableMs < 0;
        if (legacy) {
          // The old writer persisted no lead. Exercise that receipt through the same scan.
          await driver.update(storage, JSON.stringify({ ...seed, renewalLeadMs: undefined }));
          assert.equal((await readReceipt()).renewalLeadMs, undefined);
        }
        const lead = legacy ? 45_000 : 120_000;
        await advance(Date.parse(seed.expiresAt) - Date.now() - lead);
        const observedAt = Date.now();
        if (usableMs === 0) {
          // The same expiry on a different bearer is a rejected mint. It must
          // revoke only that candidate and leave the still-usable seed intact.
          tokenLifetimeMs = 60_000;
          const before = github.issuesOfTokens.length;
          const priorDeletes = revocations().length;
          await boxOwner.maintainGitSources(100);
          assert.equal(github.issuesOfTokens.length, before + 1);
          const candidate = github.issuesOfTokens.at(-1);
          assert.ok(candidate && candidate.index !== seedIndex);
          assert.deepEqual(
            revocations()
              .slice(priorDeletes)
              .map(({ tokenIndex }) => tokenIndex),
            [candidate.index],
          );
          assert.equal((await readReceipt()).version, seed.version);
          assert.equal(readRefresh().resourceVersion, original.resourceVersion);
          assert.ok(github.authorize(`Bearer ${seed.credential}`));
        }
        const mints = github.issuesOfTokens.length;
        const deletes = revocations().length;
        assert.equal((await boxOwner.resolveCredential(source, t.signal)).version, seed.version);
        tokenLifetimeMs = 60_000 + usableMs;
        if (legacy) {
          recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
          github.setRevokeStatus(503);
        }
        try {
          await maintainWithReissuedToken(seed.credential);
        } finally {
          recipientLabels["openclaw.dev/revision"] = revisionId;
          github.setRevokeStatus(204);
          tokenLifetimeMs = 3_600_000;
        }
        const corrected = await readReceipt();
        assert.equal(github.issuesOfTokens.length, mints + 1);
        if (usableMs <= 0) {
          // A reader behind the issuer must never reopen an already terminal grant.
          const readerNow = Date.now();
          t.mock.timers.setTime(observedAt - 2_000);
          try {
            await assert.rejects(
              boxOwner.resolveCredential(source, t.signal),
              /GitHub App Source credential has expired/,
            );
          } finally {
            t.mock.timers.setTime(readerNow);
          }
        }
        assert.equal(
          corrected.expiresAt,
          new Date(usableMs > 0 ? observedAt + usableMs : 0).toISOString(),
        );
        assert.equal(
          corrected.providerExpiresAt,
          new Date(observedAt + 60_000 + usableMs).toISOString(),
        );
        assert.notEqual(corrected.version, seed.version);
        assert.deepEqual(
          revocations()
            .slice(deletes)
            .map(({ tokenIndex }) => tokenIndex),
          usableMs > 0 ? [] : [seedIndex],
        );
        // Zero received DELETE 204, while the negative case received DELETE 503.
        assert.equal(github.authorize(`Bearer ${seed.credential}`), usableMs !== 0);
        const oldProjection = await boxOwner.verifySourceProjection(
          source,
          { version: seed.version, credential: seed.credential },
          t.signal,
        );
        assert.ok("version" in oldProjection && oldProjection.version === "changed");
        if (usableMs > 0) {
          const usable = await boxOwner.resolveCredential(source, t.signal);
          assert.equal(usable.version, corrected.version);
          assert.equal(usable.expiresAt, corrected.expiresAt);
          assert.ok(usable.credential === seed.credential);
          await advance(1);
        }
        await assert.rejects(
          boxOwner.resolveCredential(source, t.signal),
          /GitHub App Source credential has expired/,
        );
        if (legacy) {
          assert.equal(corrected.deliveryPending, true);
          assert.equal(readRefresh().resourceVersion, original.resourceVersion);
          // Restoring the recipient must invalidate the stale deadline even if
          // GitHub cannot supply another grant on this pass.
          const requests = github.trace.length;
          github.setIssueStatus(503);
          try {
            await boxOwner.maintainGitSources(100);
          } finally {
            github.setIssueStatus(201);
          }
          assert.equal(github.trace.length, requests);
          await assert.rejects(
            boxOwner.resolveCredential(source, t.signal),
            /GitHub App Source credential has expired/,
          );
        }
        const acknowledged = await readReceipt();
        assert.equal(acknowledged.version, corrected.version);
        assert.equal(acknowledged.deliveryPending, undefined);
        const projected = readRefreshSecretToken();
        assert.equal(projected?.version, corrected.version);
        assert.equal(projected?.expiresAt, corrected.expiresAt);
        assert.ok(typeof projected?.value === "string" && projected.value.length > 0);
        const checked = await boxOwner.verifySourceProjection(
          source,
          { version: corrected.version, credential: projected.value },
          t.signal,
        );
        assert.deepEqual(checked, { version: "current", expiresAt: corrected.expiresAt });
        if (usableMs <= 0) {
          const readerNow = Date.now();
          t.mock.timers.setTime(observedAt - 2_000);
          try {
            assert.deepEqual(
              await boxOwner.verifySourceProjection(
                source,
                { version: corrected.version, credential: projected.value },
                t.signal,
              ),
              checked,
            );
          } finally {
            t.mock.timers.setTime(readerNow);
          }
        }
        if (usableMs > 0) {
          assert.ok(projected.value === seed.credential);
        } else {
          assert.ok(projected.value !== seed.credential);
        }
        await checkProjection(seed, lead, corrected, original.payload);
        // A new mint restores both custody and the API projection.
        await boxOwner.maintainGitSources(100);
        const recovered = await readLatestMint();
        assert.equal(github.issuesOfTokens.length, mints + 2);
        assert.ok(recovered.credential !== seed.credential);
        assert.equal(readRefreshSecretToken()?.version, recovered.version);
        assert.equal(
          (await boxOwner.resolveCredential(source, t.signal)).version,
          recovered.version,
        );
      }

      const expiredLocally = () =>
        assert.rejects(
          boxOwner.resolveCredential(source, t.signal),
          /GitHub App Source credential has expired/,
        );
      const assertRetiredProjection = (
        receipt: Awaited<ReturnType<typeof readReceipt>>,
        oldBearer: string,
      ) => {
        const projected = readRefreshSecretToken();
        assert.equal(projected?.version, receipt.version);
        assert.equal(projected?.expiresAt, receipt.expiresAt);
        assert.ok(
          typeof projected?.value === "string" &&
            projected.value.length > 0 &&
            projected.value !== oldBearer,
        );
      };
      const seedGrant = async (due = true) => {
        const seed = await rotateWithLifetime(300_000);
        const index = github.authenticationAttempts.at(-1)?.tokenIndex;
        assert.ok(index);
        if (due) {
          await advance(Date.parse(seed.expiresAt) - Date.now() - 120_000);
        }
        return { seed, index, oldProjection: readRefresh().resourceVersion };
      };

      // A completed provider answer can shrink custody even if maintenance
      // runs out of time before the private write. Cover both sides of the
      // mint floor and the zero-usable-time retirement path.
      for (const usableMs of [0, 1, 40_000, 75_000]) {
        const { seed, index, oldProjection } = await seedGrant();
        const deadline = new AbortController();
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const budget = t.mock.method(AbortSignal, "timeout", (ms: number) =>
          ms === 30_000 && !deadline.signal.aborted ? deadline.signal : timeout(ms),
        );
        const deletes = revocations().length;
        const observedAt = Date.now();
        tokenLifetimeMs = 60_000 + usableMs;
        abortAfterResponse = deadline;
        try {
          await maintainWithReissuedToken(seed.credential);
        } finally {
          budget.mock.restore();
          abortAfterResponse = undefined;
          tokenLifetimeMs = 3_600_000;
        }
        assert.ok(deadline.signal.aborted);
        const corrected = await readReceipt();
        assert.notEqual(corrected.version, seed.version);
        assert.equal(
          corrected.expiresAt,
          new Date(usableMs > 0 ? observedAt + usableMs : 0).toISOString(),
        );
        assert.equal(
          corrected.providerExpiresAt,
          new Date(observedAt + 60_000 + usableMs).toISOString(),
        );
        assert.equal(corrected.deliveryPending, true);
        assert.equal(readRefresh().resourceVersion, oldProjection);
        assert.deepEqual(
          revocations()
            .slice(deletes)
            .map(({ tokenIndex }) => tokenIndex),
          usableMs === 0 ? [index] : [],
        );
        // Retry a still-live correction inside the 45-second window even if minting is down.
        if (usableMs === 40_000) {
          await advance(5_000);
          github.setIssueStatus(503);
          try {
            const attempts = github.trace.length;
            await boxOwner.maintainGitSources(100);
            assert.equal(github.trace.length, attempts);
            assert.equal((await readReceipt()).deliveryPending, undefined);
            assert.equal(readRefreshSecretToken()?.version, corrected.version);
            assert.equal(readRefreshSecretToken()?.expiresAt, corrected.expiresAt);
            assert.ok(readRefreshSecretToken()?.value === seed.credential);
          } finally {
            github.setIssueStatus(201);
          }
          await advance(35_000);
          await expiredLocally();
          continue;
        }
        if (usableMs > 0) {
          await advance(usableMs - 1);
          assert.equal(
            (await boxOwner.resolveCredential(source, t.signal)).version,
            corrected.version,
          );
          await advance(1);
        }
        await expiredLocally();
        // An outage must not resurrect the old deadline or prevent delivery
        // of the already committed retirement after cancellation.
        github.setIssueStatus(503);
        try {
          await boxOwner.maintainGitSources(100);
        } finally {
          github.setIssueStatus(201);
        }
        const delivered = await readReceipt();
        assert.equal(delivered.version, corrected.version);
        assert.equal(delivered.deliveryPending, undefined);
        assertRetiredProjection(corrected, seed.credential);
        await expiredLocally();
      }

      const refuseReissuedRotation = async (credential: string) => {
        repeatedToken = credential;
        try {
          const refused = await active.request("POST", rotatePath);
          assert.equal(refused.statusCode, 500, refused.body);
          assert.equal(refused.json().error.code, "INTERNAL_ERROR");
        } finally {
          repeatedToken = undefined;
        }
      };

      // Explicit rotation accepts a different bearer at the 60-second usable floor,
      // even before renewal is due. A shorter reissue of that bearer is a correction.
      {
        const previous = await rotateWithLifetime(300_000);
        const deletes = revocations().length;
        const seed = await rotateWithLifetime(120_000);
        assert.ok(seed.credential !== previous.credential);
        assert.equal(Date.parse(seed.expiresAt), Date.now() + 60_000);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        tokenLifetimeMs = 90_000;
        // The previous bearer may still be mounted. A short reissue cannot replace
        // current custody and must not revoke that older, still-usable grant.
        await refuseReissuedRotation(previous.credential);
        assert.equal((await readReceipt()).version, seed.version);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        await refuseReissuedRotation(seed.credential);
        const corrected = await readReceipt();
        assert.notEqual(corrected.version, seed.version);
        assert.ok(corrected.credential === seed.credential);
        assert.equal(Date.parse(corrected.expiresAt), Date.now() + 30_000);
        assert.equal(Date.parse(corrected.providerExpiresAt), Date.now() + 90_000);
        assert.equal(corrected.deliveryPending, undefined);
        const projected = readRefreshSecretToken();
        assert.equal(projected?.version, corrected.version);
        assert.equal(projected?.expiresAt, corrected.expiresAt);
        assert.ok(projected?.value === seed.credential);
        assert.equal(revocations().length, deletes);
        assert.ok(github.authorize(`Bearer ${previous.credential}`));
        await advance(29_999);
        assert.equal(
          (await boxOwner.resolveCredential(source, t.signal)).version,
          corrected.version,
        );
        await advance(1);
        await expiredLocally();
      }

      // Returning an existing bearer for a different repository invalidates
      // the original grant locally, even if GitHub refuses the DELETE.
      for (const { status, forced } of [
        { status: 204, forced: false },
        { status: 503, forced: false },
        { status: 503, forced: true },
      ]) {
        const { seed, index, oldProjection } = await seedGrant(!forced);
        const deletes = revocations().length;
        tokenLifetimeMs = 120_000;
        wrongRepository = true;
        let versionAtRevocation: string | undefined;
        github.setRevokeStatus(status);
        try {
          if (status === 204) {
            // The same malformed scope on a different bearer affects only that candidate.
            await boxOwner.maintainGitSources(100);
            const candidate = github.issuesOfTokens.at(-1);
            assert.ok(candidate && candidate.index !== index);
            assert.equal(revocations().at(-1)?.tokenIndex, candidate.index);
            assert.equal((await readReceipt()).version, seed.version);
            assert.equal(readRefresh().resourceVersion, oldProjection);
            assert.equal(
              (await boxOwner.resolveCredential(source, t.signal)).version,
              seed.version,
            );
          }
          // Read custody on DELETE arrival, including when the provider will refuse it.
          onRevokeRequest = async () => {
            const current = await readReceipt();
            if (Date.parse(current.expiresAt) === 0) {
              versionAtRevocation = current.version;
            }
          };
          if (forced) {
            await refuseReissuedRotation(seed.credential);
          } else {
            const result = await maintainWithReissuedToken(seed.credential);
            assert.equal(result.failed, true);
          }
        } finally {
          github.setRevokeStatus(204);
          onRevokeRequest = undefined;
          wrongRepository = false;
          tokenLifetimeMs = 3_600_000;
        }
        const retired = await readReceipt();
        assert.notEqual(retired.version, seed.version);
        assert.ok(Date.parse(retired.expiresAt) <= Date.now());
        // The invalid scope cannot shorten the original provider retirement obligation.
        assert.ok(Date.parse(retired.providerExpiresAt) >= Date.parse(seed.providerExpiresAt));
        assert.equal(revocations().length, deletes + (status === 204 ? 2 : 1));
        assert.equal(revocations().at(-1)?.tokenIndex, index);
        assert.equal(github.authorize(`Bearer ${seed.credential}`), status === 503);
        assert.equal(versionAtRevocation, retired.version);
        await expiredLocally();
        assertRetiredProjection(retired, seed.credential);
        if (forced) {
          // A healthy issuer cannot overwrite the only record of an unretired grant.
          const issued = github.issuesOfTokens.length;
          github.setRevokeStatus(503);
          try {
            const blocked = await active.request("POST", rotatePath);
            assert.equal(blocked.statusCode, 409, blocked.body);
            assert.equal(blocked.json().error.code, "RESOURCE_CONFLICT");
            assert.equal((await boxOwner.maintainGitSources(100)).failed, true);
            assert.equal(github.issuesOfTokens.length, issued);
            assert.equal(revocations().length, deletes + 3);
            assert.equal((await readReceipt()).version, retired.version);
            await expiredLocally();
            assertRetiredProjection(retired, seed.credential);
          } finally {
            github.setRevokeStatus(204);
          }
        }
      }

      // One broken recipient must not indefinitely block the next provider
      // mint. Repair must deliver the latest version, never the stale one.
      const { seed, oldProjection } = await seedGrant();
      recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
      try {
        tokenLifetimeMs = 60_000;
        await maintainWithReissuedToken(seed.credential);
        const expired = await readReceipt();
        assert.equal(expired.deliveryPending, true);
        assert.notEqual(expired.version, seed.version);
        assert.equal(readRefresh().resourceVersion, oldProjection);
        await expiredLocally();
        const issued = github.issuesOfTokens.length;
        tokenLifetimeMs = 3_600_000;
        for (let scan = 0; scan < 2 && github.issuesOfTokens.length === issued; scan++) {
          await advance(5_000);
          await boxOwner.maintainGitSources(100);
        }
        assert.equal(github.issuesOfTokens.length, issued + 1);
        const fresh = await readLatestMint();
        assert.notEqual(fresh.version, expired.version);
        assert.ok(fresh.credential !== seed.credential);
        assert.equal(fresh.deliveryPending, true);
        assert.equal(readRefresh().resourceVersion, oldProjection);
      } finally {
        recipientLabels["openclaw.dev/revision"] = revisionId;
        tokenLifetimeMs = 3_600_000;
      }
      const waiting = await readReceipt();
      const issued = github.issuesOfTokens.length;
      await boxOwner.maintainGitSources(100);
      assert.equal(github.issuesOfTokens.length, issued);
      assert.equal((await readReceipt()).deliveryPending, undefined);
      const repaired = readRefreshSecretToken();
      assert.equal(repaired?.version, waiting.version);
      assert.ok(repaired?.value === waiting.credential);

      // Use unreferenced Sources so deletion exercises the owner without disturbing
      // the running Agent. A confirmed revoke must survive the delivery ACK, while
      // an initial failure cannot make a subsequent 401 count as confirmation.
      for (const { status, retry } of [
        { status: 204 },
        { status: 503 },
        { status: 503, retry: "revoke" },
        { status: 503, retry: "expiry" },
      ]) {
        tokenLifetimeMs = 300_000;
        const enrolled = await active.request("POST", `${base}/credential-sources`, {
          name: `Retirement after revoke ${status} ${retry ?? "delete"}`,
          type: "github-app-installation",
          clientId,
          repositoryRefs: ["app"],
        });
        assert.equal(enrolled.statusCode, 201, enrolled.body);
        const id: string = enrolled.json().data.id;
        assert.notEqual(id, sourceId);
        const seed = await readReceipt(id);
        const index = github.issuesOfTokens.at(-1)?.index;
        assert.ok(index);
        await advance(Date.parse(seed.expiresAt) - Date.now() - 120_000);
        const before = revocations().length;
        wrongRepository = true;
        github.setRevokeStatus(status);
        try {
          const result = await maintainWithReissuedToken(seed.credential);
          assert.equal(result.failed, true);
          const retired = await readReceipt(id);
          assert.notEqual(retired.version, seed.version);
          assert.ok(Date.parse(retired.expiresAt) <= Date.now());
          assert.ok(Date.parse(retired.providerExpiresAt) > Date.now());
          assert.equal(retired.deliveryPending, undefined);
          assert.equal(revocations().length, before + 1);
          assert.equal(revocations().at(-1)?.tokenIndex, index);
          assert.equal(github.authorize(`Bearer ${seed.credential}`), status === 503);

          wrongRepository = false;
          if (retry) {
            // Neither maintenance nor a signed-in rotation may overwrite the
            // only retirement record just because GitHub will issue another token.
            const path = `${base}/credential-sources/${id}`;
            const rotate = () => active.request("POST", `${path}/rotate`);
            const issued = github.issuesOfTokens.length;
            const blocked = await boxOwner.maintainGitSources(100);
            assert.equal(blocked.failed, true);
            assert.equal(github.issuesOfTokens.length, issued);
            github.setRevokeStatus(401);
            const horizon = Date.parse(retired.providerExpiresAt) + 60_000;
            if (retry === "expiry") {
              await advance(horizon - Date.now() - 1);
            }
            const denied = await rotate();
            assert.equal(denied.statusCode, 409, denied.body);
            assert.equal((await readReceipt(id)).version, retired.version);
            assert.equal(github.issuesOfTokens.length, issued);
            if (retry === "expiry") {
              await advance(1);
            } else {
              // A failed mint after confirmed retirement must not need a second DELETE.
              github.setRevokeStatus(204);
              github.setIssueStatus(503);
              const failedMint = await rotate();
              assert.equal(failedMint.statusCode, 500, failedMint.body);
              assert.equal(failedMint.json().error.code, "INTERNAL_ERROR");
              assert.equal(github.authorize(`Bearer ${seed.credential}`), false);
              github.setIssueStatus(201);
              github.setRevokeStatus(401);
            }
            // A later response naming the same bytes starts a new retirement
            // obligation, even after an earlier DELETE or expiry plus skew.
            tokenLifetimeMs = 90_000;
            github.setRevokeStatus(503);
            if (retry === "expiry") {
              repeatedToken = seed.credential;
              try {
                const refused = await rotate();
                assert.equal(refused.statusCode, 500, refused.body);
              } finally {
                repeatedToken = undefined;
              }
            } else {
              assert.equal((await maintainWithReissuedToken(seed.credential)).failed, true);
            }
            const reissued = await readReceipt(id);
            assert.notEqual(reissued.version, retired.version);
            assert.equal(Date.parse(reissued.expiresAt), 0);
            assert.equal(reissued.providerRevoked, undefined);
            assert.equal(Date.parse(reissued.providerExpiresAt), Date.now() + 3_600_000);
            assert.equal((await rotate()).statusCode, 409);
            github.setRevokeStatus(204);
            tokenLifetimeMs = 300_000;
            const attempts = revocations().length;
            const recovered = await rotate();
            assert.equal(recovered.statusCode, 200, recovered.body);
            assert.notEqual((await readReceipt(id)).version, retired.version);
            assert.equal(revocations().length, attempts + 1);
            assert.equal(revocations().at(-1)?.tokenIndex, index);
            const removed = await active.request("DELETE", path);
            assert.equal(removed.statusCode, 204, removed.body);
            continue;
          }
          // An already revoked bearer may no longer authenticate a second DELETE.
          github.setIssueStatus(503);
          github.setRevokeStatus(401);
          const path = `${base}/credential-sources/${id}`;
          const lookup = () =>
            state.read((view) => view.credentialSources.findCredentialSource(namespaceId, id));
          let deletion = await active.request("DELETE", path);
          if (status === 503) {
            assert.equal(deletion.statusCode, 409, deletion.body);
            assert.equal(deletion.json().error.code, "RESOURCE_CONFLICT");
            assert.equal((await lookup())?.state, "deleting");
            assert.equal((await readReceipt(id)).version, retired.version);
            assert.equal(revocations().length, before + 2);
            assert.equal(revocations().at(-1)?.tokenIndex, index);
            github.setRevokeStatus(204);
            deletion = await active.request("DELETE", path);
          }
          assert.equal(deletion.statusCode, 204, deletion.body);
          assert.equal(await lookup(), undefined);
          assert.deepEqual(
            revocations()
              .slice(before)
              .map(({ tokenIndex }) => tokenIndex),
            status === 204 ? [index] : [index, index, index],
          );
        } finally {
          github.setIssueStatus(201);
          github.setRevokeStatus(204);
          wrongRepository = false;
          tokenLifetimeMs = 3_600_000;
        }
      }
    } finally {
      t.mock.timers.reset();
      await clock.advance(0, Date.now() - clock.wallNow());
    }

    // A signed-in rotation delivers the newly issued token to this exact target.
    const rotated = await active.request("POST", rotatePath);
    assert.equal(rotated.statusCode, 200, rotated.body);
    const delivered = await readLatestMint();
    assert.equal(delivered.deliveryPending, undefined);
    assert.notEqual(delivered.version, repoVersion);
    const refresh = readRefresh();
    const token = readRefreshSecretToken();
    assert.ok(token?.value === delivered.credential);
    assert.equal(token.version, delivered.version);

    // Withdraw while the next rotation is reading the target, after GitHub issues the token.
    const mints = github.issuesOfTokens.length;
    let withdrawal: Awaited<ReturnType<typeof active.request>> | undefined;
    const read = kube.read.bind(kube);
    const hook = t.mock.method(kube, "read", async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      const { kind, metadata } = args[0];
      if (
        kind === "Secret" &&
        metadata?.name === refreshName &&
        !withdrawal &&
        github.issuesOfTokens.length > mints
      ) {
        withdrawal = await active.request(
          "POST",
          `${base}/agents/${agentId}/credential-sources/${sourceId}/withdraw`,
        );
      }
      return result;
    });
    const refused = await active.request("POST", rotatePath);
    hook.mock.restore();
    assert.ok(withdrawal);
    assert.equal(withdrawal.statusCode, 202, withdrawal.body);
    assert.equal(withdrawal.json().data.state, "pending");

    // A failed delivery does not roll back the provider mint or TokenService custody.
    assert.equal(refused.statusCode, 503, refused.body);
    assert.equal(refused.json().error.code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(github.issuesOfTokens.length, mints + 1);
    const pending = await readLatestMint();
    assert.equal(pending.deliveryPending, true);
    assert.notEqual(pending.version, delivered.version);
    assert.ok(pending.credential !== delivered.credential);
    const unchanged = readRefresh();
    assert.equal(unchanged.resourceVersion, refresh.resourceVersion);
    assert.ok(unchanged.payload === refresh.payload);
    assert.equal(
      (await active.boxed.resolveAgentChat(principal.id, agentId, namespaceId)).revision?.id,
      revisionId,
    );
    await assertRenewal(false, "Pending Source withdrawal must block offline renewal");

    // Check direct API and repository coexistence through deployment admission.
    const ghUserTemplate = await active.request("POST", "/connection-templates", {
      namespaceId,
      displayName: "GitHub User Direct API",
      mode: "static",
      destinations: [{ host: "api.github.com", port: 443, path: "/user", methods: ["GET"] }],
    });
    assert.equal(ghUserTemplate.statusCode, 201, ghUserTemplate.body);
    const ghUserSource = await active.request("POST", `${base}/credential-sources`, {
      name: "GitHub User Direct Source",
      type: "static",
      connectionTemplateId: ghUserTemplate.json().data.id,
      secret: `ghp-user-direct-${randomUUID()}`,
    });
    assert.equal(ghUserSource.statusCode, 201, ghUserSource.body);

    // Clear the synthetic active revision from the offline renewal checks above so we can deploy
    // successor revisions exercising api.github.com:443 coexistence on Strands Box.
    await pool.query(
      `UPDATE occ.agents
         SET active_revision_id = NULL, desired_runtime_state = 'stopped'
       WHERE namespace_id = $1 AND id = $2`,
      [namespaceId, agentId],
    );

    const coexistBox = await makeBoxRuntime();
    // Read has no PR route. Even when OCC deduplicates the identical GET, the
    // repository metadata request must stay public. Write also tests a subtree
    // that covers both metadata and PR creation.
    for (const [access, path] of [
      ["read", `/repos/${fixtureRepository}`],
      ["write", `/repos/${fixtureRepository}/**`],
    ] as const) {
      const template = await coexistBox.request("POST", "/connection-templates", {
        namespaceId,
        displayName: `GitHub Repo Overlap Direct API ${access}`,
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path, methods: ["GET"] }],
      });
      assert.equal(template.statusCode, 201, template.body);
      const source = await coexistBox.request("POST", `${base}/credential-sources`, {
        name: `GitHub Overlap Direct Source ${access}`,
        type: "static",
        connectionTemplateId: template.json().data.id,
        secret: `ghp-overlap-direct-${randomUUID()}`,
      });
      assert.equal(source.statusCode, 201, source.body);
      const patchOverlap = await coexistBox.request("PATCH", `${base}/agents/${agentId}`, {
        repositoryAccess: repositoryAccess(access),
        configurationId: configRes.json().data.id,
        credentialSources: [
          { sourceId: modelSourceId },
          { sourceId: source.json().data.id, environment: "DIRECT_OVERLAP_TOKEN" },
        ],
      });
      assert.equal(patchOverlap.statusCode, 200, patchOverlap.body);
      const deployOverlap = await coexistBox.request(
        "POST",
        `${base}/agents/${agentId}/deploy`,
        {},
      );
      assert.equal(deployOverlap.statusCode, 409, deployOverlap.body);
      assert.match(
        deployOverlap.json().error.message,
        access === "read"
          ? /public repository request/u
          : /overlaps the model route, a repository route or another binding/u,
        deployOverlap.body,
      );
    }

    // A Connection Template can authorize a new host without an ordinary network grant.
    const unlistedTemplate = await coexistBox.request("POST", "/connection-templates", {
      namespaceId,
      displayName: "Unlisted Direct API",
      mode: "static",
      destinations: [{ host: "api.unlisted.example", port: 443, path: "/v1/**", methods: ["GET"] }],
    });
    assert.equal(unlistedTemplate.statusCode, 201, unlistedTemplate.body);
    const unlistedSource = await coexistBox.request("POST", `${base}/credential-sources`, {
      name: "Unlisted Direct Source",
      type: "static",
      connectionTemplateId: unlistedTemplate.json().data.id,
      secret: `unlisted-direct-${randomUUID()}`,
    });
    assert.equal(unlistedSource.statusCode, 201, unlistedSource.body);
    // Direct /user coexists with PR creation and public metadata.
    const patchDisjoint = await coexistBox.request("PATCH", `${base}/agents/${agentId}`, {
      configurationId: configRes.json().data.id,
      credentialSources: [
        { sourceId: modelSourceId },
        { sourceId: ghUserSource.json().data.id, environment: "DIRECT_USER_TOKEN" },
        { sourceId: unlistedSource.json().data.id, environment: "DIRECT_UNLISTED_TOKEN" },
      ],
    });
    assert.equal(patchDisjoint.statusCode, 200, patchDisjoint.body);
    const deployCoexist = await coexistBox.request("POST", `${base}/agents/${agentId}/deploy`, {});
    assert.equal(deployCoexist.statusCode, 202, deployCoexist.body);
    const coexistRev = await coexistBox.boxed.transact((unit) =>
      unit.revisions.findRevision(namespaceId, agentId, deployCoexist.json().data.id),
    );
    const coexistPolicy = coexistRev?.credentialDeployment;
    assert.ok(coexistPolicy);
    assert.deepEqual(coexistPolicy.bindings.map(({ consumer }) => consumer.kind).sort(), [
      "credential_source",
      "credential_source",
      "model",
      "repository",
    ]);
    // Each Template must select only its own Source, even on the shared GitHub host.
    const verifyDirect = (sourceId: string, route: ReturnType<typeof request>) => {
      const binding = coexistPolicy.bindings.find(({ sourceRef }) => sourceRef.id === sourceId);
      assert.ok(binding?.consumer.kind === "credential_source");
      assert.deepEqual(binding.injectionPolicy.allowedRequests, [authenticated(route)]);
    };
    verifyDirect(ghUserSource.json().data.id, directRoute);
    verifyDirect(unlistedSource.json().data.id, request("api.unlisted.example", "GET", "/v1/**"));
  };
}
